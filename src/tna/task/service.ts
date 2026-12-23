import { hashOf, TnaDb, TnaError } from "../db.ts";
import type {
	ArtifactRef, BallHolder, Budget, Criterion, Ctx, Decision, Task, TaskEventBody, TaskState,
} from "../types.ts";
import { recordedActor } from "../types.ts";
import { EffectLedger } from "./effects.ts";
import type { TaskStore } from "./store.ts";

/** 任务命令层：把「人 / 调度器想做什么」翻译成一批原子事件，规则本身在 machine.ts */

export type BudgetDimension = "time" | "cost" | "interrupts";

export interface AggregateProgress {
	total: number;
	byState: Partial<Record<TaskState, number>>;
	blocked: { taskId: string; reason: string }[];
}

export interface TaskBrief {
	/** 最近一次运行的上下文：装了全文、只列标题、agent 自己读的条数 */
	context?: { full: number; index: number; native: number };
	taskId: string;
	title: string;
	goal: string;
	state: TaskState;
	ball: BallHolder;
	waiting?: string;
	decisions: Decision[];
	openQuestions: string[];
	nextStep: string;
	criteria: { text: string; status: Criterion["status"] }[];
	checkpoint?: string;
	artifacts: Pick<ArtifactRef, "kind" | "title" | "uri">[];
}

const BUDGET_TIMEOUT_MIN = 24 * 60;
const LABELS: Record<BudgetDimension, string> = { time: "时长", cost: "费用", interrupts: "打断次数" };
/** 终态：不再等任何上游 */
const settled = (t: Task): boolean => t.state === "accepted" || t.state === "cancelled";

const NEXT_STEP: Record<TaskState, string> = {
	draft: "起草契约",
	clarifying: "等待确认契约",
	ready: "等待调度执行",
	running: "执行中",
	waiting: "等待解除阻塞",
	verifying: "自检与验证",
	in_review: "等待审阅",
	changes_requested: "按意见返工",
	accepted: "已验收，无后续动作",
	failed: "等待人决定重试或取消",
	cancelled: "已取消",
};

/** 回到哪：执行过（或已由人接管）就接着做，否则重新排队 */
const leaveWaiting = (t: Task, reason: string): TaskEventBody => ({
	type: "waiting.left", to: t.currentRunId || t.ownership.executor.startsWith("human:") ? "running" : "ready", reason,
});

export class TaskService {
	readonly store: TaskStore;
	readonly effects: EffectLedger;
	#db: TnaDb;

	constructor(store: TaskStore, db: TnaDb) {
		this.store = store;
		this.effects = new EffectLedger(store, db);
		this.#db = db;
	}

	/** interrupts：已用满即视为超限，因为再打断一次就会超出 */
	checkBudget(task: Task): { exceeded: BudgetDimension[] } {
		const budget = task.contract?.budget;
		if (!budget) return { exceeded: [] };
		const used: [BudgetDimension, number, number][] = [
			["time", task.usage.activeMs / 60_000, budget.timeMin],
			["cost", task.usage.costUsd, budget.costUsd],
			["interrupts", this.#interrupts(task), budget.interrupts],
		];
		return { exceeded: used.filter(([, u, limit]) => u >= limit).map(([k]) => k) };
	}

	/** 子任务共用父任务的打断额度：按整个需求已经打断过几次算 */
	#interrupts(task: Task): number {
		const parent = task.relations.parent;
		if (parent === undefined) return task.interruptsUsed;
		const ctx: Ctx = { tenantId: task.tenantId, actor: { kind: "system", id: "task-service" } };
		return this.#children(ctx, parent).reduce((n, t) => n + t.interruptsUsed, this.store.get(ctx, parent).interruptsUsed);
	}

	enterBudgetWait(ctx: Ctx, id: string, exceeded: BudgetDimension[]): Task {
		const requestHash = hashOf({ command: "enterBudgetWait", actor: ctx.actor, exceeded });
		return this.#db.tx(() => {
			const replayed = this.store.replay(ctx, id, requestHash);
			if (replayed) return replayed;
			const actual = this.checkBudget(this.store.get(ctx, id)).exceeded;
			if (exceeded.length === 0 || !exceeded.every((d) => actual.includes(d))) throw new TnaError("invalid_input", "所列预算维度并未超限");
			return this.store.append(ctx, id, [{
				type: "decision.requested",
				request: {
					id: this.#db.newId("dec"), taskId: id, kind: "budget",
					question: `预算超限（${exceeded.map((d) => LABELS[d]).join("、")}），是否追加？`,
					options: [
						{ label: "追加 50%", consequence: "超限维度上调原额度的一半，任务继续" },
						{ label: "停止任务", consequence: "任务取消，已产出的内容保留" },
					],
					// 拿不准时不建议继续花钱
					recommended: 1,
					timeout: { afterMin: BUDGET_TIMEOUT_MIN, defaultOption: "keep_waiting" },
					createdAt: this.#db.clock.now(), status: "open",
				},
			}], { requestHash });
		});
	}

	/** 从已用量起算加半个原额度，避免超支较多时追加完仍然超限 */
	#extend(task: Task): Budget {
		const next = { ...task.contract!.budget };
		for (const d of this.checkBudget(task).exceeded) {
			if (d === "time") next.timeMin = Math.max(next.timeMin, task.usage.activeMs / 60_000) + Math.max(1, next.timeMin / 2);
			else if (d === "cost") next.costUsd = Math.max(next.costUsd, task.usage.costUsd) + Math.max(0.1, next.costUsd / 2);
			else next.interrupts = Math.max(next.interrupts, this.#interrupts(task)) + Math.max(1, Math.ceil(next.interrupts / 2));
		}
		return next;
	}

	resolveDecision(ctx: Ctx, taskId: string, requestId: string, option: number, note?: string): Task {
		if (ctx.actor.kind !== "human") throw new TnaError("forbidden", "只有人能批复决策");
		const requestHash = hashOf({ command: "resolveDecision", actor: ctx.actor, requestId, option, note });
		return this.#db.tx(() => {
			const replayed = this.store.replay(ctx, taskId, requestHash);
			if (replayed) return replayed;
			const task = this.store.get(ctx, taskId);
			const request = task.decisionRequests.find((r) => r.id === requestId);
			if (!request) throw new TnaError("not_found", "没有这个决策请求");
			if (request.status !== "open") throw new TnaError("conflict", "决策请求已经结束");
			const bodies: TaskEventBody[] = [];
			if (request.kind === "budget" && option === 0) bodies.push({ type: "budget.extended", budget: this.#extend(task) });
			bodies.push({ type: "decision.resolved", requestId, option, by: recordedActor(ctx.actor), status: "resolved", ...(note === undefined ? {} : { note }) });
			if (request.kind === "budget" && option === 1) bodies.push({ type: "task.cancelled", reason: "预算超限后选择停止" });
			else if (!task.decisionRequests.some((r) => r.status === "open" && r.id !== requestId)) bodies.push(leaveWaiting(task, "决策已批复"));
			return this.store.append(ctx, taskId, bodies, { requestHash });
		});
	}

	/** 按默认项结算超时决策（§4.4）；返回发生变化的任务 */
	sweepDecisions(now: number): Task[] {
		const changed: Task[] = [];
		for (const tenantId of this.store.tenants()) {
			const ctx: Ctx = { tenantId, actor: { kind: "system", id: "decision-sweeper" } };
			for (const task of this.store.list(ctx, { states: ["waiting"] })) {
				const open = task.decisionRequests.filter((r) => r.status === "open");
				const bodies: TaskEventBody[] = [];
				for (const r of open) {
					const option = r.timeout.defaultOption;
					if (option === "keep_waiting" || now < r.createdAt + r.timeout.afterMin * 60_000) continue;
					bodies.push({ type: "decision.resolved", requestId: r.id, option, by: ctx.actor, status: "expired", note: "超时，按默认项处理" });
				}
				if (bodies.length === 0) continue;
				if (bodies.length === open.length) bodies.push(leaveWaiting(task, "决策超时"));
				changed.push(this.store.append(ctx, task.id, bodies));
			}
		}
		return changed;
	}

	/** 传递依赖 id 且未终结的下游；终态节点之后的链条不再受 id 阻塞 */
	blockingChain(ctx: Ctx, id: string): Task[] {
		this.store.get(ctx, id);
		const seen = new Set([id]);
		const chain: Task[] = [];
		for (const current of seen) {
			for (const t of this.store.dependents(ctx, current)) {
				if (seen.has(t.id) || settled(t)) continue;
				seen.add(t.id);
				chain.push(t);
			}
		}
		return chain;
	}

	blockingCount(ctx: Ctx, id: string): number {
		return this.blockingChain(ctx, id).length;
	}

	#children(ctx: Ctx, parentId: string): Task[] {
		return this.store.list(ctx, { parent: parentId }).reverse();
	}

	aggregateProgress(ctx: Ctx, parentId: string): AggregateProgress {
		this.store.get(ctx, parentId);
		const result: AggregateProgress = { total: 0, byState: {}, blocked: [] };
		for (const child of this.#children(ctx, parentId)) {
			result.total++;
			result.byState[child.state] = (result.byState[child.state] ?? 0) + 1;
			let reason = child.waitingOn?.reason ?? child.failure?.reason;
			if (reason === undefined && (child.state === "ready" || child.state === "changes_requested")) {
				const pending = this.store.pendingDependencies(ctx, child);
				if (pending.length > 0) reason = `依赖未完成：${pending.join(", ")}`;
			}
			if (reason !== undefined) result.blocked.push({ taskId: child.id, reason });
		}
		return result;
	}

	brief(ctx: Ctx, id: string): TaskBrief {
		const t = this.store.get(ctx, id);
		const open = t.decisionRequests.filter((r) => r.status === "open");
		const step = t.plan.find((p) => p.status === "active") ?? t.plan.find((p) => p.status === "pending");
		const working = t.state === "running" || t.state === "changes_requested" || t.state === "ready";
		const checkpoint = t.checkpoints.at(-1)?.summary;
		return {
			taskId: t.id, title: t.title, goal: t.intent.goal, state: t.state, ball: t.ball,
			...(t.waitingOn ? { waiting: t.waitingOn.reason } : {}),
			decisions: t.decisions,
			openQuestions: [
				...open.map((r) => `${r.question}（选项：${r.options.map((o) => o.label).join(" / ")}）`),
				...(t.contractConfirmed ? [] : t.draft?.openQuestions ?? []),
				...t.comments.filter((c) => c.status === "open").map((c) => c.text),
			],
			nextStep: working && step ? `${NEXT_STEP[t.state]}：${step.text}` : NEXT_STEP[t.state],
			criteria: (t.contract?.criteria ?? []).map((c) => ({ text: c.text, status: c.status })),
			...(checkpoint === undefined ? {} : { checkpoint }),
			artifacts: t.artifacts.filter((a) => a.kind !== "diff" || a.runId === t.submissionRunId).map((a) => ({ kind: a.kind, title: a.title, ...(a.uri === undefined ? {} : { uri: a.uri }) })),
		};
	}

	handoff(ctx: Ctx, id: string, to: string, note: string): Task {
		if (ctx.actor.kind !== "human") throw new TnaError("forbidden", "只有人能交接任务");
		if (!to.trim()) throw new TnaError("invalid_input", "缺少接收人");
		const requestHash = hashOf({ command: "handoff", actor: ctx.actor, to, note });
		return this.#db.tx(() => {
			const replayed = this.store.replay(ctx, id, requestHash);
			if (replayed) return replayed;
			const { ownership } = this.store.get(ctx, id);
			const from = ownership.delegator;
			const reviewers = [...new Set(ownership.reviewers.map((r) => (r === from ? to : r)).concat(to))];
			return this.store.append(ctx, id, [
				{
					type: "ownership.changed", reason: note,
					ownership: {
						delegator: to, reviewers,
						executor: ownership.executor.startsWith("human:") ? `human:${to}` : ownership.executor,
						watchers: [...new Set([...ownership.watchers, from])].filter((w) => w !== to),
					},
				},
				{
					type: "decision.recorded",
					decision: { id: this.#db.newId("dec"), at: this.#db.clock.now(), by: ctx.actor, question: "任务交接", choice: `由 ${from} 交给 ${to}`, rationale: note, alternatives: [] },
				},
			], { requestHash });
		});
	}

	/** 聚合审阅上的一次确认：人看的是父任务卡片，确认覆盖其全部待审子任务 */
	confirmWithChildren(ctx: Ctx, parentId: string): Task {
		const requestHash = hashOf({ command: "confirmWithChildren", actor: ctx.actor });
		return this.#db.tx(() => {
			const replayed = this.store.replay(ctx, parentId, requestHash);
			if (replayed) return replayed;
			const confirm: TaskEventBody = { type: "review.confirmed", by: ctx.actor.id };
			const plain: Ctx = { tenantId: ctx.tenantId, actor: ctx.actor };
			for (const child of this.#children(ctx, parentId)) {
				if (child.state === "in_review") this.store.append(plain, child.id, [confirm]);
			}
			return this.store.append(ctx, parentId, [confirm], { requestHash });
		});
	}

	/** 父任务与全部待审子任务一起验收；任何一个不满足条件则全部不写 */
	acceptWithChildren(ctx: Ctx, parentId: string, opts: { expectedVersion?: number; policyId?: string } = {}): Task {
		const requestHash = hashOf({ command: "acceptWithChildren", actor: ctx.actor, policyId: opts.policyId });
		return this.#db.tx(() => {
			const replayed = this.store.replay(ctx, parentId, requestHash);
			if (replayed) return replayed;
			const accept: TaskEventBody = { type: "task.accepted", confirmations: [], ...(opts.policyId === undefined ? {} : { policyId: opts.policyId }) };
			const plain: Ctx = { tenantId: ctx.tenantId, actor: ctx.actor };
			for (const child of this.#children(ctx, parentId)) {
				if (settled(child)) continue;
				if (child.state !== "in_review") throw new TnaError("invalid_transition", `子任务 ${child.id} 尚未就绪（${child.state}）`);
				this.store.append(plain, child.id, [accept]);
			}
			return this.store.append(ctx, parentId, [accept], {
				requestHash, ...(opts.expectedVersion === undefined ? {} : { expectedVersion: opts.expectedVersion }),
			});
		});
	}
}

const clip = (s: string, max = 160): string => {
	const line = s.replace(/\s+/g, " ").trim();
	return line.length > max ? `${line.slice(0, max)}…` : line;
};

function section(title: string, items: string[], keep: "head" | "tail" = "head"): string[] {
	const MAX = 6;
	if (items.length === 0) return [];
	const shown = keep === "head" ? items.slice(0, MAX) : items.slice(-MAX);
	const more = items.length > MAX ? [`- 另有 ${items.length - MAX} 项`] : [];
	return ["", `## ${title}`, ...shown.map((i) => `- ${clip(i)}`), ...more];
}

/** 大约一页以内的 markdown：长文本截断，长列表只留几项 */
export function renderBrief(b: TaskBrief): string {
	return [
		`# ${clip(b.title, 80)}`,
		"",
		`目标：${clip(b.goal, 400)}`,
		`状态：${b.state}，球在 ${b.ball}${b.waiting === undefined ? "" : `（${clip(b.waiting)}）`}`,
		`下一步：${clip(b.nextStep)}`,
		...section("待回答", b.openQuestions),
		...section("判据", b.criteria.map((c) => `[${c.status}] ${c.text}`)),
		...section("已做决定", b.decisions.map((d) => `${d.question} → ${d.choice}${d.rationale ? `（${d.rationale}）` : ""}`), "tail"),
		...(b.checkpoint === undefined ? [] : ["", "## 最近进展", clip(b.checkpoint, 600)]),
		...(b.context === undefined ? [] : ["", `上下文：全文 ${b.context.full} 条，只列标题 ${b.context.index} 条，agent 自己读 ${b.context.native} 条`]),
		...section("产物", b.artifacts.map((a) => `${a.kind}: ${a.title}${a.uri === undefined ? "" : ` ${a.uri}`}`), "tail"),
		"",
	].join("\n");
}
