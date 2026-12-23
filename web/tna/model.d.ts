export type Tone = "ok" | "plain";
export const STATE_LABELS: Record<string, string>;
export const CATEGORY_LABELS: Record<string, string>;
export const CRITERION_LABELS: Record<string, string>;
export const LAYER_LABELS: Record<string, string>;
export const MEMORY_STATUS_LABELS: Record<string, string>;
export const SOURCE_LABELS: Record<string, string>;
export const EXCLUSION_LABELS: Record<string, string>;
export const CAUSE_LABELS: Record<string, string>;
export const AUTONOMY_LABELS: Record<string, string>;
export const EFFECT_LABELS: Record<string, string>;
export const VERIFIER_LABELS: Record<string, string>;
export const BLOCK_LABELS: Record<string, string>;
export function label(table: Record<string, string>, key: unknown): string;
export function stateLabel(state: string): string;
export function categoryLabel(category: string): string;
export function criterionLabel(status: string): string;
export function layerLabel(layer: string): string;
export function riskInfo(level: string | undefined): { label: string; tone: string };
export function toneOf(value: unknown, allowed: string[]): string;
export function formatDuration(ms: number): string;
export function formatTime(ts: number): string;
export function formatUsd(n: number): string;
export function formatSample(item: { unit: string; numerator: number; denominator: number }): string;
export function formatMetric(item: { value: number | null; unit: string }): string;
export function goalState(item: { value: number | null; goal?: { op: string; value: number } }): "met" | "missed" | undefined;
export function niceMax(value: number, unit: string): number;
export function doneCount(progress: { total: number; byState: Partial<Record<string, number>>; blocked: unknown[] }): number;
export function progressText(progress: { total: number; byState: Partial<Record<string, number>>; blocked: unknown[] }): string;
export function agentOptions(agents: { id: string; name: string; model?: string; models?: string[] }[]): [string, string][];
export function parseExecutor(value: string): { agent: string; model?: string };
export function executorName(agents: { id: string; name: string }[], executor: string): string;
export function dropSubtask(form: any, subtask: any): void;
export function restoreSubtask(form: any, entry: any): void;
export function droppedRepos(draft: any, form: any): Set<string>;
export function createLatest(): (key: string) => () => boolean;
export function isStale(current: number | undefined, next: number | undefined): boolean;
export function decisionTiming(request: { timeout: { afterMin: number; defaultOption: number | "keep_waiting" }; options: { label: string }[]; createdAt: number }, now: number): string;
export function blockSignature(card: object, block: string): string;
export function createInspection(): { record(card: object, block: string): void; has(card: object, block: string): boolean; list(card: object): string[] };
export function missingBlocks(card: { mustInspect: string[] }, inspected: string[]): string[];
export function verdictView(card: object): { text: string; tone: Tone };
export function acceptState(card: object, inspected: string[], actor: string): { offered: boolean; missing: string[]; step: 1 | 2; required: number; confirmedByMe: boolean; ready: boolean };
export function batchEligibility(card: object): string;
export function describeChanges(before: object | undefined, after: object | undefined): string[];
export interface FormCriterion { key: string; id?: string; text: string; check: "machine" | "human"; checkId?: string; repo?: string; command?: string }
export interface ContractForm {
	/** 再找谁各做一份，值同 agentOptions */
	rivals: string[];
	criteria: FormCriterion[];
	constraints: string;
	budget: { timeMin: string; costUsd: string; interrupts: string };
	autonomy: string;
	size: string;
	subtasks: { key: string; goal: string; repo: string; criteriaIds: string[]; dependsOn: string[] }[];
	added: number;
}
export function rivalOptions(agents: object[], task: object, form: ContractForm): [string, string][];
export function contractForm(task: object): ContractForm;
export function contractEdited(base: ContractForm, form: ContractForm): boolean;
export function rebaseContract(base: ContractForm, mine: ContractForm, task: object): ContractForm;
export function confirmRequest(task: object, form: ContractForm, tookMs: number): Record<string, unknown> & { expectedVersion: number };
export function contractProblem(task: object, form: ContractForm): string;
export function describeEvent(event: object): { at: number; who: string; text: string };
export function createAttention(now: () => number, idleMs?: number): { setActive(value: boolean): void; touch(): void; take(): number };
export type FoldedEvent =
	| { kind: "event"; seq: number; type: string; human: boolean; at: number; who: string; text: string }
	| { kind: "steps"; seq: number; label: string; events: object[] };
export function foldEvents(events: object[]): FoldedEvent[];
export interface SideRow { id: string; title: string; project: string; status: string; route: { view: string; id: string }; moving?: boolean; at?: number }
export function inboxRoute(item: { id: string; category: string; taskId: string }): { view: string; id: string };
export function sidebarGroups(tasks: object[], items: object[], project?: string): { needs: SideRow[]; working: SideRow[]; settled: SideRow[]; waiting: Set<string> };
export function formatWhen(ts: number, now: number): string;
export function searchEntries<T extends { title: string; hint?: string; keywords?: string }>(query: string, entries: T[]): T[];
