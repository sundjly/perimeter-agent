/**
 * 整租户导出（PRD §5.4、§10.2）：一份 NDJSON，每行 {type, data}，末行带行数与校验和。
 * 事件与管理审计带着原来的哈希链，拿到文件的人用 scripts/tna-verify-export.ts 就能独立验证。
 * 个人记忆不在里面：管理员看不到别人的个人记忆，导出不能成为绕过它的路；本人可以自己导出。
 */
import { createHash } from "node:crypto";
import { canonicalJson, hashOf, type TnaDb } from "../db.ts";
import type { TenantConfig } from "../orchestrator/commands.ts";
import { applyEvent } from "../task/machine.ts";
import type { Actor, MemoryEntry, Task, TaskEvent } from "../types.ts";
import type { AccessTokens } from "./tokens.ts";
import { type AdminAudit, type AuditEntry, auditHash } from "./audit.ts";
import type { BaselineStore } from "./baseline.ts";
import type { SizeReviews } from "./sizing.ts";
import type { Outbound } from "./outbound.ts";

export const EXPORT_FORMAT = "tna-tenant-export";
export const EXPORT_VERSION = 1;
const PAGE = 500;
const WITHHELD = "[个人记忆，未导出]";
const personal = (namespace: string): boolean => namespace.startsWith("user:");

interface EventRow { task_id: string; seq: number; gseq: number; at: number; actor: string; body: string; prev_hash: string; hash: string }

export interface ExportDeps { db: TnaDb; audit: AdminAudit; baselines: BaselineStore; sizes: SizeReviews; tokens: AccessTokens; outbound: Outbound; tenants: readonly TenantConfig[] }

/** 产出的每一项都是一整行（含换行）。中途有新写入也没关系：事件与审计都截到开头那一刻 */
export function* exportTenant(deps: ExportDeps, tenantId: string, opts: { blobs?: boolean; by: Actor }): Generator<string> {
	const { db } = deps;
	const hash = createHash("sha256");
	const counts: Record<string, number> = {};
	const line = (type: string, data: unknown): string => {
		const text = `${JSON.stringify({ type, data })}\n`;
		hash.update(text);
		counts[type] = (counts[type] ?? 0) + 1;
		return text;
	};
	const head = db.get<{ m: number }>("SELECT COALESCE(MAX(gseq), 0) AS m FROM tna_task_events WHERE tenant_id=?", tenantId)!.m;
	const auditHead = deps.audit.list(tenantId, { limit: 1 })[0]?.seq ?? 0;
	const tenant = deps.tenants.find((t) => t.id === tenantId);
	const withheld = db.get<{ n: number }>("SELECT COUNT(*) AS n FROM memory_versions WHERE tenant_id=? AND json_extract(entry, '$.namespace') LIKE 'user:%'", tenantId)!.n;
	yield line("header", { format: EXPORT_FORMAT, version: EXPORT_VERSION, tenantId, at: db.clock.now(), by: opts.by, gseq: head, auditSeq: auditHead, blobs: opts.blobs ?? false, withheldPersonalMemoryVersions: withheld });
	if (tenant) yield line("tenant_config", tenant);

	/** 按主键翻页，不在内存里攒整张表 */
	function* pages<T extends { k: string | number }>(sql: string, first: string | number, ...extra: (string | number)[]): Generator<T> {
		for (let after: string | number = first; ;) {
			const rows = db.all<T & Record<string, unknown>>(`${sql} LIMIT ${PAGE}`, tenantId, after, ...extra);
			yield* rows;
			if (rows.length < PAGE) return;
			after = rows.at(-1)!.k;
		}
	}

	for (const { k, data } of pages<{ k: string; data: string }>("SELECT id AS k, data FROM tna_tasks WHERE tenant_id=? AND id>? ORDER BY id", "")) {
		const last = db.get<EventRow>("SELECT * FROM tna_task_events WHERE tenant_id=? AND task_id=? AND gseq<=? ORDER BY seq DESC LIMIT 1", tenantId, k, head);
		if (!last) continue;
		yield line("task", { id: k, events: last.seq, lastHash: last.hash, projection: JSON.parse(data) as unknown });
	}
	for (const e of pages<EventRow & { k: number }>("SELECT *, gseq AS k FROM tna_task_events WHERE tenant_id=? AND gseq>? AND gseq<=? ORDER BY gseq", 0, head)) {
		yield line("event", { tenantId, taskId: e.task_id, seq: e.seq, gseq: e.gseq, at: e.at, actor: JSON.parse(e.actor) as unknown, body: JSON.parse(e.body) as unknown, prevHash: e.prev_hash, hash: e.hash });
	}
	for (const { entry, actor } of pages<{ k: number; entry: string; actor: string }>("SELECT gseq AS k, entry, actor FROM memory_versions WHERE tenant_id=? AND gseq>? ORDER BY gseq", 0)) {
		const memory = JSON.parse(entry) as MemoryEntry;
		if (!personal(memory.namespace)) yield line("memory", { writtenBy: actor, entry: memory });
	}
	for (const { record } of pages<{ k: string; record: string }>("SELECT id AS k, record FROM memory_manifests WHERE tenant_id=? AND id>? ORDER BY id", "")) {
		// 清单里抄着当时装载的原文，个人记忆在这里也要遮掉
		yield line("manifest", JSON.parse(record, (_key, value: unknown) => {
			const v = value as { namespace?: unknown } | null;
			return v !== null && typeof v === "object" && typeof v.namespace === "string" && personal(v.namespace) ? { ...v, content: WITHHELD, source: { kind: "human_stated", ref: WITHHELD }, reason: WITHHELD } : value;
		}));
	}
	for (const g of db.all("SELECT task_type, repo, level, confirmed_by, confirmed_at, status, status_reason, sample_rate FROM review_grants WHERE tenant_id=? ORDER BY task_type, repo", tenantId)) yield line("grant", g);
	for (const g of db.all("SELECT * FROM review_grant_history WHERE tenant_id=? ORDER BY seq", tenantId)) yield line("grant_history", g);
	for (const p of db.all("SELECT * FROM review_proposals WHERE tenant_id=? ORDER BY created_at, id", tenantId)) yield line("policy_proposal", p);
	for (const project of deps.baselines.projects(tenantId)) {
		for (const b of deps.baselines.list(tenantId, project)) yield line("baseline", { ...b, records: deps.baselines.records(tenantId, project, b.version) });
	}
	for (const r of deps.sizes.all(tenantId)) yield line("size_review", r);
	for (const t of deps.tokens.list(tenantId)) yield line("access_token", t);
	for (const s of deps.outbound.list(tenantId)) yield line("webhook", { ...s, url: new URL(s.url).origin });
	for (let from = 0; from < auditHead;) {
		const page = deps.audit.since(tenantId, from, PAGE).filter((e) => e.seq <= auditHead);
		if (page.length === 0) break;
		for (const e of page) yield line("audit", e);
		from = page.at(-1)!.seq;
	}
	if (opts.blobs) {
		// 整段提示词里拼着个人记忆，跳过
		for (const b of pages<{ k: string; media_type: string; bytes: Uint8Array }>(
			"SELECT sha256 AS k, media_type, bytes FROM tna_blobs AS b WHERE tenant_id=? AND sha256>? AND NOT EXISTS (SELECT 1 FROM memory_prompts p WHERE p.tenant_id=b.tenant_id AND p.blob=b.sha256) ORDER BY sha256", "")) {
			yield line("blob", { sha256: b.k, mediaType: b.media_type, base64: Buffer.from(b.bytes).toString("base64") });
		}
	}
	const total = Object.values(counts).reduce((a, b) => a + b, 0);
	yield `${JSON.stringify({ type: "footer", data: { lines: total, counts, sha256: hash.digest("hex") } })}\n`;
}

/** 只按 \n 断行：node 的 readline 还会在 U+2028 处断开，而它可以合法地出现在 JSON 字符串里 */
export async function* splitLines(chunks: AsyncIterable<string>): AsyncGenerator<string> {
	let rest = "";
	for await (const chunk of chunks) {
		const parts = (rest + chunk).split("\n");
		rest = parts.pop()!;
		yield* parts;
	}
	if (rest !== "") yield rest;
}

export interface ExportCheck { ok: boolean; tenantId?: string; lines: number; tasks: number; events: number; audit: number; problems: string[] }

/** 独立校验一份导出：完整性（末行校验和）、每个任务的事件链、管理审计链、附件内容。 */
export async function verifyExport(lines: AsyncIterable<string> | Iterable<string>): Promise<ExportCheck> {
	const problems: string[] = [];
	const add = (why: string) => { if (problems.length < 100) problems.push(why); };
	const hash = createHash("sha256");
	const chains = new Map<string, { seq: number; hash: string }>();
	const tasks = new Map<string, { events: number; lastHash: string; projection: { version?: number } }>();
	const broken = new Set<string>();
	const replayed = new Map<string, Task | undefined>();
	const counts: Record<string, number> = {};
	let audit = { seq: 0, hash: "" };
	let header: { format?: unknown; version?: unknown; tenantId?: string; auditSeq?: number } | undefined;
	let footer: { lines?: number; counts?: Record<string, number>; sha256?: string } | undefined;
	let n = 0;
	for await (const text of lines) {
		if (text === "") continue;
		if (footer) { add("末行之后还有内容"); break; }
		let row: { type?: unknown; data?: unknown };
		try {
			row = JSON.parse(text) as typeof row;
			if (row === null || typeof row !== "object" || typeof row.type !== "string" || row.data === null || typeof row.data !== "object") throw new SyntaxError();
		} catch (err) {
			if (!(err instanceof SyntaxError)) throw err;
			add(`第 ${n + 1} 行不是合法的记录`);
			hash.update(`${text}\n`);
			n++;
			continue;
		}
		if (row.type === "footer") { footer = row.data as NonNullable<typeof footer>; continue; }
		n++;
		hash.update(`${text}\n`);
		counts[row.type as string] = (counts[row.type as string] ?? 0) + 1;
		if (n === 1) {
			header = row.data as NonNullable<typeof header>;
			if (row.type !== "header" || header.format !== EXPORT_FORMAT || header.version !== EXPORT_VERSION) add("首行不是可识别的导出头");
		} else if (row.type === "task") {
			const t = row.data as { id: string; events: number; lastHash: string; projection: { version?: number } };
			tasks.set(t.id, t);
		} else if (row.type === "event") {
			const { hash: own, ...rest } = row.data as { hash: string; taskId: string; tenantId: string; seq: number; prevHash: string };
			const last = chains.get(rest.taskId) ?? { seq: 0, hash: "" };
			if (rest.tenantId !== header?.tenantId || rest.seq !== last.seq + 1 || rest.prevHash !== last.hash || hashOf(rest) !== own) {
				add(`任务 ${rest.taskId} 的事件链在第 ${rest.seq} 条对不上`);
				broken.add(rest.taskId);
			// 链断了就没法接着重放
			} else if (!broken.has(rest.taskId)) replayed.set(rest.taskId, applyEvent(replayed.get(rest.taskId), row.data as TaskEvent));
			chains.set(rest.taskId, { seq: rest.seq, hash: own });
		} else if (row.type === "audit") {
			const e = row.data as AuditEntry;
			if (e.seq !== audit.seq + 1 || e.prevHash !== audit.hash || auditHash(header?.tenantId ?? "", e) !== e.hash) add(`管理审计链在第 ${e.seq} 条对不上`);
			audit = { seq: e.seq, hash: e.hash };
		} else if (row.type === "blob") {
			const b = row.data as { sha256: string; base64: string };
			if (createHash("sha256").update(Buffer.from(String(b.base64), "base64")).digest("hex") !== b.sha256) add(`附件 ${b.sha256} 的内容对不上`);
		}
	}
	for (const [id, t] of tasks) {
		const chain = chains.get(id);
		if (chain?.seq !== t.events || chain.hash !== t.lastHash) add(`任务 ${id} 的事件不完整`);
		// 导出期间又有新进展的任务，状态比事件新，不比
		else if (!broken.has(id) && t.projection.version === t.events && canonicalJson(replayed.get(id) ?? null) !== canonicalJson(t.projection)) add(`任务 ${id} 重放后与导出的状态不一致`);
	}
	for (const id of chains.keys()) if (!tasks.has(id)) add(`事件指向了不存在的任务 ${id}`);
	if (header && header.auditSeq !== audit.seq) add("管理审计不完整");
	if (!footer) add("缺少末行：文件没有传完");
	else if (footer.lines !== n || footer.sha256 !== hash.digest("hex")) add("整份校验和对不上：内容被改过或缺行");
	return { ok: problems.length === 0, ...(header?.tenantId ? { tenantId: header.tenantId } : {}), lines: n, tasks: tasks.size, events: counts.event ?? 0, audit: audit.seq, problems };
}
