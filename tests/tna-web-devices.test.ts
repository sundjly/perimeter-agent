/** 扫码配对端到端：电脑上打开访问、亮出二维码，另一台「手机」用浏览器配对进来，再从电脑上移除。对着真服务端。 */
import assert from "node:assert/strict";
import { createRequire } from "node:module";
import { join } from "node:path";
import { test } from "node:test";
import type { AddressInfo } from "node:net";
import { RELAY_DIR } from "../src/tna/relay/cli.ts";
import { createRelay } from "../src/tna/relay/server.ts";
import { createTask, DEMO, harness } from "./tna-api-fixture.test.ts";

let chromium: any;
try {
	chromium = createRequire(import.meta.url)("playwright").chromium;
} catch {
	chromium = undefined;
}

test("设置里配对手机：二维码 → 手机浏览器登录 → 电脑上看到并移除", { skip: !chromium && "没有装 playwright" }, async (t) => {
	const h = await harness({ auth: DEMO, allowedOrigins: [], webRoot: join(import.meta.dirname, "../web/tna") });
	// 手机从局域网地址打开，浏览器当它不安全；127.0.0.1 不算，测不出缺了哪些接口
	const browser = await chromium.launch({ args: ["--host-resolver-rules=MAP studio.local 127.0.0.1", "--no-proxy-server"] });
	t.after(async () => { await browser.close(); await h.close(); });
	const problems: string[] = [];
	const open = async (options: object) => {
		const page = await (await browser.newContext({ locale: "zh-CN", ...options })).newPage();
		page.setDefaultTimeout(8_000);
		page.on("pageerror", (e: Error) => problems.push(e.message));
		page.on("console", (m: any) => { if (["error", "warning"].includes(m.type()) && !m.text().includes("status of 401")) problems.push(m.text()); });
		return page;
	};
	const pc = await open({ viewport: { width: 1100, height: 900 } });
	await pc.goto(`${h.base}/#login=${DEMO.mode === "demo" ? DEMO.token : ""}&actor=root`);
	await pc.locator("#shell:not([hidden])").waitFor();
	await pc.click('[data-do="settings"]');
	await pc.locator('[name="remote"]').check();
	// 跑测试的机器不一定有内网地址：填一个公开地址，保证有东西可编进二维码
	await pc.click('.devices [name="outside"] > summary');
	await pc.locator(".devices summary", { hasText: "用 Tailscale 或自己的域名" }).click();
	await pc.fill('[name="remote-url"]', "https://tna.example.com");
	await pc.click('[name="remote-save"]');
	await pc.click('[name="pair"]');
	await pc.locator("canvas.qr").waitFor();
	const code = (await pc.textContent(".pair-code")).replace("-", "");
	const remote = await (await fetch(`${h.base}/api/v1/remote`, { headers: { authorization: `Bearer ${DEMO.mode === "demo" ? DEMO.token : ""}`, "x-actor": "root" } })).json() as { port: number };

	const phone = await open({ viewport: { width: 390, height: 844 }, isMobile: true, hasTouch: true, userAgent: "Mozilla/5.0 (iPhone; CPU iPhone OS 18_0 like Mac OS X) AppleWebKit/605.1.15 (KHTML, like Gecko) Version/18.0 Mobile/15E148 Safari/604.1" });
	await phone.goto(`http://studio.local:${remote.port}/`);
	await phone.locator("#pair-link").waitFor();
	assert.equal(await phone.locator("#login-form").isVisible(), false, "共享令牌在这里不管用，不该让人填");
	await phone.goto(`http://studio.local:${remote.port}/pair#c=${code}&n=MacBook`);
	assert.equal(new URL(phone.url()).hash, "", "配对码不留在地址栏");
	assert.match(await phone.getAttribute("a.btn", "href"), new RegExp(`^tna://pair\\?url=.*&code=${code}&name=MacBook$`));
	await phone.fill('[name="name"]', "我的手机");
	await phone.click('button[type="submit"]');
	await phone.locator("#shell:not([hidden])").waitFor();
	assert.equal(await phone.textContent("#who"), "root");

	assert.equal(await phone.evaluate(() => isSecureContext), false);
	// 写得进去：每个写请求都要带一个随机编号
	const saved = phone.waitForResponse((r: any) => r.url().endsWith("/me/preferences") && r.request().method() === "POST");
	await phone.evaluate(() => document.querySelector<HTMLElement>('[data-do="settings"]')!.click());
	await phone.locator('[name="theme"]:not(:checked)').first().check({ force: true });
	assert.equal((await saved).status(), 200);

	await pc.locator(".device-list li", { hasText: "我的手机" }).waitFor();
	assert.equal(await pc.locator("canvas.qr").count(), 0, "用过的二维码自己收起");
	await pc.click(".device-list button");
	await pc.locator(".device-list li").waitFor({ state: "detached" });
	await phone.reload();
	await phone.locator("#pair-link").waitFor();
	assert.deepEqual(problems, []);
});

test("经中转用网页版：扫码登录、收实时更新、添加到主屏幕后已登录、电脑掉线再回来", { skip: !chromium && "没有装 playwright" }, async (t) => {
	const h = await harness({ auth: DEMO, allowedOrigins: [], webRoot: join(import.meta.dirname, "../web/tna") });
	const relay = createRelay({ webRoot: join(RELAY_DIR, "public") });
	await new Promise<void>((done) => relay.listen(0, "127.0.0.1", done));
	const at = `http://127.0.0.1:${(relay.address() as AddressInfo).port}`;
	const browser = await chromium.launch();
	t.after(async () => { await browser.close(); await h.close(); relay.closeAllConnections(); relay.close(); });
	const problems: string[] = [];
	const open = async (options: object) => {
		const page = await (await browser.newContext({ locale: "zh-CN", ...options })).newPage();
		page.setDefaultTimeout(8_000);
		page.on("pageerror", (e: Error) => problems.push(e.message));
		page.on("console", (m: any) => { if (["error", "warning"].includes(m.type()) && !m.text().includes("status of 401")) problems.push(m.text()); });
		return page;
	};
	const pc = await open({ viewport: { width: 1100, height: 1000 } });
	await pc.goto(`${h.base}/#login=${DEMO.mode === "demo" ? DEMO.token : ""}&actor=root`);
	await pc.locator("#shell:not([hidden])").waitFor();
	await pc.click('[data-do="settings"]');
	await pc.locator('[name="remote"]').check();
	await pc.click('.devices [name="outside"] > summary');
	assert.match(await pc.textContent(".relay code"), /tna-cli relay deploy/);
	await pc.locator(".relay summary", { hasText: "已经有中转了" }).click();
	await pc.fill('[name="relay-url"]', at);
	await pc.click('[name="relay-save"]');
	await pc.locator('.relay[data-state="online"]').waitFor();
	await pc.click('[name="pair"]');
	await pc.locator("canvas.qr").waitFor();
	const headers = { authorization: `Bearer ${DEMO.mode === "demo" ? DEMO.token : ""}`, "x-actor": "root", "content-type": "application/json" };
	const { link } = await (await fetch(`${h.base}/api/v1/devices/pairings`, { method: "POST", headers })).json() as { link: string };
	assert.ok(link.startsWith(`${at}/pair#c=`), "中转带网页版：用它打头，人在外面也扫得开");

	const iphone = { viewport: { width: 390, height: 844 }, isMobile: true, hasTouch: true, userAgent: "Mozilla/5.0 (iPhone; CPU iPhone OS 18_0 like Mac OS X) AppleWebKit/605.1.15 (KHTML, like Gecko) Version/18.0 Mobile/15E148 Safari/604.1" };
	const phone = await open(iphone);
	const asked: string[] = [];
	phone.on("request", (r: any) => { if (!/^(blob|data):/.test(r.url())) asked.push(new URL(r.url()).pathname); });
	await phone.goto(link);
	const deep = new URL((await phone.getAttribute("a.btn.primary", "href"))!);
	assert.ok(deep.searchParams.getAll("url").some((u) => u.startsWith(`relay:${at}#`)));
	assert.ok(deep.searchParams.getAll("url").every((u) => !u.startsWith("http:")));
	await phone.fill('[name="name"]', "我的 iPhone");
	await phone.click('button[type="submit"]');
	await phone.getByRole("button", { name: "先在浏览器里用" }).waitFor();
	await phone.getByRole("button", { name: "添加到主屏幕" }).click();
	await phone.getByText("分享").waitFor();
	const icon = phone.url();
	const manifest = JSON.parse(decodeURIComponent((await phone.getAttribute('link[rel="manifest"]', "href"))!.split(",").slice(1).join(",")));
	assert.deepEqual([manifest.start_url, manifest.display], [icon, "standalone"]);
	assert.deepEqual(asked.filter((p) => p.startsWith("/api") || p.startsWith("/auth")), [], "没有一个请求明着发给中转");

	// 主屏幕上的是另一份存储：靠图标地址里带的一次性登录
	const home = await open(iphone);
	await home.addInitScript(() => Object.defineProperty(navigator, "standalone", { value: true }));
	await home.goto(icon);
	await home.locator("#shell:not([hidden])").waitFor();
	assert.equal(await home.textContent("#who"), "root");
	assert.equal(new URL(home.url()).pathname, "/tna/");
	assert.ok(!home.url().includes("k="));
	createTask(h.app, "root", "alpha", "手机上看得到的任务");
	await home.goto(`${at}/tna/#/cockpit`);
	await home.locator("#shell:not([hidden])").waitFor();
	const stored = await home.evaluate(() => localStorage.getItem("tna.relay"));
	assert.match(stored, /tna_device_/);

	// 电脑睡着：说清楚；醒来自己打开
	const set = (body: object) => fetch(`${h.base}/api/v1/remote`, { method: "POST", headers, body: JSON.stringify(body) });
	await set({ mode: "off" });
	const before = problems.length;
	await home.reload();
	await home.getByText("连不上你的电脑").waitFor();
	await set({ mode: "network" });
	await home.locator("#shell:not([hidden])").waitFor({ timeout: 15_000 });
	problems.splice(before);
	assert.deepEqual(problems, []);
});
