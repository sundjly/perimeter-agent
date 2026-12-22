/** 网关页中英文：两份文案键一致、页面里没有漏网的中文、换语言只改文案不动协议串。 */
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { createRequire } from "node:module";
import { createServer } from "node:http";
import { extname, join } from "node:path";
import { afterEach, test } from "node:test";
import { fileURLToPath } from "node:url";
import { fill, labels, pickLang, setLang } from "../web/labels.js";

const WEB = join(fileURLToPath(new URL("..", import.meta.url)), "web");
const CJK = /[\u4e00-\u9fff]/;
let chromium: any;
try {
	chromium = createRequire(import.meta.url)("playwright").chromium;
} catch {
	chromium = undefined;
}

afterEach(() => setLang("zh"));

test("每条文案都有英文，占位符一致，能换回来", () => {
	const zh = { ...labels };
	setLang("en");
	const slots = (s: string) => [...s.matchAll(/\{\w+\}/g)].map((m) => m[0]).sort();
	for (const [key, text] of Object.entries(zh)) {
		// 语言按钮上写的是要换成的那种语言
		if (key !== "otherLang" && CJK.test(text)) assert.ok(!CJK.test(labels[key]!), `缺英文：${key} ${text}`);
		assert.deepEqual(slots(labels[key]!), slots(text), key);
	}
	assert.deepEqual(Object.keys(labels), Object.keys(zh));
	setLang("zh");
	assert.deepEqual({ ...labels }, zh);
	assert.equal(fill("{a}/{b}", { a: 1 }), "1/{b}");
});

test("语言：网址里指定的优先，否则跟随浏览器", () => {
	assert.deepEqual([[null, "zh-CN"], [null, "en-US"], [null, undefined], ["en", "zh-CN"], ["zh", "en-US"], ["fr", "de"]].map(([a, b]) => pickLang(a as any, b as any)), ["zh", "en", "zh", "en", "zh", "en"]);
});

test("app.js 里的中文只剩和服务端比对的两个协议串", () => {
	const code = readFileSync(join(WEB, "app.js"), "utf8").split("\n").filter((l) => !/^\s*(?:\/\/|\*|\/\*)/.test(l)).map((l) => l.replace(/\s\/\/ .*$/, ""));
	const left = code.filter((l) => CJK.test(l) && !l.startsWith("const SESSION_END_"));
	assert.deepEqual(left, []);
});

test("英文浏览器打开就是英文；切换后刷新仍在；没登录时给出登录入口", { skip: chromium ? false : "没有可用的 Playwright" }, async () => {
	const TYPES: Record<string, string> = { ".html": "text/html", ".js": "text/javascript", ".css": "text/css", ".svg": "image/svg+xml", ".png": "image/png", ".webmanifest": "application/manifest+json" };
	const server = createServer((req, res) => {
		const path = new URL(req.url!, "http://x").pathname;
		if (path === "/auth/csrf") return void res.writeHead(401, { "x-login": "oidc" }).end();
		try {
			const file = path === "/" ? "/index.html" : path;
			res.writeHead(200, { "content-type": TYPES[extname(file)] ?? "text/plain", "content-security-policy": "default-src 'self'; connect-src 'self'" }).end(readFileSync(join(WEB, file)));
		} catch {
			res.writeHead(404).end();
		}
	});
	await new Promise<void>((r) => server.listen(0, "127.0.0.1", r));
	const browser = await chromium.launch();
	try {
		const url = `http://127.0.0.1:${(server.address() as any).port}/?session=s1`;
		for (const viewport of [{ width: 1280, height: 800 }, { width: 390, height: 844 }]) {
			const context = await browser.newContext({ locale: "en-US", viewport, serviceWorkers: "block" });
			const page = await context.newPage();
			const errors: string[] = [];
			page.on("pageerror", (e: Error) => errors.push(e.message));
			await page.goto(url);
			await page.locator("#login").waitFor();
			const chinese = () => page.evaluate(() => {
				const texts = [...document.querySelectorAll<HTMLElement>("body *")].filter((el) => el.id !== "lang").flatMap((el) => [...el.childNodes].filter((n) => n.nodeType === 3).map((n) => n.textContent!).concat(el.title, (el as HTMLInputElement).placeholder ?? ""));
				return texts.filter((x) => /[\u4e00-\u9fff]/.test(x));
			});
			assert.deepEqual(await chinese(), []);
			assert.equal(await page.locator("#send").innerText(), "Send");
			assert.equal(await page.locator("#login").evaluate((a: HTMLAnchorElement) => new URL(a.href).pathname), "/auth/oidc/login");
			assert.ok((await page.evaluate(() => document.documentElement.scrollWidth - innerWidth)) <= 0, `${viewport.width}px 横向溢出`);
			await page.click("#lang");
			assert.equal(await page.locator("#send").innerText(), "发送");
			assert.equal(await page.evaluate(() => location.search), "?session=s1&lang=zh");
			await page.reload();
			assert.equal(await page.locator("#send").innerText(), "发送", "刷新后还是刚选的");
			assert.equal(await page.evaluate(() => document.documentElement.lang), "zh-CN");
			assert.deepEqual(errors, []);
			await context.close();
		}
	} finally {
		await browser.close();
		await new Promise((r) => server.close(r));
	}
});
