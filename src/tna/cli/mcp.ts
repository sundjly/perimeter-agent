/**
 * `tna mcp`：MCP 入口（stdio）。Claude Code、Codex、Cursor 启动它，它凭访问令牌调用 TNA 的 HTTP 接口。
 * 环境变量：TNA_URL（缺省本机）、TNA_ACCESS_TOKEN。stdout 只走协议，一行一条消息；说明与错误都由调用方写 stderr。
 */
import { type Backend, handleRpc, ToolError } from "../mcp/server.ts";

const LOOPBACK = new Set(["127.0.0.1", "localhost", "[::1]"]);
const MAX_LINE = 1024 * 1024;
const MAX_REPLY = 16 * 1024 * 1024;

/** 环境变量不对或对方不守协议；message 给人看 */
export class McpSetupError extends Error {}

export async function runMcp(env: NodeJS.ProcessEnv): Promise<void> {
	const { TNA_URL = "http://127.0.0.1:8788", TNA_ACCESS_TOKEN } = env;
	if (!TNA_ACCESS_TOKEN) throw new McpSetupError("请在环境变量 TNA_ACCESS_TOKEN 里放一把访问令牌（在 TNA 的管理页创建）");
	if (!URL.canParse(TNA_URL)) throw new McpSetupError("TNA_URL 不是合法的地址");
	const base = new URL(TNA_URL);
	// 令牌不能明文过网络；本机调试除外
	if (base.protocol !== "https:" && !(base.protocol === "http:" && LOOPBACK.has(base.hostname))) throw new McpSetupError("TNA_URL 必须是 https（本机地址除外）");

	const backend: Backend = {
		async call(method, path, body) {
			let res: Response;
			try {
				res = await fetch(new URL(`/api/v1${path}`, base), {
					method, redirect: "error", signal: AbortSignal.timeout(70_000),
					headers: { authorization: `Bearer ${TNA_ACCESS_TOKEN}`, ...(body === undefined ? {} : { "content-type": "application/json" }) },
					...(body === undefined ? {} : { body: JSON.stringify(body) }),
				});
			} catch {
				throw new ToolError("连不上 TNA，请检查 TNA_URL 与网络");
			}
			const chunks: Uint8Array[] = [];
			let size = 0;
			for await (const chunk of res.body ?? []) {
				size += (chunk as Uint8Array).length;
				if (size > MAX_REPLY) throw new ToolError("返回内容过大，请缩小范围");
				chunks.push(chunk as Uint8Array);
			}
			let data: unknown;
			try {
				data = JSON.parse(Buffer.concat(chunks).toString("utf8"));
			} catch {
				throw new ToolError(`TNA 返回了意外的内容（HTTP ${res.status}）`);
			}
			if (!res.ok) throw new ToolError((data as { error?: { message?: string } }).error?.message ?? `HTTP ${res.status}`);
			return data;
		},
	};

	const send = (message: unknown) => void process.stdout.write(`${JSON.stringify(message)}\n`);
	let rest = "";
	const pending = new Set<Promise<void>>();
	process.stdin.setEncoding("utf8");
	for await (const chunk of process.stdin) {
		const lines = (rest + (chunk as string)).split("\n");
		rest = lines.pop()!;
		if (rest.length > MAX_LINE) throw new McpSetupError("收到的消息过长");
		for (const line of lines) {
			if (line.trim() === "") continue;
			let message: unknown;
			try {
				message = JSON.parse(line);
			} catch {
				send({ jsonrpc: "2.0", id: null, error: { code: -32700, message: "不是合法的 JSON" } });
				continue;
			}
			// 并发处理：一次慢委派不能挡住 ping
			const work: Promise<void> = handleRpc(message, backend).then((out) => { if (out) send(out); }).finally(() => pending.delete(work));
			pending.add(work);
		}
	}
	await Promise.all(pending);
}
