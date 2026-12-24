import { hashOf, TnaDb, TnaError } from "../db.ts";
import type {
	ArtifactRef, BallHolder, Budget, Criterion, Ctx, Decision, RiskLevel, Task, TaskEventBody, TaskState, VerifierReport,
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
	/** 谁、做什么 */
	nextStep: string;
	/** 改动、自述、风险与验证来自上一次提交，之后任务又动过 */
	stale?: true;
	risk?: { level: RiskLevel; reasons: string[] };
	verifier?: { conclusion: VerifierReport["conclusion"]; findings: string[] };
	unverified: string[];
	uncertainties: string[];
	tradeoffs: string[];
	rejected: string[];
	changes: { intent: string; summary: string; files: number }[];
	/** 返工与失败，最近的在前 */
	setbacks: string[];
	/** 成果在哪：仓库、分支、合并请求 */
	where: string[];
	criteria: { text: string; status: Criterion["status"] }[];
	checkpoint?: string;
	artifacts: Pick<ArtifactRef, "kind" | "title" | "uri">[];
}

const BUDGET_TIMEOUT_MIN = 24 * 60;
const LABELS: Record<BudgetDimension, string> = { time: "时长", cost: "费用", interrupts: "打断次数" };
/** 终态：不再等任何上游 */
const settled = (t: Task): boolean => t.state === "accepted" || t.state === "cancelled";

const CONCLUSIONS: Record<VerifierReport["conclusion"], string> = { pass: "通过", fail: "不通过", mixed: "有疑点", unavailable: "没能验证" };
const SEVERITY = { blocker: 0, warn: 1, info: 2 } as const;

/** 下一步一定说清谁做什么 */
function nextStep(t: Task, pending: string[]): string {
	const { id } = t;
	const { delegator, reviewers, executor } = t.ownership;
	const owners = (reviewers.length ? reviewers : [delegator]).join("、");
	const person = executor.startsWith("human:") ? executor.slice(6) : undefined;
	const step = (t.plan.find((p) => p.status === "active") ?? t.plan.find((p) => p.status === "pending"))?.text;
	const open = t.decisionRequests.find((r) => r.status === "open");
	const manualOnly = `${delegator}：自主等级是 L0，agent 不执行；接管（tna task takeover ${id}）或调高等级`;
	switch (t.state) {
		case "draft": return "系统：起草契约，暂时不用人做什么";
		case "clarifying": return `${delegator}：确认或修改契约（tna confirm ${id}）`;
		case "waiting":
			if (open) return `${[...new Set([delegator, ...reviewers])].join("、")}：回答「${open.question}」（推荐：${open.options[open.recommended]!.label}）`;
			if (t.waitingOn?.kind === "dependency") return `系统：等依赖完成（${pending.join("、")}）`;
			return t.contract?.autonomy === "L0" ? manualOnly : `${delegator}：处理「${t.waitingOn?.reason}」`;
		case "ready": case "running": case "changes_requested":
			if (person) return `${person}：做完后提交（tna task submit ${id} …）`;
			if (t.contract?.autonomy === "L0") return manualOnly;
			if (t.state === "ready") return pending.length ? `系统：等依赖完成（${pending.join("、")}）` : "系统：排队等执行，暂时不用人做什么";
			return `${executor}：${t.state === "running" ? "执行中" : "按意见返工"}${step ? `（${step}）` : ""}，暂时不用人做什么`;
		case "verifying": return "系统：自检与独立验证中，暂时不用人做什么";
		case "in_review":
			if (t.relations.parent !== undefined) return `${owners}：在父任务 ${t.relations.parent} 上一起审阅`;
			if (t.risk?.level !== "R3") return `${owners}：审阅，接受或要求修改（tna review ${id}）`;
			return t.reviewConfirmations?.length ? `${owners}：第二次确认并接受（${t.reviewConfirmations.join("、")} 已确认，tna review ${id}）` : `${owners}：审阅并确认，R3 需要两次确认（tna review ${id}）`;
		case "failed": return `${delegator}：决定重试（tna task retry ${id} 原因）或取消`;
		case "accepted": return "无：已验收";
		case "cancelled": return "无：已取消";
	}
}

function setback(body: TaskEventBody): string | undefined {
	switch (body.type) {
		case "changes.requested": return `要求修改：${body.summary}`;
		case "rerun.requested": return `退回重跑：${body.summary}`;
		case "upstream.changed": return `前一个子任务变了：${body.title}`;
		case "self_check.failed": return `自检未通过：${body.reason}`;
		case "task.failed": return `运行失败：${body.reason}`;
		default: return undefined;
	}
}

function whereabouts(t: Task): string[] {
	const writable = [...new Set((t.scope?.resources ?? []).filter((r) => r.access === "write" && r.kind !== "service").map((r) => r.id.split(":")[0]!))];
	return writable.flatMap((repo) => {
		const delivered = t.delivery.findLast((d) => d.repo === repo);
		const pr = t.pullRequests?.find((p) => p.repo === repo);
		if (delivered) return [`仓库 ${repo}：已推到分支 ${delivered.branch}（${delivered.commit.slice(0, 12)}）`, ...(pr ? [`合并请求 ${pr.url}（${pr.state}）`] : [])];
		if (t.state === "accepted") return [`仓库 ${repo}：已验收，还没有推送记录`];
		return t.runs || t.submissions ? [`仓库 ${repo}：改动在任务工作区，验收前不推送（tna task workspace ${t.id}）`] : [`仓库 ${repo}：还没有改动`];
	});
}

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
					// 问的时候可以替人选，之后授权降了：等人答
					if (r.kind === "choice" && !["L3", "L4"].includes(task.contract?.autonomy ?? "L0")) continue;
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

	/** visible：调用方看得见哪些子任务；看不见的不并进父任务的简报 */
	brief(ctx: Ctx, id: string, visible: (taskId: string) => boolean = () => true): TaskBrief {
		const t = this.store.get(ctx, id);
		// 需求自己不干活：改动、自述、返工都在子任务身上
		const children = this.#children(ctx, id).filter((c) => c.state !== "cancelled" && visible(c.id));
		const all = [t, ...children];
		const from = <T>(pick: (x: Task) => T[], tag: (x: Task, item: T) => T): T[] => all.flatMap((x) => pick(x).map((item) => (x === t ? item : tag(x, item))));
		const lines = (pick: (x: Task) => string[]): string[] => [...new Set(from(pick, (x, item) => `${x.title}：${item}`))];
		const open = t.decisionRequests.filter((r) => r.status === "open");
		const checkpoint = t.checkpoints.at(-1)?.summary;
		const behind = ["draft", "clarifying", "ready", "waiting", "verifying", "in_review", "accepted"].includes(t.state) ? undefined : true;
		const stuck = children.filter((c) => c.state !== "in_review" && c.state !== "accepted");
		let next = nextStep(t, this.store.pendingDependencies(ctx, t));
		if (stuck.length && (t.state === "ready" || t.state === "running" || t.state === "changes_requested")) {
			const first = stuck.find((c) => c.state === "waiting" || c.state === "failed") ?? stuck[0]!;
			next = `子任务「${first.title}」→ ${nextStep(first, this.store.pendingDependencies(ctx, first))}`;
			if (stuck.length > 1) next += `（另有 ${stuck.length - 1} 个子任务未就绪）`;
		}
		const report = t.verifier ?? children.find((c) => c.verifier && c.verifier.conclusion !== "pass")?.verifier ?? children.find((c) => c.verifier)?.verifier;
		const findings = from((x) => (x.verifier?.findings ?? []).map((f) => ({ ...f })), (x, f) => ({ ...f, text: `${x.title}：${f.text}` }));
		const events = all.flatMap((x) => this.store.events(ctx, x.id).flatMap((e) => {
			const text = setback(e.body);
			return text === undefined ? [] : [{ gseq: e.gseq, text: x === t ? text : `${x.title}：${text}` }];
		}));
		return {
			taskId: t.id, title: t.title, goal: t.intent.goal, state: t.state, ball: t.ball,
			...(t.waitingOn ? { waiting: t.waitingOn.reason } : {}),
			decisions: from((x) => x.decisions, (x, d) => ({ ...d, question: `${x.title}：${d.question}` })),
			openQuestions: [
				...open.map((r) => `${r.question}（选项：${r.options.map((o) => o.label).join(" / ")}）`),
				...(t.contractConfirmed ? [] : t.draft?.openQuestions ?? []),
				...lines((x) => [...(x === t ? [] : x.decisionRequests.filter((r) => r.status === "open").map((r) => r.question)), ...x.comments.filter((c) => c.status === "open").map((c) => c.text)]),
			],
			nextStep: next,
			...(behind && t.submissions > 0 ? { stale: true as const } : {}),
			...(t.risk ? { risk: { level: t.risk.level, reasons: t.risk.reasons } } : {}),
			...(report ? { verifier: { conclusion: report.conclusion, findings: findings.sort((a, b) => SEVERITY[a.severity] - SEVERITY[b.severity]).map((f) => f.text) } } : {}),
			unverified: [...new Set([...(t.risk?.unverified ?? []), ...lines((x) => (x === t ? [] : x.risk?.unverified ?? [])), ...lines((x) => (x.staleUpstream ?? []).map((title) => `基于旧版：${title}`))])],
			uncertainties: lines((x) => x.agentNotes.uncertainties),
			tradeoffs: lines((x) => x.agentNotes.tradeoffs),
			rejected: lines((x) => x.agentNotes.rejectedOptions),
			// 没说明的改动最该先看，其余按涉及文件多少
			changes: from((x) => x.changeGroups.map((g) => ({ intent: g.intent, summary: g.summary, files: g.files.length })), (x, g) => ({ ...g, intent: `${x.title}：${g.intent}` }))
				.sort((a, b) => Number(b.intent.endsWith("未说明的改动")) - Number(a.intent.endsWith("未说明的改动")) || b.files - a.files),
			setbacks: [...new Set(events.sort((a, b) => b.gseq - a.gseq).map((e) => e.text))],
			where: lines(whereabouts),
			criteria: (t.contract?.criteria ?? []).map((c) => ({ text: c.text, status: c.status })),
			...(checkpoint === undefined ? {} : { checkpoint }),
			artifacts: all.flatMap((x) => x.artifacts.filter((a) => a.kind !== "diff" || a.runId === x.submissionRunId)).map((a) => ({ kind: a.kind, title: a.title, ...(a.uri === undefined ? {} : { uri: a.uri }) })),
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
	acceptWithChildren(ctx: Ctx, parentId: string, opts: { expectedVersion?: number; policyId?: string; unviewed?: boolean } = {}): Task {
		const requestHash = hashOf({ command: "acceptWithChildren", actor: ctx.actor, policyId: opts.policyId });
		return this.#db.tx(() => {
			const replayed = this.store.replay(ctx, parentId, requestHash);
			if (replayed) return replayed;
			const accept: TaskEventBody = { type: "task.accepted", confirmations: [], ...(opts.policyId === undefined ? {} : { policyId: opts.policyId }), ...(opts.unviewed ? { unviewed: true } : {}) };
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

const BRIEF_CHARS = 3600;
const STATUS_ORDER: Record<Criterion["status"], number> = { fail: 0, needs_judgment: 1, pending: 2, pass: 3 };

/** 大约一页的 markdown：按重要性排，超出的项只报数量 */
export function renderBrief(b: TaskBrief): string {
	let room = BRIEF_CHARS;
	const section = (title: string, items: string[], max: number, keep: "head" | "tail" = "head"): string[] => {
		const shown: string[] = [];
		for (const item of keep === "head" ? items : items.toReversed()) {
			const line = clip(item);
			if (shown.length === max || (shown.length > 0 && line.length > room)) break;
			shown.push(line);
			room -= line.length;
		}
		if (shown.length === 0) return [];
		if (keep === "tail") shown.reverse();
		const more = items.length - shown.length;
		return ["", `## ${title}`, ...shown.map((i) => `- ${i}`), ...(more ? [`- 另有 ${more} 项`] : [])];
	};
	const judged = [
		...(b.risk ? [`风险 ${b.risk.level}`, ...b.risk.reasons.filter((r) => !(b.verifier && r.startsWith("独立验证")))] : []),
		...(b.verifier ? [`独立验证：${CONCLUSIONS[b.verifier.conclusion]}`, ...b.verifier.findings] : []),
	];
	return [
		`# ${clip(b.title, 80)}`,
		"",
		`下一步：${clip(b.nextStep, 300)}`,
		`状态：${b.state}，球在 ${b.ball}${b.waiting === undefined ? "" : `（${clip(b.waiting)}）`}`,
		`目标：${clip(b.goal, 400)}`,
		...(b.stale ? ["注意：下面的改动与结论来自上一次提交"] : []),
		...section("待回答", b.openQuestions, 5),
		...section("风险与验证", judged, 6),
		...section("没验证到的", b.unverified, 5),
		...section("在哪", b.where, 4),
		...section("agent 拿不准的", b.uncertainties, 5),
		...section("返工与失败过", b.setbacks, 4),
		...section("改了什么", b.changes.map((c) => `${c.intent}：${c.summary}（${c.files} 个文件）`), 5),
		...section("判据", b.criteria.toSorted((x, y) => STATUS_ORDER[x.status] - STATUS_ORDER[y.status]).map((c) => `[${c.status}] ${c.text}`), 6),
		...section("取舍", b.tradeoffs, 3),
		...section("放弃的方案", b.rejected, 3),
		...section("已做决定", b.decisions.map((d) => `${d.question} → ${d.choice}${d.rationale ? `（${d.rationale}）` : ""}`), 6, "tail"),
		...(b.checkpoint === undefined ? [] : ["", "## 最近进展", clip(b.checkpoint, 600)]),
		...(b.context === undefined ? [] : ["", `上下文：全文 ${b.context.full} 条，只列标题 ${b.context.index} 条，agent 自己读 ${b.context.native} 条`]),
		...section("产物", b.artifacts.map((a) => `${a.kind}: ${a.title}${a.uri === undefined ? "" : ` ${a.uri}`}`), 4, "tail"),
		"",
	].join("\n");
}
