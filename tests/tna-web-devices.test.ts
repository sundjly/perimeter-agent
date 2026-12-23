/** 扫码配对端到端：电脑上打开访问、亮出二维码，另一台「手机」用浏览器配对进来，再从电脑上移除。对着真服务端。 */
import assert from "node:assert/strict";
import { createRequire } from "node:module";
import { join } from "node:path";
import { test } from "node:test";
import { DEMO, harness } from "./tna-api-fixture.test.ts";

let chromium: any;
try {
	chromium = createRequire(import.meta.url)("playwright").chromium;
} catch {
	chromium = undefined;
}

test("设置里配对手机：二维码 → 手机浏览器登录 → 电脑上看到并移除", { skip: !chromium && "没有装 playwright" }, async (t) => {
	const h = await harness({ auth: DEMO, allowedOrigins: [], webRoot: join(import.meta.dirname, "../web/tna") });
	const browser = await chromium.launch();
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
	await pc.click(".devices summary");
	await pc.fill('[name="remote-url"]', "https://tna.example.com");
	await pc.click('[name="remote-save"]');
	await pc.click('[name="pair"]');
	await pc.locator("canvas.qr").waitFor();
	const code = (await pc.textContent(".pair-code")).replace("-", "");
	const remote = await (await fetch(`${h.base}/api/v1/remote`, { headers: { authorization: `Bearer ${DEMO.mode === "demo" ? DEMO.token : ""}`, "x-actor": "root" } })).json() as { port: number };

	const phone = await open({ viewport: { width: 390, height: 844 }, isMobile: true, hasTouch: true, userAgent: "Mozilla/5.0 (iPhone; CPU iPhone OS 18_0 like Mac OS X) AppleWebKit/605.1.15 (KHTML, like Gecko) Version/18.0 Mobile/15E148 Safari/604.1" });
	await phone.goto(`http://127.0.0.1:${remote.port}/`);
	await phone.locator("#pair-link").waitFor();
	assert.equal(await phone.locator("#login-form").isVisible(), false, "共享令牌在这里不管用，不该让人填");
	await phone.goto(`http://127.0.0.1:${remote.port}/pair#c=${code}&n=MacBook`);
	assert.equal(new URL(phone.url()).hash, "", "配对码不留在地址栏");
	assert.match(await phone.getAttribute("a.btn", "href"), new RegExp(`^tna://pair\\?url=.*&code=${code}&name=MacBook$`));
	await phone.fill('[name="name"]', "我的手机");
	await phone.click('button[type="submit"]');
	await phone.locator("#shell:not([hidden])").waitFor();
	assert.equal(await phone.textContent("#who"), "root");

	await pc.locator(".device-list li", { hasText: "我的手机" }).waitFor();
	assert.equal(await pc.locator("canvas.qr").count(), 0, "用过的二维码自己收起");
	await pc.click(".device-list button");
	await pc.locator(".device-list li").waitFor({ state: "detached" });
	await phone.reload();
	await phone.locator("#pair-link").waitFor();
	assert.deepEqual(problems, []);
});
