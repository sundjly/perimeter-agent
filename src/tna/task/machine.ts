import { TnaError, type TnaErrorCode } from "../db.ts";
import { IRREVERSIBLE_EFFECTS, TASK_STATES } from "../types.ts";
import type {
	Actor, BallHolder, Budget, DecisionRequest, Release, ResourceGrant, Scope, Task, TaskEvent, TaskEventBody, TaskEventType, TaskState,
} from "../types.ts";

/**
 * 任务状态机与投影（技术方案 §4.1）。纯函数：不读时钟、不读库。
 * 跨任务约束（父子、依赖、副作用账本）由 TaskStore 在同一事务里检查。
 */

/** 未终结：failed 的球在人手里，但对「任一未终结」的迁移而言已经结束 */
export const LIVE_STATES: readonly TaskState[] = TASK_STATES.filter((s) => s !== "accepted" && s !== "cancelled" && s !== "failed");
const OPEN_STATES: readonly TaskState[] = [...LIVE_STATES, "failed"];

interface Rule {
	/** 允许的源状态；"none" = 任务尚不存在 */
	from: readonly (TaskState | "none")[];
	actors: readonly Actor["kind"][];
	/** 缺省 = 不改变状态；waiting.left 的目标在事件体里 */
	to?: TaskState;
}

const EVERY = TASK_STATES;
const HAS: readonly Actor["kind"][] = ["human", "agent", "system"];
const HS: readonly Actor["kind"][] = ["human", "system"];
const H: readonly Actor["kind"][] = ["human"];

export const RULES: Readonly<Record<TaskEventType, Rule>> = {
	"task.created": { from: ["none"], actors: HS, to: "draft" },
	"contract.drafted": { from: ["draft", "clarifying"], actors: HAS, to: "clarifying" },
	"contract.confirmed": { from: ["draft", "clarifying"], actors: HS, to: "ready" },
	"run.started": { from: ["ready", "running", "changes_requested"], actors: ["agent", "system"], to: "running" },
	"decision.requested": { from: ["running", "verifying", "waiting"], actors: HAS, to: "waiting" },
	"waiting.entered": { from: ["ready", "running"], actors: HAS, to: "waiting" },
	"decision.resolved": { from: ["waiting"], actors: HS },
	"waiting.left": { from: ["waiting"], actors: HS },
	"work.submitted": { from: ["running"], actors: HAS, to: "verifying" },
	"self_check.failed": { from: ["verifying"], actors: ["system", "verifier"], to: "running" },
	"review.ready": { from: ["verifying"], actors: ["system"], to: "in_review" },
	"changes.requested": { from: ["in_review"], actors: H, to: "changes_requested" },
	"rerun.requested": { from: ["in_review"], actors: HS, to: "changes_requested" },
	"upstream.changed": { from: ["in_review"], actors: HS, to: "changes_requested" },
	"review.confirmed": { from: ["in_review"], actors: H },
	"task.accepted": { from: ["in_review"], actors: ["human", "policy"], to: "accepted" },
	"task.taken_over": { from: ["clarifying", "ready", "running", "waiting", "verifying", "in_review", "changes_requested"], actors: H, to: "running" },
	"task.failed": { from: LIVE_STATES, actors: HAS, to: "failed" },
	"task.retried": { from: ["failed"], actors: H, to: "ready" },
	"task.cancelled": { from: OPEN_STATES, actors: HS, to: "cancelled" },

	"plan.updated": { from: OPEN_STATES, actors: HAS },
	"checkpoint.saved": { from: OPEN_STATES, actors: ["agent", "system"] },
	"decision.recorded": { from: EVERY, actors: HAS },
	"usage.recorded": { from: OPEN_STATES, actors: ["agent", "system", "verifier"] },
	"budget.extended": { from: LIVE_STATES, actors: H },
	"artifact.attached": { from: OPEN_STATES, actors: HAS },
	"evidence.attached": { from: OPEN_STATES, actors: ["human", "agent", "system", "verifier"] },
	"criteria.evaluated": { from: OPEN_STATES, actors: ["human", "system", "verifier"] },
	"verifier.reported": { from: OPEN_STATES, actors: ["system", "verifier"] },
	"risk.assessed": { from: OPEN_STATES, actors: ["system"] },
	"constraints.checked": { from: OPEN_STATES, actors: ["system"] },
	"finding.dismissed": { from: ["in_review"], actors: H },
	"autonomy.changed": { from: OPEN_STATES, actors: HS },
	"executor.changed": { from: OPEN_STATES, actors: HS },
	"ownership.changed": { from: OPEN_STATES, actors: HS },
	"comment.withdrawn": { from: OPEN_STATES, actors: HS },
	// system：需求工具里改了正文，同步到还没确认的草案
	"intent.revised": { from: ["draft", "clarifying"], actors: HS },
	"utterance.attached": { from: OPEN_STATES, actors: HS },
	"utterance.detached": { from: OPEN_STATES, actors: HS },

	"comment.added": { from: EVERY, actors: ["human", "agent", "system", "verifier"] },
	"relation.added": { from: EVERY, actors: HS },
	"relation.removed": { from: EVERY, actors: HS },
	"effect.intended": { from: EVERY, actors: HS },
	"effect.settled": { from: EVERY, actors: HS },
	"delivery.recorded": { from: EVERY, actors: HS },
	"origin.linked": { from: EVERY, actors: HS },
	"origin.noted": { from: EVERY, actors: HS },
	"pull_request.updated": { from: ["accepted"], actors: HS },
	"release.proposed": { from: ["accepted"], actors: HS },
	"release.checked": { from: ["accepted"], actors: HS },
	"release.confirmed": { from: ["accepted"], actors: H },
	"release.finished": { from: ["accepted"], actors: HS },
	"release.recorded": { from: EVERY, actors: HS },
	"attention.recorded": { from: EVERY, actors: HS },
	"defect.escaped": { from: EVERY, actors: HS },
	"dependency.resubmitted": { from: OPEN_STATES, actors: HS },
};

/** 凭访问令牌代人操作的 agent 只能做这些；确认契约、验收、授权、放行、加预算必须本人在界面上做 */
const DELEGATED: ReadonlySet<TaskEventType> = new Set<TaskEventType>([
	"task.created", "utterance.attached", "comment.added", "comment.withdrawn", "decision.resolved", "waiting.left", "changes.requested",
]);

const AUTONOMY = ["L0", "L1", "L2", "L3", "L4"];
const EFFECTS = ["repo_write", "branch_push", "prod_deploy", "data_delete", "external_send", "payment"];

function fail(code: TnaErrorCode, message: string): never {
	throw new TnaError(code, message);
}
function need(ok: unknown, message: string, code: TnaErrorCode = "invalid_input"): asserts ok {
	if (!ok) fail(code, message);
}
const text = (v: unknown): v is string => typeof v === "string" && v.trim() !== "";
const amount = (v: unknown): v is number => typeof v === "number" && Number.isFinite(v) && v >= 0;
const index = (v: unknown, length: number): boolean => Number.isInteger(v) && (v as number) >= 0 && (v as number) < length;
const isBudget = (b: Budget | undefined): boolean => !!b && amount(b.timeMin) && amount(b.costUsd) && amount(b.interrupts);
export const RELEASE_CONFIRMATIONS = 2;
export const releaseOf = (t: Task, repo: string): Release | undefined => t.releases?.find((r) => r.repo === repo);
function needRelease(t: Task, repo: string): Release {
	const r = releaseOf(t, repo);
	need(r, "没有这个仓库的发布", "invalid_transition");
	return r;
}
const humanExecutor = (t: Task): boolean => t.ownership.executor.startsWith("human:");

// ───────────────────────────── scope ─────────────────────────────

/** `<repo>:<目录前缀>` → 分段；含 `..`、`.`、空段或反斜杠的一律视为非法，不做归一化猜测 */
function parsePath(id: string): { repo: string; segments: string[] } | undefined {
	const colon = id.indexOf(":");
	if (colon <= 0) return undefined;
	const path = id.slice(colon + 1).replace(/\/$/, "");
	const segments = path.split("/");
	if (path.includes("\\") || segments.some((s) => s === "" || s === "." || s === "..")) return undefined;
	return { repo: id.slice(0, colon), segments };
}

function covers(parent: ResourceGrant, child: ResourceGrant): boolean {
	if (child.access === "write" && parent.access !== "write") return false;
	if (child.kind === "path") {
		const c = parsePath(child.id);
		if (!c) return false;
		if (parent.kind === "repo") return parent.id === c.repo;
		const p = parent.kind === "path" ? parsePath(parent.id) : undefined;
		return !!p && p.repo === c.repo && p.segments.every((s, i) => c.segments[i] === s);
	}
	return parent.kind === child.kind && parent.id === child.id;
}

/** 子 scope 是否整体落在父 scope 内（资源、记忆命名空间、副作用、凭据时长都只能收窄） */
export function scopeWithin(child: Scope, parent: Scope): boolean {
	return child.resources.every((c) => parent.resources.some((p) => covers(p, c)))
		&& child.effects.every((e) => parent.effects.includes(e))
		&& child.memoryNamespaces.every((n) => parent.memoryNamespaces.includes(n))
		&& amount(child.credentialTtlMin) && child.credentialTtlMin <= parent.credentialTtlMin;
}

function assertScope(s: Scope | undefined): void {
	need(s && Array.isArray(s.resources) && Array.isArray(s.effects) && Array.isArray(s.memoryNamespaces) && amount(s.credentialTtlMin), "scope 结构不完整");
	for (const r of s.resources) {
		need(["repo", "path", "service"].includes(r.kind) && text(r.id) && (r.access === "read" || r.access === "write"), "资源授权格式错误");
		need(r.kind !== "path" || parsePath(r.id), `路径授权非法：${r.id}`);
	}
	need(s.effects.every((e) => EFFECTS.includes(e)), "未知的副作用类别");
}

// ───────────────────────────── 校验 ─────────────────────────────

function assertRequest(t: Task, r: DecisionRequest, actor: Actor): void {
	need(r && text(r.id) && text(r.question), "决策请求缺少 id 或问题");
	need(r.taskId === t.id, "决策请求的 taskId 与任务不符");
	need(["choice", "plan_approval", "step_approval", "budget", "contract"].includes(r.kind), "未知的决策类型");
	need(!t.decisionRequests.some((x) => x.id === r.id), "决策请求 id 重复");
	need(r.status === "open" && r.resolution === undefined, "新的决策请求必须是 open 且没有批复");
	need(amount(r.createdAt), "决策请求缺少创建时间");
	need(Array.isArray(r.options) && r.options.length >= 2, "决策请求至少要有两个选项");
	need(r.options.every((o) => o && text(o.label) && text(o.consequence)), "每个选项都要写明名称与后果");
	need(index(r.recommended, r.options.length), "推荐项下标越界");
	const d = r.timeout?.defaultOption;
	need(amount(r.timeout?.afterMin) && r.timeout.afterMin > 0, "超时时长必须为正数");
	need(d === "keep_waiting" || index(d, r.options.length), "超时默认项非法");
	// 约定 step_approval 的选项 1 是拒绝，其余是放行：没人回答绝不等于同意
	need(r.kind !== "step_approval" || d === 1, "step_approval 的超时默认不得为放行");
	if (r.kind === "budget") {
		need(actor.kind === "system", "budget 决策只能由系统发起", "forbidden");
		need(d === "keep_waiting", "budget 决策超时只能继续等");
	}
}

type Guard<K extends TaskEventType> = (t: Task, b: Extract<TaskEventBody, { type: K }>, actor: Actor, opts: { requireTwoPeople: boolean }) => void;

const GUARDS: { [K in TaskEventType]?: Guard<K> } = {
	"contract.drafted": (_t, b) => need(b.draft?.contract && Array.isArray(b.draft.subtasks), "契约草案不完整"),
	"contract.confirmed": (t, b, actor) => {
		if (b.auto !== undefined) {
			need(t.state === "clarifying" && t.kind === "task" && b.inheritedFrom === undefined && b.subtasks.length === 0, "这个任务不能自动确认契约", "invalid_transition");
			need(actor.kind === "system" && text(b.auto.source) && text(b.auto.setBy) && text(b.auto.templateId), "自动确认要写明来源与开启它的人", "forbidden");
			need(["L2", "L3"].includes(b.contract?.autonomy) && b.contract.criteria?.some((c) => c.check === "machine")
				&& !b.scope?.effects?.some((e) => IRREVERSIBLE_EFFECTS.has(e)), "只有 L2、L3、带机器判据且没有不可逆副作用的契约能自动确认", "forbidden");
		} else if (b.inheritedFrom === undefined) {
			need(t.state === "clarifying", "只有继承契约才能从 draft 直接确认", "invalid_transition");
			need(actor.kind === "human", "契约必须由人确认", "forbidden");
		} else need(b.inheritedFrom === t.relations.parent, "inheritedFrom 必须是本任务的父任务");
		const criteria = b.contract?.criteria;
		need(Array.isArray(criteria) && criteria.length > 0, "契约至少需要一条判据");
		need(new Set(criteria.map((c) => c.id)).size === criteria.length, "判据 id 重复");
		for (const c of criteria) {
			need(text(c.id) && text(c.text) && (c.check === "machine" || c.check === "human"), "判据格式错误");
			need(c.check !== "machine" || text(c.command), `机器判据缺少 command：${c.id}`);
			need(c.status === "pending" && c.evidenceRefs?.length === 0, "确认时判据只能是 pending 且不带证据");
		}
		need(isBudget(b.contract.budget), "预算必须是非负数");
		need(AUTONOMY.includes(b.contract.autonomy), "未知的自主等级");
		assertScope(b.scope);
	},
	"run.started": (t, b) => {
		need(text(b.runId) && text(b.manifestId), "运行缺少 runId 或 manifestId");
		need(!humanExecutor(t), "任务已由人接管，不再自动运行", "invalid_transition");
		need(t.contractConfirmed && t.contract, "契约未确认，不能运行", "invalid_transition");
		// 父任务自己不起 agent，它的 run.started 只是聚合
		need(t.contract.autonomy !== "L0" || t.relations.children.length > 0, "L0 任务不允许 agent 执行", "invalid_transition");
	},
	"decision.requested": (t, b, actor) => assertRequest(t, b.request, actor),
	"decision.resolved": (t, b, actor) => {
		const r = t.decisionRequests.find((x) => x.id === b.requestId);
		need(r, "没有这个决策请求", "not_found");
		need(r.status === "open", "决策请求已经结束", "conflict");
		need(index(b.option, r.options.length), "选项下标越界");
		need(b.by?.kind === actor.kind && b.by.id === actor.id, "批复人必须是操作者本人", "forbidden");
		if (b.status === "resolved") {
			need(actor.kind === "human" || actor.onBehalfOf !== undefined, "只有人能批复决策", "forbidden");
			need(actor.kind === "human" || (r.kind === "choice" && t.risk?.level !== "R3"), "这个决定必须本人在界面上做", "forbidden");
		}
		else if (b.status === "expired") {
			need(actor.kind === "system", "超时结算只能由系统执行", "forbidden");
			need(b.option === r.timeout.defaultOption, "超时只能按默认项结算");
		} else need(b.status === "withdrawn", "未知的结算状态");
	},
	"waiting.entered": (_t, b) => need(text(b.on?.reason) && ["human", "dependency", "budget"].includes(b.on.kind), "等待必须说明类型与原因"),
	"waiting.left": (t, b) => {
		need(b.to === "ready" || b.to === "running", "waiting 只能回到 ready 或 running");
		need(!t.decisionRequests.some((r) => r.status === "open"), "还有未批复的决策", "invalid_transition");
		// 否则 ready → waiting → running 会绕过 run.started 上的依赖与自主等级检查
		need(b.to === "ready" || t.currentRunId || humanExecutor(t), "还没有运行过，只能回到 ready", "invalid_transition");
	},
	"work.submitted": (t, b, actor) => {
		need(text(b.runId) && Array.isArray(b.changeGroups) && b.notes, "提交内容不完整");
		need(!humanExecutor(t) || (actor.kind === "human" && t.ownership.executor === `human:${actor.id}`), "任务已被接管，只能由接管人提交", "forbidden");
	},
	"usage.recorded": (_t, b) => {
		const u = b.usage;
		need(u && [u.inputTokens, u.outputTokens, u.cacheReadTokens, u.costUsd, u.activeMs].every(amount), "用量必须是非负数");
	},
	"budget.extended": (t, b) => {
		const now = t.contract?.budget;
		need(now, "没有契约，无预算可追加", "invalid_transition");
		need(isBudget(b.budget) && b.budget.timeMin >= now.timeMin && b.budget.costUsd >= now.costUsd && b.budget.interrupts >= now.interrupts, "追加后的预算不得低于原值");
	},
	"artifact.attached": (t, b) => need(text(b.artifact?.id) && !t.artifacts.some((a) => a.id === b.artifact.id), "产物缺少 id 或 id 重复"),
	"evidence.attached": (t, b, actor) => {
		const e = b.evidence;
		need(e && text(e.id) && Array.isArray(e.criterionIds) && !t.evidence.some((x) => x.id === e.id), "证据缺少字段或 id 重复");
		// 采集者身份不能自报得比实际更可信
		const allowed = { agent: ["agent"], human: ["human"], system: ["system", "agent", "verifier"], verifier: ["verifier"], policy: [] as string[] }[actor.kind];
		need(allowed.includes(e.collectedBy), `${actor.kind} 不能登记 ${e.collectedBy} 采集的证据`, "forbidden");
	},
	"criteria.evaluated": (t, b) => {
		need(t.contractConfirmed && t.contract, "契约未确认，没有判据可评", "invalid_transition");
		need(Array.isArray(b.results) && b.results.length > 0, "评定结果为空");
		for (const r of b.results) {
			need(t.contract.criteria.some((c) => c.id === r.criterionId), `未知判据：${r.criterionId}`);
			need(["pending", "pass", "fail", "needs_judgment"].includes(r.status) && Array.isArray(r.evidenceRefs), "评定结果格式错误");
			const refs = r.evidenceRefs.map((id) => t.evidence.find((e) => e.id === id));
			need(refs.every((e) => e !== undefined), "引用了不存在的证据");
			need(r.status !== "pass" || refs.some((e) => e && e.collectedBy !== "agent" && e.ok !== false && e.criterionIds.includes(r.criterionId)),
				`判据 ${r.criterionId} 缺少独立证据，agent 自报不能判通过`);
		}
	},
	"verifier.reported": (_t, b) => need(text(b.report?.id), "验证报告缺少 id"),
	"risk.assessed": (_t, b) => need(["R0", "R1", "R2", "R3"].includes(b.risk?.level), "未知的风险等级"),
	"constraints.checked": (_t, b) => need(Array.isArray(b.results) && b.results.every((r) => text(r.text) && ["met", "violated", "unknown"].includes(r.status)), "约束核对结果格式错误"),
	"finding.dismissed": (t, b) => {
		need(text(b.reason), "需要说明为什么是误报");
		need(t.evidence.some((e) => e.id === b.evidenceId && e.kind === "verifier" && e.ok === false && !e.dismissed), "没有这条可以驳回的验证意见");
	},
	"self_check.failed": (_t, b) => need(text(b.reason), "需要说明自检失败原因"),
	"review.ready": (t) => need(t.risk, "尚未评估风险，不能进入审阅", "invalid_transition"),
	"changes.requested": (t, b) => {
		need(text(b.summary) && Array.isArray(b.commentIds), "要求修改需要说明");
		need(b.commentIds.every((id) => t.comments.some((c) => c.id === id && c.status !== "withdrawn")), "引用了不存在或已撤回的评论");
	},
	"rerun.requested": (_t, b) => need(text(b.summary) && Array.isArray(b.memoryIds) && (b.memoryIds.length > 0 || text(b.utteranceId)), "重跑需要说明是哪条记忆或哪句话"),
	"upstream.changed": (t, b) => need(t.relations.parent !== undefined && text(b.taskId) && text(b.title), "需要说明是哪个子任务变了"),
	"review.confirmed": (_t, b, actor) => need(b.by === actor.id, "只能以本人身份确认", "forbidden"),
	"task.accepted": (t, b, actor, opts) => {
		need(Array.isArray(b.confirmations), "confirmations 必须是数组");
		const recorded = t.reviewConfirmations ?? [];
		need(b.confirmations.every((id) => id === actor.id || recorded.includes(id)), "confirmations 含未记录的确认人", "forbidden");
		need(t.risk, "尚未评估风险，不能验收", "invalid_transition");
		if (actor.kind === "policy") {
			need(text(b.policyId), "策略验收必须带 policyId", "forbidden");
			need(t.risk.level === "R0", "策略只能验收 R0", "forbidden");
			need(t.contract?.autonomy === "L4", "策略验收要求 L4", "forbidden");
			need(!t.comments.some((c) => c.status === "open"), "存在未处理评论，策略不得验收", "forbidden");
			return;
		}
		need(b.policyId === undefined, "人工验收不带 policyId");
		if (t.risk.level === "R3") {
			need(recorded.length > 0, "R3 需要两次确认，缺少 review.confirmed", "invalid_transition");
			need(!opts.requireTwoPeople || recorded.some((id) => id !== actor.id), "R3 的两次确认必须来自不同的人", "forbidden");
		}
	},
	"task.taken_over": (_t, b, actor) => need(b.by === actor.id, "只能以本人身份接管", "forbidden"),
	"task.failed": (_t, b) => need(text(b.reason), "需要失败原因"),
	// 契约确认前就失败的任务若回到 ready，既不能运行也不能再确认
	"task.retried": (t) => need(t.contractConfirmed, "契约未确认，无法重试，请取消后重建", "invalid_transition"),
	"task.cancelled": (_t, b) => need(text(b.reason), "需要取消原因"),
	"autonomy.changed": (t, b, actor) => {
		need(t.contract, "没有契约，无法调整自主等级", "invalid_transition");
		need(AUTONOMY.includes(b.level), "未知的自主等级");
		need(actor.kind === "human" || b.level < t.contract.autonomy, "系统只能降低自主等级", "forbidden");
	},
	"executor.changed": (t, b) => {
		need(t.contract, "没有契约，无法指定执行 agent", "invalid_transition");
		need(text(b.executor?.agent), "没有说明换成哪个 agent");
	},
	"ownership.changed": (t, b, actor) => {
		const o = b.ownership;
		need(o && text(o.delegator) && /^(agent|human):./.test(o.executor) && Array.isArray(o.reviewers) && Array.isArray(o.watchers), "归属信息不完整");
		need(actor.kind === "human" || !humanExecutor(t) || o.executor === t.ownership.executor, "人接管后只有人能交还执行权", "forbidden");
	},
	"comment.added": (t, b, actor) => {
		const c = b.comment;
		need(c && text(c.id) && text(c.text) && !t.comments.some((x) => x.id === c.id), "评论缺少字段或 id 重复");
		need(c.by === actor.id, "只能以本人身份评论", "forbidden");
		need(c.status === "open", "新评论必须是 open");
	},
	"relation.added": (t, b) => need(text(b.taskId) && b.taskId !== t.id, "关系目标非法"),
	"relation.removed": (t, b) => {
		const r = t.relations;
		need(b.relation !== "child", "父子关系在创建时确定，不可解除", "forbidden");
		const present = b.relation === "duplicateOf" ? r.duplicateOf === b.taskId : (b.relation === "dependsOn" ? r.dependsOn : r.related).includes(b.taskId);
		need(present, "没有这条关系");
	},
	"attention.recorded": (_t, b) => need(amount(b.ms), "耗时必须是非负数"),
	"plan.updated": (_t, b) => need(Array.isArray(b.plan), "计划必须是数组"),
	"checkpoint.saved": (_t, b) => need(text(b.checkpoint?.id) && typeof b.checkpoint.summary === "string", "检查点缺少 id 或摘要"),
	"decision.recorded": (t, b, actor) => {
		need(text(b.decision?.id) && text(b.decision.question), "决定记录缺少字段");
		// 任务结束后只有人还能补记（如放弃交付）
		need((t.state !== "accepted" && t.state !== "cancelled") || actor.kind === "human", "任务已结束", "invalid_transition");
	},
	"comment.withdrawn": (t, b) => need(t.comments.some((c) => c.id === b.commentId && c.status === "open"), "只能撤回未处理的评论", "invalid_transition"),
	"effect.intended": (_t, b) => need(text(b.effect?.key) && EFFECTS.includes(b.effect.class) && text(b.effect.argsHash), "副作用登记缺少字段"),
	"effect.settled": (_t, b) => need(["done", "failed", "not_executed"].includes(b.outcome), "未知的结算结果"),
	"delivery.recorded": (_t, b) => need(text(b.delivery?.repo) && text(b.delivery.commit), "交付记录缺少仓库或提交"),
	"intent.revised": (_t, b) => need(text(b.goal) && (b.background === undefined || typeof b.background === "string"), "缺少目标"),
	"origin.linked": (t, b) => {
		need(!t.origin, "来源只能登记一次", "conflict");
		need(text(b.origin?.key) && text(b.origin.label), "来源缺少标识");
	},
	"origin.noted": (_t, b) => need(text(b.text), "缺少说明"),
	"pull_request.updated": (t, b) => {
		const p = b.pullRequest;
		need(p && text(p.repo) && text(p.url) && text(p.head) && Number.isInteger(p.number), "合并请求缺少字段");
		need(t.delivery.some((d) => d.repo === p.repo), "这个仓库还没有交付", "invalid_transition");
	},
	"release.proposed": (t, b) => {
		need(text(b.repo) && text(b.label), "发布缺少字段");
		need(!releaseOf(t, b.repo), "这个仓库的发布已经登记过", "conflict");
	},
	"release.checked": (t, b) => {
		const r = needRelease(t, b.repo);
		need(["proposed", "ready", "blocked", "failed"].includes(r.status), "当前状态不能重新检查", "invalid_transition");
		need(!b.ok || (text(b.commit) && text(b.command)), "通过的检查要写明提交与命令");
	},
	"release.confirmed": (t, b, actor, opts) => {
		const r = needRelease(t, b.repo);
		need(r.status === "ready", "发布前检查没有通过，不能确认发布", "invalid_transition");
		need(b.attempt === r.attempt && b.commit === r.commit, "发布内容已经变了，请重新查看", "conflict");
		need(!opts.requireTwoPeople || !r.confirmations.includes(actor.id), "需要另一个人做第二次确认", "forbidden");
	},
	"release.finished": (t, b, actor) => {
		const r = needRelease(t, b.repo);
		if (b.outcome === "abandoned") return need(actor.kind === "human" && !["releasing", "released", "abandoned"].includes(r.status), "现在不能放弃这次发布", "invalid_transition");
		// 说不清有没有上线的，只有人去看过才能下结论
		need(r.status === "releasing" || (r.status === "unknown" && actor.kind === "human" && b.outcome !== "unknown"), "没有正在执行的发布", "invalid_transition");
	},
	"release.recorded": (_t, b) => need(text(b.repo) && text(b.ref) && text(b.by) && amount(b.at), "上线记录缺少字段"),
	"utterance.attached": (_t, b) => need(text(b.utteranceId), "缺少 utteranceId"),
};

function assertCreated(b: Extract<TaskEventBody, { type: "task.created" }>): void {
	need((b.kind === "task" || b.kind === "requirement") && text(b.taskType) && text(b.project) && text(b.title) && text(b.intent?.goal), "任务缺少类型、项目、标题或目标");
	need(Array.isArray(b.intent.utteranceRefs), "utteranceRefs 必须是数组");
	const o = b.ownership;
	need(o && text(o.delegator) && /^(agent|human):./.test(o.executor) && Array.isArray(o.reviewers) && Array.isArray(o.watchers), "归属信息不完整");
	need(b.dependsOn === undefined || (Array.isArray(b.dependsOn) && new Set(b.dependsOn).size === b.dependsOn.length), "依赖列表有误或重复");
}

/** 不合法就抛 TnaError；不修改任何东西 */
export function assertAllowed(task: Task | undefined, body: TaskEventBody, actor: Actor, opts: { requireTwoPeople: boolean }): void {
	need(Object.hasOwn(RULES, body.type), `未知事件类型：${String(body.type)}`);
	const rule = RULES[body.type];
	need(task || body.type === "task.created", "任务不存在", "not_found");
	const from = task?.state ?? "none";
	need(rule.from.includes(from), `${from} 状态不接受 ${body.type}`, "invalid_transition");
	if (actor.onBehalfOf !== undefined) need(actor.kind === "agent" && text(actor.id) && DELEGATED.has(body.type), "这一步必须本人在界面上做", "forbidden");
	else need(text(actor.id) && rule.actors.includes(actor.kind), `${actor.kind} 无权执行 ${body.type}`, "forbidden");
	if (body.type === "task.created") assertCreated(body);
	else (GUARDS[body.type] as Guard<typeof body.type> | undefined)?.(task!, body as never, actor, opts);
}

// ───────────────────────────── 投影 ─────────────────────────────

function ballOf(t: Task): BallHolder {
	switch (t.state) {
		case "draft": return "agent";
		case "clarifying": case "in_review": case "failed": return "human";
		case "running": case "changes_requested": return humanExecutor(t) ? "human" : "agent";
		case "waiting": return t.waitingOn?.kind === "dependency" ? "system" : "human";
		case "ready": case "verifying": case "accepted": case "cancelled": return "system";
	}
}

function withdrawOpen(t: Task, at: number, by: Actor): void {
	for (const r of t.decisionRequests) {
		if (r.status !== "open") continue;
		r.status = "withdrawn";
		r.resolution = { option: r.recommended, by, at };
	}
}

function createTask(e: TaskEvent, b: Extract<TaskEventBody, { type: "task.created" }>): Task {
	return {
		tenantId: e.tenantId, id: e.taskId, kind: b.kind, taskType: b.taskType, project: b.project, title: b.title,
		intent: b.intent, contractConfirmed: false, state: "draft", ball: "agent",
		plan: [], checkpoints: [], manifests: [], artifacts: [], evidence: [], decisions: [], decisionRequests: [],
		changeGroups: [], agentNotes: { tradeoffs: [], rejectedOptions: [], uncertainties: [] }, comments: [],
		relations: { ...(b.parent === undefined ? {} : { parent: b.parent }), children: [], dependsOn: b.dependsOn ?? [], related: [] },
		ownership: b.ownership,
		usage: { inputTokens: 0, outputTokens: 0, cacheReadTokens: 0, costUsd: 0, activeMs: 0 },
		interruptsUsed: 0, runs: 0, submissions: 0, delivery: [], attentionMs: 0, escapedDefects: 0,
		createdAt: e.at, updatedAt: e.at, enteredAt: { draft: e.at }, stateSince: e.at, version: e.seq,
	};
}

/** 归属里的执行者跟着契约走；人接管着的不动 */
function assignAgent(t: Task): void {
	const chosen = t.contract?.executor;
	if (chosen && !humanExecutor(t)) t.ownership.executor = `agent:${chosen.agent}${chosen.model ? `/${chosen.model}` : ""}`;
}

const addUnique = (list: string[], id: string): void => { if (!list.includes(id)) list.push(id); };

/** 原证据留着、记上谁驳回的；它推翻的标准没有别的反证了就回到由人判断，不回到通过 */
function dismiss(t: Task, evidenceId: string, by: { by: string; reason: string; at: number }): void {
	const proof = t.evidence.find((e) => e.id === evidenceId)!;
	proof.dismissed = by;
	const finding = t.verifier?.findings.find((f) => f.evidenceId === evidenceId);
	if (finding) finding.dismissed = true;
	for (const c of t.contract?.criteria ?? []) {
		if (c.status !== "fail" || !c.evidenceRefs.includes(evidenceId)) continue;
		if (!c.evidenceRefs.some((id) => t.evidence.some((e) => e.id === id && e.ok === false && !e.dismissed))) c.status = "needs_judgment";
	}
}

function project(t: Task, e: TaskEvent, b: TaskEventBody): void {
	switch (b.type) {
		case "task.created": fail("invalid_transition", "任务已存在");
		case "contract.drafted": t.draft = b.draft; break;
		case "contract.confirmed":
			t.contract = b.contract;
			assignAgent(t);
			t.scope = b.scope;
			t.contractConfirmed = true;
			if (b.size !== undefined) t.size = b.size;
			if (t.draft) t.draft.subtasks = b.subtasks;
			break;
		case "run.started":
			t.currentRunId = b.runId;
			delete t.staleUpstream;
			t.runs++;
			t.manifests.push(b.manifestId);
			break;
		case "plan.updated": t.plan = b.plan; break;
		case "checkpoint.saved": t.checkpoints.push(b.checkpoint); break;
		case "decision.recorded": t.decisions.push(b.decision); break;
		case "decision.requested":
			t.decisionRequests.push(b.request);
			t.interruptsUsed++;
			// 已经在等别的决策时，先处理先到的那个
			if (!t.waitingOn?.decisionId) t.waitingOn = { kind: b.request.kind === "budget" ? "budget" : "human", reason: b.request.question, decisionId: b.request.id };
			break;
		case "decision.resolved": {
			const r = t.decisionRequests.find((x) => x.id === b.requestId);
			if (!r) fail("not_found", "没有这个决策请求");
			r.status = b.status;
			r.resolution = { option: b.option, by: b.by, at: e.at, ...(b.note === undefined ? {} : { note: b.note }) };
			if (b.status !== "withdrawn") {
				t.decisions.push({
					id: r.id, at: e.at, by: b.by, question: r.question, choice: r.options[b.option]!.label, rationale: b.note ?? "",
					alternatives: r.options.filter((_, i) => i !== b.option).map((o) => o.label), requestId: r.id,
				});
			}
			const next = t.decisionRequests.find((x) => x.status === "open");
			if (next) t.waitingOn = { kind: next.kind === "budget" ? "budget" : "human", reason: next.question, decisionId: next.id };
			break;
		}
		case "waiting.entered": t.waitingOn = b.on; break;
		case "waiting.left": t.state = b.to; break;
		case "usage.recorded":
			for (const k of Object.keys(t.usage) as (keyof typeof t.usage)[]) t.usage[k] += b.usage[k];
			break;
		case "budget.extended": t.contract!.budget = b.budget; break;
		case "artifact.attached": t.artifacts.push(b.artifact); break;
		case "evidence.attached": t.evidence.push(b.evidence); break;
		case "work.submitted":
			t.changeGroups = b.changeGroups;
			t.submissionRunId = b.runId;
			// 人工提交没有 run.started；agent 运行中途上游变了的标记则要保留到下一次运行
			if (humanExecutor(t)) delete t.staleUpstream;
			t.agentNotes = b.notes;
			// 上一版产出的结论不能沿用到新版本上
			delete t.risk;
			delete t.verifier;
			delete t.constraintResults;
			delete t.reviewConfirmations;
			for (const c of t.contract?.criteria ?? []) { c.status = "pending"; c.evidenceRefs = []; }
			for (const c of t.comments) if (c.status === "open" && t.reworkCommentIds?.includes(c.id)) {
				c.status = "addressed";
				c.addressedIn = t.submissions + 1;
			}
			delete t.reworkCommentIds;
			break;
		case "criteria.evaluated":
			for (const r of b.results) {
				const c = t.contract!.criteria.find((x) => x.id === r.criterionId)!;
				c.status = r.status;
				c.evidenceRefs = r.evidenceRefs;
			}
			break;
		case "verifier.reported": t.verifier = b.report; break;
		case "risk.assessed": t.risk = b.risk; break;
		case "constraints.checked": t.constraintResults = b.results; break;
		case "finding.dismissed": dismiss(t, b.evidenceId, { by: e.actor.id, reason: b.reason, at: e.at }); break;
		case "self_check.failed": break;
		case "review.ready": t.submissions++; break;
		case "comment.withdrawn": t.comments.find((c) => c.id === b.commentId)!.status = "withdrawn"; break;
		case "intent.revised":
			t.intent = { ...t.intent, goal: b.goal, ...(b.background === undefined ? {} : { background: b.background }) };
			if (b.title) t.title = b.title;
			break;
		case "comment.added": t.comments.push(b.comment); break;
		case "rerun.requested": case "upstream.changed":
			delete t.reviewConfirmations;
			break;
		case "changes.requested":
			delete t.reviewConfirmations;
			t.reworkCommentIds = b.commentIds;
			break;
		case "review.confirmed": addUnique((t.reviewConfirmations ??= []), b.by); break;
		case "task.accepted": {
			const confirmations = [...(t.reviewConfirmations ?? [])];
			if (e.actor.kind === "human") addUnique(confirmations, e.actor.id);
			t.acceptedBy = { actor: e.actor, ...(b.policyId === undefined ? {} : { policyId: b.policyId }), confirmations };
			delete t.reviewConfirmations;
			break;
		}
		case "task.taken_over":
			t.ownership.executor = `human:${b.by}`;
			delete t.currentRunId;
			delete t.reviewConfirmations;
			withdrawOpen(t, e.at, e.actor);
			break;
		case "task.failed":
			t.failure = { reason: b.reason, at: e.at };
			delete t.reviewConfirmations;
			withdrawOpen(t, e.at, e.actor);
			break;
		case "task.retried": delete t.failure; break;
		case "dependency.resubmitted": addUnique((t.staleUpstream ??= []), b.title); break;
		case "task.cancelled":
			t.cancelReason = b.reason;
			if (b.practiceOnly) t.practiceOnly = true;
			delete t.reviewConfirmations;
			withdrawOpen(t, e.at, e.actor);
			break;
		case "autonomy.changed": t.contract!.autonomy = b.level; break;
		case "executor.changed": t.contract!.executor = b.executor; assignAgent(t); break;
		case "ownership.changed": t.ownership = b.ownership; break;
		case "relation.added":
			if (b.relation === "duplicateOf") t.relations.duplicateOf = b.taskId;
			else if (b.relation === "rival") addUnique((t.relations.rivals ??= []), b.taskId);
			else addUnique(t.relations[b.relation === "child" ? "children" : b.relation], b.taskId);
			break;
		case "relation.removed":
			if (b.relation === "duplicateOf") delete t.relations.duplicateOf;
			else {
				const key = b.relation === "child" ? "children" : b.relation;
				t.relations[key] = t.relations[key].filter((id) => id !== b.taskId);
			}
			break;
		case "utterance.attached": addUnique(t.intent.utteranceRefs, b.utteranceId); break;
		case "utterance.detached": t.intent.utteranceRefs = t.intent.utteranceRefs.filter((id) => id !== b.utteranceId); break;
		case "effect.intended": case "effect.settled": break;
		case "delivery.recorded": t.delivery.push(b.delivery); break;
		case "origin.linked": t.origin = b.origin; break;
		case "origin.noted": break;
		case "pull_request.updated": t.pullRequests = [...(t.pullRequests ?? []).filter((p) => p.repo !== b.pullRequest.repo), b.pullRequest]; break;
		case "release.proposed": (t.releases ??= []).push({ repo: b.repo, label: b.label, attempt: 0, status: "proposed", checks: [], confirmations: [], at: e.at }); break;
		case "release.checked": {
			const { repo, label, attempt } = releaseOf(t, b.repo)!;
			// 重新检查之后，先前的确认一律作废
			t.releases = t.releases!.map((r) => (r.repo !== repo ? r : {
				repo, label, attempt: attempt + 1, status: b.ok ? "ready" : "blocked", checks: b.checks, confirmations: [], at: e.at,
				...(b.commit === undefined ? {} : { commit: b.commit }), ...(b.command === undefined ? {} : { command: b.command }), ...(b.detail === undefined ? {} : { detail: b.detail }),
			}));
			break;
		}
		case "release.confirmed": {
			const r = releaseOf(t, b.repo)!;
			r.confirmations.push(e.actor.id);
			r.at = e.at;
			if (r.confirmations.length >= RELEASE_CONFIRMATIONS) r.status = "releasing";
			break;
		}
		case "release.finished": {
			const r = releaseOf(t, b.repo)!;
			r.status = b.outcome;
			r.at = e.at;
			delete r.detail;
			if (b.detail !== undefined) r.detail = b.detail;
			if (b.log !== undefined) r.log = b.log;
			break;
		}
		case "release.recorded": t.releasedAt = Math.max(t.releasedAt ?? 0, b.at); break;
		case "attention.recorded": t.attentionMs += b.ms; break;
		case "defect.escaped": t.escapedDefects++; break;
	}
}

/** 投影：不修改入参。合法性由 assertAllowed 把关，这里只做折叠 */
export function applyEvent(task: Task | undefined, e: TaskEvent): Task {
	const body = structuredClone(e.body);
	let next: Task;
	if (!task) {
		if (body.type !== "task.created") fail("not_found", "任务不存在");
		next = createTask(e, body);
	} else {
		next = structuredClone(task);
		project(next, e, body);
		const to = RULES[body.type].to;
		if (to) next.state = to;
		// 接管的任务没有调度器会推进，回到 ready 就停死了
		if (body.type === "task.retried" && humanExecutor(next)) next.state = "running";
		if (next.state !== task.state) next.stateSince = e.at;
		if (next.state !== "waiting") delete next.waitingOn;
		next.enteredAt[next.state] ??= e.at;
		next.updatedAt = e.at;
		next.version = e.seq;
	}
	next.ball = ballOf(next);
	return next;
}
