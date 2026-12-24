import { createHash, createHmac, randomBytes, timingSafeEqual } from "node:crypto";
import type { IncomingMessage } from "node:http";
import { type Authenticator, AuthError, BrowserSessions, csrfTokenOk, issueCsrfToken, type Principal } from "../../gateway/auth.ts";
import { hostAllowed, originAllowed } from "../../gateway/transport.ts";
import { type AccessToken, type AccessTokens, agentIdOf, looksLikeToken } from "../enterprise/tokens.ts";
import { type Device, type Devices, looksLikeDevice } from "../devices/store.ts";
import type { Ctx } from "../types.ts";
import { HttpError } from "./http.ts";
import { type OidcConfig, OidcLogin } from "./oidc.ts";

export type AuthConfig =
	| { mode: "demo"; token: string; tenantId: string }
	| {
		mode: "production";
		authenticator: Authenticator;
		/** IdP 组 → 租户；返回 undefined 表示该身份没有租户（403） */
		tenantOf: (principal: Principal) => string | undefined;
		/** 可与其他入口共享会话表；缺省自建 */
		sessions?: BrowserSessions;
		sessionMaxMs?: number;
		/** 提供则只认这些 Host（host:port） */
		allowedHosts?: string[];
		authTimeoutMs?: number;
		/** 提供则界面上有「用公司账号登录」 */
		oidc?: OidcConfig;
	};

export interface Caller {
	ctx: Ctx;
	/** token = demo 共享 token（或用它换来的本机 cookie，这时有 sid）；access = 访问令牌；device = 配对过的设备 */
	via: "token" | "bearer" | "cookie" | "access" | "device";
	/** via=device 时：哪一台 */
	device?: Device;
	/** via=access 时：用的是哪把令牌 */
	access?: AccessToken;
	principal?: Principal;
	sid?: string;
	csrfToken?: string;
	expiresAt?: number;
	/** 长连接上反复调用：过期、登出、租户映射变化后返回 false */
	stillValid: () => boolean;
}

/** 与网关同名：两边共享会话表时同一个 cookie 即可 */
export const SESSION_COOKIE = "__Host-perimeter_session";
export const sessionCookie = (id: string, maxAgeSec: number): string => `${SESSION_COOKIE}=${id}; Path=/; Max-Age=${maxAgeSec}; HttpOnly; Secure; SameSite=Strict`;
/** 本机模式登录一次管多久 */
const LOCAL_LOGIN_MS = 30 * 86_400_000;
/** 这两种由手机应用自己保管凭证；其余（浏览器、桌面应用的窗口）只有 cookie */
export const NATIVE: ReadonlySet<string> = new Set(["ios", "android"]);
const DEVICE_COOKIE_SEC = 30 * 86_400;
const CLI_GRANT_MS = 60_000;
const LOOPBACK_HOST = /^(127\.0\.0\.1|localhost|\[::1\])(:\d{1,5})?$/i;
const ACTOR = /^[^\p{Cc}\p{Cf}\u2028\u2029]{1,128}$/u;

const header = (req: IncomingMessage, name: string): string | undefined => {
	const v = req.headers[name];
	return typeof v === "string" ? v : undefined;
};

function cookie(req: IncomingMessage, name: string): string | undefined {
	for (const part of (req.headers.cookie ?? "").split(";")) {
		const i = part.indexOf("=");
		if (i > 0 && part.slice(0, i).trim() === name) return part.slice(i + 1).trim() || undefined;
	}
}

const bearer = (req: IncomingMessage): string | undefined => /^Bearer ([^\s]+)$/.exec(req.headers.authorization ?? "")?.[1];
/** remote：来自另一个端口；tunnel：端到端加密隧道里解出来的。两种都只认设备凭证 */
export type Channel = "main" | "remote" | "tunnel";
const unauthenticated = () => new HttpError(401, "unauthenticated", "请先登录");

export class Gate {
	readonly config: AuthConfig;
	readonly sessions: BrowserSessions;
	readonly oidc: OidcLogin | undefined;
	#tokens: AccessTokens | undefined;
	#devices: Devices | undefined;
	#deviceCookie: string;
	#origins: ReadonlySet<string>;
	#hosts: ReadonlySet<string> | undefined;
	#demoToken: Buffer | undefined;
	#csrfKey = randomBytes(32);
	#cliGrants = new Map<string, { challenge: string; sid: string; exp: number }>();
	/** 本机模式：名字里带令牌指纹，同一台机器开几个 TNA 互不顶掉（cookie 不按端口隔离） */
	#localCookie = "";

	constructor(config: AuthConfig, allowedOrigins: readonly string[] = [], tokens?: AccessTokens, devices?: Devices) {
		this.config = config;
		this.#tokens = tokens;
		this.#devices = devices;
		this.#deviceCookie = `tna_device_${devices?.serverId ?? ""}`;
		this.#origins = new Set(allowedOrigins.map((o) => o.toLowerCase()));
		if (config.mode === "demo") {
			if (!config.token || !config.tenantId) throw new Error("demo 模式必须提供共享 token 与租户");
			this.#demoToken = createHash("sha256").update(config.token).digest();
			// 都从令牌推出来：重启后浏览器不用重新登录，换掉令牌就全部作废
			this.#csrfKey = this.#localMac("csrf");
			this.#localCookie = `tna_local_${this.#localMac("cookie").toString("hex", 0, 6)}`;
			this.sessions = new BrowserSessions();
		} else if (config.mode === "production") {
			if (allowedOrigins.length === 0) throw new Error("production 模式必须显式配置 allowedOrigins");
			for (const origin of allowedOrigins) {
				if (!URL.canParse(origin) || new URL(origin).origin !== origin || !origin.startsWith("https://") || origin.includes("*")) {
					throw new Error(`production allowedOrigins 必须是精确 https origin：${origin}`);
				}
			}
			this.sessions = config.sessions ?? new BrowserSessions();
			if (config.oidc) {
				if (!allowedOrigins.includes(new URL(config.oidc.redirectUri).origin)) throw new Error("OIDC redirectUri 必须在 allowedOrigins 之内");
				this.oidc = new OidcLogin(config.oidc, this.sessions, config.tenantOf);
			}
			if (config.allowedHosts) this.#hosts = new Set(config.allowedHosts.map((h) => h.toLowerCase()));
		} else throw new Error("mode 必须显式指定为 demo 或 production");
	}

	#localMac(text: string): NonSharedBuffer {
		return createHmac("sha256", this.#demoToken!).update(text).digest();
	}

	/** 本机模式的登录 cookie 自带签名，服务端不存 */
	#localSession(actor: string, expiresAt: number): string {
		const body = `${expiresAt}.${encodeURIComponent(actor)}`;
		return `${body}.${this.#localMac(`session:${body}`).toString("base64url")}`;
	}

	#localCaller(req: IncomingMessage, tenantId: string, write: boolean): Caller {
		const sid = cookie(req, this.#localCookie);
		const [, exp = "", name = ""] = /^(\d{13})\.(.+)\.[\w-]{43}$/.exec(sid ?? "") ?? [];
		const expiresAt = Number(exp);
		if (!sid || !(expiresAt > Date.now())) throw unauthenticated();
		let actor: string;
		try {
			actor = decodeURIComponent(name);
		} catch {
			throw unauthenticated();
		}
		if (!timingSafeEqual(createHash("sha256").update(sid).digest(), createHash("sha256").update(this.#localSession(actor, expiresAt)).digest())) throw unauthenticated();
		if (write) this.#checkWrite(req, sid);
		return { ctx: { tenantId, actor: { kind: "human", id: actor } }, via: "token", sid, csrfToken: issueCsrfToken(this.#csrfKey, sid), expiresAt, stillValid: () => expiresAt > Date.now() };
	}

	#checkWrite(req: IncomingMessage, sid: string): void {
		if (!this.#originOk(req.headers.origin)) throw new HttpError(403, "forbidden", "来源不被允许");
		if (!csrfTokenOk(this.#csrfKey, sid, header(req, "x-csrf-token"))) throw new HttpError(403, "forbidden", "CSRF 令牌缺失或不匹配，请刷新页面");
	}

	/** demo 只认回环 Host：否则恶意网页可用 DNS 重绑定把自己的域名指到本机 */
	hostOk(req: IncomingMessage): boolean {
		if (this.config.mode === "demo") return LOOPBACK_HOST.test(req.headers.host ?? "");
		return this.#hosts ? hostAllowed(req.headers.host, this.#hosts) : true;
	}

	#originOk(origin: string | undefined): boolean {
		if (originAllowed(origin, this.#origins)) return true;
		return this.config.mode === "demo" && !!origin?.startsWith("http://") && LOOPBACK_HOST.test(origin.slice(7));
	}

	/** 访问令牌：权限按建它的人算，但动作记在 agent 名下。成员资格每次请求现查，人离开项目令牌也就没用了 */
	#access(credential: string): Caller {
		const found = this.#tokens?.verify(credential);
		if (!found) throw unauthenticated();
		const { tenantId, token } = found;
		return {
			ctx: { tenantId, actor: { kind: "human", id: token.owner, via: agentIdOf(token), ...(token.projects.length ? { only: token.projects } : {}) } },
			via: "access", access: token, expiresAt: token.expiresAt, stillValid: () => this.#tokens!.usable(tenantId, token.id),
		};
	}

	#deviceCaller(found: { tenantId: string; device: Device }, session?: { sid: string; expiresAt: number }): Caller {
		const { tenantId, device } = found;
		const devices = this.#devices!;
		return {
			ctx: { tenantId, actor: { kind: "human", id: device.owner } }, via: "device", device, expiresAt: Math.min(device.expiresAt, session?.expiresAt ?? Infinity),
			...(session ? { sid: session.sid, csrfToken: devices.csrf(device.id) } : {}),
			stillValid: () => devices.usable(device.id),
		};
	}

	/** 应用用 Bearer；应用里嵌的网页和手机浏览器用 cookie，写操作另要同源与 CSRF */
	#device(req: IncomingMessage, write: boolean): Caller | undefined {
		if (!this.#devices) return undefined;
		if (req.headers.authorization !== undefined) {
			const credential = bearer(req);
			const found = credential && looksLikeDevice(credential) ? this.#devices.verify(credential) : undefined;
			if (found && write && !this.sameOrigin(req)) throw new HttpError(403, "forbidden", "来源不被允许");
			return found && this.#deviceCaller(found);
		}
		const sid = cookie(req, this.#deviceCookie);
		const found = sid ? this.#devices.openSession(sid) : undefined;
		if (!found) return undefined;
		const caller = this.#deviceCaller(found, { sid: sid!, expiresAt: found.expiresAt });
		if (write) {
			if (req.headers.origin === undefined || !this.sameOrigin(req)) throw new HttpError(403, "forbidden", "来源不被允许");
			const given = createHash("sha256").update(header(req, "x-csrf-token") ?? "").digest();
			if (!timingSafeEqual(given, createHash("sha256").update(caller.csrfToken!).digest())) throw new HttpError(403, "forbidden", "CSRF 令牌缺失或不匹配，请刷新页面");
		}
		return caller;
	}

	/** 来源就是正在访问的这个地址。Host 已经按通道查过，所以重绑定的域名到不了这里 */
	sameOrigin(req: IncomingMessage): boolean {
		const { origin, host } = req.headers;
		return origin === undefined || this.#originOk(origin) || (URL.canParse(origin) && /^https?:$/.test(new URL(origin).protocol) && new URL(origin).host === host?.toLowerCase());
	}

	/** 只发给 /api；换网页会话前后都不把设备凭证交给页面 */
	deviceCookie(deviceId: string, secure: boolean): string {
		return `${this.#deviceCookie}=${this.#devices!.session(deviceId)}; Path=/api/; Max-Age=${DEVICE_COOKIE_SEC}; HttpOnly; SameSite=Strict${secure ? "; Secure" : ""}`;
	}

	/** 没带 Origin 的不是浏览器；带了就必须是本站 */
	originAllowed(req: IncomingMessage): boolean {
		return req.headers.origin === undefined || this.#originOk(req.headers.origin);
	}

	async authenticate(req: IncomingMessage, write: boolean, channel: Channel = "main"): Promise<Caller> {
		const config = this.config;
		const credential = bearer(req);
		// 设备通道只认设备：共享令牌、自报身份、访问令牌都不能从外面用
		if (channel !== "main" || (credential !== undefined && looksLikeDevice(credential))) {
			const caller = this.#device(req, write);
			if (!caller) throw unauthenticated();
			return caller;
		}
		if (credential !== undefined && looksLikeToken(credential)) return this.#access(credential);
		if (config.mode === "demo") {
			// 带了 Authorization 就只认它，不回落到 cookie
			if (req.headers.authorization === undefined) return (cookie(req, this.#localCookie) === undefined ? this.#device(req, write) : undefined) ?? this.#localCaller(req, config.tenantId, write);
			const token = credential;
			if (!token || !timingSafeEqual(createHash("sha256").update(token).digest(), this.#demoToken!)) throw unauthenticated();
			let actor = "";
			try {
				// 头只能是 Latin-1，中文名由客户端做过百分号编码
				actor = decodeURIComponent(header(req, "x-actor") ?? "");
			} catch {
				throw unauthenticated();
			}
			if (!ACTOR.test(actor) || actor !== actor.trim()) throw unauthenticated();
			if (write && req.headers.origin !== undefined && !this.#originOk(req.headers.origin)) throw new HttpError(403, "forbidden", "来源不被允许");
			return { ctx: { tenantId: config.tenantId, actor: { kind: "human", id: actor } }, via: "token", stillValid: () => true };
		}

		let principal: Principal;
		let via: Caller["via"];
		let sid: string | undefined;
		// 带了 Authorization 就只认它，不回落到 cookie
		if (req.headers.authorization !== undefined) {
			const token = bearer(req);
			if (!token) throw unauthenticated();
			principal = await this.#verify(config.authenticator, token, config.authTimeoutMs ?? 5_000);
			via = "bearer";
		} else {
			sid = cookie(req, SESSION_COOKIE);
			const device = sid ? undefined : this.#device(req, write);
			if (device) return device;
			if (sid) await this.oidc?.keepAlive(sid);
			const found = sid ? this.sessions.get(sid) : undefined;
			if (!found) throw unauthenticated();
			principal = found;
			via = "cookie";
			if (write) this.#checkWrite(req, sid!);
		}
		if (!(principal.expiresAt > Date.now())) throw unauthenticated();
		const tenantId = config.tenantOf(principal);
		if (!tenantId) throw new HttpError(403, "forbidden", "当前身份没有可访问的租户");
		return {
			ctx: { tenantId, actor: { kind: "human", id: principal.id } }, via, principal, expiresAt: principal.expiresAt,
			...(sid === undefined ? {} : { sid, csrfToken: issueCsrfToken(this.#csrfKey, sid) }),
			stillValid: () => principal.expiresAt > Date.now() && config.tenantOf(principal) === tenantId && (sid === undefined || this.sessions.get(sid) !== undefined),
		};
	}

	async #verify(authenticator: Authenticator, token: string, timeoutMs: number): Promise<Principal> {
		const signal = AbortSignal.timeout(timeoutMs);
		let timer: NodeJS.Timeout | undefined;
		try {
			return await Promise.race([
				authenticator.authenticate(token, { signal }),
				new Promise<never>((_, reject) => { timer = setTimeout(() => reject(new HttpError(503, "unavailable", "身份校验超时，请稍后重试")), timeoutMs); }),
			]);
		} catch (err) {
			if (err instanceof HttpError) throw err;
			if (err instanceof AuthError) throw unauthenticated();
			throw err;
		} finally {
			clearTimeout(timer);
		}
	}

	/** 浏览器登录：已验过的 Bearer 换同源会话 cookie。Origin 必须精确命中，防登录 CSRF */
	login(req: IncomingMessage, caller: Caller): string {
		if (this.config.mode === "demo") {
			if (caller.via !== "token" || caller.sid !== undefined || !this.#originOk(req.headers.origin)) throw new HttpError(403, "forbidden", "登录必须用 Bearer 凭证并来自本站");
			// 只发给 /api：同一台机器上别的端口的页面少一次拿到它的机会
			return `${this.#localCookie}=${this.#localSession(caller.ctx.actor.id, Date.now() + LOCAL_LOGIN_MS)}; Path=/api/; Max-Age=${LOCAL_LOGIN_MS / 1000}; HttpOnly; SameSite=Strict`;
		}
		if (caller.via !== "bearer" || !this.#originOk(req.headers.origin)) throw new HttpError(403, "forbidden", "登录必须用 Bearer 凭证并来自本站");
		let session: { id: string; expiresAt: number };
		try {
			session = this.sessions.create(caller.principal!, this.config.sessionMaxMs ?? 8 * 3600_000);
		} catch {
			throw new HttpError(503, "unavailable", "会话数已达上限，请稍后重试");
		}
		return sessionCookie(session.id, Math.max(0, Math.floor((session.expiresAt - Date.now()) / 1000)));
	}

	/** 已登录的浏览器替本机命令行要一个一次性 code。会话是同一份：续期与退出都跟着浏览器走 */
	grantCli(caller: Caller, challenge: string): string {
		if (this.config.mode !== "production" || caller.via !== "cookie") throw new HttpError(403, "forbidden", "要在浏览器里登录之后才能授权命令行");
		const now = Date.now();
		for (const [code, g] of this.#cliGrants) if (g.exp <= now) this.#cliGrants.delete(code);
		if (this.#cliGrants.size >= 1000) throw new HttpError(503, "unavailable", "会话数已达上限，请稍后重试");
		const code = randomBytes(32).toString("base64url");
		this.#cliGrants.set(code, { challenge, sid: caller.sid!, exp: now + CLI_GRANT_MS });
		return code;
	}

	redeemCli(code: string, verifier: string): string {
		const grant = this.#cliGrants.get(code);
		// 试错也作废：同一个 code 只有一次机会
		this.#cliGrants.delete(code);
		if (!grant || grant.exp <= Date.now() || createHash("sha256").update(verifier).digest("base64url") !== grant.challenge || !this.sessions.get(grant.sid)) throw unauthenticated();
		return grant.sid;
	}

	logout(caller: Caller): string {
		if (caller.sid === undefined) throw new HttpError(404, "not_found", "对象不存在或无权查看");
		if (caller.device) {
			// 手机浏览器退出就是不再信任它；应用里嵌的网页退出只清页面，应用自己的配对另外解除
			if (!NATIVE.has(caller.device.platform)) this.#devices!.revoke(caller.ctx, caller.device.id);
			return `${this.#deviceCookie}=; Path=/api/; Max-Age=0; HttpOnly; SameSite=Strict`;
		}
		if (this.config.mode === "demo") return `${this.#localCookie}=; Path=/api/; Max-Age=0; HttpOnly; SameSite=Strict`;
		this.sessions.delete(caller.sid);
		this.oidc?.end(caller.sid);
		return `${SESSION_COOKIE}=; Path=/; Max-Age=0; HttpOnly; Secure; SameSite=Strict`;
	}
}
