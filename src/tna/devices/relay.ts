/**
 * 电脑主动连到中转并一直挂着，手机从外面来时由中转把密文送过来（docs/tna/relay.md）。
 * 线上格式与 alma-relay 的协议 2 相同，两边的中转可以互换着用。
 */
import { createHash } from "node:crypto";
import { request } from "node:http";
import { Agent } from "node:https";
import type { Duplex } from "node:stream";
import { connect as tlsConnect } from "node:tls";
import { type RawData, WebSocket } from "ws";
import type { Line, TunnelHost } from "./tunnel.ts";

export interface RelaySettings { url: string; key?: string }
export interface RelayStatus {
	url: string;
	state: "connecting" | "online" | "failed";
	error?: string;
	/** 这个中转带网页版：手机不装应用也能用 */
	web: boolean;
}

const PING_MS = 25_000;
const SILENT_MS = 70_000;
const REGISTER_MS = 15_000;
const STABLE_MS = 30_000;
/** 钥匙不对、被另一台顶掉：急着重连没有用 */
const REFUSED_MS = 5 * 60_000;
const MAX_LINES = 32;
const KIND = { bytes: 3, text: 4 } as const;
const REFUSED: Readonly<Record<number, string>> = { 4000: "另一台用同一份数据的 TNA 连着这个中转", 4003: "中转的登记口令不对", 4401: "中转的登记口令不对" };

/** 公司网络里往往只能经代理出去；和 git、agent 一样认环境变量 */
export function proxyFor(host: string, env: NodeJS.ProcessEnv = process.env): URL | undefined {
	const none = (env.NO_PROXY ?? env.no_proxy ?? "").split(",").map((s) => s.trim().toLowerCase().replace(/^\*?\./, "")).filter(Boolean);
	if (none.some((n) => n === "*" || host === n || host.endsWith(`.${n}`))) return undefined;
	const proxy = env.HTTPS_PROXY ?? env.https_proxy ?? env.ALL_PROXY ?? env.all_proxy;
	return proxy && URL.canParse(proxy) && new URL(proxy).protocol === "http:" ? new URL(proxy) : undefined;
}
class ProxyAgent extends Agent {
	readonly #proxy: URL;
	constructor(proxy: URL) {
		super();
		this.#proxy = proxy;
	}
	override createConnection(options: { host?: string | null; port?: number | string | null }, done?: (err: Error | null, stream: Duplex) => void): undefined {
		const target = `${options.host}:${options.port}`;
		const { username, password, hostname, port } = this.#proxy;
		const headers = username ? { "proxy-authorization": `Basic ${Buffer.from(`${decodeURIComponent(username)}:${decodeURIComponent(password)}`).toString("base64")}` } : {};
		const req = request({ host: hostname, port: port || 80, method: "CONNECT", path: target, headers: { host: target, ...headers }, timeout: 10_000 });
		const fail = (why: string) => {
			req.destroy();
			done!(new Error(why), undefined as never);
		};
		req.once("connect", (res, socket) => (res.statusCode === 200 ? done!(null, tlsConnect({ socket, servername: options.host! })) : fail(`proxy ${res.statusCode}`)));
		req.once("error", (err) => done!(err, undefined as never));
		req.once("timeout", () => fail("proxy timeout"));
		req.end();
	}
}

/** [种类][编号长度][编号][内容] */
export function pack(kind: number, id: string, payload: Uint8Array): Buffer {
	const name = Buffer.from(id);
	return Buffer.concat([Buffer.from([kind, name.length]), name, payload]);
}
export function unpack(frame: Buffer): { kind: number; id: string; payload: Buffer } | undefined {
	const n = frame[1];
	if (n === undefined || frame.length < 2 + n) return undefined;
	return { kind: frame[0]!, id: frame.toString("utf8", 2, 2 + n), payload: frame.subarray(2 + n) };
}

export class RelayAgent {
	readonly #settings: RelaySettings;
	readonly #host: TunnelHost;
	readonly #log: (line: string) => void;
	readonly #hash: string;
	#socket: WebSocket | undefined;
	#status: RelayStatus;
	#lines = new Map<string, Line>();
	#timers = new Set<NodeJS.Timeout>();
	#attempt = 0;
	#stopped = false;
	#waiting: (() => void)[] = [];

	constructor(settings: RelaySettings, host: TunnelHost, log: (line: string) => void) {
		this.#settings = settings;
		this.#host = host;
		this.#log = log;
		this.#hash = createHash("sha256").update(host.route).digest("hex");
		this.#status = { url: settings.url, state: "connecting", web: false };
		this.#connect();
	}

	status(): RelayStatus {
		return this.#status;
	}

	/** 等到第一次有结果：设置完当场就能说成没成 */
	settled(ms: number): Promise<void> {
		if (this.#status.state !== "connecting") return Promise.resolve();
		return new Promise((resolve) => {
			const timer = setTimeout(resolve, ms);
			this.#waiting.push(() => { clearTimeout(timer); resolve(); });
		});
	}

	#set(patch: Partial<RelayStatus>): void {
		const { error: _, ...rest } = this.#status;
		this.#status = { ...rest, ...patch };
		if (this.#status.state !== "connecting") for (const done of this.#waiting.splice(0)) done();
	}

	#timer(work: () => void, ms: number): NodeJS.Timeout {
		const timer = setTimeout(() => {
			this.#timers.delete(timer);
			work();
		}, ms);
		timer.unref();
		this.#timers.add(timer);
		return timer;
	}

	#connect(): void {
		if (this.#stopped) return;
		const { url, key } = this.#settings;
		const target = new URL(url);
		const proxy = target.protocol === "https:" ? proxyFor(target.hostname) : undefined;
		const socket = this.#socket = new WebSocket(`${url.replace(/^http/, "ws")}/agent?th=${this.#hash}`, { handshakeTimeout: REGISTER_MS, perMessageDeflate: false, maxPayload: 32 << 20, ...(proxy ? { agent: new ProxyAgent(proxy) } : {}) });
		let heard = Date.now();
		let onlineAt = 0;
		let why = "";
		const late = this.#timer(() => { why = "中转没有应答"; socket.terminate(); }, REGISTER_MS);
		const ping = setInterval(() => {
			if (Date.now() - heard > SILENT_MS) socket.terminate();
			else if (socket.readyState === WebSocket.OPEN) socket.ping();
		}, PING_MS);
		ping.unref();
		socket.on("pong", () => { heard = Date.now(); });
		socket.on("open", () => socket.send(JSON.stringify({ t: "register", tokenHash: this.#hash, ver: "tna", proto: 2, ...(key ? { key } : {}) })));
		socket.on("unexpected-response", (_req, res) => {
			why = res.statusCode === 401 || res.statusCode === 403 ? "中转拒绝了连接" : `中转返回 ${res.statusCode}，这个地址可能不是中转`;
			socket.terminate();
		});
		socket.on("error", (err: NodeJS.ErrnoException) => { why ||= `连不上中转：${err.code ?? err.message}`; });
		socket.on("message", (data: RawData, binary: boolean) => {
			heard = Date.now();
			try {
				if (binary) return this.#binary(data as Buffer);
				const frame = JSON.parse(String(data)) as { t?: string; id?: string; s?: string; b?: string; proto?: number; web?: boolean };
				if (frame.t !== "registered") return this.#text(frame);
				clearTimeout(late);
				if ((frame.proto ?? 1) < 2) {
					why = "这个中转太旧，请升级";
					return socket.terminate();
				}
				onlineAt = Date.now();
				this.#set({ state: "online", web: frame.web === true });
			} catch (err) {
				this.#log(`[tna-relay] 看不懂的消息：${err instanceof Error ? err.name : typeof err}`);
			}
		});
		socket.on("close", (code) => {
			clearTimeout(late);
			clearInterval(ping);
			if (this.#socket !== socket) return;
			for (const line of this.#lines.values()) line.closed();
			this.#lines.clear();
			if (this.#stopped) return;
			const refused = REFUSED[code];
			if (onlineAt && Date.now() - onlineAt > STABLE_MS) this.#attempt = 0;
			const wait = refused ? REFUSED_MS : Math.min(60_000, 1_000 * 2 ** this.#attempt++) * (0.5 + Math.random() / 2);
			const error = refused ?? (why || "和中转的连接断了，正在重连");
			// 网络抖一下不算失败；第一次就没连上，或者连着几次不行才说
			this.#set(onlineAt && !refused ? { state: "connecting" } : { state: "failed", error });
			this.#log(`[tna-relay] ${error}（${code}）`);
			this.#timer(() => this.#connect(), wait);
		});
	}

	#send(data: string | Buffer): void {
		if (this.#socket?.readyState === WebSocket.OPEN) this.#socket.send(data);
	}
	#json(frame: object): void {
		this.#send(JSON.stringify(frame));
	}

	#binary(data: Buffer): void {
		const frame = unpack(data);
		const line = frame && this.#lines.get(frame.id);
		if (!line) return;
		if (frame.kind === KIND.bytes) line.receive(new Uint8Array(frame.payload));
		else if (frame.kind === KIND.text) line.receive(frame.payload.toString("utf8"));
	}

	#text({ t, id, s, b }: { t?: string; id?: string; s?: string; b?: string }): void {
		if (typeof id !== "string") return;
		if (t === "wopen") {
			if (this.#lines.size >= MAX_LINES) return this.#json({ t: "werr", id, message: "busy" });
			const line = this.#host.accept(
				(out) => this.#send(typeof out === "string" ? pack(KIND.text, id, Buffer.from(out)) : pack(KIND.bytes, id, out)),
				() => {
					this.#lines.delete(id);
					line.closed();
					this.#json({ t: "wclose", id, code: 1008 });
				});
			this.#lines.set(id, line);
			this.#json({ t: "wopened", id });
		} else if (t === "wclose") {
			this.#lines.get(id)?.closed();
			this.#lines.delete(id);
		} else if (t === "wmsg") this.#lines.get(id)?.receive(typeof s === "string" ? s : new Uint8Array(Buffer.from(b ?? "", "base64")));
		// 明文请求只可能是中转自己造的：手机从来都走加密的那条线
		else if (t === "hreq") {
			this.#json({ t: "hres", id, status: 403, headers: { "content-type": "text/plain" } });
			this.#json({ t: "hend", id });
		}
	}

	close(): void {
		this.#stopped = true;
		for (const timer of this.#timers) clearTimeout(timer);
		for (const line of this.#lines.values()) line.closed();
		this.#lines.clear();
		const socket = this.#socket;
		this.#socket = undefined;
		for (const done of this.#waiting.splice(0)) done();
		if (!socket) return;
		socket.on("error", () => {});
		if (socket.readyState === WebSocket.CONNECTING) socket.terminate();
		else socket.close(1000);
	}
}
