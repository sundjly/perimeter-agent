/**
 * 配对过的设备（手机应用、桌面应用、手机浏览器）。
 * 设备代表本人：能做本人在界面上能做的事，所以一次性配对码由已登录的人发出，设备随时能单独吊销。
 * 库里只有凭证的哈希。设备拿它核对对面是不是当初配对的那台：局域网地址会换主人，不能见谁都交出凭证。
 */
import { createHash, createHmac, randomBytes, randomInt, timingSafeEqual } from "node:crypto";
import { type TnaDb, TnaError } from "../db.ts";
import type { AdminAudit } from "../enterprise/audit.ts";
import type { Ctx } from "../types.ts";

export const PLATFORMS = ["ios", "android", "macos", "windows", "linux", "web"] as const;
export type Platform = typeof PLATFORMS[number];

export interface Device {
	id: string;
	owner: string;
	name: string;
	platform: Platform;
	createdAt: number;
	lastSeenAt: number;
	/** 这么久没用就要重新配对 */
	expiresAt: number;
	push: boolean;
	revokedAt?: number;
	revokedBy?: string;
}

export interface DeviceTarget { deviceId: string; token: string; lang: string }

const DAY = 86_400_000;
const IDLE_MS = 30 * DAY;
const PAIRING_MS = 10 * 60_000;
const DEVICE_WEB_MS = 30 * DAY;
const WEB_CODE_MS = 60_000;
/** 添加到主屏幕：从点分享到打开图标，要留够手上操作的时间 */
const HOME_CODE_MS = 10 * 60_000;
const MAX_ACTIVE = 20;
const MAX_PENDING = 5;
/** 去掉了容易看错的 0/O、1/I/L；31 个符号，10 位约 49 比特 */
const ALPHABET = "23456789ABCDEFGHJKMNPQRSTUVWXYZ";
const CODE_LENGTH = 10;
/** 全局限速：配对码本来就猜不中，这里防的是把日志和 CPU 灌满 */
const MAX_FAILURES = 20;
const FAILURE_WINDOW = 60_000;

const digest = (text: string): Buffer => createHash("sha256").update(text).digest();
const FORMAT = /^tna_(dev_[A-Za-z0-9_]{1,40})\.([A-Za-z0-9_-]{43})$/;
export const looksLikeDevice = (credential: string): boolean => credential.startsWith("tna_dev_");
const EXPO_TOKEN = /^Expo(nent)?PushToken\[[A-Za-z0-9_-]{10,100}\]$/;

interface Row {
	id: string; tenant_id: string; owner: string; name: string; platform: Platform; hash: string; created_at: number; last_seen_at: number;
	push_token: string | null; push_lang: string | null; revoked_at: number | null; revoked_by: string | null;
}

const toDevice = (r: Row, maxAge: number): Device => ({
	id: r.id, owner: r.owner, name: r.name, platform: r.platform, createdAt: r.created_at, lastSeenAt: r.last_seen_at, expiresAt: Math.min(r.last_seen_at + IDLE_MS, r.created_at + maxAge), push: r.push_token !== null,
	...(r.revoked_at === null ? {} : { revokedAt: r.revoked_at, revokedBy: r.revoked_by! }),
});

/** 念出来、敲进去都行：不分大小写，横线和空格不算 */
export const normalizeCode = (code: string): string => code.toUpperCase().replace(/[\s-]/g, "");
const showCode = (code: string): string => `${code.slice(0, 5)}-${code.slice(5)}`;

export class Devices {
	readonly #db: TnaDb;
	readonly #audit: AdminAudit;
	#pairings = new Map<string, { ctx: Ctx; exp: number }>();
	#webCodes = new Map<string, { deviceId: string; exp: number }>();
	#failures: number[] = [];
	readonly #maxAge: number;

	/** 这台服务器的编号：应用据此认出「已经配对过的是同一台」，网页 cookie 也用它起名，同机几个 TNA 互不顶掉 */
	readonly serverId: string;

	/** maxAgeMs：再常用也要重新配对的期限。公司账号停用后设备不会自动知道，生产部署靠它兜底 */
	constructor(db: TnaDb, audit: AdminAudit, options: { maxAgeMs?: number } = {}) {
		this.#db = db;
		this.#audit = audit;
		this.#maxAge = options.maxAgeMs ?? Number.MAX_SAFE_INTEGER;
		db.migrate([{
			id: "devices-1",
			sql: `CREATE TABLE IF NOT EXISTS tna_devices (tenant_id TEXT NOT NULL, id TEXT NOT NULL UNIQUE, owner TEXT NOT NULL, name TEXT NOT NULL, platform TEXT NOT NULL, hash TEXT NOT NULL,
	created_at INTEGER NOT NULL, last_seen_at INTEGER NOT NULL, push_token TEXT, push_lang TEXT, revoked_at INTEGER, revoked_by TEXT, PRIMARY KEY (tenant_id, id)) STRICT;
CREATE UNIQUE INDEX IF NOT EXISTS tna_devices_push ON tna_devices (tenant_id, push_token) WHERE push_token IS NOT NULL;
CREATE TABLE IF NOT EXISTS tna_device_meta (name TEXT PRIMARY KEY, value TEXT NOT NULL) STRICT;`,
		}]);
		db.run("INSERT OR IGNORE INTO tna_device_meta (name, value) VALUES ('server', ?)", randomBytes(9).toString("base64url"));
		this.serverId = this.meta("server")!;
	}

	meta(name: string): string | undefined {
		return this.#db.get<{ value: string }>("SELECT value FROM tna_device_meta WHERE name=?", name)?.value;
	}

	setMeta(name: string, value: string): void {
		this.#db.run("INSERT INTO tna_device_meta (name, value) VALUES (?,?) ON CONFLICT (name) DO UPDATE SET value=excluded.value", name, value);
	}

	/** 发一个一次性配对码；只在内存里，重启就作废 */
	offer(ctx: Ctx): { code: string; expiresAt: number } {
		const now = this.#db.clock.now();
		for (const [key, p] of this.#pairings) if (p.exp <= now) this.#pairings.delete(key);
		const mine = [...this.#pairings].filter(([, p]) => p.ctx.tenantId === ctx.tenantId && p.ctx.actor.id === ctx.actor.id);
		// 反复点「重新生成」：旧的先作废
		for (const [key] of mine.slice(0, Math.max(0, mine.length - MAX_PENDING + 1))) this.#pairings.delete(key);
		const code = Array.from({ length: CODE_LENGTH }, () => ALPHABET[randomInt(ALPHABET.length)]).join("");
		const expiresAt = now + PAIRING_MS;
		this.#pairings.set(digest(code).toString("hex"), { ctx: { tenantId: ctx.tenantId, actor: { kind: "human", id: ctx.actor.id } }, exp: expiresAt });
		return { code: showCode(code), expiresAt };
	}

	/** 设备拿配对码换自己的凭证。凭证只在这一次响应里出现 */
	redeem(input: { code: string; name: string; platform: Platform }): { device: Device; credential: string; tenantId: string } {
		const now = this.#db.clock.now();
		this.#failures = this.#failures.filter((at) => at > now - FAILURE_WINDOW);
		if (this.#failures.length >= MAX_FAILURES) throw new TnaError("unavailable", "试错太多，请一分钟后再试");
		const key = digest(normalizeCode(input.code)).toString("hex");
		const found = this.#pairings.get(key);
		if (!found || found.exp <= now) {
			this.#failures.push(now);
			throw new TnaError("invalid_input", "配对码不对或已经过期，请在电脑上重新生成");
		}
		const name = input.name.trim();
		if (!/^[^\p{Cc}\p{Cf}]{1,60}$/u.test(name)) throw new TnaError("invalid_input", "设备名称为空、过长或含有特殊字符");
		const { ctx } = found;
		const out = this.#db.tx(() => {
			const active = this.#db.get<{ n: number }>("SELECT COUNT(*) AS n FROM tna_devices WHERE tenant_id=? AND owner=? AND revoked_at IS NULL AND last_seen_at>?", ctx.tenantId, ctx.actor.id, now - IDLE_MS)!.n;
			if (active >= MAX_ACTIVE) throw new TnaError("conflict", "配对的设备太多，请先移除不用的");
			const id = this.#db.newId("dev");
			const credential = `tna_${id}.${randomBytes(32).toString("base64url")}`;
			this.#db.run("INSERT INTO tna_devices (tenant_id, id, owner, name, platform, hash, created_at, last_seen_at) VALUES (?,?,?,?,?,?,?,?)",
				ctx.tenantId, id, ctx.actor.id, name, input.platform, digest(credential).toString("hex"), now, now);
			this.#audit.record(ctx, "device.paired", id, { name, platform: input.platform });
			return { device: this.get(ctx.tenantId, id)!, credential, tenantId: ctx.tenantId };
		});
		// 登记成功才算用掉：名字不合法之类的错误可以改了再试
		this.#pairings.delete(key);
		return out;
	}

	get(tenantId: string, id: string): Device | undefined {
		const row = this.#db.get<Row & Record<string, unknown>>("SELECT * FROM tna_devices WHERE tenant_id=? AND id=?", tenantId, id);
		return row && toDevice(row, this.#maxAge);
	}

	list(tenantId: string, owner?: string): Device[] {
		return this.#db.all<Row & Record<string, unknown>>("SELECT * FROM tna_devices WHERE tenant_id=? AND (? IS NULL OR owner=?) AND revoked_at IS NULL AND last_seen_at>? ORDER BY last_seen_at DESC, id",
			tenantId, owner ?? null, owner ?? null, this.#db.clock.now() - IDLE_MS).map((r) => toDevice(r, this.#maxAge)).filter((d) => d.expiresAt > this.#db.clock.now());
	}

	revoke(ctx: Ctx, id: string): void {
		this.#db.tx(() => {
			const { changes } = this.#db.run("UPDATE tna_devices SET revoked_at=?, revoked_by=?, push_token=NULL WHERE tenant_id=? AND id=? AND revoked_at IS NULL", this.#db.clock.now(), ctx.actor.id, ctx.tenantId, id);
			if (changes === 0) throw new TnaError("conflict", "这台设备已经移除过");
			this.#audit.record(ctx, "device.revoked", id);
		});
	}

	#row(id: string): Row | undefined {
		return this.#db.get<Row & Record<string, unknown>>("SELECT * FROM tna_devices WHERE id=?", id);
	}

	#touch(row: Row): void {
		const now = this.#db.clock.now();
		// 一分钟记一次就够看，别让每个读请求都落一次盘
		if (row.last_seen_at < now - 60_000) this.#db.run("UPDATE tna_devices SET last_seen_at=? WHERE tenant_id=? AND id=?", now, row.tenant_id, row.id);
	}

	#active = (row: Row | undefined): row is Row => row !== undefined && row.revoked_at === null && Math.min(row.last_seen_at + IDLE_MS, row.created_at + this.#maxAge) > this.#db.clock.now();

	/** 验不过一律返回 undefined，不说是哪一条没过 */
	verify(credential: string): { tenantId: string; device: Device } | undefined {
		const id = FORMAT.exec(credential)?.[1];
		if (!id) return undefined;
		const row = this.#row(id);
		const same = timingSafeEqual(digest(credential), row ? Buffer.from(row.hash, "hex") : Buffer.alloc(32));
		if (!same || !this.#active(row)) return undefined;
		this.#touch(row);
		return { tenantId: row.tenant_id, device: toDevice(row, this.#maxAge) };
	}

	usable = (id: string): boolean => this.#active(this.#row(id));

	/** 只有服务端和这台设备算得出：设备那边由凭证推出同一把钥匙 */
	#mac(id: string, text: string): Buffer | undefined {
		const row = this.#row(id);
		return this.#active(row) ? createHmac("sha256", Buffer.from(row.hash, "hex")).update(text).digest() : undefined;
	}

	/** 设备先问「你是不是我配对的那台」，对上了才交出凭证。不认识的编号也给一个样子相同的答复 */
	prove(id: string, nonce: string): string {
		return (this.#mac(id, `tna-hello\0${id}\0${nonce}`) ?? randomBytes(32)).toString("base64url");
	}

	/** 网页会话：设备编号加期限，用这台设备的钥匙签名。不另存，设备一移除就失效 */
	session(id: string): string {
		const body = `${id}.${this.#db.clock.now() + DEVICE_WEB_MS}`;
		return `${body}.${this.#mac(id, `tna-web\0${body}`)!.toString("base64url")}`;
	}

	/** 与网页会话配套的 CSRF 令牌；会话续期、服务重启都不变，开着的页面不用刷新 */
	csrf(id: string): string {
		return (this.#mac(id, "tna-csrf") ?? randomBytes(32)).toString("base64url");
	}

	openSession(session: string): { tenantId: string; device: Device; expiresAt: number } | undefined {
		const [, id = "", exp = "", mac = ""] = /^(dev_[A-Za-z0-9_]{1,40})\.(\d{13})\.([A-Za-z0-9_-]{43})$/.exec(session) ?? [];
		const good = id && this.#mac(id, `tna-web\0${id}.${exp}`);
		if (!good || !timingSafeEqual(good, Buffer.from(mac, "base64url")) || Number(exp) <= this.#db.clock.now()) return undefined;
		const row = this.#row(id)!;
		this.#touch(row);
		return { tenantId: row.tenant_id, device: toDevice(row, this.#maxAge), expiresAt: Number(exp) };
	}

	/** 应用里嵌的网页、添加到主屏幕的网页要登录：设备换一个一次性 code */
	webCode(deviceId: string, home = false): string {
		const now = this.#db.clock.now();
		for (const [key, c] of this.#webCodes) if (c.exp <= now) this.#webCodes.delete(key);
		if (this.#webCodes.size >= 1000) throw new TnaError("unavailable", "会话数已达上限，请稍后重试");
		const code = randomBytes(32).toString("base64url");
		this.#webCodes.set(code, { deviceId, exp: now + (home ? HOME_CODE_MS : WEB_CODE_MS) });
		return code;
	}

	redeemWeb(code: string): string | undefined {
		const found = this.#webCodes.get(code);
		this.#webCodes.delete(code);
		return found && found.exp > this.#db.clock.now() && this.usable(found.deviceId) ? found.deviceId : undefined;
	}

	// ───────────────────────────── 推送 ─────────────────────────────

	setPush(tenantId: string, deviceId: string, token: string, lang: "zh" | "en"): void {
		if (!EXPO_TOKEN.test(token)) throw new TnaError("invalid_input", "推送地址格式不对");
		this.#db.tx(() => {
			// 同一台手机重新配对过：推送跟着新的那次走
			this.#db.run("UPDATE tna_devices SET push_token=NULL WHERE tenant_id=? AND push_token=? AND id<>?", tenantId, token, deviceId);
			this.#db.run("UPDATE tna_devices SET push_token=?, push_lang=? WHERE tenant_id=? AND id=? AND revoked_at IS NULL", token, lang, tenantId, deviceId);
		});
	}

	clearPush(tenantId: string, token: string): void {
		this.#db.run("UPDATE tna_devices SET push_token=NULL WHERE tenant_id=? AND push_token=?", tenantId, token);
	}

	clearPushOf(tenantId: string, deviceId: string): void {
		this.#db.run("UPDATE tna_devices SET push_token=NULL WHERE tenant_id=? AND id=?", tenantId, deviceId);
	}

	pushTargets(tenantId: string, owner: string): DeviceTarget[] {
		return this.#db.all<{ id: string; push_token: string; push_lang: string }>("SELECT id, push_token, push_lang FROM tna_devices WHERE tenant_id=? AND owner=? AND push_token IS NOT NULL AND revoked_at IS NULL AND last_seen_at>?",
			tenantId, owner, this.#db.clock.now() - IDLE_MS).map((r) => ({ deviceId: r.id, token: r.push_token, lang: r.push_lang }));
	}

	pushOwners(tenantId: string): string[] {
		return this.#db.all<{ owner: string }>("SELECT DISTINCT owner FROM tna_devices WHERE tenant_id=? AND push_token IS NOT NULL AND revoked_at IS NULL", tenantId).map((r) => r.owner);
	}
}
