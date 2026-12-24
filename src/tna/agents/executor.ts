/**
 * 本机 agent 执行端：在每任务独立的 clone 里启动 Claude Code / Codex / 任意 ACP agent，
 * 每个动作先过策略，需要时等人批，全部写进审计链。
 *
 * 与网关执行端的差别：agent 是本进程的子进程，本进程没了运行也就没了。
 * 重启后同一 runId 再来，返回 lost，编排器会带着原会话续跑，改动都还在工作区里。
 */
import { execFile } from "node:child_process";
import { lstatSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { homedir, tmpdir } from "node:os";
import { join, resolve } from "node:path";
import type { AuditInput } from "../../audit/log.ts";
import { TnaError } from "../db.ts";
import { costOf } from "../orchestrator/model-client.ts";
import type { Fork } from "../evidence/counter.ts";
import type { ExecResult, Executor, RunHandle, RunHooks, RunOutcome, RunSpec, StepVerdict, WorkBase, WorkspaceDiff } from "../orchestrator/ports.ts";
import type { CommandPolicy } from "../orchestrator/settings.ts";
import { mask } from "../trace/store.ts";
import { ID, SessionGone, type SessionRecord, Store, sweepOnce, WorkspaceGit } from "../orchestrator/workspace-git.ts";
import { runAcp } from "./acp.ts";
import { Bridge, type RunTool } from "./bridge.ts";
import { claudeAction, type HookInput, runClaude } from "./claude.ts";
import { runCodex } from "./codex.ts";
import { openFork, sweepForks } from "./fork.ts";
import { AGENT_CONFIG_ROOTS, isReadOnlyCommand, RunGuard } from "./guard.ts";
import { runPi, SPILL } from "./pi.ts";
import { processIdentity, runShell, stopGroup, TIMEOUT_CODE } from "./proc.ts";
import { BOX_HOME, type Box, Boxes, kitOf } from "./sandbox.ts";
import type { AgentConfig, AgentDriver, AgentKind, AgentResult, Authorization, Conversation, TokenTotals, ToolAction } from "./types.ts";

export const DRIVERS: Record<AgentKind, AgentDriver> = { claude: runClaude, codex: runCodex, acp: runAcp, pi: runPi };

export interface AgentExecutorConfig {
	agents: AgentConfig[];
	/** RunSpec 没指定时用哪个 */
	defaultAgent: string;
	policy: CommandPolicy;
	workspaceRoot: string;
	stateDir?: string;
	/** setup：工作区刚克隆好时跑一次（装依赖之类），来自部署配置，不经策略 */
	repos: Record<string, { source?: string; setup?: string }>;
	approvalTimeoutMs: number;
	/** 运行中这么久没有任何动静（且没在等审批）视为停滞；要大于最慢的单条命令 */
	stallTimeoutMs: number;
	web?: boolean;
	maxDiffBytes?: number;
	/** 给了就在 Docker Sandboxes 里跑：agent 一个，验收命令另一个 */
	boxes?: Boxes;
	/** 不给就不留审计 */
	audit?: { append(entry: AuditInput): unknown };
	/** 给这次运行的额外工具（记忆检索） */
	tools?(spec: RunSpec): RunTool[];
	/**
	 * 在别处跑、但与本机 agent 同列的执行端（隔离网关里的 pi），键就是 agent id。
	 * 工作区、准备命令、事后复查都由这里统一做，所以能与本机 agent 接力、比稿、互相复核。
	 * 它必须与本执行端共用 workspaceRoot 与 stateDir
	 */
	remotes?: Record<string, Executor & { close(): Promise<void> }>;
}

const SETUP_TIMEOUT_MS = 15 * 60_000;

interface AgentSession {
	conversations: Record<string, Conversation>;
	/** clone 完时的 .git/config：agent 改过就还原 */
	gitConfig?: string;
	/** 准备命令还没成功跑过 */
	setup?: string;
	/** 为它开过的沙箱，释放会话时一并删掉 */
	boxes?: string[];
	/** 在哪些远程执行端上开过会话，释放时也要去终结 */
	remotes?: string[];
}
/** 会话由 TNA 替它保存的 agent（pi）：每个任务一个目录 */
const CONVERSATIONS = "agent-conversations";

interface RunRecord {
	sessionRef: string;
	agent: string;
	pid?: number;
	identity?: string;
	outcome?: RunOutcome;
}

/** agent 有 sudo，能改掉自己沙箱里的 npm、node：验收命令必须在它碰不到的另一个里跑 */
const boxKey = (sessionRef: string, use: string): string => `${sessionRef}/${use}`;
const CHECKS = "checks";

interface Pending { finish(allow: boolean, actor: string | undefined): void }

interface RunDeps {
	config: AgentExecutorConfig; stateDir: string; store: Store; git: WorkspaceGit; bridge: Bridge;
	/** 打开会话的某个沙箱；新开的要先跑一遍准备命令 */
	openBox(sessionRef: string, use: string, kit?: string): Promise<{ box: Box; fresh: boolean } | undefined>;
}
/** 为什么提前停：用户中止 / 本进程退出 / 停滞 / 回调出错 */
type StopReason = "abort" | "close" | "stall" | "hook";

const errorText = (err: unknown): string => (err instanceof Error ? err.message : String(err));
const clip = (s: string, max: number): string => (s.length > max ? `${s.slice(0, max)}…` : s);

/**
 * 接下来宿主要在这个仓库里跑 git，而 .git 里的东西 agent 全改得了：配置、钩子、commondir 都能让 git 执行命令，
 * 换成软链接则能让下面的写入落到别处。
 */
function resetGitDir(workspace: string, config: string | undefined): void {
	const dir = join(workspace, ".git");
	if (!lstatSync(dir, { throwIfNoEntry: false })?.isDirectory()) throw new TnaError("unavailable", "工作区的 .git 被换掉了，不能再用；请重新委派这个任务");
	for (const name of ["hooks", "commondir", "config.worktree"]) rmSync(join(dir, name), { recursive: true, force: true });
	if (config === undefined) return;
	const file = join(dir, "config");
	if (lstatSync(file, { throwIfNoEntry: false })?.isFile() && readFileSync(file, "utf8") === config) return;
	rmSync(file, { recursive: true, force: true });
	writeFileSync(file, config, { flag: "wx" });
}

class AgentRun implements RunHandle {
	readonly spec: RunSpec;
	readonly result: Promise<RunOutcome>;
	readonly #deps: RunDeps;
	readonly #hooks: RunHooks;
	readonly #cancel = new AbortController();
	#remote: RunHandle | undefined;
	readonly #pending = new Map<string, Pending>();
	/** 来问过策略的调用，不论放没放行 */
	readonly #asked = new Set<string>();
	readonly #tools = new Map<string, ToolAction>();
	/** 本次运行里人已经批准过改的文件，不必每改一次问一次 */
	readonly #granted = new Set<string>();
	#stop: StopReason | undefined;
	#hookError: string | undefined;
	#settled = false;
	#tick = Date.now();
	#lastSeen = Date.now();
	#activeMs = 0;
	#approvals = 0;

	constructor(deps: RunDeps, spec: RunSpec, hooks: RunHooks) {
		this.spec = spec;
		this.#deps = deps;
		this.#hooks = hooks;
		// 推迟到下一拍：调用方拿到句柄之前不触发任何回调
		this.result = Promise.resolve().then(() => this.#main())
			.catch((err): RunOutcome => ({ kind: "failed", reason: errorText(err), ...(err instanceof SessionGone ? { sessionGone: true } : {}) }))
			.then((outcome) => {
				this.#settled = true;
				for (const pending of [...this.#pending.values()]) pending.finish(false, undefined);
				return outcome;
			});
	}

	#audit(entry: Omit<AuditInput, "sessionId" | "actor" | "repo" | "team">): void {
		this.#deps.config.audit?.append({ sessionId: this.spec.sessionRef, actor: `agent:${this.spec.agent ?? this.#deps.config.defaultAgent}`, repo: this.spec.repo, team: this.spec.tenantId, ...entry });
	}

	#halt(why: StopReason): void {
		this.#stop ??= why;
		this.#cancel.abort();
		for (const pending of [...this.#pending.values()]) pending.finish(false, undefined);
	}

	#call(hook: () => void): void {
		if (this.#hookError || this.#settled) return;
		try {
			hook();
		} catch (err) {
			this.#fail(`回调失败：${errorText(err)}`);
		}
	}

	#fail(reason: string): void {
		this.#hookError ??= reason;
		this.#halt("hook");
	}

	/** 等人批复的时间不算活跃时长 */
	#touch(): void {
		const now = Date.now();
		if (!this.#pending.size) this.#activeMs += now - this.#tick;
		this.#tick = now;
		this.#lastSeen = now;
	}

	#usage(agent: AgentConfig, delta: TokenTotals): void {
		this.#touch();
		const activeMs = this.#activeMs;
		this.#activeMs = 0;
		this.#call(() => this.#hooks.onUsage({
			inputTokens: delta.input, outputTokens: delta.output, cacheReadTokens: delta.cacheRead,
			costUsd: delta.cost || (agent.prices ? costOf(agent.prices, delta.input, delta.output, delta.cacheRead) : 0), activeMs,
		}));
	}

	async #main(): Promise<RunOutcome> {
		const { config, store } = this.#deps;
		const { spec } = this;
		if (!ID.test(spec.runId) || !ID.test(spec.sessionRef)) return { kind: "failed", reason: "runId 与 sessionRef 只能含字母、数字、_、-，最长 64" };
		const agentId = spec.agent ?? config.defaultAgent;
		const remote = config.remotes?.[agentId];
		const agent = config.agents.find((a) => a.id === agentId);
		if (!agent && !remote) return { kind: "failed", reason: `没有配置这个 agent：${agentId}` };

		const previous = store.read<RunRecord>("agent-runs", spec.runId);
		if (previous) {
			if (previous.sessionRef !== spec.sessionRef) return { kind: "failed", reason: "同一 runId 不能换会话" };
			if (previous.outcome) return previous.outcome;
		}
		if (previous && !remote) {
			// 上个进程没来得及收尾：先确认它启动的 agent 已经停了，两个 agent 不能同时改一个工作区
			if (previous.pid && previous.identity && processIdentity(previous.pid) === previous.identity) await stopGroup(previous.pid);
			await config.boxes?.existing(boxKey(spec.sessionRef, previous.agent)).stop();
			const outcome: RunOutcome = { kind: "lost", reason: "TNA 重启，运行被中断" };
			store.write("agent-runs", spec.runId, { ...previous, outcome });
			return outcome;
		}
		if (this.#stop) return { kind: "aborted" };

		const record: RunRecord = { sessionRef: spec.sessionRef, agent: agentId };
		store.write("agent-runs", spec.runId, record);
		if (remote) return this.#runRemote(remote, agentId, record);
		return this.#runLocal(agent!, agentId, record);
	}

	#guard(workspace: string, roots: { readRoots?: string[]; writeRoots?: string[] } = {}): RunGuard {
		const { config } = this.#deps;
		const { spec } = this;
		return new RunGuard({
			policy: config.policy, repo: spec.repo, team: spec.tenantId, workspace, ...roots,
			secretFiles: config.agents.flatMap((a) => (a.keyFile ? [resolve(a.keyFile)] : [])),
			readOnly: spec.readOnly === true, stepApproval: spec.stepApproval === true, web: config.web !== false,
		});
	}

	/** 逐步裁决与审批在远程那边；工作区的准备与事后复查仍在这里。TNA 重启后用同一 runId 接回，不重跑 */
	async #runRemote(remote: Executor, agentId: string, record: RunRecord): Promise<RunOutcome> {
		const { store, git } = this.#deps;
		const { spec } = this;
		const { workspace } = await this.#prepare();
		if (this.#stop) return this.#stop === "abort" ? { kind: "aborted" } : { kind: "lost", reason: "执行器已关闭" };
		const session = store.read<AgentSession>("agent-sessions", spec.sessionRef)!;
		if (!session.remotes?.includes(agentId)) store.write("agent-sessions", spec.sessionRef, { ...session, remotes: [...(session.remotes ?? []), agentId] } satisfies AgentSession);
		this.#audit({ kind: "prompt", summary: clip(`${spec.readOnly ? "计划" : "执行"}：${spec.taskId}`, 200) });
		this.#remote = remote.start(spec, this.#hooks);
		const outcome = await this.#remote.result;
		if (this.#stop === "close") return outcome;
		await this.#enforce(this.#guard(workspace), git, workspace, session);
		return this.#finish(record, outcome);
	}

	#finish(record: RunRecord, outcome: RunOutcome): RunOutcome {
		const final: RunOutcome = this.#hookError ? { kind: "failed", reason: this.#hookError } : outcome;
		this.#audit({ kind: "session.end", summary: clip(final.kind === "completed" ? "运行完成" : `运行结束：${final.kind}${"reason" in final ? `：${final.reason}` : ""}`, 300), ok: final.kind === "completed" });
		this.#deps.store.write("agent-runs", this.spec.runId, { ...record, outcome: final });
		return final;
	}

	async #runLocal(agent: AgentConfig, agentId: string, record: RunRecord): Promise<RunOutcome> {
		const { config, store, git, bridge } = this.#deps;
		const { spec } = this;
		const { workspace, box } = await this.#prepare(agent);
		if (this.#stop === "abort") return { kind: "aborted" };
		const session = store.read<AgentSession>("agent-sessions", spec.sessionRef)!;
		const save = () => store.write("agent-sessions", spec.sessionRef, session);

		const runDir = mkdtempSync(join(box?.shared ?? tmpdir(), "tna-run-"));
		const guard = this.#guard(workspace, {
			// agent 把过长的命令输出存在自己的目录里再读回来
			readRoots: agent.kind === "pi" ? [join(runDir, SPILL)] : box ? [join(BOX_HOME, ".claude")] : [join(process.env.CLAUDE_CONFIG_DIR ?? join(homedir(), ".claude"), "projects"), join(homedir(), ".claude", "skills")],
			writeRoots: box ? [] : [join(tmpdir(), `claude-${process.getuid?.() ?? 0}`)],
		});
		const authorize = (callId: string, action: ToolAction) => this.#authorize(guard, callId, action);
		const channel = await bridge.open({
			hook: (input) => authorize(String((input as HookInput).tool_use_id ?? ""), claudeAction(
				String((input as HookInput).tool_name ?? ""), ((input as HookInput).tool_input ?? {}) as Record<string, unknown>,
				typeof (input as HookInput).cwd === "string" ? String((input as HookInput).cwd) : undefined,
			)),
			tools: config.tools?.(spec) ?? [],
		}, box && agent.kind !== "pi" ? (port) => box.reach(port) : undefined);
		const watchdog = setInterval(() => {
			if (!this.#pending.size && Date.now() - this.#lastSeen > config.stallTimeoutMs) this.#halt("stall");
		}, Math.min(config.stallTimeoutMs / 4, 5000));

		this.#audit({ kind: "prompt", summary: clip(`${spec.readOnly ? "计划" : "执行"}：${spec.taskId}`, 200) });
		let result: AgentResult;
		const attempt = (conversation: Conversation | undefined) => DRIVERS[agent.kind]({
			agent, cwd: workspace, prompt: spec.prompt, readOnly: spec.readOnly === true, signal: this.#cancel.signal, runDir, sessionDir: join(this.#deps.stateDir, CONVERSATIONS, spec.sessionRef, agentId), ...(box ? { box } : {}),
			approvalTimeoutMs: config.approvalTimeoutMs, hook: channel.hook, mcp: channel.mcp, authorize,
			...(spec.agentModel ? { model: spec.agentModel } : {}), ...(conversation ? { conversation } : {}),
			...(spec.maxCostUsd === undefined ? {} : { maxCostUsd: spec.maxCostUsd }),
			onConversation: (c) => { session.conversations[agentId] = c; save(); },
			onUsage: (delta) => this.#usage(agent, delta),
			onText: (text) => this.#call(() => this.#hooks.onProgress(text.slice(0, 500))),
			onModel: (phase) => this.#call(() => this.#hooks.onStep?.({ kind: "model", phase })),
			onToolEnd: (callId, ok) => {
				// 没来问过就执行成功了：钩子被别处的设置关掉了，策略与审计都落空，不能接着跑
				if (ok && !this.#asked.has(callId)) this.#fail(`${agent.name ?? agent.id} 没有经过策略检查就执行了操作，已停止。检查它的设置里是否关掉了钩子`);
				this.#toolEnd(callId, ok);
			},
			touch: () => this.#touch(),
			onSpawn: (pid) => {
				const identity = processIdentity(pid);
				store.write("agent-runs", spec.runId, Object.assign(record, { pid, ...(identity ? { identity } : {}) }));
			},
		});
		try {
			if (spec.freshConversation) {
				delete session.conversations[agentId];
				save();
			}
			result = await attempt(session.conversations[agentId]);
			if (result.kind === "failed" && result.resumeLost && !this.#stop) {
				// 会话记录被用户清掉了：工作区还在，换新会话从当前状态接着做
				delete session.conversations[agentId];
				save();
				result = await attempt(undefined);
			}
		} finally {
			clearInterval(watchdog);
			channel.close();
			rmSync(runDir, { recursive: true, force: true });
		}
		this.#touch();
		if (this.#activeMs > 0) this.#usage(agent, { input: 0, output: 0, cacheRead: 0, cost: 0 });

		const outcome = this.#outcome(result);
		// 进程要退出时来不及收尾：不记结果，重启后按中断处理
		if (this.#stop === "close") return outcome;
		await this.#enforce(guard, git, workspace, session);
		return this.#finish(record, outcome);
	}

	#outcome(result: AgentResult): RunOutcome {
		switch (this.#stop) {
			case "hook": return { kind: "failed", reason: this.#hookError ?? "回调失败" };
			case "abort": return { kind: "aborted" };
			case "close": return { kind: "lost", reason: "执行器已关闭" };
			case "stall": return { kind: "lost", reason: `agent 超过 ${Math.round(this.#deps.config.stallTimeoutMs / 60_000)} 分钟没有任何动静` };
			case undefined:
		}
		if (result.kind === "completed") return result.text.trim() ? { kind: "completed", finalText: result.text } : { kind: "failed", reason: "agent 的最终回复为空" };
		this.#call(() => this.#hooks.onStep?.({ kind: "model", phase: "error", message: result.reason.slice(0, 500) }));
		return { kind: result.kind, reason: result.reason };
	}

	async #prepare(agent?: AgentConfig): Promise<{ workspace: string; box?: Box }> {
		const { config, store, git } = this.#deps;
		const { spec } = this;
		if (!config.repos[spec.repo]?.source) throw new TnaError("invalid_input", `仓库 ${spec.repo} 没有配置本地路径，本机 agent 需要它`);
		const record: SessionRecord = await git.prepare(spec);
		const workspace = join(config.workspaceRoot, spec.sessionRef);
		if (!store.read<AgentSession>("agent-sessions", spec.sessionRef)) {
			// 起点仓库就是用户的仓库：不让 agent 直接推回去，交付走 TNA 自己的通道
			await new Promise<void>((done, fail) => execFile("git", ["-C", workspace, "config", "remote.origin.pushurl", "tna-delivers-for-you://"], (err) => (err ? fail(err) : done())));
			const { setup } = config.repos[spec.repo]!;
			store.write("agent-sessions", spec.sessionRef, { conversations: {}, gitConfig: readFileSync(join(workspace, ".git/config"), "utf8"), ...(setup ? { setup } : {}) } satisfies AgentSession);
		}
		const session = store.read<AgentSession>("agent-sessions", spec.sessionRef)!;
		// 换过起点的工作区，.git 是新的
		resetGitDir(workspace, session.gitConfig);
		if (config.boxes && agent) this.#call(() => this.#hooks.onProgress("准备沙箱"));
		const opened = agent && await this.#deps.openBox(spec.sessionRef, agent.id, kitOf(agent));
		const box = opened?.box;
		const ready = { workspace, ...(box ? { box } : {}) };
		Object.assign(session, store.read<AgentSession>("agent-sessions", spec.sessionRef));
		// 换了 agent 就换了沙箱，里面什么都没装过
		const setup = session.setup ?? (opened?.fresh ? config.repos[spec.repo]!.setup : undefined);
		if (setup) {
			this.#call(() => this.#hooks.onProgress(`准备工作区：${setup}`));
			const keepAlive = setInterval(() => this.#touch(), 1000);
			const { code, stdout, stderr } = await runShell(setup, workspace, SETUP_TIMEOUT_MS, { box, signal: this.#cancel.signal }).finally(() => clearInterval(keepAlive));
			this.#audit({ kind: "tool.result", summary: clip(`准备工作区：${setup}`, 300), command: setup, ok: code === 0 });
			// 没装成就删掉重来，否则下次会以为已经准备过
			if (code !== 0 || this.#stop) await box?.remove();
			if (this.#stop) return ready;
			// 依赖没装好就开工，判据只会以误导人的方式失败
			if (code !== 0) throw new TnaError("unavailable", `准备工作区失败（${setup}，退出码 ${code}）：${(stderr.trim() || stdout.trim()).slice(-600)}`);
			delete session.setup;
			store.write("agent-sessions", spec.sessionRef, session);
		}
		if (!record.opened) store.write("sessions", spec.sessionRef, { ...record, opened: true });
		return ready;
	}

	/** 命令绕过了事前检查也改不进结果：按实际改动复查，命中禁改路径的还原 */
	async #enforce(guard: RunGuard, git: WorkspaceGit, workspace: string, session: AgentSession): Promise<void> {
		resetGitDir(workspace, session.gitConfig);
		await this.#dropHiddenConfig(guard, workspace);
		await git.withSnapshot(this.spec.sessionRef, async (snapshot) => {
			const denied = snapshot.diff.files.flatMap((path) => {
				const verdict = guard.changed(path);
				return verdict.decision === "deny" ? [{ path, verdict }] : [];
			});
			if (!denied.length) return;
			await snapshot.restore(denied.map((d) => d.path));
			for (const { path, verdict } of denied) {
				const denial = { tool: "write", path, rule: verdict.rule, reason: `${verdict.reason}；已还原` };
				this.#audit({ kind: "policy.verdict", summary: clip(`还原 ${path}：${verdict.reason}`, 300), verdict: "deny", rule: verdict.rule, path });
				this.#call(() => this.#hooks.onStep?.({ kind: "denied", denial }));
				this.#call(() => this.#hooks.onToolDenied(denial));
			}
		});
	}

	/** 被忽略的文件不进快照；agent 自己的配置藏在那里，下次运行会被读到。仓库里本来没有它们，直接删 */
	async #dropHiddenConfig(guard: RunGuard, workspace: string): Promise<void> {
		const listed = await new Promise<string>((done, fail) => execFile("git", ["-C", workspace, "ls-files", "-z", "--others", "--ignored", "--exclude-standard", "--", ...AGENT_CONFIG_ROOTS],
			{ maxBuffer: 16 * 1024 * 1024 }, (err, stdout) => (err ? fail(err) : done(stdout))));
		for (const path of listed.split("\0").filter(Boolean)) {
			// 整个目录换成软链接时，列出来的就是它自己
			if (path.includes("/") && guard.changed(path).decision !== "deny") continue;
			rmSync(join(workspace, path), { recursive: true, force: true });
			this.#audit({ kind: "policy.verdict", summary: clip(`删除 ${path}：agent 自己的配置不能由它写`, 300), verdict: "deny", rule: "agent-config", path });
		}
	}

	#describe(guard: RunGuard, action: ToolAction): { tool: string; command?: string; path?: string } {
		const path = action.paths?.map((p) => guard.display(p, action.cwd)).join("、");
		return { tool: action.kind === "bash" ? "bash" : action.tool, ...(action.command ? { command: action.command } : {}), ...(path ? { path } : {}) };
	}

	async #authorize(guard: RunGuard, callId: string, action: ToolAction): Promise<Authorization> {
		if (this.#settled || this.#stop) return { allow: false, message: "这次运行已经结束" };
		this.#asked.add(callId);
		this.#touch();
		const shown = this.#describe(guard, action);
		let verdict = guard.judge(action);
		if (verdict.decision === "allow" && action.command && this.spec.ran?.includes(mask(action.command))) {
			verdict = { decision: "require_approval", rule: "already-ran", reason: "中断前的运行里这条命令已经执行成功，再执行一次会重复它的外部效果" };
		}
		const label = clip(`${shown.tool}: ${shown.command ?? shown.path ?? ""}`, 300);
		if (action.kind !== "meta" && action.kind !== "tna") {
			this.#tools.set(callId, action);
			// 审计写不进去就不许执行
			this.#audit({ kind: "tool.call", callId, summary: label, tool: shown.tool, ...(shown.command ? { command: shown.command } : {}), ...(shown.path ? { path: shown.path } : {}), verdict: verdict.decision, ...(verdict.decision === "allow" ? {} : { rule: verdict.rule }) });
			if (action.kind === "bash" && action.command) this.#call(() => this.#hooks.onCommand(action.command!));
			this.#call(() => this.#hooks.onStep?.({ kind: "tool", phase: "start", callId, ...shown }));
			this.#call(() => this.#hooks.onProgress(label));
		}
		if (verdict.decision === "allow" && !verdict.review) return this.#intend(callId);
		if (verdict.decision === "deny") {
			const denial = { ...shown, rule: verdict.rule, reason: verdict.reason };
			this.#tools.delete(callId);
			this.#call(() => this.#hooks.onStep?.({ kind: "denied", callId, denial }));
			this.#call(() => this.#hooks.onToolDenied(denial));
			return { allow: false, message: `策略拒绝（${verdict.rule}）：${verdict.reason}。不要换写法重试；确实需要的话，在最终报告里说明原因交给人决定。` };
		}
		const rule = verdict.decision === "allow" ? "unclear-step" : verdict.rule;
		const grant = action.kind === "write" ? `${rule}\0${shown.path}` : undefined;
		if (grant && this.#granted.has(grant)) return this.#intend(callId);
		let reason = verdict.decision === "allow" ? "" : verdict.reason;
		let grantKey: string | undefined;
		if (verdict.review && this.#hooks.onReview) {
			const { why, scripts, missing, change } = verdict.review;
			let said: StepVerdict;
			try {
				said = await this.#hooks.onReview({ ...shown, ...(action.cwd ? { cwd: guard.display(".", action.cwd) } : {}), why, listed: verdict.decision !== "allow", ...(scripts?.length ? { scripts } : {}), ...(missing?.length ? { missing } : {}), ...(change === undefined ? {} : { change }) });
			} catch (err) {
				said = { allow: false, reason: `过滤没有跑成：${errorText(err)}。${why}` };
			}
			if (this.#settled || this.#stop) return { allow: false, message: "这次运行已经结束" };
			this.#touch();
			if (said.allow) {
				// 谁放行的要能查到；审计写不进去就不许执行
				if (said.by !== "none") this.#audit({ kind: "approval.decision", callId, summary: label, rule, verdict: "allow", approver: said.by });
				return this.#intend(callId);
			}
			({ reason, grantKey } = said);
		} else if (verdict.decision === "allow") return this.#intend(callId);
		const answer = await this.#ask(callId, shown, label, reason, rule, grantKey);
		if (!answer.allow) return answer;
		if (grant) this.#granted.add(grant);
		return this.#intend(callId);
	}

	/** 先记下打算做什么再放行：中断后才说得出哪些做过、哪些不知道做没做 */
	#intend(callId: string): Authorization {
		this.#effect(callId);
		return this.#stop ? { allow: false, message: "这次运行已经结束" } : { allow: true };
	}

	#effect(callId: string, ok?: boolean): void {
		const action = this.#tools.get(callId);
		if (!action || (action.kind !== "bash" && action.kind !== "write") || (action.command && isReadOnlyCommand(action.command))) return;
		const command = action.kind === "bash";
		this.#call(() => this.#hooks.onEffect?.({ callId, command, action: command ? action.command! : `${action.tool}: ${(action.paths ?? []).join("、")}`, ...(ok === undefined ? {} : { ok }) }));
	}

	#ask(callId: string, shown: { command?: string; path?: string }, label: string, reason: string, rule: string, grantKey: string | undefined): Promise<Authorization> {
		const { approvalTimeoutMs } = this.#deps.config;
		const approvalId = `${this.spec.runId}-${++this.#approvals}`;
		const expiresAt = Date.now() + approvalTimeoutMs;
		this.#audit({ kind: "approval.request", callId, summary: label, rule });
		return new Promise((done) => {
			const timer = setTimeout(() => finish(false, undefined), approvalTimeoutMs);
			const finish = (allow: boolean, actor: string | undefined) => {
				if (!this.#pending.delete(approvalId)) return;
				clearTimeout(timer);
				this.#tick = Date.now();
				this.#lastSeen = this.#tick;
				try {
					this.#audit({ kind: "approval.decision", callId, summary: label, rule, verdict: allow ? "allow" : "deny", ...(actor ? { approver: actor } : {}) });
				} catch {
					allow = false; // 留不下痕就不放行
				}
				if (!allow) this.#tools.delete(callId);
				done(allow ? { allow: true } : { allow: false, message: actor ? `${actor} 拒绝了这一步，请换别的做法，或在最终报告里说明` : "没有人在时限内批准这一步，按拒绝处理；跳过它，并在最终报告里说明" });
			};
			// 先登记再通知：答复可能在通知的回调里就来了
			this.#pending.set(approvalId, { finish });
			this.#call(() => this.#hooks.onApproval({ approvalId, summary: label, ...(shown.command ? { command: shown.command } : {}), ...(shown.path ? { path: shown.path } : {}), reason, expiresAt, ...(grantKey ? { grantKey } : {}) }));
		});
	}

	#toolEnd(callId: string, ok: boolean): void {
		const action = this.#tools.get(callId);
		if (!action) return;
		this.#effect(callId, ok);
		this.#tools.delete(callId);
		const command = action.command;
		const tool = action.kind === "bash" ? "bash" : action.tool;
		this.#audit({ kind: "tool.result", callId, summary: clip(`${tool} ${ok ? "完成" : "失败"}`, 200), tool, ok });
		this.#call(() => this.#hooks.onStep?.({ kind: "tool", phase: "end", callId, tool, ...(command ? { command } : {}), ok }));
	}

	async resolveApproval(approvalId: string, allow: boolean, actor: string): Promise<void> {
		if (this.#remote && !this.#settled) return this.#remote.resolveApproval(approvalId, allow, actor);
		const pending = this.#pending.get(approvalId);
		if (!pending) throw new TnaError("conflict", "审批不存在或已经处理");
		if (allow && !(this.spec.approvers ?? []).includes(actor)) throw new TnaError("forbidden", `${actor} 不在这次运行的审批人里`);
		pending.finish(allow, actor);
	}

	async abort(): Promise<void> {
		if (this.#settled) return;
		this.#halt("abort");
		await this.#remote?.abort();
		await this.result;
	}

	async detach(): Promise<void> {
		this.#halt("close");
		await this.result;
	}
}

export class AgentExecutor implements Executor {
	readonly git: WorkspaceGit;
	readonly #config: AgentExecutorConfig;
	readonly #store: Store;
	readonly #stateDir: string;
	readonly #bridge = new Bridge();
	readonly #active = new Map<string, AgentRun>();
	#closed = false;

	constructor(config: AgentExecutorConfig) {
		sweepOnce();
		for (const name of sweepForks()) void config.boxes?.existing(`counter/${name}`).remove();
		if (!config.agents.some((a) => a.id === config.defaultAgent) && !config.remotes?.[config.defaultAgent]) throw new TnaError("invalid_input", `没有配置默认 agent：${config.defaultAgent}`);
		this.#config = config;
		const stateDir = resolve(config.stateDir ?? `${resolve(config.workspaceRoot)}.tna-state`);
		this.#stateDir = stateDir;
		this.#store = new Store(stateDir);
		mkdirSync(config.workspaceRoot, { recursive: true, mode: 0o700 });
		this.git = new WorkspaceGit({
			workspaceRoot: config.workspaceRoot, repos: config.repos, backend: { kind: "agent" },
			...(config.maxDiffBytes ? { maxDiffBytes: config.maxDiffBytes } : {}),
		}, stateDir);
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
		const run = new AgentRun({ config: this.#config, stateDir: this.#stateDir, store: this.#store, git: this.git, bridge: this.#bridge, openBox: (ref, use, kit) => this.#openBox(ref, use, kit) }, spec, hooks);
		this.#active.set(spec.sessionRef, run);
		void run.result.then(() => this.#active.delete(spec.sessionRef));
		return run;
	}

	/** 工作区的绝对路径：接管到本机编辑器用 */
	workspacePath(sessionRef: string): string {
		this.git.session(sessionRef);
		return resolve(this.#config.workspaceRoot, sessionRef);
	}

	async exec(sessionRef: string, command: string, timeoutMs: number): Promise<ExecResult> {
		const workspace = this.workspacePath(sessionRef);
		const opened = await this.#openBox(sessionRef, CHECKS);
		if (opened?.fresh) {
			const { repo } = this.git.session(sessionRef);
			const setup = this.#config.repos[repo]?.setup;
			const done = setup ? await runShell(setup, workspace, SETUP_TIMEOUT_MS, { box: opened.box }) : undefined;
			if (done && done.code !== 0) {
				await opened.box.remove();
				return { ...done, stderr: `准备验收沙箱失败（${setup}）\n${done.stderr}`, timedOut: done.code === TIMEOUT_CODE };
			}
		}
		const result = await runShell(command, workspace, timeoutMs, { box: opened?.box });
		return { ...result, timedOut: result.code === TIMEOUT_CODE };
	}

	/** 副本与验收命令在同一种环境里：开了沙箱就另开一个，装一遍依赖 */
	fork(sessionRef: string, signal: AbortSignal): Promise<Fork> {
		const { boxes, repos } = this.#config;
		return openFork(this.workspacePath(sessionRef), signal, boxes && (async (dir, name) => {
			const { box } = await boxes.open(`counter/${name}`, { mounts: [dir] });
			const setup = repos[this.git.session(sessionRef).repo]?.setup;
			const done = setup ? await runShell(setup, dir, SETUP_TIMEOUT_MS, { box, signal }) : undefined;
			if (!done || done.code === 0) return box;
			await box.remove();
			throw new Error(`准备副本的沙箱失败（${setup}）`);
		}));
	}

	async #openBox(sessionRef: string, use: string, kit?: string): Promise<{ box: Box; fresh: boolean } | undefined> {
		const { boxes, workspaceRoot } = this.#config;
		if (!boxes) return undefined;
		const session = this.#store.read<AgentSession>("agent-sessions", sessionRef);
		// 先记名字再创建：中途崩了也知道要删哪个
		if (session && !session.boxes?.includes(use)) this.#store.write("agent-sessions", sessionRef, { ...session, boxes: [...(session.boxes ?? []), use] });
		return boxes.open(boxKey(sessionRef, use), { mounts: [join(resolve(workspaceRoot), sessionRef)], ...(kit ? { kit } : {}) });
	}

	diff(sessionRef: string): Promise<WorkspaceDiff> {
		return this.git.withSnapshot(sessionRef, async (snapshot) => snapshot.diff);
	}

	relays(repo: string): boolean {
		return this.git.relays(repo);
	}

	async rebase(sessionRef: string, base: WorkBase | null): Promise<string[]> {
		if (this.#active.has(sessionRef)) throw new TnaError("conflict", "会话里还有进行中的运行");
		const conflicts = await this.git.rebase(sessionRef, base);
		resetGitDir(this.workspacePath(sessionRef), this.#store.read<AgentSession>("agent-sessions", sessionRef)?.gitConfig);
		return conflicts;
	}

	async release(sessionRef: string): Promise<void> {
		if (!ID.test(sessionRef)) throw new TnaError("invalid_input", "非法的 sessionRef");
		if (this.#active.has(sessionRef)) throw new TnaError("conflict", "会话里还有进行中的运行");
		const record = this.#store.read<SessionRecord>("sessions", sessionRef);
		if (!record || record.released) return;
		const { boxes, remotes } = this.#config;
		const session = this.#store.read<AgentSession>("agent-sessions", sessionRef);
		if (boxes) await Promise.all((session?.boxes ?? []).map((use) => boxes.existing(boxKey(sessionRef, use)).remove()));
		for (const id of session?.remotes ?? []) await remotes?.[id]?.release(sessionRef);
		rmSync(join(this.#config.workspaceRoot, sessionRef), { recursive: true, force: true });
		rmSync(join(this.#stateDir, CONVERSATIONS, sessionRef), { recursive: true, force: true });
		this.git.forget(sessionRef);
		this.#store.write("sessions", sessionRef, { ...record, released: true });
	}

	/** 停掉所有 agent；重启后各任务带着原会话续跑 */
	async close(): Promise<void> {
		this.#closed = true;
		// 先标记再断开：远程的运行还在继续，不能记成有了结果
		const runs = [...this.#active.values()].map((run) => run.detach());
		await Promise.all([...Object.values(this.#config.remotes ?? {}).map((r) => r.close()), ...runs]);
		await this.#bridge.close();
	}
}
