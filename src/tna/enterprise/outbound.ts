/**
 * 出站 webhook（PRD T-11）：把任务的状态变化推给外部系统。
 * 只推元数据（任务 id、项目、事件类型、状态），正文要对方凭自己的令牌来取。
 * 防 SSRF：只允许 https 与配置里列出的主机；连接时再查一次解析出来的地址，内网地址一律拒绝。
 */
import { createHmac } from "node:crypto";
import { lookup as dnsLookup } from "node:dns";
import { request } from "node:https";
import { BlockList, isIP, type LookupFunction } from "node:net";
import { canonicalJson, type TnaDb, TnaError } from "../db.ts";
import type { TaskStore } from "../task/store.ts";
import type { Ctx, TaskEvent } from "../types.ts";
import type { AdminAudit } from "./audit.ts";

/** 对外承诺的事件名：内部事件改名时只改下面的映射，订阅方不受影响 */
export const OUTBOUND_EVENTS = [
	"task.created", "contract.confirmed", "decision.requested", "review.requested", "changes.requested",
	"task.accepted", "task.failed", "task.cancelled", "defect.escaped", "release.recorded",
] as const;
export type OutboundEvent = typeof OUTBOUND_EVENTS[number];
const PUBLIC_NAME: Readonly<Record<string, OutboundEvent>> = {
	...Object.fromEntries(OUTBOUND_EVENTS.map((e) => [e, e])), "review.ready": "review.requested",
};

export interface OutboundConfig {
	/** 精确主机名，非 443 端口要写成 host:port */
	hosts: string[];
	/** 派生每个订阅签名密钥的主密钥 */
	signingKey: string;
	/** 收方就在内网时才打开 */
	allowPrivate?: boolean;
}

export interface Subscription {
	id: string;
	url: string;
	events: OutboundEvent[];
	/** 空 = 租户全部项目 */
	projects: string[];
	createdBy: string;
	createdAt: number;
	disabledAt?: number;
}

export interface Delivery {
	id: string;
	subscriptionId: string;
	event: OutboundEvent;
	taskId: string;
	createdAt: number;
	attempts: number;
	status: "pending" | "delivered" | "dead";
	nextAt?: number;
	/** 只记状态码或错误类别，不记对方返回的内容 */
	lastResult?: string;
	finishedAt?: number;
}

/** 第 n 次失败后等多久；用完仍失败就进死信，由人处理 */
export const BACKOFF_MS = [1, 5, 15, 60, 240, 720].map((m) => m * 60_000);
const TIMEOUT_MS = 10_000;
const BATCH = 200;
const CONCURRENCY = 4;
const KEEP_MS = 30 * 86_400_000;

export type Send = (url: string, body: string, headers: Record<string, string>) => Promise<number>;

const PRIVATE = new BlockList();
for (const [net, bits] of [["0.0.0.0", 8], ["10.0.0.0", 8], ["100.64.0.0", 10], ["127.0.0.0", 8], ["169.254.0.0", 16], ["172.16.0.0", 12], ["192.0.0.0", 24], ["192.168.0.0", 16], ["198.18.0.0", 15], ["224.0.0.0", 4], ["240.0.0.0", 4]] as const) PRIVATE.addSubnet(net, bits, "ipv4");
for (const [net, bits] of [["::", 128], ["::1", 128], ["fc00::", 7], ["fe80::", 10], ["ff00::", 8], ["64:ff9b::", 96], ["2002::", 16], ["2001::", 32]] as const) PRIVATE.addSubnet(net, bits, "ipv6");

export function isPrivateAddress(address: string): boolean {
	const family = isIP(address);
	if (family === 4) return PRIVATE.check(address, "ipv4");
	if (family !== 6) return true;
	// ::ffff:10.0.0.1 这类映射地址要按里面的 IPv4 判断；BlockList 对写法不敏感，但只查同族规则
	const mapped = /^::ffff:(?:(\d+\.\d+\.\d+\.\d+)|([0-9a-f]{1,4}):([0-9a-f]{1,4}))$/i.exec(address);
	if (mapped) {
		const hex = mapped[2] === undefined ? undefined : (parseInt(mapped[2], 16) << 16 | parseInt(mapped[3]!, 16)) >>> 0;
		return PRIVATE.check(mapped[1] ?? [24, 16, 8, 0].map((s) => (hex! >>> s) & 255).join("."), "ipv4");
	}
	return PRIVATE.check(address, "ipv6");
}

/** 建连接用的正是这里查过的地址：先查一遍再让系统另查一遍，中间就能被 DNS 重绑定换掉 */
export const guardedLookup = (resolve: typeof dnsLookup = dnsLookup): LookupFunction => (hostname, options, callback) => {
	resolve(hostname, { all: true, family: options.family === 4 || options.family === 6 ? options.family : 0 }, (err, addresses) => {
		if (err) return callback(err, "", 0);
		if (addresses.length === 0 || addresses.some((a) => isPrivateAddress(a.address))) return callback(Object.assign(new Error("目标解析到内网地址"), { code: "EPRIVATE" }), "", 0);
		if (options.all) (callback as unknown as (e: null, a: typeof addresses) => void)(null, addresses);
		else callback(null, addresses[0]!.address, addresses[0]!.family);
	});
};

const httpsSend = (allowPrivate: boolean): Send => (url, body, headers) => new Promise((resolve, reject) => {
	// node:https 不跟随重定向：3xx 就是一次失败，跳转目标没经过白名单
	const req = request(url, {
		method: "POST", timeout: TIMEOUT_MS, agent: false, headers: { ...headers, "content-length": Buffer.byteLength(body) },
		...(allowPrivate ? {} : { lookup: guardedLookup() }),
	}, (res) => {
		// 只看状态码；正文不读，连接随即断开
		resolve(res.statusCode ?? 0);
		res.destroy();
	});
	const hard = setTimeout(() => req.destroy(Object.assign(new Error("超时"), { code: "ETIMEDOUT" })), TIMEOUT_MS);
	req.on("timeout", () => req.destroy(Object.assign(new Error("超时"), { code: "ETIMEDOUT" })));
	req.on("close", () => clearTimeout(hard));
	req.on("error", reject);
	req.end(body);
});

interface SubRow { id: string; tenant_id: string; url: string; events: string; projects: string; created_by: string; created_at: number; disabled_at: number | null; cursor: number }
interface DelRow {
	id: string; tenant_id: string; subscription_id: string; event: OutboundEvent; task_id: string; payload: string; created_at: number;
	attempts: number; status: Delivery["status"]; next_at: number | null; last_result: string | null; finished_at: number | null;
}
const toSub = (r: SubRow): Subscription => ({
	id: r.id, url: r.url, events: JSON.parse(r.events) as OutboundEvent[], projects: JSON.parse(r.projects) as string[], createdBy: r.created_by, createdAt: r.created_at,
	...(r.disabled_at === null ? {} : { disabledAt: r.disabled_at }),
});
const toDelivery = (r: DelRow): Delivery => ({
	id: r.id, subscriptionId: r.subscription_id, event: r.event, taskId: r.task_id, createdAt: r.created_at, attempts: r.attempts, status: r.status,
	...(r.next_at === null ? {} : { nextAt: r.next_at }), ...(r.last_result === null ? {} : { lastResult: r.last_result }), ...(r.finished_at === null ? {} : { finishedAt: r.finished_at }),
});

export class Outbound {
	readonly #db: TnaDb;
	readonly #audit: AdminAudit;
	readonly #store: TaskStore;
	readonly #config: OutboundConfig | undefined;
	readonly #send: Send;
	readonly #log: (line: string) => void;
	#timer: NodeJS.Timeout | undefined;
	#running: Promise<void> | undefined;

	constructor(deps: { db: TnaDb; audit: AdminAudit; store: TaskStore; config?: OutboundConfig; send?: Send; log?: (line: string) => void }) {
		this.#db = deps.db;
		this.#audit = deps.audit;
		this.#store = deps.store;
		this.#config = deps.config;
		this.#send = deps.send ?? httpsSend(deps.config?.allowPrivate ?? false);
		this.#log = deps.log ?? (() => {});
		deps.db.migrate([{
			id: "enterprise-outbound-1",
			sql: `
CREATE TABLE IF NOT EXISTS tna_outbound_subs (tenant_id TEXT NOT NULL, id TEXT NOT NULL, url TEXT NOT NULL, events TEXT NOT NULL, projects TEXT NOT NULL, created_by TEXT NOT NULL,
	created_at INTEGER NOT NULL, disabled_at INTEGER, cursor INTEGER NOT NULL, PRIMARY KEY (tenant_id, id)) STRICT;
CREATE TABLE IF NOT EXISTS tna_outbound_deliveries (tenant_id TEXT NOT NULL, id TEXT NOT NULL, subscription_id TEXT NOT NULL, event TEXT NOT NULL, task_id TEXT NOT NULL, payload TEXT NOT NULL,
	created_at INTEGER NOT NULL, attempts INTEGER NOT NULL, status TEXT NOT NULL, next_at INTEGER, last_result TEXT, finished_at INTEGER, PRIMARY KEY (tenant_id, id)) STRICT;
CREATE INDEX IF NOT EXISTS tna_outbound_due ON tna_outbound_deliveries (status, next_at);`,
		}]);
	}

	get enabled(): boolean {
		return this.#config !== undefined;
	}
	get hosts(): readonly string[] {
		return this.#config?.hosts ?? [];
	}

	#secret(tenantId: string, id: string): string {
		return `whsec_${createHmac("sha256", this.#config!.signingKey).update(`${tenantId}\0${id}`).digest("base64url")}`;
	}

	#urlOk(text: string): string {
		if (!this.#config) throw new TnaError("conflict", "没有配置出站 webhook（outbound），请联系部署的人");
		const url = URL.canParse(text) ? new URL(text) : undefined;
		if (!url || url.protocol !== "https:") throw new TnaError("invalid_input", "地址必须是 https");
		if (url.username || url.password || url.hash) throw new TnaError("invalid_input", "地址里不能带凭据或片段");
		if (!this.#config.hosts.includes(url.host)) throw new TnaError("invalid_input", "这个主机不在允许的名单里");
		return url.href;
	}

	/** secret 只在这里返回一次，库里不存 */
	subscribe(ctx: Ctx, input: { url: string; events: OutboundEvent[]; projects?: string[] }): { subscription: Subscription; secret: string } {
		const url = this.#urlOk(input.url);
		if (input.events.length === 0) throw new TnaError("invalid_input", "至少选一种事件");
		return this.#db.tx(() => {
			const id = this.#db.newId("sub");
			// 从现在开始推，不补历史
			this.#db.run("INSERT INTO tna_outbound_subs (tenant_id, id, url, events, projects, created_by, created_at, cursor) VALUES (?,?,?,?,?,?,?,?)",
				ctx.tenantId, id, url, JSON.stringify([...new Set(input.events)]), JSON.stringify(input.projects ?? []), ctx.actor.id, this.#db.clock.now(), this.#store.headSeq(ctx.tenantId));
			// 路径里可能带着对方的令牌，审计里只留主机
			this.#audit.record(ctx, "webhook.created", id, { host: new URL(url).host, events: input.events, projects: input.projects ?? [] });
			return { subscription: this.get(ctx.tenantId, id), secret: this.#secret(ctx.tenantId, id) };
		});
	}

	get(tenantId: string, id: string): Subscription {
		const row = this.#db.get<SubRow>("SELECT * FROM tna_outbound_subs WHERE tenant_id=? AND id=?", tenantId, id);
		if (!row) throw new TnaError("not_found", "没有这个订阅");
		return toSub(row);
	}

	list(tenantId: string): Subscription[] {
		return this.#db.all<SubRow>("SELECT * FROM tna_outbound_subs WHERE tenant_id=? ORDER BY created_at DESC, id", tenantId).map(toSub);
	}

	disable(ctx: Ctx, id: string): Subscription {
		return this.#db.tx(() => {
			if (this.get(ctx.tenantId, id).disabledAt !== undefined) throw new TnaError("conflict", "订阅已经停用");
			const now = this.#db.clock.now();
			this.#db.run("UPDATE tna_outbound_subs SET disabled_at=? WHERE tenant_id=? AND id=?", now, ctx.tenantId, id);
			this.#db.run("UPDATE tna_outbound_deliveries SET status='dead', next_at=NULL, finished_at=?, last_result=? WHERE tenant_id=? AND subscription_id=? AND status='pending'", now, "订阅已停用", ctx.tenantId, id);
			this.#audit.record(ctx, "webhook.disabled", id);
			return this.get(ctx.tenantId, id);
		});
	}

	deliveries(tenantId: string, opts: { subscriptionId?: string; status?: Delivery["status"]; limit?: number } = {}): Delivery[] {
		return this.#db.all<DelRow>("SELECT * FROM tna_outbound_deliveries WHERE tenant_id=? AND (? IS NULL OR subscription_id=?) AND (? IS NULL OR status=?) ORDER BY created_at DESC, rowid DESC LIMIT ?",
			tenantId, opts.subscriptionId ?? null, opts.subscriptionId ?? null, opts.status ?? null, opts.status ?? null, opts.limit ?? 100).map(toDelivery);
	}

	/** 死信重投：次数从头算 */
	redeliver(ctx: Ctx, id: string): Delivery {
		return this.#db.tx(() => {
			const row = this.#db.get<DelRow>("SELECT * FROM tna_outbound_deliveries WHERE tenant_id=? AND id=?", ctx.tenantId, id);
			if (!row) throw new TnaError("not_found", "没有这次投递");
			if (row.status !== "dead") throw new TnaError("conflict", "只有死信可以重投");
			if (this.get(ctx.tenantId, row.subscription_id).disabledAt !== undefined) throw new TnaError("conflict", "订阅已经停用");
			this.#db.run("UPDATE tna_outbound_deliveries SET status='pending', attempts=0, next_at=?, finished_at=NULL WHERE tenant_id=? AND id=?", this.#db.clock.now(), ctx.tenantId, id);
			this.#audit.record(ctx, "webhook.redelivered", id, { subscription: row.subscription_id });
			return toDelivery(this.#db.get<DelRow>("SELECT * FROM tna_outbound_deliveries WHERE tenant_id=? AND id=?", ctx.tenantId, id)!);
		});
	}

	/** 把上次之后的事件变成待投递；游标与投递同一个事务，崩溃后不丢也不重 */
	#collect(sub: SubRow): boolean {
		return this.#db.tx(() => {
			const events = this.#store.eventsSince(sub.tenant_id, sub.cursor, BATCH);
			if (events.length === 0) return false;
			const wanted = toSub(sub);
			for (const e of events) {
				const event = PUBLIC_NAME[e.body.type];
				if (!event || !wanted.events.includes(event)) continue;
				const task = this.#store.find({ tenantId: e.tenantId, actor: { kind: "system", id: "outbound" } }, e.taskId);
				if (!task || (wanted.projects.length > 0 && !wanted.projects.includes(task.project))) continue;
				const id = this.#db.newId("dlv");
				this.#db.run("INSERT INTO tna_outbound_deliveries (tenant_id, id, subscription_id, event, task_id, payload, created_at, attempts, status, next_at) VALUES (?,?,?,?,?,?,?,0,'pending',?)",
					e.tenantId, id, sub.id, event, e.taskId, this.#payload(id, event, e, task), this.#db.clock.now(), this.#db.clock.now());
			}
			this.#db.run("UPDATE tna_outbound_subs SET cursor=? WHERE tenant_id=? AND id=?", events.at(-1)!.gseq, sub.tenant_id, sub.id);
			return events.length === BATCH;
		});
	}

	#payload(id: string, event: OutboundEvent, e: TaskEvent, task: { id: string; project: string; kind: string; state: string; version: number }): string {
		return canonicalJson({ id, event, at: e.at, task: { id: task.id, project: task.project, kind: task.kind, state: task.state, version: task.version } });
	}

	async #deliver(row: DelRow, url: string): Promise<void> {
		const stamp = String(Math.floor(this.#db.clock.now() / 1000));
		// 与入站 webhook 同一种签名格式：两端可以用同一段验签代码
		const signature = createHmac("sha256", this.#secret(row.tenant_id, row.subscription_id)).update(`${stamp}.${row.id}.${row.payload}`).digest("hex");
		let result: string;
		let ok = false;
		try {
			// 名单后来收窄了，旧订阅也不能再发
			this.#urlOk(url);
			const status = await this.#send(url, row.payload, {
				"content-type": "application/json; charset=utf-8", "user-agent": "tna-webhook/1",
				"x-tna-event": row.event, "x-tna-delivery": row.id, "x-tna-timestamp": stamp, "x-tna-signature": `sha256=${signature}`,
			});
			ok = status >= 200 && status < 300;
			result = `HTTP ${status}`;
		} catch (err) {
			result = err instanceof TnaError ? err.message : (err as { code?: unknown }).code === "EPRIVATE" ? "目标解析到内网地址" : `连接失败（${String((err as { code?: unknown }).code ?? "未知")}）`;
		}
		const now = this.#db.clock.now();
		const attempts = row.attempts + 1;
		const wait = BACKOFF_MS[attempts - 1];
		const status: Delivery["status"] = ok ? "delivered" : wait === undefined ? "dead" : "pending";
		// 发送期间订阅可能被停用，那时已标成死信，不再改回来
		this.#db.run("UPDATE tna_outbound_deliveries SET attempts=?, status=?, next_at=?, last_result=?, finished_at=? WHERE tenant_id=? AND id=? AND status='pending'",
			attempts, status, status === "pending" ? now + wait! : null, result, status === "pending" ? null : now, row.tenant_id, row.id);
		if (status === "dead") this.#log(`[tna-outbound] 投递 ${row.id} 重试用尽，已进死信`);
	}

	async #tick(): Promise<void> {
		for (const sub of this.#db.all<SubRow>("SELECT * FROM tna_outbound_subs WHERE disabled_at IS NULL")) {
			let more = true;
			while (more) more = this.#collect(this.#db.get<SubRow>("SELECT * FROM tna_outbound_subs WHERE tenant_id=? AND id=?", sub.tenant_id, sub.id)!);
		}
		const now = this.#db.clock.now();
		this.#db.run("DELETE FROM tna_outbound_deliveries WHERE status='delivered' AND finished_at<?", now - KEEP_MS);
		const due = this.#db.all<DelRow & { url: string }>(
			"SELECT d.*, s.url FROM tna_outbound_deliveries d JOIN tna_outbound_subs s ON s.tenant_id=d.tenant_id AND s.id=d.subscription_id WHERE d.status='pending' AND d.next_at<=? ORDER BY d.next_at, d.rowid LIMIT ?", now, BATCH);
		const worker = async () => {
			for (let row = due.shift(); row; row = due.shift()) await this.#deliver(row, row.url);
		};
		await Promise.all(Array.from({ length: CONCURRENCY }, worker));
	}

	/** 同一时间只跑一轮：两轮并发会把同一条发两次 */
	tick(): Promise<void> {
		return this.#running ??= (this.#config ? this.#tick() : Promise.resolve()).finally(() => { this.#running = undefined; });
	}

	start(everyMs = 5_000): void {
		if (!this.#config) return;
		this.#timer ??= setInterval(() => void this.tick().catch((err: unknown) => this.#log(`[tna-outbound] ${err instanceof Error ? err.name : typeof err}`)), everyMs);
	}

	async stop(): Promise<void> {
		clearInterval(this.#timer);
		this.#timer = undefined;
		await this.#running?.catch(() => {});
	}
}
