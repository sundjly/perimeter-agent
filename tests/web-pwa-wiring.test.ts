import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { test } from "node:test";
import { join } from "node:path";
import { fileURLToPath } from "node:url";

/**
 * W10：PWA 接线与源码级守卫（风格同 web-h5-credentials.test.ts）。
 *
 * Service Worker 是页面里唯一能批量复制同源响应的组件：谁进了它的缓存，
 * 谁就能在离线时被原样回放。这里锁住三条底线 —— SW 代码不读凭据；
 * 只在白名单判定通过后才 respondWith；离线/安装接线不被顺手拆掉。
 */

const REPO = fileURLToPath(new URL("..", import.meta.url));

function read(path: string): string {
	return readFileSync(join(REPO, path), "utf8");
}

/** 剥离块注释与行注释后的代码文本（同 web-rich-queue 的做法） */
function code(source: string): string {
	return source.replace(/\/\*[\s\S]*?\*\//g, "").replace(/\/\/.*$/gm, "");
}

test("sw.js / sw-policy.js 代码不得读取凭据（bearer/token/csrf/cookie）", () => {
	for (const file of ["web/sw.js", "web/sw-policy.js"]) {
		// "set-cookie" 字面量是拒绝缓存的保护判定（isCacheableResponse），剔除后再扫；
		// 除此之外代码不得出现任何凭据标识符
		const source = code(read(file)).replace(/"set-cookie"/g, "");
		assert.ok(!/(bearer|token|csrf|cookie)/i.test(source), `${file} 代码引用了凭据标识符 —— 凭据只走 Cookie/WS 子协议，绝不进 SW`);
	}
	// 保护判定必须真实存在（剥掉它守护就反向了）
	assert.match(code(read("web/sw-policy.js")), /has\("set-cookie"\)/, "响应过滤必须检查 set-cookie");
	// sw.js 路由判定必须全部来自纯函数模块，不允许在 SW 里手写第二套判定
	const sw = read("web/sw.js");
	assert.match(sw, /import \{[^}]*routeFetch[^}]*\} from "\.\/sw-policy\.js"/, "sw.js 必须从 sw-policy.js import fetch 路由三分类");
	assert.match(sw, /const route = routeFetch\(req, origin\)/, "fetch 路由判定必须来自纯函数 routeFetch");
	assert.match(sw, /isCacheableResponse/, "响应过滤必须走 sw-policy.js");
	// 版本串摘要绑定在 sw.js 本体：bump 必改 SW 主脚本字节，浏览器更新检查必发现
	assert.match(sw, /const SHELL_CACHE = "perimeter-shell-[0-9a-f]{12}"/, "SHELL_CACHE 版本串必须是外壳内容摘要（sha256 前 12 位）");
});

test("sw.js 结构：整版快照 —— install 逐文件过滤、passthrough 早退、无逐文件后台更新、默认 waiting 生命周期", () => {
	const sw = read("web/sw.js");
	assert.match(sw, /addEventListener\("install"/, "install 预缓存外壳");
	// r1：不用 addAll —— 逐个 fetch 白名单（no-store 取最新），每个响应过过滤，失败删本轮缓存
	assert.match(sw, /for \(const path of SHELL_FILES\)/, "预缓存必须遍历固定白名单（不允许按需扩名单）");
	// r2：请求侧凭据边界 —— 无凭据拿不到会话 Cookie，redirect error 拿不到登录跳转页；
	// 浏览器会过滤真实网络响应的 set-cookie 头，headers.has 只拦合成响应（纵深）
	assert.match(sw, /fetch\(path, \{ cache: "no-store", credentials: "omit", redirect: "error" \}\)/, "预缓存请求必须无凭据且拒绝重定向");
	assert.equal(code(sw).match(/fetch\(req, \{ cache: "no-store", credentials: "omit", redirect: "error" \}\)/g)?.length ?? 0, 2, "缓存缺失的导航与资源两条网络路径都必须无凭据且拒绝重定向");
	assert.match(sw, /if \(!isCacheableResponse\(res\)\) throw/, "安装路径与运行期共用响应过滤（no-store/set-cookie/非200/redirected/非 basic 拒绝）");
	assert.match(sw, /if \(!existed\) await caches\.delete\(SHELL_CACHE\)/, "安装失败必须删除本轮新缓存（旧版本保留）");
	assert.ok(!code(sw).includes("addAll"), "禁止 addAll（绕过响应过滤）");
	// r2：默认 waiting 生命周期 —— 不 skipWaiting 不 claim（杜绝同一次加载中途换控制器）
	assert.ok(!/skipWaiting|clients\.claim/.test(code(sw)), "默认 waiting 生命周期：不得 skipWaiting / clients.claim（新版本等旧客户端全部关闭后再激活）");
	assert.match(sw, /addEventListener\("activate"/, "activate 清理旧版本缓存");
	assert.match(sw, /key !== SHELL_CACHE[\s\S]{0,120}caches\.delete\(key\)/, "新版本 activate 必须删除旧版本缓存");
	// passthrough 在一切 respondWith 之前早退；导航与资源两条 respondWith 路径都只按 routeFetch 结果分发
	assert.match(sw, /if \(route === "passthrough"\) return;/, "白名单外的请求必须在一切 respondWith 之前直接放行（不拦截）");
	assert.match(sw, /if \(route === "shell-nav"\)/, "外壳导航按 shell-nav 分发");
	assert.match(sw, /if \(route === "shell-asset"\)/, "白名单静态资源按 shell-asset 分发");
	assert.match(sw, /match\("\/index\.html"\)/, "导航永远回落固定外壳文件，不按请求 URL 键（查询串/凭据不进缓存）");
	// 整版快照：cache.put 全文件只允许出现在 install（fetch 路径零回写、零逐文件后台更新）
	assert.equal(code(sw).match(/cache\.put/g)?.length ?? 0, 1, "cache.put 只允许出现在 install（fetch 路径无回写、无后台更新）");
	assert.ok(!/\.waitUntil\(/.test(code(sw).split("addEventListener(\"fetch\"")[1] ?? ""), "fetch 处理器不得有后台任务（无逐文件后台更新）");
	// respondWith 只允许出现在导航回落与白名单静态资源两处（剥注释后计数）
	const respondWiths = code(sw).match(/respondWith/g)?.length ?? 0;
	assert.equal(respondWiths, 2, `respondWith 只允许两处（shell-nav + shell-asset），实际 ${respondWiths} 处`);
});

test("app.js 接线：SW 注册、离线状态与 online 立即重连、安装按钮", () => {
	const app = read("web/app.js");
	assert.match(app, /navigator\.serviceWorker\?\.register\("\/sw\.js", \{ type: "module" \}\)\.catch\(\(\) => \{\}\)/, "SW 注册必须带 type module（ES module SW）且失败静默");
	assert.match(app, /connectionStatus\(connected, reconnectAttempts, labels, online\)/, "状态栏文案必须携带联网状态");
	assert.match(app, /addEventListener\("offline", \(\) => \{ online = false; render\(state\); \}\)/, "断网立即置「离线」");
	assert.match(app, /addEventListener\("online"/, "online 事件接线");
	assert.match(app, /if \(reconnectTimer\) \{ clearTimeout\(reconnectTimer\); reconnectTimer = null; \}\n\tconnect\(\);/, "online 必须取消计划中的退避定时器并复用既有 connect()");
	assert.match(app, /reconnectTimer = setTimeout\(fireConnect, delay\)/, "退避重连必须走可取消的具名句柄");
	// 安装提示：手势触发 prompt()，standalone 已安装态不显示
	assert.match(app, /addEventListener\("beforeinstallprompt"/, "beforeinstallprompt 接线");
	assert.match(app, /event\.preventDefault\(\);\n\tif \(matchMedia\("\(display-mode: standalone\)"\)\.matches\) return;/, "已安装（standalone）不得显示安装按钮");
	assert.match(app, /deferredInstall\.prompt\(\)\.catch\(\(\) => \{\}\);/, "prompt() 必须由用户手势（onclick）触发");
	assert.match(app, /addEventListener\("appinstalled"/, "安装完成后隐藏按钮");
});

test("labels 提供「离线」文案；index.html 带 manifest / theme-color / iOS meta", () => {
	assert.match(read("web/labels.js"), /offline: "离线"/, "离线文案必须进 labels.js");
	const html = read("web/index.html");
	assert.match(html, /<link rel="manifest" href="\/manifest\.webmanifest" \/>/);
	const themeColors = html.match(/<meta name="theme-color" media="\(prefers-color-scheme: (dark|light)\)" content="[^"]+" \/>/g) ?? [];
	assert.equal(themeColors.length, 2, "theme-color 必须亮暗两套 media");
	assert.match(html, /name="theme-color" media="\(prefers-color-scheme: dark\)"/, "暗色 theme-color");
	assert.match(html, /name="theme-color" media="\(prefers-color-scheme: light\)"/, "亮色 theme-color");
	assert.match(html, /<link rel="apple-touch-icon" href="\/icon-192\.png" \/>/, "iOS 主屏图标");
	assert.match(html, /name="apple-mobile-web-app-capable" content="yes"/, "iOS 独立窗口");
	assert.match(html, /name="mobile-web-app-capable" content="yes"/, "Android 独立窗口");
	assert.match(html, /name="apple-mobile-web-app-status-bar-style"/, "iOS 状态栏样式");
	assert.match(html, /<button type="button" id="install" class="ghost small" hidden>安装<\/button>/, "安装按钮（默认隐藏）");
});
