/**
 * pi 的宿主进程：TNA 自带的 agent，用你给的模型密钥或本机模型干活，不用另装命令行。
 *
 * 与 Codex、ACP 一样按行 JSON-RPC 说话。它自己不做任何裁决：每次工具调用都先问 TNA，得不到答复就不执行。
 * 会话存在 sqlite 里，TNA 重启、打回返工都接着同一段对话做。
 */
import { existsSync, readFileSync, realpathSync } from "node:fs";
import { join, sep } from "node:path";
import { BACKGROUND_CONTEXT } from "@earendil-works/chord/context";
import type { Context } from "@earendil-works/chord";
import { AssistantEntry, createRegistry, defineExtension, GenerationTask, Harness, hook, section, ToolTask, watchEvents } from "@earendil-works/pi-durable";
import type { JsonObject, ToolRegistration } from "@earendil-works/pi-durable";
import { NodeExecutionEnv } from "@earendil-works/pi-durable/env/node";
import { openNodeSqliteStorage } from "@earendil-works/pi-durable/storage/sqlite/node";
import { createBashTool, createEditTool, createReadTool, createWriteTool } from "@earendil-works/pi-durable/tools";
import { openModel, type PiModelOptions } from "./pi-models.ts";
import { RpcError, RpcPeer } from "./rpc.ts";

export interface PiRunParams extends PiModelOptions {
	cwd: string;
	prompt: string;
	/** 会话文件；不存在就新建 */
	session: string;
	readOnly: boolean;
	maxCostUsd?: number;
	/** 命令的完整环境，不继承本进程的 */
	env: Record<string, string>;
	mcp?: { url: string; token: string };
}
/** 在哪、怎么执行一条命令 */
export interface Launch { command: string; args: string[]; env: Record<string, string> }
export interface PiAskParams extends PiModelOptions { system: string; prompt: string }
export type PiResult = { text: string } | { error: string };
export interface PiUsage { input: number; output: number; cacheRead: number; cost: number }

const context: Context = BACKGROUND_CONTEXT;
const SYSTEM = `You are a coding agent working in a git repository on the user's machine. Your working directory is a private checkout for this task.
Look at the code before you change it. Make the smallest change that does what was asked and follows the conventions already in the repository. Run the relevant tests before you finish.
Every tool call is checked against the team's policy and may wait for a person. When a call is refused, do not look for another way to do the same thing; find a different approach, or say in your final answer why you need it.`;
const MAX_NOTES = 32 * 1024;

/** 仓库给 agent 的说明。只认仓库里的真文件：软链接可能指向别处的机密 */
function repoNotes(cwd: string): string | undefined {
	for (const name of ["AGENTS.md", "CLAUDE.md"]) {
		const file = join(cwd, name);
		if (!existsSync(file) || !realpathSync(file).startsWith(realpathSync(cwd) + sep)) continue;
		const text = readFileSync(file, "utf8");
		return text.length > MAX_NOTES ? `${text.slice(0, MAX_NOTES)}\n…` : text;
	}
	return undefined;
}

/** 每个工具的 path 都先换成绝对路径再问：TNA 裁决的与 pi 打开的必须是同一个文件 */
const FILE_TOOLS = new Set(["read", "write", "edit"]);

async function tnaTools(mcp: NonNullable<PiRunParams["mcp"]>): Promise<ToolRegistration[]> {
	const call = async (method: string, params: object): Promise<any> => {
		const res = await fetch(mcp.url, { method: "POST", headers: { authorization: `Bearer ${mcp.token}`, "content-type": "application/json", accept: "application/json, text/event-stream" }, body: JSON.stringify({ jsonrpc: "2.0", id: 1, method, params }) });
		const body = await res.json() as { result?: unknown; error?: { message?: string } };
		if (!res.ok || body.error) throw new Error(body.error?.message ?? `HTTP ${res.status}`);
		return body.result;
	};
	const { tools } = await call("tools/list", {}) as { tools: { name: string; description: string; inputSchema: object }[] };
	return tools.map(({ name, description, inputSchema }): ToolRegistration => ({
		name: `tna_${name}`, description, parameters: inputSchema as ToolRegistration["parameters"],
		execute: async (args) => {
			const out = await call("tools/call", { name, arguments: args });
			return { content: out.content, ...(out.isError ? { isError: true } : {}) };
		},
	}));
}

/** 服务商常把整段 JSON 当报错：只留里面那句话 */
function readable(error: string): string {
	const at = error.indexOf("{");
	try {
		const body = JSON.parse(error.slice(at)) as { message?: unknown; error?: { message?: unknown } | string };
		const message = typeof body.error === "object" ? body.error.message : body.error ?? body.message;
		return typeof message === "string" ? `${error.slice(0, at).trim()} ${message}`.trim() : error;
	} catch {
		return error;
	}
}

let stop: (() => Promise<void>) | undefined;

async function run(params: PiRunParams): Promise<PiResult> {
	const { models, model } = await openModel(params);
	const env = new NodeExecutionEnv({ cwd: params.cwd });
	/** 放行时给的实际命令行：开了沙箱就是「进沙箱执行这一句」 */
	const launches = new Map<string, Launch>();
	const bash = createBashTool({
		prepare: (execution, api) => {
			const launch = launches.get(api.callId);
			launches.delete(api.callId);
			if (launch) execution.command = [launch.command, ...launch.args].map((a) => `'${a.replaceAll("'", `'\\''`)}'`).join(" ");
			execution.env = launch?.env ?? params.env;
			execution.inheritEnv = false;
		},
	});
	const extra = params.mcp ? await tnaTools(params.mcp) : [];
	const tools = [createReadTool(), bash, ...(params.readOnly ? [] : [createEditTool(), createWriteTool()]), ...extra] as ToolRegistration[];
	const own = new Set(extra.map((t) => t.name));
	const notes = repoNotes(params.cwd);

	let lastError: string | undefined;
	const registry = createRegistry();
	registry.install(defineExtension({
		name: "tna", tools,
		sections: [section("system", () => SYSTEM, { tag: false }), section("cwd", () => params.cwd), section("repository-notes", () => notes)],
		hooks: [
			hook(ToolTask, {
				beforeTool: async (call, _api, ctx) => {
					const args = call.arguments as Record<string, unknown>;
					const next = { ...args };
					if (FILE_TOOLS.has(call.name)) {
						const path = await env.absolutePath(String(args.path ?? "").replace(/[\u00A0\u2000-\u200A\u202F\u205F\u3000]/g, " ").replace(/^@/, ""), ctx);
						if (!path.ok) return { block: `Cannot resolve path: ${path.error.message}` };
						next.path = path.value;
					}
					const { path: _path, ...change } = args;
					const verdict = await peer.call<{ allow?: boolean; message?: string; launch?: Launch }>("authorize", {
						callId: call.id, tool: call.name, own: own.has(call.name),
						...(typeof next.path === "string" ? { path: next.path } : {}), ...(typeof next.command === "string" ? { command: next.command } : {}),
						...(call.name === "edit" || call.name === "write" ? { content: typeof change.content === "string" ? change.content : JSON.stringify(change) } : {}),
					});
					if (verdict.allow !== true) return { block: verdict.message ?? "Refused" };
					if (verdict.launch) launches.set(call.id, verdict.launch);
					return { arguments: next as JsonObject };
				},
				afterTool: (call, result) => { peer.notify("toolEnd", { callId: call.id, ok: !result.isError }); return undefined; },
			}),
			hook(GenerationTask, {
				afterResponse: (message) => {
					lastError = message.stopReason === "error" ? message.errorMessage : undefined;
					const text = message.content.flatMap((b) => (b.type === "text" ? [b.text] : [])).join("\n").trim();
					if (text) peer.notify("text", { text });
				},
			}),
		],
	}));
	const harness = await Harness.open(await openNodeSqliteStorage(params.session), {
		models, registry, env: () => env,
		// 改文件与跑命令不能同时来：命令看到的得是改完的样子
		settings: { toolExecution: "sequential", stream: { timeoutMs: 10 * 60_000 } },
	}, context);
	stop = async () => {
		await env.cleanup(context);
		await harness.close(context);
	};
	const agent = { model: { provider: model.provider, modelId: model.id }, cwd: params.cwd, ...(model.reasoning ? { thinkingLevel: "medium" as const } : {}) };
	const root = await harness.root(context, { agent });
	// 上次没做完就断了的那一轮不接着做：要做什么以这次的提示为准
	await root.abort(context, { background: true });
	await root.configure({ ...agent, thinkingLevel: agent.thinkingLevel ?? null, extensions: null, tools: null }, context);

	const events = await watchEvents(harness, root.id, context);
	const total = (usage: typeof events.snapshot.usage): PiUsage => Object.values(usage.models).reduce<PiUsage>((sum, u) => ({
		input: sum.input + u.input + u.cacheWrite, output: sum.output + u.output, cacheRead: sum.cacheRead + u.cacheRead, cost: sum.cost + u.cost.total,
	}), { input: 0, output: 0, cacheRead: 0, cost: 0 });
	const before = total(events.snapshot.usage);
	let seen = before;
	let overspent = false;
	const report = (now: PiUsage) => {
		const delta = { input: now.input - seen.input, output: now.output - seen.output, cacheRead: now.cacheRead - seen.cacheRead, cost: now.cost - seen.cost };
		seen = now;
		if (delta.input || delta.output || delta.cacheRead || delta.cost) peer.notify("usage", delta);
	};
	events.start(async (batch) => {
		for (const event of batch) {
			if (event.type === "usage_changed" || event.type === "snapshot") {
				const now = total(event.usage);
				report(now);
				if (!overspent && params.maxCostUsd !== undefined && now.cost - before.cost >= params.maxCostUsd) {
					overspent = true;
					void root.abort(context, { background: true });
				}
			} else if (event.type === "message_start" && event.message.role === "assistant") peer.notify("model", { phase: "first" });
			else if (event.type === "message_end" && event.entry.kind === AssistantEntry.kind) peer.notify("model", { phase: "end" });
			else if (event.type === "message_update" || event.type === "tool_execution_update") peer.notify("alive");
			else if (event.type === "auto_retry_start") peer.notify("retry", { message: event.errorMessage });
		}
	});
	const submission = await root.submit({ type: "input", content: params.prompt }, context);
	const settled = await submission.wait(context);
	await events.stop();
	// 停下时没来得及送到的那几条
	report(total(await harness.usage(context)));
	if (settled.status === "done" && settled.type === "input") {
		const answer = await root.commit((tx) => tx.entry(AssistantEntry, settled.answer), context);
		const message = answer?.model?.[0];
		return { text: message?.role === "assistant" ? message.content.flatMap((b) => (b.type === "text" ? [b.text] : [])).join("\n") : "" };
	}
	if (overspent) return { error: "达到本次运行的费用上限" };
	return { error: readable(lastError ?? String(settled.reason ?? "没有得到回答")) };
}

/** 不给工具的一次性问答：起草、归属、复核用 */
async function ask(params: PiAskParams): Promise<PiResult> {
	const { models, model } = await openModel(params);
	const message = await models.completeSimple(model, { systemPrompt: params.system, messages: [{ role: "user", content: params.prompt, timestamp: Date.now() }] }, { maxRetries: 2 });
	const { usage } = message;
	peer.notify("usage", { input: usage.input + usage.cacheWrite, output: usage.output, cacheRead: usage.cacheRead, cost: usage.cost.total } satisfies PiUsage);
	if (message.stopReason === "error" || message.stopReason === "aborted") return { error: readable(message.errorMessage ?? message.stopReason) };
	return { text: message.content.flatMap((b) => (b.type === "text" ? [b.text] : [])).join("") };
}

const quit = async (code: number): Promise<never> => {
	await Promise.race([stop?.().catch(() => {}), new Promise((r) => setTimeout(r, 2000))]);
	process.exit(code);
};

const peer: RpcPeer = new RpcPeer(process.stdin, process.stdout, {
	touch: () => {},
	onNotification: () => {},
	onRequest: async (method, params) => {
		if (method !== "run" && method !== "ask") throw new RpcError(`不支持的请求：${method}`, -32601);
		try {
			return await (method === "run" ? run(params as PiRunParams) : ask(params as PiAskParams));
		} catch (err) {
			return { error: err instanceof Error ? err.message : String(err) };
		}
	},
}, { jsonrpc: false });
// TNA 没了就不该再干活
process.stdin.on("close", () => void quit(0));
process.on("SIGTERM", () => void quit(0));
