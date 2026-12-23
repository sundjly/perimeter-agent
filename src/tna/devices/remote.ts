/**
 * 让配对过的设备连到本机模式的 TNA。
 * 主端口始终只在回环上，共享令牌也只在那里管用；这里另开一个端口，只认设备自己的凭证。
 *   network  同一网络（局域网、Tailscale）里的设备直接连
 *   proxy    仍只听回环，由 `tailscale serve` 或自己的反向代理接进来
 *   relay    不开端口，只经中转
 * 配了中转时，前两种也会同时挂到中转上：手机先试直连，连不上再走中转。
 */
import type { IncomingMessage, Server } from "node:http";
import type { AddressInfo } from "node:net";
import { WebSocketServer } from "ws";
import { TnaError } from "../db.ts";
import { isPrivate, localRoutes, remoteHostOk, type Route } from "./network.ts";
import { RelayAgent, type RelaySettings, type RelayStatus } from "./relay.ts";
import type { Devices } from "./store.ts";
import { TunnelHost } from "./tunnel.ts";

export const REMOTE_MODES = ["off", "network", "proxy", "relay"] as const;
export type RemoteMode = typeof REMOTE_MODES[number];
interface Settings { mode: RemoteMode; port?: number; url?: string; relay?: RelaySettings }
export interface RemoteStatus {
	/** 生产部署本来就有公开地址，没有这个开关 */
	configurable: boolean;
	mode: RemoteMode;
	listening: boolean;
	port?: number;
	/** 自己配置的公开地址 */
	url?: string;
	/** 设备可以用来连接的地址，按好用程度排 */
	routes: Route[];
	/** 开着但没能监听 */
	error?: string;
	/** 配了中转才有；登记口令不往外说 */
	relay?: RelayStatus & { key: boolean };
	/** 应用连接用的地址，带着端到端加密的钥匙；只有配对过的人看得到 */
	addresses: string[];
}

const PORT_TRIES = 20;
const RELAY_WAIT_MS = 8_000;
const MAX_LINES = 64;

export class RemoteAccess {
	readonly #devices: Devices;
	readonly #create: () => Server;
	readonly #createInner: () => Server;
	readonly #origins: readonly string[] | undefined;
	readonly #log: (line: string) => void;
	#settings: Settings;
	#server: Server | undefined;
	#host: TunnelHost | undefined;
	#relay: RelayAgent | undefined;
	readonly #lines = new WebSocketServer({ noServer: true, perMessageDeflate: false, maxPayload: 1 << 20 });
	#error: string | undefined;
	#mainPort = 0;
	/** 开关连点两下时按顺序做 */
	#last: Promise<unknown> = Promise.resolve();

	/** create 造监听端口的服务，inner 造隧道里面那个不监听的。origins：生产部署的公开地址，给了就没有开关 */
	constructor(devices: Devices, create: () => Server, inner: () => Server, options: { origins?: readonly string[]; log: (line: string) => void }) {
		this.#devices = devices;
		this.#create = create;
		this.#createInner = inner;
		this.#origins = options.origins;
		this.#log = options.log;
		this.#settings = this.#load();
	}

	#load(): Settings {
		try {
			const raw = JSON.parse(this.#devices.meta("remote") ?? "{}") as Partial<Settings>;
			return { mode: REMOTE_MODES.includes(raw.mode!) ? raw.mode! : "off", ...(Number.isInteger(raw.port) ? { port: raw.port! } : {}), ...(typeof raw.url === "string" ? { url: raw.url } : {}), ...(typeof raw.relay?.url === "string" ? { relay: raw.relay } : {}) };
		} catch {
			return { mode: "off" };
		}
	}

	/** 配置里写明的公开地址的 Host；远程通道的 Host 检查要放行它 */
	get hosts(): ReadonlySet<string> {
		return new Set(this.#settings.url ? [new URL(this.#settings.url).host] : []);
	}

	/** 反向代理在本机终止 TLS：来的都是回环，cookie 要带 Secure */
	get proxied(): boolean {
		return this.#settings.mode === "proxy";
	}

	status(): RemoteStatus {
		if (this.#origins) return { configurable: false, mode: "network", listening: true, routes: this.#origins.map((url) => ({ url, kind: "url" as const })), addresses: [...this.#origins] };
		const { mode, url, relay } = this.#settings;
		const port = (this.#server?.address() as AddressInfo | null | undefined)?.port;
		const listening = port !== undefined;
		const key = this.#host?.key;
		const direct: Route[] = !listening ? [] : [...(url ? [{ url, kind: "url" as const }] : []), ...(mode === "network" ? localRoutes(port) : [])];
		const via = this.#relay?.status();
		return {
			configurable: true, mode, listening, ...(port === undefined ? {} : { port }), ...(url ? { url } : {}), ...(this.#error ? { error: this.#error } : {}),
			...(relay ? { relay: { ...(via ?? { url: relay.url, state: "connecting" as const, web: false }), key: relay.key !== undefined } } : {}),
			routes: [...direct, ...(via ? [{ url: via.url, kind: "relay" as const }] : [])],
			addresses: key === undefined ? direct.map((r) => r.url) : [...direct.map((r) => (r.url.startsWith("https:") ? r.url : `e2e:${r.url}#${key}`)), ...(via ? [`relay:${via.url}#${key}`] : [])],
		};
	}

	async set(input: { mode: RemoteMode; url?: string }): Promise<RemoteStatus> {
		this.#own();
		const url = input.url?.trim() ? httpsOrigin(input.url, "公开地址必须是 https，且只到域名为止") : undefined;
		if (input.mode === "proxy" && !url) throw new TnaError("invalid_input", "走反向代理时要填它的 https 地址");
		if (input.mode === "relay" && !this.#settings.relay) throw new TnaError("invalid_input", "还没有设置中转的地址");
		const status = await this.#change({ ...this.#settings, mode: input.mode, url });
		if (input.mode !== "relay") return status;
		// 只剩中转这一条路：连上了再说好了
		await this.#relay?.settled(RELAY_WAIT_MS);
		return this.status();
	}

	/** 换中转地址；不给地址就是不用中转。顺带把访问打开：填中转就是为了从外面连 */
	async setRelay(input: { url?: string; key?: string }): Promise<RemoteStatus> {
		this.#own();
		const { mode } = this.#settings;
		if (!input.url?.trim()) return this.#change({ ...this.#settings, relay: undefined, mode: mode === "relay" ? "off" : mode });
		const url = httpsOrigin(input.url, "中转地址必须是 https，且只到域名为止", true);
		// 改地址时没再填口令：同一个中转就沿用原来的
		const key = input.key?.trim() || (this.#settings.relay?.url === url ? this.#settings.relay.key : undefined);
		const status = await this.#change({ ...this.#settings, relay: { url, ...(key ? { key } : {}) }, mode: mode === "off" ? "network" : mode });
		await this.#relay?.settled(RELAY_WAIT_MS);
		return { ...status, ...this.status() };
	}

	#own(): void {
		if (this.#origins) throw new TnaError("invalid_transition", "这个部署本来就能从外面访问，不需要打开");
	}
	#change({ mode, port, url, relay }: { [K in keyof Settings]: Settings[K] | undefined }): Promise<RemoteStatus> {
		return this.#queue(async () => {
			await this.#stop();
			this.#settings = { mode: mode!, ...(port === undefined ? {} : { port }), ...(url ? { url } : {}), ...(relay ? { relay } : {}) };
			this.#save();
			await this.#start();
			return this.status();
		});
	}

	/** 主端口开始监听之后调用。开不起来只记下原因：手机连不上不该让整个 TNA 起不来 */
	start(mainPort: number): Promise<void> {
		this.#mainPort = mainPort;
		return this.#origins ? Promise.resolve() : this.#queue(() => this.#start());
	}

	close(): Promise<void> {
		return this.#queue(() => this.#stop());
	}

	#queue<T>(work: () => Promise<T>): Promise<T> {
		const next = this.#last.then(work, work);
		this.#last = next.catch(() => {});
		return next;
	}

	#save(): void {
		this.#devices.setMeta("remote", JSON.stringify(this.#settings));
	}

	async #start(): Promise<void> {
		this.#error = undefined;
		const { mode, port, relay } = this.#settings;
		if (mode === "off" || this.#mainPort === 0) return;
		this.#host ??= await TunnelHost.open(this.#devices, this.#createInner());
		if (relay) this.#relay = new RelayAgent(relay, this.#host, this.#log);
		if (mode === "relay") return;
		const host = mode === "network" ? "0.0.0.0" : "127.0.0.1";
		// 端口定下来就不换：手机上存的是地址加端口
		const ports = port !== undefined ? [port] : Array.from({ length: PORT_TRIES }, (_, i) => this.#mainPort + 1 + i).filter((p) => p < 65536);
		for (const p of ports) {
			const server = this.#create();
			const err = await new Promise<NodeJS.ErrnoException | undefined>((resolve) => {
				server.once("error", resolve);
				server.listen(p, host, () => {
					server.off("error", resolve);
					resolve(undefined);
				});
			});
			if (!err) {
				this.#server = server;
				server.on("upgrade", (req, socket, head) => {
					socket.on("error", () => {});
					if (!this.#mayOpen(req)) return void socket.end("HTTP/1.1 403 Forbidden\r\nConnection: close\r\n\r\n");
					this.#lines.handleUpgrade(req, socket, head, (ws) => {
						const line = this.#host!.accept((data) => ws.readyState === ws.OPEN && ws.send(data), () => ws.close(1008));
						ws.on("message", (data, binary) => line.receive(binary ? new Uint8Array(data as Buffer) : String(data)));
						ws.on("close", () => line.closed());
						ws.on("error", () => {});
					});
				});
				if (port === undefined) {
					this.#settings.port = p;
					this.#save();
				}
				return;
			}
			this.#error = err.code === "EADDRINUSE" ? `端口 ${p} 被别的程序占用` : `端口 ${p} 打不开`;
			this.#log(`[tna-remote] 端口 ${p} 打不开：${err.code ?? err.name}`);
		}
	}

	/** 局域网里直连的加密通道。不看 Origin：没有配对时给的钥匙，握手就过不去 */
	#mayOpen(req: IncomingMessage): boolean {
		return req.url === "/tunnel" && this.#lines.clients.size < MAX_LINES && isPrivate(req.socket.remoteAddress ?? "") && remoteHostOk(req.headers.host, this.hosts);
	}

	async #stop(): Promise<void> {
		this.#relay?.close();
		this.#relay = undefined;
		for (const ws of this.#lines.clients) ws.terminate();
		const server = this.#server;
		this.#server = undefined;
		if (!server) return;
		const closed = new Promise<void>((resolve) => server.close(() => resolve()));
		// 手机上的长连接也断开：关掉就是关掉
		server.closeAllConnections();
		await closed;
	}
}

/** 只到域名为止的 https 地址。中转可以就在自己网络里：内容另有加密，明文 http 也不泄露什么 */
function httpsOrigin(text: string, message: string, local = false): string {
	const url = URL.canParse(text.trim()) ? new URL(text.trim()) : undefined;
	const ok = url && (url.protocol === "https:" || (local && url.protocol === "http:" && remoteHostOk(url.host, new Set())));
	if (!ok || url.username || url.pathname !== "/" || url.search || url.hash) throw new TnaError("invalid_input", message);
	return url.origin;
}
