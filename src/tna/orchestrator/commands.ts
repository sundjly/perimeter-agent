/**
 * 编排器门面：HTTP 接口、触发器与演示脚本只通过它改变任务（docs/tna/http-api.md 的服务端语义）。
 * 纯查询直接读 TaskStore / MemoryService / AutonomyService，不在这里重复。
 *
 * 约定：ctx.actor 已由调用方鉴权得出；每个命令自行检查该 actor 对该任务的权限；
 * 失败一律抛 TnaError。命令在事件提交后即返回，执行在后台进行。
 */
import type { EvidenceConfig } from "../evidence/ports.ts";
import type {
	AutonomyLevel, Budget, Ctx, DecisionRequest, ExecutorChoice, InboxItem, MemoryEntry, PolicyProposal, RequirementSize, ReviewCard, ReviewComment, SubtaskPlan, Task, TaskOrigin,
} from "../types.ts";
import type { TemplateConfig } from "./templates.ts";

/** 自由文本入口的上限：接口层与编排器共用，避免接口放行、编排器又拒绝 */
import type { RecallView } from "./recall.ts";

export const INPUT_LIMITS = { text: 16 * 1024, title: 500, url: 2000 } as const;

export interface ProjectConfig {
	id: string;
	name: string;
	/** 负责人：可确认项目记忆、授予自主权 */
	owners: string[];
	/** 可见该项目任务与记忆的人；"*" = 同租户全部成员 */
	members: string[];
	aliases: string[];
	repos: {
		id: string;
		name: string;
		/** 机器判据的唯一命令来源（除模板外） */
		checks: { id: string; label: string; command: string }[];
		/** 自验阶段的截图与性能对比，以及活预览 */
		evidence?: EvidenceConfig;
	}[];
	taskTypes: string[];
	defaults: { budget: Budget; autonomy: AutonomyLevel };
	/** 本项目默认用哪个 agent */
	executor?: ExecutorChoice;
	/** 契约与授权都不得超过它 */
	maxAutonomy: AutonomyLevel;
	/** 写在部署配置里的契约模板，每种任务类型最多一份 */
	templates?: TemplateConfig[];
}

export interface TenantConfig {
	id: string;
	admins: string[];
	projects: ProjectConfig[];
}

export interface CorrectionContext {
	/** 人是在这份清单上动的手：它所属的任务装过就重做 */
	manifestId?: string;
	/** wrong = 原来就是错的，追回用过它的结论；outdated（缺省）= 从今以后不适用 */
	was?: "wrong" | "outdated";
}
/** recall = 有要人过一遍的任务时，那条追回记录的 id */
export interface MemoryChange { memory: MemoryEntry; superseded?: string; rerun: boolean; recall?: string }
export interface RecallAction { taskId: string; action: "fine" | "fix" }

export interface MessageInput {
	text: string;
	project?: string;
	taskId?: string;
	kind?: Task["kind"];
	background?: string;
}

export interface MessageResult {
	messageId: string;
	action: "attached" | "created" | "ask" | "chat" | "undone";
	taskId?: string;
	options?: { taskId: string; title: string; confidence: number; reason: string }[];
	reason: string;
	/** 仅撤销：这句话可以一步另建任务（reassign newTask） */
	canRecreate?: true;
}

export interface ConfirmInput {
	expectedVersion: number;
	tookMs?: number;
	size?: RequirementSize;
	/** id 指向草案已有判据则沿用其命令；新增机器判据只能用 checkId 引用项目配置 */
	criteria?: { id?: string; text: string; check: "machine" | "human"; checkId?: string; repo?: string }[];
	constraints?: string[];
	budget?: Budget;
	autonomy?: AutonomyLevel;
	executor?: ExecutorChoice;
	subtasks?: SubtaskPlan[];
	/** 再找这几个 agent 各做一份，由人挑一份接受 */
	rivals?: ExecutorChoice[];
}

export interface AcceptInput {
	expectedVersion: number;
	inspected: string[];
	attentionMs?: number;
}

export interface WorkspaceRef {
	repo: string;
	sessionRef: string;
	config: EvidenceConfig;
	/** 只有待审阅时才有 */
	submitted?: { baseCommit: string; tree: string };
}

export interface InboxResult {
	items: InboxItem[];
	digest: InboxItem[];
	groups: { taskType: string; project: string; taskIds: string[] }[];
	interruptsToday: number;
	interruptLimit: number;
	/** 本人设的免打扰正在生效，到这时为止 */
	quietUntil?: number;
	/** 摘要里的事下一次集中出现的时刻 */
	nextDigestAt?: number;
}

export interface TriggerInput {
	source: string;
	/** 来源侧的投递 id：同一投递只建一个任务 */
	deliveryId: string;
	project: string;
	title: string;
	body?: string;
	url?: string;
	taskType?: string;
	/** 缺省 task。requirement：标题就是目标，正文是资料 */
	kind?: Task["kind"];
	origin?: TaskOrigin;
}

export interface TnaCommands {
	/** 启动调度与恢复；重复调用无副作用 */
	start(): Promise<void>;
	/** 停止派发新运行，等在途步骤落库后返回；不取消任务 */
	stop(): Promise<void>;
	/** 没有可推进的工作时 resolve（测试与演示用） */
	idle(timeoutMs?: number): Promise<void>;
	slots(): { used: number; total: number };

	/** 该 actor 可见的项目；看不见的与不存在的不区分 */
	projects(ctx: Ctx): ProjectConfig[];
	isAdmin(ctx: Ctx): boolean;
	isProjectOwner(ctx: Ctx, projectId: string): boolean;
	/** 可见则返回，否则抛 not_found。所有按任务 id 的读接口必须先过这里 */
	readableTask(ctx: Ctx, taskId: string): Task;

	postMessage(ctx: Ctx, input: MessageInput): Promise<MessageResult>;
	reassignMessage(ctx: Ctx, messageId: string, to: { taskId: string } | { newTask: true; project?: string }): Promise<MessageResult>;
	undoMessage(ctx: Ctx, messageId: string): Promise<MessageResult>;
	mergeTask(ctx: Ctx, taskId: string, into: string): Task;
	/** 外部触发：可建待确认契约的任务，不能自动开始执行 */
	trigger(tenantId: string, input: TriggerInput): Promise<Task>;

	redraft(ctx: Ctx, taskId: string, input: { goal?: string; background?: string }): Promise<Task>;
	confirmContract(ctx: Ctx, taskId: string, input: ConfirmInput): Task;
	cancel(ctx: Ctx, taskId: string, reason: string): Task;
	retry(ctx: Ctx, taskId: string, reason: string): Task;
	takeOver(ctx: Ctx, taskId: string): Task;
	submitManual(ctx: Ctx, taskId: string, summary: string): Task;
	handoff(ctx: Ctx, taskId: string, to: string, note: string): Task;
	setAutonomy(ctx: Ctx, taskId: string, level: AutonomyLevel, reason: string): Task;
	/** 换一个 agent 接着做：正在跑的先停下，工作区与历史决定带过去 */
	setExecutor(ctx: Ctx, taskId: string, executor: ExecutorChoice, reason: string): Task;
	/** 可选的执行 agent；空 = 部署只有一个固定的执行端 */
	agents(): { id: string; name: string; model?: string; models?: string[]; default: boolean }[];
	reportDefect(ctx: Ctx, taskId: string, description: string): Task;

	inbox(ctx: Ctx): InboxResult;
	resolveDecision(ctx: Ctx, taskId: string, requestId: DecisionRequest["id"], option: number, note?: string): Task;
	card(ctx: Ctx, taskId: string): { card: ReviewCard; version: number };
	/** R3 的第一次调用只记确认；confirmed 达到 required 才验收 */
	accept(ctx: Ctx, taskId: string, input: AcceptInput): { task: Task; confirmed: number; required: number };
	requestChanges(ctx: Ctx, taskId: string, input: { expectedVersion: number; summary: string; commentIds?: string[]; cause?: ReviewComment["cause"]; theme?: string; attentionMs?: number }): Task;
	reject(ctx: Ctx, taskId: string, input: { expectedVersion: number; reason: string; attentionMs?: number }): Task;
	/** 人认定验证方的一条阻断意见说错了；taskId 可以是父任务 */
	dismissFinding(ctx: Ctx, taskId: string, input: { expectedVersion: number; evidenceId: string; reason: string }): Task;
	/** 没打扰人就放行的一步其实不该放行：记下来，并关掉这个项目的过滤 agent */
	flagStep(ctx: Ctx, taskId: string, stepId: string): Task;
	/** 过滤 agent 开关，项目负责人才能改。关着时程序说不清的每一步都问人 */
	setStepFilter(ctx: Ctx, projectId: string, on: boolean): { on: boolean };
	/** 人打开了这个任务：之后上报的注意力时长以此为上限 */
	observed(ctx: Ctx, taskId: string): void;
	comment(ctx: Ctx, taskId: string, input: { text: string; anchor?: ReviewComment["anchor"]; cause?: ReviewComment["cause"] }): { task: Task; commentId: string };
	recordAttention(ctx: Ctx, taskId: string, surface: "contract" | "decision" | "review" | "other", ms: number): void;
	spotCheck(ctx: Ctx, taskId: string, pass: boolean, note?: string): Task;

	/** 纠正类操作：影响过当前结果的任务会带着修正后的上下文重跑，返回 rerun=true */
	correctMemory(ctx: Ctx, memoryId: string, content: string, at?: CorrectionContext): MemoryChange;
	staleMemory(ctx: Ctx, memoryId: string, replacementId?: string, at?: CorrectionContext): { memory: MemoryEntry; rerun: boolean; recall?: string };
	/** 这条记忆原来就是错的：找出用过它的任务。没有要看的返回空 */
	recallMemory(ctx: Ctx, memoryId: string): { recall?: string };
	recall(ctx: Ctx, recallId: string): RecallView;
	actRecall(ctx: Ctx, recallId: string, input: RecallAction): RecallView;
	removeFromManifest(ctx: Ctx, manifestId: string, memoryId: string): { rerun: boolean };

	resolveProposal(ctx: Ctx, proposalId: string, confirm: boolean, content?: string): PolicyProposal;

	/** 评论作者或能操作任务的人；只限未处理的评论 */
	withdrawComment(ctx: Ctx, taskId: string, commentId: string): Task;
	/** 已验收任务上卡住的交付：立即再试（缺省全部仓库），从不强推 */
	retryDelivery(ctx: Ctx, taskId: string, repo?: string): Promise<Task>;
	abandonDelivery(ctx: Ctx, taskId: string, repo: string, reason: string): Task;
}
