/** 和一台服务器的连接：找地址、收件箱与任务的实时更新、离线时的缓存和排队。界面只读 snapshot()。 */
import { type ApiError, createApi } from "../../../../web/tna/api.js";
import { tr } from "../../../../web/tna/i18n.js";
import { connectStream } from "../../../../web/tna/sse.js";
import { isRelay, shown, tidy } from "../../../desktop/src/links.js";
import { allowed, type Fetch, findAddress } from "./address.ts";
import { type AppFiles, type FramePage, framePage } from "./frame.ts";
import type { Inbox, InboxItem, Me, Project, Queued, Routed, Server, Storage, TaskSummary } from "./types.ts";

/** connecting：在找地址；removed：服务器不认这台设备了（被移除、太久没用），要重新配对 */
export type Status = "connecting" | "live" | "offline" | "removed";
export interface Snapshot {
	server: Server;
	status: Status;
	url?: string;
	me?: Me;
	projects: Project[];
	inbox?: Inbox;
	tasks: TaskSummary[];
	/** 数据是什么时候的 */
	at?: number;
	queue: Queued[];
}
export interface Deps { fetch: Fetch; uuid: () => string; storage: Storage; now?: () => number }

/** 换过网络以后，核对过的地址最多再信这么久 */
const TRUST_MS = 10 * 60_000;
const SETTLE_MS = 250;
/** 连不上时先试得勤，一直连不上再放慢 */
const RETRY_MS = [1_000, 2_000, 4_000, 8_000, 15_000];
const network = (err: unknown): boolean => (err as ApiError).status === 0;

export class Connection {
	readonly #credential: string;
	readonly #deps: Required<Deps>;
	readonly #listeners = new Set<() => void>();
	#state: Snapshot;
	#url: string | undefined;
	#checkedAt = 0;
	#finding: Promise<string> | undefined;
	#abandon: (() => void) | undefined;
	#stream: { stop(): void; kick(): void } | undefined;
	#settle: ReturnType<typeof setTimeout> | undefined;
	#retry: ReturnType<typeof setTimeout> | undefined;
	#misses = 0;
	#refreshing: Promise<void> | undefined;
	#again = false;
	#flushing = false;
	readonly api: ReturnType<typeof createApi>;

	constructor(server: Server, credential: string, deps: Deps) {
		this.#credential = credential;
		this.#deps = { now: Date.now, ...deps };
		this.#state = { server, status: "connecting", projects: [], tasks: [], queue: [] };
		this.api = this.#client(deps.uuid);
	}

	#client(uuid: () => string): ReturnType<typeof createApi> {
		return createApi({ fetch: (path: string, init: RequestInit) => this.#request(path, init), auth: () => ({}), uuid, onUnauthenticated: () => this.#removed() });
	}

	snapshot = (): Snapshot => this.#state;
	subscribe = (listener: () => void): (() => void) => {
		this.#listeners.add(listener);
		return () => this.#listeners.delete(listener);
	};
	#set(patch: Partial<Snapshot>): void {
		this.#state = { ...this.#state, ...patch };
		for (const listener of this.#listeners) listener();
	}

	// ── 缓存 ──

	get #key(): string { return `server.${this.#state.server.id}`; }

	/** 先把上次的内容摆出来，没网也有东西看 */
	async restore(): Promise<void> {
		try {
			const saved = JSON.parse(await this.#deps.storage.get(`${this.#key}.cache`) ?? "{}") as Partial<Snapshot>;
			const queue = JSON.parse(await this.#deps.storage.get(`${this.#key}.queue`) ?? "[]") as Queued[];
			const { me, projects = [], inbox, tasks = [], at } = saved;
			this.#set({ projects, tasks, queue, ...(me ? { me } : {}), ...(inbox ? { inbox } : {}), ...(at ? { at } : {}) });
		} catch {
			// 缓存坏了就当没有
		}
	}

	async forget(): Promise<void> {
		this.stop();
		await Promise.all([this.#deps.storage.remove(`${this.#key}.cache`), this.#deps.storage.remove(`${this.#key}.queue`), this.#deps.storage.remove(`${this.#key}.app`)]);
	}

	// ── 地址 ──

	async #address(): Promise<string> {
		if (this.#url && this.#deps.now() - this.#checkedAt < TRUST_MS) return this.#url;
		if (this.#finding) return this.#finding;
		const moved = new Promise<undefined>((done) => { this.#abandon = () => done(undefined); });
		return this.#finding = Promise.race([moved, findAddress(this.#state.server, this.#credential, this.#deps.fetch, () => this.#deps.uuid().replaceAll("-", ""))]).then((found) => {
			// 找的时候网络又变了：那是旧网络的结果，等着的都跟新的那次走
			if (!found) return this.#address();
			this.#finding = undefined;
			if (found.removed) this.#removed();
			if (!found.url) throw new Error("unreachable");
			this.#url = found.url;
			this.#checkedAt = this.#deps.now();
			this.#set({ url: found.url });
			return found.url;
		});
	}

	async #request(path: string, init: RequestInit): Promise<Response> {
		const send = async (): Promise<Response> => {
			const url = await this.#address();
			const { credentials: _, cache: __, ...rest } = init;
			return this.#deps.fetch(`${url}${path}`, { ...rest, headers: { ...rest.headers as Record<string, string>, authorization: `Bearer ${this.#credential}` } });
		};
		try {
			return await send();
		} catch (err) {
			// 可能是换了网络：换个地址再来一次。写请求带着幂等键，重发不会做两遍
			if (init.signal?.aborted || this.#state.status === "removed" || this.#url === undefined) throw err;
			this.#url = undefined;
			return send();
		}
	}

	#removed(): void {
		this.stop();
		this.#set({ status: "removed" });
	}

	// ── 实时更新 ──

	/** 应用在前台时才连着；后台的事由推送负责 */
	start(): void {
		if (this.#stream) return;
		if (this.#state.status !== "live") this.#set({ status: "connecting" });
		void this.refresh();
		this.#stream = connectStream({
			open: (since: number, signal: AbortSignal) => this.api.stream(since, signal),
			onEvent: () => this.#soon(),
			onReset: () => this.#soon(),
			// 连上：断开期间可能漏了事，整个重读。断了：读一次，读不到就如实标成连不上
			onStatus: () => { if (this.#state.status !== "removed") this.#soon(); },
		});
	}

	stop(): void {
		this.#stream?.stop();
		this.#stream = undefined;
		clearTimeout(this.#settle);
		clearTimeout(this.#retry);
	}

	/** 换了 Wi-Fi、开了 VPN：旧地址可能已经是别人的 */
	networkChanged(): void {
		this.#url = undefined;
		this.#finding = undefined;
		this.#abandon?.();
		if (!this.#stream && this.#state.status !== "removed") return;
		this.stop();
		this.start();
	}

	#soon(): void {
		clearTimeout(this.#settle);
		this.#settle = setTimeout(() => void this.refresh(), SETTLE_MS);
	}

	/** 同时只读一份；读的过程中又有变化就再读一遍 */
	refresh(): Promise<void> {
		if (this.#refreshing) {
			this.#again = true;
			return this.#refreshing;
		}
		return this.#refreshing = this.#load().finally(() => {
			this.#refreshing = undefined;
			if (!this.#again) return;
			this.#again = false;
			void this.refresh();
		});
	}

	async #load(): Promise<void> {
		clearTimeout(this.#retry);
		try {
			const [me, { projects }, inbox, { tasks }] = await Promise.all([this.api.get("/me"), this.api.get("/projects"), this.api.get("/inbox"), this.api.get("/tasks?limit=200")]) as [Me, { projects: Project[] }, Inbox, { tasks: TaskSummary[] }];
			const at = this.#deps.now();
			this.#misses = 0;
			this.#set({ status: "live", me, projects, inbox, tasks, at });
			void this.#deps.storage.set(`${this.#key}.cache`, JSON.stringify({ me, projects, inbox, tasks, at }));
			void this.#learn();
			void this.flush();
		} catch {
			if (this.#state.status === "removed") return;
			this.#set({ status: "offline" });
			if (this.#stream) this.#retry = setTimeout(() => void this.refresh(), RETRY_MS[Math.min(this.#misses++, RETRY_MS.length - 1)]);
		}
	}

	/** 电脑后来又多了地址（装了 Tailscale、换了网段）：记下来，出门也找得到 */
	async #learn(): Promise<void> {
		try {
			const { addresses } = await this.api.get("/remote") as { addresses: string[] };
			const { server } = this.#state;
			// 换过中转就只留新的那个：旧的不再连着电脑
			const known = server.urls.filter((u) => !isRelay(u));
			const urls = tidy([...addresses.filter(allowed), ...known]).slice(0, 8);
			if (urls.length !== server.urls.length || urls.some((u) => !server.urls.includes(u))) this.#set({ server: { ...server, urls } });
		} catch {
			// 不影响使用
		}
	}

	// ── 做事 ──

	async decide(item: InboxItem, option: number, note: string): Promise<void> {
		await this.api.write(`/decisions/${encodeURIComponent(item.taskId)}/${encodeURIComponent(item.decision!.id)}/resolve`, { option, ...(note.trim() ? { note: note.trim() } : {}) });
		await this.refresh();
	}

	async confirm(item: InboxItem): Promise<void> {
		await this.api.write(`/tasks/${encodeURIComponent(item.taskId)}/confirm`, { expectedVersion: item.quickConfirm!.expectedVersion });
		await this.refresh();
	}

	/** 返回 false：推送还在进行 */
	async retryDelivery(item: InboxItem): Promise<boolean> {
		const { pending } = await this.api.write(`/tasks/${encodeURIComponent(item.taskId)}/delivery/retry`, { repo: item.delivery!.repo }) as { pending?: boolean };
		await this.refresh();
		return !pending;
	}

	async abandonDelivery(item: InboxItem, reason: string): Promise<void> {
		await this.api.write(`/tasks/${encodeURIComponent(item.taskId)}/delivery/abandon`, { repo: item.delivery!.repo, reason });
		await this.refresh();
	}

	/** 交办。连不上就排进队里，返回 undefined */
	async delegate(input: { text: string; project?: string; kind?: string }): Promise<Routed | undefined> {
		const item: Queued = { id: this.#deps.uuid(), ...input };
		try {
			const routed = await this.#send(item);
			await this.refresh();
			return routed;
		} catch (err) {
			if (!network(err)) throw err;
			this.#enqueue([...this.#state.queue, item]);
			return undefined;
		}
	}

	#send({ id, text, project, kind }: Queued): Promise<Routed> {
		return this.#client(() => id).write("/messages", { text, ...(project ? { project } : {}), ...(kind ? { kind } : {}) }) as Promise<Routed>;
	}

	async follow(messageId: string, path: "undo" | "reassign", body?: { newTask?: true; taskId?: string; project?: string }): Promise<Routed> {
		const routed = await this.api.write(`/messages/${encodeURIComponent(messageId)}/${path}`, body) as Routed;
		await this.refresh();
		return routed;
	}

	#enqueue(queue: Queued[]): void {
		this.#set({ queue });
		void this.#deps.storage.set(`${this.#key}.queue`, JSON.stringify(queue));
	}

	/** 人处理过它的归属：记下新结果，建成任务就不用再留着 */
	settle(id: string, routed: Routed): void {
		if (routed.action === "created") this.unqueue(id);
		else this.#enqueue(this.#state.queue.map((q) => (q.id === id ? { ...q, routed } : q)));
	}

	unqueue(id: string): void {
		this.#enqueue(this.#state.queue.filter((q) => q.id !== id));
	}

	/** 按先后发出去；服务器明确拒绝的留下来给人看，不挡后面的 */
	async flush(): Promise<void> {
		if (this.#flushing) return;
		this.#flushing = true;
		try {
			let sent = false;
			for (const item of this.#state.queue.filter((q) => !q.error && !q.routed)) {
				try {
					const routed = await this.#send(item);
					if (routed.action === "created") this.unqueue(item.id);
					else this.#enqueue(this.#state.queue.map((q) => (q.id === item.id ? { ...q, routed } : q)));
					sent = true;
				} catch (err) {
					if (network(err)) break;
					this.#enqueue(this.#state.queue.map((q) => (q.id === item.id ? { ...q, error: (err as Error).message } : q)));
				}
			}
			if (sent) this.#soon();
		} finally {
			this.#flushing = false;
		}
	}

	/** 在应用里打开网页版的某一页：换一个一次性的码，网页拿不到长期凭证。直连时给地址，经中转时给装好的一页 */
	async webPage(to: string): Promise<string | FramePage> {
		const { code } = await this.api.write("/session/web", undefined) as { code: string };
		const address = await this.#address();
		if (isRelay(address)) return framePage({ address, origin: shown(address), code, to, app: await this.#app() });
		return `${shown(address)}/auth/web?code=${encodeURIComponent(code)}&to=${encodeURIComponent(to)}`;
	}

	/** 网页版的代码存一份在手机上，电脑没换版本就不用再下 */
	async #app(): Promise<AppFiles> {
		const key = `${this.#key}.app`;
		const saved = await this.#deps.storage.get(key).then((t) => (t ? JSON.parse(t) as { etag: string; app: AppFiles } : undefined)).catch(() => undefined);
		const res = await this.#request("/tna/app.json", saved ? { headers: { "if-none-match": saved.etag } } : {});
		if (saved && res.status === 304) return saved.app;
		if (!res.ok) throw new Error(tr`请求失败（${res.status}）`);
		const app = await res.json() as AppFiles;
		void this.#deps.storage.set(key, JSON.stringify({ etag: res.headers.get("etag"), app })).catch(() => {});
		return app;
	}

	registerPush(token: string, lang: "zh" | "en"): Promise<unknown> { return this.api.write("/devices/push", { token, lang }); }
	unregisterPush(): Promise<unknown> { return this.api.write("/devices/push", undefined, "DELETE"); }
	/** 移除前告诉服务器一声；连不上也照样移除，电脑上还能再删 */
	leave(): Promise<unknown> { return this.api.write(`/devices/${encodeURIComponent(this.#state.server.device)}/revoke`, undefined); }
}
