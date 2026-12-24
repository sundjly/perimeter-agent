/**
 * Claude Code 驱动：`claude -p --output-format stream-json`。
 * 每个工具调用先过 PreToolUse 钩子（pre-tool-hook.ts → TNA 裁决）。钩子万一没生效，
 * 非交互模式下没被放行的写入与命令也会被 Claude Code 自己拒绝，两层都要失守才会漏。
 */
import { randomUUID } from "node:crypto";
import { readFileSync, writeFileSync } from "node:fs";
import { stripTypeScriptTypes } from "node:module";
import { extname, join } from "node:path";
import { findCommand } from "./detect.ts";
import { unwrapShell } from "./guard.ts";
import { spawnAgent } from "./proc.ts";
import { lines } from "./rpc.ts";
import { type AgentResult, type AgentRunContext, type ToolAction, ZERO } from "./types.ts";

const TOOLS = ["Bash", "BashOutput", "KillShell", "Read", "Edit", "Write", "NotebookEdit", "Glob", "Grep", "WebFetch", "WebSearch", "Agent", "Task", "TodoWrite", "Skill"];
const READ_TOOLS = ["Bash", "Read", "Glob", "Grep", "WebFetch", "WebSearch", "Agent", "Task", "TodoWrite"];
const META = new Set(["Agent", "Task", "TodoWrite", "BashOutput", "TaskOutput", "KillShell", "TaskStop", "Skill", "ToolSearch"]);

/** 要写进去的内容：Write 给全文，Edit 给前后两段 */
const changeOf = ({ file_path: _f, path: _p, notebook_path: _n, ...change }: Record<string, unknown>): { content?: string } =>
	(Object.keys(change).length ? { content: typeof change.content === "string" ? change.content : JSON.stringify(change) } : {});

const text = (value: unknown): string | undefined => (typeof value === "string" && value ? value : undefined);

export function claudeAction(tool: string, input: Record<string, unknown>, cwd?: string): ToolAction {
	const at = cwd ? { cwd } : {};
	const path = text(input.file_path) ?? text(input.notebook_path) ?? text(input.path);
	if (tool === "Bash") return { kind: "bash", tool, command: unwrapShell(text(input.command) ?? ""), ...at };
	if (tool === "Read") return { kind: "read", tool, paths: path ? [path] : [], ...at };
	if (tool === "Grep" || tool === "Glob") {
		// 模式本身也可能是个路径：glob: ".env" 会把内容搜出来
		const pattern = tool === "Glob" ? text(input.pattern) : text(input.glob);
		return { kind: "read", tool, paths: [path ?? ".", ...(pattern ? [`${path ?? "."}/${pattern}`] : [])], ...at };
	}
	if (tool === "Write" || tool === "Edit" || tool === "MultiEdit" || tool === "NotebookEdit") return { kind: "write", tool, paths: path ? [path] : [], ...changeOf(input), ...at };
	if (tool === "WebFetch" || tool === "WebSearch") return { kind: "web", tool, ...(text(input.url) ?? text(input.query) ? { command: (text(input.url) ?? text(input.query))! } : {}) };
	if (tool.startsWith("mcp__tna__")) return { kind: "tna", tool };
	if (META.has(tool)) return { kind: "meta", tool };
	return { kind: "other", tool };
}

/** 钩子收到的标准输入 */
export interface HookInput { tool_name?: unknown; tool_input?: unknown; tool_use_id?: unknown; cwd?: unknown }

interface ModelUsage { inputTokens?: number; outputTokens?: number; cacheReadInputTokens?: number; cacheCreationInputTokens?: number }
interface StreamUsage { input_tokens?: number; output_tokens?: number; cache_read_input_tokens?: number; cache_creation_input_tokens?: number }
interface Line {
	type: string;
	subtype?: string;
	session_id?: string;
	parent_tool_use_id?: string | null;
	is_error?: boolean;
	result?: string;
	errors?: string[];
	total_cost_usd?: number;
	modelUsage?: Record<string, ModelUsage>;
	message?: { id?: string; content?: { type: string; text?: string; tool_use_id?: string; is_error?: boolean }[] | string };
	event?: { type: string; message?: { id?: string }; usage?: StreamUsage };
}

function settings(context: AgentRunContext): object {
	const extension = extname(import.meta.filename);
	let script = join(import.meta.dirname, `pre-tool-hook${extension}`);
	if (context.box) {
		// 沙箱里看不到 TNA 的安装目录，Node 也可能旧到不认识类型注解
		const source = readFileSync(script, "utf8");
		script = join(context.runDir, "pre-tool-hook.mjs");
		writeFileSync(script, extension === ".ts" ? stripTypeScriptTypes(source) : source, { mode: 0o644 });
	}
	const file = join(context.runDir, "hook.json");
	writeFileSync(file, JSON.stringify(context.hook), { mode: 0o600 });
	const quote = (s: string) => `'${s.replaceAll("'", `'\\''`)}'`;
	return {
		// 用户或仓库的设置里关掉钩子，等于关掉策略
		disableAllHooks: false,
		hooks: {
			PreToolUse: [{
				matcher: "*",
				hooks: [{
					type: "command",
					// Claude Code 只把退出码 2 当成拦下：钩子自己起不来（比如没有 node）也必须算拦下
					command: `${!context.box && process.env.ELECTRON_RUN_AS_NODE ? "ELECTRON_RUN_AS_NODE=1 " : ""}${[context.box ? "node" : process.execPath, script, file].map(quote).join(" ")} || exit 2`,
					// 钩子超时会被当成没意见，必须比审批时限长
					timeout: Math.ceil(context.approvalTimeoutMs / 1000) + 3600,
				}],
			}],
		},
		includeCoAuthoredBy: false,
	};
}

/**
 * 让 agent 执行的命令看不到环境变量里的模型密钥。Linux 上要靠 bubblewrap，没装时打开它 Claude Code 会拒绝启动；
 * macOS 上没有实测过，不默认打开。要强制开关，在配置里给这个 agent 设同名的 env。
 */
export const canScrub = (): boolean => process.platform === "linux" && findCommand("bwrap") !== undefined;

export async function runClaude(context: AgentRunContext): Promise<AgentResult> {
	const { agent, oneShot, conversation } = context;
	const prior = conversation?.totals ?? ZERO;
	const id = conversation?.id ?? randomUUID();
	const model = context.model ?? agent.model;
	const args = ["-p", "--output-format", "stream-json", "--verbose", "--include-partial-messages", "--strict-mcp-config"];
	if (model) args.push("--model", model);
	if (oneShot) {
		args.push("--tools", "", "--system-prompt", oneShot.system, "--setting-sources", "", "--no-session-persistence", "--disable-slash-commands");
	} else {
		const settingsFile = join(context.runDir, "settings.json");
		writeFileSync(settingsFile, JSON.stringify(settings(context)), { mode: 0o600 });
		args.push("--settings", settingsFile, "--setting-sources", "user,project", "--permission-mode", "default", "--tools", (context.readOnly ? READ_TOOLS : TOOLS).join(","));
		if (context.mcp) {
			const mcpFile = join(context.runDir, "mcp.json");
			writeFileSync(mcpFile, JSON.stringify({ mcpServers: { tna: { type: "http", url: context.mcp.url, headers: { Authorization: `Bearer ${context.mcp.token}` } } } }), { mode: 0o600 });
			args.push("--mcp-config", mcpFile);
		}
		args.push(conversation ? "--resume" : "--session-id", id);
	}
	// 续接的会话按累计值比较
	if (context.maxCostUsd !== undefined) args.push("--max-budget-usd", String(Math.max(0.01, prior.cost + context.maxCostUsd)));
	args.push(...agent.args);

	const { child, exited, stderr, stop } = spawnAgent(context, args, {
		// 让它起的子进程（bash、钩子）拿不到自己的登录凭据；沙箱里本来就没有真的
		...(!context.box && canScrub() ? { CLAUDE_CODE_SUBPROCESS_ENV_SCRUB: "1" } : {}), DISABLE_AUTOUPDATER: "1", MCP_TOOL_TIMEOUT: "60000",
	});
	child.stdin.end(context.prompt);

	let final: Line | undefined;
	let announced = oneShot !== undefined;
	const counted = { ...ZERO };
	const usageOf = new Map<string, StreamUsage>();
	const messages = new Map<string, string>();
	const report = (input: number, output: number, cacheRead: number, cost: number) => {
		const delta = { input: Math.max(0, input), output: Math.max(0, output), cacheRead: Math.max(0, cacheRead), cost: Math.max(0, cost) };
		if (!delta.input && !delta.output && !delta.cacheRead && !delta.cost) return;
		for (const key of ["input", "output", "cacheRead", "cost"] as const) counted[key] += delta[key];
		context.onUsage(delta);
		if (!oneShot) context.onConversation({ id, totals: { input: prior.input + counted.input, output: prior.output + counted.output, cacheRead: prior.cacheRead + counted.cacheRead, cost: prior.cost + counted.cost } });
	};
	try {
		for await (const raw of lines(child.stdout)) {
			let line: Line;
			try {
				line = JSON.parse(raw) as Line;
			} catch {
				continue;
			}
			context.touch();
			const thread = line.parent_tool_use_id ?? "";
			if (line.type === "system" && line.subtype === "init" && !announced) {
				announced = true;
				context.onConversation({ id, totals: prior });
			} else if (line.type === "stream_event" && line.event) {
				const { event } = line;
				if (event.type === "message_start" && event.message?.id) {
					messages.set(thread, event.message.id);
					context.onModel("first");
				}
				const message = messages.get(thread);
				if (event.type === "message_delta" && event.usage && message) {
					// 每条消息的用量是到此为止的累计值
					const seen = usageOf.get(message) ?? {};
					const rise = (key: keyof StreamUsage) => (event.usage![key] ?? seen[key] ?? 0) - (seen[key] ?? 0);
					report(rise("input_tokens") + rise("cache_creation_input_tokens"), rise("output_tokens"), rise("cache_read_input_tokens"), 0);
					usageOf.set(message, { ...seen, ...event.usage });
					context.onModel("end");
				}
			} else if (line.type === "assistant" && Array.isArray(line.message?.content)) {
				for (const block of line.message.content) if (block.type === "text" && block.text?.trim() && !thread) context.onText(block.text);
			} else if (line.type === "user" && Array.isArray(line.message?.content)) {
				for (const block of line.message.content) if (block.type === "tool_result" && block.tool_use_id) context.onToolEnd(block.tool_use_id, block.is_error !== true);
			} else if (line.type === "result") {
				final = line;
				const totals = Object.values(line.modelUsage ?? {}).reduce<{ input: number; output: number; cacheRead: number }>((sum, u) => ({
					input: sum.input + (u.inputTokens ?? 0) + (u.cacheCreationInputTokens ?? 0),
					output: sum.output + (u.outputTokens ?? 0),
					cacheRead: sum.cacheRead + (u.cacheReadInputTokens ?? 0),
				}), { input: 0, output: 0, cacheRead: 0 });
				// 以最终结果对账：补上子 agent 与没流出来的部分
				report(
					totals.input - prior.input - counted.input, totals.output - prior.output - counted.output,
					totals.cacheRead - prior.cacheRead - counted.cacheRead, (line.total_cost_usd ?? 0) - prior.cost - counted.cost,
				);
			}
		}
		// 出了结果还不退出的（后台任务没收完），不等它
		if (final) await Promise.race([exited, new Promise((r) => setTimeout(r, 5000))]);
	} finally {
		await stop();
	}
	const exit = await exited;
	if (final?.subtype === "success" && !final.is_error) return { kind: "completed", text: final.result ?? "" };
	const detail = (final?.result || final?.errors?.join("；") || stderr() || exit.error || "").slice(-1000);
	if (conversation && /No conversation found|session.*not found/i.test(detail)) return { kind: "failed", reason: "找不到之前的会话", resumeLost: true };
	if (final) return { kind: "failed", reason: final.subtype === "error_max_budget_usd" ? "达到本次运行的费用上限" : `Claude Code 报错：${detail || final.subtype}` };
	if (exit.error || exit.code === 1) return { kind: "failed", reason: `Claude Code 启动失败：${detail || `退出码 ${exit.code}`}` };
	return { kind: "lost", reason: `Claude Code 意外退出（${exit.signal ?? exit.code}）${detail ? `：${detail}` : ""}` };
}
