/**
 * 度量（PRD §3、§11）。纯函数：任务投影 + 事件 + 上下文清单 → 指标。
 * 分母为零时 value 为 null。系统量不出来的指标（归属准确率、重复解释、R3 漏判、留存等）不列。
 */
import { type ContextManifest, SIZE_POINTS, type Task, type TaskEvent, type RiskLevel } from "../types.ts";

export interface MetricItem {
	id: string;
	label: string;
	value: number | null;
	unit: "ratio" | "count" | "ms" | "usd" | "points_per_hour";
	target?: string;
	numerator: number;
	denominator: number;
	note?: string;
}

export interface Metrics {
	items: MetricItem[];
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
}

type Unit = MetricItem["unit"];
type Extra = { target?: string; note?: string };

function ratio(id: string, label: string, numerator: number, denominator: number, unit: Unit, extra: Extra = {}): MetricItem {
	return { id, label, value: denominator === 0 ? null : numerator / denominator, unit, numerator, denominator, ...extra };
}

/** 中位数类：分子是中位数本身，分母是样本数 */
function median(id: string, label: string, samples: number[], extra: Extra = {}): MetricItem {
	const s = [...samples].sort((a, b) => a - b);
	const mid = s.length === 0 ? 0 : (s[(s.length - 1) >> 1]! + s[s.length >> 1]!) / 2;
	const note = ["中位数；分母是样本数", extra.note].filter(Boolean).join("。");
	return { id, label, value: s.length === 0 ? null : mid, unit: "ms", numerator: mid, denominator: s.length, ...extra, note };
}

export function computeMetrics(input: MetricsInput): Metrics {
	const { tasks, events, manifests, from = 0, to = Number.MAX_SAFE_INTEGER } = input;
	const inRange = (at: number | undefined): boolean => at !== undefined && at >= from && at <= to;
	const byId = new Map(tasks.map((t) => [t.id, t]));
	const tree = (root: Task): Task[] => {
		const out = [root];
		for (const t of out) for (const id of t.relations.children) {
			const child = byId.get(id);
			if (child) out.push(child);
		}
		return out;
	};
	const byTask = new Map<string, TaskEvent[]>();
	for (const e of events) {
		const own = byTask.get(e.taskId);
		if (own) own.push(e);
		else byTask.set(e.taskId, [e]);
	}
	const ranged = events.filter((e) => inRange(e.at));
	const accepted = tasks.filter((t) => t.state === "accepted" && inRange(t.enteredAt.accepted));
	const requirements = accepted.filter((t) => t.kind === "requirement");
	const items: MetricItem[] = [];

	const scored = requirements.filter((t) => t.size && tree(t).every((x) => x.escapedDefects === 0));
	const attentionMs = ranged.reduce((sum, e) => (e.body.type === "attention.recorded" ? sum + e.body.ms : sum), 0);
	items.push(ratio("voah", "每注意力小时已验收需求点（VOAH）", scored.reduce((s, t) => s + SIZE_POINTS[t.size!], 0), attentionMs / 3_600_000, "points_per_hour", {
		target: "相对基线 100 倍",
		note: "代理值：以系统内验收代替上线，未等 14 天观察期（已剔除报过逃逸缺陷的需求）；注意力只含本系统记录到的时间（含花在未验收任务上的），不含会议等",
	}));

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
		const samples = [...reviewMs].filter(([id]) => byId.get(id)?.risk?.level === level).map(([, ms]) => ms);
		const target = targets[level];
		items.push(median(`review_ms_${level}`, `审阅时间（${level}）`, samples, { ...(target ? { target } : {}), note: "按任务累计界面记录的审阅时长" }));
	}

	const ran = new Set(ranged.filter((e) => e.body.type === "run.started").map((e) => e.taskId));
	items.push(ratio("interrupts_per_task", "每任务打断次数", ranged.filter((e) => e.body.type === "decision.requested").length, ran.size, "count", { note: "决策请求数 / 有过运行的任务数" }));

	const active = tasks.filter((t) => t.state === "running" || t.state === "waiting" || t.state === "verifying");
	items.push(ratio("active_tasks", "人均并发活跃任务数", active.length, new Set(active.map((t) => t.ownership.delegator)).size, "count", { target: "100 以上", note: "此刻快照，不受时间段限制" }));

	// 记忆纠正引起的重跑就是上下文返工；父任务的那条由子任务带出来，不重复计
	const rework = ranged.flatMap((e) => {
		if (e.body.type === "changes.requested") return [e.body.cause];
		return e.body.type === "rerun.requested" && !byId.get(e.taskId)?.relations.children.length ? ["context_wrong" as const] : [];
	});
	const attributed = rework.filter((c) => c !== undefined);
	items.push(ratio("context_rework_share", "上下文相关返工占比", attributed.filter((c) => c === "context_missing" || c === "context_wrong").length, attributed.length, "ratio", {
		target: "下降 80%", note: `只统计填了归因的返工；另有 ${rework.length - attributed.length} 次未归因`,
	}));

	const loaded = manifests.filter((m) => inRange(m.compiledAt)).flatMap((m) => m.items);
	items.push(ratio("memory_cite_rate", "清单条目使用率", loaded.filter((i) => i.usage?.cited).length, loaded.length, "ratio", { target: "≥ 70%", note: "以执行端自报的引用为准；不含无权查看的条目" }));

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

	items.push(median("cycle_ms", "需求交付周期", requirements.map((t) => t.enteredAt.accepted! - t.createdAt), {
		target: "≤ 1 个工作日", note: "代理值：从进入本系统到验收，日历时间；不含此前排队与之后的上线",
	}));

	const outcomes = accepted.filter((t) => t.relations.parent === undefined);
	items.push(ratio("cost_per_outcome_usd", "单位成果成本", outcomes.flatMap(tree).reduce((s, t) => s + t.usage.costUsd, 0), outcomes.length, "usd", { note: "只含记录到的模型费用，含子任务" }));

	if (input.verifierPlants) {
		items.push(ratio("verifier_detection_rate", "验证器埋点缺陷检出率", input.verifierPlants.detected, input.verifierPlants.total, "ratio", { target: "≥ 90%", note: "全租户累计，不分项目与时间段" }));
	}
	return { items, generatedAt: input.now };
}
