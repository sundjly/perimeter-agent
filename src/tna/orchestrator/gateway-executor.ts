/**
 * 网关执行端（技术方案 §3、§6.5）：TNA 以普通客户端身份连 perimeter 网关，
 * 一个任务对应一个 durable 会话，一次运行对应一条以 runId 为 requestId 的提示词。
 *
 * 权威状态只有网关会话里的那份。本地 stateDir 只记「我发过什么、上报过什么」，
 * 所以断线、编排进程被杀之后，用同一 runId 再 start 即可接回而不重复生成。
 */
import { mkdirSync, rmSync } from "node:fs";
import { join, resolve } from "node:path";
import { WebSocket } from "ws";
import { initialState, reduce, type ViewState } from "../../../web/view-model.js";
import { type ExecutionBackend, TIMEOUT_EXIT } from "../../gateway/execution-backend.ts";
import type { ClientCommand, ClientEvent, MessageView, ToolView, Usage as GatewayUsage } from "../../protocol/types.ts";
import { TnaError } from "../db.ts";
import { costOf } from "./model-client.ts";
import type { ApprovalRequest, ExecResult, Executor, PriceTable, RunHandle, RunHooks, RunOutcome, RunSpec, RunStep, WorkBase, WorkspaceDiff } from "./ports.ts";
import { GIT_TIMEOUT_MS, ID, SessionGone, type SessionRecord, Store, sweepOnce, WorkspaceGit } from "./workspace-git.ts";

export { sweepGitTemps, type Snapshot, WorkspaceGit } from "./workspace-git.ts";

export interface GatewayCredentials {
	/** demo 模式的共享 token */
	token?: string;
	/** production 模式的短期凭证 */
	bearer?: string;
	/** 仅 demo：自报身份 */
	actor?: string;
}

export interface GatewayExecutorConfig {
	url: string;
	/** 不带参数 = 编排器自己的服务身份；带 actor = 代那个人批复审批 */
	credentials: (actor?: string) => GatewayCredentials;
	serviceActor: string;
	backend: ExecutionBackend;
	/** 必须与网关的 workspaceRoot 相同 */
	workspaceRoot: string;
	repos: Record<string, { source?: string }>;
	/** 单次连接与断线后累计重连的时限 */
	connectTimeoutMs: number;
	/** 运行中这么久没有任何事件（且没在等审批）视为停滞；要大于最慢的单条工具命令 */
	stallTimeoutMs: number;
	/** 本地记录目录；默认 `<workspaceRoot>.tna-state`，必须在工作区之外 */
	stateDir?: string;
	/** 网关侧不计价（费用恒 0）时按此折算 */
	prices?: PriceTable;
	maxDiffBytes?: number;
}

const PROMPT_LIMIT = 64 * 1024;
const DENIED = /^策略(?:拒绝|阻断)（([^）]*)）：?([\s\S]*)$/;

const marker = (runId: string): string => `\n\n[tna-run:${runId}]`;
const sleep = (ms: number) => new Promise<void>((r) => setTimeout(r, ms));
const errorText = (err: unknown): string => (err instanceof Error ? err.message : String(err));

// ───────────────────────────── 连接 ─────────────────────────────

class LinkRejected extends Error {
	readonly permanent: boolean;
	/** 会话在网关侧已经终止，换连接也接不回 */
	readonly gone: boolean;
	constructor(message: string, permanent: boolean, gone = false) {
		super(message);
		this.permanent = permanent;
		this.gone = gone;
	}
}

/** 一条网关连接：首个快照之后维护视图，事件到达或断开时唤醒等待者 */
class Link {
	view: ViewState = initialState();
	closed = false;
	onEvent: ((event: ClientEvent) => void) | undefined;
	#ws: WebSocket;
	#version = 0;
	#seen = 0;
	#waiters = new Set<() => void>();

	private constructor(ws: WebSocket) {
		this.#ws = ws;
	}

	static open(config: GatewayExecutorConfig, sessionRef: string, actor: string | undefined, onEvent?: (e: ClientEvent) => void): Promise<Link> {
		const creds = config.credentials(actor);
		const url = new URL(config.url);
		url.protocol = url.protocol.replace("http", "ws");
		url.searchParams.set("session", sessionRef);
		if (creds.actor) url.searchParams.set("actor", creds.actor);
		const secret = creds.bearer ?? creds.token;
		// 凭据只走请求头，不进 URL
		const ws = new WebSocket(url, { headers: secret ? { authorization: `Bearer ${secret}` } : {}, followRedirects: false });
		const link = new Link(ws);
		link.onEvent = onEvent;
		return new Promise<Link>((done, fail) => {
			let opened = false;
			let refusal: string | undefined;
			const reject = (message: string, permanent: boolean, gone = false) => {
				if (opened) return;
				clearTimeout(timer);
				ws.terminate();
				fail(new LinkRejected(message, permanent, gone));
			};
			const timer = setTimeout(() => reject("连接网关超时", false), config.connectTimeoutMs);
			ws.on("unexpected-response", (_req, res) => reject(`网关拒绝握手（${res.statusCode}）`, res.statusCode === 401 || res.statusCode === 403));
			ws.on("error", (err) => reject(`连接网关失败：${err.message}`, false));
			ws.on("close", (code, reason) => {
				link.closed = true;
				const why = refusal ?? (String(reason) || `连接关闭（${code}）`);
				// 4003 也用于撤权；只有终止类的才是会话没了
				reject(why, code === 4003, code === 4003 && why.includes("终止"));
				link.#wake();
			});
			ws.on("message", (raw) => {
				const frame = JSON.parse(String(raw)) as { control?: string; message?: string; event?: ClientEvent };
				if (frame.control === "error") refusal = frame.message;
				const event = frame.event;
				if (!event) return;
				if (!opened) {
					if (event.type === "error" && event.message.startsWith("会话启动失败")) return reject(event.message, true);
					if (event.type !== "session.snapshot") return;
					opened = true;
					clearTimeout(timer);
					link.view = reduce(link.view, event);
					return done(link);
				}
				link.view = reduce(link.view, event);
				link.onEvent?.(event);
				link.#wake();
			});
		});
	}

	#wake(): void {
		this.#version++;
		for (const waiter of this.#waiters) waiter();
	}

	/** 供外部状态变化（中止、回调出错）打断等待 */
	poke(): void {
		this.#wake();
	}

	send(command: ClientCommand): void {
		if (this.#ws.readyState === WebSocket.OPEN) this.#ws.send(JSON.stringify(command));
	}

	/** 上次返回之后是否又有变化；false = 超时 */
	next(timeoutMs: number): Promise<boolean> {
		return new Promise((done) => {
			const finish = (changed: boolean) => {
				clearTimeout(timer);
				this.#waiters.delete(check);
				this.#seen = this.#version;
				done(changed);
			};
			const check = () => finish(true);
			const timer = setTimeout(() => finish(false), Math.max(0, timeoutMs));
			this.#waiters.add(check);
			if (this.#version !== this.#seen || this.closed) finish(true);
		});
	}

	async until(predicate: () => boolean, timeoutMs: number): Promise<boolean> {
		const deadline = Date.now() + timeoutMs;
		while (!predicate()) {
			if (this.closed || Date.now() >= deadline) return false;
			await this.next(deadline - Date.now());
		}
		return true;
	}

	close(): void {
		this.closed = true;
		this.#ws.terminate();
		this.#wake();
	}
}

// ───────────────────────────── 本地记录 ─────────────────────────

interface Tokens { input: number; output: number; cacheRead: number; cacheWrite: number; cost: number }

interface RunRecord {
	sessionRef: string;
	/** 已经（或即将）向网关提交过提示词 */
	submitted: boolean;
	aborted: boolean;
	/** 已经上报到哪（网关的累计值） */
	reported?: Tokens;
	/** 已经上报过的工具调用，避免接回后重复上报 */
	calls: string[];
	modelError?: string;
	/** 报错时最后一条回复的位置：之后又有回复说明网关自己重试成功了 */
	modelErrorAt?: number;
}

const tokens = (u: GatewayUsage): Tokens => ({ input: u.input, output: u.output, cacheRead: u.cacheRead, cacheWrite: u.cacheWrite, cost: u.cost });

// ───────────────────────────── 运行 ─────────────────────────────

type Step = RunOutcome | "reconnect";

interface Deps {
	config: GatewayExecutorConfig;
	store: Store;
	prepare(spec: RunSpec): Promise<SessionRecord>;
}

class Run implements RunHandle {
	readonly spec: RunSpec;
	readonly result: Promise<RunOutcome>;
	#deps: Deps;
	#hooks: RunHooks;
	#record!: RunRecord;
	#session!: SessionRecord;
	#link: Link | undefined;
	#closed = false;
	#settled = false;
	#abortRequested = false;
	/** 当前连接上已经找到本次运行的提示词：此后的事件才算本次运行的 */
	#userId: string | undefined;
	#hookError: string | undefined;
	#commandError: string | undefined;
	#agentEnded = false;
	#announced = new Set<string>();
	#pending = new Set<string>();
	#tick = 0;
	#activeMs = 0;
	#duplicates = 0;
	#emptyEnds = 0;
	#stalled: string | undefined;

	constructor(deps: Deps, spec: RunSpec, hooks: RunHooks) {
		this.spec = spec;
		this.#deps = deps;
		this.#hooks = hooks;
		// 推迟到下一拍：调用方拿到句柄之前不触发任何回调
		this.result = Promise.resolve().then(() => this.#main())
			.catch((err): RunOutcome => ({ kind: "failed", reason: errorText(err), ...(err instanceof SessionGone ? { sessionGone: true } : {}) }))
			.finally(() => { this.#settled = true; this.#link?.close(); });
	}

	#save(): void {
		this.#deps.store.write("runs", this.spec.runId, this.#record);
	}

	#call(hook: () => void): void {
		if (this.#hookError || this.#closed) return;
		try {
			hook();
		} catch (err) {
			this.#hookError = `回调失败：${errorText(err)}`;
			this.#link?.poke();
		}
	}

	async #main(): Promise<RunOutcome> {
		const { config, store } = this.#deps;
		const { runId, sessionRef, prompt } = this.spec;
		if (!ID.test(runId) || !ID.test(sessionRef)) return { kind: "failed", reason: "runId 与 sessionRef 只能含字母、数字、_、-，最长 64" };
		if (Buffer.byteLength(prompt + marker(runId)) > PROMPT_LIMIT) return { kind: "failed", reason: "提示词超过网关上限 64 KiB" };
		this.#record = store.read<RunRecord>("runs", runId) ?? { sessionRef, submitted: false, aborted: false, calls: [] };
		if (this.#record.sessionRef !== sessionRef) return { kind: "failed", reason: "同一 runId 不能换会话" };
		this.#abortRequested ||= this.#record.aborted;
		if (this.#abortRequested) {
			this.#record.aborted = true;
			this.#save();
			if (!this.#record.submitted) return { kind: "aborted" };
		}
		this.#session = await this.#deps.prepare(this.spec);

		let outage: number | undefined;
		let backoff = 100;
		for (;;) {
			if (this.#closed) return { kind: "lost", reason: "执行器已关闭" };
			this.#userId = undefined;
			let link: Link;
			try {
				link = await Link.open(config, sessionRef, undefined, (event) => this.#onEvent(event));
			} catch (err) {
				const reason = errorText(err);
				if (err instanceof LinkRejected && err.permanent) return { kind: this.#record.submitted ? "lost" : "failed", reason, ...(err.gone ? { sessionGone: true } : {}) };
				outage ??= Date.now();
				if (Date.now() - outage >= config.connectTimeoutMs) return { kind: "lost", reason };
				await sleep(backoff);
				backoff = Math.min(backoff * 2, 5000);
				continue;
			}
			outage = undefined;
			backoff = 100;
			this.#link = link;
			if (this.#closed) link.close();
			let step: Step;
			try {
				step = await this.#drive(link);
			} finally {
				this.#link = undefined;
				link.close();
			}
			if (step !== "reconnect") return this.#closed ? { kind: "lost", reason: "执行器已关闭" } : step;
			await sleep(50);
		}
	}

	#findUser(link: Link): MessageView | undefined {
		return link.view.messages.findLast((m: MessageView) => m.role === "user" && m.text.endsWith(marker(this.spec.runId)));
	}

	/** 快照只带尾页：长运行的提示词与早期工具调用要往前翻 */
	async #page(link: Link, type: "history.page" | "tools.page", enough: () => boolean): Promise<void> {
		for (let i = 0; i < 100 && !enough(); i++) {
			const meta = type === "history.page" ? link.view.history : link.view.toolsHistory;
			const cursor: string | null | undefined = meta?.cursor;
			if (!cursor) return;
			link.send({ type, sessionId: this.spec.sessionRef, cursor });
			const before = cursor;
			const moved = () => (type === "history.page" ? link.view.history : link.view.toolsHistory)?.cursor !== before;
			if (!await link.until(moved, this.#deps.config.connectTimeoutMs)) return;
		}
	}

	async #drive(link: Link): Promise<Step> {
		if (!this.#session.opened) {
			this.#session.opened = true;
			this.#deps.store.write("sessions", this.spec.sessionRef, this.#session);
		}
		let user = this.#findUser(link);
		if (!user && this.#record.submitted) {
			await this.#page(link, "history.page", () => this.#findUser(link) !== undefined);
			user = this.#findUser(link);
		}
		const attached = user !== undefined;
		if (!user) {
			const step = await this.#submit(link);
			if (step) return step;
			user = this.#findUser(link)!;
		}
		if (!this.#record.submitted) {
			// 本地记录丢过：以当前累计值为起点认领，宁可少计也不重复计
			this.#record.reported = tokens(link.view.usage as GatewayUsage);
			this.#record.submitted = true;
			this.#save();
		}
		this.#userId = user.id;
		this.#tick = Date.now();
		await this.#catchUp(link);
		// 刚提交的连接上看到的是增量拼出来的状态，不能当快照用
		return this.#follow(link, attached);
	}

	/** 返回 undefined = 提示词已进入会话 */
	async #submit(link: Link): Promise<Step | undefined> {
		const { config } = this.#deps;
		const record = this.#record;
		if (this.#abortRequested) {
			if (record.submitted) link.send({ type: "abort" });
			return { kind: "aborted" };
		}
		if (!record.submitted) {
			// 会话里还在跑别的东西 = 上一次运行的遗留，先停掉再开始
			if (link.view.streaming) {
				link.send({ type: "abort" });
				if (!await link.until(() => !link.view.streaming, config.connectTimeoutMs)) return { kind: "failed", reason: "会话里遗留的运行停不下来" };
				return "reconnect";
			}
			await this.#recordBase();
			await this.#ensureApprovers(link);
			record.reported = tokens(link.view.usage as GatewayUsage);
			record.submitted = true;
			// 先记账再发：发完就崩的话，重启后靠 runId 认领而不是当作没发过
			this.#save();
		}
		this.#commandError = undefined;
		link.send({ type: "prompt", text: this.spec.prompt + marker(this.spec.runId), requestId: this.spec.runId });
		await link.until(() => this.#findUser(link) !== undefined || this.#commandError !== undefined, config.connectTimeoutMs);
		if (this.#findUser(link)) return undefined;
		const error = this.#commandError as string | undefined;
		if (error === undefined) return "reconnect";
		if (!/重复请求|requestId 已用于不同内容/.test(error)) return { kind: "failed", reason: error };
		// 网关记过这个 requestId：要么提示词正在落库，要么记账后、提交前就崩了
		if (await link.until(() => this.#findUser(link) !== undefined, 1000)) return undefined;
		if (link.view.streaming || ++this.#duplicates < 3) return "reconnect";
		return { kind: "lost", reason: "网关记过这次提交，但会话里找不到对应的运行" };
	}

	async #recordBase(): Promise<void> {
		const session = this.#session;
		if (session.base !== undefined) return;
		const backend = this.#deps.config.backend;
		if (!backend.exec) throw new TnaError("unavailable", `执行后端 ${backend.kind} 不支持 exec，记录不了起点提交`);
		const workspace = join(this.#deps.config.workspaceRoot, this.spec.sessionRef);
		const run = (command: string) => backend.exec!(this.spec.sessionRef, workspace, command, GIT_TIMEOUT_MS);
		const probe = await run("git rev-parse --git-dir");
		if (probe.code !== 0) throw new TnaError("unavailable", "工作区不是 git 仓库");
		const head = await run("git rev-parse -q --verify HEAD");
		const origin = await run("git config --get remote.origin.url");
		session.base = head.code === 0 ? head.stdout.trim() : null;
		// 远端地址在 agent 动手前记下：之后它改 origin 影响不到交付去向
		const url = origin.stdout.trim();
		if (origin.code === 0 && url && !url.startsWith("-")) session.originUrl = url;
		this.#deps.store.write("sessions", this.spec.sessionRef, session);
	}

	/** 审批角色必须在开跑前授予：网关在成员变更时作废全部待审批项 */
	async #ensureApprovers(link: Link): Promise<void> {
		const { config } = this.#deps;
		const roleOf = async (actor: string): Promise<string | undefined> => {
			try {
				const probe = await Link.open(config, this.spec.sessionRef, actor);
				probe.close();
				return probe.view.role;
			} catch (err) {
				if (err instanceof LinkRejected && err.permanent) return undefined;
				throw err;
			}
		};
		for (const actor of new Set(this.spec.approvers ?? [])) {
			if (actor === config.serviceActor || await roleOf(actor) === "approver") continue;
			if (link.view.approvals.length) throw new TnaError("conflict", "有待审批项时不能变更审批人");
			link.send({ type: "share", actor, role: "approver" });
			const deadline = Date.now() + config.connectTimeoutMs;
			while (await roleOf(actor) !== "approver") {
				if (Date.now() >= deadline) throw new TnaError("unavailable", `无法把审批角色授予 ${actor}`);
				await sleep(50);
			}
		}
	}

	/** 接上连接后，把快照里属于本次运行、还没上报过的东西补报 */
	async #catchUp(link: Link): Promise<void> {
		const order = () => this.#findUser(link)?.order ?? 0;
		await this.#page(link, "tools.page", () => (link.view.tools[0]?.order ?? 0) <= order());
		for (const tool of this.#ownTools(link)) {
			this.#command(tool.callId, tool.action.command);
			this.#toolStep("start", tool.callId, tool.action, { replayed: true });
			const denied = tool.ok === false ? DENIED.exec(tool.output) : null;
			if (tool.ok !== undefined && !denied) this.#toolStep("end", tool.callId, tool.action, { ok: tool.ok, replayed: true });
			if (denied) this.#denied(tool.callId, { tool: tool.action.tool, command: tool.action.command, path: tool.action.path }, denied[1]!, denied[2]!);
		}
		this.#pending.clear();
		for (const approval of link.view.approvals) {
			this.#approval({ approvalId: approval.approvalId, action: approval.action, reason: approval.reason, expiresAt: approval.expiresAt });
		}
		this.#usage(link.view.usage as GatewayUsage);
	}

	/** 本次运行的消息与工具：在自己的提示词之后、下一条用户消息之前 */
	#range(link: Link): { from: number; to: number } {
		const messages: MessageView[] = link.view.messages;
		const start = messages.findIndex((m) => m.id === this.#userId);
		const next = messages.slice(start + 1).find((m) => m.role === "user");
		return { from: messages[start]?.order ?? Number.MAX_SAFE_INTEGER, to: next?.order ?? Number.POSITIVE_INFINITY };
	}

	#ownTools(link: Link): ToolView[] {
		const { from, to } = this.#range(link);
		return (link.view.tools as ToolView[]).filter((t) => (t.order ?? 0) > from && (t.order ?? 0) < to);
	}

	#replies(link: Link): MessageView[] {
		const { from, to } = this.#range(link);
		return (link.view.messages as MessageView[]).filter((m) => m.role === "assistant" && (m.order ?? 0) > from && (m.order ?? 0) < to);
	}

	async #follow(link: Link, fromSnapshot: boolean): Promise<Step> {
		const { config } = this.#deps;
		let abortSent = false;
		this.#agentEnded = false;
		for (;;) {
			if (this.#closed) return { kind: "lost", reason: "执行器已关闭" };
			if (this.#hookError) {
				link.send({ type: "abort" });
				await link.until(() => !link.view.streaming, config.connectTimeoutMs);
				return { kind: "failed", reason: this.#hookError };
			}
			if (this.#abortRequested && link.view.streaming && !abortSent) {
				abortSent = true;
				link.send({ type: "abort" });
			}
			if (!link.view.streaming && !link.view.approvals.length) {
				const answered = this.#replies(link).length > 0;
				if (fromSnapshot) {
					// 只有快照上的「已结束」才作数
					// 网关刚重启时 durable 续跑有个空窗，给几秒再判定没有回复
					if (answered || ++this.#emptyEnds >= 10 || this.#abortRequested) return this.#settle(link);
					await sleep(300);
					return "reconnect";
				}
				if (answered || this.#agentEnded) return "reconnect";
			}
			const changed = await link.next(config.stallTimeoutMs);
			if (link.closed) return "reconnect";
			if (changed) fromSnapshot = false;
			if (!changed && !this.#pending.size) {
				const signature = JSON.stringify([link.view.messages.length, link.view.messages.at(-1)?.text.length, link.view.tools.length, link.view.tools.at(-1)?.output.length, link.view.usage.total]);
				if (this.#stalled === signature) {
					link.send({ type: "abort" });
					return { kind: "lost", reason: `运行停滞超过 ${config.stallTimeoutMs}ms` };
				}
				// 先换一条连接确认不是连接本身哑了
				this.#stalled = signature;
				return "reconnect";
			}
		}
	}

	#settle(link: Link): RunOutcome {
		this.#usage(link.view.usage as GatewayUsage);
		if (this.#hookError) return { kind: "failed", reason: this.#hookError };
		if (this.#abortRequested) return { kind: "aborted" };
		const last = this.#replies(link).at(-1);
		// 断线期间网关重试成功时，本地收不到清除错误的 message.end
		const retried = this.#record.modelErrorAt !== undefined && (last?.order ?? 0) > this.#record.modelErrorAt;
		const error = retried ? undefined : this.#record.modelError;
		if (error) return error === "aborted" ? { kind: "aborted" } : { kind: "failed", reason: error };
		if (!last) return { kind: "failed", reason: "agent 没有产出回复" };
		// 最后一条回复之后还有工具结果 = 循环没走完，那条文字不是最终答复
		if (this.#ownTools(link).some((t) => (t.order ?? 0) > (last.order ?? 0))) return { kind: "failed", reason: "运行在工具调用后中断" };
		if (!last.text.trim()) return { kind: "failed", reason: "agent 的最终回复为空" };
		return { kind: "completed", finalText: last.text };
	}

	#onEvent(event: ClientEvent): void {
		if (event.type === "error" && event.code === "command_failed") this.#commandError = event.message;
		if (this.#userId === undefined) return;
		const now = Date.now();
		// 等人批复的时间不算活跃时长
		if (!this.#pending.size) this.#activeMs += now - this.#tick;
		this.#tick = now;
		switch (event.type) {
			case "usage": this.#usage(event.usage); break;
			case "tool.start":
				this.#command(event.callId, event.action.command);
				this.#toolStep("start", event.callId, event.action);
				this.#call(() => this.#hooks.onProgress(event.summary.slice(0, 500)));
				break;
			case "tool.end": this.#toolStep("end", event.callId, event.action ?? { tool: "" }, { ok: event.ok }); break;
			case "message.start": if (event.role === "assistant") this.#step({ kind: "model", phase: "first" }); break;
			case "policy.denied":
				this.#denied(event.callId ?? `${event.rule}:${event.action.command ?? event.action.path ?? ""}`, event.action, event.rule, event.reason);
				break;
			case "approval.request": this.#approval(event); break;
			case "approval.resolved":
				this.#pending.delete(event.approvalId);
				if (event.actor !== "system") this.#call(() => this.#hooks.onApprovalAnswered?.(event.approvalId));
				break;
			case "agent.end": if (!event.willRetry) this.#agentEnded = true; break;
			case "message.end":
				// 只有落库的那条才是一轮的结束；没有 entryId 的是流式内容被整体改写
				if (event.messageId !== "user-live" && event.entryId !== undefined) this.#step({ kind: "model", phase: "end" });
				if (event.text && event.messageId !== "user-live") {
					this.#call(() => this.#hooks.onProgress(event.text.slice(0, 500)));
				}
				if (event.messageId !== "user-live" && this.#record.modelError) {
					delete this.#record.modelError;
					this.#save();
				}
				break;
			case "error":
				if (event.code === "agent_error" || event.code === "aborted") {
					this.#step({ kind: "model", phase: "error", message: event.message.slice(0, 500) });
					this.#record.modelError = event.code === "aborted" ? "aborted" : event.message.slice(0, 500);
					this.#record.modelErrorAt = Math.max(0, ...(this.#link?.view.messages ?? []).map((m: MessageView) => m.order ?? 0).filter((o: number) => o < Number.MAX_SAFE_INTEGER - 1));
					this.#save();
				}
				break;
		}
	}

	#command(callId: string, command: string | undefined): void {
		if (command === undefined || this.#record.calls.includes(callId)) return;
		this.#call(() => this.#hooks.onCommand(command));
		this.#remember(callId);
	}

	#step(step: RunStep): void {
		this.#call(() => this.#hooks.onStep?.(step));
	}

	#toolStep(phase: "start" | "end", callId: string, action: { tool: string; command?: string; path?: string }, extra: { ok?: boolean; replayed?: boolean } = {}): void {
		const { tool, command, path } = action;
		this.#step({ kind: "tool", phase, callId, tool, ...(command ? { command } : {}), ...(path ? { path } : {}), ...extra });
	}

	#denied(callId: string, action: { tool: string; command?: string; path?: string }, rule: string, reason: string): void {
		const { tool, command, path } = action;
		const denial = { tool, ...(command ? { command } : {}), ...(path ? { path } : {}), rule, reason };
		this.#step({ kind: "denied", callId, denial });
		const key = `denied:${callId}`;
		if (this.#record.calls.includes(key)) return;
		this.#call(() => this.#hooks.onToolDenied(denial));
		this.#remember(key);
	}

	#remember(key: string): void {
		if (this.#hookError || this.#closed) return;
		this.#record.calls.push(key);
		this.#save();
	}

	#approval(a: { approvalId: string; action: { tool: string; command?: string; path?: string }; reason: string; expiresAt: number }): void {
		this.#pending.add(a.approvalId);
		if (this.#announced.has(a.approvalId)) return;
		this.#announced.add(a.approvalId);
		const { tool, command, path } = a.action;
		const request: ApprovalRequest = {
			approvalId: a.approvalId,
			summary: `${tool}: ${(command ?? path ?? "").slice(0, 200)}`,
			...(command ? { command } : {}),
			...(path ? { path } : {}),
			reason: a.reason,
			expiresAt: a.expiresAt,
		};
		this.#call(() => this.#hooks.onApproval(request));
	}

	/** 网关给的是会话累计值，这里换成增量；记录落盘，接回后不重复计 */
	#usage(total: GatewayUsage): void {
		const seen = this.#record.reported ?? tokens(total);
		const rise = (now: number, before: number) => Math.max(0, now - before);
		const input = rise(total.input, seen.input) + rise(total.cacheWrite, seen.cacheWrite);
		const output = rise(total.output, seen.output);
		const cacheRead = rise(total.cacheRead, seen.cacheRead);
		const cost = rise(total.cost, seen.cost) || costOf(this.#deps.config.prices, input, output, cacheRead);
		const activeMs = this.#activeMs;
		if (!input && !output && !cacheRead && !cost && !activeMs) return;
		this.#call(() => this.#hooks.onUsage({ inputTokens: input, outputTokens: output, cacheReadTokens: cacheRead, costUsd: cost, activeMs }));
		if (this.#hookError || this.#closed) return;
		this.#activeMs = 0;
		this.#record.reported = {
			input: Math.max(seen.input, total.input), output: Math.max(seen.output, total.output),
			cacheRead: Math.max(seen.cacheRead, total.cacheRead), cacheWrite: Math.max(seen.cacheWrite, total.cacheWrite), cost: Math.max(seen.cost, total.cost),
		};
		this.#save();
	}

	async resolveApproval(approvalId: string, allow: boolean, actor: string): Promise<void> {
		const { config } = this.#deps;
		if (actor === config.serviceActor) throw new TnaError("forbidden", "服务身份不能批复审批");
		// 网关要求发起者在线才能放行，所以要等本次运行的连接接好
		const deadline = Date.now() + config.connectTimeoutMs;
		while (!this.#settled && (!this.#link || this.#userId === undefined) && Date.now() < deadline) await sleep(20);
		// conflict = 确认审批已不在；unavailable = 暂时送不到，编排器会重送
		if (!this.#settled && (!this.#link || this.#userId === undefined)) throw new TnaError("unavailable", "运行的连接还没接好");
		if (this.#settled || !this.#pending.has(approvalId)) throw new TnaError("conflict", "审批不存在或已经处理");
		let link: Link;
		let decision: string | undefined;
		let failure: string | undefined;
		try {
			link = await Link.open(config, this.spec.sessionRef, actor, (event) => {
				if (event.type === "approval.resolved" && event.approvalId === approvalId) decision = event.decision;
				if (event.type === "error" && event.code === "command_failed") failure = event.message;
			});
		} catch (err) {
			const refused = err instanceof LinkRejected && err.permanent;
			throw new TnaError(refused ? "forbidden" : "unavailable", `${actor} 接不进这个会话（须在 RunSpec.approvers 中预先列出）：${errorText(err)}`);
		}
		try {
			if (link.view.role !== "approver") throw new TnaError("forbidden", `${actor} 没有审批角色`);
			if (!link.view.approvals.some((a: { approvalId: string }) => a.approvalId === approvalId)) throw new TnaError("conflict", "审批不存在或已经处理");
			const verdict = allow ? "allow" : "deny";
			link.send({ type: "approve", approvalId, decision: verdict });
			await link.until(() => decision !== undefined || failure !== undefined, config.connectTimeoutMs);
			if (decision !== verdict) throw new TnaError(decision ? "conflict" : "unavailable", `审批未生效：${failure ?? (decision ? "上下文已变化或已超时" : "网关没有回应")}`);
		} finally {
			link.close();
		}
	}

	async abort(): Promise<void> {
		if (this.#settled) return;
		this.#abortRequested = true;
		if (this.#record) {
			this.#record.aborted = true;
			this.#save();
		}
		this.#link?.poke();
		await this.result;
	}

	/** 只断开，不停掉网关上的运行 */
	detach(): void {
		this.#closed = true;
		this.#link?.close();
	}
}

// ───────────────────────────── 执行器 ───────────────────────────

export class GatewayExecutor implements Executor {
	readonly git: WorkspaceGit;
	#config: GatewayExecutorConfig;
	#store: Store;
	#active = new Map<string, Run>();
	#closed = false;

	constructor(config: GatewayExecutorConfig) {
		sweepOnce();
		this.#config = config;
		const stateDir = resolve(config.stateDir ?? `${resolve(config.workspaceRoot)}.tna-state`);
		this.#store = new Store(stateDir);
		this.git = new WorkspaceGit(config, stateDir);
		mkdirSync(config.workspaceRoot, { recursive: true });
	}

	start(spec: RunSpec, hooks: RunHooks): RunHandle {
		const current = this.#active.get(spec.sessionRef);
		if (current?.spec.runId === spec.runId) return current;
		const refused = this.#closed ? "执行器已关闭" : current ? "这个会话已有正在进行的运行" : undefined;
		if (refused) {
			return {
				result: Promise.resolve({ kind: "failed", reason: refused }),
				resolveApproval: () => Promise.reject(new TnaError("conflict", refused)),
				abort: () => Promise.resolve(),
			};
		}
		const run = new Run({ config: this.#config, store: this.#store, prepare: (s) => this.git.prepare(s) }, spec, hooks);
		this.#active.set(spec.sessionRef, run);
		void run.result.then(() => this.#active.delete(spec.sessionRef));
		return run;
	}

	async exec(sessionRef: string, command: string, timeoutMs: number): Promise<ExecResult> {
		this.git.session(sessionRef);
		const { backend, workspaceRoot } = this.#config;
		if (!backend.exec) throw new TnaError("unavailable", `执行后端 ${backend.kind} 不支持 exec`);
		const r = await backend.exec(sessionRef, join(workspaceRoot, sessionRef), command, timeoutMs);
		return { ...r, timedOut: r.code === TIMEOUT_EXIT };
	}

	diff(sessionRef: string): Promise<WorkspaceDiff> {
		return this.git.withSnapshot(sessionRef, async (snapshot) => snapshot.diff);
	}

	relays(repo: string): boolean {
		return this.git.relays(repo);
	}

	async rebase(sessionRef: string, base: WorkBase | null): Promise<string[]> {
		if (this.#active.has(sessionRef)) throw new TnaError("conflict", "会话里还有进行中的运行");
		return this.git.rebase(sessionRef, base);
	}

	async release(sessionRef: string): Promise<void> {
		if (!ID.test(sessionRef)) throw new TnaError("invalid_input", "非法的 sessionRef");
		if (this.#active.has(sessionRef)) throw new TnaError("conflict", "会话里还有进行中的运行");
		const record = this.#store.read<SessionRecord>("sessions", sessionRef);
		if (!record || record.released) return;
		if (record.opened) {
			try {
				const link = await Link.open(this.#config, sessionRef, undefined);
				link.send({ type: "session.end" });
				const ended = await link.until(() => false, this.#config.connectTimeoutMs).then(() => link.closed);
				link.close();
				if (!ended) throw new TnaError("unavailable", "网关没有确认会话终止");
			} catch (err) {
				// 已经终止过的会话会拒绝接入
				if (!(err instanceof LinkRejected && err.message.includes("终止"))) throw err;
			}
		}
		rmSync(join(this.#config.workspaceRoot, sessionRef), { recursive: true, force: true });
		rmSync(join(this.#config.workspaceRoot, ".homes", sessionRef), { recursive: true, force: true });
		this.git.forget(sessionRef);
		this.#store.write("sessions", sessionRef, { ...record, released: true });
	}

	/** 断开全部连接但不中止网关上的运行（进程退出用）；之后用同一 runId 可接回 */
	async close(): Promise<void> {
		this.#closed = true;
		const runs = [...this.#active.values()];
		for (const run of runs) run.detach();
		await Promise.all(runs.map((run) => run.result));
	}
}
