/** 从库里取指标的输入：只取调用者看得见的任务，跨人的数字只给合计。 */
import type { Baseline, BaselineStore } from "../../enterprise/baseline.ts";
import type { SizeReviews } from "../../enterprise/sizing.ts";
import { type TnaDb, TnaError } from "../../db.ts";
import { HIDDEN } from "../../memory/service.ts";
import type { ContextManifest, Ctx, Task, TaskEvent } from "../../types.ts";
import type { TnaAppPort } from "../app-port.ts";
import { computeMetrics, type Metrics } from "../metrics.ts";
import type { MetricItem } from "./common.ts";
import { TREND_IDS } from "./goals.ts";
import { recurrenceRate, repeatedExplanations } from "../../memory/quality.ts";
import type { Signals } from "./signals.ts";

export type MemoryQuality = (ctx: Ctx, scope: { tasks: readonly Task[]; from?: number; to?: number }) => Signals["memory"];

/** 重说与复发按租户记，不分项目 */
export const memoryQuality = (db: TnaDb): MemoryQuality => (ctx, { tasks, from = 0, to = Number.MAX_SAFE_INTEGER }) => {
	const note = "全租户合计，不分项目";
	const { corrected, recurred } = recurrenceRate(db, ctx.tenantId, from, to);
	return {
		repeatedExplanations: { numerator: repeatedExplanations(db, ctx.tenantId, from, to).count, denominator: tasks.length, note: `人再次说出已入库的内容的次数；${note}` },
		recurrenceRate: { numerator: recurred, denominator: corrected, note: `纠正过的记忆又被纠正，或人不得不再说一遍；${note}` },
	};
};

export interface MetricsDeps {
	db: TnaDb;
	baselines: BaselineStore;
	sizes: SizeReviews;
	hourlyRateUsd?: number;
	memoryQuality: MemoryQuality;
}

const DAY = 86_400_000;
const hasTable = (db: TnaDb, name: string): boolean => db.get("SELECT 1 AS ok FROM sqlite_master WHERE type='table' AND name=?", name) !== undefined;

interface Range { from?: number; to?: number }

/** 与时间段无关的部分：画趋势时只读一遍 */
export interface Base { tasks: Task[]; events: TaskEvent[]; manifests: ContextManifest[]; baselines: Map<string, Baseline>; visible: ReadonlySet<string>; project?: string }

export function collectBase(app: TnaAppPort, deps: MetricsDeps, ctx: Ctx, tasks: Task[], project?: string): Base {
	const events: TaskEvent[] = [];
	const manifests: ContextManifest[] = [];
	for (const t of tasks) {
		events.push(...app.store.events(ctx, t.id));
		for (const id of t.manifests) {
			try {
				const m = app.memory.manifest(ctx, id);
				manifests.push({ ...m, items: m.items.filter((i) => i.content !== HIDDEN) });
			} catch (err) {
				if (!(err instanceof TnaError && err.code === "not_found")) throw err;
			}
		}
	}
	const baselines = new Map<string, Baseline>();
	for (const id of project === undefined ? app.projects(ctx).map((p) => p.id) : [project]) {
		const current = deps.baselines.current(ctx.tenantId, id);
		if (current) baselines.set(id, current);
	}
	return { tasks, events, manifests, baselines, visible: new Set(tasks.map((t) => t.id)), ...(project === undefined ? {} : { project }) };
}

function collectSignals(app: TnaAppPort, deps: MetricsDeps, ctx: Ctx, base: Base, range: Range): Signals {
	const { db } = deps;
	const { visible } = base;
	const { from = 0, to = Number.MAX_SAFE_INTEGER } = range;
	const signals: Signals = { ...(deps.hourlyRateUsd === undefined ? {} : { hourlyRateUsd: deps.hourlyRateUsd }) };
	if (hasTable(db, "tna_orch_messages")) {
		const rows = db.all<{ task: string | null; corrected: number | null }>(
			"SELECT json_extract(data, '$.taskId') AS task, json_extract(data, '$.corrected') AS corrected FROM tna_orch_messages WHERE tenant_id=? AND at BETWEEN ? AND ? AND json_extract(data, '$.routed')=1",
			ctx.tenantId, from, to).filter((r) => r.task !== null && visible.has(r.task));
		signals.attribution = { routed: rows.length, corrected: rows.filter((r) => r.corrected).length };
	}
	if (hasTable(db, "tna_orch_interrupts")) {
		const days = new Map<string, { actor: string; count: number }>();
		for (const r of db.all<{ actor: string; day: number; item: string }>("SELECT actor, day, item FROM tna_orch_interrupts WHERE tenant_id=? AND day BETWEEN ? AND ?",
			ctx.tenantId, Math.floor(from / DAY), Math.floor(Math.min(to, 8.64e15) / DAY))) {
			// 形如 review:<任务> 或 decision:<任务>:<请求>
			if (!visible.has(r.item.split(":")[1] ?? "")) continue;
			const key = `${r.day}\0${r.actor}`;
			const day = days.get(key) ?? { actor: r.actor, count: 0 };
			day.count++;
			days.set(key, day);
		}
		signals.interrupts = [...days.values()].map((d) => ({ count: d.count, limit: app.focus.limitOf(ctx.tenantId, d.actor, app.interruptLimit) }));
	}
	signals.humanPlants = db.get<{ total: number; detected: number; reviewers: number }>(
		"SELECT COUNT(*) AS total, COALESCE(SUM(detected),0) AS detected, COUNT(DISTINCT reviewer) AS reviewers FROM review_plants WHERE tenant_id=? AND reviewer!='verifier'", ctx.tenantId)!;
	signals.sizeReviews = deps.sizes.outcome(ctx.tenantId, visible, from, to);
	const memory = deps.memoryQuality(ctx, { tasks: base.tasks, ...range });
	if (memory) signals.memory = memory;
	return signals;
}

export function measure(app: TnaAppPort, deps: MetricsDeps, ctx: Ctx, base: Base, range: Range, now: number): Metrics {
	return computeMetrics({
		tasks: base.tasks, events: base.events, manifests: base.manifests, baselines: base.baselines, signals: collectSignals(app, deps, ctx, base, range), now, ...range,
		...(base.project === undefined ? { verifierPlants: app.pace.detectionRate(ctx, "verifier") } : {}),
	});
}

export interface Trend { from: number; to: number; series: { id: string; label: string; unit: MetricItem["unit"]; target?: string; goal?: MetricItem["goal"]; pending?: string; points: { from: number; to: number; value: number | null; numerator: number; denominator: number }[] }[] }

/** 从现在往回数整周 */
export function trend(app: TnaAppPort, deps: MetricsDeps, ctx: Ctx, base: Base, weeks: number, now: number): Trend {
	const buckets = Array.from({ length: weeks }, (_, i) => ({ from: now - (weeks - i) * 7 * DAY + 1, to: now - (weeks - 1 - i) * 7 * DAY }));
	const results = buckets.map((b) => ({ b, items: new Map(measure(app, deps, ctx, base, b, now).items.map((m) => [m.id, m])) }));
	return {
		from: buckets[0]!.from, to: now,
		series: TREND_IDS.flatMap((id) => {
			const head = results.at(-1)!.items.get(id);
			return head ? [{
				id, label: head.label, unit: head.unit, ...(head.target ? { target: head.target } : {}), ...(head.goal ? { goal: head.goal } : {}), ...(head.pending ? { pending: head.pending } : {}),
				points: results.map(({ b, items }) => ({ ...b, value: items.get(id)!.value, numerator: items.get(id)!.numerator, denominator: items.get(id)!.denominator })),
			}] : [];
		}),
	};
}
