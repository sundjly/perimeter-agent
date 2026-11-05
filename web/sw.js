// W10：Service Worker —— 只做离线外壳（可安装 PWA 的静态资源层）。修复轮 r1 起为整版原子快照。
// 铁律：只缓存同源静态外壳固定白名单（web/sw-policy.js SHELL_FILES）；/auth/*、/livez、/readyz、
// 任何 API、WebSocket 升级、非白名单查询参数、非 GET、跨源一律不缓存也不拦截（fetch 路由经
// sw-policy.js 纯函数 routeFetch 三分类，passthrough 在一切 respondWith 之前早退）；no-store、
// redirected、非 basic、set-cookie（仅合成响应可见，纵深）的响应一律不进缓存（install 预缓存
// 与运行期共用过滤）。
// 整版快照：外壳只由 install 整体写入（任一文件不合格 → 删本轮缓存、安装失败、旧版本保留），
// fetch 一律 cache-first、缺失走网络不回写。默认 waiting 生命周期（不 skipWaiting 不 claim）：
// 页面从加载起控制器固定不变，其 HTML 与模块全部来自同一版本缓存；新版本装完只进 waiting，
// 受旧控制器控制的页面全部关闭后才激活并删旧缓存 —— 激活时已无页面可读旧缓存。首次安装的
// 页面不受控（无 controller，请求不经 SW、全部直连网络），下次导航才受控。
// 预缓存与缓存缺失的网络请求一律 credentials:"omit" + redirect:"error"，且只收 basic 非
// redirected 响应 —— 无凭据请求 Gateway 不签发会话 Cookie，也拿不到登录跳转页。
// 凭据（bearer/token/csrf/cookie）永不进 SW 或 Cache Storage —— 本文件不读取任何凭据，
// 外壳本身也不含会话数据。
import { SHELL_FILES, isCacheableResponse, routeFetch } from "./sw-policy.js";

// 外壳缓存名：版本串 = SHELL_FILES 全部文件内容的 sha256 前 12 位（tests/web-pwa-policy.test.ts
// 计算摘要比对，改外壳文件忘记 bump 即红）。放本文件本体而非 sw-policy.js：bump 必改 SW 主脚本
// 字节，浏览器更新检查（主脚本比对）必发现新版本，不依赖对 import 模块的更新检查行为。
// 导出仅为供 node --test 计算摘要比对（web/sw.d.ts）；浏览器不消费 SW 的导出
export const SHELL_CACHE = "perimeter-shell-7bb3c60b6892";

// 安装：预缓存外壳白名单。不用 addAll —— 逐个 fetch（cache:"no-store" 绕 HTTP 缓存取最新；
// credentials:"omit" + redirect:"error"：无凭据拿不到会话 Cookie 与登录跳转页），每个响应过
// isCacheableResponse；任一不合格/失败 → 删本轮缓存并让 install 失败（旧版本缓存名字不同故
// 完整保留；同名重装失败时旧缓存本就完整，也不删）。不会出现半个外壳的缓存。
// 不 skipWaiting：装完只进 waiting，等受旧控制器控制的页面全部关闭后再激活（等待期旧控制器
// 继续整版服务旧缓存，杜绝同一次加载中途换版本）
self.addEventListener("install", (event) => {
	event.waitUntil((async () => {
		const existed = await caches.has(SHELL_CACHE);
		const cache = await caches.open(SHELL_CACHE);
		try {
			for (const path of SHELL_FILES) {
				const res = await fetch(path, { cache: "no-store", credentials: "omit", redirect: "error" });
				if (!isCacheableResponse(res)) throw new Error(`预缓存响应不可缓存：${path}`);
				await cache.put(path, res);
			}
		} catch (err) {
			if (!existed) await caches.delete(SHELL_CACHE);
			throw err;
		}
	})());
});

// 激活：清理旧版本缓存（版本串变化即新缓存名，旧名全部删除）。默认生命周期走到这一步时
// 受旧控制器控制的页面已全部关闭，无页面需要接管，不 clients.claim（首次安装激活后的首个
// 页面同样不受控，下次导航才受控 —— 如实记录）
self.addEventListener("activate", (event) => {
	event.waitUntil((async () => {
		for (const key of await caches.keys()) {
			if (key !== SHELL_CACHE) await caches.delete(key);
		}
	})());
});

self.addEventListener("fetch", (event) => {
	const req = event.request;
	const origin = self.location.origin;
	const route = routeFetch(req, origin);
	// passthrough：白名单外一切（任何其他查询参数、/api/*、/auth/*、探针、POST 导航、跨源）
	// 在任何 respondWith 之前早退 —— 不拦截不缓存不触碰响应，默认浏览器路径
	if (route === "passthrough") return;
	// 外壳导航：整版快照 cache-first，永远回落固定 /index.html（不按请求 URL 键 —— 带查询串
	// 的导航如 /?session=… 的 URL 永不进缓存，回落文件也不含任何会话数据）；缺失走网络且不写
	// 缓存（只在缓存被逐出等异常场景发生：正常时序下页面受控时本版本缓存必在 —— 旧缓存只由
	// 新版本 activate 删除，而那要求本页面已关闭）。在线时导航拿到的是已安装版本，新 HTML
	// 随新 SW 版本激活后的导航到达 —— 这是整版快照换取同版本一致性的已知行为
	if (route === "shell-nav") {
		event.respondWith((async () => {
			const shell = await (await caches.open(SHELL_CACHE)).match("/index.html");
			if (shell) return shell;
			try {
				return await fetch(req, { cache: "no-store", credentials: "omit", redirect: "error" });
			} catch {
				return Response.error();
			}
		})());
		return;
	}
	// 白名单静态资源：整版快照 cache-first（无逐文件后台更新 —— 杜绝跨版本模块混用）；
	// 缓存缺失走网络且不回写（更新只经新 SW 版本激活）
	if (route === "shell-asset") {
		event.respondWith((async () => {
			const cached = await (await caches.open(SHELL_CACHE)).match(req);
			if (cached) return cached;
			try {
				return await fetch(req, { cache: "no-store", credentials: "omit", redirect: "error" });
			} catch {
				return Response.error();
			}
		})());
		return;
	}
});
