/**
 * 集成的总装：代码托管、需求工具、外部触发。只做一件事 —— 把「到点该做的」取出来做掉。
 * 所有待办都在库里，进程随时可以停；重启后从库里接着做。
 */
import { TnaError } from "../db.ts";
import type { TnaApp } from "../orchestrator/app.ts";
import { type Core, errorText } from "../orchestrator/context.ts";
import type { Ctx, Task, TaskEventType } from "../types.ts";
import type { GitHubTarget, IntegrationsConfig, RepoIntegration, RequirementConfig } from "./config.ts";
import { connectionOf, type DeliveryDeps, pollPull, publish, recordPull } from "./delivery.ts";
import type { HookEvent, Incident } from "./events.ts";
import { GitHub } from "./github.ts";
import { RemoteError } from "./http.ts";
import { applyIncident, applyIssue } from "./intake.ts";
import { commentMarker, stageOf, statusComment } from "./pull-request.ts";
import { abandonRelease, advance, confirmRelease, recheckRelease, refreshAttention, releaseInbox, resolveRelease } from "./release.ts";
import { createSource, type RequirementSource } from "./requirement-source.ts";
import { backoff, type InboundRow, IntegrationStore, type LinkRow } from "./store.ts";

export interface HookBinding { name: string; kind: string; tenantId: string; project: string }

export interface Connection {
	id: string;
	kind: "delivery" | "requirement" | "hook";
	provider: "github" | "linear" | "alertmanager" | "sentry" | "generic";
	project: string;
	name: string;
	status: "ok" | "error" | "waiting";
	lastAt: number | null;
	error?: string;
	errorAt?: number;
	/** 关联着多少任务 */
	linked?: number;
	/** 没同步成功的：点进去能看到是哪个任务 */
	problems: { taskId?: string; label: string; error: string }[];
}

export interface IntegrationsOptions {
	config: IntegrationsConfig;
	hooks?: HookBinding[];
	/** 多久看一次有没有到点的 */
	tickMs?: number;
	/** PR 状态的最短轮询间隔 */
	pollMs?: number;
}

/** 会改变外部看到的状态的事件；其余（用量、进度……）太密，不触发回写 */
const VISIBLE = new Set<TaskEventType>([
	"contract.drafted", "contract.confirmed", "run.started", "decision.requested", "decision.resolved", "waiting.entered", "waiting.left", "work.submitted", "self_check.failed", "review.ready",
	"changes.requested", "task.accepted", "task.cancelled", "task.failed", "task.retried", "task.taken_over", "pull_request.updated", "release.recorded",
]);
const ADVANCING = new Set<TaskEventType>(["task.accepted", "delivery.recorded", "pull_request.updated", "decision.recorded"]);

export class Integrations {
	readonly #core: Core;
	readonly #store: IntegrationStore;
	readonly #config: IntegrationsConfig;
	readonly #hooks: HookBinding[];
	readonly #abort = new AbortController();
	readonly #deps: DeliveryDeps;
	readonly #sources = new Map<string, RequirementSource>();
	readonly #tickMs: number;
	#timer: NodeJS.Timeout | undefined;
	#started = false;

	constructor(app: TnaApp, options: IntegrationsOptions) {
		const core = app.core;
		this.#core = core;
		this.#store = new IntegrationStore(core.settings.db);
		this.#config = options.config;
		this.#hooks = options.hooks ?? [];
		this.#tickMs = options.tickMs ?? 5_000;
		const net = { signal: this.#abort.signal, now: () => core.now() };
		const clients = new Map<GitHubTarget, GitHub>();
		this.#deps = {
			core, store: this.#store, signal: this.#abort.signal, publicUrl: options.config.publicUrl, pollMs: options.pollMs ?? 60_000,
			github: (target) => {
				let c = clients.get(target);
				if (!c) clients.set(target, c = new GitHub(target, net));
				return c;
			},
			repo: (tenantId, repo) => options.config.repos.find((r) => r.tenantId === tenantId && r.repo === repo),
		};
		for (const r of options.config.requirements) this.#sources.set(`${r.tenantId}\0${r.id}`, createSource(r, net));
		core.publisher = (tenantId, repo) => {
			const cfg = this.#deps.repo(tenantId, repo);
			return cfg?.github && ((task, commit, submission, upstream) => publish(this.#deps, cfg as RepoIntegration & { github: GitHubTarget }, task, commit, submission, upstream));
		};
		core.inboxExtras = (ctx, mine) => releaseInbox(this.#deps, ctx, mine);
		core.store.subscribe((e) => {
			if (core.stopped) return;
			const { tenantId, taskId, body } = e;
			const task = core.store.find(core.sys(tenantId), taskId);
			if (!task) return;
			if (VISIBLE.has(body.type)) this.#store.touch(tenantId, [taskId, ...(task.relations.parent ? [task.relations.parent] : [])]);
			// 叠在它上面的 PR 该改到目标分支了，不等下一次例行查看
			if (body.type === "pull_request.updated" && body.pullRequest.state === "merged" && task.relations.parent) {
				const { repo } = body.pullRequest;
				for (const id of core.store.get(core.sys(tenantId), task.relations.parent).relations.children) {
					if (core.store.get(core.sys(tenantId), id).pullRequests?.some((p) => p.repo === repo && p.stackedOn === `tna/${taskId}`)) this.#store.wakePull({ tenant_id: tenantId, task_id: id, repo });
				}
			}
			if (body.type === "pull_request.updated" || body.type.startsWith("release.")) refreshAttention(this.#deps, task);
			if (this.#started && ADVANCING.has(body.type)) this.#advance(tenantId, taskId);
		});
	}

	/** 在编排器启动之后调用 */
	start(): void {
		if (this.#started) return;
		this.#started = true;
		// 崩溃可能发生在验收、合并与发布之间的任何一步
		for (const tenantId of new Set(this.#config.repos.map((r) => r.tenantId))) {
			for (const task of this.#core.store.list(this.#core.sys(tenantId), { states: ["accepted"], parent: null })) this.#advance(tenantId, task.id);
		}
		// 事件提交了、标记还没打上就崩溃的，靠这一遍补上；内容没变的不会发请求
		this.#store.touchAll();
		this.#timer = setInterval(() => this.tick(), this.#tickMs);
		this.#timer.unref();
		this.tick();
	}
	/** 紧跟在 app.stop() 之后调用（不必等它结束）：在途请求立即中断，留待下次对账 */
	stop(): void {
		clearInterval(this.#timer);
		this.#started = false;
		this.#abort.abort();
	}

	#advance(tenantId: string, taskId: string): void {
		try {
			advance(this.#deps, tenantId, taskId);
		} catch (err) {
			console.error(`[tna] 推进任务 ${taskId} 的发布失败`, errorText(err));
		}
	}

	/** 先让出一拍再开工：core.job 在登记之前就会跑同步的那一段，里面再触发 tick 会重入 */
	#job(key: string, work: () => Promise<void>): Promise<void> {
		return this.#core.job(key, async () => {
			await undefined;
			if (!this.#core.stopped) await work();
		});
	}

	/** 取出所有到点的工作；同一件事同时只跑一份 */
	tick(): void {
		const core = this.#core;
		if (!this.#started || core.stopped) return;
		try {
			// 来稿有先后，逐个来
			if (this.#store.dueInbound().length) void this.#job("integrations-inbound", () => this.#drainInbound());
			for (const row of this.#store.duePulls()) void this.#job(`pull\0${row.tenant_id}\0${row.task_id}\0${row.repo}`, async () => {
				await pollPull(this.#deps, row);
				// 合并、上线这类变化马上写回需求工具，不等下一次例行查看
				this.tick();
			});
			for (const source of this.#sources.values()) {
				if (this.#store.state(source.config.tenantId, source.config.id).next_at <= core.now()) void this.#job(`source\0${source.config.tenantId}\0${source.config.id}`, () => this.#poll(source));
			}
			for (const link of this.#store.dueLinks()) void this.#job(`link\0${link.tenant_id}\0${link.source}\0${link.key}`, () => this.#push(link));
		} catch (err) {
			console.error("[tna] 集成轮询失败", errorText(err));
		}
	}

	// ───────────────────────────── 来稿 ─────────────────────────────

	/** 签名已经验过。落库即可应答，处理在后台 */
	receive(hook: HookBinding, deliveryId: string, events: HookEvent[]): { duplicate: boolean } {
		const fresh = this.#store.receive(hook.tenantId, hook.name, deliveryId, hook.project, events);
		if (fresh) queueMicrotask(() => this.tick());
		return { duplicate: !fresh };
	}

	async #drainInbound(): Promise<void> {
		for (let rows = this.#store.dueInbound(); rows.length && !this.#core.stopped; rows = this.#store.dueInbound()) {
			for (const row of rows) {
				if (this.#core.stopped) return;
				try {
					await this.#apply(row, JSON.parse(row.event) as HookEvent);
					if (!this.#core.stopped) this.#store.settleInbound(row);
				} catch (err) {
					if (this.#core.stopped) return;
					console.error(`[tna] 处理来自 ${row.source} 的事件失败`, errorText(err));
					this.#store.settleInbound(row, { message: errorText(err).slice(0, 300), cause: err });
				}
			}
		}
	}

	async #apply(row: InboundRow, event: HookEvent): Promise<void> {
		const core = this.#core;
		const at = { tenantId: row.tenant_id, source: row.source, project: row.project };
		const repos = (name: string) => this.#config.repos.filter((r) => r.tenantId === at.tenantId && r.project === at.project && r.github?.repo.toLowerCase() === name.toLowerCase());
		switch (event.type) {
			case "incident": return applyIncident(core, this.#store, at, await this.#withJobs(event, repos(event.ci?.repo ?? "")[0]));
			case "issue": {
				const cfg = this.#requirement(at.tenantId, at.project, event.provider, event.scope);
				if (cfg) applyIssue(core, this.#store, cfg, { ...event.issue, tagged: event.labels.includes(cfg.label) });
				return;
			}
			case "pull":
				for (const r of repos(event.githubRepo)) {
					const tracked = this.#store.pull(at.tenantId, r.repo, event.pull.number);
					if (!tracked) continue;
					const checks = core.store.get(core.sys(at.tenantId), tracked.task_id).pullRequests?.find((p) => p.repo === r.repo)?.checks;
					recordPull(core, at.tenantId, tracked.task_id, { ...event.pull, repo: r.repo, ...(checks ? { checks } : {}) });
					this.#store.wakePull(tracked);
				}
				this.tick();
				return;
			case "checks":
				for (const r of repos(event.githubRepo)) {
					for (const p of this.#store.openPulls(at.tenantId, r.repo)) {
						if (core.store.get(core.sys(at.tenantId), p.task_id).pullRequests?.some((x) => x.repo === r.repo && x.head === event.sha)) this.#store.wakePull(p);
					}
				}
				this.tick();
		}
	}

	#requirement(tenantId: string, project: string, provider: string, scope: string): RequirementConfig | undefined {
		return this.#config.requirements.find((r) => r.tenantId === tenantId && r.project === project && r.provider === provider && r.scope.toLowerCase() === scope.toLowerCase());
	}

	/** webhook 里没有失败的 job 名，回 GitHub 查。查不到就如实写，任务照建 */
	async #withJobs(incident: Incident, repo: RepoIntegration | undefined): Promise<Incident> {
		const { ci } = incident;
		if (!ci || incident.status !== "open") return incident;
		const line = (jobs: { name: string; url: string }[]) => (jobs.length ? `失败的 job：\n${jobs.slice(0, 20).map((j) => `- ${j.name} ${j.url}`).join("\n")}` : "没有取到失败的 job 名");
		let jobs = "没有配置这个仓库的 GitHub 令牌，取不到失败的 job 名";
		if (repo?.github) {
			const api = this.#deps.github(repo.github);
			try {
				jobs = line(ci.run === undefined ? await api.failedRuns(ci.suite!) : await api.failedJobs(ci.run));
			} catch (err) {
				jobs = `没有取到失败的 job 名（${errorText(err)}）`;
			}
		}
		return { ...incident, body: `${incident.body}\n${jobs}` };
	}

	// ───────────────────────────── 需求 ─────────────────────────────

	async #poll(source: RequirementSource): Promise<void> {
		const { tenantId, id, pollMs } = source.config;
		const core = this.#core;
		const { cursor, attempts } = this.#store.state(tenantId, id);
		const began = core.now();
		try {
			const items = await source.changed(cursor ?? undefined);
			if (core.stopped) return;
			let latest = cursor ? Date.parse(cursor) : 0;
			for (const item of [...items].sort((a, b) => a.updatedAt - b.updatedAt)) {
				applyIssue(core, this.#store, source.config, item);
				latest = Math.max(latest, item.updatedAt);
			}
			this.#store.ok(tenantId, id, { cursor: new Date(latest || began).toISOString(), nextAt: core.now() + pollMs });
		} catch (err) {
			if (!core.stopped) this.#store.failed(tenantId, id, errorText(err).slice(0, 300), backoff(err, attempts, core.now()));
		}
	}

	#snapshot(task: Task): { stage: ReturnType<typeof stageOf>; body: string } {
		const children = task.relations.children.map((c) => this.#core.store.get(this.#core.sys(task.tenantId), c));
		return { stage: stageOf(task), body: statusComment(task, children, this.#config.publicUrl) };
	}

	/** 回写：只有一条评论，就地更新；内容没变就不发请求 */
	async #push(link: LinkRow): Promise<void> {
		const core = this.#core;
		const source = this.#sources.get(`${link.tenant_id}\0${link.source}`);
		const task = core.store.find(core.sys(link.tenant_id), link.task_id);
		this.#store.claimLink(link);
		if (!source || !task) return;
		const { stage, body } = this.#snapshot(task);
		const wanted = JSON.stringify([stage, body]);
		if (link.pushed === wanted) return;
		try {
			// 建完评论没来得及记下编号就崩溃过的，按记号找回来
			let id = link.comment_id ?? await source.findComment(link.ref, commentMarker(task.id));
			if (id !== undefined) {
				try {
					await source.updateComment(id, body);
				} catch (err) {
					// 评论被人删了：补一条
					if (!(err instanceof RemoteError) || err.status !== 404) throw err;
					id = undefined;
				}
			}
			id ??= await source.createComment(link.ref, body);
			if (!core.stopped) this.#store.setComment(link, id);
			await source.setStage(link.ref, stage);
			if (!core.stopped) this.#store.settleLink(link, { pushed: wanted });
		} catch (err) {
			if (!core.stopped) this.#store.settleLink(link, { error: errorText(err).slice(0, 300), cause: err });
		}
	}

	// ───────────────────────────── 界面 ─────────────────────────────

	/** 只给看得见这个项目的人；不含地址、令牌与环境变量名 */
	connections(ctx: Ctx): Connection[] {
		const core = this.#core;
		const { tenantId } = ctx;
		const visible = new Set(core.visibleProjects(ctx).map((p) => p.id));
		const here = <T extends { tenantId: string; project: string }>(list: T[]) => list.filter((x) => x.tenantId === tenantId && visible.has(x.project));
		const from = (id: string): Pick<Connection, "status" | "lastAt" | "error" | "errorAt"> => {
			const s = this.#store.state(tenantId, id);
			return { status: s.error ? "error" : s.ok_at ? "ok" : "waiting", lastAt: s.ok_at, ...(s.error ? { error: s.error, errorAt: s.error_at! } : {}) };
		};
		return [
			...here(this.#config.repos).filter((r) => r.github).map((r): Connection => ({
				id: connectionOf(r.repo), kind: "delivery", provider: "github", project: r.project, name: r.github!.repo, ...from(connectionOf(r.repo)), linked: this.#store.openPulls(tenantId, r.repo).length, problems: [],
			})),
			...here(this.#config.requirements).map((r): Connection => {
				const links = this.#store.links(tenantId, r.id);
				const problems = links.filter((l) => l.error !== null).slice(0, 20).map((l) => ({ taskId: l.task_id, label: l.title, error: l.error! }));
				const base = from(r.id);
				return { id: r.id, kind: "requirement", provider: r.provider, project: r.project, name: r.scope, ...base, status: problems.length ? "error" : base.status, linked: links.length, problems };
			}),
			...here(this.#hooks).map((k): Connection => {
				const { last, failed, error } = this.#store.inboundStats(tenantId, k.name);
				return {
					id: `hook:${k.name}`, kind: "hook", provider: k.kind as Connection["provider"], project: k.project, name: `/hooks/${k.name}`,
					status: failed ? "error" : last ? "ok" : "waiting", lastAt: last, problems: failed ? [{ label: `${failed} 条没有处理成功`, error: error ?? "" }] : [],
				};
			}),
		];
	}

	/** 立即再试一次；只有项目负责人和管理员能点 */
	async retry(ctx: Ctx, id: string): Promise<Connection> {
		const core = this.#core;
		const find = () => this.connections(ctx).find((c) => c.id === id);
		const connection = find();
		if (!connection) throw new TnaError("not_found", "没有这个连接");
		const tenant = core.tenant(ctx.tenantId)!;
		if (!tenant.admins.includes(ctx.actor.id) && !core.project(ctx.tenantId, connection.project)!.owners.includes(ctx.actor.id)) throw new TnaError("forbidden", "只有项目负责人或管理员可以重试");
		if (connection.kind === "hook") this.#store.retryInbound(ctx.tenantId, id.slice("hook:".length));
		else if (connection.kind === "requirement") {
			this.#store.wake(ctx.tenantId, id);
			this.#store.retryLinks(ctx.tenantId, id);
		} else for (const p of this.#store.openPulls(ctx.tenantId, id.slice("repo:".length))) this.#store.wakePull(p);
		this.tick();
		await Promise.all([...core.jobs].filter(([key]) => /^(?:source|link|pull|integrations)/.test(key)).map(([, job]) => job));
		return find() ?? connection;
	}

	// ───────────────────────────── 发布 ─────────────────────────────

	confirmRelease(ctx: Ctx, taskId: string, input: { repo: string; attempt: number; commit: string; confirmed: number }) {
		return confirmRelease(this.#deps, ctx, taskId, input);
	}
	recheckRelease(ctx: Ctx, taskId: string, repo: string): Task {
		return recheckRelease(this.#deps, ctx, taskId, repo);
	}
	resolveRelease(ctx: Ctx, taskId: string, input: { repo: string; released: boolean; note: string }): Task {
		return resolveRelease(this.#deps, ctx, taskId, input);
	}
	abandonRelease(ctx: Ctx, taskId: string, repo: string, reason: string): Task {
		return abandonRelease(this.#deps, ctx, taskId, repo, reason);
	}
}
