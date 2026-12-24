/** 管理审计：配置性操作（授权、策略、令牌、基线、导出）各记一条。只追加，按租户成哈希链。 */
import { canonicalJson, hashOf, type TnaDb } from "../db.ts";
import type { Actor, Ctx } from "../types.ts";

export interface AuditEntry {
	seq: number;
	at: number;
	actor: Actor;
	/** 点分的动作名，如 token.created */
	action: string;
	target: string;
	detail: Record<string, unknown>;
	prevHash: string;
	hash: string;
}

const SQL = `
CREATE TABLE IF NOT EXISTS tna_admin_audit (tenant_id TEXT NOT NULL, seq INTEGER NOT NULL, at INTEGER NOT NULL, actor TEXT NOT NULL, action TEXT NOT NULL, target TEXT NOT NULL,
	detail TEXT NOT NULL, prev_hash TEXT NOT NULL, hash TEXT NOT NULL, PRIMARY KEY (tenant_id, seq)) STRICT;
CREATE TRIGGER IF NOT EXISTS tna_admin_audit_no_update BEFORE UPDATE ON tna_admin_audit BEGIN SELECT RAISE(ABORT, 'admin_audit 只追加'); END;
CREATE TRIGGER IF NOT EXISTS tna_admin_audit_no_delete BEFORE DELETE ON tna_admin_audit BEGIN SELECT RAISE(ABORT, 'admin_audit 只追加'); END;
CREATE TRIGGER IF NOT EXISTS tna_admin_audit_no_replace BEFORE INSERT ON tna_admin_audit
WHEN EXISTS (SELECT 1 FROM tna_admin_audit WHERE tenant_id = NEW.tenant_id AND seq = NEW.seq)
BEGIN SELECT RAISE(ABORT, 'admin_audit 只追加'); END;
`;

interface Row { seq: number; at: number; actor: string; action: string; target: string; detail: string; prev_hash: string; hash: string }
const toEntry = (r: Row): AuditEntry => ({
	seq: r.seq, at: r.at, actor: JSON.parse(r.actor) as Actor, action: r.action, target: r.target,
	detail: JSON.parse(r.detail) as Record<string, unknown>, prevHash: r.prev_hash, hash: r.hash,
});

/** 导出校验脚本用同一个算法重算 */
export const auditHash = (tenantId: string, e: Omit<AuditEntry, "hash">): string =>
	hashOf({ tenantId, seq: e.seq, at: e.at, actor: e.actor, action: e.action, target: e.target, detail: e.detail, prevHash: e.prevHash });

export class AdminAudit {
	readonly #db: TnaDb;

	constructor(db: TnaDb) {
		this.#db = db;
		db.migrate([{ id: "enterprise-audit-1", sql: SQL }]);
	}

	/** 与被记录的操作放在同一个事务里调用：要么都成，要么都不成 */
	record(ctx: Ctx, action: string, target: string, detail: Record<string, unknown> = {}): AuditEntry {
		return this.#db.tx(() => {
			const last = this.#db.get<{ seq: number; hash: string }>("SELECT seq, hash FROM tna_admin_audit WHERE tenant_id=? ORDER BY seq DESC LIMIT 1", ctx.tenantId);
			// 先归一成落库形态，否则 undefined 之类会让重算的哈希对不上
			const clean = JSON.parse(canonicalJson({ actor: ctx.actor, detail })) as { actor: Actor; detail: Record<string, unknown> };
			const partial = { seq: (last?.seq ?? 0) + 1, at: this.#db.clock.now(), actor: clean.actor, action, target, detail: clean.detail, prevHash: last?.hash ?? "" };
			const entry: AuditEntry = { ...partial, hash: auditHash(ctx.tenantId, partial) };
			this.#db.run("INSERT INTO tna_admin_audit (tenant_id, seq, at, actor, action, target, detail, prev_hash, hash) VALUES (?,?,?,?,?,?,?,?,?)",
				ctx.tenantId, entry.seq, entry.at, canonicalJson(entry.actor), action, target, canonicalJson(entry.detail), entry.prevHash, entry.hash);
			return entry;
		});
	}

	/** 最近的在前 */
	list(tenantId: string, opts: { before?: number; limit?: number; action?: string } = {}): AuditEntry[] {
		return this.#db.all<Row>(
			"SELECT * FROM tna_admin_audit WHERE tenant_id=? AND seq<? AND (?='' OR action=? OR action LIKE ? ESCAPE '\\') ORDER BY seq DESC LIMIT ?",
			tenantId, opts.before ?? Number.MAX_SAFE_INTEGER, opts.action ?? "", opts.action ?? "", `${(opts.action ?? "").replace(/[%_\\]/g, "\\$&")}.%`, opts.limit ?? 100,
		).map(toEntry);
	}

	/** 从头按序，导出用 */
	since(tenantId: string, seq: number, limit: number): AuditEntry[] {
		return this.#db.all<Row>("SELECT * FROM tna_admin_audit WHERE tenant_id=? AND seq>? ORDER BY seq LIMIT ?", tenantId, seq, limit).map(toEntry);
	}

	verify(tenantId: string): { ok: boolean; checked: number; brokenAt?: number } {
		let prevHash = "";
		let checked = 0;
		for (let from = 0; ;) {
			const page = this.since(tenantId, from, 500);
			for (const e of page) {
				if (e.seq !== checked + 1 || e.prevHash !== prevHash || e.hash !== auditHash(tenantId, e)) return { ok: false, checked, brokenAt: checked + 1 };
				prevHash = e.hash;
				checked++;
			}
			if (page.length < 500) return { ok: true, checked };
			from = page.at(-1)!.seq;
		}
	}
}
