/**
 * 把「有事等你」推到手机上（PRD R-11）。只推会出现在收件箱正文里的条目：
 * 已经进定时摘要的（打断额度用完）不推。内容默认只有类别——推送经过浏览器厂商的服务器。
 */
import { TnaError, type TnaDb } from "../db.ts";
import type { InboxResult } from "../orchestrator/commands.ts";
import type { Ctx, InboxItem, Task, TaskEvent } from "../types.ts";
import type { Devices } from "../devices/store.ts";
import { ExpoPush } from "./expo.ts";
import { allowedEndpoint, encryptPush, type PushKeys, type Vapid, validKeys, vapidHeader } from "./webpush.ts";

/** vapid：浏览器推送，要自己配密钥。expo：手机应用的推送，经 Expo 转给苹果和谷歌，缺省可用、每台手机自己开 */
export interface PushConfig { vapid?: Vapid; includeTitle?: boolean; expo?: boolean }

export interface PushApp {
	store: { subscribe(listener: (e: TaskEvent) => void): () => void };
	inbox(ctx: Ctx): InboxResult;
	readableTask(ctx: Ctx, taskId: string): Task;
}

interface Row { endpoint: string; p256dh: string; auth: string; lang: string }

const SCHEMA = `
CREATE TABLE IF NOT EXISTS tna_push_subscriptions (
  tenant_id TEXT NOT NULL, endpoint TEXT NOT NULL, actor TEXT NOT NULL, p256dh TEXT NOT NULL, auth TEXT NOT NULL, lang TEXT NOT NULL, at INTEGER NOT NULL,
  PRIMARY KEY (tenant_id, endpoint)
) STRICT;
CREATE INDEX IF NOT EXISTS tna_push_actor ON tna_push_subscriptions (tenant_id, actor, at);
`;
const MAX_PER_PERSON = 10;
const TIMEOUT_MS = 10_000;

/** 事件对应收件箱里的哪一条 */
function itemOf(e: TaskEvent): string | undefined {
	switch (e.body.type) {
		case "decision.requested": return `decision:${e.taskId}:${e.body.request.id}`;
		case "contract.drafted": return `contract:${e.taskId}`;
		case "review.ready": return `review:${e.taskId}`;
		case "task.failed": return `exception:${e.taskId}`;
		default: return undefined;
	}
}

export class PushService {
	/** 没配浏览器推送时没有 */
	readonly publicKey: string | undefined;
	#devices: Devices | undefined;
	#expo: ExpoPush | undefined;
	#db: TnaDb;
	#app: PushApp;
	#config: PushConfig;
	#fetch: typeof fetch;
	#log: (line: string) => void;
	#off: () => void;
	#sending = new Set<Promise<unknown>>();

	constructor(db: TnaDb, app: PushApp, config: PushConfig, options: { fetch?: typeof fetch; log?: (line: string) => void; devices?: Devices } = {}) {
		db.migrate([{ id: "push-1", sql: SCHEMA }]);
		this.#db = db;
		this.#app = app;
		this.#config = config;
		this.#fetch = options.fetch ?? fetch;
		this.#log = options.log ?? (() => {});
		this.publicKey = config.vapid?.publicKey;
		this.#devices = options.devices;
		if (options.devices && config.expo !== false) this.#expo = new ExpoPush(options.devices, this.#fetch, this.#log);
		this.#off = app.store.subscribe((e) => this.#onEvent(e));
	}

	/** 手机应用能不能登记推送 */
	get native(): boolean {
		return this.#expo !== undefined;
	}

	subscribe(ctx: Ctx, input: { endpoint: string; keys: PushKeys; lang: string }): void {
		if (!this.#config.vapid) throw new TnaError("not_found", "没有开启推送");
		if (!allowedEndpoint(input.endpoint)) throw new TnaError("invalid_input", "不是受支持的浏览器推送地址");
		if (!validKeys(input.keys)) throw new TnaError("invalid_input", "推送密钥格式不对");
		this.#db.tx(() => {
			// 同一台设备换了人登录：订阅跟着现在这个人走
			this.#db.run(
				"INSERT INTO tna_push_subscriptions (tenant_id, endpoint, actor, p256dh, auth, lang, at) VALUES (?,?,?,?,?,?,?) ON CONFLICT (tenant_id, endpoint) DO UPDATE SET actor=excluded.actor, p256dh=excluded.p256dh, auth=excluded.auth, lang=excluded.lang, at=excluded.at",
				ctx.tenantId, input.endpoint, ctx.actor.id, input.keys.p256dh, input.keys.auth, input.lang, this.#db.clock.now());
			this.#db.run(
				"DELETE FROM tna_push_subscriptions WHERE tenant_id=? AND actor=? AND endpoint NOT IN (SELECT endpoint FROM tna_push_subscriptions WHERE tenant_id=? AND actor=? ORDER BY at DESC, rowid DESC LIMIT ?)",
				ctx.tenantId, ctx.actor.id, ctx.tenantId, ctx.actor.id, MAX_PER_PERSON);
		});
	}

	unsubscribe(ctx: Ctx, endpoint: string): void {
		this.#db.run("DELETE FROM tna_push_subscriptions WHERE tenant_id=? AND actor=? AND endpoint=?", ctx.tenantId, ctx.actor.id, endpoint);
	}

	#rows(tenantId: string, actor: string): Row[] {
		return this.#db.all<Row & Record<string, unknown>>("SELECT endpoint, p256dh, auth, lang FROM tna_push_subscriptions WHERE tenant_id=? AND actor=?", tenantId, actor);
	}

	/** 给自己发一条，确认这台设备收得到；返回送达推送服务的设备数 */
	async test(ctx: Ctx): Promise<number> {
		const sent = await Promise.all(this.#rows(ctx.tenantId, ctx.actor.id).map((row) => this.#send(ctx.tenantId, row, { category: "test" })));
		return sent.filter(Boolean).length + await this.#sendNative(ctx, { category: "test" });
	}

	#sendNative(ctx: Ctx, item: { category: InboxItem["category"] | "test"; title?: string; taskId?: string }, waiting?: number): Promise<number> {
		const targets = this.#expo ? this.#devices!.pushTargets(ctx.tenantId, ctx.actor.id) : [];
		if (targets.length === 0) return Promise.resolve(0);
		return this.#expo!.send(ctx.tenantId, targets, { category: item.category, ...(item.taskId ? { taskId: item.taskId } : {}), ...(waiting === undefined ? {} : { badge: waiting }), ...(this.#config.includeTitle && item.title ? { title: item.title.slice(0, 200) } : {}) });
	}

	#onEvent(e: TaskEvent): void {
		const id = itemOf(e);
		if (id === undefined) return;
		// 等同一批事件都落定再看收件箱：自动验收的任务会在同一个事务里离开待审阅
		queueMicrotask(() => {
			try {
				this.#announce(e, id);
			} catch (err) {
				this.#log(`[tna-push] 没有发出：${err instanceof Error ? err.name : typeof err}`);
			}
		});
	}

	#announce(e: TaskEvent, id: string): void {
		const people = this.#db.all<{ actor: string }>("SELECT DISTINCT actor FROM tna_push_subscriptions WHERE tenant_id=?", e.tenantId);
		for (const actor of new Set([...people.map((p) => p.actor), ...(this.#expo ? this.#devices!.pushOwners(e.tenantId) : [])])) {
			const ctx: Ctx = { tenantId: e.tenantId, actor: { kind: "human", id: actor } };
			let task: Task;
			try {
				task = this.#app.readableTask(ctx, e.taskId);
			} catch {
				continue;
			}
			if (task.ownership.delegator !== actor && !task.ownership.reviewers.includes(actor)) continue;
			const { items } = this.#app.inbox(ctx);
			const item = items.find((i) => i.id === id);
			if (!item) continue;
			for (const row of this.#rows(e.tenantId, actor)) this.#track(this.#send(e.tenantId, row, item));
			this.#track(this.#sendNative(ctx, item, items.length));
		}
	}

	#track(work: Promise<unknown>): void {
		this.#sending.add(work);
		void work.finally(() => this.#sending.delete(work));
	}

	async #send(tenantId: string, row: Row, item: { category: InboxItem["category"] | "test"; title?: string }): Promise<boolean> {
		// 存进来时查过；库可能是别处带来的，发之前再查一遍
		const { vapid } = this.#config;
		if (!vapid || !allowedEndpoint(row.endpoint)) return false;
		const payload = JSON.stringify({ category: item.category, lang: row.lang, ...(this.#config.includeTitle && item.title ? { title: item.title.slice(0, 200) } : {}) });
		try {
			const res = await this.#fetch(row.endpoint, {
				method: "POST", redirect: "error", signal: AbortSignal.timeout(TIMEOUT_MS), body: new Uint8Array(encryptPush(payload, row)),
				headers: {
					authorization: vapidHeader(vapid, row.endpoint, Date.now()),
					"content-encoding": "aes128gcm", "content-type": "application/octet-stream", ttl: "86400",
					urgency: item.category === "decision" ? "high" : "normal", topic: item.category,
				},
			});
			await res.body?.cancel();
			// 浏览器已经退订
			if (res.status === 404 || res.status === 410) this.#db.run("DELETE FROM tna_push_subscriptions WHERE tenant_id=? AND endpoint=?", tenantId, row.endpoint);
			else if (!res.ok) this.#log(`[tna-push] ${new URL(row.endpoint).hostname} 返回 ${res.status}`);
			return res.ok;
		} catch (err) {
			this.#log(`[tna-push] ${new URL(row.endpoint).hostname} 发送失败：${err instanceof Error ? err.name : typeof err}`);
			return false;
		}
	}

	async close(): Promise<void> {
		this.#off();
		await Promise.allSettled(this.#sending);
		this.#expo?.close();
	}
}
