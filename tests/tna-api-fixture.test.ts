/** tna-api-* 测试共用的夹具：真实 store / memory / autonomy + 一个记录调用的编排器替身。本文件没有用例。 */
import { mkdtempSync, mkdirSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { request } from "node:http";
import { createTnaServer, type AuthConfig, type TnaAppPort, type TnaServer, type TnaServerOptions } from "../src/tna/api/server.ts";
import { AuthError, type Authenticator } from "../src/gateway/auth.ts";
import { TnaDb, TnaError } from "../src/tna/db.ts";
import { MemoryService } from "../src/tna/memory/service.ts";
import type { ProjectConfig, TenantConfig } from "../src/tna/orchestrator/commands.ts";
import { AutonomyService } from "../src/tna/review/autonomy.ts";
import { buildCard } from "../src/tna/review/card.ts";
import { FocusStore } from "../src/tna/review/focus.ts";
import { PaceMonitor } from "../src/tna/review/pace.ts";
import { TaskService } from "../src/tna/task/service.ts";
import { TaskStore } from "../src/tna/task/store.ts";
import { TraceStore } from "../src/tna/trace/store.ts";
import type { Ctx, RiskLevel, Task, TaskEventBody } from "../src/tna/types.ts";

const project = (id: string, name: string, owners: string[], members: string[], repos: string[], maxAutonomy: ProjectConfig["maxAutonomy"] = "L4"): ProjectConfig => ({
	id, name, owners, members, aliases: [], taskTypes: ["bug-fix"], maxAutonomy,
	defaults: { budget: { timeMin: 60, costUsd: 5, interrupts: 3 }, autonomy: "L2" },
	repos: repos.map((r) => ({ id: r, name: r, checks: [{ id: "test", label: "单元测试", command: "npm test --secret-command" }] })),
});

export const TENANTS: TenantConfig[] = [
	{
		id: "t1", admins: ["root"], projects: [
			project("alpha", "Alpha", ["alice"], ["alice", "bob"], ["web", "lib"]),
			project("vaultproj", "SECRET project", ["carol"], ["carol"], ["vault", "lib"], "L2"),
		],
	},
	{ id: "t2", admins: ["zed"], projects: [project("other", "Other", ["mallory"], ["mallory"], ["misc"])] },
];

export const HUMAN = (actor: string, tenantId = "t1"): Ctx => ({ tenantId, actor: { kind: "human", id: actor } });
export const SYSTEM = (tenantId = "t1"): Ctx => ({ tenantId, actor: { kind: "system", id: "orchestrator" } });

export interface Call { name: string; ctx?: Ctx; args: unknown[] }

export function makeApp(db: TnaDb) {
	const store = new TaskStore(db);
	const tasks = new TaskService(store, db);
	const tenant = (id: string) => TENANTS.find((t) => t.id === id);
	const projectOf = (tenantId: string, id: string) => tenant(tenantId)?.projects.find((p) => p.id === id);
	const memory = new MemoryService(db, {
		authority: {
			isAdmin: (t, a) => tenant(t)?.admins.includes(a) ?? false,
			isProjectOwner: (t, p, a) => projectOf(t, p)?.owners.includes(a) ?? false,
			isProjectMember: (t, p, a) => projectOf(t, p)?.members.includes(a) ?? false,
		},
	});
	const autonomy = new AutonomyService(db);
	const pace = new PaceMonitor(db);
	const calls: Call[] = [];
	const messages = new Map<string, string>();

	const readableTask = (ctx: Ctx, id: string): Task => {
		const t = store.find(ctx, id);
		if (!t || !projectOf(ctx.tenantId, t.project)?.members.includes(ctx.actor.id)) throw new TnaError("not_found", `没有任务 ${id}`);
		return t;
	};
	const log = (name: string, ctx: Ctx, ...args: unknown[]) => { calls.push({ name, ctx, args }); };
	const onTask = (name: string) => (ctx: Ctx, id: string, ...args: unknown[]): Task => {
		const task = readableTask(ctx, id);
		log(name, ctx, id, ...args);
		return task;
	};

	const app: TnaAppPort = {
		tasks, store, memory, autonomy, pace, trace: new TraceStore(db), focus: new FocusStore(db), interruptLimit: 10,
		confirmMemory: (ctx, id) => ({ memory: memory.confirm(ctx, id).entry, rerun: false }),
		writeMemory: (ctx, input) => ({ memory: memory.write(ctx, input).entry, rerun: false }),
		async start() {}, async stop() {}, async idle() {},
		slots: () => ({ used: 1, total: 8 }),
		sessionMemory: () => ({}),
		projects: (ctx) => tenant(ctx.tenantId)?.projects.filter((p) => p.members.includes(ctx.actor.id)) ?? [],
		isAdmin: (ctx) => tenant(ctx.tenantId)?.admins.includes(ctx.actor.id) ?? false,
		isProjectOwner: (ctx, p) => projectOf(ctx.tenantId, p)?.owners.includes(ctx.actor.id) ?? false,
		readableTask,
		async postMessage(ctx, input) {
			log("postMessage", ctx, input);
			const messageId = `msg_${calls.length}`;
			if (input.taskId) messages.set(messageId, input.taskId);
			return {
				messageId, action: input.taskId ? "attached" : "ask", reason: "测试", ...(input.taskId ? { taskId: input.taskId } : {}),
				options: store.list(ctx).map((t) => ({ taskId: t.id, title: t.title, confidence: 0.5, reason: "相似" })),
			};
		},
		async reassignMessage(ctx, messageId, to) {
			const taskId = messages.get(messageId);
			if (!taskId) throw new TnaError("not_found", "没有这条消息");
			readableTask(ctx, taskId);
			log("reassignMessage", ctx, messageId, to);
			return { messageId, action: "attached", reason: "改归", taskId: "taskId" in to ? to.taskId : taskId };
		},
		async undoMessage(ctx, messageId) {
			const taskId = messages.get(messageId);
			if (!taskId) throw new TnaError("not_found", "没有这条消息");
			readableTask(ctx, taskId);
			log("undoMessage", ctx, messageId);
			return { messageId, action: "undone", reason: "已撤销" };
		},
		mergeTask: (ctx, id, into) => { onTask("mergeTask")(ctx, id, into); return readableTask(ctx, into); },
		async trigger(tenantId, input) {
			log("trigger", SYSTEM(tenantId), input);
			return store.create({ ...SYSTEM(tenantId), idempotencyKey: `${input.source}:${input.deliveryId}` }, {
				kind: "task", taskType: input.taskType ?? "bug-fix", project: input.project, title: input.title,
				intent: { goal: input.title, utteranceRefs: [] }, ownership: { delegator: "alice", reviewers: ["alice"], executor: "agent:m", watchers: [] },
			});
		},
		redraft: async (ctx, id, input) => onTask("redraft")(ctx, id, input),
		confirmContract: (ctx, id, input) => onTask("confirmContract")(ctx, id, input),
		cancel: (ctx, id, reason) => onTask("cancel")(ctx, id, reason),
		retry: (ctx, id, reason) => onTask("retry")(ctx, id, reason),
		takeOver: (ctx, id) => onTask("takeOver")(ctx, id),
		submitManual: (ctx, id, summary) => onTask("submitManual")(ctx, id, summary),
		handoff: (ctx, id, to, note) => onTask("handoff")(ctx, id, to, note),
		setExecutor: (ctx, id, executor, reason) => onTask("setExecutor")(ctx, id, executor, reason),
		agents: () => [],
		setAutonomy: (ctx, id, level, reason) => onTask("setAutonomy")(ctx, id, level, reason),
		reportDefect: (ctx, id, d) => onTask("reportDefect")(ctx, id, d),
		inbox: (ctx) => {
			// 故意不按项目过滤：API 层必须自己再过一遍
			const items = store.list(ctx).map((t) => ({
				id: `review:${t.id}`, category: "review" as const, taskId: t.id, title: t.title, project: t.project, blocking: 99, score: 1, ask: "审阅", since: 1, digestible: false,
			}));
			return { items, digest: [], groups: [{ taskType: "bug-fix", project: "alpha", taskIds: items.map((i) => i.taskId) }], interruptsToday: 0, interruptLimit: 5 };
		},
		resolveDecision: (ctx, id, requestId, option, note) => onTask("resolveDecision")(ctx, id, requestId, option, note),
		card: (ctx, id) => {
			const task = readableTask(ctx, id);
			return { card: buildCard({ task, children: task.relations.children.map((c) => store.get(ctx, c)) }), version: task.version };
		},
		accept: (ctx, id, input) => {
			const task = onTask("accept")(ctx, id, input);
			if (input.expectedVersion !== task.version) throw new TnaError("conflict", "任务已被更新，请刷新后重试");
			return { task, confirmed: 1, required: task.risk?.level === "R3" ? 2 : 1 };
		},
		requestChanges: (ctx, id, input) => onTask("requestChanges")(ctx, id, input),
		reject: (ctx, id, input) => onTask("reject")(ctx, id, input),
		comment: (ctx, id, input) => ({ task: onTask("comment")(ctx, id, input), commentId: "c1" }),
		recordAttention: (ctx, id, surface, ms) => { onTask("recordAttention")(ctx, id, surface, ms); },
		observed: () => {},
		dismissFinding: onTask("dismissFinding"),
		flagStep: onTask("flagStep"),
		setStepFilter: (ctx, id, on) => { log("setStepFilter", ctx, id, on); return { on }; },
		withdrawComment: (ctx, id, commentId) => onTask("withdrawComment")(ctx, id, commentId),
		retryDelivery: async (ctx, id, repo) => onTask("retryDelivery")(ctx, id, repo),
		abandonDelivery: (ctx, id, repo, reason) => onTask("abandonDelivery")(ctx, id, repo, reason),
		spotCheck: (ctx, id, pass, note) => onTask("spotCheck")(ctx, id, pass, note),
		correctMemory: (ctx, id, content) => {
			log("correctMemory", ctx, id, content);
			const out = memory.correct(ctx, id, content);
			return { memory: out.entry, ...(out.superseded ? { superseded: out.superseded } : {}), rerun: true };
		},
		staleMemory: (ctx, id, replacementId) => {
			log("staleMemory", ctx, id, replacementId);
			return { memory: memory.markStale(ctx, id, replacementId), rerun: false };
		},
		recallMemory: (ctx, memoryId) => { log("recallMemory", ctx, memoryId); return {}; },
		recall: (ctx, recallId) => { throw new TnaError("not_found", `没有追回记录 ${recallId}`); },
		actRecall: (ctx, recallId) => { throw new TnaError("not_found", `没有追回记录 ${recallId}`); },
		removeFromManifest: (ctx, manifestId, memoryId) => {
			log("removeFromManifest", ctx, manifestId, memoryId);
			memory.removeForTask(ctx, manifestId, memoryId);
			return { rerun: true };
		},
		resolveProposal: (ctx, id, confirm) => {
			log("resolveProposal", ctx, id, confirm);
			return confirm ? autonomy.confirm(ctx, id) : autonomy.dismiss(ctx, id);
		},
	};
	return { app, calls, messages };
}

export type Fake = ReturnType<typeof makeApp>;

export function createTask(app: TnaAppPort, actor: string, projectId: string, title: string, extra: { parent?: string; dependsOn?: string[]; kind?: Task["kind"]; tenantId?: string } = {}): Task {
	return app.store.create(HUMAN(actor, extra.tenantId), {
		kind: extra.kind ?? "task", taskType: "bug-fix", project: projectId, title, intent: { goal: title, utteranceRefs: [] },
		ownership: { delegator: actor, reviewers: [actor], executor: "agent:m", watchers: [] },
		...(extra.parent ? { parent: extra.parent } : {}), ...(extra.dependsOn ? { dependsOn: extra.dependsOn } : {}),
	});
}

export const contract = (autonomy: "L2" | "L4" = "L2") => ({
	contract: {
		criteria: [{ id: "c1", text: "测试通过", check: "human" as const, status: "pending" as const, evidenceRefs: [] }],
		constraints: [], budget: { timeMin: 60, costUsd: 5, interrupts: 3 }, autonomy,
	},
	scope: { resources: [{ kind: "repo" as const, id: "web", access: "write" as const }], memoryNamespaces: [], effects: [], credentialTtlMin: 30 },
});

/** 起草并确认契约 */
export function confirmed(app: TnaAppPort, taskId: string, tenantId?: string): void {
	const owner = app.store.get(SYSTEM(tenantId), taskId).ownership.delegator;
	app.store.append(SYSTEM(tenantId), taskId, [{ type: "contract.drafted", draft: { ...contract(), subtasks: [], origin: { kind: "template" }, openQuestions: [] } }]);
	app.store.append(HUMAN(owner, tenantId), taskId, [{ type: "contract.confirmed", ...contract(), subtasks: [] }]);
}

/** 一路推到待审阅 */
export function toReview(app: TnaAppPort, taskId: string, opts: { risk?: RiskLevel; manifestId?: string; tenantId?: string; extra?: TaskEventBody[] } = {}): Task {
	const owner = app.store.get(SYSTEM(opts.tenantId), taskId).ownership.delegator;
	confirmed(app, taskId, opts.tenantId);
	const system = SYSTEM(opts.tenantId);
	app.store.append(system, taskId, [{ type: "run.started", runId: "run1", manifestId: opts.manifestId ?? "ctx_none", model: "m", reason: "first" }]);
	if (opts.extra) app.store.append(system, taskId, opts.extra);
	return app.store.append(system, taskId, [
		{ type: "work.submitted", runId: "run1", changeGroups: [], notes: { tradeoffs: [], rejectedOptions: [], uncertainties: [] } },
		{ type: "risk.assessed", risk: { level: opts.risk ?? "R1", reasons: [], sensitiveSurfaces: [], irreversible: [], unverified: [], novelty: [], engineVersion: "1" } },
		{ type: "review.ready" },
	]);
}

export const authenticator: Authenticator = {
	async authenticate(token) {
		const [name, group, ttl] = token.split(":");
		if (!name || !group) throw new AuthError("bad token");
		return { id: name, issuer: "test", subject: name, groups: [group], expiresAt: Date.now() + Number(ttl ?? 3_600_000) };
	},
};

export const ORIGIN = "https://tna.example";
export const PRODUCTION: AuthConfig = { mode: "production", authenticator, tenantOf: (p) => (["t1", "t2"].includes(p.groups[0]!) ? p.groups[0] : undefined) };
export const DEMO: AuthConfig = { mode: "demo", token: "demo-shared-token", tenantId: "t1" };

export interface Harness extends Fake {
	db: TnaDb;
	server: TnaServer;
	base: string;
	webRoot: string;
	logs: string[];
	/** production 下以某人身份请求 /api/v1 */
	call: (actor: string | undefined, method: string, path: string, body?: unknown, init?: { tenant?: string; headers?: Record<string, string>; raw?: string }) => Promise<{ status: number; body: any; text: string; headers: Headers }>;
	close: () => Promise<void>;
}

export async function harness(options: Partial<TnaServerOptions> = {}, clock?: { now(): number }): Promise<Harness> {
	const db = new TnaDb(":memory:", clock ? { clock } : {});
	const fake = makeApp(db);
	const webRoot = mkdtempSync(join(tmpdir(), "tna-web-"));
	writeFileSync(join(webRoot, "index.html"), "<!doctype html><title>tna</title>");
	writeFileSync(join(webRoot, "app.js"), "export {};");
	writeFileSync(join(webRoot, "api.d.ts"), "export {};");
	writeFileSync(join(webRoot, ".env"), "x=1");
	mkdirSync(join(webRoot, "views"));
	writeFileSync(join(webRoot, "views", "inbox.js"), "export {};");
	const logs: string[] = [];
	const server = createTnaServer({
		app: fake.app, db, auth: PRODUCTION, tenants: TENANTS, webRoot, allowedOrigins: [ORIGIN], log: (l) => logs.push(l), ...options,
	});
	await server.listen();
	const base = `http://127.0.0.1:${server.port}`;
	const call: Harness["call"] = async (actor, method, path, body, init = {}) => {
		const payload = init.raw ?? (body === undefined ? undefined : JSON.stringify(body));
		const res = await fetch(`${base}/api/v1${path}`, {
			method,
			headers: {
				...(actor === undefined ? {} : { authorization: `Bearer ${actor}:${init.tenant ?? "t1"}` }),
				...(payload === undefined ? {} : { "content-type": "application/json" }),
				...init.headers,
			},
			...(payload === undefined ? {} : { body: payload }),
		});
		const text = await res.text();
		let parsed: unknown;
		try { parsed = JSON.parse(text); } catch { parsed = undefined; }
		return { status: res.status, body: parsed, text, headers: res.headers };
	};
	return { ...fake, db, server, base, webRoot, logs, call, async close() { await server.close(); db.close(); rmSync(webRoot, { recursive: true, force: true }); } };
}

/** fetch 不让改 Host，这里用裸请求 */
export function rawRequest(port: number, options: { method?: string; path: string; headers?: Record<string, string>; body?: string }): Promise<{ status: number; body: string; headers: Record<string, string | string[] | undefined> }> {
	return new Promise((resolve, reject) => {
		const req = request({ host: "127.0.0.1", port, method: options.method ?? "GET", path: options.path, headers: options.headers }, (res) => {
			let body = "";
			res.on("data", (c) => (body += c));
			res.on("end", () => resolve({ status: res.statusCode!, body, headers: res.headers }));
		});
		req.on("error", reject);
		req.end(options.body);
	});
}
