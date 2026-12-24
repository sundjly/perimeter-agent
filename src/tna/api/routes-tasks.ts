/** 会话与项目、委派与归属、任务、收件箱与审阅（docs/tna/http-api.md §2–§5） */
import { hashOf, TnaError, type TnaDb } from "../db.ts";
import { INPUT_LIMITS, type MessageResult } from "../orchestrator/commands.ts";
import { renderBrief, type AggregateProgress } from "../task/service.ts";
import { TASK_STATES, type Task, type TaskState } from "../types.ts";
import type { TnaAppPort } from "./app-port.ts";
import { notFound, Reply, sendJson } from "./http.ts";
import { route, type ApiRequest, type Route } from "./router.ts";
import { AUTONOMY, EXECUTOR, ID, intText, onTask } from "./routes-common.ts";
import { arr, bool, int, invalid, num, obj, oneOf, opt, str, type Schema } from "./schema.ts";
import type { View } from "./views.ts";

const MAX_DOWNLOAD = 1024 * 1024;
/** 截图按字节截断会整张损坏，上限单独放宽 */
const MAX_IMAGE = 8 * 1024 * 1024;
const PAGE = 200;

const TEXT = str(4000);
const OPT_TEXT = opt(str(4000, 0));
const SIZE = oneOf(["S", "M", "L"]);
const CAUSE = oneOf(["context_missing", "context_wrong", "execution", "contract", "taste"]);
const SURFACE = oneOf(["contract", "decision", "review", "other"]);
const MS = int(0, 24 * 3600_000);
const VERSION = int(0, Number.MAX_SAFE_INTEGER);
const INSPECTED = arr(str(64), 16);
/** 截图上框选的范围，相对图片宽高 */
const REGION = obj({ x: num(0, 1), y: num(0, 1), w: num(0, 1), h: num(0, 1) });
const REASON = obj({ reason: TEXT });

const CONFIRM = obj({
	expectedVersion: VERSION,
	draftHash: opt(str(64)),
	tookMs: opt(MS),
	size: opt(SIZE),
	criteria: opt(arr(obj({ id: opt(ID), text: TEXT, check: oneOf(["machine", "human"]), checkId: opt(ID), repo: opt(ID) }), 100)),
	constraints: opt(arr(TEXT, 100)),
	budget: opt(obj({ timeMin: num(0, 1e6), costUsd: num(0, 1e6), interrupts: int(0, 1000) })),
	autonomy: opt(oneOf(AUTONOMY)),
	executor: opt(EXECUTOR),
	rivals: opt(arr(EXECUTOR, 3)),
	subtasks: opt(arr(obj({ key: ID, goal: TEXT, repo: ID, criteriaIds: arr(ID, 100), dependsOn: arr(ID, 100), executor: opt(EXECUTOR) }), 50)),
});

const stateList: Schema<TaskState[]> = (v, p) => (typeof v === "string" ? v.split(",") : invalid(p, "必须是逗号分隔的状态"))
	.map((s) => oneOf(TASK_STATES)(s, p));

export function messageView(view: View, result: MessageResult) {
	const { taskId, options, ...rest } = result;
	return {
		...rest,
		...(taskId !== undefined && view.canRead(taskId) ? { task: view.summary(view.task(taskId)) } : {}),
		...(options ? { options: options.filter((o) => view.canRead(o.taskId)) } : {}),
	};
}

/** 不带时区的时间会按服务器本地理解，宁可拒绝 */
const ISO_TIME = /^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}(:\d{2}(\.\d+)?)?(Z|[+-]\d{2}:?\d{2})$/;

/** 重放出的历史快照：只有任务本身，不带现在的进度、子任务与可据以操作的摘要 */
function pastTask(app: TnaAppPort, view: View, current: Task, at: string) {
	const seqGiven = /^[1-9]\d{0,14}$/.test(at) ? Number(at) : undefined;
	const time = seqGiven === undefined && ISO_TIME.test(at) ? Date.parse(at) : undefined;
	if (seqGiven === undefined && (time === undefined || Number.isNaN(time))) invalid("at", "要给事件序号或带时区的 ISO 时间");
	const seq = Math.min(current.version, seqGiven ?? app.store.seqAt(view.ctx, current.id, time!));
	if (seq === 0) throw notFound();
	const past = app.store.at(view.ctx, current.id, seq);
	return { task: view.publicTask(past), history: { seq, time: app.store.events(view.ctx, current.id, seq)[0]!.at, version: current.version, readOnly: true as const } };
}

/** 只由看得见的子任务构成的聚合进度 */
/** 子任务里花掉的预算和做过的决定，在父任务上看合计 */
function rollupOf(view: View, task: Task, children: Task[]) {
	const all = [task, ...children].map((t) => view.publicTask(t));
	const sum = (pick: (t: Task) => number) => all.reduce((n, t) => n + pick(t), 0);
	return {
		activeMs: sum((t) => t.usage.activeMs), costUsd: sum((t) => t.usage.costUsd), interruptsUsed: sum((t) => t.interruptsUsed),
		decisions: all.flatMap((t) => t.decisions).sort((a, b) => a.at - b.at),
	};
}

export function progressOf(view: View, parentId: string, children: Task[]): AggregateProgress {
	const out: AggregateProgress = { total: children.length, byState: {}, blocked: [] };
	for (const c of children) out.byState[c.state] = (out.byState[c.state] ?? 0) + 1;
	for (const b of view.app.tasks.aggregateProgress(view.ctx, parentId).blocked) {
		const child = children.find((c) => c.id === b.taskId);
		if (child) out.blocked.push({ taskId: b.taskId, reason: view.publicTask(child).waitingOn?.reason ?? view.scrubFor(child, b.reason) });
	}
	return out;
}

export const readableChildren = (view: View, task: Task): Task[] =>
	task.relations.children.filter((id) => view.canRead(id)).map((id) => view.task(id));

function listTasks(app: TnaAppPort, r: ApiRequest<unknown, { project?: string; state?: TaskState[]; parent?: string; kind?: Task["kind"]; limit?: number; before?: string }>) {
	const { project, state, parent, kind, limit = 50, before } = r.query;
	// 游标本身也要可见，否则翻页就能探测任务是否存在
	if (before !== undefined) r.view.task(before);
	if ((project !== undefined && !r.view.projectIds.has(project)) || (parent !== undefined && !r.view.canRead(parent))) return { tasks: [] };
	const found: Task[] = [];
	for (let cursor = before; found.length <= limit;) {
		const page = app.store.list(r.ctx, {
			limit: PAGE, ...(project === undefined ? {} : { project }), ...(state ? { states: state } : {}),
			...(parent === undefined ? {} : { parent }), ...(kind ? { kind } : {}), ...(cursor === undefined ? {} : { before: cursor }),
		});
		found.push(...page.filter((t) => r.view.canRead(t.id)));
		if (page.length < PAGE) break;
		cursor = page.at(-1)!.id;
	}
	const tasks = found.slice(0, limit);
	return { tasks: tasks.map((t) => r.view.summary(t)), ...(found.length > limit ? { next: tasks.at(-1)!.id } : {}) };
}

/** 聚合审阅卡上列的是子任务的产物，所以父任务路径下也要能取到（仅限看得见的直接子任务） */
function attachment<T extends { id: string; blob?: string }>(view: View, task: Task, id: string, pick: (t: Task) => T[]): T {
	const own = pick(task).find((a) => a.id === id);
	if (own) return own;
	const found = readableChildren(view, task).flatMap((c) => pick(c).filter((a) => a.id === id));
	// 同号不同内容时宁可拒绝，也不能让审阅人看错东西
	if (new Set(found.map((a) => a.blob)).size > 1) throw new TnaError("conflict", "多个子任务有同号内容，请从子任务打开");
	if (!found[0]) throw notFound();
	return found[0];
}

function download(db: TnaDb, tenantId: string, item: { id: string; blob?: string }, image: boolean): Reply {
	const blob = item.blob === undefined ? undefined : db.getBlob(tenantId, item.blob);
	if (!blob) throw notFound();
	const limit = image ? MAX_IMAGE : MAX_DOWNLOAD;
	const body = blob.bytes.subarray(0, limit);
	const name = item.id.replace(/[^A-Za-z0-9._-]/g, "_").slice(0, 100);
	return new Reply((res) => {
		res.writeHead(200, {
			"content-type": image ? "image/png" : "text/plain; charset=utf-8",
			"content-disposition": `attachment; filename="${name}${image ? ".png" : ".txt"}"`,
			"content-length": body.length,
			...(blob.bytes.length > limit ? { "x-truncated": "1" } : {}),
		});
		res.end(body);
	});
}

/** 在 ms 内结束返回 false（失败原样抛出）；还没结束返回 true，让它在后台跑完 */
async function stillRunning(work: Promise<unknown>, ms: number): Promise<boolean> {
	let timer: NodeJS.Timeout | undefined;
	try {
		return await Promise.race([work.then(() => false), new Promise<true>((resolve) => { timer = setTimeout(resolve, ms, true); })]);
	} finally {
		clearTimeout(timer);
	}
}

export function taskRoutes(app: TnaAppPort, db: TnaDb, slowMs: number, budgetAlert: (r: ApiRequest) => object | undefined = () => undefined, practice = false): Route[] {
	const command = <B>(path: string, body: Schema<B> | undefined, run: (r: ApiRequest<B>, id: string) => Task) =>
		route("POST", `/tasks/:id/${path}`, body ? { body } : {}, (r) => onTask(r, (id) => run(r as ApiRequest<B>, id)));

	return [
		route("GET", "/me", {}, (r) => ({
			actor: r.ctx.actor.id, tenantId: r.ctx.tenantId, mode: r.caller.via === "token" ? "demo" : r.caller.via === "access" ? "token" : "production",
			...(r.caller.device ? { device: { id: r.caller.device.id, name: r.caller.device.name, platform: r.caller.device.platform } } : {}),
			...(r.caller.access ? { agent: r.ctx.actor.via, scopes: r.caller.access.scopes } : {}),
			...(r.caller.csrfToken === undefined ? {} : { csrfToken: r.caller.csrfToken }), admin: app.isAdmin(r.ctx),
			// 只有一个固定执行端时没得选
			...(app.agents().length ? { agents: app.agents() } : {}),
			...(practice ? { practice } : {}),
		})),
		route("GET", "/projects", {}, (r) => ({
			projects: app.projects(r.ctx).map((p) => ({
				id: p.id, name: p.name, owner: p.owners[0] ?? "",
				repos: p.repos.map((repo) => ({ id: repo.id, name: repo.name, checks: repo.checks.map((c) => ({ id: c.id, label: c.label })) })),
				taskTypes: p.taskTypes, defaults: p.defaults, isOwner: app.isProjectOwner(r.ctx, p.id),
			})),
		})),

		route("POST", "/messages", { body: obj({ text: str(INPUT_LIMITS.text), project: opt(ID), taskId: opt(ID), kind: opt(oneOf(["task", "requirement"])), background: opt(str(INPUT_LIMITS.text, 0)) }) }, async (r) => {
			if (r.body.taskId !== undefined) r.view.task(r.body.taskId);
			if (r.body.project !== undefined && !r.view.projectIds.has(r.body.project)) throw notFound();
			return messageView(r.view, await app.postMessage(r.ctx, r.body));
		}),
		route("POST", "/messages/:id/reassign", { body: obj({ taskId: opt(ID), newTask: opt(bool), project: opt(ID) }) }, async (r) => {
			const { taskId, newTask, project } = r.body;
			if ((taskId === undefined) === (newTask === undefined) || newTask === false) invalid("", "需要且只能给 taskId 或 newTask: true 之一");
			if (taskId !== undefined && project !== undefined) invalid("project", "只能和 newTask 一起给");
			if (taskId !== undefined) r.view.task(taskId);
			return messageView(r.view, await app.reassignMessage(r.ctx, r.params.id!, taskId === undefined ? { newTask: true, ...(project === undefined ? {} : { project }) } : { taskId }));
		}),
		route("POST", "/messages/:id/undo", {}, async (r) => messageView(r.view, await app.undoMessage(r.ctx, r.params.id!))),
		route("POST", "/tasks/:id/merge", { body: obj({ into: ID }) }, (r) => {
			r.view.task(r.body.into);
			return onTask(r, (id) => app.mergeTask(r.ctx, id, r.body.into));
		}),

		route("GET", "/tasks", {
			query: { project: opt(ID), state: opt(stateList), parent: opt(ID), kind: opt(oneOf(["task", "requirement"])), limit: opt(intText(1, 200)), before: opt(ID) },
		}, (r) => listTasks(app, r)),
		route("GET", "/tasks/:id", { query: { at: opt(str(40)) } }, (r) => {
			const task = r.view.task(r.params.id!);
			if (r.query.at !== undefined) return pastTask(app, r.view, task, r.query.at);
			app.observed(r.ctx, task.id);
			const children = readableChildren(r.view, task);
			return {
				task: r.view.publicTask(task), summary: r.view.summary(task),
				// 判据 id（c1…）跨草案复用，确认时靠它认出「看的是哪一版」
				...(task.draft ? { draftHash: hashOf(task.draft) } : {}),
				...(children.length > 0 ? { progress: progressOf(r.view, task.id, children), rollup: rollupOf(r.view, task, children) } : {}),
				children: children.map((c) => r.view.summary(c)),
			};
		}),
		route("GET", "/tasks/:id/events", { query: { from: opt(intText(1, Number.MAX_SAFE_INTEGER)) } }, (r) => {
			const task = r.view.task(r.params.id!);
			return { events: r.view.publicEvents(app.store.events(r.ctx, task.id, r.query.from)) };
		}),
		route("GET", "/tasks/:id/brief", {}, (r) => {
			const task = r.view.task(r.params.id!);
			const brief = app.tasks.brief(r.ctx, task.id, (id) => r.view.canRead(id));
			const waiting = r.view.publicTask(task).waitingOn?.reason;
			const latest = task.manifests.at(-1);
			// 只数条数，任务看得见就够了
			const forms = latest === undefined ? [] : app.memory.store.getManifest(r.ctx.tenantId, latest)?.manifest.items.map((i) => i.form) ?? [];
			const context = { full: forms.filter((f) => f === "full" || f === "summary_with_pointer").length, index: forms.filter((f) => f === "index").length, native: forms.filter((f) => f === "native").length };
			const safe = r.view.scrubFor(task, { ...brief, ...(waiting === undefined ? {} : { waiting }), ...(forms.length ? { context } : {}) });
			return { brief: safe, markdown: renderBrief(safe) };
		}),
		route("GET", "/tasks/:id/artifacts/:artifactId", {}, (r) => {
			const task = r.view.task(r.params.id!);
			return download(db, r.ctx.tenantId, attachment(r.view, task, r.params.artifactId!, (t) => t.artifacts), false);
		}),
		route("GET", "/tasks/:id/evidence/:evidenceId", {}, (r) => {
			const task = r.view.task(r.params.id!);
			const evidence = attachment(r.view, task, r.params.evidenceId!, (t) => t.evidence);
			return download(db, r.ctx.tenantId, evidence, evidence.kind === "screenshot");
		}),

		route("POST", "/tasks/:id/confirm", { body: CONFIRM }, (r) => onTask(r, (id) => {
			const { draftHash, ...input } = r.body;
			const task = r.view.task(id);
			// 已经确认过的不在这里拦：同键重发要拿到首次结果
			if (task.state === "clarifying" && task.draft) {
				if (draftHash !== undefined && draftHash !== hashOf(task.draft)) throw new TnaError("conflict", "草案已经更新，请按新草案确认");
				if (draftHash === undefined && input.criteria?.some((c) => c.id !== undefined)) invalid("draftHash", "沿用草案判据时必须提供");
			}
			return app.confirmContract(r.ctx, id, input);
		})),
		route("POST", "/tasks/:id/redraft", { body: obj({ goal: opt(TEXT), background: opt(str(32_000, 0)) }) }, async (r) => {
			r.view.task(r.params.id!);
			return { task: r.view.publicTask(await app.redraft(r.ctx, r.params.id!, r.body)) };
		}),
		command("cancel", REASON, (r, id) => app.cancel(r.ctx, id, r.body.reason)),
		command("retry", REASON, (r, id) => app.retry(r.ctx, id, r.body.reason)),
		command("takeover", undefined, (r, id) => app.takeOver(r.ctx, id)),
		command("submit", obj({ summary: TEXT }), (r, id) => app.submitManual(r.ctx, id, r.body.summary)),
		command("handoff", obj({ to: ID, note: str(4000, 0) }), (r, id) => app.handoff(r.ctx, id, r.body.to, r.body.note)),
		command("autonomy", obj({ level: oneOf(AUTONOMY), reason: TEXT }), (r, id) => app.setAutonomy(r.ctx, id, r.body.level, r.body.reason)),
		command("executor", obj({ executor: EXECUTOR, reason: TEXT }), (r, id) => app.setExecutor(r.ctx, id, r.body.executor, r.body.reason)),
		command("defects", obj({ description: TEXT }), (r, id) => app.reportDefect(r.ctx, id, r.body.description)),

		route("GET", "/inbox", {}, (r) => {
			const inbox = app.inbox(r.ctx);
			// 决定可以直接在收件箱里做：看到列表就算打开了那个任务
			for (const i of inbox.items) if (i.category === "decision" && r.view.canRead(i.taskId)) app.observed(r.ctx, i.taskId);
			const shape = (items: typeof inbox.items) => items.filter((i) => r.view.canRead(i.taskId)).map((i) =>
				r.view.scrubFor(r.view.task(i.taskId), { ...i, blocking: r.view.blocking(i.taskId) }));
			const budget = budgetAlert(r as ApiRequest);
			return {
				...(budget ? { budget } : {}),
				...inbox, items: shape(inbox.items), digest: shape(inbox.digest),
				// 练习里做不了的事：已经结束，不算在等人，但收件箱里要说一声
				...(practice ? { practiceOnly: app.store.list(r.ctx, { states: ["cancelled"] }).filter((t) => t.practiceOnly && r.view.canRead(t.id)).map((t) => ({ taskId: t.id, goal: r.view.publicTask(t).intent.goal })) } : {}),
				groups: inbox.groups.map((g) => ({ ...g, taskIds: g.taskIds.filter((id) => r.view.canRead(id)) })).filter((g) => g.taskIds.length > 1),
			};
		}),
		route("POST", "/decisions/:taskId/:requestId/resolve", { body: obj({ option: int(0, 31), note: OPT_TEXT }) }, (r) => {
			r.view.task(r.params.taskId!);
			return { task: r.view.publicTask(app.resolveDecision(r.ctx, r.params.taskId!, r.params.requestId!, r.body.option, r.body.note)) };
		}),
		route("GET", "/tasks/:id/card", {}, (r) => {
			const task = r.view.task(r.params.id!);
			// 聚合卡含子任务内容，有一个看不见就整张不给
			if (task.relations.children.some((id) => !r.view.canRead(id))) throw new TnaError("forbidden", "含有你无权查看的子任务，无法显示聚合审阅卡");
			const { card, version } = app.card(r.ctx, task.id);
			return { card: r.view.scrubFor(task, card), version };
		}),
		route("POST", "/tasks/:id/accept", { body: obj({ expectedVersion: VERSION, inspected: INSPECTED, attentionMs: opt(MS) }) }, (r) => {
			r.view.task(r.params.id!);
			const out = app.accept(r.ctx, r.params.id!, r.body);
			return { ...out, task: r.view.publicTask(out.task) };
		}),
		command("request-changes", obj({ expectedVersion: VERSION, summary: TEXT, commentIds: opt(arr(ID, 100)), cause: opt(CAUSE), theme: opt(str(200)), attentionMs: opt(MS) }),
			(r, id) => app.requestChanges(r.ctx, id, r.body)),
		route("POST", "/tasks/:id/findings/dismiss", { body: obj({ expectedVersion: VERSION, evidenceId: ID, reason: TEXT }) }, (r) => {
			const task = r.view.task(r.params.id!);
			// 父任务卡上的意见可能出自子任务：和看卡片一样，有看不见的就不让动
			if (task.relations.children.some((id) => !r.view.canRead(id))) throw new TnaError("forbidden", "含有你无权查看的子任务，无法显示聚合审阅卡");
			return onTask(r, (id) => app.dismissFinding(r.ctx, id, r.body));
		}),
		route("POST", "/tasks/:id/steps/:stepId/flag", {}, (r) => {
			const task = r.view.task(r.params.id!);
			if (task.relations.children.some((id) => !r.view.canRead(id))) throw new TnaError("forbidden", "含有你无权查看的子任务，无法显示聚合审阅卡");
			return onTask(r, (id) => app.flagStep(r.ctx, id, r.params.stepId!));
		}),
		route("POST", "/projects/:id/step-filter", { body: obj({ on: bool }) }, (r) => {
			if (!r.view.projectIds.has(r.params.id!)) throw notFound();
			return app.setStepFilter(r.ctx, r.params.id!, r.body.on);
		}),
		command("reject", obj({ expectedVersion: VERSION, reason: TEXT, attentionMs: opt(MS) }), (r, id) => app.reject(r.ctx, id, r.body)),
		route("POST", "/tasks/:id/comments", {
			body: obj({
				text: TEXT, cause: opt(CAUSE),
				anchor: opt(obj({
					artifactId: ID, path: opt(str(1024)), line: opt(int(0, 1e9)), selector: opt(str(1024)), quote: opt(str(4000, 0)),
					region: opt(REGION), viewport: opt(obj({ width: int(1, 10_000), height: int(1, 10_000) })),
				})),
			}),
		}, (r) => {
			r.view.task(r.params.id!);
			const out = app.comment(r.ctx, r.params.id!, r.body);
			return { task: r.view.publicTask(out.task), commentId: out.commentId };
		}),
		route("POST", "/tasks/:id/comments/:commentId/withdraw", {}, (r) => onTask(r, (id) => {
			const task = r.view.task(id);
			// 父任务的卡片带着子任务的评论；看不见的子任务上的评论按不存在处理
			const commentId = r.params.commentId!;
			if (![task, ...readableChildren(r.view, task)].some((t) => t.comments.some((c) => c.id === commentId))) throw notFound();
			return app.withdrawComment(r.ctx, id, commentId);
		})),
		// 推送可能很慢：不让请求陪着等，结果从收件箱和事件流得知
		route("POST", "/tasks/:id/delivery/retry", { body: obj({ repo: opt(ID) }) }, async (r) => {
			const id = r.params.id!;
			r.view.task(id);
			const pending = await stillRunning(app.retryDelivery(r.ctx, id, r.body.repo), slowMs);
			return { task: r.view.publicTask(r.view.task(id)), pending };
		}),
		command("delivery/abandon", obj({ repo: ID, reason: TEXT }), (r, id) => app.abandonDelivery(r.ctx, id, r.body.repo, r.body.reason)),
		route("POST", "/batch/accept", { body: obj({ items: arr(obj({ taskId: ID, expectedVersion: VERSION, inspected: INSPECTED }), 100) }) }, (r) => ({
			results: r.body.items.map(({ taskId, ...input }) => {
				try {
					r.view.task(taskId);
					const { card } = app.card(r.ctx, taskId);
					if (card.risk === "R3") throw new TnaError("forbidden", "R3 任务不能批量接受");
					if (card.sampled) throw new TnaError("forbidden", "抽中复核的任务不能批量接受，请单独审阅");
					const ctx = r.ctx.idempotencyKey === undefined ? r.ctx : { ...r.ctx, idempotencyKey: `${r.ctx.idempotencyKey}:${taskId}` };
					const out = app.accept(ctx, taskId, input);
					if (out.confirmed < out.required) throw new TnaError("forbidden", "还需要再次确认，请单独审阅");
					return { taskId, ok: true };
				} catch (err) {
					// 逐条生效：领域错误记在本条上，其余继续
					if (!(err instanceof TnaError)) throw err;
					return { taskId, ok: false, error: { code: err.code, message: err.code === "not_found" ? notFound().message : err.message } };
				}
			}),
		})),
		route("POST", "/attention", { body: obj({ taskId: ID, surface: SURFACE, ms: MS }) }, (r) => {
			r.view.task(r.body.taskId);
			app.recordAttention(r.ctx, r.body.taskId, r.body.surface, r.body.ms);
			return {};
		}),
	];
}

export function sessionRoutes(login: (r: ApiRequest) => string, logout: (r: ApiRequest) => string, logoutUrl: (r: ApiRequest) => string | undefined = () => undefined, grantCli: (r: ApiRequest, challenge: string) => string = () => ""): Route[] {
	const withCookie = (cookie: string, body: object = {}) => new Reply((res) => sendJson(res, 200, body, { "set-cookie": cookie }));
	return [
		route("POST", "/session", {}, (r) => withCookie(login(r as ApiRequest))),
		route("POST", "/session/cli", { body: obj({ challenge: str(43, 43) }) }, (r) => ({ code: grantCli(r as ApiRequest, r.body.challenge) })),
		route("DELETE", "/session", {}, (r) => {
			// 先取地址：登出之后就不知道是不是从 IdP 登进来的了
			const url = logoutUrl(r as ApiRequest);
			return withCookie(logout(r as ApiRequest), url === undefined ? {} : { logoutUrl: url });
		}),
	];
}

