/**
 * 活预览：审阅人点一下，把送审的那一版起起来看。
 *
 * 前面隔一层只绑回环的代理，为的是两件事：知道有没有人在用（闲置就停），
 * 以及不让待审阅的代码拿到 TNA 自己的会话 cookie（同一主机名下 cookie 不分端口）。
 * 代理只管得住经过它的请求：页面还能直接请求被审代码自己的端口，所以给人的地址也要换一个主机名，见 apartFrom。
 */
import { createServer, type IncomingHttpHeaders, request as httpRequest, type Server } from "node:http";
import { createConnection, type Socket } from "node:net";
import { TnaError } from "../db.ts";
import type { EvidenceConfig } from "./ports.ts";
import { type Preview, startPreview } from "./preview.ts";
import type { EvidenceService } from "./service.ts";

export interface LiveTarget {
	tenantId: string;
	taskId: string;
	repo: string;
	sessionRef: string;
	config: EvidenceConfig;
	baseCommit: string;
	tree: string;
}
export type LiveStatus =
	| { state: "off" }
	| { state: "starting"; since: number }
	| { state: "running"; origin: string; urls: string[]; since: number; idleStopMs: number }
	| { state: "failed"; reason: string };

export interface LiveOptions { max?: number; idleMs?: number; now?: () => number }

interface Entry {
	target: LiveTarget;
	status: LiveStatus;
	cancel: AbortController;
	lastUsed: number;
	cleanup: (() => unknown)[];
	done: Promise<void>;
}

const SESSION = /^(__Host-|tna_local_)/i;

/** 去掉 TNA 自己的 cookie；其余原样转给预览 */
function forwarded(headers: IncomingHttpHeaders, host: string): IncomingHttpHeaders {
	const out: IncomingHttpHeaders = { ...headers, host };
	const kept = (headers.cookie ?? "").split(";").map((c) => c.trim()).filter((c) => c && !SESSION.test(c)).join("; ");
	delete out.cookie;
	if (kept) out.cookie = kept;
	delete out.authorization;
	return out;
}

/** 换成与 TNA 不同站点的回环主机名：TNA 的 cookie 是 SameSite=Strict，跨站的请求与跳转都不会带上它 */
export function apartFrom(status: LiveStatus, tnaHost: string | undefined): LiveStatus {
	if (status.state !== "running") return status;
	const host = /^localhost(:\d+)?$/i.test(tnaHost ?? "") ? "127.0.0.1" : "localhost";
	const move = (value: string) => value.replace(/^(https?:\/\/)[^/:]+/, `$1${host}`);
	return { ...status, origin: move(status.origin), urls: status.urls.map(move) };
}

export class LivePreviews {
	#service: EvidenceService;
	#entries = new Map<string, Entry>();
	#max: number;
	#idleMs: number;
	#now: () => number;
	#timer: NodeJS.Timeout;

	constructor(service: EvidenceService, options: LiveOptions = {}) {
		this.#service = service;
		this.#max = options.max ?? 3;
		this.#idleMs = options.idleMs ?? 15 * 60_000;
		this.#now = options.now ?? Date.now;
		this.#timer = setInterval(() => this.sweep(), Math.min(30_000, Math.max(50, this.#idleMs / 2)));
		this.#timer.unref();
	}

	#key(t: { tenantId: string; taskId: string }): string {
		return `${t.tenantId}\0${t.taskId}`;
	}

	status(tenantId: string, taskId: string): LiveStatus {
		return this.#entries.get(this.#key({ tenantId, taskId }))?.status ?? { state: "off" };
	}

	/** 立即返回；起没起来看 status */
	start(target: LiveTarget): LiveStatus {
		const key = this.#key(target);
		const current = this.#entries.get(key);
		if (current && current.target.tree === target.tree && current.status.state !== "failed") {
			current.lastUsed = this.#now();
			return current.status;
		}
		if (!target.config.preview) throw new TnaError("invalid_input", "这个仓库没有配置预览");
		const { config } = target;
		for (const command of [config.setup, config.preview!.command]) {
			if (command !== undefined && !this.#service.allowed(command, target.repo, target.tenantId)) throw new TnaError("forbidden", "策略不放行配置里的预览命令");
		}
		if (current) void this.stop(target.tenantId, target.taskId);
		const others = [...this.#entries.values()].filter((e) => e.status.state === "starting" || e.status.state === "running");
		if (others.length >= this.#max) throw new TnaError("conflict", `同时最多开 ${this.#max} 个预览，请先停掉一个`);
		const entry: Entry = { target, status: { state: "starting", since: this.#now() }, cancel: new AbortController(), lastUsed: this.#now(), cleanup: [], done: Promise.resolve() };
		this.#entries.set(key, entry);
		entry.done = this.#launch(entry).catch(async (err: unknown) => {
			await this.#cleanup(entry);
			if (!entry.cancel.signal.aborted) entry.status = { state: "failed", reason: (err instanceof Error ? err.message : String(err)).slice(0, 500) };
		});
		return entry.status;
	}

	async #launch(entry: Entry): Promise<void> {
		const { target, cancel: { signal } } = entry;
		const trees = await this.#service.checkout({ repo: target.repo, sessionRef: target.sessionRef, signal, diff: { baseCommit: target.baseCommit, tree: target.tree } });
		entry.cleanup.push(() => trees.dispose());
		await this.#service.setup(target.config.setup, trees.after, signal, trees.box);
		const preview = await startPreview(trees.after, target.config.preview!, signal, trees.box);
		entry.cleanup.push(() => preview.stop());
		const proxy = await this.#proxy(entry, preview);
		entry.cleanup.push(() => new Promise<void>((r) => {
			proxy.close(() => r());
			proxy.closeAllConnections();
		}));
		signal.throwIfAborted();
		const { port } = proxy.address() as { port: number };
		const origin = `http://127.0.0.1:${port}`;
		entry.lastUsed = this.#now();
		entry.status = { state: "running", origin, urls: target.config.preview!.paths.map((p) => new URL(p, origin).href), since: this.#now(), idleStopMs: this.#idleMs };
		// 自己崩了就别让审阅人对着打不开的链接
		void preview.proc.exited.then(() => {
			if (this.#entries.get(this.#key(target)) !== entry || entry.cancel.signal.aborted) return;
			entry.status = { state: "failed", reason: `预览自己退出了：${preview.proc.tail().trim().slice(-300) || "没有输出"}` };
			void this.#cleanup(entry);
		});
	}

	#proxy(entry: Entry, preview: Preview): Promise<Server> {
		const upstream = new URL(preview.origin);
		const host = upstream.hostname.replace(/^\[|\]$/g, "");
		const port = Number(upstream.port || 80);
		const touch = () => { entry.lastUsed = this.#now(); };
		// 只认回环 Host，防 DNS 重绑定把别的网站指过来
		const local = (value: string | undefined) => /^(127\.0\.0\.1|localhost)(:\d+)?$/i.test(value ?? "");
		const server = createServer((req, res) => {
			touch();
			if (!local(req.headers.host)) return void res.writeHead(421).end();
			const out = httpRequest({ host, port, method: req.method, path: req.url, headers: forwarded(req.headers, upstream.host) }, (from) => {
				const headers = { ...from.headers };
				const cookies = headers["set-cookie"]?.filter((c) => !SESSION.test(c.trim()));
				delete headers["set-cookie"];
				res.writeHead(from.statusCode ?? 502, { ...headers, ...(cookies?.length ? { "set-cookie": cookies } : {}) });
				from.pipe(res);
				from.on("error", () => res.destroy());
			});
			out.on("error", () => (res.headersSent ? res.destroy() : void res.writeHead(502).end()));
			req.pipe(out);
			res.on("close", () => out.destroy());
		});
		// 开发服务器的热更新走 WebSocket
		server.on("upgrade", (req, socket, head) => {
			touch();
			if (!local(req.headers.host)) return void socket.destroy();
			const to: Socket = createConnection({ host, port }, () => {
				const lines = Object.entries(forwarded(req.headers, upstream.host)).flatMap(([k, v]) => [v].flat().map((x) => `${k}: ${String(x)}`));
				to.write(`${req.method} ${req.url} HTTP/1.1\r\n${lines.join("\r\n")}\r\n\r\n`);
				if (head.length) to.write(head);
				to.pipe(socket);
				socket.pipe(to);
			});
			const drop = () => {
				to.destroy();
				socket.destroy();
			};
			to.on("error", drop).on("close", drop);
			socket.on("error", drop).on("close", drop);
		});
		return new Promise((resolve, reject) => {
			server.once("error", reject);
			server.listen(0, "127.0.0.1", () => resolve(server));
		});
	}

	async #cleanup(entry: Entry): Promise<void> {
		for (let step = entry.cleanup.pop(); step; step = entry.cleanup.pop()) await step();
	}

	async stop(tenantId: string, taskId: string): Promise<void> {
		const key = this.#key({ tenantId, taskId });
		const entry = this.#entries.get(key);
		if (!entry) return;
		this.#entries.delete(key);
		entry.cancel.abort();
		await entry.done;
		await this.#cleanup(entry);
	}

	sweep(): void {
		for (const { target, status, lastUsed } of [...this.#entries.values()]) {
			if (status.state === "running" && this.#now() - lastUsed >= this.#idleMs) void this.stop(target.tenantId, target.taskId);
		}
	}

	async close(): Promise<void> {
		clearInterval(this.#timer);
		await Promise.all([...this.#entries.values()].map((e) => this.stop(e.target.tenantId, e.target.taskId)));
	}
}
