/** 找出这台机器上装了哪些编码 agent，以及能不能用。 */
import { execFile } from "node:child_process";
import { accessSync, constants, existsSync } from "node:fs";
import { homedir } from "node:os";
import { delimiter, join } from "node:path";
import type { AgentConfig, AgentKind } from "./types.ts";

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
}

const home = (...path: string[]) => join(homedir(), ...path);
const env = (name: string) => Boolean(process.env[name]);

/** 顺序即默认优先级 */
export const KNOWN_AGENTS: readonly KnownAgent[] = [
	{
		id: "claude", name: "Claude Code", kind: "claude", command: "claude", args: [], minVersion: "2.1.0", loginHint: "运行 claude，再输入 /login",
		// macOS 存在钥匙串里，文件不在不代表没登录
		loggedIn: () => (env("ANTHROPIC_API_KEY") || env("ANTHROPIC_AUTH_TOKEN") || env("CLAUDE_CODE_OAUTH_TOKEN") || existsSync(join(process.env.CLAUDE_CONFIG_DIR ?? home(".claude"), ".credentials.json")) ? true : process.platform === "darwin" ? undefined : false),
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
}

export async function detectAgents(known: readonly KnownAgent[] = KNOWN_AGENTS): Promise<DetectedAgent[]> {
	const found = await Promise.all(known.map(async (agent): Promise<DetectedAgent | undefined> => {
		const path = findCommand(agent.command);
		if (!path) return undefined;
		const output = await new Promise<string>((done) => execFile(path, ["--version"], { timeout: 10_000 }, (_err, stdout) => done(stdout)));
		const version = /\d+\.\d+\.\d+/.exec(output)?.[0];
		const signedIn = agent.loggedIn?.();
		return { ...agent, path, outdated: Boolean(version && agent.minVersion && olderThan(version, agent.minVersion)), ...(version ? { version } : {}), ...(signedIn === undefined ? {} : { signedIn }) };
	}));
	return found.filter((a) => a !== undefined);
}

export const toConfig = ({ id, kind, command, args }: KnownAgent): AgentConfig => ({ id, kind, command, args: [...args], passEnv: [], env: {} });
