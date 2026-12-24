/** 整个应用的状态：配对过的服务器、几个开关、没写完的草稿。 */
import type { Target } from "../../../desktop/src/links.js";
import type { Fetch } from "./address.ts";
import { Connection, type Snapshot } from "./connection.ts";
import { pair } from "./pair.ts";
import type { InboxItem, Server, Storage } from "./types.ts";

export interface Settings { lang: "auto" | "zh" | "en"; lock: boolean; notify: boolean }
export interface StoreDeps { fetch: Fetch; uuid: () => string; storage: Storage; secure: Storage; device: { name: string; platform: "ios" | "android" } }
export interface AppState { ready: boolean; servers: Snapshot[]; settings: Settings }

const DEFAULTS: Settings = { lang: "auto", lock: false, notify: false };
const credentialKey = (id: string): string => `credential.${id}`;

export class Store {
	readonly #deps: StoreDeps;
	readonly #connections = new Map<string, Connection>();
	readonly #listeners = new Set<() => void>();
	#settings = DEFAULTS;
	#drafts: Record<string, string> = {};
	#state: AppState = { ready: false, servers: [], settings: DEFAULTS };
	#active = false;

	constructor(deps: StoreDeps) {
		this.#deps = deps;
	}

	snapshot = (): AppState => this.#state;
	subscribe = (listener: () => void): (() => void) => {
		this.#listeners.add(listener);
		return () => this.#listeners.delete(listener);
	};
	#changed(): void {
		this.#state = { ready: true, servers: [...this.#connections.values()].map((c) => c.snapshot()), settings: this.#settings };
		for (const listener of this.#listeners) listener();
	}

	async #read<T>(key: string, fallback: T): Promise<T> {
		try {
			return JSON.parse(await this.#deps.storage.get(key) ?? "") as T;
		} catch {
			return fallback;
		}
	}

	async load(): Promise<void> {
		this.#settings = { ...DEFAULTS, ...await this.#read<Partial<Settings>>("settings", {}) };
		this.#drafts = await this.#read("drafts", {});
		for (const server of await this.#read<Server[]>("servers", [])) {
			const credential = await this.#deps.secure.get(credentialKey(server.id));
			// 换了手机、从备份恢复：钥匙串里没有凭证，要重新配对
			if (credential) await this.#open(server, credential).restore();
		}
		this.#changed();
	}

	#open(server: Server, credential: string): Connection {
		const connection = new Connection(server, credential, this.#deps);
		this.#connections.set(server.id, connection);
		let known = server;
		connection.subscribe(() => {
			const next = connection.snapshot().server;
			if (next !== known && this.#connections.get(server.id) === connection) {
				known = next;
				void this.#saveServers();
			}
			this.#changed();
		});
		return connection;
	}

	#saveServers(): Promise<void> {
		return this.#deps.storage.set("servers", JSON.stringify([...this.#connections.values()].map((c) => c.snapshot().server)));
	}

	connection(id: string): Connection | undefined { return this.#connections.get(id); }
	connections(): Connection[] { return [...this.#connections.values()]; }

	/** 应用到前台连上，到后台断开 */
	setActive(active: boolean): void {
		this.#active = active;
		for (const c of this.#connections.values()) active ? c.start() : c.stop();
	}
	networkChanged(): void {
		for (const c of this.#connections.values()) c.networkChanged();
	}

	/** 同一台服务器再配一次对就是换新凭证 */
	async add(target: Target): Promise<Server> {
		const { server, credential } = await pair(target, this.#deps.device, this.#deps.fetch);
		this.#connections.get(server.id)?.stop();
		await this.#deps.secure.set(credentialKey(server.id), credential);
		const connection = this.#open(server, credential);
		await connection.restore();
		await this.#saveServers();
		this.#changed();
		if (this.#active) connection.start();
		return server;
	}

	async remove(id: string): Promise<void> {
		const connection = this.#connections.get(id);
		if (!connection) return;
		await Promise.race([connection.leave().catch(() => {}), new Promise((done) => setTimeout(done, 5_000))]);
		this.#connections.delete(id);
		await connection.forget();
		await this.#deps.secure.remove(credentialKey(id));
		await this.#saveServers();
		this.#changed();
	}

	async set(patch: Partial<Settings>): Promise<void> {
		this.#settings = { ...this.#settings, ...patch };
		await this.#deps.storage.set("settings", JSON.stringify(this.#settings));
		this.#changed();
	}

	/** 切走、来电、应用被系统收掉，写了一半的话都还在 */
	draft(key: string): string { return this.#drafts[key] ?? ""; }
	setDraft(key: string, text: string): void {
		if (text) this.#drafts[key] = text;
		else delete this.#drafts[key];
		void this.#deps.storage.set("drafts", JSON.stringify(this.#drafts));
	}
}

/** 等人的事：摘要里的不算，和网页、桌面的角标一致 */
export const waitingCount = (servers: readonly Snapshot[]): number => servers.reduce((n, s) => n + (s.inbox?.items.length ?? 0), 0);
export const findItem = (snapshot: Snapshot | undefined, id: string): InboxItem | undefined => [...snapshot?.inbox?.items ?? [], ...snapshot?.inbox?.digest ?? []].find((i) => i.id === id);

/** 后台醒来时：比上次多出来的事，通知类不打扰 */
export function freshItems(items: readonly InboxItem[], seen: readonly string[] | undefined): InboxItem[] {
	const known = new Set(seen);
	return seen === undefined ? [] : items.filter((i) => i.category !== "notice" && !known.has(i.id));
}
