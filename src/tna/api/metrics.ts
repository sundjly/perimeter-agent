/**
 * 度量（PRD §3、§11）。纯函数：任务投影 + 事件 + 上下文清单 → 指标。
 * 分母为零时 value 为 null，界面显示「暂无数据」；每项都带分子、分母与口径说明。
 */
import type { Baseline } from "../enterprise/baseline.ts";
import type { ContextManifest, RiskLevel, Task, TaskEvent } from "../types.ts";
import { median, type MetricItem, ratio, treeOf } from "./metrics/common.ts";
import { GOALS } from "./metrics/goals.ts";
import { signalItems, type Signals } from "./metrics/signals.ts";
import { MIN_PLAUSIBLE_MS } from "../review/pace.ts";
import { cycleItem, type Groups, groupRows, observe, type Observed, valueItems } from "./metrics/value.ts";

export type { GroupRow, MetricItem } from "./metrics/common.ts";

const MIN_MEASURED = 5;

export interface Metrics {
	items: MetricItem[];
	/** 按团队与规模档的明细与倍数 */
	groups: Groups;
	generatedAt: number;
}

export interface MetricsInput {
	tasks: Task[];
	/** 上述任务的全部事件 */
	events: TaskEvent[];
	/** 上述任务的上下文清单 */
	manifests: ContextManifest[];
	from?: number;
	to?: number;
	now: number;
	/** 验证器埋点检出（全租户累计，不分项目与时间段） */
	verifierPlants?: { total: number; detected: number };
	/** 项目 → 现行（已锁定）基线 */
	baselines?: ReadonlyMap<string, Baseline>;
	signals?: Signals;
	/** 给 VOAH 与倍数之前至少要有几个期满且有查看记录的需求 */
	minMeasured?: number;
}

export function computeMetrics(input: MetricsInput): Metrics {
	const { tasks, events, manifests, from = 0, to = Number.MAX_SAFE_INTEGER } = input;
	const inRange = (at: number | undefined): boolean => at !== undefined && at >= from && at <= to;
	const byId = new Map(tasks.map((t) => [t.id, t]));
	const byTask = new Map<string, TaskEvent[]>();
	for (const e of events) {
		const own = byTask.get(e.taskId);
		if (own) own.push(e);
		else byTask.set(e.taskId, [e]);
	}
	const eventsOf = (id: string): readonly TaskEvent[] => byTask.get(id) ?? [];
	const ranged = events.filter((e) => inRange(e.at));
	const accepted = tasks.filter((t) => t.state === "accepted" && inRange(t.enteredAt.accepted));
	const requirements = tasks.filter((t) => t.kind === "requirement").map((t) => observe(t, byId, eventsOf, input.now)).filter((r): r is Observed => r !== undefined && inRange(r.at));
	const attention = new Map<string, number>();
	for (const e of ranged) if (e.body.type === "attention.recorded") attention.set(e.taskId, (attention.get(e.taskId) ?? 0) + e.body.ms);
	const unviewed = new Set(events.filter((e) => e.body.type === "task.accepted" && e.body.unviewed).map((e) => e.taskId));
	const measured = (r: Observed): boolean => !unviewed.has(r.task.id) && r.tree.some((t) => (attention.get(t.id) ?? 0) > 0);
	const value = { tasks, byId, requirements, attention, baselines: input.baselines ?? new Map<string, Baseline>(), measured, minMeasured: input.minMeasured ?? MIN_MEASURED };
	const items: MetricItem[] = valueItems(value);

	const reviewed = accepted.filter((t) => t.submissions > 0);
	const firstPass = reviewed.filter((t) => t.submissions === 1 && !byTask.get(t.id)?.some((e) => e.body.type === "changes.requested" || e.body.type === "rerun.requested"));
	items.push(ratio("first_pass_rate", "一次通过率", firstPass.length, reviewed.length, "ratio", { target: "90%" }));

	const confirms: number[] = [];
	for (const t of tasks) {
		const first = byTask.get(t.id)?.find((e) => e.body.type === "contract.confirmed" && e.actor.kind === "human");
		if (first && inRange(first.at)) confirms.push(first.at - t.createdAt);
	}
	items.push(median("contract_confirm_ms", "契约确认时间", confirms, { target: "≤ 60 秒", note: "从任务创建到人确认契约" }));

	const reviewMs = new Map<string, number>();
	for (const e of ranged) {
		if (e.body.type === "attention.recorded" && e.body.surface === "review") reviewMs.set(e.taskId, (reviewMs.get(e.taskId) ?? 0) + e.body.ms);
	}
	const targets: Partial<Record<RiskLevel, string>> = { R1: "≤ 30 秒", R2: "≤ 5 分钟" };
	for (const level of ["R0", "R1", "R2", "R3"] as const) {
		const all = [...reviewMs].filter(([id]) => byId.get(id)?.risk?.level === level).map(([, ms]) => ms);
		// 快得读不完的不算达标样本，单独数出来
		const samples = all.filter((ms) => ms >= MIN_PLAUSIBLE_MS);
		const quick = all.length - samples.length;
		const target = targets[level];
		items.push(median(`review_ms_${level}`, `审阅时间（${level}）`, samples, { ...(target ? { target } : {}), note: quick ? `按任务累计界面记录的审阅时长。另有 ${quick} 件不到 5 秒就决定了，不计入` : "按任务累计界面记录的审阅时长" }));
	}

	const byHand = ranged.filter((e) => e.body.type === "task.accepted" && e.actor.kind === "human" && byId.get(e.taskId)?.relations.parent === undefined);
	const seen = byHand.filter((e) => !unviewed.has(e.taskId)).length;
	items.push(ratio("attention_coverage", "验收时记到查看时间的占比", seen, byHand.length, "ratio", { note: `${byHand.length} 次人工验收里 ${seen} 次记到了；其余是没有记录（没查看就接受），不按 0 秒算` }));

	const blockers = ranged.filter((e) => e.body.type === "evidence.attached" && e.body.evidence.kind === "verifier" && e.body.evidence.ok === false).length;
	items.push(ratio("verifier_false_alarm_rate", "验证器阻断意见被判误报的占比", ranged.filter((e) => e.body.type === "finding.dismissed").length, blockers, "ratio", { note: "人看过后标为误报的条数 / 验证器提出的阻断意见条数" }));

	const ran = new Set(ranged.filter((e) => e.body.type === "run.started").map((e) => e.taskId));
	items.push(ratio("interrupts_per_task", "每任务打断次数", ranged.filter((e) => e.body.type === "decision.requested").length, ran.size, "count", { note: "决策请求数 / 有过运行的任务数" }));

	const active = tasks.filter((t) => t.state === "running" || t.state === "waiting" || t.state === "verifying");
	items.push(ratio("active_tasks", "单人并发活跃任务数", active.length, new Set(active.map((t) => t.ownership.delegator)).size, "count", { target: "100 以上", note: "此刻快照，不受时间段限制" }));

	// 记忆纠正引起的重跑就是上下文返工；父任务的那条由子任务带出来，不重复计
	const rework = ranged.flatMap((e) => {
		if (e.body.type === "changes.requested") return [e.body.cause];
		return e.body.type === "rerun.requested" && !byId.get(e.taskId)?.relations.children.length ? ["context_wrong" as const] : [];
	});
	const attributed = rework.filter((c) => c !== undefined);
	items.push(ratio("context_rework_share", "上下文相关返工占比", attributed.filter((c) => c === "context_missing" || c === "context_wrong").length, attributed.length, "ratio", {
		target: "下降 80%", note: `只统计填了归因的返工；另有 ${rework.length - attributed.length} 次未归因`,
	}));

	// 目录行只是让 agent 看得见，没展开也没引用的不算装载；agent 自己从仓库读的不归这里管
	const loaded = manifests.filter((m) => inRange(m.compiledAt)).flatMap((m) => m.items)
		.filter((i) => i.form !== "native" && (i.form !== "index" || i.opened || i.usage?.cited));
	items.push(ratio("memory_cite_rate", "清单条目使用率", loaded.filter((i) => i.usage?.cited).length, loaded.length, "ratio", { target: "≥ 70%", note: "分母是装了全文的和被展开读过的，目录行不算；分子是执行端自报引用过的；不含无权查看的条目" }));

	items.push(ratio("escaped_defect_rate", "逃逸缺陷率", accepted.filter((t) => t.escapedDefects > 0).length, accepted.length, "ratio", { target: "不高于基线", note: "只含有人在系统里登记过的缺陷" }));
	items.push(ratio("auto_accept_share", "零注意力任务占比（策略自动验收）", accepted.filter((t) => t.acceptedBy?.policyId !== undefined).length, accepted.length, "ratio", { target: "50%" }));

	let finished = 0;
	let unattended = 0;
	for (const t of tasks) {
		const own = byTask.get(t.id) ?? [];
		const ready = own.findIndex((e) => e.body.type === "contract.confirmed");
		const review = own.findIndex((e) => e.body.type === "review.ready");
		if (ready < 0 || review < ready || !inRange(own[review]!.at)) continue;
		finished++;
		if (!own.slice(ready + 1, review).some((e) => e.body.type === "decision.requested" || (e.actor.kind === "human" && e.body.type !== "attention.recorded"))) unattended++;
	}
	items.push(ratio("unattended_rate", "无人值守完成率", unattended, finished, "ratio", { target: "≥ 80%" }));

	items.push(cycleItem(requirements));

	const outcomes = accepted.filter((t) => t.relations.parent === undefined);
	items.push(ratio("cost_per_outcome_usd", "单位成果成本", outcomes.flatMap((t) => treeOf(byId, t)).reduce((s, t) => s + t.usage.costUsd, 0), outcomes.length, "usd", { note: "只含记录到的模型费用，含子任务；占人工成本的比例另列" }));

	if (input.verifierPlants) {
		items.push(ratio("verifier_detection_rate", "验证器埋点缺陷检出率", input.verifierPlants.detected, input.verifierPlants.total, "ratio", { target: "≥ 90%", note: "全租户累计，不分项目与时间段" }));
	}
	items.push(...signalItems({ ...input.signals, tasks, ranged, eventsOf, requirements, baselines: value.baselines, inRange, now: input.now }));
	return { items: items.map((m) => (GOALS[m.id] ? { ...m, goal: GOALS[m.id]! } : m)), groups: groupRows(value), generatedAt: input.now };
}
