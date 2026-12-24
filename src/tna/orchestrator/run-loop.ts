/** 一次 agent 运行的生命周期（技术方案 §6.1、§6.2、§6.5）。 */
import { TnaError } from "../db.ts";
import type { BudgetDimension } from "../task/service.ts";
import { IRREVERSIBLE_EFFECTS, type ChangeGroup, type DecisionRequest, type Task, type TaskEventBody } from "../types.ts";
import { type ActiveRun, approversOf, clip, type Core, type Driver, errorText, type OrchState, writableRepos } from "./context.ts";
import { anchorText, captureOptions } from "./evidence.ts";
import { declareWait } from "./wait.ts";
import { clearJournal, journal, journalNote, ranOutside, recordEffect } from "./journal.ts";
import type { ApprovalRequest, RunHooks, RunOutcome, RunSpec, WorkspaceDiff } from "./ports.ts";
import { buildFormatRepairPrompt, buildPlanPrompt, buildRunPrompt, type RunPromptInput, type RunReason } from "./prompt.ts";
import { type AgentReport, parseReport } from "./report.ts";
import { RunTrace } from "./run-trace.ts";
import { grantStep, stepFilter } from "./triage.ts";
import { type Base, baseFor, upstreamOf, workBase } from "./stack.ts";
import { correctionNotes, usedLate } from "./rerun.ts";
import { standingInstructions, syncTaskMemory } from "./task-memory.ts";
import { AGENT_DECISION_TIMEOUT_MIN, MAX_COMMANDS_PER_TASK, MAX_LOST_RUNS, PLAN_TIMEOUT_MIN } from "./settings.ts";

export function repoOf(core: Core, task: Task): string {
	const repo = writableRepos(task.scope)[0]
		?? task.scope?.resources.find((r) => r.kind === "repo")?.id
		?? core.project(task.tenantId, task.project)?.repos[0]?.id;
	if (!repo) throw new TnaError("invalid_input", "任务没有可用的仓库");
	return repo;
}

const planApproved = (task: Task): boolean =>
	task.decisionRequests.some((r) => r.kind === "plan_approval" && r.status === "resolved" && r.resolution?.option === 0);

/** L1 是每一步都批：本机 agent 做得到；网关执行端没有逐步审批，至少和 L2 一样先批计划 */
export const needsPlan = (core: Core, task: Task): boolean =>
	(task.contract?.autonomy === "L2" || (task.contract?.autonomy === "L1" && core.executorOf(task).remote)) && !planApproved(task);

/** 时长与费用超限即停；打断次数只在要再打断人时才算数 */
export const spendExceeded = (core: Core, task: Task): BudgetDimension[] => core.tasks.checkBudget(task).exceeded.filter((d) => d !== "interrupts");

export function compileManifest(core: Core, task: Task, runId: string, repo: string, executor = core.executorOf(task)) {
	const { intent } = task;
	const files = executor.remote ? undefined : core.settings.repoCheckout?.(repo, core.sessionOf(task.tenantId, task.id, repo));
	const kind = core.settings.agents?.list.find((a) => a.id === executor.agent)?.kind;
	return core.memory.compileFor(core.sys(task.tenantId), {
		id: task.id, taskType: task.taskType, project: task.project, goal: intent.goal,
		...(intent.background ? { background: intent.background } : {}),
		criteria: (task.contract?.criteria ?? []).map((c) => c.text),
		constraints: task.contract?.constraints ?? [],
		namespaces: ["org", `user:${task.ownership.delegator}`, `project:${task.project}`, `procedural:${task.project}`],
		delegator: task.ownership.delegator, repos: [repo],
	}, {
		runId, model: executor.label, canExpand: core.settings.agentTools === true && !executor.remote,
		...(files ? { checkout: { repo, ...files, ...(kind ? { agent: kind } : {}) } } : {}),
	});
}

/** 归到本任务、但建任务之后才说的话：撤销归属后自然从提示词里消失 */
/** ofParent：建父需求的那句原话，不是对本子任务的要求 */
export function attachedMessages(core: Core, task: Task): { id: string; text: string; ofParent: boolean }[] {
	return task.intent.utteranceRefs.flatMap((id) => {
		const row = core.settings.db.get<{ data: string }>("SELECT data FROM tna_orch_messages WHERE tenant_id=? AND id=?", task.tenantId, id);
		const data = row && JSON.parse(row.data) as { text: string; createdTaskId?: string };
		return data && data.createdTaskId !== task.id ? [{ id, text: data.text, ofParent: task.relations.parent !== undefined && data.createdTaskId === task.relations.parent }] : [];
	});
}

/** 任务现在的补充消息与某次运行带过的是否一致（新增与撤销都算不一致） */
export function sameMessages(core: Core, task: Task, ids: string[]): boolean {
	const now = attachedMessages(core, task);
	return now.length === ids.length && now.every((m) => ids.includes(m.id));
}

function unconsumedAnswers(task: Task, state: OrchState): DecisionRequest[] {
	return task.decisionRequests.filter((r) => (r.kind === "choice" || r.kind === "plan_approval")
		&& (r.status === "resolved" || r.status === "expired") && r.resolution && !state.answered.includes(r.id));
}

/** 历次指示占提示词的字节上限，放不下整个提示词时逐档收紧 */
const HISTORY_BYTES = [20_000, 8000, 2000, 0];
const HISTORY_FULL = 12;

/** 全部带上；放不下先把早的缩短，再放不下才丢最早的，丢了几条如实返回 */
function fitHistory(lines: readonly string[], max: number): { text: string; dropped: number } {
	let out: string[] = [];
	for (const short of [400, 80, 40]) {
		out = lines.map((l, i) => (i < lines.length - HISTORY_FULL ? clip(l, short) : l));
		if (Buffer.byteLength(out.join("\n")) <= max) return { text: out.join("\n"), dropped: 0 };
	}
	let used = 0;
	const from = out.findLastIndex((l) => (used += Buffer.byteLength(l) + 1) > max) + 1;
	return { text: out.slice(from).join("\n"), dropped: from };
}

/** 未处理评论里只有能操作任务的人写的、且没被要求修改的人略过的，才交给 agent */
function actionableComments(core: Core, task: Task, state: OrchState) {
	return task.comments.filter((c) => c.status === "open" && !state.ignoredComments?.includes(c.id)
		&& core.mayAct({ tenantId: task.tenantId, actor: { kind: "human", id: c.by } }, task));
}

function buildPrompt(core: Core, task: Task, state: OrchState, reason: RunReason, purpose: ActiveRun["purpose"], sections: RunPromptInput["sections"], answers: DecisionRequest[], base: Base | undefined): string {
	const feedback = [
		...(state.retracted ?? []).map((text) => `下面这段话当初归错了任务，已经撤销。把工作区和计划里只因它而做的改动拿掉；任务目标、验收标准和其他补充说明要求的保持不变：${text}`),
		...correctionNotes(core, task, state.corrections ?? []),
		state.feedback,
		...actionableComments(core, task, state).map((c) => `评论（${c.by}）：${c.text}${anchorText(c.anchor)}`),
		...attachedMessages(core, task).map((m) => m.ofParent
			? `所属需求的原话（仅供了解背景：你只做上面契约里的这一部分，其他仓库由别的任务负责，不必提及也不必为它们预留代码）：${m.text}`
			: `补充说明：${m.text}`),
	].filter(Boolean).join("\n");
	const prior = [task.checkpoints.at(-1)?.summary, state.progress].filter(Boolean).join("\n");
	const { intent } = task;
	const ran = journalNote(journal(core, task.tenantId, task.id));
	const input = {
		...(ran ? { ran } : {}),
		task: {
			id: task.id, title: task.title, taskType: task.taskType, project: task.project,
			intent: { goal: intent.goal, ...(intent.background ? { background: intent.background } : {}), utteranceRefs: [] },
			...(task.contract ? { contract: task.contract } : {}),
		},
		sections,
		...(answers.length ? {
			decisionAnswer: answers.map((a) => ({
				question: a.question, choice: a.options[a.resolution!.option]!.label,
				...(a.resolution!.note ? { note: a.resolution!.note } : {}),
			})),
		} : {}),
		...(base || state.moved ? { base: { ...(base ? { title: base.task.title } : {}), moved: state.moved === true } } : {}),
		...(feedback ? { feedback } : {}),
		...(reason !== "first" && prior ? { priorSummary: prior } : {}),
		...(core.settings.agentTools && !core.executorOf(task).remote ? { memoryTools: true } : {}),
	};
	const approved = task.plan.length > 0 && planApproved(task) ? task.plan.map((p) => `- ${p.text}`).join("\n") : "";
	const build = (history: string): string => {
		const all = history ? { ...input, history } : input;
		return purpose === "plan" ? buildPlanPrompt(all) : buildRunPrompt({ ...all, reason, ...(approved ? { approvedPlan: approved } : {}) });
	};
	if (task.runs === 0 && !state.replayHistory) return build("");
	return withHistory(core, task, state.replayHistory === true, build);
}

/**
 * 仍然有效的指示每一条都要到下一次运行：清单和反馈里没带到的补进历次指示里。
 * 换了全新会话时整份都带。
 */
function withHistory(core: Core, task: Task, all: boolean, build: (history: string) => string): string {
	const standing = standingInstructions(core, task);
	const wanted = new Set<number>(all ? standing.keys() : []);
	let prompt = build("");
	for (;;) {
		const before = wanted.size;
		standing.forEach((d, i) => {
			if (!prompt.includes(d.line) && !(d.changes && prompt.includes(d.quote))) wanted.add(i);
		});
		if (wanted.size === 0 || (wanted.size === before && !all)) return prompt;
		const lines = standing.flatMap((d, i) => (wanted.has(i) ? [d.line] : []));
		for (const max of HISTORY_BYTES) {
			const fitted = fitHistory(lines, max);
			try {
				prompt = build(fitted.text);
			} catch (err) {
				if (max === 0 || !(err instanceof TnaError && err.code === "invalid_input")) throw err;
				continue;
			}
			if (fitted.dropped > 0) noteDropped(core, task, fitted.dropped);
			break;
		}
		// 补进历史可能挤掉资料段里原本带着的几条，再查一遍
		if (wanted.size === before) return prompt;
		all = false;
	}
}

function noteDropped(core: Core, task: Task, dropped: number): void {
	if (core.state(task.tenantId, task.id).historyDropped) return;
	core.update(task.tenantId, task.id, (s) => { s.historyDropped = true; });
	const { actor } = core.sys(task.tenantId);
	core.append(task.tenantId, actor, task.id, {
		type: "comment.added",
		comment: { id: core.newId("cmt"), at: core.now(), by: actor.id, text: `这个任务的历次意见太多，提示词放不下：最早的 ${dropped} 条没有带给 agent。要保留的请再说一次，或另开任务`, status: "open" },
	});
}

/** 记下 run.started 与本次运行的全部输入；返回 undefined = 预算已超，转入等待 */
function prepareRun(core: Core, task: Task): ActiveRun | undefined {
	const { tenantId, id } = task;
	return core.tx(() => {
		const base = baseFor(core, task);
		const stacked = upstreamOf(core, task) !== undefined || core.state(tenantId, id).baseTree != null;
		const tree = base?.tree ?? null;
		// 起点换了：只补报告块没有意义，得回去看代码
		const state = !stacked ? core.state(tenantId, id) : core.update(tenantId, id, (s) => {
			if (s.baseTree !== undefined && s.baseTree !== tree) {
				s.moved = true;
				s.nextReason = "upstream_changed";
				delete s.repair;
			}
			s.baseTree = tree;
		});
		const repo = repoOf(core, task);
		const runId = core.newId("run");
		// 降了自主等级后，执行运行的格式修复也作废：先出计划
		const repair = state.repair && (state.repair.purpose === "plan" || !needsPlan(core, task)) ? state.repair : undefined;
		const purpose = repair?.purpose ?? (needsPlan(core, task) ? "plan" : "work");
		const reason: RunReason = state.nextReason ?? (task.state === "changes_requested" ? "changes" : task.runs === 0 ? "first" : "resumed");
		const executor = core.executorOf(task, purpose);
		const compiling = core.trace.begin(task, { kind: "context", name: "编译上下文", runId });
		syncTaskMemory(core, task, runId);
		const { manifest, sections } = compileManifest(core, task, runId, repo, executor);
		compiling.end("ok", { manifest: manifest.id, items: manifest.items.length, tokens: manifest.tokensUsed, tokenBudget: manifest.tokenBudget });
		const answers = repair ? [] : unconsumedAnswers(task, state);
		const prompt = repair ? buildFormatRepairPrompt(repair.reason) : buildPrompt(core, task, state, reason, purpose, sections, answers, base);
		const agent = core.agent(task).actor;
		const started = core.append(tenantId, agent, id, { type: "run.started", runId, manifestId: manifest.id, model: executor.label, reason });
		const exceeded = spendExceeded(core, started);
		if (exceeded.length > 0) {
			core.tasks.enterBudgetWait(core.sys(tenantId), id, exceeded);
			return undefined;
		}
		const unknown = journal(core, tenantId, id).filter((e) => e.outside && e.status === "started");
		if (unknown.length > 0) {
			askUnknown(core, started, runId, unknown.map((e) => clip(e.action, 200)));
			return undefined;
		}
		const run: ActiveRun = {
			runId, repo, executor, sessionRef: core.sessionOf(tenantId, id, repo), manifestId: manifest.id, purpose, approvers: approversOf(task),
			promptBlob: core.memory.store.linkPrompt(tenantId, manifest.id, core.settings.db.putBlob(tenantId, prompt)),
			...(stacked ? { base: workBase(core, base) } : {}),
			// 只重写报告块的运行沿用原运行带过的内容
			messageIds: repair?.messageIds ?? attachedMessages(core, task).map((m) => m.id),
			answered: repair?.answered ?? answers.map((a) => a.id),
			...(state.freshSession ? { freshSession: true } : {}),
		};
		const given = [...run.messageIds, ...actionableComments(core, task, state).map((c) => c.id)];
		// 更正里引了旧条目的原文：它被彻底删除时，这份提示词也得删
		for (const c of state.corrections ?? []) core.memory.store.linkPrompt(tenantId, c.manifestId, run.promptBlob);
		core.update(tenantId, id, (s) => {
			s.activeRun = run;
			s.consumed = [...new Set([...s.consumed ?? [], ...given])];
			delete s.freshSession;
			// 这次的提示词里已经写明了
			for (const c of s.corrections ?? []) delete c.late;
		});
		return run;
	});
}

export function launchRun(core: Core, tenantId: string, taskId: string): void {
	const task = core.store.get(core.sys(tenantId), taskId);
	const previous = core.state(tenantId, taskId).activeRun;
	const run = previous && previous.runId === task.currentRunId ? previous : prepareRun(core, task);
	if (!run) return;
	core.drive(tenantId, taskId, { runId: run.runId, parked: task.state === "waiting" }, async (driver) => {
		const prompt = core.settings.db.getBlob(tenantId, run.promptBlob);
		const executor = run.executor ?? core.executorOf(task, run.purpose);
		const spec: RunSpec = {
			runId: run.runId, tenantId, taskId, repo: run.repo, sessionRef: run.sessionRef, model: executor.label,
			prompt: Buffer.from(prompt!.bytes).toString("utf8"), approvers: run.approvers,
			...(executor.agent ? { agent: executor.agent } : {}), ...(executor.model ? { agentModel: executor.model } : {}),
			...(run.base === undefined ? {} : { base: run.base }),
			...(run.purpose === "work" ? { ran: ranOutside(journal(core, tenantId, taskId)) } : {}),
			...(run.freshSession ? { freshConversation: true as const } : {}),
			readOnly: run.purpose === "plan", stepApproval: task.contract?.autonomy === "L1",
			...(task.contract ? { maxCostUsd: Math.max(0, task.contract.budget.costUsd - task.usage.costUsd) } : {}),
		};
		driver.clock = { base: task.usage.activeMs, ms: 0, at: core.now(), charged: 0 };
		const trace = new RunTrace(core.trace, task, run, executor.label);
		let handle;
		try {
			handle = core.settings.executor.start(spec, hooksFor(core, driver, trace));
		} catch (err) {
			trace.fail(errorText(err));
			core.fail(tenantId, taskId, `执行端无法启动：${errorText(err)}`);
			return;
		}
		driver.handle = handle;
		// start 内部就触发了中止（如首个用量即超预算）
		if (driver.dead === "abort") core.stopHandle(driver);
		// 接回旧运行时预算可能早已用完
		const attached = current(core, driver);
		const exceeded = attached ? spendExceeded(core, attached) : [];
		if (exceeded.length > 0) stopForBudget(core, driver, exceeded);
		const outcome = await handle.result;
		// 停机时运行还在执行端继续，重启后接着记
		if (!core.stopped) trace.end(outcome);
		if (!driver.dead) await settleRun(core, driver, outcome);
	});
}

/** 本驱动的结果是否还作数 */
function current(core: Core, driver: Driver): Task | undefined {
	if (driver.dead) return undefined;
	const task = core.store.find(core.sys(driver.tenantId), driver.taskId);
	return task && task.currentRunId === driver.runId && (task.state === "running" || task.state === "waiting") ? task : undefined;
}

function recordCommand(core: Core, driver: Driver, command: string): void {
	const { db } = core.settings;
	const { tenantId, taskId } = driver;
	const count = db.get<{ n: number }>("SELECT COUNT(*) AS n FROM tna_orch_commands WHERE tenant_id=? AND task_id=?", tenantId, taskId)!.n;
	if (count < MAX_COMMANDS_PER_TASK) db.run("INSERT INTO tna_orch_commands (tenant_id, task_id, command) VALUES (?,?,?)", tenantId, taskId, command);
	else core.update(tenantId, taskId, (s) => { s.commandsDropped = true; });
}

function hooksFor(core: Core, driver: Driver, trace: RunTrace): RunHooks {
	const { tenantId, taskId, runId } = driver;
	const live = () => driver.dead !== "stop";
	return {
		onUsage: (delta) => {
			if (!live()) return;
			trace.usage(delta);
			core.tx(() => {
				const task = core.store.get(core.sys(tenantId), taskId);
				if (task.state === "accepted" || task.state === "cancelled") return;
				const overlap = Math.min(driver.clock?.charged ?? 0, delta.activeMs);
				if (overlap) driver.clock!.charged -= overlap;
				const next = core.append(tenantId, core.sys(tenantId).actor, taskId, { type: "usage.recorded", usage: overlap ? { ...delta, activeMs: delta.activeMs - overlap } : delta, runId });
				if (!current(core, driver)) return;
				const exceeded = spendExceeded(core, next);
				if (exceeded.length > 0) stopForBudget(core, driver, exceeded);
			});
		},
		onCommand: (command) => { if (live()) recordCommand(core, driver, command); },
		onToolDenied: (denial) => { if (live() && denial.command) recordCommand(core, driver, denial.command); },
		onApproval: (request) => { if (current(core, driver)) requestApproval(core, driver, request); },
		onReview: stepFilter(core, tenantId, taskId, runId, driver.cancel.signal),
		onApprovalAnswered: (approvalId) => { if (live()) settleApproval(core, driver, approvalId, 1); },
		onProgress: (text) => {
			// 只为换实例续跑留个摘要，不必每条都写
			if (!live() || core.now() - driver.progressAt < 2000) return;
			driver.progressAt = core.now();
			core.update(tenantId, taskId, (s) => { s.progress = clip(text, 500); });
		},
		onStep: (step) => { if (live()) trace.step(step); },
		onEffect: (effect) => { if (live()) recordEffect(core, core.store.get(core.sys(tenantId), taskId), runId, effect); },
	};
}

function stopForBudget(core: Core, driver: Driver, exceeded: BudgetDimension[]): void {
	const { tenantId, taskId } = driver;
	core.withdrawApprovals(tenantId, taskId);
	core.tasks.enterBudgetWait(core.sys(tenantId), taskId, exceeded);
	core.update(tenantId, taskId, (s) => {
		delete s.activeRun;
		s.nextReason = "resumed";
	});
	core.settings.db.afterCommit(() => core.abort(tenantId, taskId));
}

/** 执行端只在有用量时才报时长：agent 不出声也要能超时。口径同执行端，等人批复的时间不算 */
export function sweepRunTime(core: Core): void {
	const now = core.now();
	for (const driver of core.drivers.values()) {
		const { clock, tenantId, taskId, runId } = driver;
		if (!clock || driver.dead) continue;
		if (!driver.parked) clock.ms += Math.max(0, now - clock.at);
		clock.at = now;
		core.tx(() => {
			const task = current(core, driver);
			const limit = task?.contract?.budget.timeMin;
			const spent = clock.base + clock.ms;
			if (!task || task.state !== "running" || limit === undefined || spent / 60_000 < limit || spent <= task.usage.activeMs) return;
			const silent = spent - task.usage.activeMs;
			const next = core.append(tenantId, core.sys(tenantId).actor, taskId, { type: "usage.recorded", usage: { inputTokens: 0, outputTokens: 0, cacheReadTokens: 0, costUsd: 0, activeMs: silent }, runId });
			clock.charged += silent;
			stopForBudget(core, driver, spendExceeded(core, next));
		});
	}
}

function settleApproval(core: Core, driver: Driver, approvalId: string, settled: 0 | 1): void {
	core.settings.db.run("UPDATE tna_orch_approvals SET settled=? WHERE tenant_id=? AND task_id=? AND run_id=? AND approval_id=?", settled, driver.tenantId, driver.taskId, driver.runId, approvalId);
}

/** 没有任何人答复就过去了的操作：超时的拒绝、没送到的放行都算；人明确拒绝的不算 */
function skippedOperations(core: Core, task: Task): string[] {
	const rows = core.settings.db.all<{ request_id: string; operation: string; settled: number; reported: number }>(
		"SELECT request_id, operation, settled, reported FROM tna_orch_approvals WHERE tenant_id=? AND task_id=? ORDER BY rowid", task.tenantId, task.id);
	const open = new Map<string, boolean>();
	for (const row of rows) {
		const resolution = task.decisionRequests.find((r) => r.id === row.request_id);
		const denied = resolution?.status === "resolved" && resolution.resolution?.by.kind === "human" && resolution.resolution.option === 1;
		// 同一操作以最后一次为准：重试后有人批了，早先过期的那次就不必再提
		open.set(row.operation, !row.settled && !row.reported && !denied);
	}
	return [...open].filter(([, skipped]) => skipped).map(([operation]) => operation);
}

export const skippedNote = (operation: string): string => `审批超时无人批复，这一步没有执行：${operation}`;

function requestApproval(core: Core, driver: Driver, approval: ApprovalRequest): void {
	const { db } = core.settings;
	const { tenantId, taskId, runId } = driver;
	const known = core.tx(() => {
		const row = db.get<{ request_id: string }>("SELECT request_id FROM tna_orch_approvals WHERE tenant_id=? AND task_id=? AND run_id=? AND approval_id=?", tenantId, taskId, runId, approval.approvalId);
		if (row) {
			// 接回运行后再次上报：之前的批复可能没送到，重送
			db.run("UPDATE tna_orch_approvals SET delivered=0 WHERE tenant_id=? AND task_id=? AND run_id=? AND approval_id=?", tenantId, taskId, runId, approval.approvalId);
			return true;
		}
		const requestId = core.newId("approval");
		core.append(tenantId, core.agent(core.store.get(core.sys(tenantId), taskId)).actor, taskId, {
			type: "decision.requested",
			request: {
				id: requestId, taskId, runId, kind: "step_approval", executorApprovalId: approval.approvalId,
				question: `是否允许执行 ${clip(approval.summary, 240)}（${clip(approval.reason, 240)}）`,
				options: [{ label: "允许", consequence: clip(`执行这一步（拦下原因：${approval.reason}）`, 500) }, { label: "拒绝", consequence: "跳过这一步，agent 另想办法" },
					...(approval.grantKey ? [{ label: "允许，这个任务里不再问", consequence: "只对一模一样的这一步有效，24 小时后或契约变了就重新问" }] : [])],
				recommended: 1,
				timeout: { afterMin: Math.max(1, Math.ceil((approval.expiresAt - core.now()) / 60_000)), defaultOption: 1 },
				createdAt: core.now(), status: "open",
			},
		});
		db.run("INSERT INTO tna_orch_approvals (tenant_id, task_id, run_id, approval_id, request_id, delivered, operation, grant_key) VALUES (?,?,?,?,?,0,?,?)", tenantId, taskId, runId, approval.approvalId, requestId, clip(approval.summary, 300), approval.grantKey ?? null);
		return false;
	});
	if (!known) driver.parked = true;
	// 回调里可能还没拿到句柄
	else queueMicrotask(() => deliverApprovals(core, driver));
}

/** 把已经结束的审批决策送回执行端；送达状态决定这个运行是否重新占槽 */
export function deliverApprovals(core: Core, driver: Driver): void {
	const task = current(core, driver);
	const handle = driver.handle;
	if (!task || !handle) return;
	const { db } = core.settings;
	const { tenantId, taskId, runId } = driver;
	const rows = db.all<{ approval_id: string; request_id: string; grant_key: string | null }>("SELECT approval_id, request_id, grant_key FROM tna_orch_approvals WHERE tenant_id=? AND task_id=? AND run_id=? AND delivered=0", tenantId, taskId, runId);
	for (const row of rows) {
		const resolution = task.decisionRequests.find((r) => r.id === row.request_id);
		if (!resolution?.resolution || resolution.status === "withdrawn") continue;
		db.run("UPDATE tna_orch_approvals SET delivered=1 WHERE tenant_id=? AND task_id=? AND run_id=? AND approval_id=?", tenantId, taskId, runId, row.approval_id);
		const { option, by } = resolution.resolution;
		const allow = resolution.status === "resolved" && by.kind === "human" && (option === 0 || (option === 2 && row.grant_key !== null));
		if (allow && option === 2) grantStep(core, tenantId, taskId, row.grant_key!, by.id);
		const sent = handle.resolveApproval(row.approval_id, allow, by.id).then(() => {
			if (allow && current(core, driver)) settleApproval(core, driver, row.approval_id, 1);
		}, (err) => {
			// 只有执行端确认审批已不在才算定论；网络类失败退避重送，否则网关一直挂着、人又没法再批
			const gone = err instanceof TnaError && (err.code === "conflict" || err.code === "not_found");
			if (!gone && current(core, driver)) return redeliver(core, driver, row.approval_id, err);
			if (allow && current(core, driver)) settleApproval(core, driver, row.approval_id, 0);
			// 超时的拒绝执行端自己也会做；人的答复没生效必须让人知道
			if (by.kind !== "human" || !current(core, driver)) return;
			core.append(tenantId, core.sys(tenantId).actor, taskId, {
				type: "comment.added",
				comment: { id: core.newId("cmt"), at: core.now(), by: core.sys(tenantId).actor.id, text: clip(`审批答复没有送达执行端：${errorText(err)}`, 500), status: "open" },
			});
		});
		(driver.answering ??= []).push(sent);
	}
	driver.parked = task.state === "waiting";
	core.kick();
}

function redeliver(core: Core, driver: Driver, approvalId: string, err: unknown): void {
	const tries = (driver.redeliveries ??= new Map());
	const n = tries.get(approvalId) ?? 0;
	tries.set(approvalId, n + 1);
	if (n === 0) console.warn(`[tna] 审批答复暂时没有送达，稍后重送：${errorText(err)}`);
	core.settings.db.run("UPDATE tna_orch_approvals SET delivered=0 WHERE tenant_id=? AND task_id=? AND run_id=? AND approval_id=?", driver.tenantId, driver.taskId, driver.runId, approvalId);
	setTimeout(() => {
		if (!core.stopped) deliverApprovals(core, driver);
	}, Math.min(100 * 2 ** n, 30_000)).unref();
}

/**
 * 只认明确标记内容本身有问题的错误（出口检查、超长）。笼统的 400/403 常是配置或权限问题，
 * 修好后重试不该丢掉整个工作区
 */
const REJECTED = /dlp_block|^413\b|context_length_exceeded|context[ _]window|maximum context length|prompt is too long|request_too_large/i;
/** 其中只是对话太长的：换个新会话就能接着做，工作区不用动 */
const OVERFLOW = /^413\b|context_length_exceeded|context[ _]window|maximum context length|prompt is too long|request_too_large/i;

async function settleRun(core: Core, driver: Driver, outcome: RunOutcome): Promise<void> {
	const { tenantId, taskId } = driver;
	let task = current(core, driver);
	if (!task) return;
	if (task.state === "waiting") {
		// 运行自己结束了（如网关侧审批过期）：撤掉悬着的审批
		core.withdrawApprovals(tenantId, taskId, outcome.kind !== "completed");
		task = current(core, driver);
		if (!task || task.state !== "running") return;
	}
	if ((outcome.kind === "failed" || outcome.kind === "lost") && outcome.sessionGone) {
		core.update(tenantId, taskId, (s) => { s.sessionGone = true; });
		core.fail(tenantId, taskId, `会话或工作区无法恢复（${outcome.reason}）。重试会换一个全新的工作区从头做，之前的改动已经丢失`);
		return;
	}
	if (outcome.kind === "lost") {
		const state = core.update(tenantId, taskId, (s) => {
			s.lost++;
			s.nextReason = "recovered";
			delete s.activeRun;
		});
		if (state.lost > MAX_LOST_RUNS) core.fail(tenantId, taskId, `连续接不回运行：${outcome.reason}`);
		return;
	}
	if (outcome.kind === "failed" && OVERFLOW.test(outcome.reason) && !outcome.reason.includes("dlp_block") && !core.state(tenantId, taskId).overflowed && !core.executorOf(task).remote) {
		core.update(tenantId, taskId, (s) => {
			s.overflowed = s.freshSession = s.replayHistory = true;
			s.nextReason = "recovered";
			s.feedback = [s.feedback, "上一个会话的对话太长，接不下去了，这是一个新会话。工作区里是已经做了的改动：先看 git status 和 git diff，接着做。"].filter(Boolean).join("\n");
			delete s.activeRun;
			delete s.repair;
		});
		return;
	}
	if (outcome.kind !== "completed") {
		if (outcome.kind === "failed" && REJECTED.test(outcome.reason)) core.update(tenantId, taskId, (s) => { s.poisoned = true; });
		core.fail(tenantId, taskId, outcome.kind !== "failed" ? "执行端中止了运行"
			: outcome.reason.includes("dlp_block") ? "agent 要发给模型的内容里有疑似密钥，被出口检查拦下（也可能是误报）。重试会换一个全新的工作区从头做"
			: `运行失败：${outcome.reason}`);
		return;
	}

	await Promise.allSettled(driver.answering ?? []);
	if (!current(core, driver)) return;
	const state = core.state(tenantId, taskId);
	const run = state.activeRun!;
	const parsed = parseReport(outcome.finalText);
	if (!parsed.ok && state.formatRepairs < core.settings.maxFormatRepairs) {
		core.update(tenantId, taskId, (s) => {
			s.formatRepairs++;
			s.repair = { reason: parsed.reason, purpose: run.purpose, messageIds: run.messageIds, answered: run.answered ?? [] };
			delete s.activeRun;
		});
		return;
	}
	const report: AgentReport = parsed.ok ? parsed.report : { status: "done", summary: clip(outcome.finalText.trim() || "（无内容）", 1000) };

	let diff: WorkspaceDiff | undefined;
	if (report.status === "done" && run.purpose === "work") {
		// 取不到 diff 不在这里失败：验证阶段会如实按「分析失败」处理
		diff = await core.trace.begin(task, { kind: "diff", name: "采集改动", runId: run.runId })
			.run(() => core.settings.executor.diff(run.sessionRef), (d) => ({ attrs: { files: d.files.length, bytes: d.text.length } })).catch(() => undefined);
		if (!current(core, driver)) return;
	}
	const decision = report.decision && { ...report.decision, options: await captureOptions(core, tenantId, run.sessionRef, report.decision.options) };
	if (!current(core, driver)) return;
	core.tx(() => {
		const fresh = current(core, driver)!;
		// 正常结束的运行自己交代过做了什么，流水只为中断服务
		clearJournal(core, tenantId, taskId);
		writeBack(core, fresh, run, report);
		const late = usedLate(core, tenantId, core.state(tenantId, taskId).corrections);
		const agent = core.agent(fresh).actor;
		const bodies: TaskEventBody[] = [{
			type: "checkpoint.saved",
			checkpoint: { id: core.newId("ckpt"), runId: run.runId, at: core.now(), executorRef: run.sessionRef, summary: report.summary },
		}];
		if (report.plan) bodies.push({ type: "plan.updated", plan: report.plan.map((text, i) => ({ id: `p${i + 1}`, text, status: report.status === "done" && run.purpose === "work" ? "done" : "pending" })) });
		core.append(tenantId, agent, taskId, ...bodies);
		core.update(tenantId, taskId, (s) => {
			delete s.activeRun;
			delete s.nextReason;
			delete s.feedback;
			delete s.repair;
			s.lost = 0;
			s.formatRepairs = 0;
			// 只记真正写进过提示词的答复
			s.answered = [...new Set([...s.answered, ...(run.answered ?? [])])];
			delete s.replayHistory;
			delete s.overflowed;
			if (run.purpose === "work" && report.status === "done" && !late) delete s.corrections;
			delete s.moved;
		});
		// 运行期间又有人补充了话：这份结果没有考虑它，带上再跑一轮
		if (report.status === "done" && !sameMessages(core, fresh, run.messageIds)) core.update(tenantId, taskId, (s) => { s.nextReason = "changes"; });
		else if (report.status === "done" && late) core.update(tenantId, taskId, (s) => { s.nextReason = "context_corrected"; });
		else if (report.status === "decision") askDecision(core, fresh, run, decision!);
		else if (report.status === "blocked" && report.wait) enterWait(core, fresh, run, report.summary, report.wait);
		// 练习剧本之外的活没有人能「处理」：直接结束，不占着人的收件箱
		else if (report.status === "blocked" && report.practiceOnly && core.settings.practice) core.append(tenantId, core.sys(tenantId).actor, taskId, { type: "task.cancelled", reason: "练习里只会做示例任务", practiceOnly: true });
		else if (report.status === "blocked") askBlocked(core, fresh, run, report.summary);
		else if (run.purpose === "plan") askPlan(core, fresh, run, report, !parsed.ok);
		else if (skippedOperations(core, fresh).length > 0) askSkipped(core, fresh, run, report, diff, !parsed.ok);
		else submit(core, fresh, run, report, diff, !parsed.ok);
	});
}

/** M3 归因与候选记忆。记忆写不进去（门控拒绝等）不能连累任务结果 */
function writeBack(core: Core, task: Task, run: ActiveRun, report: AgentReport): void {
	const { tenantId, id } = task;
	const { memory } = core;
	if (report.cited) memory.attribute(core.sys(tenantId), run.manifestId, report.cited);
	for (const [i, item] of (report.learned ?? []).entries()) {
		try {
			const before = memory.store.head(tenantId);
			const { entry } = memory.propose({ ...core.agent(task), idempotencyKey: `learn:${run.runId}:${i}` }, {
				namespace: `project:${task.project}`, layer: "project", content: item.content,
				...(item.subject ? { subject: item.subject } : {}),
				source: { kind: "agent_inferred", ref: `task:${id}#${run.runId}`, author: core.agent(task).actor.id },
				onBehalfOf: task.ownership.delegator,
			});
			if (memory.store.head(tenantId) === before) continue;
			for (const message of ["", ...task.intent.utteranceRefs]) {
				core.settings.db.run("INSERT OR IGNORE INTO tna_orch_learned (tenant_id, memory_id, task_id, message_id) VALUES (?,?,?,?)", tenantId, entry.id, id, message);
			}
		} catch (err) {
			if (!(err instanceof TnaError) || (err.code !== "gate_rejected" && err.code !== "idempotency_mismatch")) throw err;
		}
	}
}

function ask(core: Core, task: Task, run: Pick<ActiveRun, "runId">, request: Pick<DecisionRequest, "kind" | "question" | "options" | "recommended" | "timeout">, prefix: string): void {
	core.append(task.tenantId, core.agent(task).actor, task.id, {
		type: "decision.requested",
		request: { ...request, id: core.newId(prefix), taskId: task.id, runId: run.runId, createdAt: core.now(), status: "open" },
	});
}

/** 有外部效果、又不知道做没做的命令：让人定，不能闷头重来 */
function askUnknown(core: Core, task: Task, runId: string, commands: string[]): void {
	ask(core, task, { runId }, {
		kind: "choice", question: clip(`运行中断时这些有外部效果的命令没有记到结果，可能已经生效：${commands.join("；")}。怎么办？`, 1000),
		options: [
			{ label: "已经生效，不要重做", consequence: "agent 接着做，原样再执行需要你批准" },
			{ label: "确认没有生效，可以重做", consequence: "agent 接着做，需要时重新执行" },
			{ label: "停止任务", consequence: "任务取消，已产出的内容保留" },
		],
		recommended: 0, timeout: { afterMin: PLAN_TIMEOUT_MIN, defaultOption: "keep_waiting" },
	}, "unsettled");
}

export function askDecision(core: Core, task: Task, run: ActiveRun, decision: Pick<DecisionRequest, "question" | "options" | "recommended">): void {
	const { exceeded } = core.tasks.checkBudget(core.store.get(core.sys(task.tenantId), task.id));
	// 打断额度用完：不再拿 agent 的问题打扰人，先问要不要追加
	if (exceeded.length > 0) {
		// 问题先扣着：追加预算后再问，不能当它没提过
		core.update(task.tenantId, task.id, (s) => { s.heldQuestion = { run, decision }; });
		core.tasks.enterBudgetWait(core.sys(task.tenantId), task.id, exceeded);
		return;
	}
	const risky = task.scope?.effects.some((e) => IRREVERSIBLE_EFFECTS.has(e));
	const autonomous = task.contract!.autonomy === "L3" || task.contract!.autonomy === "L4";
	ask(core, task, run, {
		kind: "choice", question: decision.question, options: decision.options, recommended: decision.recommended,
		timeout: { afterMin: AGENT_DECISION_TIMEOUT_MIN, defaultOption: autonomous && !risky ? decision.recommended : "keep_waiting" },
	}, "decision");
}

/** 接受不了的等待照旧问人 */
function enterWait(core: Core, task: Task, run: ActiveRun, summary: string, wait: NonNullable<AgentReport["wait"]>): void {
	const on = declareWait(core, task, wait);
	if (typeof on === "string") return askBlocked(core, task, run, `${summary}（不能自动等待：${on}）`);
	core.update(task.tenantId, task.id, (s) => {
		s.waits = (s.waits ?? 0) + 1;
		s.nextReason = "resumed";
	});
	core.append(task.tenantId, core.agent(task).actor, task.id, { type: "waiting.entered", on });
}

export function askBlocked(core: Core, task: Task, run: Pick<ActiveRun, "runId">, summary: string): void {
	ask(core, task, run, {
		kind: "choice", question: clip(`agent 被卡住了：${summary}`, 500),
		options: [{ label: "已处理，继续", consequence: "agent 带着你的备注接着做" }, { label: "停止任务", consequence: "任务取消，已产出的内容保留" }],
		recommended: 0, timeout: { afterMin: PLAN_TIMEOUT_MIN, defaultOption: "keep_waiting" },
	}, "blocked");
}

function askPlan(core: Core, task: Task, run: ActiveRun, report: AgentReport, reportMissing: boolean): void {
	const steps = report.plan?.join("；") ?? report.summary;
	ask(core, task, run, {
		kind: "plan_approval", question: clip(`${reportMissing || !report.plan ? "agent 没有给出结构化计划。" : ""}是否按此计划执行：${steps}`, 1000),
		options: [{ label: "批准", consequence: "按计划开始执行" }, { label: "退回重做", consequence: "agent 按你的备注重新做计划" }],
		recommended: 0, timeout: { afterMin: PLAN_TIMEOUT_MIN, defaultOption: "keep_waiting" },
	}, "plan");
}

/** 有步骤没做成就不能当作完成：扣下结果问人，不自动超时 */
function askSkipped(core: Core, task: Task, run: ActiveRun, report: AgentReport, diff: WorkspaceDiff | undefined, reportMissing: boolean): void {
	const operations = skippedOperations(core, task);
	ask(core, task, run, {
		kind: "choice", question: clip(`以下操作的审批超时无人批复，没有执行：${operations.join("；")}。怎么办？`, 1000),
		options: [
			{ label: "重新尝试（会再次请求批准）", consequence: "agent 重跑这一步，需要时再次向你请求批准" },
			{ label: "按没有执行的结果提交审阅", consequence: "提交现有结果，这一步记为未验证" },
		],
		recommended: 0, timeout: { afterMin: PLAN_TIMEOUT_MIN, defaultOption: "keep_waiting" },
	}, "skipped");
	const { text, ...meta } = diff ?? { text: "" } as WorkspaceDiff;
	const blob = diff && core.settings.db.putBlob(task.tenantId, text, "text/x-diff; charset=utf-8");
	core.update(task.tenantId, task.id, (s) => {
		s.held = { run, report, reportMissing, operations, ...(blob ? { diff: { ...meta as Omit<WorkspaceDiff, "text">, blob } } : {}) };
	});
}

/** 人对「有步骤没执行」的答复；须在结算决策的同一事务里 */
export function resolveSkipped(core: Core, tenantId: string, taskId: string, option: number): void {
	const state = core.state(tenantId, taskId);
	const held = state.held;
	if (!held) return;
	core.update(tenantId, taskId, (s) => { delete s.held; });
	// 扣着的这段时间上下文或消息变过：结果已经过时，重跑即可
	if (state.nextReason !== undefined) return;
	if (option === 0) {
		core.update(tenantId, taskId, (s) => {
			s.nextReason = "resumed";
			s.feedback = `以下操作上次因审批超时没有执行，请重新尝试：${held.operations.join("；")}`;
		});
		return;
	}
	core.settings.db.run("UPDATE tna_orch_approvals SET reported=1 WHERE tenant_id=? AND task_id=?", tenantId, taskId);
	const diff = held.diff && { ...held.diff, text: Buffer.from(core.settings.db.getBlob(tenantId, held.diff.blob)!.bytes).toString("utf8") };
	submit(core, core.store.get(core.sys(tenantId), taskId), held.run, held.report, diff, held.reportMissing, held.operations.map(skippedNote));
}

const UNEXPLAINED = "未说明的改动";

/** 变更分组与真实 diff 对账：没提到的单列，声称改了实际没改的剔除并记为未验证 */
export function reconcileGroups(claimed: NonNullable<AgentReport["changeGroups"]>, files: string[], artifactRefs: string[], earlier: ChangeGroup[] = []): { groups: ChangeGroup[]; unverified: string[] } {
	const actual = new Set(files);
	const covered = new Set<string>();
	const phantom: string[] = [];
	const groups = claimed.map((g) => {
		const real: string[] = [];
		for (const raw of g.files) {
			const file = raw.replace(/^\.\//, "");
			if (actual.has(file)) {
				real.push(file);
				covered.add(file);
			} else phantom.push(file);
		}
		return { intent: g.intent, summary: g.summary, files: real, artifactRefs };
	});
	// diff 是累计的、报告只讲本轮：此前讲过、本轮没提的文件沿用原来的说明
	for (const old of earlier) {
		if (old.intent === UNEXPLAINED) continue;
		const kept = old.files.filter((f) => actual.has(f) && !covered.has(f));
		if (kept.length === 0) continue;
		for (const f of kept) covered.add(f);
		const same = groups.find((g) => g.intent === old.intent);
		if (same) same.files.push(...kept);
		else groups.push({ intent: old.intent, summary: old.summary, files: kept, artifactRefs });
	}
	const rest = files.filter((f) => !covered.has(f));
	if (rest.length > 0) groups.push({ intent: UNEXPLAINED, summary: "agent 的报告没有提到这些文件", files: rest, artifactRefs });
	const unverified = phantom.slice(0, 20).map((f) => `agent 声称改动但实际未改动：${f}`);
	if (phantom.length > 20) unverified.push(`另有 ${phantom.length - 20} 个声称改动实际未改动的文件`);
	return { groups, unverified };
}

export function diffArtifact(core: Core, tenantId: string, repo: string, runId: string, diff: WorkspaceDiff): Extract<TaskEventBody, { type: "artifact.attached" }> {
	return {
		type: "artifact.attached",
		artifact: {
			id: core.newId("art"), kind: "diff", title: `${repo} 改动（${diff.files.length} 个文件）`, repo, runId,
			blob: core.settings.db.putBlob(tenantId, diff.text, "text/x-diff; charset=utf-8"),
			meta: { tree: diff.tree, baseCommit: diff.baseCommit, headCommit: diff.headCommit, files: diff.files.length, truncated: diff.truncated },
		},
	};
}

function submit(core: Core, task: Task, run: ActiveRun, report: AgentReport, diff: WorkspaceDiff | undefined, reportMissing: boolean, skipped: string[] = []): void {
	const { tenantId, id } = task;
	const artifact = diff && diffArtifact(core, tenantId, run.repo, run.runId, diff);
	const refs = artifact ? [artifact.artifact.id] : [];
	const { groups, unverified } = diff
		? reconcileGroups(report.changeGroups ?? [], diff.files, refs, task.changeGroups)
		: { groups: (report.changeGroups ?? []).map((g) => ({ ...g, artifactRefs: refs })), unverified: [] };
	unverified.push(...skipped);
	if (reportMissing) unverified.push("agent 报告缺失或格式错误：没有变更说明与自陈");
	const agent = core.agent(task).actor;
	core.append(tenantId, agent, id, ...(artifact ? [artifact] : []), {
		type: "work.submitted", runId: run.runId, changeGroups: groups,
		notes: { tradeoffs: report.tradeoffs ?? [], rejectedOptions: report.rejectedOptions ?? [], uncertainties: report.uncertainties ?? [] },
	});
	core.update(tenantId, id, (s) => {
		s.seen = run.messageIds;
		delete s.retracted;
		s.submission = {
			seq: ++s.seq, runId: run.runId, repo: run.repo, manual: false, unverified, executor: run.executor?.label ?? core.executorOf(task).label,
			...(diff ? { artifactId: refs[0]!, tree: diff.tree, files: diff.files } : {}),
		};
	});
}
