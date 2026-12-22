/** TnaApp 的构造选项与注入点类型。模型相关能力全部以函数注入，编排器不认识任何模型协议。 */
import type { PolicyContext, Verdict } from "../../policy/engine.ts";
import type { ActionDescriptor } from "../../protocol/types.ts";
import type { TnaDb } from "../db.ts";
import type { AutonomyLevel, Budget, Contract, ContractDraft, Criterion, RiskLevel, Task, VerifierReport } from "../types.ts";
import type { ProjectConfig, TenantConfig } from "./commands.ts";
import type { Deliverer, Executor } from "./ports.ts";

export interface DraftRequest {
	goal: string;
	background?: string;
	project: {
		id: string;
		name: string;
		owner: string;
		aliases: string[];
		repos: ProjectConfig["repos"];
		defaults: { budget: Budget; autonomy: AutonomyLevel; maxAutonomy: AutonomyLevel };
		taskTypes: string[];
	};
	taskType: string;
	kind: Task["kind"];
	memoryDefaults: Criterion[];
}
export type DraftFn = (request: DraftRequest) => Promise<ContractDraft>;

export type RouteResult =
	| { action: "attach"; taskId: string; reason: string }
	| { action: "new"; project?: string; kind?: Task["kind"]; taskType?: string; reason: string }
	| { action: "ask"; options: { taskId: string; title: string; confidence: number; reason: string }[]; reason: string }
	| { action: "chat"; reason: string };
export type RouteFn = (text: string, actor: string, tasks: Task[], projects: ProjectConfig[], confirmationsLeft: number) => Promise<RouteResult>;

export interface VerifyRequest {
	contract: Contract;
	goal: string;
	diffs: { repo: string; text: string; files: string[]; truncated: boolean }[];
	checkResults: { criterionId: string; status: "pass" | "fail" | "needs_judgment"; exitCode?: number; timedOut?: boolean }[];
	executorModel: string;
	/** 预风险 */
	risk: RiskLevel;
}
export type VerifyFn = (request: VerifyRequest) => Promise<VerifierReport>;

/** 与 PolicyEngine 同形：可直接传入引擎实例 */
export interface CommandPolicy {
	evaluate(action: ActionDescriptor, ctx: PolicyContext): Verdict;
}

export interface TnaAppOptions {
	db: TnaDb;
	tenants: TenantConfig[];
	executor: Executor;
	executorModel: string;
	deliverer: Deliverer;
	draft: DraftFn;
	route: RouteFn;
	verify: VerifyFn;
	policy: CommandPolicy;
	slots?: number;
	interruptLimit?: number;
	requireTwoPeople?: boolean;
	checkTimeoutMs?: number;
	/** 起草、归属、验证这类模型调用的总时限 */
	modelTimeoutMs?: number;
	maxSelfCheckRetries?: number;
	maxFormatRepairs?: number;
	sweepMs?: number;
}

export type Settings = Required<TnaAppOptions>;

export function withDefaults(options: TnaAppOptions): Settings {
	return {
		slots: 8, interruptLimit: 10, requireTwoPeople: false, checkTimeoutMs: 10 * 60_000, modelTimeoutMs: 120_000,
		maxSelfCheckRetries: 2, maxFormatRepairs: 2, sweepMs: 15_000,
		...options,
	};
}

/** 中止后执行端迟迟不给结果时，多久收回执行槽 */
export const ABORT_GRACE_MS = 30_000;
/** 等槽超过这么久的任务插到队首，避免低优先级任务饿死 */
export const STARVATION_MS = 10 * 60_000;
export const AGENT_DECISION_TIMEOUT_MIN = 30;
export const PLAN_TIMEOUT_MIN = 24 * 60;
/** 同一任务连续接不回运行这么多次就停下来交给人 */
export const MAX_LOST_RUNS = 3;
export const MAX_ASKS_PER_DAY = 3;
export const MAX_COMMANDS_PER_TASK = 5000;
