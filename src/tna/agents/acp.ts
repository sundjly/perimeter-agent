/**
 * ACP（Agent Client Protocol）驱动：OpenCode、Gemini CLI、Goose 等任何实现该协议的 agent。
 * 约束只有一条：会改东西的动作必须先发 session/request_permission。不问就做的 agent 管不住，直接停。
 */
import { unwrapShell } from "./guard.ts";
import { spawnAgent } from "./proc.ts";
import { RpcError, RpcPeer } from "./rpc.ts";
import { type AgentResult, type AgentRunContext, type ToolAction, ZERO } from "./types.ts";

const CALL_TIMEOUT_MS = 60_000;
/** 各家没有归到标准类别里的内部动作 */
const META = /^(todo(write|read)?|task|skill|question|plan|think|switch_mode)$/i;

interface ToolCall {
	toolCallId: string;
	title?: string;
	kind?: string;
	status?: string;
	rawInput?: Record<string, unknown>;
	locations?: { path: string }[];
	content?: { type: string; path?: string; oldText?: string | null; newText?: string }[];
}

export function acpAction(call: ToolCall, name: string): ToolAction {
	const input = call.rawInput ?? {};
	const paths = [...new Set([
		...(call.locations ?? []).map((l) => l.path),
		...(call.content ?? []).flatMap((c) => (c.type === "diff" && c.path ? [c.path] : [])),
		...["filePath", "filepath", "file_path", "path", "newPath", "destination"].flatMap((k) => (typeof input[k] === "string" && input[k] ? [input[k]] : [])),
	])];
	const command = Array.isArray(input.command) ? input.command.join(" ") : typeof input.command === "string" ? input.command : undefined;
	const tool = name || call.title || call.kind || "unknown";
	switch (call.kind) {
		case "execute": return { kind: "bash", tool, command: unwrapShell(command ?? ""), ...(typeof input.cwd === "string" ? { cwd: input.cwd } : {}) };
		case "read": return { kind: "read", tool, paths };
		case "search": {
			const root = paths[0] ?? ".";
			const filters = ["include", "glob", ...(/glob/i.test(tool) ? ["pattern"] : [])].flatMap((k) => (typeof input[k] === "string" ? [`${root}/${input[k]}`] : []));
			return { kind: "read", tool, paths: [root, ...paths.slice(1), ...filters] };
		}
		case "edit": case "delete": case "move": {
			const diffs = (call.content ?? []).filter((c) => c.type === "diff" && typeof c.newText === "string");
			return { kind: "write", tool, paths, ...(diffs.length ? { content: JSON.stringify(diffs.map(({ path, oldText, newText }) => ({ path, oldText, newText }))) } : {}) };
		}
		case "fetch": return { kind: "web", tool, ...(typeof input.url === "string" ? { command: input.url } : {}) };
		case "think": case "switch_mode": return { kind: "meta", tool };
		default:
			if (/^(mcp__)?tna[_/]/.test(tool)) return { kind: "tna", tool };
			return META.test(tool) ? { kind: "meta", tool } : { kind: "other", tool };
	}
}

/** OpenCode 默认什么都不问，要用配置打开逐项许可 */
function vendorEnv(command: string): Record<string, string> {
	return /(^|\/)opencode(\.exe)?$/.test(command) ? { OPENCODE_CONFIG_CONTENT: JSON.stringify({ permission: { "*": "ask" }, share: "disabled", autoupdate: false }) } : {};
}

export async function runAcp(context: AgentRunContext): Promise<AgentResult> {
	const { agent, oneShot, conversation } = context;
	const { child, exited, stderr, stop } = spawnAgent(context, agent.args, vendorEnv(agent.command));
	const calls = new Map<string, ToolCall & { name: string }>();
	const asked = new Set<string>();
	let sessionId = "";
	let replaying = false;
	let reply = "";
	let spent = conversation?.totals.cost ?? 0;
	let settle: (result: AgentResult) => void = () => {};
	const finished = new Promise<AgentResult>((done) => { settle = done; });

	const merge = (update: ToolCall): ToolCall & { name: string } => {
		const known = calls.get(update.toolCallId);
		const defined = Object.fromEntries(Object.entries(update).filter(([, v]) => v !== undefined && v !== null));
		// 有的 agent 在许可请求里只给空的参数，先前更新里的才全
		const rawInput = { ...known?.rawInput, ...update.rawInput };
		const locations = update.locations?.length ? update.locations : known?.locations;
		const merged = { ...known, ...defined, rawInput, ...(locations ? { locations } : {}), name: known?.name ?? update.title ?? "" } as ToolCall & { name: string };
		calls.set(update.toolCallId, merged);
		return merged;
	};

	const peer = new RpcPeer(child.stdout, child.stdin, {
		touch: context.touch,
		onRequest: async (method, params) => {
			if (method !== "session/request_permission") throw new RpcError(`不支持的请求：${method}`, -32601);
			// 许可请求可能先于带完整参数的那条更新到达
			await new Promise((r) => setTimeout(r, 20));
			const call = merge(params.toolCall as ToolCall);
			asked.add(call.toolCallId);
			const verdict = await context.authorize(call.toolCallId, acpAction(call, call.name));
			const options = params.options as { optionId: string; kind: string }[];
			const pick = options.find((o) => o.kind === (verdict.allow ? "allow_once" : "reject_once"));
			// 不选「总是允许」：以后的动作仍要逐个裁决
			return { outcome: pick ? { outcome: "selected", optionId: pick.optionId } : { outcome: "cancelled" } };
		},
		onNotification: (method, params) => {
			if (method !== "session/update" || replaying || (sessionId && params.sessionId !== sessionId)) return;
			const { update } = params;
			switch (update.sessionUpdate) {
				case "agent_message_chunk":
					if (!reply) context.onModel("first");
					if (update.content?.type === "text") reply += update.content.text;
					break;
				case "tool_call": case "tool_call_update": {
					if (update.sessionUpdate === "tool_call" && reply.trim()) {
						context.onText(reply.trim());
						context.onModel("end");
						// 最终答复是最后一次工具调用之后的那段
						reply = "";
					}
					const call = merge(update as ToolCall);
					if (call.status !== "completed" && call.status !== "failed") break;
					if (asked.has(call.toolCallId)) context.onToolEnd(call.toolCallId, call.status === "completed");
					else if (call.status === "completed" && /^(execute|edit|delete|move)$/.test(call.kind ?? "")) {
						settle({ kind: "failed", reason: "这个 agent 没有先请求许可就执行了操作，已停止；请在它的设置里打开逐项许可" });
					}
					break;
				}
				case "usage_update": {
					const amount = update.cost?.currency === "USD" || update.cost?.currency === undefined ? update.cost?.amount : undefined;
					if (typeof amount === "number" && amount > spent) {
						context.onUsage({ ...ZERO, cost: amount - spent });
						spent = amount;
						if (!oneShot) context.onConversation({ id: sessionId, totals: { ...ZERO, cost: spent } });
					}
					break;
				}
			}
		},
	}, { jsonrpc: true });

	void exited.then(({ code, signal, error }) => {
		const detail = error ?? stderr().slice(-600);
		settle(error || (code !== 0 && !sessionId) ? { kind: "failed", reason: `agent 启动失败：${detail || `退出码 ${code}`}` } : { kind: "lost", reason: `agent 意外退出（${signal ?? code}）${detail ? `：${detail}` : ""}` });
	});

	const drive = async (): Promise<void> => {
		const { agentCapabilities: can } = await peer.call("initialize", {
			protocolVersion: 1, clientInfo: { name: "tna", version: "1.0.0" },
			clientCapabilities: { fs: { readTextFile: false, writeTextFile: false }, terminal: false },
		}, CALL_TIMEOUT_MS);
		const mcpServers = context.mcp && can?.mcpCapabilities?.http
			? [{ type: "http", name: "tna", url: context.mcp.url, headers: [{ name: "Authorization", value: `Bearer ${context.mcp.token}` }] }] : [];
		let opened: { sessionId?: string; configOptions?: { id: string; category?: string; currentValue?: string }[] };
		if (conversation) {
			const method = can?.sessionCapabilities?.resume ? "session/resume" : can?.loadSession ? "session/load" : undefined;
			if (!method) return settle({ kind: "failed", reason: "这个 agent 不支持续接会话", resumeLost: true });
			try {
				// load 会把旧内容重放一遍，不算本次的
				replaying = true;
				opened = await peer.call(method, { sessionId: conversation.id, cwd: context.cwd, mcpServers }, CALL_TIMEOUT_MS) ?? {};
				sessionId = conversation.id;
			} catch (err) {
				if (err instanceof RpcError) return settle({ kind: "failed", reason: "找不到之前的会话", resumeLost: true });
				throw err;
			} finally {
				replaying = false;
			}
		} else {
			opened = await peer.call("session/new", { cwd: context.cwd, mcpServers }, CALL_TIMEOUT_MS);
			sessionId = opened.sessionId!;
		}
		if (!oneShot) context.onConversation({ id: sessionId, totals: { ...ZERO, cost: spent } });
		const model = context.model ?? agent.model;
		const option = opened.configOptions?.find((o) => o.category === "model" || o.id === "model");
		if (model && option && option.currentValue !== model) await peer.call("session/set_config_option", { sessionId, configId: option.id, value: model }, CALL_TIMEOUT_MS);
		const text = oneShot ? `${oneShot.system}\n\n${context.prompt}` : context.prompt;
		const result = await peer.call("session/prompt", { sessionId, prompt: [{ type: "text", text }] });
		const { usage } = result as { usage?: { inputTokens?: number; outputTokens?: number; cachedReadTokens?: number; thoughtTokens?: number } };
		if (usage) context.onUsage({ input: usage.inputTokens ?? 0, output: (usage.outputTokens ?? 0) + (usage.thoughtTokens ?? 0), cacheRead: usage.cachedReadTokens ?? 0, cost: 0 });
		context.onModel("end");
		if (reply.trim()) context.onText(reply.trim());
		settle(result.stopReason === "end_turn" ? { kind: "completed", text: reply.trim() } : { kind: "failed", reason: `agent 提前停止：${result.stopReason}` });
	};
	try {
		drive().catch((err: unknown) => settle({ kind: "failed", reason: `agent 协议错误：${err instanceof Error ? err.message : String(err)}` }));
		return await finished;
	} finally {
		await stop();
	}
}
