/** W10 修复轮 r1：Service Worker 缓存策略纯函数（无 DOM、无 Cache API 依赖），node --test 直接单测。
 * sw.js（ES module service worker）import 这些函数；fetch 处理器只按 routeFetch 的三分类分发，
 * 白名单外的一切在任何 respondWith 之前早退、根本不拦截。
 * 铁律：只缓存同源静态外壳固定白名单；/auth/*、/livez、/readyz、任何 API、WebSocket 升级、
 * 非白名单查询参数、非 GET、跨源一律不缓存也不拦截；no-store（指令名不区分大小写）、
 * redirected、非 basic 的响应一律不缓存。set-cookie 头属浏览器禁止暴露的响应头，对真实
 * 网络响应不可见：headers.has("set-cookie") 只能拦合成响应，仅作纵深，不是安全保证 ——
 * 真正的凭据边界在请求侧（credentials:"omit" + redirect:"error"，见 sw.js：无凭据请求
 * Gateway 不签发会话 Cookie，也拿不到登录跳转页）。凭据绝不能落进 Cache Storage。
 * 本模块与 sw.js 都不读取任何凭据（bearer/token/csrf/cookie），凭据只在 Cookie 与
 * WS 子协议里流动，页面外壳本身不含会话数据。 */

/** 同源静态外壳固定白名单（路径以 "/" 开头，与 start_url="/" 同 scope；不含查询串、
 * 不含凭据）。CACHE 只装这些文件；sw.js 自己由浏览器按更新协议拉取，不进缓存。
 * 改任何外壳文件后必须重算 sw.js 里 SHELL_CACHE 的版本串（sha256 摘要绑定，测试钉死） */
export const SHELL_FILES = [
	"/",
	"/index.html",
	"/app.js",
	"/app.css",
	"/labels.js",
	"/ui-model.js",
	"/view-model.js",
	"/rich.js",
	"/pending-queue.js",
	"/sw-policy.js",
	"/manifest.webmanifest",
	"/icon.svg",
	"/icon-192.png",
	"/icon-512.png",
];

/** 响应是否可缓存：仅 200 的 basic、非 redirected 响应，且 cache-control 不含 no-store、
 * 无 set-cookie。其余（304/404/重定向/opaque/opaqueredirect/no-store/set-cookie）一律不进缓存。
 * no-store 按逗号拆分指令名不区分大小写匹配（No-Store、private, NO-STORE、no-store="x" 均拒）。
 * 注意：浏览器把 set-cookie 列为禁止暴露的响应头，basic 响应的 headers.has("set-cookie")
 * 对真实网络响应恒 false —— 此判定只拦合成响应，作纵深，不是安全保证；真实边界在请求侧
 * （sw.js 的 credentials:"omit" + redirect:"error"），部署约束：反代不得对 web 静态路径注入
 * Set-Cookie。install 预缓存与运行期写入共用这一个过滤，杜绝 no-store 响应经任何路径进
 * Cache Storage */
export function isCacheableResponse(res) {
	if (res.status !== 200) return false;
	if (res.headers?.has("set-cookie")) return false;
	const cacheControl = res.headers?.get("cache-control") ?? "";
	for (const directive of cacheControl.split(",")) {
		if (directive.split("=")[0].trim().toLowerCase() === "no-store") return false;
	}
	if (res.redirected === true || res.type !== "basic") return false;
	return true;
}

/** fetch 路由三分类（sw.js 只按结果分发；判定先于一切 respondWith）：
 * - "shell-nav"：外壳导航 —— 同源、GET、无 Upgrade、pathname 为 "/" 或 "/index.html"、
 *   查询串为空或只含 session（与 server.ts SESSION_ID 同形）和 lang（zh / en）（都不是凭据，
 *   回落永远返回固定外壳文件且不写缓存）；
 * - "shell-asset"：白名单静态资源 —— 同源、GET、无 Upgrade、无查询串、SHELL_FILES 内；
 * - "passthrough"：其余一切（任何其他查询参数、/api/*、/auth/*、探针、POST 导航、跨源）——
 *   调用方必须直接 return，不 respondWith、不缓存、不触碰响应。 */
export function routeFetch(req, origin) {
	let url;
	try { url = new URL(req.url); } catch { return "passthrough"; }
	if (url.origin !== origin) return "passthrough";
	if (req.method !== "GET") return "passthrough";
	if (req.headers?.get("upgrade")) return "passthrough";
	// 探针与鉴权显式排除（即使有人把它们塞进白名单也先 passthrough，绝不拦截）
	if (url.pathname === "/livez" || url.pathname === "/readyz") return "passthrough";
	if (url.pathname.startsWith("/auth/")) return "passthrough";
	if (req.mode === "navigate") {
		if (url.pathname !== "/" && url.pathname !== "/index.html") return "passthrough";
		return shellNavSearch(url.search) ? "shell-nav" : "passthrough";
	}
	if (!url.search && SHELL_FILES.includes(url.pathname)) return "shell-asset";
	return "passthrough";
}

/** 外壳导航的查询串判定：空，或只含 session（值匹配 SESSION_ID 同形，server.ts 同款
 * ^[A-Za-z0-9_-]{1,64}$）与 lang（zh / en，界面语言），各至多一次。重复的参数与其他参数
 * 一律 false —— 出 fetch 路由走默认浏览器路径 */
const NAV_PARAMS = { session: /^[A-Za-z0-9_-]{1,64}$/, lang: /^(?:zh|en)$/ };
function shellNavSearch(search) {
	if (!search) return true;
	const entries = [...new URLSearchParams(search)];
	return new Set(entries.map(([key]) => key)).size === entries.length
		&& entries.every(([key, value]) => Object.hasOwn(NAV_PARAMS, key) && NAV_PARAMS[key].test(value));
}
