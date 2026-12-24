/**
 * 回环 HTTP：钩子脚本来问裁决，agent 经 MCP 用 TNA 提供的工具（记忆）。
 * 每次运行一个随机令牌，运行结束即失效；令牌只换得来裁决与只读记忆，拿到它也放宽不了策略。
 */
import { randomBytes } from "node:crypto";
import { createServer, type IncomingMessage, type Server } from "node:http";
import type { AddressInfo } from "node:net";
import type { McpEndpoint } from "./types.ts";

export interface RunTool {
	name: string;
	description: string;
	inputSchema: object;
	call(input: Record<string, unknown>): string | Promise<string>;
}

export interface BridgeRun {
	/** 裁决一次工具调用；输入是 agent 钩子的原始内容 */
	hook(input: Record<string, unknown>): Promise<{ allow: true } | { allow: false; message: string }>;
	tools: RunTool[];
}

const BODY_LIMIT = 32 * 1024 * 1024;
/** 审批可能要等几个小时，而沙箱与宿主之间隔着代理，闲着的长连接随时会断：等这么久没结果就让钩子再来问 */
const HOLD_MS = 20_000;
type Answer = Awaited<ReturnType<BridgeRun["hook"]>>;

async function readJson(req: IncomingMessage): Promise<Record<string, unknown>> {
	const chunks: Buffer[] = [];
	let size = 0;
	for await (const chunk of req as AsyncIterable<Buffer>) {
		size += chunk.length;
		if (size > BODY_LIMIT) throw new Error("请求过大");
		chunks.push(chunk);
	}
	const value: unknown = JSON.parse(Buffer.concat(chunks).toString("utf8"));
	if (value === null || typeof value !== "object" || Array.isArray(value)) throw new Error("请求必须是 JSON 对象");
	return value as Record<string, unknown>;
}

export async function answerMcp(message: Record<string, unknown>, tools: readonly RunTool[]): Promise<object | undefined> {
	const { id, method } = message;
	if (id === undefined || id === null) return undefined; // 通知
	const reply = (result: object) => ({ jsonrpc: "2.0", id, result });
	const params = (message.params ?? {}) as Record<string, unknown>;
	switch (method) {
		case "initialize": return reply({ protocolVersion: typeof params.protocolVersion === "string" ? params.protocolVersion : "2025-06-18", capabilities: { tools: {} }, serverInfo: { name: "tna", version: "1.0.0" } });
		case "ping": return reply({});
		case "tools/list": return reply({ tools: tools.map(({ name, description, inputSchema }) => ({ name, description, inputSchema })) });
		case "tools/call": {
			const tool = tools.find((t) => t.name === params.name);
			if (!tool) return { jsonrpc: "2.0", id, error: { code: -32602, message: "没有这个工具" } };
			try {
				return reply({ content: [{ type: "text", text: await tool.call((params.arguments ?? {}) as Record<string, unknown>) }] });
			} catch (err) {
				return reply({ content: [{ type: "text", text: err instanceof Error ? err.message : String(err) }], isError: true });
			}
		}
		default: return { jsonrpc: "2.0", id, error: { code: -32601, message: "不支持的方法" } };
	}
}

export class Bridge {
	#runs = new Map<string, BridgeRun>();
	/** 还没有结果的裁决；钩子凭票据回来取 */
	#waiting = new WeakMap<BridgeRun, Map<string, Promise<Answer>>>();
	readonly #holdMs: number;

	constructor(holdMs = HOLD_MS) {
		this.#holdMs = holdMs;
	}

	async #decide(run: BridgeRun, body: Record<string, unknown>, ticket: unknown): Promise<Answer | { wait: string }> {
		let waiting = this.#waiting.get(run);
		if (!waiting) this.#waiting.set(run, waiting = new Map());
		const known = typeof ticket === "string" ? waiting.get(ticket) : undefined;
		if (ticket !== undefined && !known) throw new Error("票据无效");
		const id = known ? String(ticket) : randomBytes(12).toString("hex");
		const answer = known ?? run.hook(body);
		waiting.set(id, answer);
		// 裁决出错由取结果的那次请求报告
		answer.catch(() => {});
		let timer: NodeJS.Timeout | undefined;
		const late = new Promise<{ wait: string }>((done) => { timer = setTimeout(() => done({ wait: id }), this.#holdMs); });
		return Promise.race([answer, late]).finally(() => clearTimeout(timer));
	}
	#server: Server | undefined;
	#listening: Promise<number> | undefined;

	#listen(): Promise<number> {
		return this.#listening ??= new Promise((done, fail) => {
			const server = createServer((req, res) => {
				const send = (status: number, body?: object) => {
					res.writeHead(status, { "content-type": "application/json", "cache-control": "no-store" });
					res.end(body && JSON.stringify(body));
				};
				const token = /^Bearer ([A-Za-z0-9_-]+)$/.exec(req.headers.authorization ?? "")?.[1];
				const run = token === undefined ? undefined : this.#runs.get(token);
				// 浏览器里的网页发得出跨源请求但带不了这个头，也读不到回复
				if (!run || req.method !== "POST") return send(run ? 405 : 401);
				readJson(req).then(async (body) => {
					if (req.url === "/hook") return send(200, await this.#decide(run, body, req.headers["x-tna-wait"]));
					if (req.url === "/mcp") {
						const answer = await answerMcp(body, run.tools);
						return answer ? send(200, answer) : send(202);
					}
					return send(404);
				}).catch((err: unknown) => send(400, { error: err instanceof Error ? err.message : String(err) }));
			});
			server.requestTimeout = 0;
			server.on("error", fail);
			server.listen(0, "127.0.0.1", () => { this.#server = server; done((server.address() as AddressInfo).port); });
		});
	}

	/** reach：沙箱里看这个端口要换个地址 */
	async open(run: BridgeRun, reach?: (port: number) => Promise<string>): Promise<{ hook: McpEndpoint; mcp: McpEndpoint; close(): void }> {
		const port = await this.#listen();
		const base = reach ? await reach(port) : `http://127.0.0.1:${port}`;
		const token = randomBytes(32).toString("base64url");
		this.#runs.set(token, run);
		return { hook: { url: `${base}/hook`, token }, mcp: { url: `${base}/mcp`, token }, close: () => void this.#runs.delete(token) };
	}

	async close(): Promise<void> {
		this.#runs.clear();
		const server = this.#server;
		if (!server) return;
		server.closeAllConnections();
		await new Promise<void>((done) => server.close(() => done()));
	}
}
