/** 需求分解与聚合（技术方案 §6.6）。父任务自己不执行。 */
import { TnaError } from "../db.ts";
import { aggregateRisk, RISK_ORDER } from "../review/risk.ts";
import type { Actor, Contract, Criterion, EvidenceRef, Scope, SubtaskPlan, Task, TaskEventBody } from "../types.ts";
import { autoDecide, childrenOf } from "./acceptance.ts";
import { clip, type Core, humanExecuted, writableRepos } from "./context.ts";
import { chainSameRepo } from "./drafter.ts";
import { compileManifest, repoOf } from "./run-loop.ts";
import { restack } from "./stack.ts";

const MAX_SUBTASKS = 20;

/** 校验分解并按依赖排序；范围跨多个仓库而没有分解时按仓库切开 */
export function planSubtasks(goal: string, scope: Scope, contract: Contract, plans: SubtaskPlan[], relays: (repo: string) => boolean): SubtaskPlan[] {
	const repos = writableRepos(scope);
	let list = plans;
	if (list.length === 0) {
		if (repos.length < 2) return [];
		// 一次运行只能写一个仓库
		list = repos.map((repo) => ({ key: repo, goal: `${goal}（${repo} 部分）`, repo, criteriaIds: contract.criteria.filter((c) => !c.repo || c.repo === repo).map((c) => c.id), dependsOn: [] }));
	}
	const bad = (why: string): never => { throw new TnaError("invalid_input", `子任务分解不合法：${why}`); };
	if (list.length > MAX_SUBTASKS) bad(`最多 ${MAX_SUBTASKS} 个`);
	const keys = new Set(list.map((p) => p.key));
	if (keys.size !== list.length) bad("键重复");
	for (const p of list) {
		if (!p.key || !p.goal?.trim() || !Array.isArray(p.criteriaIds) || !Array.isArray(p.dependsOn)) bad("缺少字段");
		if (!repos.includes(p.repo)) bad(`仓库 ${p.repo} 不在任务范围内`);
		if (p.dependsOn.some((d) => !keys.has(d))) bad("依赖了不存在的子任务");
	}
	const ordered: SubtaskPlan[] = [];
	const done = new Set<string>();
	while (ordered.length < list.length) {
		const ready = list.filter((p) => !done.has(p.key) && p.dependsOn.every((d) => done.has(d)));
		if (ready.length === 0) bad("依赖成环");
		for (const p of ready) {
			ordered.push(p);
			done.add(p.key);
		}
	}
	const chained = chainSameRepo(ordered);
	const stuck = chained.find((p) => !relays(p.repo) && p.dependsOn.some((d) => chained.find((x) => x.key === d)!.repo === p.repo));
	if (stuck) bad(`仓库 ${stuck.repo} 没有配置本地路径，「${stuck.key}」拿不到前一个子任务的代码，请合并成一个子任务`);
	return chained;
}

/**
 * 被排除的仓库连写权限一起收走。它名下草案带来的判据直接丢掉；人新加的判据指向它则拒绝。
 */
export function narrow(scope: Scope, criteria: Criterion[], plans: SubtaskPlan[], edited: boolean, drafted: ReadonlySet<string>): { scope: Scope; criteria: Criterion[] } {
	const writable = writableRepos(scope);
	let keep: Set<string>;
	if (plans.length > 0) keep = new Set(plans.map((p) => p.repo));
	else if (edited && criteria.length > 0 && criteria.every((c) => c.repo !== undefined)) keep = new Set(criteria.map((c) => c.repo!));
	else return { scope, criteria };
	const dropped = new Set(writable.filter((r) => !keep.has(r)));
	const added = criteria.find((c) => c.repo !== undefined && dropped.has(c.repo) && !drafted.has(c.id));
	if (added) throw new TnaError("invalid_input", `仓库 ${added.repo} 不在任何子任务里，判据「${added.text}」无法验证：请删掉它，或保留这个仓库的子任务`);
	return {
		scope: { ...scope, resources: scope.resources.filter((r) => r.kind === "service" || r.access !== "write" || !dropped.has(r.kind === "path" ? r.id.split(":")[0]! : r.id)) },
		criteria: criteria.filter((c) => c.repo === undefined || !dropped.has(c.repo)),
	};
}

/** 在父契约确认的同一事务里建子任务；契约由系统从父契约派生 */
export function createChildren(core: Core, parent: Task, plans: SubtaskPlan[]): void {
	const ctx = core.sys(parent.tenantId);
	const contract = parent.contract!;
	const applies = (c: Criterion, repo: string) => !c.repo || c.repo === repo;
	const covered = new Set(plans.flatMap((p) => p.criteriaIds.filter((id) => contract.criteria.some((c) => c.id === id && applies(c, p.repo)))));
	const share = (total: number) => total / plans.length;
	const ids = new Map<string, string>();
	for (const plan of plans) {
		const child = core.store.create(ctx, {
			kind: "task", taskType: parent.taskType, project: parent.project, title: clip(plan.goal, 80), parent: parent.id,
			intent: { ...parent.intent, goal: plan.goal },
			ownership: parent.ownership, dependsOn: plan.dependsOn.map((key) => ids.get(key)!),
		});
		ids.set(plan.key, child.id);
		// 没分给任何人的父判据不能悄悄丢掉。接力的中间几步只管机器检查：要人看的是整件事做成没有，归最后一步
		const midway = plans.some((p) => p.repo === plan.repo && p.dependsOn.includes(plan.key));
		let criteria = contract.criteria.filter((c) => applies(c, plan.repo) && (plan.criteriaIds.includes(c.id) || (!covered.has(c.id) && (c.check === "machine" || !midway))));
		if (criteria.length === 0 && !midway) criteria = contract.criteria.filter((c) => applies(c, plan.repo));
		if (criteria.length === 0) criteria = [{ id: "goal", text: `结果符合目标：${plan.goal}`, check: "human", status: "pending", evidenceRefs: [] }];
		const scope = parent.scope!;
		core.store.append(ctx, child.id, [{
			type: "contract.confirmed", inheritedFrom: parent.id, subtasks: [],
			contract: {
				criteria: criteria.map((c) => ({ ...c, status: "pending", evidenceRefs: [] })),
				constraints: contract.constraints,
				budget: {
					timeMin: share(contract.budget.timeMin), costUsd: share(contract.budget.costUsd),
					interrupts: Math.max(1, Math.floor(share(contract.budget.interrupts))),
				},
				autonomy: contract.autonomy,
				...((plan.executor ?? contract.executor) ? { executor: plan.executor ?? contract.executor } : {}),
			},
			scope: {
				...scope,
				resources: scope.resources.filter((r) => r.kind === "service" || (r.kind === "repo" ? r.id === plan.repo : r.id.startsWith(`${plan.repo}:`))),
			},
		}]);
	}
}

const STATUS_RANK: Record<Criterion["status"], number> = { pass: 0, pending: 1, needs_judgment: 2, fail: 3 };

/** 全部子任务就绪则父任务进入 in_review；整段同步，一个事务 */
export function aggregate(core: Core, tenantId: string, parentId: string): void {
	core.tx(() => {
		const ctx = core.sys(tenantId);
		const parent = core.store.get(ctx, parentId);
		if (parent.state !== "ready" && parent.state !== "running" && parent.state !== "changes_requested") return;
		if (humanExecuted(parent) || !parent.contract) return;
		const children = childrenOf(core, parent);
		const live = children.filter((c) => c.state !== "cancelled");
		if (live.length === 0) {
			core.fail(tenantId, parentId, "全部子任务已取消");
			return;
		}
		if (!live.every((c) => c.state === "in_review") || core.store.pendingDependencies(ctx, parent).length > 0) return;

		const state = core.state(tenantId, parentId);
		const runId = core.newId("aggregate");
		const { manifest } = compileManifest(core, parent, runId, repoOf(core, parent));
		core.append(tenantId, ctx.actor, parentId,
			{ type: "run.started", runId, manifestId: manifest.id, model: core.executorOf(parent).label, reason: state.nextReason ?? (parent.state === "changes_requested" ? "changes" : "first") },
			{ type: "work.submitted", runId, changeGroups: [], notes: { tradeoffs: [], rejectedOptions: [], uncertainties: [] } },
		);

		const evidence: EvidenceRef[] = [];
		const results = parent.contract.criteria.map((criterion) => {
			const found = live.flatMap((child) => (child.contract?.criteria ?? []).filter((c) => c.id === criterion.id).map((c) => ({ child, c })));
			// 抄件沿用原件 id：审阅卡据此只列一次；没有变化的子任务上一轮已经抄过
			const refs = found.flatMap(({ child, c }) => child.evidence.filter((e) => c.evidenceRefs.includes(e.id)).map((e) => {
				if (!parent.evidence.some((x) => x.id === e.id) && !evidence.some((x) => x.id === e.id)) {
					evidence.push({ ...e, title: clip(`${child.title}：${e.title}`, 200), criterionIds: [criterion.id], collectedBy: e.collectedBy === "agent" ? "agent" : "system" });
				}
				return e.id;
			}));
			const status = found.length === 0 ? "needs_judgment" as const
				: found.reduce<Criterion["status"]>((worst, { c }) => (STATUS_RANK[c.status] > STATUS_RANK[worst] ? c.status : worst), "pass");
			return { criterionId: criterion.id, status, evidenceRefs: refs };
		});
		let risk = aggregateRisk(live.map((c) => c.risk!));
		const cancelled = children.filter((c) => c.state === "cancelled").map((c) => `子任务已取消，这部分没有完成：${c.title}`);
		if (cancelled.length > 0) risk = { ...risk, level: RISK_ORDER[risk.level] < RISK_ORDER.R2 ? "R2" : risk.level, unverified: [...risk.unverified, ...cancelled] };
		core.append(tenantId, ctx.actor, parentId,
			...evidence.map((e): TaskEventBody => ({ type: "evidence.attached", evidence: e })),
			{ type: "criteria.evaluated", results },
			{ type: "risk.assessed", risk },
			{ type: "review.ready" },
		);
		core.update(tenantId, parentId, (s) => {
			s.submission = { seq: ++s.seq, runId, repo: repoOf(core, parent), manual: false, unverified: [] };
			delete s.nextReason;
		});
		autoDecide(core, tenantId, parentId);
	});
}

/** 子任务离开 in_review 时父任务的聚合结论随之作废，被取消时接着它做的也要换起点；actor 是引起这件事的人 */
export function reopenParent(core: Core, actor: Actor, child: Task, corrected?: { memoryIds: string[] } | { utteranceId: string }): void {
	const parentId = child.relations.parent;
	if (!parentId) return;
	restack(core, child);
	const parent = core.store.get(core.sys(child.tenantId), parentId);
	if (parent.state !== "in_review") return;
	const summary = clip(`子任务「${child.title}」${!corrected ? "有变化" : "memoryIds" in corrected ? `因记忆纠正（${corrected.memoryIds.join("、")}）重跑` : "因撤销归错的话重跑"}，需要重新聚合`, 500);
	core.append(child.tenantId, actor, parentId, corrected ? { type: "rerun.requested", summary, memoryIds: [], ...corrected } : { type: "changes.requested", summary, commentIds: [] });
	core.update(child.tenantId, parentId, (s) => {
		s.nextReason = corrected ? "context_corrected" : "changes";
		s.reworked = true;
	});
}
