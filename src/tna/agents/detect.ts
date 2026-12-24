/** 找出这台机器上装了哪些编码 agent，以及能不能用。 */
import { execFile } from "node:child_process";
import { accessSync, constants, existsSync } from "node:fs";
import { homedir } from "node:os";
import { delimiter, join } from "node:path";
import { findPi, type Tuning } from "./pi-keys.ts";
import type { AgentKind } from "./types.ts";

export interface KnownAgent {
	id: string;
	name: string;
	kind: AgentKind;
	command: string;
	args: string[];
	/** 测试过的最低版本 */
	minVersion?: string;
	loginHint: string;
	loggedIn?: () => boolean | undefined;
	/** 登录信息不在常见的地方（云上的密钥、公司的代理）时问它自己；只在上面看不到时才问 */
	askLogin?: string[];
}

const home = (...path: string[]) => join(homedir(), ...path);
const env = (name: string) => Boolean(process.env[name]);

/** 顺序即默认优先级 */
export const KNOWN_AGENTS: readonly KnownAgent[] = [
	{
		id: "claude", name: "Claude Code", kind: "claude", command: "claude", args: [], minVersion: "2.1.0", loginHint: "运行 claude，再输入 /login",
		// macOS 存在钥匙串里，文件不在不代表没登录
		loggedIn: () => (env("ANTHROPIC_API_KEY") || env("ANTHROPIC_AUTH_TOKEN") || env("CLAUDE_CODE_OAUTH_TOKEN") || existsSync(join(process.env.CLAUDE_CONFIG_DIR ?? home(".claude"), ".credentials.json")) ? true : process.platform === "darwin" ? undefined : false),
		askLogin: ["auth", "status"],
	},
	{
		id: "codex", name: "Codex", kind: "codex", command: "codex", args: [], minVersion: "0.170.0", loginHint: "运行 codex login",
		loggedIn: () => env("OPENAI_API_KEY") || env("CODEX_API_KEY") || existsSync(join(process.env.CODEX_HOME ?? home(".codex"), "auth.json")),
	},
	{ id: "opencode", name: "OpenCode", kind: "acp", command: "opencode", args: ["acp"], minVersion: "1.0.0", loginHint: "运行 opencode auth login" },
	{ id: "gemini", name: "Gemini CLI", kind: "acp", command: "gemini", args: ["--experimental-acp"], loginHint: "运行 gemini 并登录" },
	{ id: "goose", name: "Goose", kind: "acp", command: "goose", args: ["acp"], loginHint: "运行 goose configure" },
];

export function findCommand(command: string, path = process.env.PATH ?? ""): string | undefined {
	for (const dir of path.split(delimiter).filter(Boolean)) {
		const file = join(dir, command);
		try {
			accessSync(file, constants.X_OK);
			return file;
		} catch {
			// 继续找
		}
	}
	return undefined;
}

const parts = (version: string): number[] => version.split(".").map(Number);
export function olderThan(version: string, minimum: string): boolean {
	const [a, b] = [parts(version), parts(minimum)];
	for (let i = 0; i < 3; i++) if ((a[i] ?? 0) !== (b[i] ?? 0)) return (a[i] ?? 0) < (b[i] ?? 0);
	return false;
}

export interface DetectedAgent extends KnownAgent {
	path: string;
	version?: string;
	outdated: boolean;
	/** undefined = 看不出来 */
	signedIn?: boolean;
	/** 只有 pi 有：模型从哪来、默认用哪几个 */
	pi?: { provider: string; source: string; ambient: boolean; tuning: Tuning };
}

/** 旧版本没有这个子命令，或者答不上来：当作不知道 */
const saysSignedIn = (path: string, args: string[]): Promise<boolean | undefined> => new Promise((done) => {
	execFile(path, args, { timeout: 10_000 }, (_err, stdout) => {
		const said = /"loggedIn"\s*:\s*(true|false)/.exec(stdout)?.[1];
		done(said === undefined ? undefined : said === "true");
	});
});

/** TNA 自带的：有模型密钥或本机模型就能用，不用装 */
const PI: KnownAgent = { id: "pi", name: "pi", kind: "pi", command: "pi", args: [], loginHint: "运行 tna key openrouter" };

/** pi 排在最后：装好的 agent 用的是各自的订阅，pi 多半按量计费 */
export async function detectAgents(keyFile?: string): Promise<DetectedAgent[]> {
	const pi = findPi(keyFile);
	const found = await Promise.all(KNOWN_AGENTS.map(async (agent): Promise<DetectedAgent | undefined> => {
		const path = findCommand(agent.command);
		if (!path) return undefined;
		const output = await new Promise<string>((done) => execFile(path, ["--version"], { timeout: 10_000 }, (_err, stdout) => done(stdout)));
		const version = /\d+\.\d+\.\d+/.exec(output)?.[0];
		const seen = agent.loggedIn?.();
		const signedIn = seen === true || !agent.askLogin ? seen : await saysSignedIn(path, agent.askLogin) ?? seen;
		return { ...agent, path, outdated: Boolean(version && agent.minVersion && olderThan(version, agent.minVersion)), ...(version ? { version } : {}), ...(signedIn === undefined ? {} : { signedIn }) };
	}));
	const access = await pi;
	return [...found.filter((a) => a !== undefined), ...(access ? [{ ...PI, path: "", outdated: false, signedIn: true, pi: access }] : [])];
}
