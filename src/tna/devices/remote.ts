/**
 * 让配对过的设备连到本机模式的 TNA。
 * 主端口始终只在回环上，共享令牌也只在那里管用；这里另开一个端口，只认设备自己的凭证。
 *   network  同一网络（局域网、Tailscale）里的设备直接连
 *   proxy    仍只听回环，由 `tailscale serve` 或自己的反向代理接进来
 */
import type { Server } from "node:http";
import type { AddressInfo } from "node:net";
import { TnaError } from "../db.ts";
import { localRoutes, type Route } from "./network.ts";
import type { Devices } from "./store.ts";

export const REMOTE_MODES = ["off", "network", "proxy"] as const;
export type RemoteMode = typeof REMOTE_MODES[number];
interface Settings { mode: RemoteMode; port?: number; url?: string }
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
}

const PORT_TRIES = 20;

export class RemoteAccess {
	readonly #devices: Devices;
	readonly #create: () => Server;
	readonly #origins: readonly string[] | undefined;
	readonly #log: (line: string) => void;
	#settings: Settings;
	#server: Server | undefined;
	#error: string | undefined;
	#mainPort = 0;
	/** 开关连点两下时按顺序做 */
	#last: Promise<unknown> = Promise.resolve();

	/** origins：生产部署的公开地址，给了就没有开关 */
	constructor(devices: Devices, create: () => Server, options: { origins?: readonly string[]; log: (line: string) => void }) {
		this.#devices = devices;
		this.#create = create;
		this.#origins = options.origins;
		this.#log = options.log;
		this.#settings = this.#load();
	}

	#load(): Settings {
		try {
			const raw = JSON.parse(this.#devices.meta("remote") ?? "{}") as Partial<Settings>;
			return { mode: REMOTE_MODES.includes(raw.mode!) ? raw.mode! : "off", ...(Number.isInteger(raw.port) ? { port: raw.port! } : {}), ...(typeof raw.url === "string" ? { url: raw.url } : {}) };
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
		if (this.#origins) return { configurable: false, mode: "network", listening: true, routes: this.#origins.map((url) => ({ url, kind: "url" as const })) };
		const { mode, url } = this.#settings;
		const port = (this.#server?.address() as AddressInfo | null | undefined)?.port;
		const listening = port !== undefined;
		return {
			configurable: true, mode, listening, ...(port === undefined ? {} : { port }), ...(url ? { url } : {}), ...(this.#error ? { error: this.#error } : {}),
			routes: !listening ? [] : [...(url ? [{ url, kind: "url" as const }] : []), ...(mode === "network" ? localRoutes(port) : [])],
		};
	}

	async set(input: { mode: RemoteMode; url?: string }): Promise<RemoteStatus> {
		if (this.#origins) throw new TnaError("invalid_transition", "这个部署本来就能从外面访问，不需要打开");
		let url: string | undefined;
		if (input.url !== undefined && input.url.trim() !== "") {
			const parsed = URL.canParse(input.url.trim()) ? new URL(input.url.trim()) : undefined;
			// 公开地址走公网，凭证不能明文过去；局域网地址由本机自己列出来，不用填
			if (parsed?.protocol !== "https:" || parsed.username || parsed.pathname !== "/" || parsed.search || parsed.hash) throw new TnaError("invalid_input", "公开地址必须是 https，且只到域名为止");
			url = parsed.origin;
		}
		if (input.mode === "proxy" && !url) throw new TnaError("invalid_input", "走反向代理时要填它的 https 地址");
		return this.#queue(async () => {
			await this.#stop();
			this.#settings = { mode: input.mode, ...(this.#settings.port === undefined ? {} : { port: this.#settings.port }), ...(url ? { url } : {}) };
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
		const { mode, port } = this.#settings;
		if (mode === "off" || this.#mainPort === 0) return;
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

	async #stop(): Promise<void> {
		const server = this.#server;
		this.#server = undefined;
		if (!server) return;
		const closed = new Promise<void>((resolve) => server.close(() => resolve()));
		// 手机上的长连接也断开：关掉就是关掉
		server.closeAllConnections();
		await closed;
	}
}
