import assert from "node:assert/strict";
import { mkdtempSync, readFileSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { test } from "node:test";
import { join } from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";
import { SHELL_FILES } from "../web/sw-policy.js";

/**
 * W10（修复轮 r1/r2）：驱动真实 web/sw.js 的事件处理器（假 self/caches/fetch，记录 respondWith
 * 与缓存写入次数）——纯函数测试覆盖不到执行路径：
 * - passthrough 类请求 respondWith 零调用（导航白名单在一切 respondWith 之前早退）；
 * - install 逐文件过滤（no-store 任意大小写 / set-cookie / 非 200 / redirected / 非 basic →
 *   零写入且 install 失败、旧版本保留）+ 请求侧无凭据（credentials omit + redirect error）；
 * - 整版快照：cache-first 无逐文件后台更新、无回写；新版本 install 中途失败不产生混合版本；
 * - 默认 waiting 生命周期（r2）：安装完成不 skipWaiting、activate 不 claim；成功升级的交错
 *   场景 —— v2 装完进 waiting、旧控制器后续请求仍整版返回 v1（v2 用「删掉 v1 app.js 依赖的
 *   导出」类不兼容变化做数据）。
 */

const REPO = fileURLToPath(new URL("..", import.meta.url));
const ORIGIN = "http://127.0.0.1:8787";

type Handler = (event: any) => any;
type FetchImpl = (input: any, init?: any) => Promise<Response>;

/** 处理器注册表跨测试共享：sw.js 模块只 import 一次，监听器注册进第一份 fake self 的表 */
const handlers: Record<string, Handler[]> = {};

interface Env {
	stores: Map<string, Map<string, Response>>;
	calls: { fetch: string[]; fetchOpts: unknown[]; put: string[] };
	self: any;
}

/** 每个测试一套全新的假 caches/fetch/self；key 统一绝对 URL，与真实 Cache API 同键语义 */
function makeEnv(fetchImpl: FetchImpl): Env {
	const stores = new Map<string, Map<string, Response>>();
	const calls = { fetch: [] as string[], fetchOpts: [] as unknown[], put: [] as string[] };
	const key = (input: any): string => new URL(typeof input === "string" ? input : input.url, ORIGIN).toString();
	const cachesObj = {
		async open(name: string) {
			if (!stores.has(name)) stores.set(name, new Map());
			const store = stores.get(name)!;
			return {
				// 真实 Cache API 每次命中返回新副本（body 可重复读），同语义
				match: async (input: any) => store.get(key(input))?.clone(),
				put: async (input: any, res: Response) => { calls.put.push(key(input)); store.set(key(input), res); },
				keys: async () => [...store.keys()],
			};
		},
		has: async (name: string) => stores.has(name),
		delete: async (name: string) => stores.delete(name),
		keys: async () => [...stores.keys()],
	};
	const selfObj: any = {
		location: { origin: ORIGIN },
		claims: 0,
		skips: 0,
		skipWaiting: async () => { selfObj.skips += 1; },
		clients: { claim: async () => { selfObj.claims += 1; } },
		addEventListener(type: string, fn: Handler) { (handlers[type] ??= []).push(fn); },
	};
	(globalThis as Record<string, unknown>).self = selfObj;
	(globalThis as Record<string, unknown>).caches = cachesObj;
	(globalThis as Record<string, unknown>).fetch = async (input: any, init?: any) => {
		calls.fetch.push(typeof input === "string" ? input : input.url);
		calls.fetchOpts.push(init);
		return fetchImpl(input, init);
	};
	return { stores, calls, self: selfObj };
}

/** 真实浏览器网络 fetch（同源、无凭据、无重定向）返回 basic filtered response：type "basic"。
 * Node 的 new Response() 构造出的是 type "default"，不模拟网络响应 —— install 行为用例（合格
 * 与不合格）一律用此工厂，保证非 basic 拒绝不掩盖目标条件（status 可造 404/500 等 basic 形状的不合格响应） */
const basic = (body: string, opts: { status?: number; headers?: Record<string, string>; redirected?: boolean; type?: string } = {}): Response => {
	const res = new Response(body, { status: opts.status ?? 200, headers: opts.headers });
	Object.defineProperty(res, "type", { value: opts.type ?? "basic" });
	Object.defineProperty(res, "redirected", { value: opts.redirected ?? false });
	return res;
};

async function dispatch(type: string, event: any): Promise<void> {
	for (const fn of handlers[type] ?? []) await fn(event);
}

function installEvent(): { event: any; state: { promise: Promise<void> } } {
	const state = { promise: Promise.resolve() };
	const event = { waitUntil: (p: Promise<void>) => { state.promise = p; } };
	return { event, state };
}

function fetchEvent(request: any): any {
	const event: any = { request, responded: 0, untils: [] as Promise<any>[], responds: undefined };
	event.respondWith = (p: Promise<Response>) => { event.responded += 1; event.responds = p; return p; };
	event.waitUntil = (p: Promise<any>) => { event.untils.push(p); };
	return event;
}

const navReq = (url: string): any => ({ url: ORIGIN + url, method: "GET", mode: "navigate", headers: new Headers() });
const assetReq = (path: string): any => ({ url: ORIGIN + path, method: "GET", mode: "same-origin", headers: new Headers() });

/** 预缓存响应体按路径区分，断言「整版同源」用 */
const oldBody = (path: string) => `old:${path}`;

function seedStore(stores: Env["stores"], name: string, paths: string[] = SHELL_FILES): void {
	const store = new Map<string, Response>();
	for (const path of paths) store.set(new URL(path, ORIGIN).toString(), new Response(oldBody(path)));
	stores.set(name, store);
}

const swUrl = pathToFileURL(join(REPO, "web/sw.js")).href;
const shellCacheName = readFileSync(join(REPO, "web/sw.js"), "utf8").match(/const SHELL_CACHE = "(perimeter-shell-[0-9a-f]{12})"/)?.[1];
assert.ok(shellCacheName, "sw.js 必须以 const SHELL_CACHE = \"perimeter-shell-<12位摘要>\" 持有版本串");

test("install：全部合格 → 恰写入 SHELL_FILES 全集；默认 waiting 生命周期不 skipWaiting；请求无凭据", async () => {
	const env = makeEnv(async () => basic("ok"));
	await import(swUrl); // 首次 import：监听器注册进本套 handlers
	const { event, state } = installEvent();
	await dispatch("install", event);
	await state.promise;
	assert.equal(env.stores.get(shellCacheName!)?.size, SHELL_FILES.length, "恰写入全集（/ 与 /index.html 各一个键）");
	assert.equal(env.self.skips, 0, "默认 waiting 生命周期：安装完成不得 skipWaiting（等旧客户端全部关闭后再激活）");
	// 请求侧凭据边界：无凭据拿不到会话 Cookie，redirect error 拒绝跳转页（r2）
	assert.equal(env.calls.fetchOpts.length, SHELL_FILES.length);
	for (const opts of env.calls.fetchOpts) {
		assert.deepEqual(opts, { cache: "no-store", credentials: "omit", redirect: "error" }, "预缓存请求必须无凭据且拒绝重定向");
	}
});

for (const [what, makeRes] of [
	// 均为 basic 形状（真实网络响应的形状），只保留各自目标条件不同 —— 404 仅状态不同：
	// 任一目标检查被删/改坏，对应用例立即变红（default 类型夹具会被非 basic 检查提前拒绝，假绿）
	["no-store", () => basic("ok", { headers: { "cache-control": "no-store" } })],
	["No-Store（大小写变体）", () => basic("ok", { headers: { "cache-control": "No-Store" } })],
	["set-cookie", () => basic("ok", { headers: { "set-cookie": "sid=__Host-perimeter_session=x;" } })],
	["404", () => basic("nope", { status: 404 })],
	["redirected", () => basic("ok", { redirected: true })],
	["opaque（非 basic）", () => basic("ok", { type: "opaque" })],
] as const) {
	test(`install：中途遇 ${what} 响应 → install 失败、本轮缓存零残留、旧版本缓存完整保留`, async () => {
		const prevName = "perimeter-shell-prev0000";
		const env = makeEnv(async (input) => {
			const url = new URL(typeof input === "string" ? input : input.url, ORIGIN);
			// 第 5 个文件（labels.js）不合格：此前已有 4 个写入，失败后必须一个都不剩
			return url.pathname === "/labels.js" ? makeRes() : basic("ok");
		});
		seedStore(env.stores, prevName);
		await import(swUrl);
		const { event, state } = installEvent();
		await dispatch("install", event);
		await assert.rejects(state.promise, `不合格的预缓存响应必须让 install 失败（${what}）`);
		assert.ok(!env.stores.has(shellCacheName!), `失败后本轮新缓存必须删除（零残留，${what}）`);
		assert.equal(env.stores.get(prevName)?.size, SHELL_FILES.length, "旧版本缓存完整保留");
	});
}

test("install：同名重装（缓存已存在）失败 → 不删旧缓存（内容本就完整）", async () => {
	const env = makeEnv(async () => new Response("boom", { status: 500 }));
	await import(swUrl);
	seedStore(env.stores, shellCacheName!);
	const { event, state } = installEvent();
	await dispatch("install", event);
	await assert.rejects(state.promise);
	assert.equal(env.stores.get(shellCacheName!)?.size, SHELL_FILES.length, "预存在的同版本缓存必须原样保留");
});

test("fetch：passthrough 类请求 respondWith 零调用（在任何拦截之前早退）", async () => {
	const env = makeEnv(async () => new Response("must-not-be-served"));
	await import(swUrl);
	const passthroughs: any[] = [
		assetReq("/api/sessions"),
		assetReq("/auth/session"),
		assetReq("/livez"),
		assetReq("/nope.js"),
		navReq("/api/sessions"),
		navReq("/auth/session"),
		navReq("/livez"),
		navReq("/?foo=1"),
		navReq("/?session=bad!"),
		navReq("/?session=a&session=b"),
		navReq("/?SESSION=x"),
		{ url: ORIGIN + "/", method: "POST", mode: "navigate", headers: new Headers() },
		{ url: ORIGIN + "/", method: "GET", mode: "navigate", headers: new Headers({ upgrade: "websocket" }) },
		{ url: "https://evil.example/app.js", method: "GET", mode: "no-cors", headers: new Headers() },
	];
	for (const request of passthroughs) {
		const event = fetchEvent(request);
		await dispatch("fetch", event);
		assert.equal(event.responded, 0, `passthrough 类请求不得 respondWith：${request.method} ${request.url}`);
	}
	assert.equal(env.calls.fetch.length, 0, "passthrough 请求根本不该产生网络行为");
});

test("fetch：外壳导航 cache-first —— 命中固定 /index.html（含 ?session= 导航），不写缓存", async () => {
	const env = makeEnv(async () => new Response("fresh-html"));
	await import(swUrl);
	seedStore(env.stores, shellCacheName!, ["/", "/index.html"]);
	for (const url of ["/", "/index.html", "/?session=sess-abc"]) {
		const event = fetchEvent(navReq(url));
		await dispatch("fetch", event);
		assert.equal(event.responded, 1, `外壳导航必须被接管一次：${url}`);
		assert.equal(await event.responds.then((r: Response) => r.text()), oldBody("/index.html"), `回落固定外壳文件：${url}`);
	}
	assert.equal(env.calls.fetch.length, 0, "缓存命中不发网络请求");
	assert.equal(env.calls.put.length, 0, "导航永不写缓存（?session= 的 URL 与回落实体都不进 Cache Storage）");
});

test("fetch：外壳导航缺失 → 走网络且不回写（请求无凭据）", async () => {
	const env = makeEnv(async () => new Response("fresh-html"));
	await import(swUrl);
	const event = fetchEvent(navReq("/"));
	await dispatch("fetch", event);
	assert.equal(event.responded, 1);
	assert.equal(await event.responds.then((r: Response) => r.text()), "fresh-html");
	assert.equal(env.calls.put.length, 0, "导航网络成功不回写（外壳只由 install 写入）");
	assert.deepEqual(env.calls.fetchOpts[0], { cache: "no-store", credentials: "omit", redirect: "error" }, "缓存缺失的网络请求必须无凭据且拒绝重定向");
});

test("fetch：白名单资源 cache-first —— 命中即返回缓存且零网络零回写（无逐文件后台更新）", async () => {
	const env = makeEnv(async () => new Response("new-js"));
	await import(swUrl);
	seedStore(env.stores, shellCacheName!, ["/app.js"]);
	const event = fetchEvent(assetReq("/app.js"));
	await dispatch("fetch", event);
	assert.equal(event.responded, 1);
	assert.equal(await event.responds.then((r: Response) => r.text()), oldBody("/app.js"), "cache-first 必须返回已安装版本的快照");
	await Promise.all(event.untils);
	assert.equal(env.calls.fetch.length, 0, "缓存命中不得发网络请求（无 stale-while-revalidate）");
	assert.equal(env.calls.put.length, 0, "缓存命中不得回写");
	const stored = env.stores.get(shellCacheName!)?.get(new URL("/app.js", ORIGIN).toString());
	assert.equal(await stored?.text(), oldBody("/app.js"), "缓存条目原样保留（未被网络响应覆盖）");
});

test("fetch：白名单资源缺失 → 网络返回但不回写（请求无凭据）", async () => {
	const env = makeEnv(async () => new Response("net-js"));
	await import(swUrl);
	const event = fetchEvent(assetReq("/app.js"));
	await dispatch("fetch", event);
	assert.equal(event.responded, 1);
	assert.equal(await event.responds.then((r: Response) => r.text()), "net-js");
	assert.equal(env.calls.put.length, 0, "缺失路径的网络结果不回写（更新只经新 SW 整体安装）");
	assert.ok(!env.stores.get(shellCacheName!)?.has(new URL("/app.js", ORIGIN).toString()), "缓存里不得出现该资源");
	assert.deepEqual(env.calls.fetchOpts[0], { cache: "no-store", credentials: "omit", redirect: "error" }, "缓存缺失的网络请求必须无凭据且拒绝重定向");
});

test("fetch：白名单资源缺失且网络失败 → Response.error（绝无跨版本回落）", async () => {
	makeEnv(async () => { throw new Error("offline"); });
	await import(swUrl);
	const event = fetchEvent(assetReq("/app.js"));
	await dispatch("fetch", event);
	assert.equal(event.responded, 1);
	assert.equal((await event.responds as Response).status, 0, "缓存缺失且离线 → 不失败到旧版本缓存（杜绝混合版本），直接错误");
});

test("整版升级：新版本 install 中途失败 → 旧缓存完整保留、旧 SW 仍整版同源服务", async () => {
	// 以旧版本串复刻一份「旧 SW 控制器」模块（除持有常量的 sw.js 本体外其余代码相同）
	const source = readFileSync(join(REPO, "web/sw.js"), "utf8");
	const oldName = "perimeter-shell-prev0000";
	const oldSource = source
		.replace(/const SHELL_CACHE = "perimeter-shell-[0-9a-f]{12}"/, `const SHELL_CACHE = "${oldName}"`)
		.replace('from "./sw-policy.js"', `from "${pathToFileURL(join(REPO, "web/sw-policy.js")).href}"`);
	const dir = mkdtempSync(join(tmpdir(), "w10r1-"));
	const oldModuleUrl = pathToFileURL(join(dir, "sw-old.mjs")).href;
	writeFileSync(join(dir, "sw-old.mjs"), oldSource);

	// 正常资源全部合格 basic 响应，仅 /labels.js 以状态 500 失败（basic 形状，失败原因只有状态）——
	// 失败发生在第 5 个文件：此前 4 个已写入，失败后必须一个不剩（r3：正常资源改 basic，否则首个
	// 文件即被非 basic 检查拒绝，根本到不了 /labels.js）
	const env = makeEnv(async (input) => {
		const url = new URL(typeof input === "string" ? input : input.url, ORIGIN);
		return url.pathname === "/labels.js" ? basic("boom", { status: 500 }) : basic("ok");
	});
	await import(swUrl);
	const fetchHandlers = (handlers.fetch ??= []);
	const fetchCountBefore = fetchHandlers.length;
	await import(oldModuleUrl);
	assert.equal(fetchHandlers.length, fetchCountBefore + 1, "旧控制器模块注册了自己的 fetch 处理器");

	seedStore(env.stores, oldName);
	// 只驱动当前（新版本）模块的 install —— 现实中 install 失败的只有新 SW，旧 SW 不重装
	const currentInstall = handlers.install?.[0];
	assert.ok(currentInstall, "当前模块 install 处理器必须存在");
	const { event, state } = installEvent();
	await currentInstall(event);
	await assert.rejects(state.promise, "新版本安装必须失败");
	assert.deepEqual(env.calls.fetch, ["/", "/index.html", "/app.js", "/app.css", "/labels.js"], "确实请求到失败的 /labels.js（此前响应全部合格）");
	assert.deepEqual(env.calls.put, ["/", "/index.html", "/app.js", "/app.css"].map((p) => new URL(p, ORIGIN).toString()), "失败前已写入前 4 个合格条目（先写入后失败）");
	assert.ok(!env.stores.has(shellCacheName!), "失败的新版本缓存不存在");
	assert.equal(env.stores.get(oldName)?.size, SHELL_FILES.length, "旧版本缓存完整保留（14 文件全在）");

	// 旧控制器 fetch handler：全部外壳资源仍从旧缓存整版返回 —— 同一次加载 HTML 与模块同版本
	const oldFetch = fetchHandlers[fetchHandlers.length - 1];
	assert.ok(oldFetch, "旧控制器 fetch 处理器必须存在");
	const shellPaths = ["/index.html", "/app.js", "/app.css", "/labels.js", "/ui-model.js", "/view-model.js", "/rich.js", "/pending-queue.js", "/sw-policy.js", "/manifest.webmanifest", "/icon.svg", "/icon-192.png", "/icon-512.png"];
	for (const path of shellPaths) {
		const ev = fetchEvent(path === "/index.html" ? navReq("/?session=sess-abc") : assetReq(path));
		await oldFetch(ev);
		assert.equal(ev.responded, 1, `旧控制器必须接管：${path}`);
		const body = await (ev.responds as Promise<Response>).then((r) => r.text());
		if (path === "/index.html") assert.equal(body, oldBody("/index.html"), "导航回落固定外壳且属旧版本整版");
		else assert.equal(body, oldBody(path), `资源必须整版取自旧缓存：${path}`);
	}
});

test("整版升级交错：v2 装完进 waiting（不 skipWaiting/不激活/不删 v1 缓存），旧控制器仍整版服务 v1", async () => {
	// 数据：v2 删掉了 v1 app.js 依赖的导出（translate）——若旧控制器加载中途被换成 v2/v2 缓存，
	// 模块链接即断（import 不存在的导出）。默认 waiting 生命周期下这一切换不可能发生
	const v1App = `import { translate } from "/ui-model.js";\ntranslate();`;
	const v1Ui = `export function translate() {}`;
	const v2Ui = `export function render2() {}`;
	assert.ok(!v2Ui.includes("translate"), "数据有效性：v2 确实删掉了 v1 app.js 依赖的导出");
	const v1Html = `<script type="module" src="/app.js"></script>`;
	const env = makeEnv(async (input) => {
		const url = new URL(typeof input === "string" ? input : input.url, ORIGIN);
		return basic(url.pathname === "/ui-model.js" ? v2Ui : url.pathname === "/app.js" ? v1App : `v2:${url.pathname}`);
	});
	await import(swUrl);
	// 以旧版本串复刻一份「旧 SW 控制器」模块（除持有常量的 sw.js 本体外其余代码相同）
	const source = readFileSync(join(REPO, "web/sw.js"), "utf8");
	const oldName = "perimeter-shell-old0001";
	const oldSource = source
		.replace(/const SHELL_CACHE = "perimeter-shell-[0-9a-f]{12}"/, `const SHELL_CACHE = "${oldName}"`)
		.replace('from "./sw-policy.js"', `from "${pathToFileURL(join(REPO, "web/sw-policy.js")).href}"`);
	const dir = mkdtempSync(join(tmpdir(), "w10r2-"));
	const oldModuleUrl = pathToFileURL(join(dir, "sw-old.mjs")).href;
	writeFileSync(join(dir, "sw-old.mjs"), oldSource);
	const fetchHandlers = (handlers.fetch ??= []);
	const fetchCountBefore = fetchHandlers.length;
	await import(oldModuleUrl);
	assert.equal(fetchHandlers.length, fetchCountBefore + 1, "旧控制器模块注册了自己的 fetch 处理器");
	const oldFetch = fetchHandlers[fetchHandlers.length - 1];
	assert.ok(oldFetch, "旧控制器 fetch 处理器必须存在");

	// 旧缓存：v1 整版（app.js import 的 translate 由 v1 ui-model.js 导出）
	seedStore(env.stores, oldName);
	const v1store = env.stores.get(oldName)!;
	for (const path of ["/", "/index.html", "/app.js", "/ui-model.js"]) {
		v1store.set(new URL(path, ORIGIN).toString(), new Response(path === "/" || path === "/index.html" ? v1Html : path === "/app.js" ? v1App : v1Ui));
	}

	// 只驱动当前（新版本 v2）模块的 install —— 现实中等待中的只有新 SW，旧 SW 不重装
	const currentInstall = handlers.install?.[0];
	assert.ok(currentInstall, "当前模块 install 处理器必须存在");
	const { event, state } = installEvent();
	await currentInstall(event);
	await state.promise; // v2 全部合格 → 安装成功（浏览器里进入 waiting）
	assert.equal(env.self.skips, 0, "安装完成不得 skipWaiting —— v2 必须等旧客户端全部关闭，不得立即接管");
	const v2store = env.stores.get(shellCacheName!)!;
	assert.equal(v2store.size, SHELL_FILES.length, "v2 安装成功（处于 waiting）");
	assert.equal(await v2store.get(new URL("/ui-model.js", ORIGIN).toString())!.clone().text(), v2Ui, "v2 缓存装的是不兼容新版");

	// v2 未激活：不触发 activate/不删 v1 缓存 —— 旧缓存原封不动
	assert.equal(v1store.size, SHELL_FILES.length, "v1 缓存完整保留（activate 未被触发）");
	assert.equal(await v1store.get(new URL("/app.js", ORIGIN).toString())!.clone().text(), v1App, "v1 app.js 未被覆盖");

	// 旧控制器后续请求仍整版返回 v1：导航 HTML 与模块同版配对，不兼容的 v2 进不了旧加载
	const nav = fetchEvent(navReq("/?session=sess-abc"));
	await oldFetch(nav);
	assert.equal(nav.responded, 1);
	assert.equal(await (nav.responds as Promise<Response>).then((r) => r.text()), v1Html, "旧控制器导航返回 v1 HTML");
	const app = fetchEvent(assetReq("/app.js"));
	await oldFetch(app);
	const servedApp = await (app.responds as Promise<Response>).then((r) => r.text());
	assert.equal(servedApp, v1App, "旧控制器后续资源请求仍整版返回 v1 app.js");
	const ui = fetchEvent(assetReq("/ui-model.js"));
	await oldFetch(ui);
	const servedUi = await (ui.responds as Promise<Response>).then((r) => r.text());
	assert.equal(servedUi, v1Ui, "旧控制器不得拿到 v2 的 ui-model.js（依赖的导出已被 v2 删除）");
	// 同版本配对：served app.js import 的名字必须由同版 ui-model.js 导出 —— 模块链接不断
	assert.match(servedApp, /import \{ translate \}/);
	assert.match(servedUi, /export function translate/);
	assert.equal(v1store.size, SHELL_FILES.length, "服务过程不触碰旧缓存");
});

test("activate：删除一切非当前版本缓存；默认生命周期不 claim（页面此时已全部关闭）", async () => {
	const env = makeEnv(async () => basic("ok"));
	await import(swUrl);
	seedStore(env.stores, "perimeter-shell-oldaaaa");
	seedStore(env.stores, "unrelated-cache", ["/x"]);
	seedStore(env.stores, shellCacheName!);
	// 只驱动当前模块的 activate（整版升级用例往表里加过旧控制器的 activate，它会删当前缓存）
	const activate = handlers.activate?.[0];
	assert.ok(activate, "当前模块 activate 处理器必须存在");
	let promise: Promise<void> = Promise.resolve();
	await activate({ waitUntil: (p: Promise<void>) => { promise = p; } });
	await promise;
	assert.deepEqual([...env.stores.keys()], [shellCacheName], "只剩当前版本缓存");
	assert.equal(env.self.claims, 0, "默认 waiting 生命周期：activate 不得 clients.claim（r1 的立即接管已移除）");
});
