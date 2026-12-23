/**
 * 在浏览器里把应用走一遍并截图：配对 → 收件箱 → 确认契约 → 拍板 → 交办 → 设置，对着真的 TNA。
 * 浏览器不许跨来源调接口，所以由这里把打包出来的网页和那台服务合成一个来源；真机没有这层。
 * 用法：先 npx expo export --platform web，再 node scripts/preview.ts [截图目录]
 */
import assert from "node:assert/strict";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync } from "node:fs";
import { createServer, request, type Server } from "node:http";
import { createRequire } from "node:module";
import type { AddressInfo } from "node:net";
import { tmpdir } from "node:os";
import { extname, join, resolve } from "node:path";
import { away, down, link, state, tna, up } from "./stand.ts";

const DIST = resolve(import.meta.dirname, "../dist");
const MIME: Record<string, string> = { ".html": "text/html; charset=utf-8", ".js": "text/javascript", ".ttf": "font/ttf", ".png": "image/png" };
const shots = resolve(process.argv[2] ?? "shots");
mkdirSync(shots, { recursive: true });

function proxy(port: number): Server {
	return createServer((req, res) => {
		const path = new URL(req.url!, "http://x").pathname;
		const file = join(DIST, path === "/" ? "index.html" : path);
		if (!/^\/(api|auth|tna|pair)(\/|$)/.test(path) && existsSync(file)) {
			res.writeHead(200, { "content-type": MIME[extname(file)] ?? "application/octet-stream" });
			return void res.end(readFileSync(file));
		}
		const headers = Object.fromEntries(Object.entries(req.headers).filter(([k]) => !/^(origin|referer|sec-)/.test(k)));
		const up = request({ host: "127.0.0.1", port, path: req.url, method: req.method, headers: { ...headers, host: `127.0.0.1:${port}` } }, (back) => {
			// 真机上是独立的网页视图，这里只能用内嵌框架代替
			const { "x-frame-options": _, "content-security-policy": csp, ...rest } = back.headers;
			res.writeHead(back.statusCode!, { ...rest, ...(csp ? { "content-security-policy": String(csp).replace(/frame-ancestors [^;]*;?/, "") } : {}) });
			// 上游断了也要传下去，不然页面以为还连着
			back.on("close", () => back.complete || res.destroy());
			back.pipe(res);
		});
		up.on("error", () => res.destroy());
		res.on("close", () => up.destroy());
		req.pipe(up);
	});
}

const dir = mkdtempSync(join(tmpdir(), "tna-mobile-"));
const stand = await up(dir);
const server = proxy(stand.remotePort).listen(0, "127.0.0.1");
await new Promise((done) => server.once("listening", done));
const origin = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
const { chromium } = createRequire(import.meta.url)("playwright") as typeof import("playwright-core");
const browser = await chromium.launch();
let failed = false;
try {
	const context = await browser.newContext({ viewport: { width: 390, height: 844 }, deviceScaleFactor: 2, locale: "en-US", hasTouch: true, isMobile: true });
	await context.addInitScript(() => { if (location.pathname.startsWith("/tna")) Object.assign(globalThis, { tnaHost: { kind: "phone", platform: "ios", tell() {} } }); });
	const page = await context.newPage();
	page.setDefaultTimeout(10_000);
	const errors: string[] = [];
	page.on("pageerror", (err) => errors.push(String(err)));
	const shot = (name: string) => page.screenshot({ path: join(shots, `${name}.png`) });
	const step = (text: string) => console.log(`· ${text}`);
	try {
		await page.goto(origin);
		await page.getByText("Connect your computer").waitFor();
		await shot("1-pair");
		const { searchParams } = new URL(link(dir));
		await page.getByTestId("pair-address").fill(origin);
		await page.getByTestId("pair-code").fill("AAAAA-22222");
		await page.getByTestId("pair-connect").click();
		await page.getByRole("alert").waitFor();
		await shot("2-wrong-code");
		await page.getByTestId("pair-code").fill(searchParams.get("code")!);
		await page.getByTestId("pair-connect").click();
		await page.getByText("Write the release notes NOTES.md").first().waitFor();
		step("配对成功，看到收件箱");
		await shot("3-inbox");
		await page.emulateMedia({ colorScheme: "dark" });
		await shot("3-inbox-dark");
		await page.emulateMedia({ colorScheme: "light" });

		await page.getByText("Write the release notes NOTES.md").first().click();
		await page.getByTestId("option-0").click();
		await shot("4-decision");
		await page.getByTestId("decide").click();
		await page.getByText("Back to inbox").waitFor();
		await shot("5-decided");
		step("在手机上拍了板");
		await page.getByText("Back to inbox").click();

		// agent 接着干活，走到打标签又停下来问
		await page.getByText("Allow bash: git tag v1.1 to run?").first().click();
		await page.getByTestId("option-0").click();
		await shot("5-tool");
		await page.getByTestId("decide").click();
		await page.getByText("Back to inbox").click();
		await page.getByTestId("tab-tasks").click();
		await page.getByPlaceholder("Search tasks").waitFor();
		await shot("6-tasks");
		await page.getByTestId("tab-new").click();
		await page.getByTestId("new-text").fill("Add a dark theme to settings.js");
		await shot("7-new");
		await page.getByTestId("send").click();
		await page.getByText("Open task").waitFor();
		await shot("8-sent");
		step("交办了一件事");
		await page.getByTestId("tab-settings").click();
		await page.getByText("Connected").first().waitFor();
		await shot("9-settings");

		await page.getByTestId("tab-inbox").click();
		await page.getByText("Fix the login page").first().click();
		await page.frameLocator("iframe").getByRole("button", { name: /Confirm/ }).first().waitFor();
		await shot("9-web");
		step("网页版在应用里自动登录");
		await page.getByLabel(/back$/i).first().click();

		// 离开家：直连的端口关了，自己换到中转；完整界面也经隧道装好
		away(dir);
		await page.getByTestId("tab-settings").click();
		await page.getByText(/Through relay.*end-to-end encrypted/).first().waitFor({ timeout: 20_000 });
		await shot("9-relay");
		await page.getByText("Open full interface").first().click();
		await page.frameLocator("iframe").locator("#shell:not([hidden])").waitFor({ timeout: 20_000 });
		await page.waitForTimeout(500);
		await shot("9-relay-web");
		step("离开局域网：改走中转，网页版经隧道打开");
		await page.getByLabel(/back$/i).first().click();

		// 服务停了：还看得到上次的内容；这时交办的先存着
		tna(dir, "stop");
		await page.getByTestId("tab-inbox").click();
		await page.getByText("Can't connect").first().waitFor({ timeout: 20_000 });
		await shot("10-offline");
		await page.getByTestId("tab-new").click();
		await page.getByTestId("new-text").fill("Speed up search.js");
		await page.getByTestId("send").click();
		await page.getByText("Waiting to send").waitFor();
		await shot("11-queued");
		tna(dir, "up");
		await page.getByText("Waiting to send").waitFor({ state: "hidden", timeout: 30_000 });
		await page.getByText("Speed up search.js").first().waitFor();
		await shot("12-flushed");
		step("断线时存下的，连上后自动发出");
		console.log(`· 批准过的任务现在是 ${state(dir)}`);
		assert.deepEqual(errors, []);
	} catch (err) {
		failed = true;
		console.error(err, errors, await page.locator("body").ariaSnapshot());
		await shot("failed");
	}
} finally {
	await browser.close();
	server.closeAllConnections();
	server.close();
	down(dir);
	rmSync(dir, { recursive: true, force: true });
}
process.exitCode = failed ? 1 : 0;
