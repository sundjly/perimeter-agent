/**
 * OIDC 登录：Authorization Code + PKCE（S256）。
 * 令牌只在服务端经手：浏览器拿到的只有一个 HttpOnly 会话 cookie，续期用的 refresh token 只留在内存里，
 * 所以进程重启后要重新登录一次。
 */
import { createHash, createHmac, randomBytes, timingSafeEqual } from "node:crypto";
import type { IncomingMessage } from "node:http";
import { AuthError, type BrowserSessions, type JwksSource, JwtAuthenticator, type Principal, RemoteJwks } from "../../gateway/auth.ts";

export interface OidcConfig {
	issuer: string;
	clientId: string;
	/** 公共客户端可以不设，靠 PKCE */
	clientSecret?: string;
	/** 必须是本站的 /auth/oidc/callback，并在 IdP 登记过 */
	redirectUri: string;
	/** 不设则从 <issuer>/.well-known/openid-configuration 读 */
	endpoints?: { authorization: string; token: string; jwks: string; endSession?: string };
	scopes?: string[];
	groupsClaim?: string;
	algorithms?: string[];
	/** 会话绝对上限：续期也不能超过它 */
	sessionMaxMs?: number;
	timeoutMs?: number;
	/** 测试注入 */
	fetch?: typeof fetch;
	jwks?: JwksSource;
}

interface Endpoints { authorization: string; token: string; jwks: string; endSession?: string }
interface Pending { verifier: string; state: string; nonce: string; back: string; exp: number }
interface Live { principal: Principal; refresh: string | undefined; nonce: string; until: number; renewAt: number; renewing?: Promise<void> }

/** 界面据此说明为什么没登录上；不把 IdP 的原话带进地址栏 */
export type LoginFailure = "denied" | "expired" | "failed" | "unavailable" | "no_tenant";

const TX_COOKIE = "__Host-tna_login";
const PENDING_MS = 5 * 60_000;
const RETRY_MS = 30_000;
const DISCOVERY_MS = 3600_000;
const MAX_BYTES = 256 * 1024;
/** 提前 5 分钟续；寿命很短的令牌在剩三分之一时续，免得每个请求都去换一次 */
const renewAt = (expiresAt: number, now: number): number => expiresAt - Math.min(5 * 60_000, (expiresAt - now) / 3);
const b64 = (n: number) => randomBytes(n).toString("base64url");
const same = (a: string, b: string): boolean => {
	const [x, y] = [a, b].map((s) => createHash("sha256").update(s).digest());
	return timingSafeEqual(x!, y!);
};
/** 登录后回到哪里只接受本站的界面路由：别的一律当没给，杜绝开放重定向 */
const backTo = (value: string | null): string => (value !== null && /^#\/[A-Za-z0-9/_~.?=&%-]{0,300}$/.test(value) ? value : "");

const httpsOnly = (value: unknown, what: string): string => {
	if (typeof value !== "string" || !URL.canParse(value) || new URL(value).protocol !== "https:" || new URL(value).username) throw new Error(`OIDC ${what} 必须是 https 地址`);
	return value;
};

/** 只在验签之后调用 */
function claimsOf(idToken: string): Record<string, unknown> {
	return JSON.parse(Buffer.from(idToken.split(".")[1] ?? "", "base64url").toString("utf8")) as Record<string, unknown>;
}

class LoginError extends Error {
	readonly reason: LoginFailure;
	constructor(reason: LoginFailure) {
		super(reason);
		this.reason = reason;
	}
}

export class OidcLogin {
	readonly #config: OidcConfig;
	readonly #sessions: BrowserSessions;
	readonly #tenantOf: (principal: Principal) => string | undefined;
	readonly #key = randomBytes(32);
	readonly #fetch: typeof fetch;
	/** 用过的 state → 过期时刻：同一次登录只能兑现一次 */
	readonly #used = new Map<string, number>();
	readonly #live = new Map<string, Live>();
	#endpoints: { value: Endpoints; at: number } | undefined;
	#authenticator: { jwks: string; it: JwtAuthenticator } | undefined;

	constructor(config: OidcConfig, sessions: BrowserSessions, tenantOf: (principal: Principal) => string | undefined) {
		httpsOnly(config.issuer, "issuer");
		if (new URL(httpsOnly(config.redirectUri, "redirectUri")).pathname !== "/auth/oidc/callback") throw new Error("OIDC redirectUri 的路径必须是 /auth/oidc/callback");
		for (const [k, v] of Object.entries(config.endpoints ?? {})) if (v !== undefined) httpsOnly(v, k);
		this.#config = config;
		this.#sessions = sessions;
		this.#tenantOf = tenantOf;
		this.#fetch = config.fetch ?? fetch;
	}

	get #maxMs(): number {
		return this.#config.sessionMaxMs ?? 12 * 3600_000;
	}

	async #json(url: string, init: RequestInit): Promise<{ status: number; body: Record<string, unknown> }> {
		const res = await this.#fetch(url, { ...init, redirect: "error", signal: AbortSignal.timeout(this.#config.timeoutMs ?? 10_000) });
		const chunks: Uint8Array[] = [];
		let size = 0;
		for await (const chunk of res.body ?? []) {
			size += (chunk as Uint8Array).length;
			// 提前离开循环会取消响应体
			if (size > MAX_BYTES) throw new Error("响应过大");
			chunks.push(chunk as Uint8Array);
		}
		const body: unknown = JSON.parse(Buffer.concat(chunks).toString("utf8"));
		if (body === null || typeof body !== "object" || Array.isArray(body)) throw new Error("响应不是对象");
		return { status: res.status, body: body as Record<string, unknown> };
	}

	async #resolve(): Promise<Endpoints> {
		if (this.#config.endpoints) return this.#config.endpoints;
		if (this.#endpoints && this.#endpoints.at > Date.now() - DISCOVERY_MS) return this.#endpoints.value;
		try {
			const { status, body } = await this.#json(`${this.#config.issuer.replace(/\/$/, "")}/.well-known/openid-configuration`, { headers: { accept: "application/json" } });
			if (status !== 200) throw new Error("发现文档读不到");
			// 不核对 issuer 就可能被带到另一家 IdP（mix-up）
			if (body.issuer !== this.#config.issuer) throw new Error("发现文档的 issuer 不一致");
			if (Array.isArray(body.code_challenge_methods_supported) && !body.code_challenge_methods_supported.includes("S256")) throw new Error("IdP 不支持 PKCE S256");
			const value: Endpoints = {
				authorization: httpsOnly(body.authorization_endpoint, "authorization_endpoint"), token: httpsOnly(body.token_endpoint, "token_endpoint"), jwks: httpsOnly(body.jwks_uri, "jwks_uri"),
				...(body.end_session_endpoint === undefined ? {} : { endSession: httpsOnly(body.end_session_endpoint, "end_session_endpoint") }),
			};
			this.#endpoints = { value, at: Date.now() };
			return value;
		} catch {
			// 发现服务短暂不可用时继续用上次的
			if (this.#endpoints) return this.#endpoints.value;
			throw new LoginError("unavailable");
		}
	}

	#verifier(jwks: string): JwtAuthenticator {
		if (this.#authenticator?.jwks !== jwks) {
			const { issuer, clientId, algorithms, groupsClaim } = this.#config;
			this.#authenticator = { jwks, it: new JwtAuthenticator({ issuer, audience: clientId, jwks: this.#config.jwks ?? new RemoteJwks({ url: jwks }), ...(algorithms ? { algorithms } : {}), ...(groupsClaim ? { groupsClaim } : {}) }) };
		}
		return this.#authenticator.it;
	}

	#sign(p: Pending): string {
		const body = Buffer.from(JSON.stringify(p)).toString("base64url");
		return `${body}.${createHmac("sha256", this.#key).update(body).digest("base64url")}`;
	}

	#open(cookie: string | undefined): Pending | undefined {
		const [body, mac] = (cookie ?? "").split(".");
		if (!body || !mac || !same(mac, createHmac("sha256", this.#key).update(body).digest("base64url"))) return undefined;
		const p = JSON.parse(Buffer.from(body, "base64url").toString("utf8")) as Pending;
		return p.exp > Date.now() ? p : undefined;
	}

	/** 去 IdP 的地址与本次登录的一次性 cookie */
	async begin(returnTo: string | null): Promise<{ location: string; cookies: string[] }> {
		try {
			const { authorization } = await this.#resolve();
			const p: Pending = { verifier: b64(48), state: b64(32), nonce: b64(32), back: backTo(returnTo), exp: Date.now() + PENDING_MS };
			const url = new URL(authorization);
			const scopes = new Set(["openid", ...(this.#config.scopes ?? ["profile", "offline_access"])]);
			for (const [k, v] of Object.entries({
				response_type: "code", client_id: this.#config.clientId, redirect_uri: this.#config.redirectUri, scope: [...scopes].join(" "),
				state: p.state, nonce: p.nonce, code_challenge: createHash("sha256").update(p.verifier).digest("base64url"), code_challenge_method: "S256",
			})) url.searchParams.set(k, v);
			// 从 IdP 跳回来是跨站导航，Strict 带不回来；它只含本次登录的随机数
			return { location: url.href, cookies: [`${TX_COOKIE}=${this.#sign(p)}; Path=/; Max-Age=${PENDING_MS / 1000}; HttpOnly; Secure; SameSite=Lax`] };
		} catch (err) {
			return this.#failed(err);
		}
	}

	#failed(err: unknown): { location: string; cookies: string[] } {
		const reason = err instanceof LoginError ? err.reason : "failed";
		return { location: `/?login=${reason}`, cookies: [`${TX_COOKIE}=; Path=/; Max-Age=0; HttpOnly; Secure; SameSite=Lax`] };
	}

	async #exchange(form: Record<string, string>): Promise<{ status: number; body: Record<string, unknown> }> {
		const { token } = await this.#resolve();
		const { clientId, clientSecret } = this.#config;
		const headers: Record<string, string> = { "content-type": "application/x-www-form-urlencoded", accept: "application/json" };
		const formEncode = (s: string) => new URLSearchParams([["", s]]).toString().slice(1);
		if (clientSecret !== undefined) headers.authorization = `Basic ${Buffer.from(`${formEncode(clientId)}:${formEncode(clientSecret)}`).toString("base64")}`;
		return this.#json(token, { method: "POST", headers, body: new URLSearchParams({ ...form, client_id: clientId }).toString() });
	}

	async #identity(idToken: unknown): Promise<{ principal: Principal; claims: Record<string, unknown> }> {
		if (typeof idToken !== "string") throw new LoginError("failed");
		const { jwks } = await this.#resolve();
		const principal = await this.#verifier(jwks).authenticate(idToken, { signal: AbortSignal.timeout(this.#config.timeoutMs ?? 10_000) });
		const claims = claimsOf(idToken);
		// 发给多个受众的令牌必须写明是给我们的
		if ((Array.isArray(claims.aud) && claims.aud.length > 1 && claims.azp === undefined) || (claims.azp !== undefined && claims.azp !== this.#config.clientId)) throw new LoginError("failed");
		return { principal, claims };
	}

	/** IdP 跳回来之后：每一步不对都回登录页，不透露是哪一步 */
	async finish(req: IncomingMessage, params: URLSearchParams, sessionCookie: (id: string, maxAgeSec: number) => string): Promise<{ location: string; cookies: string[] }> {
		try {
			const raw = (req.headers.cookie ?? "").split(";").map((c) => c.trim()).filter((c) => c.startsWith(`${TX_COOKIE}=`));
			const pending = raw.length === 1 ? this.#open(raw[0]!.slice(TX_COOKIE.length + 1)) : undefined;
			if (!pending) throw new LoginError("expired");
			for (const key of ["state", "code", "iss", "error"]) if (params.getAll(key).length > 1) throw new LoginError("failed");
			// state 不符：这次跳转不是这个浏览器发起的（登录 CSRF 或 code 注入）
			if (!same(params.get("state") ?? "", pending.state)) throw new LoginError("failed");
			const now = Date.now();
			for (const [state, exp] of this.#used) if (exp <= now) this.#used.delete(state);
			if (this.#used.has(pending.state)) throw new LoginError("expired");
			this.#used.set(pending.state, pending.exp);
			if (params.has("iss") && params.get("iss") !== this.#config.issuer) throw new LoginError("failed");
			if (params.has("error")) throw new LoginError(params.get("error") === "access_denied" ? "denied" : "failed");
			const code = params.get("code");
			if (!code || code.length > 4096) throw new LoginError("failed");

			const { status, body } = await this.#exchange({ grant_type: "authorization_code", code, redirect_uri: this.#config.redirectUri, code_verifier: pending.verifier });
			if (status !== 200) throw new LoginError("failed");
			const { principal, claims } = await this.#identity(body.id_token);
			// nonce 把 id_token 绑在这一次登录上，别处截来的不能重放
			if (typeof claims.nonce !== "string" || !same(claims.nonce, pending.nonce)) throw new LoginError("failed");
			if (this.#tenantOf(principal) === undefined) throw new LoginError("no_tenant");

			for (const [sid, live] of this.#live) if (live.until <= now) this.#live.delete(sid);
			const session = this.#sessions.create(principal, this.#maxMs);
			const refresh = typeof body.refresh_token === "string" ? body.refresh_token : undefined;
			this.#live.set(session.id, { principal, refresh, nonce: pending.nonce, until: now + this.#maxMs, renewAt: renewAt(principal.expiresAt, now) });
			// 能续期的会话比单张 id_token 活得久，cookie 要跟着绝对上限走
			const until = refresh === undefined ? session.expiresAt : now + this.#maxMs;
			return { location: `/${pending.back}`, cookies: [sessionCookie(session.id, Math.max(0, Math.floor((until - now) / 1000))), `${TX_COOKIE}=; Path=/; Max-Age=0; HttpOnly; Secure; SameSite=Lax`] };
		} catch (err) {
			return this.#failed(err);
		}
	}

	/** 快过期（或刚过期）时用 refresh token 换新身份；组变了、人被停用了，都在这一步生效 */
	async keepAlive(sid: string): Promise<void> {
		const live = this.#live.get(sid);
		if (!live) return;
		const now = Date.now();
		if (live.until <= now) {
			this.end(sid);
			return;
		}
		if (live.renewing) return live.renewing;
		if (live.refresh === undefined || live.renewAt > now) return;
		// 同一会话并发的请求共用一次续期：多数 IdP 的 refresh token 只能用一次
		await (live.renewing = this.#renew(sid, live, live.refresh).finally(() => { delete live.renewing; }));
	}

	async #renew(sid: string, live: Live, refresh: string): Promise<void> {
		// 退避以秒计：IdP 一时不通不能让每个请求都去等超时
		live.renewAt = Date.now() + RETRY_MS;
		let reply: { status: number; body: Record<string, unknown> };
		try {
			reply = await this.#exchange({ grant_type: "refresh_token", refresh_token: refresh });
		} catch {
			return;
		}
		if (reply.status >= 500 || reply.status === 429) return;
		// 请求期间已登出：不能把会话救活
		if (this.#live.get(sid) !== live) return;
		try {
			if (reply.status !== 200) throw new AuthError("续期被拒");
			if (typeof reply.body.refresh_token === "string") live.refresh = reply.body.refresh_token;
			const { principal, claims } = await this.#identity(reply.body.id_token);
			if (principal.id !== live.principal.id || (claims.nonce !== undefined && claims.nonce !== live.nonce) || this.#tenantOf(principal) === undefined) throw new AuthError("续期换了身份");
			if (this.#live.get(sid) !== live) return;
			live.principal = principal;
			this.#sessions.restore(sid, principal, Math.min(principal.expiresAt, live.until));
			live.renewAt = renewAt(principal.expiresAt, Date.now());
		} catch {
			this.end(sid);
		}
	}

	end(sid: string): void {
		this.#live.delete(sid);
		this.#sessions.delete(sid);
	}

	/** IdP 那边也登出的地址；没有配置或发现不到就只登出本站 */
	logoutUrl(sid: string): string | undefined {
		const endSession = (this.#config.endpoints ?? this.#endpoints?.value)?.endSession;
		if (endSession === undefined || !this.#live.has(sid)) return undefined;
		const url = new URL(endSession);
		url.searchParams.set("client_id", this.#config.clientId);
		url.searchParams.set("post_logout_redirect_uri", `${new URL(this.#config.redirectUri).origin}/`);
		return url.href;
	}
}
