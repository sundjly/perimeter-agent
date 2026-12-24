/** 北极星与它的护栏：14 天观察期、VOAH、交付周期、逃逸缺陷，以及相对基线的倍数。 */
import type { Baseline, BaselineRow } from "../../enterprise/baseline.ts";
import { type RequirementSize, SIZE_POINTS, type Task, type TaskEvent } from "../../types.ts";
import { type GroupRow, type MetricItem, middle, ratio, treeOf } from "./common.ts";

export const OBSERVATION_MS = 14 * 86_400_000;

export interface Observed {
	task: Task;
	tree: Task[];
	/** 观察期从这里起算：有上线时间用上线时间，否则用验收时间代替 */
	at: number;
	released: boolean;
	state: "observing" | "clean" | "defective";
}

/** 上线时间由集成线写入投影；没有这个字段的旧任务按验收时间算 */
export const releasedAt = (t: Task): number | undefined => (t as Task & { releasedAt?: number }).releasedAt;

export function observe(task: Task, byId: ReadonlyMap<string, Task>, eventsOf: (taskId: string) => readonly TaskEvent[], now: number): Observed | undefined {
	const accepted = task.enteredAt.accepted;
	if (task.state !== "accepted" || accepted === undefined) return undefined;
	const tree = treeOf(byId, task);
	const release = releasedAt(task);
	const at = release ?? accepted;
	const defects = tree.flatMap((t) => {
		const own = eventsOf(t.id).filter((e) => e.body.type === "defect.escaped").map((e) => e.at);
		// 投影里有计数却找不到事件：时间不明，按期内算
		return own.length > 0 || t.escapedDefects === 0 ? own : [at];
	});
	const end = at + OBSERVATION_MS;
	return { task, tree, at, released: release !== undefined, state: defects.some((d) => d < end) ? "defective" : now < end ? "observing" : "clean" };
}

export interface ValueInput {
	tasks: Task[];
	byId: ReadonlyMap<string, Task>;
	requirements: Observed[];
	/** 时间段内每个任务上的注意力毫秒 */
	attention: ReadonlyMap<string, number>;
	baselines: ReadonlyMap<string, Baseline>;
	/** 验收时记到了查看时间的需求；没记到的不是 0 小时，而是不知道 */
	measured: (r: Observed) => boolean;
	/** 期满且有记录的需求少于这么多，一两个样本说明不了什么 */
	minMeasured: number;
}

const HOUR = 3_600_000;
const pointsOf = (list: readonly Observed[]) => list.reduce((n, r) => n + (r.task.size ? SIZE_POINTS[r.task.size] : 0), 0);
const cycleOf = (r: Observed) => r.at - r.task.createdAt;

/** 仍在观察期的需求，点数和花在它身上的注意力都先不算：只剔一边会让结果偏低或偏高 */
function settledAttention(input: ValueInput): Map<string, number> {
	const held = new Set(input.requirements.filter((r) => r.state === "observing").flatMap((r) => r.tree.map((t) => t.id)));
	return new Map([...input.attention].filter(([id]) => !held.has(id)));
}

export function valueItems(input: ValueInput): MetricItem[] {
	const { requirements } = input;
	const clean = requirements.filter((r) => r.state === "clean" && input.measured(r));
	const observing = requirements.filter((r) => r.state === "observing");
	const hours = [...settledAttention(input).values()].reduce((a, b) => a + b, 0) / HOUR;
	const proxies = requirements.filter((r) => !r.released).length;
	const release = proxies === 0 ? "以上线时间起算" : `代理值：${proxies} 个需求没有上线记录，以验收时间代替`;
	const voah = ratio("voah", "每注意力小时已验收需求点（VOAH）", pointsOf(clean), hours, "points_per_hour", {
		target: "相对基线 100 倍",
		note: `只计上线满 14 天、期内无逃逸缺陷且记到了查看时间的需求。${release}；注意力只含本系统记录到的时间（含花在未验收任务上的，不含观察中需求的），不含会议等`,
	});
	const pending = input.baselines.size === 0 ? "还没有锁定的基线" : clean.length < input.minMeasured ? `期满且有查看记录的需求只有 ${clean.length} 个，至少要 ${input.minMeasured} 个` : undefined;
	return [
		pending === undefined ? voah : { ...voah, value: null, pending },
		ratio("observing_share", "仍在 14 天观察期的需求占比", observing.length, requirements.length, "ratio", { note: `共 ${pointsOf(observing)} 点，期满且无逃逸缺陷后计入 VOAH` }),
	];
}

export function cycleItem(requirements: readonly Observed[]): MetricItem {
	const samples = requirements.map(cycleOf);
	const value = middle(samples);
	const proxies = requirements.filter((r) => !r.released).length;
	return {
		id: "cycle_ms", label: "需求交付周期", value, unit: "ms", numerator: value ?? 0, denominator: samples.length, target: "≤ 1 个工作日",
		note: `中位数；分母是样本数。${proxies === 0 ? "从进入本系统到上线" : `代理值：从进入本系统到上线，其中 ${proxies} 个没有上线记录，以验收时间代替`}，日历时间；不含此前排队`,
	};
}

const SIZES: readonly (RequirementSize | null)[] = [null, "S", "M", "L"];

export interface Groups { voah: GroupRow[]; cycle_ms: GroupRow[]; escaped_rate: GroupRow[] }

export function groupRows(input: ValueInput): Groups {
	const attention = settledAttention(input);
	const sizeOf = new Map(input.requirements.flatMap((r) => r.tree.map((t) => [t.id, r.task.size] as const)));
	const out: Groups = { voah: [], cycle_ms: [], escaped_rate: [] };
	const projects = [...new Set([...input.requirements.map((r) => r.task.project), ...input.baselines.keys()])].sort();
	for (const project of projects) for (const size of SIZES) {
		const baseline = input.baselines.get(project);
		const base = baseline?.rows.find((r) => r.size === size);
		const own = input.requirements.filter((r) => r.task.project === project && (size === null || r.task.size === size));
		if (own.length === 0 && !base?.samples) continue;
		const row = (numerator: number, denominator: number, value: number | null, pick: (b: BaselineRow) => number | null, multiple: (now: number, then: number) => number | null): GroupRow => {
			const then = base ? pick(base) : null;
			return {
				project, size, value, numerator, denominator,
				baseline: baseline && base ? { version: baseline.version, value: then, samples: base.samples, sufficient: baseline.sufficient } : null,
				multiple: value === null || then === null ? null : multiple(value, then),
			};
		};
		// 团队合计含该项目上不属于任何需求的零散任务；分档只含该档需求自己的
		const ms = [...attention].filter(([id]) => input.byId.get(id)?.project === project && (size === null || sizeOf.get(id) === size)).reduce((n, [, v]) => n + v, 0);
		const counted = own.filter((r) => r.state === "clean" && input.measured(r));
		const points = pointsOf(counted);
		const hours = ms / HOUR;
		out.voah.push(row(points, hours, hours === 0 || !baseline || counted.length < input.minMeasured ? null : points / hours, (b) => b.voah, (now, then) => (then === 0 ? null : now / then)));
		const cycle = middle(own.map(cycleOf));
		out.cycle_ms.push(row(cycle ?? 0, own.length, cycle, (b) => b.cycleMs, (now, then) => (now === 0 ? null : then / now)));
		const bad = own.filter((r) => r.tree.some((t) => t.escapedDefects > 0)).length;
		out.escaped_rate.push(row(bad, own.length, own.length === 0 ? null : bad / own.length, (b) => b.escapedRate, () => null));
	}
	return out;
}
