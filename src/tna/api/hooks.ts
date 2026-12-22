/** 触发器：签名的 Webhook 与定时任务。两者都只能经 app.trigger 建待确认契约的任务。 */
import { createHmac, randomBytes, timingSafeEqual } from "node:crypto";
import type { IncomingMessage } from "node:http";
import { TnaError, type TnaDb } from "../db.ts";
import { INPUT_LIMITS, type TnaCommands } from "../orchestrator/commands.ts";
import { HttpError, parseJson, readBody, requireJsonType } from "./http.ts";
import type { HookEvent } from "../integrations/events.ts";
import { type ProviderKind, readProvider, verifyProvider } from "./hook-providers.ts";
import { invalid, obj, opt, str } from "./schema.ts";

export interface HookSource {
	secret: string;
	/** 项目绑定只来自配置，请求体指定不了 */
	tenantId: string;
	project: string;
	/** 缺省 generic：本文件里的自定义签名；其余按各家官方的签名与格式 */
	kind?: "generic" | ProviderKind;
}

/** 集成模块收稿的口子：落库即返回，处理在后台 */
export interface HookSink {
	receive(hook: { name: string; kind: string; tenantId: string; project: string }, deliveryId: string, events: HookEvent[]): { duplicate: boolean };
}

/** GitHub 的载荷常有几十 KB，大的提交列表更长 */
const PROVIDER_BODY_BYTES = 2 * 1024 * 1024;
const MAX_SKEW_MS = 5 * 60_000;
const NAME = /^[A-Za-z0-9_-]{1,64}$/;
/** 不含 "."：签名串用它分隔，投递 id 带点会让边界有歧义 */
const DELIVERY = /^[A-Za-z0-9_:-]{1,128}$/;
const PAYLOAD = obj({ title: str(200), body: opt(str(INPUT_LIMITS.text, 0)), url: opt(str(INPUT_LIMITS.url)), taskType: opt(str(64)) });

export class Webhooks {
	readonly #sources: Map<string, HookSource>;
	readonly #app: TnaCommands;
	readonly #now: () => number;
	/** 未知来源也做一次同样的 HMAC，响应与耗时都不区分 */
	readonly #decoy = randomBytes(32).toString("hex");
	readonly #sink: HookSink | undefined;

	constructor(app: TnaCommands, sources: Record<string, HookSource>, now: () => number, sink?: HookSink) {
		for (const [name, s] of Object.entries(sources)) {
			if (!NAME.test(name)) throw new Error(`触发来源名非法：${name}`);
			if (!s.secret || s.secret.length < 16 || !s.tenantId || !s.project) throw new Error(`触发来源 ${name} 需要至少 16 字符的密钥、租户与项目`);
			if (s.kind && s.kind !== "generic" && !sink) throw new Error(`触发来源 ${name} 需要启用集成模块`);
		}
		this.#sources = new Map(Object.entries(sources));
		this.#app = app;
		this.#now = now;
		this.#sink = sink;
	}

	async handle(source: string, req: IncomingMessage): Promise<{ taskId: string } | { accepted: true; duplicate: boolean }> {
		const provider = this.#sources.get(source);
		if (provider?.kind && provider.kind !== "generic") return this.#provider(source, provider, provider.kind, req);
		const raw = await readBody(req);
		const timestamp = String(req.headers["x-tna-timestamp"] ?? "");
		const delivery = String(req.headers["x-tna-delivery"] ?? "");
		const signature = String(req.headers["x-tna-signature"] ?? "");
		const config = this.#sources.get(source);
		const expected = Buffer.from(`sha256=${createHmac("sha256", config?.secret ?? this.#decoy).update(`${timestamp}.${delivery}.`).update(raw).digest("hex")}`);
		const given = Buffer.from(signature);
		const signed = given.length === expected.length && timingSafeEqual(given, expected);
		const fresh = /^\d{1,16}$/.test(timestamp) && Math.abs(this.#now() - Number(timestamp)) <= MAX_SKEW_MS;
		if (!config || !signed || !fresh || !DELIVERY.test(delivery)) throw new HttpError(401, "unauthenticated", "签名校验失败");
		requireJsonType(req);
		const payload = PAYLOAD(parseJson(raw), "");
		if (payload.url !== undefined && !/^https?:\/\//i.test(payload.url)) invalid("url", "只接受 http(s) 链接");
		const task = await this.#app.trigger(config.tenantId, { source, deliveryId: delivery, project: config.project, ...payload });
		// 让集成页看得到这个来源是通的
		this.#sink?.receive({ name: source, kind: "generic", tenantId: config.tenantId, project: config.project }, delivery, []);
		return { taskId: task.id };
	}

	async #provider(name: string, { secret, tenantId, project }: HookSource, kind: ProviderKind, req: IncomingMessage): Promise<{ accepted: true; duplicate: boolean }> {
		const raw = await readBody(req, PROVIDER_BODY_BYTES);
		if (!verifyProvider(kind, secret, req.headers, raw)) throw new HttpError(401, "unauthenticated", "签名校验失败");
		requireJsonType(req);
		const { deliveryId, events } = readProvider(kind, req.headers, raw, parseJson(raw), this.#now());
		return { accepted: true, ...this.#sink!.receive({ name, kind, tenantId, project }, deliveryId, events) };
	}
}

export interface ScheduleTrigger {
	id: string;
	tenantId: string;
	project: string;
	title: string;
	body?: string;
	/** 二选一：固定间隔（按 epoch 对齐），或每天某时刻 */
	everyMinutes?: number;
	/** "HH:MM"，按 timeZone */
	daily?: string;
	timeZone?: string;
}

function wallClock(at: number, timeZone: string): { y: number; m: number; d: number; asUtc: number } {
	const parts = new Intl.DateTimeFormat("en-US", {
		timeZone, hourCycle: "h23", year: "numeric", month: "2-digit", day: "2-digit", hour: "2-digit", minute: "2-digit", second: "2-digit",
	}).formatToParts(at);
	const n = (type: Intl.DateTimeFormatPartTypes) => Number(parts.find((p) => p.type === type)!.value);
	return { y: n("year"), m: n("month"), d: n("day"), asUtc: Date.UTC(n("year"), n("month") - 1, n("day"), n("hour"), n("minute"), n("second")) };
}

/** 当地某日某时刻对应的时间戳；夏令时跳过的时刻顺延一小时 */
function zonedInstant(y: number, m: number, d: number, hour: number, minute: number, timeZone: string): number {
	const wanted = Date.UTC(y, m - 1, d, hour, minute);
	const offset = (at: number) => wallClock(at, timeZone).asUtc - at;
	const first = wanted - offset(wanted);
	return wanted - offset(first);
}

/** 不晚于 now 的最近一个触发时刻 */
export function latestSlot(s: ScheduleTrigger, now: number): number {
	if (s.everyMinutes !== undefined) {
		const step = s.everyMinutes * 60_000;
		return Math.floor(now / step) * step;
	}
	const [hour, minute] = s.daily!.split(":").map(Number) as [number, number];
	const today = wallClock(now, s.timeZone!);
	for (let back = 0; ; back++) {
		const day = new Date(Date.UTC(today.y, today.m - 1, today.d - back));
		const slot = zonedInstant(day.getUTCFullYear(), day.getUTCMonth() + 1, day.getUTCDate(), hour, minute, s.timeZone!);
		if (slot <= now) return slot;
	}
}

export class Scheduler {
	readonly #db: TnaDb;
	readonly #app: TnaCommands;
	readonly #schedules: readonly ScheduleTrigger[];
	readonly #log: (line: string) => void;
	#timer: NodeJS.Timeout | undefined;
	#running: Promise<void> | undefined;

	constructor(db: TnaDb, app: TnaCommands, schedules: readonly ScheduleTrigger[], log: (line: string) => void) {
		const ids = new Set<string>();
		for (const s of schedules) {
			const interval = s.everyMinutes !== undefined && Number.isInteger(s.everyMinutes) && s.everyMinutes >= 1 && s.daily === undefined;
			const daily = s.everyMinutes === undefined && /^([01]\d|2[0-3]):[0-5]\d$/.test(s.daily ?? "") && !!s.timeZone;
			if (!NAME.test(s.id) || ids.has(`${s.tenantId}\0${s.id}`) || !(interval || daily) || !s.title.trim() || s.title.length > INPUT_LIMITS.title || (s.body?.length ?? 0) > INPUT_LIMITS.text || !s.project || !s.tenantId) {
				throw new TnaError("invalid_input", `定时触发配置不合法：${s.id}`);
			}
			// 时区写错要在启动时就失败
			if (daily) new Intl.DateTimeFormat("en-US", { timeZone: s.timeZone });
			ids.add(`${s.tenantId}\0${s.id}`);
		}
		db.migrate([{
			id: "api-schedules-1",
			sql: "CREATE TABLE tna_api_schedules (tenant_id TEXT NOT NULL, id TEXT NOT NULL, last_slot INTEGER NOT NULL, PRIMARY KEY (tenant_id, id)) STRICT;",
		}]);
		this.#db = db;
		this.#app = app;
		this.#schedules = schedules;
		this.#log = log;
	}

	start(intervalMs: number): void {
		if (this.#timer || this.#schedules.length === 0) return;
		void this.tick();
		this.#timer = setInterval(() => void this.tick(), intervalMs);
		this.#timer.unref();
	}

	async stop(): Promise<void> {
		clearInterval(this.#timer);
		this.#timer = undefined;
		await this.#running;
	}

	/** 错过多个时刻只补最近一个 */
	tick(): Promise<void> {
		return this.#running ??= this.#fire().finally(() => { this.#running = undefined; });
	}

	async #fire(): Promise<void> {
		for (const s of this.#schedules) {
			try {
				const slot = latestSlot(s, this.#db.clock.now());
				const last = this.#db.get<{ last_slot: number }>("SELECT last_slot FROM tna_api_schedules WHERE tenant_id=? AND id=?", s.tenantId, s.id)?.last_slot;
				if (last !== undefined && slot <= last) continue;
				// 首次登记只记水位，不补发部署之前的时刻
				if (last !== undefined) {
					// 先投递后记水位：中间崩溃会重投，由同一个 deliveryId 去重
					await this.#app.trigger(s.tenantId, {
						// 用点分隔：trigger() 不收冒号，webhook 来源名不含点，两边撞不上
						source: `schedule.${s.id}`, deliveryId: `schedule.${s.id}:${slot}`, project: s.project, title: s.title,
						...(s.body === undefined ? {} : { body: s.body }),
					});
				}
				this.#db.run("INSERT INTO tna_api_schedules (tenant_id, id, last_slot) VALUES (?,?,?) ON CONFLICT (tenant_id, id) DO UPDATE SET last_slot=excluded.last_slot", s.tenantId, s.id, slot);
			} catch (err) {
				this.#log(`[tna-api] 定时触发 ${s.id} 失败 ${err instanceof TnaError ? err.code : err instanceof Error ? err.name : typeof err}`);
			}
		}
	}
}
