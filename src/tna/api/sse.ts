import type { IncomingMessage, ServerResponse } from "node:http";
import type { TaskEvent } from "../types.ts";
import type { TnaAppPort } from "./app-port.ts";
import type { Caller } from "./auth.ts";
import { HttpError } from "./http.ts";
import { View } from "./views.ts";

export interface StreamLimits {
	heartbeatMs: number;
	/** 单连接应用层待发送上限，超过即断开（客户端凭 gseq 续传） */
	maxBufferedBytes: number;
	/** 续传缺口超过它就发 reset */
	replayLimit: number;
	perActor: number;
	total: number;
}

export const STREAM_LIMITS: StreamLimits = { heartbeatMs: 20_000, maxBufferedBytes: 256 * 1024, replayLimit: 500, perActor: 5, total: 200 };

interface Connection {
	caller: Caller;
	key: string;
	res: ServerResponse;
	last: number;
	timers: NodeJS.Timeout[];
}

export class StreamHub {
	readonly #app: TnaAppPort;
	readonly #limits: StreamLimits;
	readonly #connections = new Set<Connection>();
	readonly #unsubscribe: () => void;
	readonly #log: (line: string) => void;

	constructor(app: TnaAppPort, limits: StreamLimits, log: (line: string) => void) {
		this.#app = app;
		this.#limits = limits;
		this.#log = log;
		this.#unsubscribe = app.store.subscribe((e) => this.#publish(e));
	}

	get size(): number {
		return this.#connections.size;
	}

	open(req: IncomingMessage, res: ServerResponse, caller: Caller, since: number | undefined): void {
		// 鉴权期间客户端已经走了："close" 不会再触发，登记进去就永远占着名额
		if (res.destroyed) return;
		const key = `${caller.ctx.tenantId}\0${caller.ctx.actor.id}`;
		let mine = 0;
		for (const c of this.#connections) if (c.key === key) mine++;
		if (mine >= this.#limits.perActor || this.#connections.size >= this.#limits.total) {
			throw new HttpError(429, "unavailable", "订阅连接过多，请关闭多余的页面后重试");
		}
		const tenantId = caller.ctx.tenantId;
		const head = this.#app.store.headSeq(tenantId);
		const conn: Connection = { caller, key, res, last: since ?? head, timers: [] };
		res.writeHead(200, { "content-type": "text/event-stream; charset=utf-8", "x-accel-buffering": "no" });
		req.socket.setNoDelay(true);
		res.write(": ok\n\n");
		this.#connections.add(conn);
		res.on("close", () => this.#drop(conn));

		// 读库与登记之间没有 await，不会漏掉也不会乱序
		if (since !== undefined) {
			const gap = since > head ? undefined : this.#app.store.eventsSince(tenantId, since, this.#limits.replayLimit + 1);
			if (!gap || gap.length > this.#limits.replayLimit) {
				conn.last = head;
				this.#write(conn, `id: ${head}\nevent: reset\ndata: {}\n\n`);
			} else {
				const view = new View(this.#app, caller.ctx);
				for (const e of gap) this.#deliver(conn, e, view);
			}
		}

		const beat = setInterval(() => {
			if (!conn.caller.stillValid()) this.#end(conn);
			else this.#write(conn, ": ping\n\n");
		}, this.#limits.heartbeatMs);
		conn.timers.push(beat);
		if (caller.expiresAt !== undefined) {
			conn.timers.push(setTimeout(() => this.#end(conn), Math.min(Math.max(0, caller.expiresAt - Date.now()), 2 ** 31 - 1)));
		}
		// 连接在上面的补发阶段可能已被断开
		if (!this.#connections.has(conn)) this.#drop(conn);
	}

	#publish(e: TaskEvent): void {
		for (const conn of this.#connections) {
			if (conn.caller.ctx.tenantId !== e.tenantId || e.gseq <= conn.last) continue;
			// 一条连接出错不能影响其他订阅者
			try {
				if (!conn.caller.stillValid()) this.#end(conn);
				else this.#deliver(conn, e, new View(this.#app, conn.caller.ctx));
			} catch (err) {
				this.#log(`[tna-api] 事件推送失败 ${err instanceof Error ? err.name : typeof err}`);
				this.#end(conn);
			}
		}
	}

	/** 只通知变化，不带内容 */
	#deliver(conn: Connection, e: TaskEvent, view: View): void {
		conn.last = e.gseq;
		if (!this.#connections.has(conn) || !view.canRead(e.taskId)) return;
		const task = view.task(e.taskId);
		const data = JSON.stringify({ gseq: e.gseq, taskId: e.taskId, type: e.body.type, state: task.state, version: task.version, at: e.at });
		this.#write(conn, `id: ${e.gseq}\nevent: task\ndata: ${data}\n\n`);
	}

	#write(conn: Connection, frame: string): void {
		if (!this.#connections.has(conn)) return;
		conn.res.write(frame);
		if (conn.res.writableLength > this.#limits.maxBufferedBytes) {
			this.#drop(conn);
			conn.res.destroy();
		}
	}

	#end(conn: Connection): void {
		this.#drop(conn);
		conn.res.end();
	}

	#drop(conn: Connection): void {
		this.#connections.delete(conn);
		for (const t of conn.timers) clearTimeout(t);
		conn.timers = [];
	}

	close(): void {
		this.#unsubscribe();
		for (const conn of [...this.#connections]) this.#end(conn);
	}
}
