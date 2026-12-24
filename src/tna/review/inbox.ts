/** 收件箱（技术方案 §7.4）。纯函数。 */
import type { InboxItem, RiskLevel, Task } from "../types.ts";

export interface InboxNotice {
	id: string;
	taskId: string;
	kind: "spot_check" | "superseded";
	ask: string;
	since: number;
	/** 指定接收人；缺省按任务的委派人与审阅人 */
	to?: string;
}

export interface InboxInput {
	tasks: Task[];
	/** 正在等该任务的下游任务数（含传递） */
	blocking: (taskId: string) => number;
	actor: string;
	now: number;
	/** 每人每日打断上限 */
	interruptLimit: number;
	interruptsToday: number;
	notices: InboxNotice[];
	/** 本人的免打扰与摘要时间：返回 true 的先放进摘要 */
	hold?: (item: InboxItem) => boolean;
}

const WEIGHT: Record<RiskLevel, number> = { R0: 1, R1: 2, R2: 4, R3: 8 };
const TERMINAL = new Set<Task["state"]>(["accepted", "cancelled"]);
/** 尚未评估风险时各类条目的取值 */
const UNKNOWN: Record<InboxItem["category"], RiskLevel> = { decision: "R1", review: "R3", exception: "R2", notice: "R1" };

const responsible = (t: Task, actor: string): boolean => t.ownership.delegator === actor || t.ownership.reviewers.includes(actor);

export function buildInbox(input: InboxInput): { items: InboxItem[]; digest: InboxItem[] } {
	const { actor, now } = input;
	const byId = new Map(input.tasks.map((t) => [t.id, t]));
	const all: InboxItem[] = [];

	const push = (task: Task, category: InboxItem["category"], id: string, ask: string, since: number, decision?: InboxItem["decision"]) => {
		const blocking = input.blocking(task.id);
		const level = task.risk?.level;
		const waited = Math.max(0, now - since) / 86_400_000;
		const item: InboxItem = {
			id, category, taskId: task.id, title: task.title, project: task.project, blocking, ask, since,
			score: WEIGHT[level ?? UNKNOWN[category]] * (1 + blocking) * (1 + waited),
			digestible: level !== "R3" && !(category === "decision" && blocking > 0),
		};
		if (level) item.risk = level;
		if (decision) item.decision = decision;
		all.push(item);
	};

	for (const task of input.tasks) {
		if (TERMINAL.has(task.state) || !responsible(task, actor)) continue;
		const parent = task.relations.parent ? byId.get(task.relations.parent) : undefined;
		// 子任务由父任务聚合；只有父任务确实能被同一个人看到时才隐藏
		const aggregated = parent !== undefined && !TERMINAL.has(parent.state) && parent.state !== "failed" && responsible(parent, actor);

		if (task.state === "failed") {
			push(task, "exception", `exception:${task.id}`, `任务失败，需要你决定重试或取消：${task.failure?.reason ?? "原因未知"}`, task.failure?.at ?? task.updatedAt);
			continue;
		}
		const open = task.decisionRequests.filter((r) => r.status === "open");
		for (const r of open) {
			push(task, r.kind === "budget" ? "exception" : "decision", `decision:${task.id}:${r.id}`, r.question, r.createdAt, r);
		}
		if (open.length === 0 && task.waitingOn?.kind === "budget") {
			push(task, "exception", `exception:${task.id}`, `预算用尽：${task.waitingOn.reason}`, task.stateSince ?? task.updatedAt);
		}
		// 等人处理但没有决策单（如缺凭据）：不提示就会一直静默等下去
		if (open.length === 0 && task.waitingOn?.kind === "human") {
			push(task, "exception", `exception:${task.id}`, `等待你处理：${task.waitingOn.reason}`, task.stateSince ?? task.updatedAt);
		}
		if (task.state === "clarifying" && !open.some((r) => r.kind === "contract")) {
			push(task, "decision", `contract:${task.id}`, "确认验收契约", task.stateSince ?? task.createdAt);
		}
		// 只聚合审阅；契约待确认的子任务若也隐藏，没人会知道它停着
		if (task.state === "in_review" && !aggregated) {
			push(task, "review", `review:${task.id}`, task.relations.rivals?.length ? "几个 agent 各做了一份：比一比，接受其中一份" : "审阅结果并决定是否接受", task.stateSince ?? task.updatedAt);
		}
	}

	for (const n of input.notices) {
		const task = byId.get(n.taskId);
		if (!task || (n.to !== undefined ? n.to !== actor : !responsible(task, actor))) continue;
		push(task, "notice", `notice:${n.id}`, n.ask, n.since);
	}

	all.sort((a, b) => b.score - a.score || a.since - b.since || (a.id < b.id ? -1 : a.id > b.id ? 1 : 0));

	// 不可并入摘要的条目照常打断，但同样占用当日额度
	let slots = input.interruptLimit - input.interruptsToday - all.filter((i) => !i.digestible).length;
	const items: InboxItem[] = [];
	const digest: InboxItem[] = [];
	for (const item of all) {
		if (!item.digestible || (!input.hold?.(item) && slots-- > 0)) items.push(item);
		else digest.push(item);
	}
	return { items, digest };
}
