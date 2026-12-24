/**
 * TNA（Task-Native Agent）领域契约。
 *
 * 本文件是任务、记忆、审阅三个模块之间唯一的共享词汇表：只放类型与少量常量，
 * 不放行为，不引用网关 / durable / HTTP 的任何类型。改动这里等于改动三个模块的合同，
 * 需同步 docs/tna/technical-design.md。
 */
import type { CounterInfo } from "./evidence/counter.ts";
import type { PerfInfo, Region, ReproInfo, ShotInfo, Viewport } from "./evidence/ports.ts";

// ───────────────────────────── 通用 ─────────────────────────────

/** 谁做的。policy = 具名的人确认过的自动验收策略代为执行（policyId 必须随事件留痕） */
export interface Actor {
	kind: "human" | "agent" | "verifier" | "system" | "policy";
	id: string;
	/** 事件里：这个 agent 凭访问令牌代谁操作 */
	onBehalfOf?: string;
	/** 只在请求上下文里：权限按 id 这个人算，但动作由 via 指名的 agent 发出（见 recordedActor） */
	via?: string;
	/** 只在请求上下文里：令牌限定的项目，其余的当作看不见 */
	only?: readonly string[];
}

/** 落进事件日志的身份：凭令牌来的一律记成代某人的 agent，绝不冒充本人 */
export const recordedActor = (a: Actor): Actor => (a.via !== undefined ? { kind: "agent", id: a.via, onBehalfOf: a.id }
	: { kind: a.kind, id: a.id, ...(a.onBehalfOf === undefined ? {} : { onBehalfOf: a.onBehalfOf }) });

/** 每次调用都携带租户。存储层的每条语句都必须带 tenantId 条件，不存在「默认租户」 */
export interface Ctx {
	tenantId: string;
	actor: Actor;
	/** 调用方提供的幂等键：同一 (tenantId, taskId, key) 的写入只生效一次，重复调用返回首次结果 */
	idempotencyKey?: string;
}

export type RiskLevel = "R0" | "R1" | "R2" | "R3";
export type AutonomyLevel = "L0" | "L1" | "L2" | "L3" | "L4";
export type RequirementSize = "S" | "M" | "L";
/** 需求点（PRD §3.1） */
export const SIZE_POINTS: Readonly<Record<RequirementSize, number>> = { S: 1, M: 3, L: 8 };

// ───────────────────────────── 任务 ─────────────────────────────

export const TASK_STATES = [
	"draft", "clarifying", "ready", "running", "waiting", "verifying",
	"in_review", "changes_requested", "accepted", "failed", "cancelled",
] as const;
export type TaskState = (typeof TASK_STATES)[number];

/** 球在谁手里（PRD §6.3）。waiting 取决于 waitingOn.kind，由投影计算 */
export type BallHolder = "agent" | "human" | "system" | "external";

export interface Criterion {
	id: string;
	/** 业务语言，产品同学可读 */
	text: string;
	check: "machine" | "human";
	/** check=machine 时必填：在沙箱里以仓库根为 cwd 执行，退出码 0 = 通过。随契约一起由人确认，确认后不可被 agent 修改 */
	command?: string;
	/** 仅需求聚合：限定到某个仓库 */
	repo?: string;
	status: "pending" | "pass" | "fail" | "needs_judgment";
	evidenceRefs: string[];
}

export interface Budget {
	timeMin: number;
	costUsd: number;
	interrupts: number;
}

export interface Contract {
	criteria: Criterion[];
	constraints: string[];
	budget: Budget;
	autonomy: AutonomyLevel;
	/** 由哪个 agent 执行；缺省 = 部署默认 */
	executor?: ExecutorChoice;
	/** L4 凭的是哪几个授权、谁确认的 */
	grants?: GrantRef[];
}

export interface GrantRef { repo: string; grantId: string; confirmedBy: string; confirmedAt: number }

export interface ExecutorChoice {
	agent: string;
	/** 缺省用该 agent 自己的默认模型 */
	model?: string;
}

/** 声明的副作用类别。irreversible 类出现即 R3（见 review/risk） */
export type EffectClass =
	| "repo_write" | "branch_push"
	| "prod_deploy" | "data_delete" | "external_send" | "payment";
export const IRREVERSIBLE_EFFECTS: ReadonlySet<EffectClass> = new Set<EffectClass>([
	"prod_deploy", "data_delete", "external_send", "payment",
]);

export interface ResourceGrant {
	kind: "repo" | "path" | "service";
	/** repo: 仓库 id；path: `<repo>:<目录前缀>`；service: 服务名 */
	id: string;
	access: "read" | "write";
}

export interface Scope {
	resources: ResourceGrant[];
	memoryNamespaces: string[];
	effects: EffectClass[];
	credentialTtlMin: number;
}

export interface SubtaskPlan {
	/** 契约内稳定的键，dependsOn 用它互相引用 */
	key: string;
	goal: string;
	repo: string;
	criteriaIds: string[];
	dependsOn: string[];
	/** 交给谁做；缺省随整份契约 */
	executor?: ExecutorChoice;
}

export interface ContractDraft {
	contract: Contract;
	scope: Scope;
	/** 仅 kind=requirement：Agent 的建议值只作展示，最终由人在确认时选定 */
	suggestedSize?: RequirementSize;
	subtasks: SubtaskPlan[];
	/** 起草时用了哪个模板 / 是否退回确定性模板 */
	origin: { kind: "model" | "template" | "fallback"; templateId?: string; templateName?: string; model?: string };
	/** 起草者认为有歧义、需要人看一眼的点 */
	openQuestions: string[];
}

export interface PlanStep {
	id: string;
	text: string;
	status: "pending" | "active" | "done" | "skipped";
}

export interface WaitingOn {
	kind: "human" | "dependency" | "budget";
	reason: string;
	decisionId?: string;
	/** kind=dependency 时：在等哪些任务 */
	taskIds?: string[];
	/** agent 声明的外部等待：条件成立自己续跑 */
	until?: WaitUntil;
}

/** at、task、pr 三者之一；过了 deadline 还没等到就问人 */
export interface WaitUntil {
	deadline: number;
	at?: number;
	task?: string;
	pr?: { repo: string; number: number; event: "merged" | "checks" };
}

export interface CheckpointRef {
	id: string;
	runId: string;
	at: number;
	/** 执行端可据此重连的不透明句柄（如网关 sessionId） */
	executorRef: string;
	/** 压缩后的进度摘要：换一个执行实例也能继续 */
	summary: string;
	workspaceRevision?: string;
}

export interface ArtifactRef {
	id: string;
	kind: "diff" | "document" | "data" | "preview" | "branch";
	title: string;
	/** 内容寻址：sha256，正文存 blobs 表 */
	blob?: string;
	uri?: string;
	runId?: string;
	repo?: string;
	meta?: Record<string, string | number | boolean>;
}

export interface EvidenceRef {
	id: string;
	kind: "test_result" | "screenshot" | "log" | "verifier" | "perf" | "repro" | "counter" | "human_note";
	title: string;
	ok?: boolean;
	criterionIds: string[];
	blob?: string;
	uri?: string;
	runId?: string;
	/** 证据由谁采集。agent 自报的证据不得让 criterion 变 pass */
	collectedBy: "system" | "agent" | "verifier" | "human";
	command?: string;
	exitCode?: number;
	/** 仅 screenshot */
	phase?: "before" | "after";
	/** 仅系统截的图：哪个页面、多大视口、变了多少 */
	shot?: ShotInfo;
	/** 仅 perf */
	perf?: PerfInfo;
	/** 仅 repro */
	repro?: ReproInfo;
	/** 仅 counter：反证的结果 */
	counter?: CounterInfo;
	/** 仅 verifier：人认定这条意见说错了 */
	dismissed?: { by: string; reason: string; at: number };
}

/** Agent 的取舍，或人对决策请求的批复 */
export interface Decision {
	id: string;
	at: number;
	by: Actor;
	question: string;
	choice: string;
	rationale: string;
	alternatives: string[];
	requestId?: string;
}

/** 方案稿：正文已经取进 blob，之后不再读工作区 */
export interface OptionPreview { kind: "markdown" | "image" | "html"; blob: string; path?: string }
export interface DecisionOption { label: string; consequence: string; preview?: OptionPreview }

export interface DecisionRequest {
	id: string;
	taskId: string;
	runId?: string;
	/** plan_approval=L2 审计划；step_approval=网关策略审批（不可逆/高风险动作，超时默认必须是拒绝） */
	kind: "choice" | "plan_approval" | "step_approval" | "budget" | "contract";
	question: string;
	/** 至少 2 项；禁止开放式提问（R-6） */
	options: DecisionOption[];
	recommended: number;
	timeout: { afterMin: number; defaultOption: number | "keep_waiting" };
	createdAt: number;
	status: "open" | "resolved" | "expired" | "withdrawn";
	resolution?: { option: number; by: Actor; at: number; note?: string };
	/** step_approval：回到执行端批复所需的句柄 */
	executorApprovalId?: string;
}

export interface TaskRelations {
	parent?: string;
	children: string[];
	dependsOn: string[];
	related: string[];
	duplicateOf?: string;
	/** 同一份契约，别的 agent 各做的那几份 */
	rivals?: string[];
}

export interface Ownership {
	delegator: string;
	reviewers: string[];
	/** agent:<model> 或 human:<id>（接管后） */
	executor: string;
	watchers: string[];
}

export interface Delivery {
	repo: string;
	branch: string;
	commit: string;
	at: number;
}

/** 任务从哪个外部系统来 */
export interface TaskOrigin {
	provider: "github" | "linear" | "alertmanager" | "sentry";
	kind: "issue" | "ci" | "alert";
	/** 在来源系统里稳定的标识 */
	key: string;
	/** 给人看的短名，如 acme/web#12 */
	label: string;
	url?: string;
}

/** 交付之后在代码托管上的合并请求。只记事实，由轮询或 webhook 更新 */
export interface PullRequest {
	repo: string;
	number: number;
	url: string;
	state: "open" | "merged" | "closed";
	/** 分支当前指向；与交付的提交不同 = 审阅之后又有人往分支上加了东西 */
	head: string;
	/** 叠在哪个 tna/ 分支上；直接开在目标分支上时没有 */
	stackedOn?: string;
	checks?: { state: "pending" | "passed" | "failed"; total: number; passed: number; failing: string[] };
	mergeCommit?: string;
	mergedAt?: number;
	mergedBy?: string;
}

/** 一次发布的审批与执行。confirmations 只认具名的人 */
export interface Release {
	repo: string;
	label: string;
	/** 每做一次发布前检查加一；人的确认只对这一次有效 */
	attempt: number;
	status: "proposed" | "ready" | "blocked" | "releasing" | "released" | "failed" | "unknown" | "abandoned";
	commit?: string;
	/** 将要执行的命令原文：人确认的就是这一条 */
	command?: string;
	checks: { command: string; ok: boolean }[];
	confirmations: string[];
	detail?: string;
	/** 命令输出的末尾一段，已去掉传入的密钥 */
	log?: string;
	at: number;
}

export interface RiskAssessment {
	level: RiskLevel;
	reasons: string[];
	sensitiveSurfaces: string[];
	irreversible: EffectClass[];
	/** 没有被任何检查覆盖的部分；空数组意味着「确认全覆盖」而非「没检查」 */
	unverified: string[];
	/** 与历史同类任务相比的新颖之处 */
	novelty: string[];
	engineVersion: string;
}

export interface VerifierReport {
	id: string;
	model: string;
	/** 与执行器模型是否不同。R2/R3 必须为 true，否则结论不得作为通过依据 */
	independentModel: boolean;
	conclusion: "pass" | "fail" | "mixed" | "unavailable";
	/** evidenceId：阻断意见落成的那条证据，驳回时按它指认 */
	findings: { criterionId?: string; severity: "info" | "warn" | "blocker"; text: string; path?: string; line?: number; evidenceId?: string; dismissed?: boolean }[];
	at: number;
}

/** 一条约束核对下来怎样。advice = 只写给 agent 的提示，系统核对不了 */
export interface ConstraintResult {
	text: string;
	status: "met" | "violated" | "unknown" | "advice";
	detail?: string;
}

/** 执行者自陈（审阅卡第 5 区块） */
export interface AgentNotes {
	tradeoffs: string[];
	rejectedOptions: string[];
	uncertainties: string[];
}

export interface ChangeGroup {
	intent: string;
	summary: string;
	artifactRefs: string[];
	files: string[];
}

/** artifactId 也可以是一张截图（证据 id）：那时 path 是页面路径，region 是框选的相对范围 */
export interface CommentAnchor {
	artifactId: string;
	path?: string;
	line?: number;
	/** 文档里的第几段，形如 block:3 */
	selector?: string;
	quote?: string;
	region?: Region;
	viewport?: Viewport;
}

export interface ReviewComment {
	id: string;
	at: number;
	by: string;
	text: string;
	/** 直接操作：锚定到产物的某一行/段落/元素（R-8） */
	anchor?: CommentAnchor;
	status: "open" | "addressed" | "withdrawn";
	/** 处理它的是第几次提交；旧数据没有 */
	addressedIn?: number;
	/** 要求修改的归因，用于「上下文相关返工占比」 */
	cause?: "context_missing" | "context_wrong" | "execution" | "contract" | "taste";
}

export interface Usage {
	inputTokens: number;
	outputTokens: number;
	cacheReadTokens: number;
	costUsd: number;
	activeMs: number;
}

export interface Task {
	tenantId: string;
	id: string;
	kind: "requirement" | "task";
	/** 策略授予单元的一半：「任务类型 × 作用域」。小写短横线，如 bug-fix */
	taskType: string;
	project: string;
	title: string;
	intent: { goal: string; background?: string; utteranceRefs: string[] };
	size?: RequirementSize;
	contract?: Contract;
	contractConfirmed: boolean;
	draft?: ContractDraft;
	scope?: Scope;
	state: TaskState;
	ball: BallHolder;
	waitingOn?: WaitingOn;
	plan: PlanStep[];
	checkpoints: CheckpointRef[];
	/** 上下文清单 id，每次运行一份 */
	manifests: string[];
	artifacts: ArtifactRef[];
	evidence: EvidenceRef[];
	decisions: Decision[];
	decisionRequests: DecisionRequest[];
	changeGroups: ChangeGroup[];
	/** 当前这一版提交对应的运行：审阅卡只认它名下的 diff 与证据 */
	submissionRunId?: string;
	agentNotes: AgentNotes;
	comments: ReviewComment[];
	relations: TaskRelations;
	ownership: Ownership;
	risk?: RiskAssessment;
	verifier?: VerifierReport;
	/** 当前这一版提交上核对过的约束 */
	constraintResults?: ConstraintResult[];
	usage: Usage;
	interruptsUsed: number;
	runs: number;
	currentRunId?: string;
	/** 提交审阅的次数；1 且最终 accepted = 一次通过 */
	submissions: number;
	delivery: Delivery[];
	/** 旧库里没有这几个字段，读的地方都要当它可能缺 */
	origin?: TaskOrigin;
	pullRequests?: PullRequest[];
	releases?: Release[];
	/** 最近一次上线（或合并）的时间 */
	releasedAt?: number;
	attentionMs: number;
	escapedDefects: number;
	/** 本次运行开始后又重新提交过的上游任务标题：当前结果基于它们的旧版 */
	staleUpstream?: string[];
	failure?: { reason: string; at: number };
	cancelReason?: string;
	/** 因为练习剧本做不了而结束：界面据此引导去用真的 agent */
	practiceOnly?: boolean;
	createdAt: number;
	updatedAt: number;
	/** 首次进入各状态的时间，用于周期与审阅时长指标 */
	enteredAt: Partial<Record<TaskState, number>>;
	/** 最近一次进入当前状态的时间：收件箱的等待时长从这里算 */
	stateSince?: number;
	acceptedBy?: { actor: Actor; policyId?: string; confirmations: string[] };
	/** 本轮审阅里已记录的 review.confirmed；离开本轮即清空。与 acceptedBy 分开，避免被读成「已验收」 */
	reviewConfirmations?: string[];
	/** 本轮 changes.requested 点名的评论，下次提交时置为 addressed */
	reworkCommentIds?: string[];
	/** 最后一条事件的任务内 seq（乐观并发令牌） */
	version: number;
}

export interface AutoConfirm {
	/** 触发来源 */
	source: string;
	/** 开启它的项目负责人 */
	setBy: string;
	templateId: string;
}

// ─────────────────────────── 任务事件 ───────────────────────────

/** 事件体。状态只能经由这些事件改变；投影是 (Task|undefined, TaskEvent) => Task 的纯函数 */
export type TaskEventBody =
	| { type: "task.created"; kind: Task["kind"]; taskType: string; project: string; title: string; intent: Task["intent"]; ownership: Ownership; parent?: string; dependsOn?: string[] }
	| { type: "contract.drafted"; draft: ContractDraft }
	| { type: "contract.confirmed"; contract: Contract; scope: Scope; size?: RequirementSize; subtasks: SubtaskPlan[]; inheritedFrom?: string; tookMs?: number; /** 没有人确认：按负责人在模板上开的规则自动确认 */ auto?: AutoConfirm }
	| { type: "run.started"; runId: string; manifestId: string; model: string; reason: "first" | "changes" | "self_check_failed" | "checks_weak" | "context_corrected" | "upstream_changed" | "recovered" | "resumed" }
	| { type: "plan.updated"; plan: PlanStep[] }
	| { type: "checkpoint.saved"; checkpoint: CheckpointRef }
	| { type: "decision.recorded"; decision: Decision }
	| { type: "decision.requested"; request: DecisionRequest }
	| { type: "decision.resolved"; requestId: string; option: number; by: Actor; note?: string; status: "resolved" | "expired" | "withdrawn" }
	| { type: "waiting.entered"; on: WaitingOn }
	| { type: "waiting.left"; to: "ready" | "running"; reason: string }
	| { type: "usage.recorded"; usage: Usage; runId?: string }
	| { type: "budget.extended"; budget: Budget }
	| { type: "artifact.attached"; artifact: ArtifactRef }
	| { type: "evidence.attached"; evidence: EvidenceRef }
	| { type: "work.submitted"; runId: string; changeGroups: ChangeGroup[]; notes: AgentNotes }
	| { type: "criteria.evaluated"; results: { criterionId: string; status: Criterion["status"]; evidenceRefs: string[] }[] }
	| { type: "verifier.reported"; report: VerifierReport }
	| { type: "risk.assessed"; risk: RiskAssessment }
	| { type: "constraints.checked"; results: ConstraintResult[] }
	/** 人认定验证方的一条阻断意见说错了：它指的标准回到由人判断，并记一次误报 */
	| { type: "finding.dismissed"; evidenceId: string; reason: string }
	| { type: "self_check.failed"; reason: string }
	| { type: "review.ready" }
	| { type: "comment.added"; comment: ReviewComment }
	| { type: "comment.withdrawn"; commentId: string }
	/** 记忆被纠正引起的自动重跑：算返工指标，但不是人提的修改意见 */
	| { type: "rerun.requested"; summary: string; memoryIds: string[]; /** 不是记忆纠正，而是撤销了归错的这句话 */ utteranceId?: string }
	/** 同一仓库里排在前面的子任务内容变了，本任务要换到它的新成果上重做 */
	| { type: "upstream.changed"; taskId: string; title: string }
	| { type: "changes.requested"; summary: string; commentIds: string[]; cause?: ReviewComment["cause"] }
	| { type: "review.confirmed"; by: string }
	/** unviewed：接受时服务端没有观察到任何查看时间 */
	| { type: "task.accepted"; policyId?: string; confirmations: string[]; unviewed?: boolean }
	| { type: "task.taken_over"; by: string }
	| { type: "task.failed"; reason: string }
	| { type: "task.retried"; reason: string }
	| { type: "task.cancelled"; reason: string; practiceOnly?: boolean }
	| { type: "autonomy.changed"; level: AutonomyLevel; reason: string }
	/** 下一次运行起换成这个 agent；工作区不变 */
	| { type: "executor.changed"; executor: ExecutorChoice; reason: string }
	| { type: "ownership.changed"; ownership: Ownership; reason: string }
	| { type: "relation.added"; relation: "child" | "dependsOn" | "related" | "duplicateOf" | "rival"; taskId: string }
	| { type: "relation.removed"; relation: "child" | "dependsOn" | "related" | "duplicateOf"; taskId: string }
	/** 契约确认前人对目标与背景的修订 */
	| { type: "intent.revised"; goal: string; background?: string; title?: string }
	| { type: "utterance.attached"; utteranceId: string }
	| { type: "utterance.detached"; utteranceId: string }
	| { type: "effect.intended"; effect: EffectIntent }
	| { type: "effect.settled"; key: string; outcome: "done" | "failed" | "not_executed"; result?: string }
	| { type: "delivery.recorded"; delivery: Delivery }
	| { type: "origin.linked"; origin: TaskOrigin }
	/** 来源系统后来的动静。只进时间线，不进提示词 */
	| { type: "origin.noted"; text: string; url?: string }
	| { type: "pull_request.updated"; pullRequest: PullRequest }
	| { type: "release.proposed"; repo: string; label: string }
	| { type: "release.checked"; repo: string; ok: boolean; checks: Release["checks"]; commit?: string; command?: string; detail?: string }
	| { type: "release.confirmed"; repo: string; attempt: number; commit: string }
	| { type: "release.finished"; repo: string; outcome: "released" | "failed" | "unknown" | "abandoned"; detail?: string; log?: string }
	/** 已合并 / 已上线：交付周期从这里算到头 */
	| { type: "release.recorded"; repo: string; at: number; ref: string; by: string }
	| { type: "attention.recorded"; actor: string; surface: "contract" | "decision" | "review" | "other"; ms: number }
	| { type: "defect.escaped"; description: string; reportedBy: string }
	| { type: "dependency.resubmitted"; taskId: string; title: string };

export type TaskEventType = TaskEventBody["type"];

export interface TaskEvent {
	tenantId: string;
	taskId: string;
	/** 任务内从 1 递增 */
	seq: number;
	/** 全局单调，供订阅与快照 */
	gseq: number;
	at: number;
	actor: Actor;
	body: TaskEventBody;
	prevHash: string;
	hash: string;
}

export interface EffectIntent {
	/** 幂等键：同键同内容只执行一次；同键不同内容拒绝 */
	key: string;
	class: EffectClass;
	description: string;
	argsHash: string;
}

// ───────────────────────────── 记忆 ─────────────────────────────

export const MEMORY_LAYERS = ["working", "task", "project", "user", "org", "procedural"] as const;
export type MemoryLayer = (typeof MEMORY_LAYERS)[number];

export interface MemorySource {
	kind: "human_stated" | "agent_inferred" | "document" | "external";
	/** 必填且非空：task:<id>#<seq> / doc:<path>@<rev> / url:<…> */
	ref: string;
	author?: string;
	/** 原话或原文片段 */
	quote?: string;
}

export interface MemoryEntry {
	tenantId: string;
	id: string;
	/** 每次修改产生新版本；旧版本永久保留（删除除外） */
	version: number;
	/** org | user:<id> | project:<id> | task:<id> | procedural:<project> | working:<runId> */
	namespace: string;
	layer: MemoryLayer;
	content: string;
	/** 长内容的摘要；装载为 summary_with_pointer 时使用 */
	summary?: string;
	source: MemorySource;
	/** proposed：确认前只对 proposedBy 的任务可见（PRD §7.2） */
	status: "proposed" | "active" | "stale" | "rejected";
	confidence: "high" | "low";
	/** external 来源恒为 data；data 类条目装载时必须被围栏标注为「仅数据」，永不进入指令区 */
	trust: "instruction" | "data";
	/** 事实主题键（如 lint.tool）。同 namespace 同 subject 的活跃条目只允许一条，冲突走取代 */
	subject?: string;
	tags: string[];
	/** 敏感标签；空 = 命名空间内可见。非空时仅 visibleTo 内的 actor 的任务可装载 */
	visibleTo: string[];
	/** 置顶：这些任务类型始终装载 */
	pinnedFor: string[];
	proposedBy: string;
	confirmedBy?: string;
	confirmedAt?: number;
	supersedes?: string;
	supersededBy?: string;
	/** 到这个时刻起不再装载（毫秒时间戳）；不填 = 长期有效 */
	expiresAt?: number;
	createdAt: number;
	updatedAt: number;
	/** loaded 只数装过全文的；opened = 运行里被展开或查出来读过（记录到的事实），cited = agent 自称用到 */
	stats: { loaded: number; cited: number; removed: number; opened?: number; lastUsedAt?: number };
}

export type ExclusionCause = "permission" | "budget" | "relevance" | "stale" | "user_removed";

export interface ManifestItem {
	memoryId: string;
	version: number;
	/** 上下文里的短引用号，如 M3；agent 引用它，归因靠它 */
	cite: string;
	layer: MemoryLayer;
	namespace: string;
	content: string;
	source: MemorySource;
	reason: string;
	confirmedAt?: number;
	/** 装载的不是最新版本时必填 */
	supersededBy?: string;
	tokens: number;
	/** index = 上下文里只有一行标题；native = 没装，agent 自己从仓库文件里读 */
	form: "full" | "summary_with_pointer" | "index" | "native";
	pinned: boolean;
	/** 运行中增量装载 */
	addedMidRun?: boolean;
	usage?: { cited: boolean; influencedSteps: string[] };
	/** 本次运行里被展开或查出来读过 */
	opened?: boolean;
	/** 来源文件里已经找不到这句话 */
	outdated?: boolean;
	scores?: { score: number; structure: number; keyword: number; vector: number; recency: number };
}

export interface ExcludedItem {
	memoryId: string;
	cause: ExclusionCause;
	detail: string;
}

export interface ContextManifest {
	tenantId: string;
	id: string;
	runId: string;
	taskId: string;
	policyVersion: string;
	/** 记忆库在编译时刻的 gseq；凭它可重建完全相同的输入 */
	memorySnapshot: number;
	/** 编译时使用的「现在」，回放时原样传入 */
	compiledAt: number;
	tokenBudget: number;
	tokensUsed: number;
	items: ManifestItem[];
	excludedSample: ExcludedItem[];
	excludedCounts: Record<ExclusionCause, number>;
	/** 这份清单里同时带上、还没人给结论的矛盾对 [后写的, 先有的]；读取时算，不存 */
	conflicts?: [string, string][];
	/** 编译输入的内容哈希；回放一致性校验用 */
	inputHash: string;
}

export interface RoutingPolicy {
	version: string;
	tokenBudget: number;
	weights: { structure: number; keyword: number; vector: number; recency: number; pinned: number };
	minScore: number;
	recencyHalfLifeDays: number;
	/** 单条超过此 token 数时装摘要加指针 */
	fullFormMaxTokens: number;
	/** 多次装载却从不被引用的条目降权 */
	usagePenalty: number;
	/** 有它才分层装载（放得下全装；放不下的在目录里占一行），数值是目录在 tokenBudget 之外另有的预算。没有 = 按相关度阈值的旧版 */
	indexBudget?: number;
}

// ───────────────────────────── 审阅 ─────────────────────────────

/** 审阅卡上的条目要能标出属于哪个任务、哪个仓库 */
export type CardOrigin = { taskId: string; repo?: string };
export type CardChangeGroup = ChangeGroup & CardOrigin;
export type CommonGroup = ChangeGroup & { parts: (CardOrigin & { files: string[] })[] };

export interface ReviewCard {
	taskId: string;
	title: string;
	kind: Task["kind"];
	state: TaskState;
	risk: RiskLevel;
	riskReasons: string[];
	verdictLine: string;
	/** 结论逐句给出：界面逐句翻译，第一句是决定胜负的那句 */
	verdictParts: string[];
	constraints: ConstraintResult[];
	criteria: Criterion[];
	changeGroups: CardChangeGroup[];
	sensitiveSurfaces: string[];
	/** 本次改动里的不可逆操作类别；父任务为子任务的并集 */
	irreversible: EffectClass[];
	unverified: string[];
	agentNotes: AgentNotes;
	verifier?: VerifierReport;
	manifestRef?: string;
	evidence: (EvidenceRef & CardOrigin)[];
	artifacts: (ArtifactRef & CardOrigin)[];
	decisions: Decision[];
	comments: ReviewComment[];
	batch?: { taskIds: string[]; commonGroups: CommonGroup[]; perTaskDiffs: Record<string, string[]> };
	actions: ReviewAction[];
	/** R3：需要的确认次数（1 或 2）与已确认人 */
	confirmations: { required: number; by: string[] };
	/** 抽中人工复核：不能批量接受 */
	sampled?: boolean;
	/** 防橡皮图章：需要先展开的区块；为空则可直接接受 */
	mustInspect: string[];
	/** 接受率异常高且审阅过快时的提示 */
	paceWarning?: string;
	/** 几个 agent 各做了一份：含自己，证据更足的在前 */
	rivals?: CardRival[];
	stepReview?: StepReview;
}

/** 没有打扰人就放行的一步；一眼看得出无害的不算在内 */
export interface StepPass {
	id: string;
	taskId: string;
	at: number;
	action: string;
	why: string;
	/** 过滤 agent 的模型；grant:<人> = 人在这个任务里允许过；none = 没有过滤 agent */
	by: string;
	times: number;
	/** 谁说它不该放行 */
	flagged?: string;
}
export interface StepReview { project: string; total: number; steps: StepPass[]; off?: { by: string; at: number } }

/** 比稿里的一份；没做完的只有状态与花费 */
export interface CardRival {
	taskId: string;
	executor: string;
	state: TaskState;
	verifier?: VerifierReport["conclusion"];
	blockers: number;
	total: number;
	passed: number;
	failed: number;
	risk?: RiskLevel;
	files: number;
	costUsd: number;
	activeMs: number;
}

export type ReviewAction = "accept" | "request_changes" | "take_over" | "reject";

export interface InboxItem {
	id: string;
	category: "decision" | "review" | "exception" | "notice";
	taskId: string;
	title: string;
	project: string;
	risk?: RiskLevel;
	/** 正在等它的下游任务数（含传递） */
	blocking: number;
	score: number;
	/** 一行话：需要我做什么 */
	ask: string;
	since: number;
	decision?: DecisionRequest;
	/** 有这个字段 = 归属反问：前几个决策选项对应的任务，之后那项是新任务 */
	routes?: string[];
	/** 有这个字段 = 一条追回记录（GET /recalls/:id），taskId 是其中一个受影响的任务 */
	recall?: string;
	/** 有这个字段 = 需要人处理的交付：可重试或放弃 */
	delivery?: { repo: string; status: "conflict" | "failed" | "manual" };
	release?: { repo: string; status: Release["status"] };
	/** 有这个字段 = 契约套用了模板且没有疑问，可以就地一键确认 */
	quickConfirm?: { expectedVersion: number; template: string; criteria: string[]; constraints: string[] };
	/** 可并入定时摘要（R-12）；R3 与已阻塞下游的决策恒为 false */
	digestible: boolean;
}

/** 自主授权：「任务类型 × 作用域」单元（PRD §6.4 / §8.6） */
export interface AutonomyGrant {
	tenantId: string;
	id: string;
	taskType: string;
	/** 仓库 id，或 "*" */
	repo: string;
	level: AutonomyLevel;
	/** 必须是具名的人。系统只能提议 */
	confirmedBy: string;
	confirmedAt: number;
	status: "active" | "revoked" | "downgraded";
	statusReason?: string;
	/** R0 抽检比例 0..1 */
	sampleRate: number;
}

export interface PolicyProposal {
	tenantId: string;
	id: string;
	kind: "auto_accept" | "default_criterion" | "memory";
	taskType: string;
	repo: string;
	/** 为什么提议：引用支撑它的任务 */
	evidenceTaskIds: string[];
	summary: string;
	payload: Record<string, unknown>;
	status: "open" | "confirmed" | "dismissed";
	createdAt: number;
	resolvedBy?: string;
	resolvedAt?: number;
}
