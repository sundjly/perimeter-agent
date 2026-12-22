import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { readFileSync } from "node:fs";
import { test } from "node:test";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { SHELL_FILES, isCacheableResponse, routeFetch } from "../web/sw-policy.js";

/**
 * W10（修复轮 r1）：Service Worker 缓存策略纯函数 + fetch 路由三分类 + manifest 的行为级单测。
 *
 * 为什么这一层要有测试：SW 缓存是凭据外泄与陈旧外壳两类事故的共同源头。
 * 路由判定必须钉死 —— 白名单外任何请求（/auth/*、/livez、/readyz、API、任何其他查询参数、
 * 非 GET、Upgrade、跨源）一律 passthrough（sw.js 在一切 respondWith 之前早退，根本不拦截）；
 * 外壳导航只放行 "/" 与 "/index.html" 且查询串为空或仅含单个合法 session 参数；no-store
 * （指令名不区分大小写）、redirected、非 basic 的响应不进 Cache Storage；set-cookie 头对真实
 * 网络响应不可见（浏览器过滤），headers.has 只能拦合成响应，作纵深而非安全保证；SHELL_CACHE
 * 版本串与外壳内容摘要绑定，改外壳文件忘记 bump 即红。它们现在都成立，这组测试是防回归的。
 */

const REPO = fileURLToPath(new URL("..", import.meta.url));
const ORIGIN = "http://127.0.0.1:8787";

function req(url: string, init: { method?: string; upgrade?: string; mode?: string } = {}): { method: string; url: string; mode?: string; headers: Headers } {
	return { url: url.startsWith("http") ? url : ORIGIN + url, method: init.method ?? "GET", mode: init.mode, headers: new Headers(init.upgrade ? { upgrade: init.upgrade } : {}) };
}

// SHELL_CACHE 版本串在 sw.js 本体（r1 起摘要绑定）。sw.js 顶层只调 self.addEventListener，
// 先放最小 self 桩再 import 即可取到常量
(globalThis as Record<string, unknown>).self ??= { addEventListener() {}, location: { origin: "" }, skipWaiting: async () => {} };
const { SHELL_CACHE } = await import("../web/sw.js");

test("白名单静态外壳资源 → shell-asset", () => {
	for (const path of ["/", "/index.html", "/app.js", "/app.css", "/labels.js", "/ui-model.js", "/view-model.js", "/rich.js", "/pending-queue.js", "/sw-policy.js", "/manifest.webmanifest", "/icon.svg", "/icon-192.png", "/icon-512.png"]) {
		assert.equal(routeFetch(req(path), ORIGIN), "shell-asset", `${path} 在白名单内，必须是 shell-asset`);
		assert.ok(SHELL_FILES.includes(path), `${path} 必须在 SHELL_FILES 里`);
	}
});

test("外壳导航 → shell-nav：仅 / 与 /index.html，查询串为空或仅单个合法 session", () => {
	assert.equal(routeFetch(req("/", { mode: "navigate" }), ORIGIN), "shell-nav");
	assert.equal(routeFetch(req("/index.html", { mode: "navigate" }), ORIGIN), "shell-nav");
	assert.equal(routeFetch(req("/index.html?session=sess-abc", { mode: "navigate" }), ORIGIN), "shell-nav");
	// session 值与 server.ts SESSION_ID 同形：^[A-Za-z0-9_-]{1,64}$
	assert.equal(routeFetch(req("/?session=sess-abc", { mode: "navigate" }), ORIGIN), "shell-nav", "单个合法 session 参数的导航回落外壳（回落固定文件、不写缓存）");
	assert.equal(routeFetch(req(`/?session=${"a".repeat(64)}`, { mode: "navigate" }), ORIGIN), "shell-nav", "64 字符（上限）合法");
	assert.equal(routeFetch(req("/?lang=en", { mode: "navigate" }), ORIGIN), "shell-nav", "界面语言不影响离线打开");
	assert.equal(routeFetch(req("/?session=x&lang=zh", { mode: "navigate" }), ORIGIN), "shell-nav");
	assert.equal(routeFetch(req("/?lang=fr", { mode: "navigate" }), ORIGIN), "passthrough");
	assert.equal(routeFetch(req("/?lang=en&lang=zh", { mode: "navigate" }), ORIGIN), "passthrough");
	// 其余一切查询串一律 passthrough
	assert.equal(routeFetch(req(`/?session=${"a".repeat(65)}`, { mode: "navigate" }), ORIGIN), "passthrough", "超长 session 不放行");
	assert.equal(routeFetch(req("/?session=", { mode: "navigate" }), ORIGIN), "passthrough", "空值不放行");
	assert.equal(routeFetch(req("/?session=sess-abc!", { mode: "navigate" }), ORIGIN), "passthrough", "非法字符不放行");
	assert.equal(routeFetch(req("/?foo=1", { mode: "navigate" }), ORIGIN), "passthrough", "任何其他查询参数不放行");
	assert.equal(routeFetch(req("/?session=x&foo=1", { mode: "navigate" }), ORIGIN), "passthrough", "session 之外多一个参数即不放行");
	assert.equal(routeFetch(req("/?session=a&session=b", { mode: "navigate" }), ORIGIN), "passthrough", "重复 session 不放行");
	assert.equal(routeFetch(req("/?SESSION=x", { mode: "navigate" }), ORIGIN), "passthrough", "参数名大小写敏感");
});

test("passthrough：鉴权/探针/API/非GET/Upgrade/跨源/白名单外", () => {
	// 鉴权与探针：即使有人把它们塞进白名单，这两个断言也必须先 passthrough
	assert.equal(routeFetch(req("/auth/session"), ORIGIN), "passthrough");
	assert.equal(routeFetch(req("/auth/csrf"), ORIGIN), "passthrough");
	assert.equal(routeFetch(req("/livez"), ORIGIN), "passthrough");
	assert.equal(routeFetch(req("/readyz"), ORIGIN), "passthrough");
	assert.equal(routeFetch(req("/livez", { mode: "navigate" }), ORIGIN), "passthrough");
	// 白名单外的 API/其他路径（导航与非导航同判）
	assert.equal(routeFetch(req("/api/sessions"), ORIGIN), "passthrough");
	assert.equal(routeFetch(req("/api/sessions", { mode: "navigate" }), ORIGIN), "passthrough");
	assert.equal(routeFetch(req("/internal/git/registry"), ORIGIN), "passthrough");
	assert.equal(routeFetch(req("/nope.js", { mode: "navigate" }), ORIGIN), "passthrough");
	// 带查询串的非导航请求永不进缓存路径
	assert.equal(routeFetch(req("/app.js?v=2"), ORIGIN), "passthrough");
	// POST 导航与 WebSocket 升级
	assert.equal(routeFetch(req("/", { method: "POST", mode: "navigate" }), ORIGIN), "passthrough");
	assert.equal(routeFetch(req("/", { upgrade: "websocket", mode: "navigate" }), ORIGIN), "passthrough");
	assert.equal(routeFetch(req("/app.js", { method: "DELETE" }), ORIGIN), "passthrough");
	// 跨源与畸形 URL
	assert.equal(routeFetch(req("https://evil.example/app.js"), ORIGIN), "passthrough");
	assert.equal(routeFetch(req(`${ORIGIN}/`), "https://gw.example.com"), "passthrough");
	assert.equal(routeFetch(req("not-a-url"), ORIGIN), "passthrough");
});

test("不可缓存响应：no-store 任意大小写/带值、redirected、非 basic、set-cookie、非 200", () => {
	const res = (status: number, headers: Record<string, string> = {}, extra: { redirected?: boolean; type?: string } = {}): { status: number; redirected: boolean; type: string; headers: Headers } => ({ status, redirected: extra.redirected ?? false, type: extra.type ?? "basic", headers: new Headers(headers) });
	assert.equal(isCacheableResponse(res(200)), true);
	assert.equal(isCacheableResponse(res(200, { "cache-control": "public, max-age=60" })), true);
	// no-cache 是「回源校验」，响应本体仍可进 SW 缓存（sw.js/manifest 就带它）
	assert.equal(isCacheableResponse(res(200, { "cache-control": "no-cache" })), true);
	// 非 no-store 的相似名指令不算 no-store（指令名精确匹配，不是子串）
	assert.equal(isCacheableResponse(res(200, { "cache-control": "no-storage" })), true);
	// no-store 指令名不区分大小写，带值（no-store="x"）同样拒
	assert.equal(isCacheableResponse(res(200, { "cache-control": "no-store" })), false);
	assert.equal(isCacheableResponse(res(200, { "cache-control": "private, no-store" })), false);
	assert.equal(isCacheableResponse(res(200, { "cache-control": "No-Store" })), false);
	assert.equal(isCacheableResponse(res(200, { "cache-control": "private, NO-STORE" })), false);
	assert.equal(isCacheableResponse(res(200, { "cache-control": "no-store=\"x\"" })), false);
	// redirected / 非 basic（opaque、opaqueredirect、cors）一律拒 —— 外壳只收同源 basic 非重定向响应
	assert.equal(isCacheableResponse(res(200, {}, { redirected: true })), false);
	assert.equal(isCacheableResponse(res(200, {}, { type: "opaque" })), false);
	assert.equal(isCacheableResponse(res(200, {}, { type: "opaqueredirect" })), false);
	assert.equal(isCacheableResponse(res(200, {}, { type: "cors" })), false);
	// set-cookie：浏览器把该头列为禁止暴露，basic 网络响应里 headers.has 恒 false ——
	// 此判定只拦合成响应（纵深），真实凭据边界在请求侧 credentials:"omit" + redirect:"error"
	assert.equal(isCacheableResponse(res(200, { "set-cookie": "__Host-perimeter_session=x; Secure" })), false);
	assert.equal(isCacheableResponse(res(304)), false);
	assert.equal(isCacheableResponse(res(404)), false);
	assert.equal(isCacheableResponse(res(500)), false);
});

test("SHELL_CACHE 版本串与外壳内容 sha256 绑定：改外壳文件忘记 bump 即红", () => {
	assert.match(SHELL_CACHE, /^perimeter-shell-[0-9a-f]{12}$/, "缓存名必须带内容摘要版本串");
	const hash = createHash("sha256");
	// 持有常量的 sw.js 不在 SHELL_FILES；"/" 与 "/index.html" 同文件只计一次
	const files = [...new Set(SHELL_FILES.map((p) => (p === "/" ? "/index.html" : p)))];
	for (const path of files) hash.update(readFileSync(join(REPO, "web", path)));
	assert.equal(
		SHELL_CACHE.slice("perimeter-shell-".length),
		hash.digest("hex").slice(0, 12),
		"版本串必须等于 SHELL_FILES 全部文件内容的 sha256 前 12 位 —— 改任何外壳文件必须重算 sw.js 的版本串",
	);
});

test("白名单形状合法", () => {
	assert.ok(SHELL_FILES.length >= 10);
	assert.ok(new Set(SHELL_FILES).size === SHELL_FILES.length, "白名单不得有重复条目");
	for (const path of SHELL_FILES) {
		assert.ok(path.startsWith("/") && !path.startsWith("//"), `${path} 必须是同源绝对路径`);
		assert.ok(!path.includes("?"), `${path} 不得带查询串`);
		assert.ok(!/(bearer|token|csrf|session=)/i.test(path), `${path} 不得携带凭据形态的段`);
		assert.ok(!path.startsWith("/auth/") && path !== "/livez" && path !== "/readyz", `${path} 不得是鉴权/探针路径`);
	}
});

test("manifest 行为级：start_url 根路径、standalone、图标覆盖 192/512 与 any+maskable", () => {
	const file = join(REPO, "web/manifest.webmanifest");
	const text = readFileSync(file, "utf8");
	const manifest = JSON.parse(text) as {
		name: string; short_name: string; start_url: string; scope: string; display: string;
		theme_color: string; background_color: string;
		icons: { src: string; sizes: string; type: string; purpose: string }[];
	};
	// start_url 只能是 "/"：manifest 是公开静态文件，带 session/token 即是凭据外泄
	assert.equal(manifest.start_url, "/");
	assert.equal(manifest.scope, "/");
	assert.equal(manifest.display, "standalone");
	assert.ok(manifest.name.length > 0 && manifest.short_name.length > 0);
	assert.match(manifest.theme_color, /^#[0-9a-fA-F]{6}$/);
	assert.match(manifest.background_color, /^#[0-9a-fA-F]{6}$/);
	assert.ok(!/(bearer|token|csrf|cookie|session=)/i.test(text), "manifest 不得出现任何凭据形态字样");
	const sizes = manifest.icons.map((icon) => icon.sizes);
	const purposes = manifest.icons.flatMap((icon) => icon.purpose.split(" "));
	assert.ok(sizes.includes("192x192"), "至少 192 图标");
	assert.ok(sizes.includes("512x512"), "至少 512 图标");
	assert.ok(purposes.includes("any"), "至少一个 any 用途");
	assert.ok(purposes.includes("maskable"), "至少一个 maskable 用途");
	for (const icon of manifest.icons) {
		assert.ok(icon.src.startsWith("/") && !icon.src.includes("?"), "图标必须是同源路径");
		assert.ok(icon.type === "image/png" || icon.type === "image/svg+xml");
	}
});
