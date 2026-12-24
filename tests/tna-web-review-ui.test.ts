/** 审阅体验的端到端：真实 Chromium 对着假服务端。零控制台错误、零 CSP 违规。 */
import assert from "node:assert/strict";
import { createRequire } from "node:module";
import { after, before, describe, test } from "node:test";

let chromium: any;
try {
	chromium = createRequire(import.meta.url)("playwright").chromium;
} catch {
	chromium = undefined;
}
const FIXTURE = "./fixtures/tna-web-server.mjs";
let startFixture: (options?: Record<string, unknown>) => Promise<any>;
let WORKSPACE: string;
let browser: any;
const fixtures = new Set<any>();

async function open(options: { fixture?: Record<string, unknown>; hash?: string; phone?: boolean; allow?: RegExp; locale?: string; init?: () => void } = {}) {
	const fx = await startFixture({ review: true, ...options.fixture });
	fixtures.add(fx);
	const context = await browser.newContext({
		viewport: options.phone ? { width: 390, height: 844 } : { width: 1280, height: 800 }, hasTouch: Boolean(options.phone), isMobile: Boolean(options.phone),
		locale: options.locale ?? "zh-CN", permissions: ["clipboard-read", "clipboard-write"],
	});
	context.setDefaultTimeout(6000);
	const problems: string[] = [];
	let signedIn = false;
	await context.exposeBinding("__violation", (_: unknown, v: string) => problems.push(`CSP ${v}`));
	await context.addInitScript(() => document.addEventListener("securitypolicyviolation", (e) => (window as any).__violation(`${e.violatedDirective} ${e.blockedURI}`)));
	if (options.init) await context.addInitScript(options.init);
	const page = await context.newPage();
	page.on("pageerror", (e: Error) => problems.push(e.stack ?? e.message));
	page.on("console", (m: any) => {
		if (!["error", "warning"].includes(m.type()) || (!signedIn && m.text().includes("401")) || options.allow?.test(m.text())) return;
		problems.push(m.text());
	});
	await page.goto(`${fx.url}/${options.hash ?? ""}`);
	await page.fill("#token", fx.token);
	await page.fill("#actor", "lin");
	await page.click("#login-form button");
	await page.locator("#view[data-view]").waitFor();
	signedIn = true;
	return {
		fx, page, context,
		async done() {
			assert.deepEqual(problems, []);
			await context.close();
			fixtures.delete(fx);
			await fx.close();
		},
	};
}
const go = (page: any, hash: string) => page.evaluate((h: string) => (location.hash = h), hash);
const until = async (check: () => unknown, what: string) => {
	const end = Date.now() + 8000;
	while (Date.now() < end) {
		if (await check()) return;
		await new Promise((r) => setTimeout(r, 20));
	}
	assert.fail(`等不到：${what}`);
};
const last = (fx: any, suffix: string) => fx.log.filter((e: any) => e.method !== "GET" && e.path.endsWith(suffix)).at(-1)?.body;
const hash = (page: any) => page.evaluate(() => location.hash);
const overflow = (page: any) => page.evaluate(() => document.documentElement.scrollWidth - window.innerWidth);
// 在页面里一次取完：先定位再读，中间正好重绘的话读到的是已移除的元素，文字里就没有换行
const facts = (page: any) => page.evaluate(() => [...document.querySelectorAll<HTMLElement>(".fact")].map((e) => e.innerText));
const wide = (page: any) => page.locator(".pair", { hasText: "1280×800" }).first();

describe("TNA 审阅体验", { skip: chromium ? false : "没有可用的 Playwright", concurrency: 2 }, () => {
	before(async () => {
		({ startFixture } = await import(FIXTURE));
		({ WORKSPACE } = await import("./fixtures/tna-web-review.mjs" as string));
		browser = await chromium.launch();
	});
	after(async () => {
		await browser?.close();
		for (const fx of fixtures) await fx.close();
	});

	test("第一屏回答能不能接受：没通过的排最前，点事实就到对应区块", async () => {
		const s = await open({ hash: "#/review/t-pages" });
		const { page } = s;
		await page.locator(".verdict.bad", { hasText: "先别接受" }).waitFor();
		assert.deepEqual((await facts(page)).map((t: string) => t.replace(/^\S+\n/, "")), ["1 项性能变差", "1 项未验证", "1 处检查没看住", "2 个画面有变化", "1 条标准全部通过", "独立验证通过"]);
		// 未验证的和绿勾一样大
		const size = (cls: string) => page.evaluate((c: string) => {
			// 在页面里现取：先定位再求值，中间可能正好重绘
			const e = document.querySelector<HTMLElement>(`.fact-${c}`)!;
			return [e.offsetHeight, getComputedStyle(e).fontSize, getComputedStyle(e).fontWeight];
		}, cls);
		assert.deepEqual(await size("ask"), await size("ok"));
		await page.locator(".fact-ask").first().click();
		await page.locator('[data-block="unverified"] .block-head[aria-expanded="true"]').waitFor();

		await go(page, "#/review/t-bug1");
		await page.locator(".verdict.ok", { hasText: "检查都通过了，可以接受" }).waitFor();
		await s.done();
	});

	test("截图：滑动对比、并排、放大；没变化的收成一行", async () => {
		const s = await open({ hash: "#/review/t-pages" });
		const { page } = s;
		const pair = wide(page);
		assert.match(await pair.locator(".pair-head").innerText(), /\/login[\s\S]*变了 3\.4%/);
		const range = pair.locator(".compare-range");
		await range.focus();
		await page.keyboard.press("ArrowRight");
		const refresh = async () => {
			await range.evaluate((e: HTMLElement) => (e.dataset.old = ""));
			s.fx.touch("t-pages");
		};
		const repainted = () => until(async () => await page.locator("[data-old]").count() === 0, "后台刷新后重绘");
		// 按到一半后台刷新：焦点还在，下一下照样算数
		await refresh();
		await repainted();
		await page.keyboard.press("ArrowRight");
		const at = () => pair.locator(".compare").evaluate((e: HTMLElement) => e.style.getPropertyValue("--at"));
		assert.equal(await at(), "52%");
		assert.equal(await range.inputValue(), "52");
		// 拖到一半后台刷新：不断开，松手后才重绘，停在拖到的位置
		await range.evaluate((e: HTMLElement) => e.scrollIntoView({ block: "center" }));
		const box = await range.boundingBox();
		const drag = (x: number) => page.mouse.move(box.x + box.width * x, box.y + box.height / 2);
		await drag(0.52);
		await page.mouse.down();
		await drag(0.6);
		await refresh();
		await page.waitForTimeout(500);
		await drag(0.8);
		assert.ok(Math.abs(Number(await range.inputValue()) - 80) <= 3, await range.inputValue());
		await page.mouse.up();
		await repainted();
		assert.ok(Math.abs(Number.parseInt(await at()) - 80) <= 3, await at());
		await pair.getByRole("button", { name: "并排" }).click();
		assert.equal(await pair.locator("canvas").count(), 2);
		assert.match(await page.locator(".same").innerText(), /无可见变化[\s\S]*\/ 1280×800/);
		await page.getByRole("button", { name: "看截图" }).click();
		await page.locator(".same .compare").waitFor();
		await pair.getByRole("button", { name: "放大看" }).click();
		await page.locator("dialog.viewer[open] .compare").waitFor();
		await page.keyboard.press("Escape");
		assert.equal(await page.locator("dialog.viewer[open]").count(), 0);
		await s.done();
	});

	test("在截图上框选留言：带着位置、页面和视口发出去；不框就是整个画面", async () => {
		const s = await open({ hash: "#/review/t-pages" });
		const { page, fx } = s;
		const pair = wide(page);
		await pair.getByRole("button", { name: "框选留言" }).click();
		const layer = page.locator(".region-layer");
		await layer.evaluate((e: HTMLElement) => e.scrollIntoView({ block: "center" }));
		const box = await layer.boundingBox();
		await page.mouse.move(box.x + box.width * 0.6, box.y + box.height * 0.5);
		await page.mouse.down();
		await page.mouse.move(box.x + box.width * 0.4, box.y + box.height * 0.3, { steps: 4 });
		await page.mouse.up();
		await page.getByLabel("对这块画面的意见").fill("滑块再宽一点");
		await page.locator(".comment-form").getByRole("button", { name: "添加评论" }).click();
		await until(() => last(fx, "/comments"), "评论发出");
		const { anchor, text } = last(fx, "/comments");
		assert.equal(text, "滑块再宽一点");
		assert.deepEqual([anchor.artifactId, anchor.path, anchor.viewport], ["s-la", "/login", { width: 1280, height: 800 }]);
		for (const [key, want] of Object.entries({ x: 0.4, y: 0.3, w: 0.2, h: 0.2 })) assert.ok(Math.abs(anchor.region[key] - want) < 0.01, `${key} ${anchor.region[key]}`);
		await page.locator(".noted li", { hasText: "滑块再宽一点" }).waitFor();
		assert.equal(await wide(page).locator(".region-mark.noted").count(), 2);

		await pair.getByRole("button", { name: "框选留言" }).click();
		await page.getByLabel("对这块画面的意见").fill("整体偏挤");
		await page.locator(".comment-form").getByRole("button", { name: "添加评论" }).click();
		await until(() => last(fx, "/comments").text === "整体偏挤", "第二条发出");
		assert.deepEqual(last(fx, "/comments").anchor.region, { x: 0, y: 0, w: 1, h: 1 });
		await s.done();
	});

	test("文档按成品显示，选段留言带原文；性能逐项列出前后；旧意见能看到处理没有", async () => {
		const s = await open({ hash: "#/review/t-pages" });
		const { page, fx } = s;
		const doc = page.locator(".doc");
		await doc.locator("h3", { hasText: "登录页接入说明" }).waitFor();
		assert.equal(await doc.locator("a, img, script").count(), 0, "文档里的链接不可点");
		assert.ok(await doc.locator(".doc-block.touched").count() >= 1);
		await doc.getByRole("button", { name: "评论第 2 段" }).focus();
		await page.keyboard.press("Enter");
		await page.getByLabel("对第 2 段的意见").fill("说明为什么要滑块");
		await doc.getByRole("button", { name: "添加评论" }).click();
		await until(() => last(fx, "/comments"), "评论发出");
		const { anchor } = last(fx, "/comments");
		assert.deepEqual([anchor.artifactId, anchor.path, anchor.selector], ["a-doc", "docs/login.md", "block:1"]);
		assert.match(anchor.quote, /^滑块验证组件/);
		await doc.locator(".line-comment", { hasText: "说明为什么要滑块" }).waitFor();

		const perf = page.locator(".perf-row");
		assert.match(await perf.nth(0).innerText(), /402\.6 KB → 409\.1 KB[\s\S]*在容差 5% 内/);
		assert.match(await perf.nth(1).innerText(), /820 ms → 990 ms[\s\S]*变差 20\.7%/);

		assert.match(await page.locator(".counter").innerText(), /没有靠改测试凑绿[\s\S]*故意改坏 9 处，检查发现了 8 处[\s\S]*src\/login\.tsx:24/);
		assert.match(await page.locator(".line.loose").innerText(), /disabled=\{!token\}[\s\S]*改坏了没人发现/);
		assert.equal(await page.locator(".line.loose").count(), 1);

		const comment = (text: string) => page.locator(".comments li", { hasText: text });
		assert.match(await comment("别做成灰的").innerText(), /第 2 版处理[\s\S]*提意见时[\s\S]*现在/);
		await until(async () => (await comment("别做成灰的").locator("canvas").count()) === 2, "新旧两块画面");
		assert.match(await comment("令牌要带进请求").innerText(), /所指的内容已经改了/);
		assert.match(await comment("步骤写细一点").innerText(), /没有变，请核对/);
		await s.done();
	});

	test("自己验证：步骤可复制、补丁可下载；活预览起、开、停，起不来说原因", async () => {
		const s = await open({ hash: "#/review/t-pages" });
		const { page, fx } = s;
		await page.locator(".block-repro .block-head").click();
		await page.locator(".repro").waitFor();
		assert.deepEqual(await page.locator(".repro pre").allInnerTexts(), ["git switch --detach 4f1c2ab9d0e7", "git apply t-pages.patch", "npm ci", "npm test\nnpm run test:e2e", "npm run dev -- --port 4173"]);
		await page.getByRole("button", { name: "复制全部命令" }).click();
		assert.match(await page.evaluate(() => navigator.clipboard.readText()), /^git switch[\s\S]*4173$/);
		const [download] = await Promise.all([page.waitForEvent("download"), page.getByRole("button", { name: "下载补丁" }).click()]);
		assert.equal(download.suggestedFilename(), "t-pages.patch");

		await page.getByRole("button", { name: "打开活预览" }).click();
		const link = page.locator(".live a").first();
		await link.waitFor();
		assert.deepEqual([await link.getAttribute("href"), await link.getAttribute("rel"), await link.getAttribute("target")], ["http://localhost:43117/login", "noopener noreferrer", "_blank"]);
		assert.doesNotMatch(await page.locator(".live").innerText(), /ssh/);
		await page.getByRole("button", { name: "停掉" }).click();
		await page.getByRole("button", { name: "打开活预览" }).waitFor();
		fx.db.review.previewFails = true;
		await page.getByRole("button", { name: "打开活预览" }).click();
		await page.locator(".live", { hasText: "没起来：预览命令提前退出" }).waitFor();
		fx.db.review.previewFails = false;
		fx.db.review.sameMachine = false;
		await page.getByRole("button", { name: "再试一次" }).click();
		await page.locator(".live code", { hasText: "ssh -N -L 43117:127.0.0.1:43117" }).waitFor();
		await s.done();
	});

	test("键盘流：j/k 换件，e 展开证据，r 写修改意见，a 要回车才接受，接受后到下一件", async () => {
		const s = await open({ hash: "#/review/t-pages" });
		const { page, fx } = s;
		await page.locator(".queue").waitFor();
		assert.match(await page.locator(".queue").innerText(), /待审阅 7\/7/);
		await page.keyboard.press("k");
		await until(async () => (await hash(page)) === "#/review/t-bug3", "上一件");
		await page.locator(".review h1", { hasText: "帮助中心" }).waitFor();
		await page.keyboard.press("j");
		await page.locator(".review h1", { hasText: "登录页换成滑块验证" }).waitFor();
		await page.keyboard.press("j");
		await page.locator(".flash", { hasText: "没有别的待审阅了" }).waitFor();

		// 还有必看的没看：a 带去看，不会接受
		await until(async () => {
			await page.keyboard.press("a");
			await page.waitForTimeout(400);
			return page.locator('[data-block="unverified"] .tag.quiet').count();
		}, "看过未验证项");
		assert.equal(fx.db.tasks.get("t-pages").state, "in_review");
		await page.keyboard.press("e");
		await until(async () => (await page.locator('.block-head[aria-expanded="false"]').count()) === 0, "全部展开");
		await page.keyboard.press("r");
		await until(() => page.evaluate(() => document.activeElement?.tagName === "TEXTAREA"), "光标在修改意见里");
		await page.keyboard.type("aj");
		await until(async () => (await page.getByLabel("要改什么").inputValue()) === "aj", "打字时快捷键不生效");
		await page.locator(".review h1").click();
		await page.keyboard.press("a");
		await until(() => page.evaluate(() => document.activeElement?.classList.contains("accept")), "焦点在接受按钮");
		assert.equal(fx.db.tasks.get("t-pages").state, "in_review", "a 本身不接受");
		await page.keyboard.press("Enter");
		await until(() => fx.db.tasks.get("t-pages").state === "accepted", "接受");
		// 原地换成完成卡，不自己跳走
		const card = page.locator(".done-card");
		await card.waitFor();
		assert.equal(await hash(page), "#/review/t-pages");
		assert.match(await card.innerText(), /已验收[\s\S]*个文件[\s\S]*验收标准[\s\S]*通过/);
		assert.equal(await page.locator(".action-bar").count(), 0);
		await until(() => page.evaluate(() => (document.activeElement as HTMLElement)?.dataset.key === "done-next"), "焦点在下一件");
		assert.match(await card.locator('[data-key="done-next"]').innerText(), /^下一件：\S/);
		// 点了空白处，回车照样算数
		await card.locator("h1").click();
		await page.keyboard.press("Enter");
		await until(async () => /#\/review\/t-(?!pages)/.test(await hash(page)), "到下一件");
		await page.locator(".action-bar").waitFor();
		assert.equal(await page.locator(".done-card").count(), 0);
		// 回头看验收过的那件，是平常的审阅页，不再是完成卡
		await go(page, "#/review/t-pages");
		await page.locator(".action-bar", { hasText: "已验收" }).waitFor();
		assert.equal(await page.locator(".done-card").count(), 0);
		await s.done();
	});

	test("完成卡：分支推上去了才写、能复制；没有别的事就说都处理完了", async () => {
		const s = await open({ hash: "#/review/t-bug1" });
		const { page, fx } = s;
		// 收件箱里只留这一件
		fx.hooks.inbox = { items: [], digest: [] };
		await page.reload();
		await page.locator(".action-bar .btn.accept").waitFor();
		for (let i = 0; i < 12 && await page.locator(".missing .link").count(); i++) {
			await page.keyboard.press("a");
			await page.waitForTimeout(250);
		}
		await until(async () => !(await page.locator(".btn.accept").isDisabled()), "接受可用");
		await page.locator(".btn.accept").click();
		await page.locator(".done-card").waitFor();
		assert.equal(await page.locator(".done-branch").count(), 0, "还没有推送记录，不编分支名");
		fx.touch("t-bug1", (t: any) => (t.delivery = [{ repo: "web-shop", branch: "tna/t-bug1", commit: "1".repeat(40), at: Date.now() }]));
		await page.locator(".done-branch", { hasText: "tna/t-bug1" }).waitFor();
		await page.getByRole("button", { name: "复制分支名 tna/t-bug1" }).click();
		assert.equal(await page.evaluate(() => navigator.clipboard.readText()), "tna/t-bug1");
		await page.locator(".done-end", { hasText: "都处理完了" }).waitFor();
		assert.equal(await page.locator('[data-key="done-next"]').count(), 0);
		await page.locator(".done-card .btn.primary", { hasText: "回收件箱" }).click();
		await until(async () => (await hash(page)).startsWith("#/inbox"), "回收件箱");
		await s.done();
	});

	test("不可撤销的任务：a 只到第二步的勾选框，不替人确认", async () => {
		const s = await open({ hash: "#/review/t-purge" });
		const { page, fx } = s;
		fx.touch("t-purge", (t: any) => (t.reviewConfirmations = ["zhao"]));
		await page.locator(".second-step").waitFor();
		for (let i = 0; i < 6 && await page.locator(".missing .link").count(); i++) {
			await page.keyboard.press("a");
			await page.waitForTimeout(250);
		}
		await page.keyboard.press("a");
		await until(() => page.evaluate(() => (document.activeElement as HTMLInputElement)?.type === "checkbox"), "焦点在勾选框");
		assert.equal(await page.locator(".second-step input").isChecked(), false);
		assert.equal(fx.db.tasks.get("t-purge").state, "in_review");
		await s.done();
	});

	test("批量卡：共性看一次、差异逐个列；去掉一件；没单独看过的不能混进去", async () => {
		const s = await open({ hash: "#/inbox" });
		const { page, fx } = s;
		fx.touch("t-bug2", (t: any) => {
			fx.db.blobs.get("a-bug2").body += "diff --git a/sites/club/src/extra.ts b/sites/club/src/extra.ts\n--- a/sites/club/src/extra.ts\n+++ b/sites/club/src/extra.ts\n@@ -1,0 +1,1 @@\n+export const extra = 1;\n";
			t.changeGroups[0].files.push("sites/club/src/extra.ts");
		});
		await page.getByRole("button", { name: "合成一张卡审" }).click();
		await page.locator('#view[data-view="batch"] .batch-task').first().waitFor();
		assert.equal(await page.locator(".batch-review > .block .file").count(), 1, "共性改动只出现一次");
		assert.match(await page.locator(".also-paths").innerText(), /shop[\s\S]*club[\s\S]*help/);
		const task = (id: string) => page.locator(`[data-task="${id}"]`);
		assert.match(await task("t-bug2").innerText(), /extra\.ts/);
		assert.match(await task("t-bug1").innerText(), /除了共性改动，没有别的/);
		fx.touch("t-bug3", (t: any) => t.risk.unverified.push("帮助站没有跑端到端"));
		await task("t-bug3").getByText("帮助站没有跑端到端").waitFor();
		assert.match(await task("t-bug3").innerText(), /不在本批/);
		await task("t-bug1").getByRole("checkbox").uncheck();
		await page.getByRole("button", { name: "接受选中的 1 件" }).click();
		await task("t-bug2").locator(".ok-text").waitFor();
		assert.deepEqual(["t-bug1", "t-bug2", "t-bug3"].map((id) => fx.db.tasks.get(id).state), ["in_review", "accepted", "in_review"]);

		// 单独看过必看项之后可以进批量
		await go(page, "#/review/t-bug3");
		await page.locator(".missing .link").first().click();
		await page.locator('[data-block="unverified"] .tag.quiet').waitFor();
		await go(page, "#/batch/t-bug1,t-bug3");
		await page.getByRole("button", { name: /接受选中的/ }).click();
		await until(() => fx.db.tasks.get("t-bug3").state === "accepted", "看过的也能一起接受");
		assert.equal(last(fx, "/batch/accept").items.find((i: any) => i.taskId === "t-bug3").inspected.includes("unverified"), true);
		await s.done();
	});

	test("方案稿：图片、文档直接看；网页稿只在点开后进无权限的框，脚本跑不了；大图里能直接选", async () => {
		const s = await open({ hash: "#/task/t-mock", allow: /Blocked script execution/ });
		const { page, fx } = s;
		await page.locator(".previews canvas").waitFor();
		assert.match(await page.locator(".previews .doc-body").innerText(), /一步完成/);
		assert.equal(await page.locator("iframe").count(), 0);
		await page.getByRole("button", { name: "放大看方案 3" }).click();
		const frame = page.locator("dialog.viewer iframe");
		await frame.waitFor();
		assert.equal(await frame.getAttribute("sandbox"), "");
		assert.match(await frame.getAttribute("src"), /^\/tna-sandbox\/[\w-]{43}$/);
		await page.frameLocator("dialog.viewer iframe").locator("h1", { hasText: "弹窗" }).waitFor();
		assert.equal(await page.evaluate(() => (window as any).__escaped), undefined);
		await page.keyboard.press("ArrowLeft");
		await page.locator("dialog.viewer h4, dialog.viewer h3").first().waitFor();
		assert.equal(await frame.count(), 0);
		await page.locator("dialog.viewer").getByRole("button", { name: "就选这个" }).click();
		await until(() => last(fx, "/resolve"), "决定发出");
		assert.equal(last(fx, "/resolve").option, 1);
		await s.done();
	});

	test("接管：给出路径、cd 命令和编辑器链接，改完提交进审阅；在别的机器上只说明原因", async () => {
		const s = await open({ hash: "#/task/t-running" });
		const { page, fx } = s;
		await page.getByRole("button", { name: "接管" }).first().click();
		const panel = page.locator(".takeover");
		await panel.waitFor();
		await panel.getByText(WORKSPACE).waitFor();
		await panel.getByRole("button", { name: "复制 cd 命令" }).click();
		assert.equal(await page.evaluate(() => navigator.clipboard.readText()), `cd '${WORKSPACE}'`);
		assert.deepEqual(await panel.locator("a").evaluateAll((els: HTMLAnchorElement[]) => els.map((e) => e.getAttribute("href"))), [
			"vscode://file/home/lin/tna%20workspaces/t-running", "cursor://file/home/lin/tna%20workspaces/t-running", "zed://file/home/lin/tna%20workspaces/t-running", "idea://open?file=%2Fhome%2Flin%2Ftna%20workspaces%2Ft-running",
		]);
		await panel.getByRole("button", { name: "改完了，提交结果" }).click();
		await until(() => page.evaluate(() => document.activeElement?.tagName === "TEXTAREA"), "光标在说明里");
		await page.keyboard.type("手工补了示例");
		await page.getByRole("button", { name: "确定提交结果" }).click();
		await until(() => fx.db.tasks.get("t-running").state === "in_review", "进入审阅");

		fx.db.review.workspace = "remote";
		fx.touch("t-gray", (t: any) => Object.assign(t, { state: "running", ownership: { ...t.ownership, executor: "human:lin" } }));
		await go(page, "#/task/t-gray");
		await page.locator(".takeover", { hasText: "工作区在服务器上" }).waitFor();
		assert.equal(await page.locator(".takeover a").count(), 0);
		await s.done();
	});

	test("语音：先提示会传给厂商，识别结果落进输入框，不自动发送；不支持的浏览器没有按钮", async () => {
		const s = await open({
			hash: "#/inbox",
			init: () => {
				class Fake extends EventTarget {
					lang = "";
					start() {
						(window as any).__voice = this;
					}
					stop() {
						this.dispatchEvent(new Event("end"));
					}
					abort() {}
				}
				(window as any).webkitSpeechRecognition = Fake;
				(window as any).SpeechRecognition = Fake;
			},
		});
		const { page, fx } = s;
		await page.locator("textarea.delegate-text").fill("先说一句");
		await page.getByRole("button", { name: "说出来" }).click();
		assert.match(await page.locator(".voice-notice").innerText(), /传给浏览器厂商/);
		assert.equal(await page.evaluate(() => (window as any).__voice), undefined, "没同意前不开麦");
		await page.getByRole("button", { name: "知道了，开始说" }).click();
		await until(() => page.evaluate(() => (window as any).__voice?.lang === "zh-CN"), "按界面语言听");
		await page.evaluate(() => (window as any).__voice.dispatchEvent(Object.assign(new Event("result"), { results: [[{ transcript: "修一下登录页" }]] })));
		await until(async () => (await page.locator("textarea.delegate-text").inputValue()) === "先说一句 修一下登录页", "识别结果落进输入框");
		await page.getByRole("button", { name: "停止听写" }).click();
		await page.locator(".voice-notice").waitFor({ state: "detached" });
		assert.equal(last(fx, "/messages"), undefined, "识别完不自动发送");
		await s.done();

		const bare = await open({ hash: "#/inbox", init: () => {
			delete (window as any).webkitSpeechRecognition;
			delete (window as any).SpeechRecognition;
		} });
		await bare.page.locator(".delegate").waitFor();
		assert.equal(await bare.page.locator(".voice").count(), 0);
		await bare.done();
	});

	test("手机：深度审阅提示去电脑；diff 行点一下就能留言；没有横向溢出，按钮够大", async () => {
		const s = await open({ phone: true, hash: "#/review/t-auth" });
		const { page, fx } = s;
		await page.locator(".phone-only", { hasText: "建议到电脑上审" }).waitFor();
		await go(page, "#/review/t-pages");
		await page.locator(".doc").waitFor();
		assert.equal(await page.locator(".phone-only", { hasText: "建议到电脑上审" }).count(), 0);
		await page.locator(".line.add", { hasText: "CaptchaSlider" }).tap();
		await page.getByLabel("对第 23 行的意见").fill("少个占位");
		await page.locator(".comment-form").getByRole("button", { name: "添加评论" }).tap();
		await until(() => last(fx, "/comments")?.anchor?.line === 23, "行评论发出");
		for (const at of ["#/review/t-pages", "#/task/t-mock", "#/batch/t-bug1,t-bug2,t-bug3"]) {
			await go(page, at);
			await page.locator(".review .block, .previews canvas").first().waitFor();
			await page.waitForTimeout(200);
			assert.ok(await overflow(page) <= 0, at);
			const small = await page.evaluate(() => [...document.querySelectorAll<HTMLElement>("#view button")].filter((e) => e.offsetParent && !(e as HTMLButtonElement).disabled)
				.map((e) => [e.textContent || e.getAttribute("aria-label"), e.getBoundingClientRect()] as const).filter(([, r]) => r.height < 43.5 || r.width < 43.5).map(([t, r]) => `${t} ${r.width}x${r.height}`));
			assert.deepEqual(small, [], at);
		}
		await s.done();
	});

	test("英文界面：审阅、批量、方案、接管都没有漏译", async () => {
		const s = await open({ locale: "en-US", hash: "#/review/t-pages" });
		const { page } = s;
		await page.locator(".verdict", { hasText: "Don't accept yet" }).waitFor();
		await page.locator(".block-repro .block-head").click();
		await page.locator(".repro").waitFor();
		assert.match(await page.locator(".block-repro").innerText(), /How to check it yourself[\s\S]*Download the change/);
		assert.match(await page.locator(".pair-head").first().innerText(), /Changed by 9\.1%/);
		await go(page, "#/batch/t-bug1,t-bug2,t-bug3");
		await page.locator(".verdict", { hasText: "3 can be accepted together" }).waitFor();
		await s.done();
	});
});
