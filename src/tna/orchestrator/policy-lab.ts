/**
 * 路由策略回放与对比（M-5）：拿新策略把历史任务重新编译一遍，和现行策略比装载差异。
 * 结果里写明口径与样本量；能不能提高一次通过率只给粗略估计，样本不够就不给。
 */
import { TnaError } from "../db.ts";
import { EVAL_CASES } from "../memory/eval-cases.ts";
import { evaluateRouting, type PolicyScore } from "../memory/evaluate.ts";
import { makePolicy, type PolicyDraft, type PolicyScope, type PolicyVersion } from "../memory/policies.ts";
import type { Simulation } from "../memory/service.ts";
import type { Ctx, RoutingPolicy, Task } from "../types.ts";
import type { Core } from "./context.ts";
import { firstPass } from "./skills.ts";

export type PolicyChange = Partial<Omit<PolicyDraft, "weights">> & { weights?: Partial<RoutingPolicy["weights"]> };

export interface PolicyEstimate {
	/** 参与估计、已有结果的任务数 */
	sample: number;
	needed: number;
	/** 历史一次通过率；没有样本是 null */
	observed: number | null;
	/** 估计的变化（可正可负）；样本不够或装载没有变化时是 null */
	delta: number | null;
	method: string;
}

export interface PolicyComparison {
	scope: PolicyScope;
	current: RoutingPolicy;
	proposed: RoutingPolicy;
	tasks: number;
	/** 装载发生变化的任务数 */
	changed: number;
	added: number;
	dropped: number;
	/** 当时被引用过的条目在两种策略下各还剩多少 */
	cited: { total: number; keptCurrent: number; keptProposed: number };
	tokens: { current: number; proposed: number };
	estimate: PolicyEstimate;
	/** 固定的标注样本：装进了不该装的 = 不允许切换 */
	golden: { cases: number; current: PolicyScore; proposed: PolicyScore };
	/** 变化最大的几个任务，供人抽看 */
	examples: { taskId: string; title: string; added: number; dropped: number; droppedCited: number }[];
}

const MAX_TASKS = 200;
export const MIN_ESTIMATE_SAMPLE = 20;
/** 平滑强度：一条记忆只出现过几次时，它的「通过率」往总体拉 */
const SMOOTHING = 5;
const METHOD = "按每条记忆在历史任务里「装载过它的任务的一次通过率」相对总体的差（向总体平滑），把新策略多装与少装的条目的差加总、每个任务封顶，再取平均。这是相关性估计，没有排除任务难度等因素，也不是实际重跑的结果";

const ids = (items: Simulation["before"]): Set<string> => new Set(items.map((i) => i.memoryId));

export function estimateFirstPass(rows: { passed: boolean; current: Set<string>; proposed: Set<string> }[]): PolicyEstimate {
	const out: PolicyEstimate = { sample: rows.length, needed: MIN_ESTIMATE_SAMPLE, observed: rows.length ? rows.filter((r) => r.passed).length / rows.length : null, delta: null, method: METHOD };
	const differ = rows.some((r) => r.current.size !== r.proposed.size || [...r.current].some((id) => !r.proposed.has(id)));
	if (rows.length < MIN_ESTIMATE_SAMPLE || !differ) return out;
	const base = out.observed!;
	const seen = new Map<string, { n: number; passed: number }>();
	for (const r of rows) {
		for (const id of r.current) {
			const s = seen.get(id) ?? { n: 0, passed: 0 };
			s.n++;
			if (r.passed) s.passed++;
			seen.set(id, s);
		}
	}
	const lift = (id: string): number => {
		const s = seen.get(id);
		return s ? (s.passed + SMOOTHING * base) / (s.n + SMOOTHING) - base : 0;
	};
	let sum = 0;
	for (const r of rows) {
		let d = 0;
		for (const id of r.proposed) if (!r.current.has(id)) d += lift(id);
		for (const id of r.current) if (!r.proposed.has(id)) d -= lift(id);
		// 单个任务的通过概率不可能超出 0 到 1
		sum += Math.min(1 - base, Math.max(-base, d));
	}
	return { ...out, delta: sum / rows.length };
}

export class PolicyLab {
	readonly #core: Core;

	constructor(core: Core) {
		this.#core = core;
	}

	/** 项目策略归项目负责人；全租户的归管理员。system 只用于离线命令行 */
	#govern(ctx: Ctx, scope: PolicyScope): void {
		if (ctx.actor.kind === "system") return;
		if (scope === "*") {
			if (!this.#core.tenant(ctx.tenantId)?.admins.includes(ctx.actor.id)) throw new TnaError("forbidden", "只有管理员可以改全租户的路由策略");
			return;
		}
		const project = this.#core.visibleProjects(ctx).find((p) => p.id === scope);
		if (!project) throw new TnaError("not_found", "项目不存在");
		if (!project.owners.includes(ctx.actor.id)) throw new TnaError("forbidden", "只有项目负责人可以改项目的路由策略");
	}

	get(ctx: Ctx, scope: PolicyScope): { scope: PolicyScope; policy: RoutingPolicy; from: "project" | "tenant" | "default"; history: PolicyVersion[] } {
		this.#govern(ctx, scope);
		const { policies } = this.#core.memory;
		return { scope, ...policies.current(ctx.tenantId, scope === "*" ? undefined : scope), history: policies.history(ctx.tenantId, scope) };
	}

	#golden(current: RoutingPolicy, proposed: RoutingPolicy): PolicyComparison["golden"] {
		const report = evaluateRouting(EVAL_CASES, [current, proposed]);
		return { cases: report.cases, current: report.policies[0]!, proposed: report.policies[1]! };
	}

	compare(ctx: Ctx, scope: PolicyScope, change: PolicyChange): PolicyComparison {
		this.#govern(ctx, scope);
		const { memory, store } = this.#core;
		const current = memory.policies.current(ctx.tenantId, scope === "*" ? undefined : scope).policy;
		const proposed = makePolicy(memory.policies.nextVersion(ctx.tenantId, scope), current, change);
		const out = comparePolicies(this.#core, ctx.tenantId, store.list(this.#core.sys(ctx.tenantId), scope === "*" ? {} : { project: scope }), current, proposed);
		return { scope, ...out, golden: this.#golden(current, proposed) };
	}

	activate(ctx: Ctx, scope: PolicyScope, change: PolicyChange, note: string): PolicyVersion {
		return this.#core.once(ctx, "activatePolicy", { scope, change, note }, (plain) => {
			// 切换的必须是评测过的那组参数：这里按同样的输入重算一遍，不信请求里带来的结果
			const { proposed, golden, tasks, changed, cited, estimate } = this.compare(plain, scope, change);
			if (golden.proposed.violations.length > golden.current.violations.length) throw new TnaError("invalid_transition", "这组参数会把不该装的记忆装进标注样本，不能切换");
			return this.#core.memory.policies.activate(plain, scope, proposed, note, {
				tasks, changed, cited, estimate: { sample: estimate.sample, delta: estimate.delta }, goldenRecall: golden.proposed.recall,
			});
		});
	}

	rollback(ctx: Ctx, scope: PolicyScope, note: string): PolicyVersion {
		return this.#core.once(ctx, "rollbackPolicy", { scope, note }, (plain) => {
			this.#govern(plain, scope);
			return this.#core.memory.policies.rollback(plain, scope, note);
		});
	}
}

/** 只依赖存储的部分，离线命令行也用它 */
export function comparePolicies(core: Pick<Core, "memory" | "state" | "sys">, tenantId: string, tasks: readonly Task[], current: RoutingPolicy, proposed: RoutingPolicy): Omit<PolicyComparison, "scope" | "golden"> {
	const picked = tasks.filter((t) => t.manifests.length > 0).sort((a, b) => b.createdAt - a.createdAt || (a.id < b.id ? 1 : -1)).slice(0, MAX_TASKS);
	const out = { current, proposed, tasks: 0, changed: 0, added: 0, dropped: 0, cited: { total: 0, keptCurrent: 0, keptProposed: 0 }, tokens: { current: 0, proposed: 0 } };
	const rows: Parameters<typeof estimateFirstPass>[0] = [];
	const examples: PolicyComparison["examples"] = [];
	for (const task of picked) {
		let sim: Simulation;
		try {
			sim = core.memory.simulate(core.sys(tenantId), task.manifests[0]!, { baseline: current, policy: proposed });
		} catch (err) {
			// 清单所用的向量器已经换掉之类：这一份回放不了，不计入样本
			if (err instanceof TnaError) continue;
			throw err;
		}
		const [before, after] = [ids(sim.before), ids(sim.after)];
		const added = [...after].filter((id) => !before.has(id));
		const dropped = [...before].filter((id) => !after.has(id));
		out.tasks++;
		out.added += added.length;
		out.dropped += dropped.length;
		out.tokens.current += sim.tokensBefore;
		out.tokens.proposed += sim.tokensAfter;
		out.cited.total += sim.cited.length;
		out.cited.keptCurrent += sim.cited.filter((id) => before.has(id)).length;
		out.cited.keptProposed += sim.cited.filter((id) => after.has(id)).length;
		if (added.length || dropped.length) {
			out.changed++;
			examples.push({ taskId: task.id, title: task.title, added: added.length, dropped: dropped.length, droppedCited: dropped.filter((id) => sim.cited.includes(id)).length });
		}
		if (task.state === "accepted") rows.push({ passed: firstPass(core, task), current: before, proposed: after });
	}
	examples.sort((a, b) => b.droppedCited - a.droppedCited || b.added + b.dropped - a.added - a.dropped);
	return { ...out, estimate: estimateFirstPass(rows), examples: examples.slice(0, 10) };
}
