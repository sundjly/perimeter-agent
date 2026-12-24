/** TnaApp 的构造选项与注入点类型。模型相关能力全部以函数注入，编排器不认识任何模型协议。 */
import type { StepQuestion } from "./triage.ts";
import type { RouteHistory } from "./attribution.ts";
import type { Checkout } from "../memory/importer.ts";
import type { PolicyContext, Verdict } from "../../policy/engine.ts";
import type { ActionDescriptor } from "../../protocol/types.ts";
import { TnaError, type TnaDb } from "../db.ts";
import type { EvidenceCollector } from "../evidence/ports.ts";
import type { AutonomyLevel, Budget, Contract, ContractDraft, Criterion, RiskLevel, Task, VerifierReport, Usage, GrantRef } from "../types.ts";
import type { ProjectConfig, TenantConfig } from "./commands.ts";
import type { ContractTemplate } from "./drafter.ts";
import type { Deliverer, Executor } from "./ports.ts";
import type { ReadRepo } from "./repo-scan.ts";

export interface DraftRequest {
	goal: string;
	/** 这类任务上有效的 L4 授权 */
	grants?: GrantRef[];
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
	template?: ContractTemplate;
	relays?: (repo: string) => boolean;
	agents?: { id: string; name: string }[];
}
export type DraftFn = (request: DraftRequest, meter: Meter) => Promise<ContractDraft>;

/** 模型适配器报告一次调用的花费 */
export type Meter = (usage: Usage) => void;

export type RouteResult =
	| { action: "attach"; taskId: string; reason: string }
	| { action: "new"; project?: string; kind?: Task["kind"]; taskType?: string; reason: string }
	| { action: "ask"; options: { taskId: string; title: string; confidence: number; reason: string }[]; reason: string; project?: string; taskType?: string }
	| { action: "chat"; project?: string; reason: string };
export type RouteFn = (text: string, actor: string, tasks: Task[], projects: ProjectConfig[], confirmationsLeft: number, meter: Meter, history?: RouteHistory) => Promise<RouteResult>;

export interface VerifyRequest {
	contract: Contract;
	goal: string;
	diffs: { repo: string; text: string; files: string[]; truncated: boolean }[];
	checkResults: { criterionId: string; status: "pass" | "fail" | "needs_judgment"; exitCode?: number; timedOut?: boolean }[];
	executorModel: string;
	/** 预风险 */
	risk: RiskLevel;
	/** 只用同模型那一档（校准用） */
	only?: "same";
	signal?: AbortSignal;
}
export type VerifyFn = (request: VerifyRequest, meter: Meter) => Promise<VerifierReport>;

/** 与 PolicyEngine 同形：可直接传入引擎实例 */
export interface CommandPolicy {
	evaluate(action: ActionDescriptor, ctx: PolicyContext): Verdict;
}

export interface AgentCatalog {
	/** 任务和项目都没指定时用它 */
	default: string;
	/**
	 * planModel：出计划用的模型，通常比执行用的强。
	 * remote：在隔离网关里跑，那边没有记忆工具，也不能逐步批准（L1 改为先批计划）
	 */
	list: { id: string; name: string; model?: string; planModel?: string; models?: string[]; remote?: boolean; kind?: string }[];
}

/** 返回 others 里与 content 不能同时照做的条目 id；花费经 meter 报给编排器 */
export type JudgeFn = (request: { content: string; others: { id: string; content: string }[] }, meter: Meter) => Promise<string[]>;

/** 过滤 agent：程序说不清的一步先由它看。抛错与超时都按问人处理 */
export interface TriageAgent {
	id: string;
	timeoutMs: number;
	judge(question: StepQuestion, meter: Meter, signal: AbortSignal): Promise<{ allow: boolean; reason: string }>;
}

export interface TnaAppOptions {
	db: TnaDb;
	tenants: TenantConfig[];
	executor: Executor;
	/** 只有一个固定执行端时的模型名；配了 agents 时由任务选的 agent 决定 */
	executorModel: string;
	agents?: AgentCatalog;
	deliverer: Deliverer;
	draft: DraftFn;
	route: RouteFn;
	verify: VerifyFn;
	/** 独立与同模型两档验证器都配了：同模型那档另行校准 */
	calibrateSameModel?: boolean;
	policy: CommandPolicy;
	slots?: number;
	interruptLimit?: number;
	/** 归属拿不准时每人每天最多问几次，超出后默认新建任务 */
	askLimit?: number;
	requireTwoPeople?: boolean;
	checkTimeoutMs?: number;
	/** 起草、归属、验证这类模型调用的总时限 */
	modelTimeoutMs?: number;
	/** 每次提交花多久故意改坏代码、看有没有检查发现；0 = 不做反证 */
	counterMs?: number;
	maxSelfCheckRetries?: number;
	maxFormatRepairs?: number;
	sweepMs?: number;
	/** 执行端已把 AgentMemory 接成 agent 工具；没接时长条目直接装全文，不叫 agent 去展开 */
	agentTools?: boolean;
	/** 不给就只按字面找矛盾 */
	judge?: JudgeFn;
	/** 不给就按策略名单办 */
	triage?: TriageAgent;
	/** 冷启动导入：读一个仓库里的约定文档与工具配置 */
	readRepo?: ReadRepo;
	/** 运行前看一眼仓库里的说明文件：agent 自己读什么、导入过的规则还在不在。没有它就都照装 */
	repoCheckout?: (repo: string, sessionRef: string) => Pick<Checkout, "read" | "head"> | undefined;
	/** 仓库在本机的目录：认出人自己开的会话在哪个项目里 */
	repoSource?: (repo: string) => string | undefined;
	/** 采集截图、性能对比与文档；没有它就如实记成未验证 */
	evidence?: EvidenceCollector;
	/** `tna try` 的练习 */
	practice?: boolean;
}

type Optional = "agents" | "evidence" | "judge" | "triage" | "repoCheckout" | "repoSource" | "calibrateSameModel" | "practice";
export type Settings = Required<Omit<TnaAppOptions, Optional>> & Pick<TnaAppOptions, Optional>;

export function withDefaults(options: TnaAppOptions): Settings {
	return {
		slots: 8, interruptLimit: 10, askLimit: 5, requireTwoPeople: false, checkTimeoutMs: 10 * 60_000, modelTimeoutMs: 120_000, counterMs: 60_000,
		maxSelfCheckRetries: 2, maxFormatRepairs: 2, sweepMs: 15_000, agentTools: false,
		readRepo: () => Promise.reject(new TnaError("unavailable", "没有配置仓库来源，无法扫描")),
		...options,
	};
}

/** 中止后执行端迟迟不给结果时，多久收回执行槽 */
export const ABORT_GRACE_MS = 30_000;
/** 等槽超过这么久的任务插到队首，避免低优先级任务饿死 */
export const STARVATION_MS = 10 * 60_000;
export const AGENT_DECISION_TIMEOUT_MIN = 30;
export const PLAN_TIMEOUT_MIN = 24 * 60;
/** agent 声明的外部等待最长这么久，之后交给人 */
export const MAX_WAIT_MS = 7 * 86_400_000;
/** 一个任务自己最多等这么多次：每次续跑都花钱 */
export const MAX_WAITS = 10;
/** 同一任务连续接不回运行这么多次就停下来交给人 */
export const MAX_LOST_RUNS = 3;
/** 交付重试的退避（分钟），超出后按最后一档 */
export const DELIVERY_BACKOFF_MIN = [1, 5, 15, 60, 240];
export const MAX_COMMANDS_PER_TASK = 5000;
