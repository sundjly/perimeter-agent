/** 集成自己的持久状态：重启后从这里接着做。任务上的事实仍以事件为准。 */
import type { TnaDb } from "../db.ts";
import { RemoteError } from "./http.ts";
import type { HookEvent } from "./events.ts";

const SCHEMA = `
CREATE TABLE IF NOT EXISTS tna_int_pulls (tenant_id TEXT NOT NULL, task_id TEXT NOT NULL, repo TEXT NOT NULL, number INTEGER NOT NULL, watch TEXT NOT NULL, quiet INTEGER NOT NULL DEFAULT 0, next_at INTEGER, PRIMARY KEY (tenant_id, task_id, repo)) STRICT;
CREATE TABLE IF NOT EXISTS tna_int_inbound (tenant_id TEXT NOT NULL, source TEXT NOT NULL, delivery_id TEXT NOT NULL, project TEXT NOT NULL, event TEXT NOT NULL, status TEXT NOT NULL, attempts INTEGER NOT NULL DEFAULT 0, next_at INTEGER NOT NULL, error TEXT, at INTEGER NOT NULL, PRIMARY KEY (tenant_id, source, delivery_id)) STRICT;
CREATE INDEX IF NOT EXISTS tna_int_inbound_due ON tna_int_inbound (status, next_at);
CREATE TABLE IF NOT EXISTS tna_int_incidents (tenant_id TEXT NOT NULL, source TEXT NOT NULL, key TEXT NOT NULL, task_id TEXT NOT NULL, occurrence TEXT NOT NULL, PRIMARY KEY (tenant_id, source, key)) STRICT;
CREATE TABLE IF NOT EXISTS tna_int_links (tenant_id TEXT NOT NULL, source TEXT NOT NULL, key TEXT NOT NULL, ref TEXT NOT NULL, task_id TEXT NOT NULL, title TEXT NOT NULL, body TEXT NOT NULL, closed INTEGER NOT NULL, updated_at INTEGER NOT NULL, comment_id TEXT, pushed TEXT, dirty INTEGER NOT NULL DEFAULT 1, attempts INTEGER NOT NULL DEFAULT 0, next_at INTEGER NOT NULL DEFAULT 0, error TEXT, PRIMARY KEY (tenant_id, source, key)) STRICT;
CREATE INDEX IF NOT EXISTS tna_int_links_task ON tna_int_links (tenant_id, task_id);
CREATE TABLE IF NOT EXISTS tna_int_state (tenant_id TEXT NOT NULL, id TEXT NOT NULL, cursor TEXT, ok_at INTEGER, error TEXT, error_at INTEGER, attempts INTEGER NOT NULL DEFAULT 0, next_at INTEGER NOT NULL DEFAULT 0, PRIMARY KEY (tenant_id, id)) STRICT;
CREATE TABLE IF NOT EXISTS tna_int_attention (tenant_id TEXT NOT NULL, task_id TEXT NOT NULL, PRIMARY KEY (tenant_id, task_id)) STRICT;
`;

export interface PullRow { tenant_id: string; task_id: string; repo: string; number: number; watch: string; quiet: number }
export interface InboundRow { tenant_id: string; source: string; delivery_id: string; project: string; event: string; attempts: number }
export interface LinkRow {
	tenant_id: string; source: string; key: string; ref: string; task_id: string; title: string; body: string; closed: number; updated_at: number;
	comment_id: string | null; pushed: string | null; attempts: number; error: string | null;
}
export interface StateRow { id: string; cursor: string | null; ok_at: number | null; error: string | null; error_at: number | null; attempts: number; next_at: number }

const MIN = 60_000;
const DAY = 24 * 60 * MIN;
/** 处理过的来稿留这么久用于去重：远长于各家的重投窗口 */
const KEEP_INBOUND = 30 * DAY;

/** 指数退避，封顶 1 小时；对方给了时间就听对方的 */
export const backoff = (err: unknown, attempts: number, now: number, base = MIN): number =>
	Math.max(now + Math.min(60 * MIN, base * 2 ** Math.min(attempts, 10)), err instanceof RemoteError ? err.retryAt ?? 0 : 0);

export class IntegrationStore {
	readonly db: TnaDb;

	constructor(db: TnaDb) {
		this.db = db;
		db.migrate([{ id: "integrations-1", sql: SCHEMA }]);
	}
	get now(): number {
		return this.db.clock.now();
	}

	attention(tenantId: string): string[] {
		return this.db.all<{ task_id: string }>("SELECT task_id FROM tna_int_attention WHERE tenant_id=?", tenantId).map((r) => r.task_id);
	}
	setAttention(tenantId: string, taskId: string, open: boolean): void {
		this.db.run(open ? "INSERT OR IGNORE INTO tna_int_attention (tenant_id, task_id) VALUES (?,?)" : "DELETE FROM tna_int_attention WHERE tenant_id=? AND task_id=?", tenantId, taskId);
	}

	// ───── 来稿 ─────

	/** 先落库再应答：对方收到 202 之后，崩溃也不会丢 */
	receive(tenantId: string, source: string, deliveryId: string, project: string, events: HookEvent[]): boolean {
		return this.db.tx(() => {
			let fresh = false;
			this.db.run("DELETE FROM tna_int_inbound WHERE tenant_id=? AND status='done' AND at<?", tenantId, this.now - KEEP_INBOUND);
			// 没有要处理的也记一笔，界面据此知道 webhook 是通的
			for (const [i, event] of (events.length ? events : [undefined]).entries()) {
				const { changes } = this.db.run("INSERT OR IGNORE INTO tna_int_inbound (tenant_id, source, delivery_id, project, event, status, next_at, at) VALUES (?,?,?,?,?,?,?,?)",
					tenantId, source, `${deliveryId}#${i}`, project, JSON.stringify(event ?? null), event ? "pending" : "done", this.now, this.now);
				fresh ||= changes > 0;
			}
			return fresh;
		});
	}
	dueInbound(): InboundRow[] {
		return this.db.all<InboundRow>("SELECT tenant_id, source, delivery_id, project, event, attempts FROM tna_int_inbound WHERE status IN ('pending','failed') AND next_at<=? ORDER BY at, rowid LIMIT 200", this.now);
	}
	settleInbound(row: InboundRow, err?: { message: string; cause: unknown }): void {
		const where = [row.tenant_id, row.source, row.delivery_id] as const;
		if (!err) this.db.run("UPDATE tna_int_inbound SET status='done', event='null', error=NULL WHERE tenant_id=? AND source=? AND delivery_id=?", ...where);
		else this.db.run("UPDATE tna_int_inbound SET status='failed', attempts=attempts+1, error=?, next_at=? WHERE tenant_id=? AND source=? AND delivery_id=?", err.message, backoff(err.cause, row.attempts, this.now), ...where);
	}
	inboundStats(tenantId: string, source: string): { last: number | null; failed: number; error: string | null } {
		return this.db.get("SELECT max(at) AS last, count(*) FILTER (WHERE status='failed') AS failed, max(error) AS error FROM tna_int_inbound WHERE tenant_id=? AND source=?", tenantId, source)!;
	}
	retryInbound(tenantId: string, source: string): void {
		this.db.run("UPDATE tna_int_inbound SET next_at=0 WHERE tenant_id=? AND source=? AND status='failed'", tenantId, source);
	}

	incident(tenantId: string, source: string, key: string): { task_id: string; occurrence: string } | undefined {
		return this.db.get("SELECT task_id, occurrence FROM tna_int_incidents WHERE tenant_id=? AND source=? AND key=?", tenantId, source, key);
	}
	saveIncident(tenantId: string, source: string, key: string, taskId: string, occurrence: string): void {
		this.db.run("INSERT INTO tna_int_incidents (tenant_id, source, key, task_id, occurrence) VALUES (?,?,?,?,?) ON CONFLICT (tenant_id, source, key) DO UPDATE SET task_id=excluded.task_id, occurrence=excluded.occurrence", tenantId, source, key, taskId, occurrence);
	}

	// ───── PR ─────

	watchPull(tenantId: string, taskId: string, repo: string, number: number): void {
		this.db.run("INSERT INTO tna_int_pulls (tenant_id, task_id, repo, number, watch, next_at) VALUES (?,?,?,?,'{}',?) ON CONFLICT (tenant_id, task_id, repo) DO UPDATE SET number=excluded.number, watch='{}', next_at=excluded.next_at", tenantId, taskId, repo, number, this.now);
	}
	duePulls(): PullRow[] {
		return this.db.all<PullRow>("SELECT tenant_id, task_id, repo, number, watch, quiet FROM tna_int_pulls WHERE next_at<=? ORDER BY next_at LIMIT 100", this.now);
	}
	pull(tenantId: string, repo: string, number: number): PullRow | undefined {
		return this.db.get<PullRow>("SELECT tenant_id, task_id, repo, number, watch, quiet FROM tna_int_pulls WHERE tenant_id=? AND repo=? AND number=?", tenantId, repo, number);
	}
	openPulls(tenantId: string, repo: string): PullRow[] {
		return this.db.all<PullRow>("SELECT tenant_id, task_id, repo, number, watch, quiet FROM tna_int_pulls WHERE tenant_id=? AND repo=? AND next_at IS NOT NULL", tenantId, repo);
	}
	savePull(row: PullRow, watch: unknown, quiet: number, nextAt: number | null): void {
		this.db.run("UPDATE tna_int_pulls SET watch=?, quiet=?, next_at=? WHERE tenant_id=? AND task_id=? AND repo=?", JSON.stringify(watch), quiet, nextAt, row.tenant_id, row.task_id, row.repo);
	}
	wakePull(row: Pick<PullRow, "tenant_id" | "task_id" | "repo">): void {
		this.db.run("UPDATE tna_int_pulls SET next_at=0, quiet=0 WHERE tenant_id=? AND task_id=? AND repo=?", row.tenant_id, row.task_id, row.repo);
	}

	// ───── 需求 ─────

	link(tenantId: string, source: string, key: string): LinkRow | undefined {
		return this.db.get<LinkRow>("SELECT * FROM tna_int_links WHERE tenant_id=? AND source=? AND key=?", tenantId, source, key);
	}
	links(tenantId: string, source: string): LinkRow[] {
		return this.db.all<LinkRow>("SELECT * FROM tna_int_links WHERE tenant_id=? AND source=?", tenantId, source);
	}
	saveLink(l: { tenantId: string; source: string; key: string; ref: string; taskId: string; title: string; body: string; closed: boolean; updatedAt: number }, renew: boolean): void {
		this.db.run(`INSERT INTO tna_int_links (tenant_id, source, key, ref, task_id, title, body, closed, updated_at) VALUES (?,?,?,?,?,?,?,?,?)
			ON CONFLICT (tenant_id, source, key) DO UPDATE SET task_id=excluded.task_id, title=excluded.title, body=excluded.body, closed=excluded.closed, updated_at=excluded.updated_at${renew ? ", comment_id=NULL, pushed=NULL, dirty=1" : ""}`,
			l.tenantId, l.source, l.key, l.ref, l.taskId, l.title, l.body, l.closed ? 1 : 0, l.updatedAt);
	}
	touch(tenantId: string, taskIds: string[]): void {
		for (const id of taskIds) this.db.run("UPDATE tna_int_links SET dirty=1 WHERE tenant_id=? AND task_id=?", tenantId, id);
	}
	touchAll(): void {
		this.db.run("UPDATE tna_int_links SET dirty=1");
	}
	dueLinks(): LinkRow[] {
		return this.db.all<LinkRow>("SELECT * FROM tna_int_links WHERE dirty=1 AND next_at<=? LIMIT 200", this.now);
	}
	/** 先清标记再发请求：发请求期间又变了的会重新打上 */
	claimLink(l: LinkRow): void {
		this.db.run("UPDATE tna_int_links SET dirty=0 WHERE tenant_id=? AND source=? AND key=?", l.tenant_id, l.source, l.key);
	}
	setComment(l: LinkRow, commentId: string): void {
		this.db.run("UPDATE tna_int_links SET comment_id=? WHERE tenant_id=? AND source=? AND key=? AND task_id=?", commentId, l.tenant_id, l.source, l.key, l.task_id);
	}
	settleLink(l: LinkRow, out: { pushed: string } | { error: string; cause: unknown }): void {
		const where = [l.tenant_id, l.source, l.key, l.task_id] as const;
		if ("pushed" in out) this.db.run("UPDATE tna_int_links SET pushed=?, attempts=0, next_at=0, error=NULL WHERE tenant_id=? AND source=? AND key=? AND task_id=?", out.pushed, ...where);
		else this.db.run("UPDATE tna_int_links SET dirty=1, attempts=attempts+1, next_at=?, error=? WHERE tenant_id=? AND source=? AND key=? AND task_id=?", backoff(out.cause, l.attempts, this.now), out.error, ...where);
	}
	retryLinks(tenantId: string, source: string): void {
		this.db.run("UPDATE tna_int_links SET next_at=0 WHERE tenant_id=? AND source=?", tenantId, source);
	}

	// ───── 连接状态 ─────

	state(tenantId: string, id: string): StateRow {
		return this.db.get<StateRow>("SELECT id, cursor, ok_at, error, error_at, attempts, next_at FROM tna_int_state WHERE tenant_id=? AND id=?", tenantId, id)
			?? { id, cursor: null, ok_at: null, error: null, error_at: null, attempts: 0, next_at: 0 };
	}
	ok(tenantId: string, id: string, opts: { cursor?: string; nextAt?: number } = {}): void {
		this.db.run(`INSERT INTO tna_int_state (tenant_id, id, cursor, ok_at, next_at) VALUES (?,?,?,?,?)
			ON CONFLICT (tenant_id, id) DO UPDATE SET cursor=coalesce(excluded.cursor, cursor), ok_at=excluded.ok_at, error=NULL, error_at=NULL, attempts=0, next_at=excluded.next_at`,
			tenantId, id, opts.cursor ?? null, this.now, opts.nextAt ?? 0);
	}
	failed(tenantId: string, id: string, message: string, nextAt: number): void {
		this.db.run(`INSERT INTO tna_int_state (tenant_id, id, error, error_at, attempts, next_at) VALUES (?,?,?,?,1,?)
			ON CONFLICT (tenant_id, id) DO UPDATE SET error=excluded.error, error_at=excluded.error_at, attempts=attempts+1, next_at=excluded.next_at`,
			tenantId, id, message, this.now, nextAt);
	}
	wake(tenantId: string, id: string): void {
		this.db.run("UPDATE tna_int_state SET next_at=0 WHERE tenant_id=? AND id=?", tenantId, id);
	}
}
