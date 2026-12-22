import { createHash, randomBytes, timingSafeEqual } from "node:crypto";
import type { IncomingMessage } from "node:http";
import { type Authenticator, AuthError, BrowserSessions, csrfTokenOk, issueCsrfToken, type Principal } from "../../gateway/auth.ts";
import { hostAllowed, originAllowed } from "../../gateway/transport.ts";
import { type AccessToken, type AccessTokens, agentIdOf, looksLikeToken } from "../enterprise/tokens.ts";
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
	/** token = demo 共享 token；access = 访问令牌 */
	via: "token" | "bearer" | "cookie" | "access";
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
const unauthenticated = () => new HttpError(401, "unauthenticated", "请先登录");

export class Gate {
	readonly config: AuthConfig;
	readonly sessions: BrowserSessions;
	readonly oidc: OidcLogin | undefined;
	#tokens: AccessTokens | undefined;
	#origins: ReadonlySet<string>;
	#hosts: ReadonlySet<string> | undefined;
	#demoToken: Buffer | undefined;
	#csrfKey = randomBytes(32);

	constructor(config: AuthConfig, allowedOrigins: readonly string[] = [], tokens?: AccessTokens) {
		this.config = config;
		this.#tokens = tokens;
		this.#origins = new Set(allowedOrigins.map((o) => o.toLowerCase()));
		if (config.mode === "demo") {
			if (!config.token || !config.tenantId) throw new Error("demo 模式必须提供共享 token 与租户");
			this.#demoToken = createHash("sha256").update(config.token).digest();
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

	/** 没带 Origin 的不是浏览器；带了就必须是本站 */
	originAllowed(req: IncomingMessage): boolean {
		return req.headers.origin === undefined || this.#originOk(req.headers.origin);
	}

	async authenticate(req: IncomingMessage, write: boolean): Promise<Caller> {
		const config = this.config;
		const credential = bearer(req);
		if (credential !== undefined && looksLikeToken(credential)) return this.#access(credential);
		if (config.mode === "demo") {
			const token = bearer(req);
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
			if (sid) await this.oidc?.keepAlive(sid);
			const found = sid ? this.sessions.get(sid) : undefined;
			if (!found) throw unauthenticated();
			principal = found;
			via = "cookie";
			if (write) {
				if (!this.#originOk(req.headers.origin)) throw new HttpError(403, "forbidden", "来源不被允许");
				if (!csrfTokenOk(this.#csrfKey, sid!, header(req, "x-csrf-token"))) throw new HttpError(403, "forbidden", "CSRF 令牌缺失或不匹配，请刷新页面");
			}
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

	/** 浏览器登录：已验签的 Bearer 换同源会话 cookie。Origin 必须精确命中，防登录 CSRF */
	login(req: IncomingMessage, caller: Caller): string {
		if (this.config.mode !== "production") throw new HttpError(404, "not_found", "对象不存在或无权查看");
		if (caller.via !== "bearer" || !this.#originOk(req.headers.origin)) throw new HttpError(403, "forbidden", "登录必须用 Bearer 凭证并来自本站");
		let session: { id: string; expiresAt: number };
		try {
			session = this.sessions.create(caller.principal!, this.config.sessionMaxMs ?? 8 * 3600_000);
		} catch {
			throw new HttpError(503, "unavailable", "会话数已达上限，请稍后重试");
		}
		return sessionCookie(session.id, Math.max(0, Math.floor((session.expiresAt - Date.now()) / 1000)));
	}

	logout(caller: Caller): string {
		if (caller.sid === undefined) throw new HttpError(404, "not_found", "对象不存在或无权查看");
		this.sessions.delete(caller.sid);
		this.oidc?.end(caller.sid);
		return `${SESSION_COOKIE}=; Path=/; Max-Age=0; HttpOnly; Secure; SameSite=Strict`;
	}
}
