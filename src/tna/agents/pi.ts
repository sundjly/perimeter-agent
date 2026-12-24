/**
 * pi 驱动：TNA 自带的 agent。宿主进程（pi-host）里跑 pi 的 durable harness，每次工具调用先来这里问。
 *
 * 模型密钥只从标准输入给宿主进程，它执行的命令拿不到。开了沙箱时宿主进程仍在本机
 * （读写文件只限工作区，逐个过策略），命令全部进沙箱，所以密钥不必交给沙箱。
 */
import { randomUUID } from "node:crypto";
import { existsSync, mkdirSync } from "node:fs";
import { extname, join } from "node:path";
import type { Launch, PiAskParams, PiResult, PiRunParams, PiUsage } from "./pi-host.ts";
import { agentEnv, boxEnv, spawnAgent } from "./proc.ts";
import { RpcError, RpcPeer } from "./rpc.ts";
import { type AgentResult, type AgentRunContext, type ToolAction, ZERO } from "./types.ts";

/** 各家模型的密钥与接口地址 */
const MODEL_ENV = /(_API_KEY$|^HF_TOKEN$|^ANTHROPIC_OAUTH_TOKEN$|^COPILOT_GITHUB_TOKEN$|^OLLAMA_HOST$|^(AZURE_OPENAI|CLOUDFLARE|GOOGLE_CLOUD)_)/;

/** 过长的命令输出存在这里，pi 要能读回来 */
export const SPILL = "spill";

interface Ask { callId: string; tool: string; own: boolean; path?: string; command?: string; content?: string }

function actionOf({ tool, own, path, command, content }: Ask): ToolAction {
	if (own) return { kind: "tna", tool };
	if (tool === "bash") return { kind: "bash", tool, ...(command === undefined ? {} : { command }) };
	const kind = tool === "read" ? "read" : tool === "write" || tool === "edit" ? "write" : "other";
	return { kind, tool, ...(path === undefined ? {} : { paths: [path] }), ...(kind === "write" && content !== undefined ? { content } : {}) };
}

const definite = (env: NodeJS.ProcessEnv): Record<string, string> => Object.fromEntries(Object.entries(env).flatMap(([k, v]) => (v === undefined ? [] : [[k, v]])));

export async function runPi(context: AgentRunContext): Promise<AgentResult> {
	const { agent, oneShot, conversation, box } = context;
	const chosen = context.model ?? agent.model;
	if (!chosen) return { kind: "failed", reason: "pi 没有配置模型：在配置里给它写上 model，如 openrouter/anthropic/claude-sonnet-5.6" };
	const id = conversation?.id ?? randomUUID();
	const session = join(context.sessionDir, `${id}.sqlite`);
	if (conversation && !existsSync(session)) return { kind: "failed", reason: "找不到之前的会话", resumeLost: true };
	const spill = join(context.runDir, SPILL);
	mkdirSync(spill, { recursive: true, mode: 0o700 });
	if (!oneShot) mkdirSync(context.sessionDir, { recursive: true, mode: 0o700 });

	const host = join(import.meta.dirname, `pi-host${extname(import.meta.filename)}`);
	const proxied = process.env.HTTPS_PROXY ?? process.env.https_proxy;
	const { child, exited, stderr, stop } = spawnAgent({ agent: { ...agent, command: process.execPath, passEnv: [], env: {} }, cwd: context.cwd, signal: context.signal, onSpawn: context.onSpawn }, ["--disable-warning=ExperimentalWarning", host], {
		TMPDIR: spill, ...(proxied ? { NODE_USE_ENV_PROXY: "1" } : {}), ...(process.env.ELECTRON_RUN_AS_NODE ? { ELECTRON_RUN_AS_NODE: "1" } : {}),
	});
	let spoke = false;
	const peer = new RpcPeer(child.stdout, child.stdin, {
		touch: () => { spoke = true; context.touch(); },
		onRequest: async (method, params) => {
			if (method !== "authorize") throw new RpcError(`不支持的请求：${method}`, -32601);
			const ask = params as Ask;
			const verdict = await context.authorize(String(ask.callId), actionOf(ask));
			if (!verdict.allow || !box || ask.tool !== "bash" || !ask.command) return verdict;
			const { command, args, env } = box.launch("bash", ["-lc", ask.command], { cwd: context.cwd, env: boxEnv({ passEnv: agent.passEnv, env: agent.env }) });
			return { allow: true, launch: { command, args, env: definite(env) } satisfies Launch };
		},
		onNotification: (method, params) => {
			switch (method) {
				case "usage": context.onUsage(params as PiUsage); break;
				case "text": context.onText(String(params.text)); break;
				case "model": context.onModel(params.phase as "first" | "end"); break;
				case "toolEnd": context.onToolEnd(String(params.callId), params.ok === true); break;
			}
		},
	}, { jsonrpc: false });
	const model = {
		model: chosen, ...(agent.baseUrl ? { baseUrl: agent.baseUrl } : {}), ...(agent.keyEnv ? { keyEnv: agent.keyEnv } : {}), ...(agent.prices ? { prices: agent.prices } : {}), ...(agent.keyFile ? { keyFile: agent.keyFile } : {}),
		secrets: definite(Object.fromEntries(Object.entries({ ...process.env, ...agent.env }).filter(([name]) => MODEL_ENV.test(name) || name === agent.keyEnv))),
	};
	try {
		if (!oneShot) context.onConversation({ id, totals: ZERO });
		const answer = oneShot
			? peer.call<PiResult>("ask", { ...model, system: oneShot.system, prompt: context.prompt } satisfies PiAskParams)
			: peer.call<PiResult>("run", {
				...model, cwd: context.cwd, prompt: context.prompt, session, readOnly: context.readOnly,
				env: definite(agentEnv("pi", { passEnv: agent.passEnv, env: agent.env })),
				...(context.maxCostUsd === undefined ? {} : { maxCostUsd: Math.max(0.01, context.maxCostUsd) }), ...(context.mcp ? { mcp: context.mcp } : {}),
			} satisfies PiRunParams);
		const result = await answer;
		return "error" in result ? { kind: "failed", reason: `pi 报错：${result.error}` } : { kind: "completed", text: result.text };
	} catch {
		const { code, signal, error } = await exited;
		const detail = error ?? stderr().slice(-600);
		if (!spoke && !context.signal.aborted) return { kind: "failed", reason: `pi 启动失败：${detail || `退出码 ${code}`}` };
		return { kind: "lost", reason: `pi 意外退出（${signal ?? code}）${detail ? `：${detail}` : ""}` };
	} finally {
		await stop();
		await box?.stop();
	}
}
