import assert from "node:assert/strict";
import { createHmac, randomBytes } from "node:crypto";
import { createServer } from "node:http";
import { mkdtempSync, readFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { after, test } from "node:test";
import { fileURLToPath } from "node:url";
import { WebSocket } from "ws";
import { csrfTokenOk, issueCsrfToken } from "../src/gateway/auth.ts";
import { DockerBackend } from "../src/gateway/execution-backend.ts";
import { Gateway } from "../src/gateway/server.ts";

/**
 * W4：浏览器会话显式 CSRF 防护（signed double-submit，SameSite+Origin 之外的第二道）。
 *
 * 面：/auth/csrf 签发、/auth/logout 校验、WS cookie 握手（Sec-WebSocket-Protocol 携带）。
 * 负面验证必须真实打服务端路径：缺失 / 错误 / 他会话令牌 / 跨 Origin 均拒；正确令牌过；
 * Bearer 与 demo query-token 路径不受影响。
 */

const REPO = fileURLToPath(new URL("..", import.meta.url));
// production 构造期强制容器隔离后端（与 s1 撤权测试同一镜像约定，握手测试不真拉起容器）
const prodBackend = new DockerBackend({ image: "perimeter-sandbox:test", repoRoot: REPO, network: "none" });

const cleanups: (() => Promise<void> | void)[] = [];
after(async () => {
	for (const c of cleanups) await c();
});

async function startDemoGateway(dir: string): Promise<{ gw: Gateway; port: number }> {
	const gw = new Gateway({
		mode: "demo", port: 0, host: "127.0.0.1", token: "demo-csrf-token",
		policyFile: join(REPO, "config/policy.yaml"), auditFile: join(dir, "audit.jsonl"),
		workspaceRoot: join(dir, "workspaces"), stateRoot: join(dir, "state"), webRoot: join(REPO, "web"),
		model: { baseUrl: "http://127.0.0.1:1/v1", token: "bootstrap-only", model: "m" },
	});
	const port = await gw.listen();
	cleanups.push(() => gw.close());
	return { gw, port };
}

/** demo 会话：静态 token + Origin + 自报 actor 换会话 Cookie */
async function demoSession(port: number, token: string, actor: string): Promise<string> {
	const res = await fetch(`http://127.0.0.1:${port}/auth/session`, {
		method: "POST",
		headers: { host: `127.0.0.1:${port}`, origin: `http://127.0.0.1:${port}`, authorization: `Bearer ${token}`, "x-demo-actor": actor },
	});
	assert.equal(res.status, 204, "换取会话 Cookie 必须 204");
	return (res.headers.get("set-cookie") ?? "").split(";")[0]!;
}

async function fetchCsrf(port: number, cookie: string): Promise<{ status: number; csrf?: string; cacheControl?: string | null }> {
	const res = await fetch(`http://127.0.0.1:${port}/auth/csrf`, { headers: { host: `127.0.0.1:${port}`, cookie } });
	if (!res.ok) return { status: res.status, cacheControl: res.headers.get("cache-control") };
	const body = (await res.json()) as { csrf?: string };
	return { status: res.status, csrf: body.csrf, cacheControl: res.headers.get("cache-control") };
}

/** WS 握手结果：打开返回 "open"，被拒返回 HTTP 状态码 */
function wsHandshake(port: number, opts: { cookie?: string; origin?: string; protocol?: string }): Promise<"open" | number> {
	return new Promise((resolve) => {
		const headers: Record<string, string> = { Host: `127.0.0.1:${port}` };
		if (opts.cookie) headers.Cookie = opts.cookie;
		if (opts.origin) headers.Origin = opts.origin;
		const ws = new WebSocket(`ws://127.0.0.1:${port}/`, opts.protocol ? [opts.protocol] : [], { headers });
		ws.on("open", () => { ws.close(); resolve("open"); });
		ws.on("error", () => resolve(401));
		ws.on("unexpected-response", (_req, res) => resolve(res.statusCode ?? 0));
	});
}

test("W4 纯函数：令牌与会话绑定、常量时间比较、拒绝畸形输入", () => {
	const key = randomBytes(32);
	const t1 = issueCsrfToken(key, "sid-a");
	const t2 = issueCsrfToken(key, "sid-b");
	assert.notEqual(t1, t2, "不同会话令牌必须不同");
	assert.equal(issueCsrfToken(key, "sid-a"), t1, "同会话同密钥令牌确定（无状态校验）");
	assert.equal(issueCsrfToken(randomBytes(32), "sid-a") === t1, false, "换密钥令牌必须变（进程重启轮换语义）");
	assert.equal(csrfTokenOk(key, "sid-a", t1), true);
	assert.equal(csrfTokenOk(key, "sid-b", t1), false, "他会话令牌必须拒");
	assert.equal(csrfTokenOk(key, "sid-a", t1.slice(0, -1) + (t1.endsWith("A") ? "B" : "A")), false, "单字符差异必须拒");
	assert.equal(csrfTokenOk(key, "sid-a", undefined), false, "缺失令牌必须拒");
	assert.equal(csrfTokenOk(key, "sid-a", ""), false, "空令牌必须拒");
	assert.equal(csrfTokenOk(key, "sid-a", `${t1}.${t1}`), false, "超长畸形令牌必须拒（长度不等短路，不进比较）");
	// HMAC 求值口径钉子：独立按同一公式重算必须一致
	const expect = createHmac("sha256", key).update(`perimeter-csrf:sid-a`).digest("base64url");
	assert.equal(t1, expect, "令牌必须是 HMAC-SHA256(csrfSecret, 'perimeter-csrf:'+sid)");
});

test("W4 /auth/csrf：有效会话签发、无会话/吊销拒绝、方法约束", async () => {
	const dir = mkdtempSync(join(tmpdir(), "csrf-issue-"));
	const { gw, port } = await startDemoGateway(dir);

	// 无 Cookie → 401；坏 sid → 401
	assert.equal((await fetchCsrf(port, "")).status, 401);
	assert.equal((await fetchCsrf(port, "__Host-perimeter_session=not-a-real-sid")).status, 401);

	const cookie = await demoSession(port, "demo-csrf-token", "alice@local");
	const ok = await fetchCsrf(port, cookie);
	assert.equal(ok.status, 200);
	assert.match(ok.csrf ?? "", /^[A-Za-z0-9_-]{43}$/, "令牌必须是 32 字节 HMAC 的 base64url");
	assert.match(ok.cacheControl ?? "", /no-store/, "令牌响应必须 no-store");
	assert.equal((await fetchCsrf(port, cookie))?.csrf, ok.csrf, "同会话重复签发同值（无状态）");

	// 其他方法拒绝（405）
	const post = await fetch(`http://127.0.0.1:${port}/auth/csrf`, { method: "POST", headers: { host: `127.0.0.1:${port}`, cookie } });
	assert.equal(post.status, 405);
	await gw.close();
});

test("W4 WS cookie 握手：缺失/错误/他会话令牌均拒，正确令牌过，跨 Origin 拒", async () => {
	const dir = mkdtempSync(join(tmpdir(), "csrf-ws-"));
	const { gw, port } = await startDemoGateway(dir);
	const aliceCookie = await demoSession(port, "demo-csrf-token", "alice@local");
	const bobCookie = await demoSession(port, "demo-csrf-token", "bob@local");
	const aliceCsrf = (await fetchCsrf(port, aliceCookie)).csrf!;
	const bobCsrf = (await fetchCsrf(port, bobCookie)).csrf!;
	const sameOrigin = `http://127.0.0.1:${port}`;

	// 负面：缺失 / 错误 / 他会话令牌 / 跨 Origin
	assert.equal(await wsHandshake(port, { cookie: aliceCookie }), 401, "缺令牌必须 401");
	assert.equal(await wsHandshake(port, { cookie: aliceCookie, protocol: "A".repeat(43) }), 401, "错误令牌必须 401");
	assert.equal(await wsHandshake(port, { cookie: aliceCookie, protocol: bobCsrf }), 401, "他会话令牌必须 401");
	assert.equal(await wsHandshake(port, { cookie: aliceCookie, origin: "http://evil.site", protocol: aliceCsrf }), 403, "跨 Origin 必须 403（Origin 白名单仍在 CSRF 之前）");

	// 正面：正确令牌 + 同源 Origin 打开
	assert.equal(await wsHandshake(port, { cookie: aliceCookie, origin: sameOrigin, protocol: aliceCsrf }), "open", "正确令牌必须过");
	assert.equal(await wsHandshake(port, { cookie: bobCookie, origin: sameOrigin, protocol: bobCsrf }), "open", "另一会话自己的令牌也过");

	// demo 共享 token query 路径不受影响（无 cookie 无令牌也开）
	const wsQuery = await new Promise<"open" | number>((resolve) => {
		const ws = new WebSocket(`ws://127.0.0.1:${port}/?token=demo-csrf-token`, { headers: { Host: `127.0.0.1:${port}` } });
		ws.on("open", () => { ws.close(); resolve("open"); });
		ws.on("error", () => resolve(401));
		ws.on("unexpected-response", (_req, res) => resolve(res.statusCode ?? 0));
	});
	assert.equal(wsQuery, "open", "demo query-token 路径不做 CSRF，行为保持");
	await gw.close();
});

test("W4 production：cookie 握手同规则，/auth/logout 全面负面验证，Bearer 路径零影响", async () => {
	const dir = mkdtempSync(join(tmpdir(), "csrf-prod-"));
	const auth = {
		authenticate: async (token: string) => {
			const sub = token === "bearer-alice" ? "alice" : token === "bearer-bob" ? "bob" : undefined;
			if (!sub) throw new Error("unauthorized");
			return { id: `corp|${sub}`, issuer: "corp", subject: sub, expiresAt: Date.now() + 3600_000, groups: ["dev"] };
		},
	};
	let port = 0;
	const probe = createServer();
	await new Promise<void>((r) => probe.listen(0, "127.0.0.1", r));
	port = (probe.address() as { port: number }).port;
	await new Promise<void>((r) => probe.close(() => r()));
	const gw = new Gateway({
		mode: "production", backend: prodBackend, port, host: "127.0.0.1", auth,
		allowedHosts: [`127.0.0.1:${port}`], allowedOrigins: ["https://console.corp.local"],
		policyFile: join(REPO, "config/policy.yaml"), auditFile: join(dir, "audit.jsonl"),
		workspaceRoot: join(dir, "ws"), webRoot: join(REPO, "web"),
		resolveScope: () => ({ repo: "r", team: "t" }),
	});
	const listening = await gw.listen();
	cleanups.push(() => gw.close());
	const sessionOf = async (bearer: string) => {
		const res = await fetch(`http://127.0.0.1:${listening}/auth/session`, {
			method: "POST",
			headers: { Host: `127.0.0.1:${listening}`, Origin: "https://console.corp.local", Authorization: `Bearer ${bearer}` },
		});
		assert.equal(res.status, 204);
		return (res.headers.get("set-cookie") ?? "").split(";")[0]!;
	};
	const aliceCookie = await sessionOf("bearer-alice");
	const bobCookie = await sessionOf("bearer-bob");
	const aliceCsrf = (await fetchCsrf(listening, aliceCookie)).csrf!;
	const bobCsrf = (await fetchCsrf(listening, bobCookie)).csrf!;

	// cookie 握手：缺失/错误令牌拒，正确令牌过
	assert.equal(await wsHandshake(listening, { cookie: aliceCookie, origin: "https://console.corp.local" }), 401, "production cookie 缺令牌必须 401");
	assert.equal(await wsHandshake(listening, { cookie: aliceCookie, origin: "https://console.corp.local", protocol: "C".repeat(43) }), 401, "错误令牌必须 401");
	assert.equal(await wsHandshake(listening, { cookie: aliceCookie, origin: "https://console.corp.local", protocol: aliceCsrf }), "open", "正确令牌必须过");

	// logout 负面：缺失 / 错误 / 他会话令牌 / 跨 Origin 均 403，且不改变会话状态
	const post = (cookie?: string, token?: string, origin?: string) => {
		const headers: Record<string, string> = { Host: `127.0.0.1:${listening}`, origin: origin ?? "https://console.corp.local" };
		if (cookie) headers.Cookie = cookie;
		if (token) headers["x-perimeter-csrf"] = token;
		return fetch(`http://127.0.0.1:${listening}/auth/logout`, { method: "POST", headers });
	};
	assert.equal((await post(aliceCookie)).status, 403, "缺令牌必须 403");
	assert.equal((await post(aliceCookie, "D".repeat(43))).status, 403, "错误令牌必须 403");
	assert.equal((await post(aliceCookie, bobCsrf)).status, 403, "他会话令牌必须 403");
	assert.equal((await post(aliceCookie, aliceCsrf, "https://evil.site")).status, 403, "跨 Origin 必须 403（Origin 白名单仍在）");
	assert.equal((await fetchCsrf(listening, aliceCookie)).status, 200, "被拒的 logout 不应销毁会话");

	// 正面：正确令牌登出 204 + 清 cookie；此后旧 cookie 无法取令牌、无法握手
	const out = await post(aliceCookie, aliceCsrf);
	assert.equal(out.status, 204, "正确令牌必须 204");
	assert.match(out.headers.get("set-cookie") ?? "", /Max-Age=0/, "logout 必须清除 cookie");
	assert.equal((await fetchCsrf(listening, aliceCookie)).status, 401, "已登出会话无法再取令牌");
	assert.equal(await wsHandshake(listening, { cookie: aliceCookie, origin: "https://console.corp.local", protocol: aliceCsrf }), 401, "已登出会话握手拒绝");
	assert.equal((await fetchCsrf(listening, bobCookie)).status, 200, "Bob 会话不受影响");
	// 从未有过 cookie 的 logout 保持幂等 204（CSRF 只约束存在会话的请求）
	assert.equal((await post(undefined, undefined)).status, 204, "无 cookie 登出保持幂等 204");

	// Bearer 路径：无 CSRF 子协议也必须开（CLI 契约不受影响）
	const bearerOpen = await new Promise<"open" | number>((resolve) => {
		const ws = new WebSocket(`ws://127.0.0.1:${listening}/`, [], {
			headers: { Host: `127.0.0.1:${listening}`, Origin: "https://console.corp.local", Authorization: "Bearer bearer-alice" },
		});
		ws.on("open", () => { ws.close(); resolve("open"); });
		ws.on("error", () => resolve(401));
		ws.on("unexpected-response", (_req, res) => resolve(res.statusCode ?? 0));
	});
	assert.equal(bearerOpen, "open", "Bearer WS 不依赖 cookie，无 CSRF 也必须放行");
});

test("W4 web/app.js 源码级防回归：令牌自动获取并经子协议携带，绝不进 URL", () => {
	const code = readFileSync(join(REPO, "web/app.js"), "utf8");
	assert.ok(code.includes('fetch("/auth/csrf")'), "app.js 必须自动获取 CSRF 令牌");
	assert.match(code, /new WebSocket\([^)]*csrfToken/, "WS 必须以子协议携带令牌");
	assert.ok(!code.includes("query.set(\"csrf\""), "令牌严禁写进 WS URL query");
});
