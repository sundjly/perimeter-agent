/** 按行分隔的 JSON-RPC 对端：Codex app-server 与 ACP 都是这种形状，只差有没有 jsonrpc 字段。 */
import type { Readable, Writable } from "node:stream";

export class RpcError extends Error {
	readonly code: number;
	constructor(message: string, code = -32000) {
		super(message);
		this.code = code;
	}
}

type Message = { id?: number | string; method?: string; params?: unknown; result?: unknown; error?: { code?: number; message?: string } };

export interface RpcHandlers {
	/** 抛错 = 回一个错误响应 */
	onRequest(method: string, params: any): Promise<unknown>;
	onNotification(method: string, params: any): void;
	touch(): void;
}

/** 单行上限：防止对端一行不换把内存吃光 */
const MAX_LINE = 64 * 1024 * 1024;

export async function* lines(input: Readable): AsyncGenerator<string> {
	let rest = "";
	for await (const chunk of input.setEncoding("utf8") as AsyncIterable<string>) {
		rest += chunk;
		let at = rest.indexOf("\n");
		if (at < 0) {
			if (rest.length > MAX_LINE) throw new Error("agent 输出了一行过长的内容");
			continue;
		}
		let from = 0;
		for (; at >= 0; at = rest.indexOf("\n", from)) {
			const line = rest.slice(from, at).trim();
			from = at + 1;
			if (line) yield line;
		}
		rest = rest.slice(from);
	}
	if (rest.trim()) yield rest.trim();
}

export class RpcPeer {
	#out: Writable;
	#tag: { jsonrpc?: "2.0" };
	#next = 0;
	#pending = new Map<number | string, { done(value: unknown): void; fail(err: Error): void }>();
	#closed: Error | undefined;

	constructor(input: Readable, output: Writable, handlers: RpcHandlers, options: { jsonrpc: boolean }) {
		this.#out = output;
		this.#tag = options.jsonrpc ? { jsonrpc: "2.0" } : {};
		void this.#read(input, handlers);
	}

	async #read(input: Readable, handlers: RpcHandlers): Promise<void> {
		try {
			for await (const line of lines(input)) {
				let message: Message;
				try {
					message = JSON.parse(line) as Message;
				} catch {
					continue; // 混进来的日志行
				}
				handlers.touch();
				if (message.method !== undefined && message.id !== undefined) {
					const { id } = message;
					handlers.onRequest(message.method, message.params ?? {}).then(
						(result) => this.#send({ id, result: result ?? {} }),
						(err: unknown) => this.#send({ id, error: { code: err instanceof RpcError ? err.code : -32603, message: err instanceof Error ? err.message : String(err) } }),
					);
				} else if (message.method !== undefined) {
					handlers.onNotification(message.method, message.params ?? {});
				} else if (message.id !== undefined) {
					const waiter = this.#pending.get(message.id);
					this.#pending.delete(message.id);
					if (message.error) waiter?.fail(new RpcError(message.error.message ?? "对端返回错误", message.error.code));
					else waiter?.done(message.result);
				}
			}
			this.#close(new Error("agent 进程已退出"));
		} catch (err) {
			this.#close(err instanceof Error ? err : new Error(String(err)));
		}
	}

	#close(why: Error): void {
		this.#closed = why;
		for (const waiter of this.#pending.values()) waiter.fail(why);
		this.#pending.clear();
	}

	#send(message: Message): void {
		if (this.#out.writable) this.#out.write(`${JSON.stringify({ ...this.#tag, ...message })}\n`);
	}

	notify(method: string, params?: unknown): void {
		this.#send({ method, ...(params === undefined ? {} : { params }) });
	}

	call<T = any>(method: string, params: unknown, timeoutMs?: number): Promise<T> {
		if (this.#closed) return Promise.reject(this.#closed);
		const id = ++this.#next;
		return new Promise<T>((resolve, reject) => {
			const timer = timeoutMs === undefined ? undefined : setTimeout(() => {
				this.#pending.delete(id);
				reject(new Error(`agent 没有及时回应 ${method}`));
			}, timeoutMs);
			this.#pending.set(id, {
				done: (value) => { clearTimeout(timer); resolve(value as T); },
				fail: (err) => { clearTimeout(timer); reject(err); },
			});
			this.#send({ id, method, params });
		});
	}
}
