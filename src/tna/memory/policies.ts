/**
 * 路由策略的版本与切换（M-5）。项目可以有自己的策略，没有就用全租户的，再没有用出厂值。
 * 切换与回滚都只追加一行，清单里记着编译时用的是哪一版。
 */
import { TnaError, type TnaDb } from "../db.ts";
import type { Ctx, RoutingPolicy } from "../types.ts";
import { DEFAULT_POLICY } from "./compiler.ts";

/** "*" = 全租户 */
export type PolicyScope = string;

export interface PolicyVersion {
	seq: number;
	scope: PolicyScope;
	action: "activate" | "rollback";
	/** null = 不再单独设置，跟随上一级 */
	policy: RoutingPolicy | null;
	by: string;
	at: number;
	note: string;
	/** 切换时看过的对比结果摘要 */
	evidence?: Record<string, unknown>;
}

export interface PolicyDraft {
	tokenBudget: number;
	weights: RoutingPolicy["weights"];
	minScore: number;
	recencyHalfLifeDays: number;
	fullFormMaxTokens: number;
	usagePenalty: number;
	indexBudget?: number;
}

const LIMITS: Record<Exclude<keyof PolicyDraft, "weights">, readonly [number, number]> = {
	tokenBudget: [500, 60_000], minScore: [0, 3], recencyHalfLifeDays: [1, 3650], fullFormMaxTokens: [50, 8000], usagePenalty: [0, 1], indexBudget: [0, 100_000],
};
const WEIGHTS = ["structure", "keyword", "vector", "recency", "pinned"] as const;

/** 只收认识的字段；给不全的沿用 base */
export function makePolicy(version: string, base: RoutingPolicy, change: Partial<Omit<PolicyDraft, "weights">> & { weights?: Partial<RoutingPolicy["weights"]> }): RoutingPolicy {
	const next: RoutingPolicy = { ...base, version, weights: { ...base.weights } };
	for (const [key, [min, max]] of Object.entries(LIMITS) as [keyof typeof LIMITS, readonly [number, number]][]) {
		const value = change[key];
		if (value === undefined) continue;
		if (!Number.isFinite(value) || value < min || value > max) throw new TnaError("invalid_input", `策略参数 ${key} 必须在 ${min} 到 ${max} 之间`);
		next[key] = value;
	}
	for (const key of WEIGHTS) {
		const value = change.weights?.[key];
		if (value === undefined) continue;
		if (!Number.isFinite(value) || value < 0 || value > 5) throw new TnaError("invalid_input", `策略权重 ${key} 必须在 0 到 5 之间`);
		next.weights[key] = value;
	}
	return next;
}

interface Row { seq: number; scope: string; action: PolicyVersion["action"]; policy: string | null; by_actor: string; at: number; note: string; evidence: string | null }

const toVersion = (r: Row): PolicyVersion => ({
	seq: r.seq, scope: r.scope, action: r.action, policy: r.policy === null ? null : JSON.parse(r.policy) as RoutingPolicy,
	by: r.by_actor, at: r.at, note: r.note, ...(r.evidence === null ? {} : { evidence: JSON.parse(r.evidence) as Record<string, unknown> }),
});

export class PolicyStore {
	readonly #db: TnaDb;
	readonly #fallback: RoutingPolicy;

	constructor(db: TnaDb, fallback: RoutingPolicy = DEFAULT_POLICY) {
		this.#db = db;
		this.#fallback = fallback;
		db.migrate([{
			id: "memory-policy-1",
			sql: `
CREATE TABLE memory_policies (seq INTEGER PRIMARY KEY AUTOINCREMENT, tenant_id TEXT NOT NULL, scope TEXT NOT NULL, action TEXT NOT NULL, policy TEXT, by_actor TEXT NOT NULL, at INTEGER NOT NULL, note TEXT NOT NULL, evidence TEXT) STRICT;
CREATE INDEX memory_policies_scope ON memory_policies (tenant_id, scope, seq);`,
		}]);
	}

	#latest(tenantId: string, scope: PolicyScope): PolicyVersion | undefined {
		const row = this.#db.get<Row & Record<string, unknown>>("SELECT * FROM memory_policies WHERE tenant_id=? AND scope=? ORDER BY seq DESC LIMIT 1", tenantId, scope);
		return row && toVersion(row);
	}

	/** 某个项目现在用的策略，以及它是哪一级定的 */
	current(tenantId: string, project?: string): { policy: RoutingPolicy; from: "project" | "tenant" | "default" } {
		const own = project === undefined ? undefined : this.#latest(tenantId, project)?.policy;
		if (own) return { policy: own, from: "project" };
		const shared = this.#latest(tenantId, "*")?.policy;
		return shared ? { policy: shared, from: "tenant" } : { policy: this.#fallback, from: "default" };
	}

	history(tenantId: string, scope: PolicyScope): PolicyVersion[] {
		return this.#db.all<Row & Record<string, unknown>>("SELECT * FROM memory_policies WHERE tenant_id=? AND scope=? ORDER BY seq DESC LIMIT 50", tenantId, scope).map(toVersion);
	}

	nextVersion(tenantId: string, scope: PolicyScope): string {
		const n = this.#db.get<{ n: number }>("SELECT COUNT(*) AS n FROM memory_policies WHERE tenant_id=? AND scope=? AND action='activate'", tenantId, scope)!.n;
		return `route-${scope === "*" ? "tenant" : scope}-${n + 1}`;
	}

	activate(ctx: Ctx, scope: PolicyScope, policy: RoutingPolicy, note: string, evidence?: Record<string, unknown>): PolicyVersion {
		return this.#append(ctx, scope, "activate", policy, note, evidence);
	}

	/** 回到切换之前的那一版；连续回滚会一直往前退 */
	rollback(ctx: Ctx, scope: PolicyScope, note: string): PolicyVersion {
		return this.#db.tx(() => {
			const now = this.#latest(ctx.tenantId, scope);
			if (!now?.policy) throw new TnaError("invalid_transition", "没有可以回滚的策略");
			const all = this.history(ctx.tenantId, scope);
			// 当前这一版最初是哪一次切换启用的：它前面那次切换就是目标
			const activations = all.filter((v) => v.action === "activate");
			const at = activations.findIndex((v) => v.policy?.version === now.policy!.version);
			return this.#append(ctx, scope, "rollback", activations[at + 1]?.policy ?? null, note);
		});
	}

	#append(ctx: Ctx, scope: PolicyScope, action: PolicyVersion["action"], policy: RoutingPolicy | null, note: string, evidence?: Record<string, unknown>): PolicyVersion {
		if (ctx.actor.kind !== "human") throw new TnaError("forbidden", "切换策略必须由人确认");
		return this.#db.tx(() => {
			this.#db.run("INSERT INTO memory_policies (tenant_id, scope, action, policy, by_actor, at, note, evidence) VALUES (?,?,?,?,?,?,?,?)",
				ctx.tenantId, scope, action, policy === null ? null : JSON.stringify(policy), ctx.actor.id, this.#db.clock.now(), note, evidence ? JSON.stringify(evidence) : null);
			return this.#latest(ctx.tenantId, scope)!;
		});
	}
}
