/**
 * 推送的浏览器一侧：Service Worker 收到什么弹什么、点开去哪；页面上的开关；手机上从通知到做完决定。
 * 到厂商推送服务的那一段没有真实账号可测，这里用 CDP 直接把消息投给真实 Chromium 里注册好的 Service Worker。
 */
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { createRequire } from "node:module";
import { after, describe, test } from "node:test";
import { runInNewContext } from "node:vm";
import { VapidKeys } from "./fixtures/tna-push-keys.ts";

const SW = readFileSync(new URL("../web/tna/sw.js", import.meta.url), "utf8");

function worker(windows: { url: string }[] = []) {
	const on: Record<string, (e: any) => void> = {};
	const shown: { title: string; options: any }[] = [];
	const opened: string[] = [];
	const posted: any[] = [];
	const self = {
		addEventListener: (type: string, fn: (e: any) => void) => (on[type] = fn), skipWaiting() {},
		registration: { showNotification: async (title: string, options: any) => void shown.push({ title, options }) },
		clients: { claim() {}, matchAll: async () => windows.map((w) => ({ ...w, focus: async () => {}, postMessage: (m: any) => posted.push(m) })), openWindow: async (url: string) => void opened.push(url) },
	};
	runInNewContext(SW, { self, URL });
	const fire = async (type: string, event: object) => {
		let waited: Promise<unknown> | undefined;
		on[type]!({ ...event, waitUntil: (p: Promise<unknown>) => (waited = p) });
		await waited;
	};
	return { shown, opened, posted, push: (data: unknown) => fire("push", { data: { json: () => (data === undefined ? JSON.parse("坏") : data) } }), click: (data: unknown) => fire("notificationclick", { notification: { data, close() {} } }) };
}

test("Service Worker：只按类别拼文案，两种语言都有；内容坏了也弹一条；没有拦截请求", async () => {
	const w = worker();
	for (const lang of ["zh", "en"]) for (const category of ["decision", "review", "exception", "test"]) await w.push({ category, lang });
	assert.equal(new Set(w.shown.map((n) => n.title)).size, 8);
	assert.ok(w.shown.slice(4).every((n) => /^[\x20-\x7e]+$/.test(n.title + n.options.body)), "英文里没有漏译");
	assert.ok(w.shown.every((n) => n.options.tag.startsWith("tna-")), "同类只留最新一条");
	await w.push(undefined);
	await w.push({ category: "<b>", lang: "zh", title: 1 });
	assert.deepEqual(w.shown.slice(-2).map((n) => [n.title, n.options.body]), [["有一条通知", "点开就能处理"], ["有一条通知", "点开就能处理"]]);
	await w.push({ category: "decision", lang: "zh", title: "选登录验证的样式" });
	assert.equal(w.shown.at(-1)!.options.body, "选登录验证的样式");
	assert.doesNotMatch(SW, /addEventListener\("fetch"/);
});

test("点通知：已经开着就切过去，没开就直接打开那一类；不认识的类别回收件箱", async () => {
	const closed = worker([{ url: "https://tna.example/sessions" }]);
	await closed.click({ category: "decision" });
	await closed.click({});
	assert.deepEqual(closed.opened, ["/tna/#/inbox/decision", "/tna/#/inbox"], "本站的别的页面不算");
	const open = worker([{ url: "https://tna.example/#/task/t-1" }]);
	await open.click({ category: "review" });
	assert.deepEqual([open.opened, JSON.parse(JSON.stringify(open.posted))], [[], [{ type: "tna-open", category: "review" }]]);
});

let chromium: any;
try {
	chromium = createRequire(import.meta.url)("playwright").chromium;
} catch {
	chromium = undefined;
}

describe("推送（浏览器）", { skip: chromium ? false : "没有可用的 Playwright", concurrency: 1 }, () => {
	const cleanup: (() => Promise<unknown>)[] = [];
	after(async () => {
		for (const fn of cleanup.reverse()) await fn();
	});
	async function open(options: { phone?: boolean; key?: boolean; hash?: string }) {
		const { startFixture } = await import("./fixtures/tna-web-server.mjs" as string);
		const fx = await startFixture({ review: true });
		cleanup.push(() => fx.close());
		if (options.key) fx.db.review.push.publicKey = VapidKeys.publicKey;
		// 精简版的无头外壳一律拒绝通知权限，要用完整的 Chromium
		const browser = await chromium.launch({ channel: "chromium" });
		cleanup.push(() => browser.close());
		const context = await browser.newContext({ viewport: options.phone ? { width: 390, height: 844 } : { width: 1280, height: 800 }, isMobile: Boolean(options.phone), hasTouch: Boolean(options.phone), locale: "zh-CN", permissions: ["notifications"] });
		context.setDefaultTimeout(8000);
		// 自动化浏览器连不上厂商的推送服务：只替换「向厂商订阅」这一步，注册和收消息都是真的
		await context.addInitScript(() => {
			let sub: any = null;
			PushManager.prototype.getSubscription = async () => sub;
			(PushManager.prototype as any).subscribe = async (o: any) => (sub = {
				endpoint: "https://fcm.googleapis.com/fcm/send/fake", options: { applicationServerKey: o.applicationServerKey.buffer },
				toJSON: () => ({ endpoint: "https://fcm.googleapis.com/fcm/send/fake", keys: { p256dh: "p", auth: "a" } }), unsubscribe: async () => ((sub = null), true),
			});
		});
		const page = await context.newPage();
		await page.goto(`${fx.url}/${options.hash ?? ""}`);
		await page.fill("#token", fx.token);
		await page.fill("#actor", "lin");
		await page.click("#login-form button");
		await page.locator("#view[data-view]").waitFor();
		return { fx, page, context };
	}

	test("设置里打开、试发、关掉；服务端没配密钥时没有这个开关", async () => {
		const none = await open({});
		await none.page.locator('[data-do="settings"]').click();
		await none.page.locator("dialog.appearance[open]").waitFor();
		assert.equal(await none.page.locator('[name="push"]').count(), 0);

		const { fx, page, context } = await open({ key: true });
		await page.locator('[data-do="settings"]').click();
		const toggle = page.locator('[name="push"]');
		await toggle.waitFor();
		assert.match(await page.locator("dialog.appearance").innerText(), /经过浏览器厂商的服务器/);
		await toggle.check();
		await page.getByRole("button", { name: "发一条试试" }).waitFor();
		assert.deepEqual(fx.db.review.push.devices, [{ endpoint: "https://fcm.googleapis.com/fcm/send/fake", keys: { p256dh: "p", auth: "a" }, lang: "zh" }]);
		await page.getByRole("button", { name: "发一条试试" }).click();
		await page.locator(".flash", { hasText: "已发出" }).waitFor();

		// 真实的 Service Worker 收到消息后真的弹出通知
		const cdp = await context.newCDPSession(page);
		const registered = new Promise<string>((resolve) => cdp.on("ServiceWorker.workerRegistrationUpdated", (e: any) => e.registrations[0] && resolve(e.registrations[0].registrationId)));
		await cdp.send("ServiceWorker.enable");
		await cdp.send("ServiceWorker.deliverPushMessage", { origin: fx.url, registrationId: await registered, data: JSON.stringify({ category: "decision", lang: "zh" }) });
		const titles = () => page.evaluate(async () => (await (await navigator.serviceWorker.getRegistration("/tna/"))!.getNotifications()).map((n) => n.title));
		for (let i = 0; i < 100 && (await titles()).length === 0; i++) await page.waitForTimeout(50);
		assert.deepEqual(await titles(), ["有一项决策等你"]);

		await toggle.uncheck();
		await page.getByRole("button", { name: "发一条试试" }).waitFor({ state: "detached" });
		assert.deepEqual(fx.db.review.push.devices, []);
	});

	test("手机上从通知进来：直接是决策，点一下就做完，10 秒内", async () => {
		const { fx, page } = await open({ phone: true, hash: "#/inbox/decision" });
		const from = Date.now();
		await page.locator(".btn.option", { hasText: "加兼容层" }).waitFor();
		assert.deepEqual(await page.locator(".inbox > .items .ask").allInnerTexts().then((all: string[]) => [...new Set(all)]), ["待决策"], "别的类别不在眼前");
		await page.locator(".btn.option", { hasText: "加兼容层" }).tap();
		await page.locator(".flash", { hasText: "已决定" }).waitFor();
		assert.ok(Date.now() - from < 10_000);
		assert.equal(fx.db.tasks.get("t-decide").state, "running");
	});
});
