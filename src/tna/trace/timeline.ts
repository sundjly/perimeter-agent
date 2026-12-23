/** 链路的整理与汇总。纯函数：任务事件 + 采集到的步骤 → 完整时间线、统计、OTLP。 */
import type { TaskEvent } from "../types.ts";
import { mask, type SpanKind, type SpanRecord, type SpanStatus, spanIdOf } from "./store.ts";

/** human / queue 由事件推出：等人与排队没有代码在跑，采集不到，但往往才是大头 */
export type TimelineKind = SpanKind | "human" | "queue";
export type TimelineSpan = Omit<SpanRecord, "kind"> & { kind: TimelineKind };

interface Open { kind: "human" | "queue"; name: string; startedAt: number; seq: number }

const TERMINAL: ReadonlySet<string> = new Set(["task.accepted", "task.cancelled", "task.failed", "task.taken_over"]);
/** 这些事件之后任务在等执行槽（或等依赖） */
const ENQUEUE: ReadonlySet<string> = new Set(["contract.confirmed", "changes.requested", "rerun.requested", "upstream.changed", "self_check.failed", "task.retried"]);

/** 从事件推出「等人」和「排队」的区间；还没结束的 status = running */
export function waitsOf(traceId: string, taskId: string, events: readonly TaskEvent[], opts: { parent?: boolean } = {}): TimelineSpan[] {
	const out: TimelineSpan[] = [];
	const open = new Map<string, Open>();
	const start = (key: string, e: TaskEvent, kind: Open["kind"], name: string) => open.set(key, { kind, name, startedAt: e.at, seq: e.seq });
	const push = (o: Open, status: SpanStatus, endedAt: number | undefined, by?: string) => out.push({
		id: spanIdOf("event", taskId, String(o.seq), o.kind), traceId, taskId, kind: o.kind, name: mask(o.name), status, startedAt: o.startedAt,
		attrs: by === undefined ? {} : { by }, ...(endedAt === undefined ? {} : { endedAt }),
	});
	const stop = (key: string, e: TaskEvent, status: SpanStatus = "ok") => {
		const o = open.get(key);
		if (!o) return;
		open.delete(key);
		push(o, status, e.at, o.kind === "human" ? e.actor.id : undefined);
	};

	for (const e of events) {
		const b = e.body;
		if (TERMINAL.has(b.type)) {
			for (const key of [...open.keys()]) stop(key, e, b.type === "task.accepted" ? "ok" : "cancelled");
			continue;
		}
		switch (b.type) {
			// 重新起草后，人看的是新的一版
			case "contract.drafted": start("contract", e, "human", "确认契约"); break;
			case "contract.confirmed": stop("contract", e); break;
			case "decision.requested": start(`d:${b.request.id}`, e, "human", b.request.question); break;
			case "decision.resolved": stop(`d:${b.requestId}`, e, b.status === "resolved" ? "ok" : "cancelled"); break;
			case "review.ready": start("review", e, "human", "审阅结果"); break;
			case "waiting.entered": if (b.on.kind !== "human" || !b.on.decisionId) start("wait", e, b.on.kind === "human" ? "human" : "queue", b.on.reason); break;
			case "waiting.left":
				stop("wait", e);
				if (b.to === "ready") start("queue", e, "queue", "等执行槽");
				break;
			case "run.started": stop("queue", e); break;
		}
		if (ENQUEUE.has(b.type)) {
			stop("review", e);
			// 需求自己不执行，只等子任务
			if (!opts.parent) start("queue", e, "queue", "等执行槽");
		}
	}
	for (const o of open.values()) push(o, "running", undefined);
	return out;
}

/** 重启时断掉的步骤没有结束时间：用它下面最后一步的时间当下界，仍标为 lost */
export function settleLost(spans: TimelineSpan[]): TimelineSpan[] {
	const lastOf = new Map<string, number>();
	for (const s of spans) if (s.parentId !== undefined) lastOf.set(s.parentId, Math.max(lastOf.get(s.parentId) ?? 0, s.endedAt ?? s.startedAt));
	return spans.map((s) => (s.status === "lost" && s.endedAt === undefined ? { ...s, endedAt: Math.max(s.startedAt, lastOf.get(s.id) ?? 0) } : s));
}

export const isFailure = (s: { status: SpanStatus }): boolean => s.status === "error" || s.status === "denied" || s.status === "lost";

/** 最近秩百分位；样本为空返回 null */
export function percentile(sorted: readonly number[], p: number): number | null {
	return sorted.length === 0 ? null : sorted[Math.min(sorted.length - 1, Math.max(0, Math.ceil(p * sorted.length) - 1))]!;
}

export interface KindStats { kind: SpanKind; count: number; failed: number; p50: number | null; p95: number | null; max: number | null }
export interface Bucket { at: number; count: number; failed: number }

/** 出错率只看 error：被拦下（denied）是策略在起作用，单独数 */
export function summarize(spans: readonly SpanRecord[], from: number, now: number, buckets: number): { kinds: KindStats[]; series: Bucket[]; denied: number } {
	const kinds = new Map<SpanKind, { count: number; failed: number; ms: number[] }>();
	const width = Math.max(1, (now - from) / buckets);
	const series: Bucket[] = Array.from({ length: buckets }, (_, i) => ({ at: Math.round(from + i * width), count: 0, failed: 0 }));
	let denied = 0;
	for (const s of spans) {
		if (s.startedAt < from || s.startedAt > now) continue;
		const k = kinds.get(s.kind) ?? { count: 0, failed: 0, ms: [] };
		kinds.set(s.kind, k);
		const bucket = series[Math.min(buckets - 1, Math.floor((s.startedAt - from) / width))]!;
		k.count++;
		bucket.count++;
		if (s.status === "denied") denied++;
		if (s.status === "error" || s.status === "lost") {
			k.failed++;
			bucket.failed++;
		}
		// 补报的步骤没有真实时长，不参与延迟统计
		if (s.endedAt !== undefined && s.status !== "lost" && s.status !== "denied" && !s.attrs.replayed) k.ms.push(s.endedAt - s.startedAt);
	}
	return {
		denied, series,
		kinds: [...kinds].map(([kind, { count, failed, ms }]) => {
			ms.sort((a, b) => a - b);
			return { kind, count, failed, p50: percentile(ms, 0.5), p95: percentile(ms, 0.95), max: ms.at(-1) ?? null };
		}).sort((a, b) => b.count - a.count),
	};
}

const OTLP_STATUS: Partial<Record<SpanStatus, number>> = { ok: 1, error: 2, denied: 2, lost: 2 };
const nano = (ms: number): string => `${ms}000000`;
const value = (v: string | number | boolean) => (typeof v === "string" ? { stringValue: v } : typeof v === "boolean" ? { boolValue: v } : Number.isInteger(v) ? { intValue: String(v) } : { doubleValue: v });

/** OTLP/JSON（ExportTraceServiceRequest）：可以直接喂给 Jaeger、Tempo 之类的收集端。进行中的步骤不导出 */
export function toOtlp(spans: readonly TimelineSpan[]) {
	return {
		resourceSpans: [{
			resource: { attributes: [{ key: "service.name", value: { stringValue: "tna" } }] },
			scopeSpans: [{
				scope: { name: "tna.trace" },
				spans: spans.filter((s) => s.endedAt !== undefined).map((s) => ({
					traceId: s.traceId, spanId: s.id, ...(s.parentId === undefined ? {} : { parentSpanId: s.parentId }),
					name: s.name, kind: 1, startTimeUnixNano: nano(s.startedAt), endTimeUnixNano: nano(s.endedAt!),
					attributes: Object.entries({ "tna.kind": s.kind, "tna.task": s.taskId, "tna.status": s.status, ...(s.runId === undefined ? {} : { "tna.run": s.runId }), ...s.attrs }).map(([key, v]) => ({ key, value: value(v) })),
					status: { code: OTLP_STATUS[s.status] ?? 0 },
				})),
			}],
		}],
	};
}
