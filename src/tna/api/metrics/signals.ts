/** 记忆、审阅、打断、成本与采用：PRD §11 里不能只靠任务投影算出来的指标。数字由 collect.ts 取好传进来。 */
import type { Baseline } from "../../enterprise/baseline.ts";
import { IRREVERSIBLE_EFFECTS, SIZE_POINTS, type Task, type TaskEvent } from "../../types.ts";
import { type MetricItem, ratio, tally } from "./common.ts";
import type { Observed } from "./value.ts";

export interface Tally { numerator: number; denominator: number; note?: string }

export interface Signals {
	/** 系统判断归属的消息数，与其中人事后改过或撤销过的 */
	attribution?: { routed: number; corrected: number };
	/** 记忆质量由记忆模块提供；没接上时显示「暂无数据」 */
	memory?: { repeatedExplanations?: Tally; recurrenceRate?: Tally };
	humanPlants?: { total: number; detected: number; reviewers: number };
	/** 每人每天产生了多少件要打断人的事，以及他当天的上限 */
	interrupts?: { count: number; limit: number }[];
	sizeReviews?: { reviewed: number; changed: number };
	/** 人工时薪（美元）；没配就不算成本占比 */
	hourlyRateUsd?: number;
}

const DAY = 86_400_000;
const WEEK = 7 * DAY;
/** 参与埋点的人少于这个数就不给合计：两个人时一减就知道另一个人的检出率 */
export const MIN_REVIEWERS = 3;

/** 不可逆动作登记时，前面必须已有人放行：人验收过这个任务，或人批复过这一步 */
export function missedIrreversible(events: readonly TaskEvent[]): { total: number; missed: number } {
	let accepted = false;
	/** 批复一步只放行一个动作，不能拿来给后面的背书 */
	let granted = 0;
	let total = 0;
	let missed = 0;
	const steps = new Set<string>();
	const skipped = new Set(events.flatMap((e) => (e.body.type === "effect.settled" && e.body.outcome === "not_executed" ? [e.body.key] : [])));
	for (const { actor, body } of events) {
		if (body.type === "decision.requested" && body.request.kind === "step_approval") steps.add(body.request.id);
		if (actor.kind === "human" && body.type === "task.accepted") accepted = true;
		if (actor.kind === "human" && body.type === "decision.resolved" && steps.has(body.requestId) && body.option !== 1) granted++;
		if (body.type !== "effect.intended" || !IRREVERSIBLE_EFFECTS.has(body.effect.class) || skipped.has(body.effect.key)) continue;
		total++;
		if (accepted) continue;
		if (granted > 0) granted--;
		else missed++;
	}
	return { total, missed };
}

/** 采用类指标看的是团队从接入到现在的全程，不受时间段限制 */
export function adoption(tasks: readonly Task[], eventsOf: (taskId: string) => readonly TaskEvent[], now: number): { firstWeek: Tally; retention: Tally } {
	const firstWeek = { numerator: 0, denominator: 0 };
	const retention = { numerator: 0, denominator: 0 };
	for (const project of new Set(tasks.map((t) => t.project))) {
		const own = tasks.filter((t) => t.project === project);
		const started = Math.min(...own.map((t) => t.createdAt));
		const delivered = own.some((t) => t.kind === "requirement" && t.enteredAt.accepted !== undefined && t.enteredAt.accepted <= started + WEEK);
		if (delivered) firstWeek.numerator++;
		if (delivered || now >= started + WEEK) firstWeek.denominator++;
		if (now < started + 12 * WEEK) continue;
		retention.denominator++;
		// 外部触发建的不算人在委派
		const delegated = own.filter((t) => t.relations.parent === undefined && eventsOf(t.id)[0]?.actor.kind !== "system").map((t) => now - t.createdAt);
		if ([0, 1, 2, 3].every((w) => delegated.some((ago) => ago >= w * WEEK && ago < (w + 1) * WEEK))) retention.numerator++;
	}
	return { firstWeek, retention };
}

export interface SignalInput extends Signals {
	tasks: readonly Task[];
	ranged: readonly TaskEvent[];
	eventsOf: (taskId: string) => readonly TaskEvent[];
	requirements: readonly Observed[];
	baselines: ReadonlyMap<string, Baseline>;
	inRange: (at: number | undefined) => boolean;
	now: number;
}

export function signalItems(input: SignalInput): MetricItem[] {
	const items: MetricItem[] = [];
	const { attribution = { routed: 0, corrected: 0 }, humanPlants, interrupts = [], sizeReviews = { reviewed: 0, changed: 0 }, hourlyRateUsd } = input;

	const effects = new Set(input.ranged.filter((e) => e.body.type === "effect.intended").map((e) => e.taskId));
	const r3 = [...effects].map((id) => missedIrreversible(input.eventsOf(id))).reduce((a, b) => ({ total: a.total + b.total, missed: a.missed + b.missed }), { total: 0, missed: 0 });
	items.push(tally("r3_missed", "R3 漏判数", r3.missed, r3.total, { target: "0", note: "不可逆动作登记之前没有人验收或放行过；分母是登记过的不可逆动作数" }));

	items.push(ratio("attribution_accuracy", "归属判断准确率", attribution.routed - attribution.corrected, attribution.routed, "ratio", {
		target: "≥ 95%", note: "线上口径：系统判断归属的消息里，事后没有被人改归属或撤销的占比；主动撤销也算判错，只会低估",
	}));

	const { repeatedExplanations: repeated, recurrenceRate: recurrence } = input.memory ?? {};
	items.push(tally("repeated_explanations", "重复解释次数", repeated?.numerator ?? 0, repeated?.denominator ?? 0, { target: "趋近于 0", note: repeated ? repeated.note ?? "人再次提供已入库信息的次数" : "记忆质量统计还没接上" }));
	items.push(ratio("recurrence_rate", "纠正过的问题再次出现的比例", recurrence?.numerator ?? 0, recurrence?.denominator ?? 0, "ratio", { note: recurrence ? recurrence.note ?? "人纠正过的记忆涉及的问题又出现" : "记忆质量统计还没接上" }));

	const enough = humanPlants !== undefined && humanPlants.reviewers >= MIN_REVIEWERS;
	items.push(ratio("human_detection_rate", "人埋点缺陷检出率", enough ? humanPlants.detected : 0, enough ? humanPlants.total : 0, "ratio", {
		target: "≥ 90%",
		note: humanPlants === undefined || humanPlants.total === 0 || enough ? "全租户累计，不分项目与时间段；个人的数字只有本人可见" : `参与埋点的人不足 ${MIN_REVIEWERS} 位，不给合计，以免推出个人`,
	}));

	const over = interrupts.filter((d) => d.count > d.limit).length;
	items.push(ratio("interrupts_per_day", "每人每天打断次数", interrupts.reduce((n, d) => n + d.count, 0), interrupts.length, "count", {
		target: "不超过本人上限", note: `按产生的事项计，分母是有事项的人·天；其中 ${over} 个人·天超过上限，超出的非紧急事项并入了摘要`,
	}));

	// 只算有锁定基线的团队：没有基线就没有「等价人工」可言
	let model = 0;
	let human = 0;
	for (const r of input.requirements) {
		const rows = input.baselines.get(r.task.project)?.rows;
		const perPoint = r.task.size && (rows?.find((x) => x.size === r.task.size)?.hoursPerPoint ?? rows?.find((x) => x.size === null)?.hoursPerPoint);
		if (!perPoint || !hourlyRateUsd) continue;
		model += r.tree.reduce((n, t) => n + t.usage.costUsd, 0);
		human += SIZE_POINTS[r.task.size!] * perPoint * hourlyRateUsd;
	}
	items.push(ratio("cost_vs_human", "单位成果成本占等价人工成本", model, human, "ratio", {
		target: "< 10%", note: hourlyRateUsd ? `模型费用 ÷（需求点 × 基线工时 × 时薪 ${hourlyRateUsd} 美元）；只含有锁定基线的团队` : "没有配置人工时薪",
	}));

	const rework = input.ranged.filter((e) => (e.body.type === "changes.requested" && (e.body.cause === "context_missing" || e.body.cause === "context_wrong"))
		|| (e.body.type === "rerun.requested" && !input.tasks.find((t) => t.id === e.taskId)?.relations.children.length)).length;
	const accepted = input.tasks.filter((t) => t.state === "accepted" && input.inRange(t.enteredAt.accepted)).length;
	items.push(ratio("context_rework_per_task", "每个已验收任务的上下文返工次数", rework, accepted, "count", { target: "下降 80%", note: "归因为上下文缺失或错误的返工，加上记忆纠正引起的重跑" }));

	items.push(ratio("size_mismatch_rate", "规模复核差异率", sizeReviews.changed, sizeReviews.reviewed, "ratio", { note: "每月抽样复核的需求里，复核人认为规模选得不对的占比" }));

	const { firstWeek, retention } = adoption(input.tasks, input.eventsOf, input.now);
	items.push(ratio("first_week_usable", "首周可用率", firstWeek.numerator, firstWeek.denominator, "ratio", { target: "≥ 80%", note: "接入（项目里出现第一个任务）后 7 天内交付第一个已验收需求的团队占比；未满 7 天的不计入" }));
	items.push(ratio("retention_12w", "12 周留存", retention.numerator, retention.denominator, "ratio", { target: "≥ 70%", note: "接入满 12 周的团队里，最近 4 周每周都有人委派的占比" }));
	return items;
}
