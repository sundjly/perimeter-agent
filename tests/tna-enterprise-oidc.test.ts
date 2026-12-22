/** OIDC 登录：对着一个本地假 IdP 走完整流程，再逐个试攻击。假 IdP 真的核对 PKCE、code 一次性与 client 认证。 */
import assert from "node:assert/strict";
import { createHash, generateKeyPairSync, randomBytes, sign } from "node:crypto";
import { afterEach, describe, test } from "node:test";
import { type JwkKey, StaticJwks } from "../src/gateway/auth.ts";
import type { AuthConfig } from "../src/tna/api/server.ts";
import type { OidcConfig } from "../src/tna/api/oidc.ts";
import { type Harness, harness, ORIGIN, PRODUCTION } from "./tna-api-fixture.test.ts";

const ISSUER = "https://idp.example";
const CLIENT = "tna-web";
const SECRET = "client:secret/+";
const b64 = (v: unknown) => Buffer.from(typeof v === "string" ? v : JSON.stringify(v)).toString("base64url");

function idp(opts: { discovery?: Record<string, unknown>; ttlSec?: number; refresh?: boolean } = {}) {
	const { privateKey, publicKey } = generateKeyPairSync("ec", { namedCurve: "P-256" });
	const jwk = { ...publicKey.export({ format: "jwk" }), kid: "k1", alg: "ES256", use: "sig" } as unknown as JwkKey;
	const codes = new Map<string, { challenge: string; nonce: string; redirect: string }>();
	const refreshes = new Set<string>();
	const state = {
		jwk, calls: [] as string[], down: false, groups: ["t1"], subject: "alice", slowMs: 0,
		/** 让 IdP 往 id_token 里放别的东西 */
		claims: (c: Record<string, unknown>) => c,
		alg: "ES256",
		token(nonce: string | undefined): string {
			const now = Math.floor(Date.now() / 1000);
			const claims = state.claims({ iss: ISSUER, aud: CLIENT, sub: state.subject, iat: now, exp: now + (opts.ttlSec ?? 3600), groups: state.groups, ...(nonce === undefined ? {} : { nonce }) });
			const data = `${b64({ alg: state.alg, kid: "k1" })}.${b64(claims)}`;
			return `${data}.${sign("sha256", Buffer.from(data), { key: privateKey, dsaEncoding: "ieee-p1363" }).toString("base64url")}`;
		},
		/** 用户在 IdP 页面上点了同意：返回带 code 的回跳地址 */
		approve(location: string): URL {
			const q = new URL(location).searchParams;
			assert.equal(q.get("code_challenge_method"), "S256");
			assert.equal(q.get("response_type"), "code");
			assert.ok(q.get("scope")!.split(" ").includes("openid"));
			const code = randomBytes(8).toString("hex");
			codes.set(code, { challenge: q.get("code_challenge")!, nonce: q.get("nonce")!, redirect: q.get("redirect_uri")! });
			const back = new URL(q.get("redirect_uri")!);
			back.searchParams.set("code", code);
			back.searchParams.set("state", q.get("state")!);
			back.searchParams.set("iss", ISSUER);
			return back;
		},
		fetch: (async (input: string | URL, init: RequestInit = {}) => {
			const url = String(input);
			assert.equal(init.redirect, "error");
			assert.ok(init.signal, "每个出站请求都要有超时");
			state.calls.push(url);
			if (state.down) throw new TypeError("fetch failed");
			if (url === `${ISSUER}/.well-known/openid-configuration`) {
				return Response.json({ issuer: ISSUER, authorization_endpoint: `${ISSUER}/authorize`, token_endpoint: `${ISSUER}/token`, jwks_uri: `${ISSUER}/jwks`, end_session_endpoint: `${ISSUER}/logout`, code_challenge_methods_supported: ["S256"], ...opts.discovery });
			}
			assert.equal(url, `${ISSUER}/token`);
			if (state.slowMs) await new Promise((r) => setTimeout(r, state.slowMs));
			const basic = Buffer.from((init.headers as Record<string, string>).authorization!.slice(6), "base64").toString().split(":").map((s) => decodeURIComponent(s.replaceAll("+", " ")));
			assert.deepEqual(basic, [CLIENT, SECRET]);
			const form = new URLSearchParams(init.body as string);
			const issue = (nonce?: string) => {
				const refresh = randomBytes(8).toString("hex");
				if (opts.refresh !== false) refreshes.add(refresh);
				return Response.json({ token_type: "Bearer", access_token: "at", id_token: state.token(nonce), ...(opts.refresh === false ? {} : { refresh_token: refresh }) });
			};
			if (form.get("grant_type") === "refresh_token") {
				// 用过即废
				return refreshes.delete(form.get("refresh_token")!) ? issue() : Response.json({ error: "invalid_grant" }, { status: 400 });
			}
			const grant = codes.get(form.get("code")!);
			codes.delete(form.get("code")!);
			const proof = createHash("sha256").update(form.get("code_verifier") ?? "").digest("base64url");
			if (!grant || grant.challenge !== proof || grant.redirect !== form.get("redirect_uri")) return Response.json({ error: "invalid_grant" }, { status: 400 });
			return issue(grant.nonce);
		}) as typeof fetch,
	};
	return state;
}
type Idp = ReturnType<typeof idp>;

const open: Harness[] = [];
afterEach(async () => { for (const h of open.splice(0)) await h.close(); });

async function site(provider: Idp, extra: Partial<OidcConfig> = {}): Promise<Harness> {
	const oidc: OidcConfig = { issuer: ISSUER, clientId: CLIENT, clientSecret: SECRET, redirectUri: `${ORIGIN}/auth/oidc/callback`, fetch: provider.fetch, jwks: new StaticJwks([provider.jwk]), algorithms: ["ES256"], ...extra };
	const h = await harness({ auth: { ...(PRODUCTION as Extract<AuthConfig, { mode: "production" }>), oidc } });
	open.push(h);
	return h;
}

/** 只记 cookie 的最小浏览器 */
function browser(h: Harness) {
	const jar = new Map<string, string>();
	const raw: string[] = [];
	const get = async (path: string, init: RequestInit = {}) => {
		const res = await fetch(`${h.base}${path}`, { ...init, redirect: "manual", headers: { ...init.headers, ...(jar.size ? { cookie: [...jar].map(([k, v]) => `${k}=${v}`).join("; ") } : {}) } });
		for (const c of res.headers.getSetCookie()) {
			raw.push(c);
			const [pair] = c.split(";");
			const [name, value] = [pair!.slice(0, pair!.indexOf("=")), pair!.slice(pair!.indexOf("=") + 1)];
			if (/Max-Age=0/.test(c)) jar.delete(name);
			else jar.set(name, value);
		}
		return res;
	};
	return {
		jar, raw, get,
		begin: async (q = "") => (await get(`/auth/oidc/login${q}`)).headers.get("location")!,
		back: async (url: URL) => (await get(`${url.pathname}${url.search}`)).headers.get("location")!,
		me: () => get("/api/v1/me"),
	};
}
const SESSION = "__Host-perimeter_session";

describe("OIDC 登录", () => {
	test("完整流程：发现 → 授权 → 换令牌 → 会话 → CSRF 写入 → 登出", async () => {
		const provider = idp();
		const h = await site(provider);
		assert.deepEqual(await (await fetch(`${h.base}/auth/config`)).json(), { oidc: true });
		const b = browser(h);
		const location = await b.begin(`?return=${encodeURIComponent("#/task/abc")}`);
		assert.ok(location.startsWith(`${ISSUER}/authorize?`));
		assert.match(b.raw[0]!, /^__Host-tna_login=.*; Path=\/; Max-Age=300; HttpOnly; Secure; SameSite=Lax$/);
		assert.equal(await b.back(provider.approve(location)), "/#/task/abc");
		assert.match(b.raw.find((c) => c.startsWith(SESSION))!, /HttpOnly; Secure; SameSite=Strict$/);
		assert.equal(b.jar.has("__Host-tna_login"), false, "一次性 cookie 用完即清");

		const me = await (await b.me()).json() as { actor: string; csrfToken: string };
		assert.equal(me.actor, `${ISSUER}|alice`);
		const write = (headers: Record<string, string>) => b.get("/api/v1/me/focus", { method: "POST", headers: { "content-type": "application/json", ...headers }, body: JSON.stringify({ digestAt: [], timeZone: "UTC" }) });
		assert.equal((await write({ origin: ORIGIN })).status, 403, "没有 CSRF 令牌");
		assert.equal((await write({ origin: "https://evil.example", "x-csrf-token": me.csrfToken })).status, 403);
		assert.equal((await write({ origin: ORIGIN, "x-csrf-token": me.csrfToken })).status, 200);

		const sid = b.jar.get(SESSION)!;
		const out = await b.get("/api/v1/session", { method: "DELETE", headers: { origin: ORIGIN, "x-csrf-token": me.csrfToken } });
		const { logoutUrl } = await out.json() as { logoutUrl: string };
		assert.deepEqual([new URL(logoutUrl).origin, new URL(logoutUrl).searchParams.get("post_logout_redirect_uri")], [ISSUER, `${ORIGIN}/`]);
		assert.equal((await fetch(`${h.base}/api/v1/me`, { headers: { cookie: `${SESSION}=${sid}` } })).status, 401, "旧 cookie 已作废");
		assert.ok(!h.logs.join("\n").includes("id_token"));
	});

	test("没配 OIDC 时入口不存在", async () => {
		const h = await harness();
		open.push(h);
		assert.deepEqual(await (await fetch(`${h.base}/auth/config`)).json(), { oidc: false });
		assert.equal((await fetch(`${h.base}/auth/oidc/login`, { redirect: "manual" })).status, 404);
	});

	test("开放重定向：回跳目标只接受本站的界面路由", async () => {
		const provider = idp();
		const h = await site(provider);
		for (const evil of ["https://evil.example", "//evil.example", "/\\evil.example", "javascript:alert(1)", "#//x\r\nset-cookie: a=b", "#@evil.example"]) {
			const b = browser(h);
			const location = await b.begin(`?return=${encodeURIComponent(evil)}`);
			assert.equal(await b.back(provider.approve(location)), "/", evil);
		}
	});
});

describe("OIDC 攻击", () => {
	const failed = async (b: ReturnType<typeof browser>, url: URL, reason: string, note?: string) => {
		assert.equal(await b.back(url), `/?login=${reason}`, note);
		assert.equal(b.jar.has(SESSION), false, note);
		assert.equal((await b.me()).status, 401, note);
	};

	test("state 不符、缺失、重复，或没有本浏览器的 cookie", async () => {
		const provider = idp();
		const h = await site(provider);
		const cases: [string, (u: URL) => void, string][] = [
			["改过的 state", (u) => u.searchParams.set("state", "x"), "failed"], ["没有 state", (u) => u.searchParams.delete("state"), "failed"],
			["两个 state", (u) => u.searchParams.append("state", "x"), "failed"], ["两个 code", (u) => u.searchParams.append("code", "x"), "failed"],
		];
		for (const [note, spoil, reason] of cases) {
			const b = browser(h);
			const url = provider.approve(await b.begin());
			spoil(url);
			await failed(b, url, reason, note);
		}
		// 登录 CSRF：攻击者把自己登录到一半的回跳链接发给受害者
		const attacker = browser(h);
		const bait = provider.approve(await attacker.begin());
		await failed(browser(h), bait, "expired");
		const victim = browser(h);
		await victim.begin();
		await failed(victim, bait, "failed");
		assert.equal(provider.calls.filter((c) => c.endsWith("/token")).length, 0, "对不上就不该拿 code 去换");
	});

	test("code 注入：别人的 code 过不了 PKCE", async () => {
		const provider = idp();
		const h = await site(provider);
		const stolen = provider.approve(await browser(h).begin()).searchParams.get("code")!;
		const b = browser(h);
		const url = provider.approve(await b.begin());
		url.searchParams.set("code", stolen);
		await failed(b, url, "failed");
	});

	test("nonce 重放：把别次登录的 id_token 塞进来", async () => {
		const provider = idp();
		const h = await site(provider);
		provider.claims = (c) => ({ ...c, nonce: "上一次的" });
		const b = browser(h);
		await failed(b, provider.approve(await b.begin()), "failed");
		provider.claims = ({ nonce: _nonce, ...c }) => c;
		const c = browser(h);
		await failed(c, provider.approve(await c.begin()), "failed", "没有 nonce");
	});

	test("同一次回跳只能兑现一次；篡改过的登录 cookie 不认", async () => {
		const provider = idp();
		const h = await site(provider);
		const b = browser(h);
		const url = provider.approve(await b.begin());
		const tx = b.jar.get("__Host-tna_login")!;
		assert.equal(await b.back(url), "/");
		const replay = browser(h);
		replay.jar.set("__Host-tna_login", tx);
		await failed(replay, url, "expired");
		const forged = browser(h);
		const target = provider.approve(await forged.begin());
		const [body, mac] = forged.jar.get("__Host-tna_login")!.split(".");
		const inner = JSON.parse(Buffer.from(body!, "base64url").toString()) as object;
		forged.jar.set("__Host-tna_login", `${b64({ ...inner, back: "#/evil" })}.${mac}`);
		await failed(forged, target, "expired");
	});

	test("id_token 的签发者、受众、azp、算法与有效期", async () => {
		const provider = idp();
		const h = await site(provider);
		const past = Math.floor(Date.now() / 1000) - 600;
		const cases: [string, (c: Record<string, unknown>) => Record<string, unknown>][] = [
			["别家签发", (c) => ({ ...c, iss: "https://evil.example" })], ["发给别的应用", (c) => ({ ...c, aud: "other" })],
			["多受众没写 azp", (c) => ({ ...c, aud: [CLIENT, "other"] })], ["azp 是别人", (c) => ({ ...c, azp: "other" })], ["过期", (c) => ({ ...c, exp: past })],
		];
		for (const [note, spoil] of cases) {
			provider.claims = spoil;
			const b = browser(h);
			await failed(b, provider.approve(await b.begin()), "failed", note);
		}
		provider.claims = (c) => c;
		provider.alg = "none";
		const b = browser(h);
		await failed(b, provider.approve(await b.begin()), "failed", "alg=none");
	});

	test("回跳里的 iss 是另一家（mix-up）；用户拒绝；没有租户；IdP 不通", async () => {
		const provider = idp();
		const h = await site(provider);
		const mixed = browser(h);
		const url = provider.approve(await mixed.begin());
		url.searchParams.set("iss", "https://evil.example");
		await failed(mixed, url, "failed");
		const denied = browser(h);
		const no = provider.approve(await denied.begin());
		no.searchParams.delete("code");
		no.searchParams.set("error", "access_denied");
		no.searchParams.set("error_description", "<b>随便写</b>");
		await failed(denied, no, "denied");
		provider.groups = ["外人"];
		const homeless = browser(h);
		await failed(homeless, provider.approve(await homeless.begin()), "no_tenant");
		const dark = idp();
		dark.down = true;
		assert.equal(await browser(await site(dark)).begin(), "/?login=unavailable");
	});

	test("发现文档：issuer 不一致、端点不是 https、不支持 S256 都不用", async () => {
		for (const discovery of [{ issuer: "https://evil.example" }, { token_endpoint: "http://idp.example/token" }, { code_challenge_methods_supported: ["plain"] }]) {
			assert.equal(await browser(await site(idp({ discovery }))).begin(), "/?login=unavailable", JSON.stringify(discovery));
		}
		await assert.rejects(site(idp(), { redirectUri: "https://elsewhere.example/auth/oidc/callback" }), /allowedOrigins/);
		await assert.rejects(site(idp(), { redirectUri: `${ORIGIN}/other` }), /callback/);
	});
});

describe("OIDC 会话续期", () => {
	const signIn = async (provider: Idp, extra?: Partial<OidcConfig>) => {
		const b = browser(await site(provider, extra));
		assert.equal(await b.back(provider.approve(await b.begin())), "/");
		return b;
	};
	const wait = (ms: number) => new Promise((r) => setTimeout(r, ms));

	test("过期后凭 refresh token 接上，并发请求只换一次；组变了立刻失效", async () => {
		// 验签容忍 30 秒时差，所以 1 秒就过期的令牌仍能登录
		const provider = idp({ ttlSec: 1 });
		const b = await signIn(provider);
		await wait(1100);
		provider.slowMs = 50;
		const before = provider.calls.length;
		assert.deepEqual((await Promise.all([b.me(), b.me(), b.me()])).map((r) => r.status), [200, 200, 200]);
		assert.equal(provider.calls.length - before, 1);
		provider.groups = ["外人"];
		await wait(1100);
		assert.equal((await b.me()).status, 401);
		provider.groups = ["t1"];
		assert.equal((await b.me()).status, 401, "收回的会话不会自己活过来");
	});

	test("续期换成了另一个人：会话作废", async () => {
		const provider = idp({ ttlSec: 1 });
		const b = await signIn(provider);
		provider.subject = "mallory";
		await wait(1100);
		assert.equal((await b.me()).status, 401);
	});

	test("没有 refresh token 就活到 id_token 过期；续期不能越过绝对上限", async () => {
		const once = await signIn(idp({ ttlSec: 2, refresh: false }));
		assert.equal((await once.me()).status, 200);
		await wait(2100);
		assert.equal((await once.me()).status, 401);
		const capped = await signIn(idp(), { sessionMaxMs: 1500 });
		assert.equal((await capped.me()).status, 200);
		await wait(1600);
		assert.equal((await capped.me()).status, 401);
	});

	test("IdP 一时不通：没过期的会话照常用", async () => {
		const provider = idp({ ttlSec: 60 });
		const b = await signIn(provider);
		provider.down = true;
		assert.equal((await b.me()).status, 200);
	});
});
