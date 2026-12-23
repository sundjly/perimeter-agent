/**
 * Claude Code 的 SessionStart 钩子：本机 TNA 在运行就把这个项目记下的记忆带进人自己开的会话。
 * 没在运行、认不出项目、出错都什么也不说，只有服务在却等不到时说一声；绝不启动服务。单独成文件：开会话时少加载一些。
 */
import { existsSync } from "node:fs";
import { homedir } from "node:os";
import { join } from "node:path";
import { ts } from "../../../web/tna/i18n.js";
import { AGENT_MARK } from "../agents/proc.ts";
import { identify } from "../evidence/local.ts";
import type { SessionMemory } from "../orchestrator/session-memory.ts";
import { Client } from "./client.ts";
import { running } from "./daemon.ts";
import { openHome } from "./home.ts";

/** 人在等着：从进程启动算起，问不到就算了。平时一秒内，机器忙时要留够；没在运行的不会等到这里 */
export const SESSION_BUDGET_MS = 4000;

export async function onSessionStart(input: { cwd?: unknown; session_id?: unknown }, command: () => Promise<string>, env: NodeJS.ProcessEnv = process.env): Promise<object | undefined> {
	// TNA 派的运行提示词里已经带了记忆
	if (env[AGENT_MARK] || !existsSync(join(env.TNA_HOME ?? join(homedir(), ".tna"), "run.json"))) return undefined;
	const home = openHome(env);
	const server = running(home);
	const at = server && identify(typeof input.cwd === "string" && existsSync(input.cwd) ? input.cwd : process.cwd());
	if (!at) return undefined;
	const run = await command();
	const deadline = Date.now() + Math.max(200, Math.floor(SESSION_BUDGET_MS - process.uptime() * 1000));
	const found = await new Client({ url: server.url, where: "local" }, home).json("POST", "/memories/session", {
		body: { ...at, session: (typeof input.session_id === "string" ? input.session_id : "").slice(0, 128), run },
		signal: AbortSignal.timeout(Math.max(1, deadline - Date.now())),
	}).catch((err: unknown) => {
		// 平时有、这次没有，人会以为 agent 知道：说一声
		if (Date.now() >= deadline - 50) return undefined;
		throw err;
	}) as SessionMemory | undefined;
	if (!found) return { systemMessage: `TNA: ${ts("服务太忙，这次没带上项目记忆")}` };
	if (!found.text) return undefined;
	return {
		hookSpecificOutput: { hookEventName: "SessionStart", additionalContext: found.text },
		systemMessage: `TNA: ${ts(`带进 ${found.count} 条项目记忆；看用了什么：${run} context show ${found.manifestId}`)}`,
	};
}
