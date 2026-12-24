export interface Span {
	id: string; traceId?: string; taskId: string; parentId?: string; runId?: string;
	kind: string; name: string; status: string; startedAt: number; endedAt?: number; attrs: Record<string, string | number | boolean>;
}
export const KIND_LABELS: Record<string, string>;
export const SPAN_STATUS_LABELS: Record<string, string>;
export const LANE_LABELS: Record<string, string>;
export const FILTERS: Record<string, string>;
export function laneOf(kind: string): string;
export function spanFailed(span: { status: string }): boolean;
export function formatSpan(ms: number): string;
export function formatTokens(n: number): string;
export function breakdown(spans: Span[], now: number): { from: number; to: number; total: number; lanes: Record<string, number> };
export function createScale(spans: Span[], now: number, options?: { compress?: boolean }): { from: number; to: number; at(t: number): number; breaks: { from: number; to: number; start: number; end: number }[] };
export interface Node { span: Span; children: Node[] }
export function buildTree(spans: Span[]): Node[];
export function filterSpans(spans: Span[], filter: string): Span[];
export function usageOf(spans: Span[]): { inputTokens: number; outputTokens: number; cacheReadTokens: number; costUsd: number; modelCalls: number; toolCalls: number };
export function detailRows(span: Span): [string, string][];
export function describeSpan(span: Span, now: number): string;
export function chainSummary(tasks: { title: string; events: number; chain: { ok: boolean; brokenAt?: number } }[]): { ok: boolean; text: string };
export function liveSteps(spans: Span[], limit?: number): { steps: Span[]; since: number | undefined };
export function stepLabel(span: Pick<Span, "name" | "attrs">): string;
