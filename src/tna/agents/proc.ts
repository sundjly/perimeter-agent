/** 子进程：独立进程组启动、整组杀净、环境变量过滤、进程身份核对。 */
import { type ChildProcessWithoutNullStreams, execFileSync, spawn } from "node:child_process";
import type { Box } from "./sandbox.ts";
import type { AgentKind, AgentRunContext } from "./types.ts";

/** 看起来像凭据的一律不给；agent 自身登录需要的在 KEEP 里单独放行 */
const SECRET = /(TOKEN|SECRET|PASSWORD|PASSWD|CREDENTIAL|_KEY$|APIKEY|^GH_|^GITHUB_|^GITLAB_|^NPM_|^TNA_|^PERIMETER_|^SSH_|^GIT_|DATABASE_URL|_DSN$)/i;
/**
 * 从另一个 agent 里启动时，它的会话变量会让子 agent 误以为自己是嵌套运行。
 * 桌面应用用自带的运行时启动服务端，那个开关也不能漏给 agent：它的项目可能就是个 Electron 应用
 */
const NESTED = /^(ELECTRON_RUN_AS_NODE$|CLAUDE_CODE_(?!USE_|MAX_OUTPUT_TOKENS|OAUTH_TOKEN|SUBAGENT_MODEL)|CLAUDECODE$|CODEX_SANDBOX|NODE_TEST_CONTEXT|NODE_OPTIONS$)/;
const KEEP: Record<AgentKind, RegExp> = {
	claude: /^(ANTHROPIC_|(CLAUDE_CODE_)?MAX_(OUTPUT|THINKING)_TOKENS$|CLAUDE_CODE_USE_|CLAUDE_CODE_OAUTH_TOKEN$|CLAUDE_CONFIG_DIR$|AWS_|GOOGLE_APPLICATION_CREDENTIALS$|CLOUD_ML_REGION$)/,
	codex: /^(OPENAI_API_KEY$|OPENAI_BASE_URL$|CODEX_HOME$|CODEX_API_KEY$|CODEX_CA_CERTIFICATE$)/,
	acp: /^$/,
	// 密钥从标准输入给它：进程的环境变量，它执行的命令读得到
	pi: /^$/,
};

/** 交付只由 TNA 做：不读用户的 git 凭据，也不走 ssh */
const NO_GIT_CREDENTIALS = {
	GIT_CONFIG_GLOBAL: "/dev/null", GIT_CONFIG_NOSYSTEM: "1", GIT_TERMINAL_PROMPT: "0", GIT_SSH_COMMAND: "false", GIT_ASKPASS: "false",
	GIT_AUTHOR_NAME: "agent", GIT_AUTHOR_EMAIL: "agent@localhost", GIT_COMMITTER_NAME: "agent", GIT_COMMITTER_EMAIL: "agent@localhost",
};
/** agent 与它写的代码都带着这个标记；`tna` 命令看到它就拒绝，免得自己给自己验收 */
export const AGENT_MARK = "TNA_AGENT_RUN";

/** 给自己信得过的宿主工具（sbx）用：滤掉密钥，SSH agent 的地址也在其中 */
export const hostEnv = (): NodeJS.ProcessEnv => Object.fromEntries(Object.entries(process.env).filter(([k]) => !SECRET.test(k)));

export function agentEnv(kind: AgentKind, options: { passEnv?: readonly string[]; env?: Record<string, string>; base?: NodeJS.ProcessEnv } = {}): NodeJS.ProcessEnv {
	const base = options.base ?? process.env;
	const out: NodeJS.ProcessEnv = {};
	for (const [key, value] of Object.entries(base)) {
		if (value === undefined) continue;
		const allowed = options.passEnv?.includes(key) || KEEP[kind].test(key) || (!SECRET.test(key) && !NESTED.test(key));
		if (allowed) out[key] = value;
	}
	const noProxy = [base.NO_PROXY ?? base.no_proxy, "127.0.0.1", "localhost"].filter(Boolean).join(",");
	return {
		...out,
		NO_PROXY: noProxy, no_proxy: noProxy,
		...NO_GIT_CREDENTIALS, [AGENT_MARK]: "1", ...options.env,
	};
}

/** 沙箱里只有明确列出来的：宿主的环境一概不带，模型密钥由 sbx 的凭据代理注入 */
export function boxEnv(options: { passEnv?: readonly string[]; env?: Record<string, string> } = {}): NodeJS.ProcessEnv {
	const passed = Object.fromEntries((options.passEnv ?? []).flatMap((k) => (process.env[k] === undefined ? [] : [[k, process.env[k]!]])));
	return { ...NO_GIT_CREDENTIALS, [AGENT_MARK]: "1", ...passed, ...options.env };
}

/** 验收命令的环境：不带任何凭据，也不带 test runner 注入的变量 */
export function commandEnv(): NodeJS.ProcessEnv {
	const out: NodeJS.ProcessEnv = { [AGENT_MARK]: "1" };
	for (const key of ["PATH", "HOME", "LANG", "LC_ALL", "TMPDIR", "TZ", "SHELL", "USER"]) if (process.env[key] !== undefined) out[key] = process.env[key];
	return out;
}

/** 人在自己的仓库里手动跑测试时用：他平时跑得过的，这里也要跑得过；只滤掉凭据 */
export const testEnv = (): NodeJS.ProcessEnv => ({ CI: "1", ...Object.fromEntries(Object.entries(process.env).filter(([k]) => !SECRET.test(k) && !NESTED.test(k))) });

export function killGroup(pid: number, signal: NodeJS.Signals): void {
	try {
		process.kill(-pid, signal);
	} catch {
		// 已经没了
	}
}

const groupAlive = (pid: number): boolean => {
	try {
		process.kill(-pid, 0);
		return true;
	} catch (err) {
		return (err as NodeJS.ErrnoException).code === "EPERM";
	}
};

/** 先礼后兵，返回时整个进程组已经不在 */
export async function stopGroup(pid: number, graceMs = 3000): Promise<void> {
	killGroup(pid, "SIGTERM");
	const deadline = Date.now() + graceMs;
	while (groupAlive(pid)) {
		if (Date.now() >= deadline) {
			killGroup(pid, "SIGKILL");
			if (Date.now() >= deadline + 2000) return;
		}
		await new Promise((r) => setTimeout(r, 25));
	}
}

/** 进程号会被复用：连启动时间一起记，杀之前核对 */
export function processIdentity(pid: number): string | undefined {
	try {
		return execFileSync("ps", ["-o", "lstart=", "-p", String(pid)], { encoding: "utf8", stdio: ["ignore", "pipe", "ignore"], env: { PATH: process.env.PATH, LC_ALL: "C" } }).trim() || undefined;
	} catch {
		return undefined;
	}
}

export interface AgentProcess {
	child: ChildProcessWithoutNullStreams;
	exited: Promise<{ code: number | null; signal: NodeJS.Signals | null; error?: string }>;
	/** 标准错误的末尾，用于说明为什么失败 */
	stderr(): string;
	stop(): Promise<void>;
}

/** 按配置在本机或沙箱里启动 agent；extra 是这种 agent 固定要的环境变量，配置里写的 env 优先 */
export function spawnAgent(options: Pick<AgentRunContext, "agent" | "cwd" | "signal" | "onSpawn" | "box">, args: string[], extra: Record<string, string> = {}): AgentProcess {
	const { agent, cwd, box } = options;
	const env = { ...extra, ...agent.env };
	const { command, args: argv, env: environment } = box ? box.launch(agent.command, args, { cwd, env: boxEnv({ passEnv: agent.passEnv, env }), stdin: true })
		: { command: agent.command, args, env: agentEnv(agent.kind, { passEnv: agent.passEnv, env }) };
	const child = spawn(command, argv, { cwd, env: environment, detached: true, stdio: ["pipe", "pipe", "pipe"] });
	let tail = "";
	child.stderr.setEncoding("utf8").on("data", (text: string) => { tail = (tail + text).slice(-4000); });
	// 进程先退出时写管道会报错，结果以退出码为准
	child.stdin.on("error", () => {});
	const exited = new Promise<{ code: number | null; signal: NodeJS.Signals | null; error?: string }>((done) => {
		child.on("error", (err) => done({ code: null, signal: null, error: (err as NodeJS.ErrnoException).code === "ENOENT" ? `找不到命令 ${command}` : err.message }));
		child.on("close", (code, signal) => done({ code, signal }));
	});
	let stopping: Promise<void> | undefined;
	const stop = () => stopping ??= (async () => {
		if (child.pid) await stopGroup(child.pid);
		// 宿主这头的 sbx 退了，里面的进程不一定退：停掉整个沙箱才算收干净
		await box?.stop();
	})();
	const onAbort = () => void stop();
	options.signal.addEventListener("abort", onAbort, { once: true });
	void exited.then(() => {
		options.signal.removeEventListener("abort", onAbort);
		// 主进程走了，它留在后台的开发服务器之类也要收掉
		if (child.pid) void stopGroup(child.pid, 500);
	});
	if (child.pid) options.onSpawn(child.pid);
	if (options.signal.aborted) onAbort();
	return { child, exited, stderr: () => tail.trim(), stop };
}

export const TIMEOUT_CODE = 124;
const OUTPUT_CAP = 8 * 1024 * 1024;

/** 在工作区跑一条人确认过的命令；超时整组杀掉。失败不抛错，看退出码 */
export function runShell(command: string, cwd: string, timeoutMs: number, options: { box?: Box | undefined; signal?: AbortSignal; env?: NodeJS.ProcessEnv } = {}): Promise<{ code: number; stdout: string; stderr: string }> {
	const { box, signal } = options;
	return new Promise((done) => {
		const start = box ? box.launch("sh", ["-c", command], { cwd, env: { CI: "1", [AGENT_MARK]: "1" } }) : { command: "/bin/sh", args: ["-c", command], env: options.env ?? commandEnv() };
		const child = spawn(start.command, start.args, { cwd, env: start.env, detached: true, stdio: ["ignore", "pipe", "pipe"] });
		let stdout = "";
		let stderr = "";
		let timedOut = false;
		child.stdout.setEncoding("utf8").on("data", (d: string) => { if (stdout.length < OUTPUT_CAP) stdout += d; });
		child.stderr.setEncoding("utf8").on("data", (d: string) => { if (stderr.length < OUTPUT_CAP) stderr += d; });
		let stopping: Promise<unknown> | undefined;
		const stop = () => { stopping ??= Promise.all([child.pid ? stopGroup(child.pid, 1000) : undefined, box?.stop()]); };
		const timer = setTimeout(() => {
			timedOut = true;
			stop();
		}, timeoutMs);
		signal?.addEventListener("abort", stop, { once: true });
		if (signal?.aborted) stop();
		child.on("error", (err) => { clearTimeout(timer); done({ code: 127, stdout, stderr: err.message }); });
		child.on("exit", () => {
			// 命令留在后台的进程会占着管道，close 就永远等不到
			if (child.pid) void stopGroup(child.pid, 200);
		});
		child.on("close", (code) => { clearTimeout(timer); signal?.removeEventListener("abort", stop); void Promise.resolve(stopping).then(() => done({ code: timedOut ? TIMEOUT_CODE : code ?? 1, stdout, stderr })); });
	});
}
