/** 指标的公共形状与小工具 */
import type { RequirementSize, Task } from "../../types.ts";

export interface MetricItem {
	id: string;
	label: string;
	value: number | null;
	unit: "ratio" | "count" | "ms" | "usd" | "points_per_hour";
	target?: string;
	/** 目标写得成一个数时给出，画目标线用 */
	goal?: { op: ">=" | "<="; value: number };
	numerator: number;
	denominator: number;
	note?: string;
	/** 还不能给数时缺什么；界面写「尚未校准」，不写 0 */
	pending?: string;
}

/** 按团队与规模档分别报告，不跨团队平均（PRD §3.4） */
export interface GroupRow {
	project: string;
	/** null = 该团队全部规模 */
	size: RequirementSize | null;
	value: number | null;
	numerator: number;
	denominator: number;
	baseline: { version: number; value: number | null; samples: number; sufficient: boolean } | null;
	/** 相对基线的倍数（越大越好）；没有锁定的基线或分母为零时为 null，界面显示「未校准」 */
	multiple: number | null;
}

type Unit = MetricItem["unit"];
export type Extra = { target?: string; note?: string };

export function ratio(id: string, label: string, numerator: number, denominator: number, unit: Unit, extra: Extra = {}): MetricItem {
	return { id, label, value: denominator === 0 ? null : numerator / denominator, unit, numerator, denominator, ...extra };
}

/** 计数类：值就是分子，分母说明是从多少个里数出来的；一个都没有时是「暂无数据」而不是 0 */
export function tally(id: string, label: string, numerator: number, denominator: number, extra: Extra = {}): MetricItem {
	return { id, label, value: denominator === 0 ? null : numerator, unit: "count", numerator, denominator, ...extra };
}

export function middle(samples: readonly number[]): number | null {
	const s = [...samples].sort((a, b) => a - b);
	return s.length === 0 ? null : (s[(s.length - 1) >> 1]! + s[s.length >> 1]!) / 2;
}

/** 中位数类：分子是中位数本身，分母是样本数 */
export function median(id: string, label: string, samples: readonly number[], extra: Extra = {}): MetricItem {
	const value = middle(samples);
	const note = ["中位数；分母是样本数", extra.note].filter(Boolean).join("。");
	return { id, label, value, unit: "ms", numerator: value ?? 0, denominator: samples.length, ...extra, note };
}

/** 任务与它看得见的全部后代 */
export function treeOf(byId: ReadonlyMap<string, Task>, root: Task): Task[] {
	const out = [root];
	for (const t of out) for (const id of t.relations.children) {
		const child = byId.get(id);
		if (child) out.push(child);
	}
	return out;
}
