import type { SQLInputValue } from "node:sqlite";
import type { Actor, ContextManifest, Ctx, MemoryEntry, MemoryLayer, RoutingPolicy } from "../types.ts";
import { hashOf, type TnaDb } from "../db.ts";
import type { CompileTask, SourceState } from "./compiler.ts";
import { topic } from "./contradiction.ts";
import { normalizeForDedupe } from "./gate.ts";

export const ERASED = "[已删除]";

export interface MemoryFilter {
	namespace?: string;
	layer?: MemoryLayer;
	status?: MemoryEntry["status"];
	subject?: string;
}

export interface MemoryNotice {
	id: string;
	at: number;
	recipient: string;
	/** possible_conflict：两条都没有主题键，只是看起来矛盾，要人判断 */
	kind: "superseded" | "conflict" | "possible_conflict" | "erased";
	memoryId: string;
	otherId: string;
	message: string;
}

/** 清单记录：清单本身 + 编译时刻那些不随版本走的输入（回放要用） */
export interface ManifestRecord {
	manifest: ContextManifest;
	task: CompileTask;
	model?: string;
	removed: string[];
	penalized: string[];
	policy: RoutingPolicy;
	vectorizerId: string;
	/** 编译时运行里有没有查询工具（旧清单没有这个字段） */
	canExpand?: boolean;
	expandWith?: string;
	/** 编译时查到的来源文件现状，回放时原样传入 */
	sources?: Record<string, SourceState>;
	/** 编译前已滤掉别的任务与运行的私有条目，回放时要同样滤掉 */
	scoped?: boolean;
}

interface StatsRow { memory_id: string; loaded: number; cited: number; removed: number; opened: number; last_used: number | null }

const ZERO_STATS: MemoryEntry["stats"] = { loaded: 0, cited: 0, removed: 0 };

const toStats = (r: StatsRow): MemoryEntry["stats"] => ({
	loaded: r.loaded, cited: r.cited, removed: r.removed, ...(r.opened ? { opened: r.opened } : {}), ...(r.last_used === null ? {} : { lastUsedAt: r.last_used }),
});

const SCHEMA = `
CREATE TABLE memory_gseq (tenant_id TEXT PRIMARY KEY, n INTEGER NOT NULL) STRICT;
CREATE TABLE memory_versions (tenant_id TEXT NOT NULL, id TEXT NOT NULL, version INTEGER NOT NULL, gseq INTEGER NOT NULL, entry TEXT NOT NULL, at INTEGER NOT NULL, actor TEXT NOT NULL, PRIMARY KEY (tenant_id, id, version), UNIQUE (tenant_id, gseq)) STRICT;
CREATE TABLE memory_current (tenant_id TEXT NOT NULL, id TEXT NOT NULL, namespace TEXT NOT NULL, layer TEXT NOT NULL, status TEXT NOT NULL, subject TEXT, entry TEXT NOT NULL, PRIMARY KEY (tenant_id, id)) STRICT;
CREATE INDEX memory_current_ns ON memory_current (tenant_id, namespace, status, subject);
CREATE INDEX memory_current_layer ON memory_current (tenant_id, layer, status);
CREATE TABLE memory_stats (tenant_id TEXT NOT NULL, memory_id TEXT NOT NULL, loaded INTEGER NOT NULL DEFAULT 0, cited INTEGER NOT NULL DEFAULT 0, removed INTEGER NOT NULL DEFAULT 0, last_used INTEGER, PRIMARY KEY (tenant_id, memory_id)) STRICT;
CREATE TABLE memory_removals (tenant_id TEXT NOT NULL, task_id TEXT NOT NULL, memory_id TEXT NOT NULL, by_actor TEXT NOT NULL, at INTEGER NOT NULL, PRIMARY KEY (tenant_id, task_id, memory_id)) STRICT;
CREATE TABLE memory_notices (tenant_id TEXT NOT NULL, id TEXT NOT NULL, recipient TEXT NOT NULL, kind TEXT NOT NULL, memory_id TEXT NOT NULL, other_id TEXT NOT NULL, message TEXT NOT NULL, at INTEGER NOT NULL, PRIMARY KEY (tenant_id, id)) STRICT;
CREATE TABLE memory_manifests (tenant_id TEXT NOT NULL, id TEXT NOT NULL, record TEXT NOT NULL, PRIMARY KEY (tenant_id, id)) STRICT;
CREATE TABLE memory_idempotency (tenant_id TEXT NOT NULL, key TEXT NOT NULL, hash TEXT NOT NULL, memory_id TEXT NOT NULL, PRIMARY KEY (tenant_id, key)) STRICT;
CREATE TABLE memory_erased (tenant_id TEXT NOT NULL, id TEXT NOT NULL, at INTEGER NOT NULL, actor TEXT NOT NULL, PRIMARY KEY (tenant_id, id)) STRICT;
`;

/** 该提示词是否还要被某次运行读回（由编排器注入；缺省视为不需要） */
export type PromptInUse = (tenantId: string, blob: string) => boolean;

const PROMPTS = `
CREATE TABLE memory_prompts (tenant_id TEXT NOT NULL, manifest_id TEXT NOT NULL, blob TEXT NOT NULL, PRIMARY KEY (tenant_id, manifest_id, blob)) STRICT;
CREATE TABLE memory_purge (tenant_id TEXT NOT NULL, blob TEXT NOT NULL, PRIMARY KEY (tenant_id, blob)) STRICT;
`;

/** 度量「重复解释」「纠正后复发」要用的事实，以及人处理过的通知与清理项。只存编号，不存正文 */
const QUALITY = `
CREATE TABLE memory_restatements (tenant_id TEXT NOT NULL, memory_id TEXT NOT NULL, source TEXT NOT NULL, actor TEXT NOT NULL, at INTEGER NOT NULL, PRIMARY KEY (tenant_id, memory_id, source)) STRICT;
CREATE INDEX memory_restatements_at ON memory_restatements (tenant_id, at);
CREATE TABLE memory_corrections (seq INTEGER PRIMARY KEY AUTOINCREMENT, tenant_id TEXT NOT NULL, root TEXT NOT NULL, memory_id TEXT NOT NULL, actor TEXT NOT NULL, at INTEGER NOT NULL) STRICT;
CREATE INDEX memory_corrections_root ON memory_corrections (tenant_id, root, at);
CREATE TABLE memory_kept (tenant_id TEXT NOT NULL, memory_id TEXT NOT NULL, actor TEXT NOT NULL, at INTEGER NOT NULL, PRIMARY KEY (tenant_id, memory_id)) STRICT;
CREATE TABLE memory_notices_done (tenant_id TEXT NOT NULL, notice_id TEXT NOT NULL, at INTEGER NOT NULL, PRIMARY KEY (tenant_id, notice_id)) STRICT;
`;

const EVIDENCE = `
ALTER TABLE memory_stats ADD COLUMN opened INTEGER NOT NULL DEFAULT 0;
CREATE TABLE memory_outdated (tenant_id TEXT NOT NULL, memory_id TEXT NOT NULL, at INTEGER NOT NULL, PRIMARY KEY (tenant_id, memory_id)) STRICT;
`;

/**
 * 记忆存储：只做租户隔离，不做可见性判断（那是 MemoryService 的事）。
 * 版本表只追加；唯一的例外是 erase。使用次数单独存放，不产生版本。
 */
/** 写入时找重复与相近条目用，免得每次都把整个范围读一遍。只收现行与待确认的 */
const LOOKUP = `
CREATE TABLE memory_lookup (tenant_id TEXT NOT NULL, memory_id TEXT NOT NULL, namespace TEXT NOT NULL, norm TEXT NOT NULL, terms INTEGER NOT NULL, PRIMARY KEY (tenant_id, memory_id)) STRICT;
CREATE INDEX memory_lookup_norm ON memory_lookup (tenant_id, namespace, norm);
CREATE TABLE memory_terms (tenant_id TEXT NOT NULL, namespace TEXT NOT NULL, term TEXT NOT NULL, memory_id TEXT NOT NULL, PRIMARY KEY (tenant_id, namespace, term, memory_id)) STRICT, WITHOUT ROWID;
CREATE INDEX memory_terms_memory ON memory_terms (tenant_id, memory_id);
`;

const POSTINGS = 100;
const COMPARED = 60;

export class MemoryStore {
	readonly db: TnaDb;

	readonly #promptInUse: PromptInUse;

	constructor(db: TnaDb, promptInUse: PromptInUse = () => false) {
		this.db = db;
		this.#promptInUse = promptInUse;
		// 删除的页要清零，否则硬删除后内容仍留在库文件里
		db.raw.exec("PRAGMA secure_delete=ON");
		db.migrate([{ id: "memory-1", sql: SCHEMA }, { id: "memory-2", sql: PROMPTS }, { id: "memory-3", sql: QUALITY }, { id: "memory-4", sql: EVIDENCE }, { id: "memory-5", sql: LOOKUP }]);
		this.#backfill();
	}

	head(tenantId: string): number {
		return this.db.get<{ n: number }>("SELECT n FROM memory_gseq WHERE tenant_id=?", tenantId)?.n ?? 0;
	}

	/** 写一个新版本（entry.version 与 stats 由存储决定） */
	save(entry: MemoryEntry, actor: Actor): MemoryEntry {
		return this.db.tx(() => {
			const t = entry.tenantId;
			const last = this.db.get<{ v: number | null }>("SELECT MAX(version) AS v FROM memory_versions WHERE tenant_id=? AND id=?", t, entry.id)?.v ?? 0;
			const gseq = this.head(t) + 1;
			this.db.run("INSERT INTO memory_gseq (tenant_id, n) VALUES (?,?) ON CONFLICT (tenant_id) DO UPDATE SET n=excluded.n", t, gseq);
			const next: MemoryEntry = { ...entry, version: last + 1, updatedAt: this.db.clock.now(), stats: ZERO_STATS };
			const json = JSON.stringify(next);
			this.db.run("INSERT INTO memory_versions (tenant_id, id, version, gseq, entry, at, actor) VALUES (?,?,?,?,?,?,?)", t, next.id, next.version, gseq, json, next.updatedAt, `${actor.kind}:${actor.id}`);
			this.db.run("INSERT OR REPLACE INTO memory_current (tenant_id, id, namespace, layer, status, subject, entry) VALUES (?,?,?,?,?,?,?)", t, next.id, next.namespace, next.layer, next.status, next.subject ?? null, json);
			this.#index(next);
			return { ...next, stats: this.#statsOf(t, next.id) };
		});
	}

	#unindex(tenantId: string, id: string): void {
		for (const table of ["memory_lookup", "memory_terms"]) this.db.run(`DELETE FROM ${table} WHERE tenant_id=? AND memory_id=?`, tenantId, id);
	}

	#index(e: MemoryEntry): void {
		this.#unindex(e.tenantId, e.id);
		if (e.status !== "active" && e.status !== "proposed") return;
		// 任务与运行内的条目不参与矛盾比对
		const terms = e.layer === "task" || e.layer === "working" ? [] : [...topic(e.content)];
		this.db.run("INSERT INTO memory_lookup (tenant_id, memory_id, namespace, norm, terms) VALUES (?,?,?,?,?)", e.tenantId, e.id, e.namespace, hashOf(normalizeForDedupe(e.content)), terms.length);
		if (terms.length) this.db.run("INSERT OR IGNORE INTO memory_terms (tenant_id, namespace, term, memory_id) SELECT ?, ?, value, ? FROM json_each(?)", e.tenantId, e.namespace, e.id, JSON.stringify(terms));
	}

	#backfill(): void {
		const missing = this.db.all<{ entry: string }>(`SELECT entry FROM memory_current c WHERE status IN ('active','proposed')
			AND NOT EXISTS (SELECT 1 FROM memory_lookup l WHERE l.tenant_id=c.tenant_id AND l.memory_id=c.id)`);
		if (missing.length) this.db.tx(() => missing.forEach((r) => this.#index(JSON.parse(r.entry) as MemoryEntry)));
	}

	/** 同一范围里正文归一后相同的现行与待确认条目 */
	sameText(ctx: Ctx, namespace: string, content: string): MemoryEntry[] {
		return this.#hydrate(ctx.tenantId, this.db.all<{ entry: string }>(`SELECT c.entry FROM memory_lookup l JOIN memory_current c ON c.tenant_id=l.tenant_id AND c.id=l.memory_id
			WHERE l.tenant_id=? AND l.namespace=? AND l.norm=? ORDER BY c.id`, ctx.tenantId, namespace, hashOf(normalizeForDedupe(content))));
	}

	/**
	 * 同一范围里说的事最相近的几条现行条目：至少共有 minShared 个主题词，按占较短一方的比例排。
	 * 每个词只看一批、只细比其中最像的一批，开销不随范围大小长；范围很大时会漏
	 */
	similar(ctx: Ctx, namespace: string, content: string, minShared: number, limit: number): MemoryEntry[] {
		const terms = topic(content);
		const hits = new Map<string, number>();
		for (const term of terms) {
			for (const r of this.db.all<{ memory_id: string }>("SELECT memory_id FROM memory_terms WHERE tenant_id=? AND namespace=? AND term=? ORDER BY memory_id DESC LIMIT ?", ctx.tenantId, namespace, term, POSTINGS)) {
				hits.set(r.memory_id, (hits.get(r.memory_id) ?? 0) + 1);
			}
		}
		const near = [...hits].sort((a, b) => b[1] - a[1] || (a[0] < b[0] ? 1 : -1)).slice(0, COMPARED);
		return near.flatMap(([id]) => {
			const e = this.get(ctx, id);
			if (e?.status !== "active") return [];
			const theirs = topic(e.content);
			const shared = [...terms].filter((t) => theirs.has(t)).length;
			return shared >= minShared ? [{ e, score: shared / Math.min(terms.size, theirs.size) }] : [];
		}).sort((a, b) => b.score - a.score || (a.e.id < b.e.id ? 1 : -1)).slice(0, limit).map((x) => x.e);
	}

	/** 一个范围里最近写过的现行条目 */
	recent(ctx: Ctx, namespace: string, limit: number): MemoryEntry[] {
		return this.#hydrate(ctx.tenantId, this.db.all<{ entry: string }>("SELECT entry FROM memory_current WHERE rowid IN (SELECT rowid FROM memory_current WHERE tenant_id=? AND namespace=? AND status='active' ORDER BY rowid DESC LIMIT ?) ORDER BY rowid DESC", ctx.tenantId, namespace, limit));
	}

	/** 清单里同时带上、还没人给结论的矛盾对 */
	openConflicts(tenantId: string, ids: readonly string[]): [string, string][] {
		const rows = this.db.all<{ memory_id: string; other_id: string }>(`SELECT DISTINCT memory_id, other_id FROM memory_notices n WHERE tenant_id=? AND kind='possible_conflict'
			AND memory_id IN (SELECT value FROM json_each(?)) AND other_id IN (SELECT value FROM json_each(?))
			AND id NOT IN (SELECT notice_id FROM memory_notices_done WHERE tenant_id=n.tenant_id) ORDER BY memory_id, other_id`, tenantId, JSON.stringify(ids), JSON.stringify(ids));
		return rows.map((r) => [r.memory_id, r.other_id]);
	}

	#statsOf(tenantId: string, id: string): MemoryEntry["stats"] {
		const r = this.db.get<StatsRow>("SELECT * FROM memory_stats WHERE tenant_id=? AND memory_id=?", tenantId, id);
		return r ? toStats(r) : { ...ZERO_STATS };
	}

	#hydrate(tenantId: string, rows: { entry: string }[]): MemoryEntry[] {
		const stats = new Map(this.db.all<StatsRow>("SELECT * FROM memory_stats WHERE tenant_id=?", tenantId).map((r) => [r.memory_id, toStats(r)]));
		return rows.map((r) => {
			const e = JSON.parse(r.entry) as MemoryEntry;
			e.stats = stats.get(e.id) ?? { ...ZERO_STATS };
			return e;
		});
	}

	get(ctx: Ctx, id: string): MemoryEntry | undefined {
		const r = this.db.get<{ entry: string }>("SELECT entry FROM memory_current WHERE tenant_id=? AND id=?", ctx.tenantId, id);
		return r && { ...(JSON.parse(r.entry) as MemoryEntry), stats: this.#statsOf(ctx.tenantId, id) };
	}

	list(ctx: Ctx, filter: MemoryFilter = {}): MemoryEntry[] {
		const where = ["tenant_id=?"];
		const params: SQLInputValue[] = [ctx.tenantId];
		for (const key of ["namespace", "layer", "status", "subject"] as const) {
			const v = filter[key];
			if (v === undefined) continue;
			where.push(`${key}=?`);
			params.push(v);
		}
		return this.#hydrate(ctx.tenantId, this.db.all<{ entry: string }>(`SELECT entry FROM memory_current WHERE ${where.join(" AND ")} ORDER BY id`, ...params));
	}

	history(ctx: Ctx, id: string): MemoryEntry[] {
		return this.#hydrate(ctx.tenantId, this.db.all<{ entry: string }>("SELECT entry FROM memory_versions WHERE tenant_id=? AND id=? ORDER BY version", ctx.tenantId, id));
	}

	version(tenantId: string, id: string, version: number): MemoryEntry | undefined {
		const r = this.db.get<{ entry: string }>("SELECT entry FROM memory_versions WHERE tenant_id=? AND id=? AND version=?", tenantId, id, version);
		return r && (JSON.parse(r.entry) as MemoryEntry);
	}

	/**
	 * 截至 gseq 的条目状态（缺省为当前）。stats 恒为当前值：编译用到的那部分
	 * 随清单记录保存，回放时不从这里取。
	 */
	snapshot(tenantId: string, gseq?: number): MemoryEntry[] {
		const rows = gseq === undefined
			? this.db.all<{ entry: string }>("SELECT entry FROM memory_current WHERE tenant_id=? ORDER BY id", tenantId)
			: this.db.all<{ entry: string }>(
				"SELECT entry FROM memory_versions WHERE tenant_id=? AND gseq IN (SELECT MAX(gseq) FROM memory_versions WHERE tenant_id=? AND gseq<=? GROUP BY id) ORDER BY id",
				tenantId, tenantId, gseq,
			);
		return this.#hydrate(tenantId, rows);
	}

	bumpStats(tenantId: string, id: string, d: { loaded?: number; cited?: number; removed?: number; opened?: number; usedAt?: number }): void {
		this.db.run(
			`INSERT INTO memory_stats (tenant_id, memory_id, loaded, cited, removed, opened, last_used) VALUES (?,?,?,?,?,?,?)
			 ON CONFLICT (tenant_id, memory_id) DO UPDATE SET loaded=loaded+excluded.loaded, cited=cited+excluded.cited, removed=removed+excluded.removed, opened=opened+excluded.opened, last_used=COALESCE(excluded.last_used, last_used)`,
			tenantId, id, d.loaded ?? 0, d.cited ?? 0, d.removed ?? 0, d.opened ?? 0, d.usedAt ?? null,
		);
	}

	/** 返回是否为新增（重复剔除不重复计数） */
	addRemoval(tenantId: string, taskId: string, memoryId: string, actorId: string): boolean {
		return this.db.run("INSERT OR IGNORE INTO memory_removals (tenant_id, task_id, memory_id, by_actor, at) VALUES (?,?,?,?,?)", tenantId, taskId, memoryId, actorId, this.db.clock.now()).changes > 0;
	}

	removals(tenantId: string, taskId: string): string[] {
		return this.db.all<{ memory_id: string }>("SELECT memory_id FROM memory_removals WHERE tenant_id=? AND task_id=? ORDER BY memory_id", tenantId, taskId).map((r) => r.memory_id);
	}

	addNotice(tenantId: string, n: Omit<MemoryNotice, "id" | "at">): MemoryNotice {
		const notice = { id: this.db.newId("ntc"), at: this.db.clock.now(), ...n };
		this.db.run("INSERT INTO memory_notices (tenant_id, id, recipient, kind, memory_id, other_id, message, at) VALUES (?,?,?,?,?,?,?,?)", tenantId, notice.id, n.recipient, n.kind, n.memoryId, n.otherId, n.message, notice.at);
		return notice;
	}

	notices(tenantId: string, recipient: string): MemoryNotice[] {
		return this.db.all<{ id: string; at: number; recipient: string; kind: MemoryNotice["kind"]; memory_id: string; other_id: string; message: string }>(
			"SELECT * FROM memory_notices WHERE tenant_id=? AND recipient=? AND id NOT IN (SELECT notice_id FROM memory_notices_done WHERE tenant_id=memory_notices.tenant_id) ORDER BY at, id", tenantId, recipient,
		).map((r) => ({ id: r.id, at: r.at, recipient: r.recipient, kind: r.kind, memoryId: r.memory_id, otherId: r.other_id, message: r.message }));
	}

	closeNotice(tenantId: string, recipient: string, id: string): boolean {
		if (!this.db.get("SELECT 1 AS ok FROM memory_notices WHERE tenant_id=? AND id=? AND recipient=?", tenantId, id, recipient)) return false;
		this.db.run("INSERT OR IGNORE INTO memory_notices_done (tenant_id, notice_id, at) VALUES (?,?,?)", tenantId, id, this.db.clock.now());
		return true;
	}

	/** 一对矛盾已有结论：收到过通知的人都不必再处理 */
	closePair(tenantId: string, a: string, b: string): void {
		this.db.run("INSERT OR IGNORE INTO memory_notices_done (tenant_id, notice_id, at) SELECT tenant_id, id, ? FROM memory_notices WHERE tenant_id=? AND kind='possible_conflict' AND ((memory_id=? AND other_id=?) OR (memory_id=? AND other_id=?))",
			this.db.clock.now(), tenantId, a, b, b, a);
	}

	/** 人又说了一遍已经入库的内容；同一句话只记一次 */
	addRestatement(tenantId: string, memoryId: string, source: string, actor: string): void {
		this.db.run("INSERT OR IGNORE INTO memory_restatements (tenant_id, memory_id, source, actor, at) VALUES (?,?,?,?,?)", tenantId, memoryId, source, actor, this.db.clock.now());
	}

	addCorrection(tenantId: string, root: string, memoryId: string, actor: string): void {
		this.db.run("INSERT INTO memory_corrections (tenant_id, root, memory_id, actor, at) VALUES (?,?,?,?,?)", tenantId, root, memoryId, actor, this.db.clock.now());
	}

	/** 清理队列里人看过、决定留着的 */
	keep(tenantId: string, memoryId: string, actor: string): void {
		this.db.run("INSERT OR REPLACE INTO memory_kept (tenant_id, memory_id, actor, at) VALUES (?,?,?,?)", tenantId, memoryId, actor, this.db.clock.now());
	}

	keptAt(tenantId: string, memoryId: string): number | undefined {
		return this.db.get<{ at: number }>("SELECT at FROM memory_kept WHERE tenant_id=? AND memory_id=?", tenantId, memoryId)?.at;
	}

	setOutdated(tenantId: string, memoryId: string, on: boolean): void {
		if (on) this.db.run("INSERT OR IGNORE INTO memory_outdated (tenant_id, memory_id, at) VALUES (?,?,?)", tenantId, memoryId, this.db.clock.now());
		else this.db.run("DELETE FROM memory_outdated WHERE tenant_id=? AND memory_id=?", tenantId, memoryId);
	}

	isOutdated(tenantId: string, memoryId: string): boolean {
		return this.db.get("SELECT 1 AS ok FROM memory_outdated WHERE tenant_id=? AND memory_id=?", tenantId, memoryId) !== undefined;
	}

	putManifest(record: ManifestRecord): void {
		this.db.run("INSERT OR REPLACE INTO memory_manifests (tenant_id, id, record) VALUES (?,?,?)", record.manifest.tenantId, record.manifest.id, JSON.stringify(record));
	}

	getManifest(tenantId: string, id: string): ManifestRecord | undefined {
		const r = this.db.get<{ record: string }>("SELECT record FROM memory_manifests WHERE tenant_id=? AND id=?", tenantId, id);
		return r && (JSON.parse(r.record) as ManifestRecord);
	}

	/** 装过这一条的所有清单记录 */
	manifestsWith(tenantId: string, memoryId: string): ManifestRecord[] {
		return this.db.all<{ record: string }>("SELECT record FROM memory_manifests WHERE tenant_id=? AND instr(record, ?) > 0 ORDER BY id", tenantId, `"memoryId":${JSON.stringify(memoryId)}`)
			.map((r) => JSON.parse(r.record) as ManifestRecord);
	}

	idempotent(tenantId: string, key: string): { hash: string; memoryId: string } | undefined {
		const r = this.db.get<{ hash: string; memory_id: string }>("SELECT hash, memory_id FROM memory_idempotency WHERE tenant_id=? AND key=?", tenantId, key);
		return r && { hash: r.hash, memoryId: r.memory_id };
	}

	remember(tenantId: string, key: string, hash: string, memoryId: string): void {
		this.db.run("INSERT INTO memory_idempotency (tenant_id, key, hash, memory_id) VALUES (?,?,?,?)", tenantId, key, hash, memoryId);
	}

	/** 记下哪份清单进了哪份提示词，erase 时才找得到含该条目的提示词 */
	linkPrompt(tenantId: string, manifestId: string, blob: string): string {
		this.db.run("INSERT OR IGNORE INTO memory_prompts (tenant_id, manifest_id, blob) VALUES (?,?,?)", tenantId, manifestId, blob);
		return blob;
	}

	purgePrompts(tenantId: string): void {
		const due = this.db.all<{ blob: string }>("SELECT blob FROM memory_purge WHERE tenant_id=?", tenantId).filter((r) => !this.#promptInUse(tenantId, r.blob));
		if (due.length === 0) return;
		this.db.tx(() => {
			for (const { blob } of due) {
				this.db.run("DELETE FROM tna_blobs WHERE tenant_id=? AND sha256=?", tenantId, blob);
				for (const table of ["memory_purge", "memory_prompts"]) this.db.run(`DELETE FROM ${table} WHERE tenant_id=? AND blob=?`, tenantId, blob);
			}
			this.#compact();
		});
	}

	#compact(): void {
		this.db.afterCommit(() => this.db.raw.exec("VACUUM; PRAGMA wal_checkpoint(TRUNCATE);"));
	}

	isErased(tenantId: string, id: string): boolean {
		return this.db.get("SELECT 1 AS ok FROM memory_erased WHERE tenant_id=? AND id=?", tenantId, id) !== undefined;
	}

	/**
	 * 不可恢复地删除：全部版本、投影、统计、幂等记录、历史清单里的副本，以及装载过它的提示词
	 *（运行仍需要的，运行结束后删）；只留无内容的墓碑。任务事件、agent 产物与执行端自己的会话记录不在此列。
	 * 提交后 VACUUM 并截断 WAL，使旧页不残留在磁盘文件里。
	 */
	erase(ctx: Ctx, id: string): void {
		const t = ctx.tenantId;
		this.db.tx(() => {
			for (const table of ["memory_versions", "memory_current"]) this.db.run(`DELETE FROM ${table} WHERE tenant_id=? AND id=?`, t, id);
			this.#unindex(t, id);
			for (const table of ["memory_stats", "memory_idempotency", "memory_restatements", "memory_corrections", "memory_kept", "memory_outdated"]) this.db.run(`DELETE FROM ${table} WHERE tenant_id=? AND memory_id=?`, t, id);
			for (const row of this.db.all<{ record: string }>("SELECT record FROM memory_manifests WHERE tenant_id=? AND instr(record, ?) > 0", t, id)) {
				const record = JSON.parse(row.record) as ManifestRecord;
				for (const item of record.manifest.items) {
					if (item.memoryId !== id) continue;
					item.content = ERASED;
					item.source = { kind: item.source.kind, ref: ERASED };
					item.reason = ERASED;
					if (item.usage) item.usage.influencedSteps = [];
				}
				if (record.manifest.items.some((i) => i.memoryId === id)) {
					this.db.run("INSERT OR IGNORE INTO memory_purge (tenant_id, blob) SELECT tenant_id, blob FROM memory_prompts WHERE tenant_id=? AND manifest_id=?", t, record.manifest.id);
				}
				this.putManifest(record);
			}
			this.db.run("INSERT OR IGNORE INTO memory_erased (tenant_id, id, at, actor) VALUES (?,?,?,?)", t, id, this.db.clock.now(), `${ctx.actor.kind}:${ctx.actor.id}`);
			this.purgePrompts(t);
			this.#compact();
		});
	}
}
