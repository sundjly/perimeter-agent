/** 浏览器端到端：真实 Chromium 对着假服务端走完主要流程。要求零控制台错误、零 CSP 违规。 */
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
let hostileMarker: string;
let browser: any;
/** 断言失败时场景里的 close 走不到，这里兜底，否则假服务端让测试进程退不出去 */
const fixtures = new Set<any>();

interface Session {
	fx: any;
	page: any;
	problems: string[];
	/** 刷新并重新登录 */
	reload(): Promise<void>;
	close(): Promise<void>;
}

async function open(options: { fixture?: Record<string, unknown>; viewport?: { width: number; height: number }; hash?: string; login?: boolean; allow?: number[]; allowNetwork?: string; locale?: string; init?: () => void } = {}): Promise<Session> {
	const fx = await startFixture(options.fixture);
	fixtures.add(fx);
	const viewport = options.viewport ?? { width: 1280, height: 800 };
	const mobile = viewport.width < 600;
	const context = await browser.newContext({ viewport, hasTouch: mobile, isMobile: mobile, locale: options.locale ?? "zh-CN" });
	context.setDefaultTimeout(5000);
	const problems: string[] = [];
	// 令牌只在内存里：打开和刷新页面后先收到一次 401，再登录
	let signedIn = options.login === false;
	await context.exposeBinding("__violation", (_: unknown, v: string) => problems.push(`CSP ${v}`));
	await context.addInitScript(() => document.addEventListener("securitypolicyviolation", (e) => (window as any).__violation(`${e.violatedDirective} ${e.blockedURI}`)));
	if (options.init) await context.addInitScript(options.init);
	const page = await context.newPage();
	page.on("pageerror", (e: Error) => problems.push(e.stack ?? e.message));
	page.on("dialog", (d: any) => {
		problems.push(`dialog ${d.message()}`);
		void d.dismiss();
	});
	page.on("console", (m: any) => {
		if (m.type() !== "error" && m.type() !== "warning") return;
		// 只放过本场景里故意制造的状态码
		const status = /status of (\d{3})/.exec(m.text())?.[1];
		if (!signedIn && status === "401") return;
		if (options.allowNetwork && m.text().includes(options.allowNetwork)) return;
		if (!status || !options.allow?.includes(Number(status))) problems.push(m.text());
	});
	const signIn = async () => {
		await page.fill("#token", fx.token);
		await page.fill("#actor", "lin");
		await page.click("#login-form button");
		await page.locator("#view[data-view]").waitFor();
		signedIn = true;
	};
	await page.goto(`${fx.url}/${options.hash ?? ""}`);
	if (options.login !== false) await signIn();
	return {
		fx, page, problems,
		async reload() {
			signedIn = false;
			await page.reload();
			await page.locator("#view[data-view]").waitFor();
			signedIn = true;
		},
		async close() {
			await context.close();
			fixtures.delete(fx);
			await fx.close();
		},
	};
}

const go = async (page: any, hash: string) => {
	// 同名视图之间切换时旧内容还在，会让下面的等待提前通过；先离开再进
	if (await page.locator(`#view[data-view="${hash.split("/")[1]}"]`).count()) {
		await page.evaluate(() => (location.hash = "#/inbox"));
		await page.locator('#view[data-view="inbox"]').waitFor();
	}
	await page.evaluate((h: string) => (location.hash = h), hash);
	await page.locator(`#view[data-view="${hash.split("/")[1]}"] > :not(p.empty)`).first().waitFor();
};
const until = async (check: () => unknown, what: string) => {
	for (let i = 0; i < 250; i++) {
		if (await check()) return;
		await new Promise((r) => setTimeout(r, 20));
	}
	assert.fail(`等不到：${what}`);
};
const writes = (fx: any, suffix: string) => fx.log.filter((e: any) => e.method !== "GET" && e.path.endsWith(suffix));
const state = (fx: any, id: string) => fx.db.tasks.get(id).state;
const acceptButton = (page: any) => page.locator(".action-bar .btn.accept");
const expand = async (page: any, block: string) => {
	const head = page.locator(`[data-block="${block}"] .block-head`);
	if ((await head.getAttribute("aria-expanded")) !== "true") await head.click();
	await page.locator(`[data-block="${block}"] .tag.quiet`).waitFor();
};
const overflow = (page: any) => page.evaluate(() => document.documentElement.scrollWidth - window.innerWidth);
const smallTargets = (page: any) => page.evaluate(() => [...document.querySelectorAll<HTMLElement>("button, input, select, textarea, summary, nav a, label.check")]
	.filter((el) => el.offsetParent !== null && !["checkbox", "radio"].includes((el as HTMLInputElement).type))
	.map((el) => ({ text: (el.textContent || el.getAttribute("aria-label") || el.tagName).slice(0, 20), box: el.getBoundingClientRect() }))
	.filter((x) => x.box.width > 0 && (x.box.height < 43.5 || x.box.width < 43.5))
	.map((x) => `${x.text} ${Math.round(x.box.width)}x${Math.round(x.box.height)}`));

describe("TNA 界面", { skip: chromium ? false : "没有可用的 Playwright", concurrency: 4 }, () => {
	before(async () => {
		({ startFixture, HOSTILE: hostileMarker } = await import(FIXTURE));
		browser = await chromium.launch();
	});
	after(async () => {
		await browser?.close();
		for (const fx of fixtures) await fx.close();
	});

	test("主流程：登录、收件箱、决策、委派、契约、审阅、R3、清单", async () => {
		const s = await open({ login: false, allow: [401] });
		const { page, fx } = s;
		await page.fill("#token", fx.token);
		await page.fill("#actor", "lin");
		await page.click("#login-form button");
		await page.locator(".item-row").first().waitFor();

		await page.keyboard.press("j");
		await page.keyboard.press("j");
		await page.keyboard.press("k");
		assert.equal(await page.evaluate(() => document.activeElement === document.querySelector("#view [data-row]")), true);

		const decision = page.locator('li[data-id="decision:t-decide:d-1"]');
		assert.match(await decision.innerText(), /阻塞 2 个任务[\s\S]*推荐[\s\S]*不回应，按「加兼容层」处理/);
		await decision.locator(".btn.option").nth(1).click();
		await until(() => state(fx, "t-decide") === "running", "决策生效");
		assert.equal(writes(fx, "/resolve")[0].body.option, 1);
		await decision.waitFor({ state: "detached" });

		// 委派：归属不明 → 选新任务 → 撤销
		await page.fill(".delegate-text", "验证码在小程序里也要换");
		await page.click('.delegate button[type="submit"]');
		await page.locator(".candidates").waitFor();
		assert.match(await page.locator(".delegate-result").innerText(), /归到哪里[\s\S]*55%/);
		await page.locator(".candidates .btn.primary").click();
		await page.getByRole("button", { name: "撤销" }).click();
		await page.locator(".delegate-result", { hasText: "已撤销" }).waitFor();
		await page.fill(".delegate-text", "首页改版加一个公告条");
		await page.press(".delegate-text", "Enter");
		await page.locator(".delegate-result", { hasText: "新建了任务" }).waitFor();

		await go(page, "#/contract/t-contract");
		assert.ok((await page.locator(".questions").boundingBox()).y < (await page.locator(".criteria-edit").boundingBox()).y, "待澄清问题排在最前");
		assert.equal(await page.locator(".criterion-edit code").first().isVisible(), false);
		await page.locator(".criterion-edit textarea").first().fill("导出金额与订单一致");
		await page.getByLabel("新的验收标准").fill("导出有审计记录");
		await page.getByLabel("检查方式").selectOption("1");
		await page.getByRole("button", { name: "添加", exact: true }).click();
		await page.getByRole("button", { name: "确认并开始" }).click();
		assert.equal(writes(fx, "/confirm").length, 0, "没选规模不提交");
		assert.equal(await page.evaluate(() => (document.activeElement as HTMLElement).dataset.key), "size:S", "带到缺的那一栏");
		await page.getByRole("radio", { name: /M/ }).check();
		await page.getByRole("button", { name: "确认并开始" }).click();
		await until(() => state(fx, "t-contract") === "ready", "契约确认");
		const confirmed = writes(fx, "/confirm")[0].body;
		assert.deepEqual(confirmed.criteria.map((c: any) => [c.id, c.checkId]), [["c1", undefined], ["c2", undefined], ["c3", undefined], [undefined, "lint"]]);
		assert.ok(confirmed.tookMs > 0 && !("command" in confirmed.criteria[0]));
		assert.equal(fx.db.tasks.get("t-contract").contract.criteria[0].command, "npm run test:export");

		// 审阅卡：第一屏有结论、风险、标准、未验证项、操作
		await page.locator('#view[data-view="task"]').waitFor();
		await go(page, "#/review/t-auth");
		await page.locator(".block-changes canvas").nth(1).waitFor();
		const firstScreen = await page.evaluate(() => [".verdict", ".block-risk .reasons", ".block-criteria .block-head", ".block-unverified ul.unverified", ".action-bar .actions"]
			.filter((selector) => {
				const box = document.querySelector(selector)?.getBoundingClientRect();
				return !box || box.top < 0 || box.bottom > 800;
			}));
		assert.deepEqual(firstScreen, [], "这些内容应在第一屏");
		assert.match(await page.locator(".verdict").innerText(), /2 项未验证/);
		assert.equal(await page.locator(".verdict.ok").count(), 0);
		assert.equal(await acceptButton(page).isDisabled(), true);
		for (const block of ["criteria", "unverified", "risk", "notes", "verifier"]) {
			assert.equal(await page.locator(`[data-block="${block}"] .block-head`).getAttribute("aria-expanded"), "false", `${block} 默认收起`);
		}

		// 行内评论
		await page.getByRole("button", { name: "评论第 41 行" }).first().click();
		await page.getByLabel("对第 41 行的意见").fill("这里要记日志");
		await page.getByRole("button", { name: "添加评论" }).click();
		await page.locator(".line-comment", { hasText: "这里要记日志" }).waitFor();
		const comment = writes(fx, "/comments")[0].body;
		assert.equal(comment.anchor.path, "src/auth/login.ts");
		assert.equal(comment.anchor.line, 41);

		// 大文件默认收起，打开后分段渲染
		const lock = page.getByRole("button", { name: /package-lock\.json/ });
		assert.equal(await lock.getAttribute("aria-expanded"), "false");
		await lock.click();
		await page.getByRole("button", { name: /再显示 300 行/ }).waitFor();
		assert.ok((await page.locator(".line").count()) < 400);

		await expand(page, "criteria");
		await expand(page, "risk");
		assert.match(await page.locator(".missing").innerText(), /未验证项[\s\S]*独立验证/);
		assert.equal(await acceptButton(page).isDisabled(), true);
		for (const block of ["unverified", "notes", "verifier"]) await expand(page, block);
		await until(async () => !(await acceptButton(page).isDisabled()), "接受可用");
		await acceptButton(page).click();
		await until(() => state(fx, "t-auth") === "accepted", "验收");
		const accepted = writes(fx, "/accept")[0].body;
		for (const block of ["criteria", "unverified", "risk", "notes", "verifier", "changes"]) assert.ok(accepted.inspected.includes(block), block);
		assert.ok(accepted.attentionMs > 0);

		// R3：双击只算一次；第二步是单独的动作
		await go(page, "#/review/t-purge");
		assert.equal(await acceptButton(page).isDisabled(), true);
		await expand(page, "risk");
		await expand(page, "changes");
		await until(async () => !(await acceptButton(page).isDisabled()), "第一步可用");
		await acceptButton(page).dblclick();
		await page.locator(".second-step").waitFor();
		assert.equal(writes(fx, "t-purge/accept").length, 1);
		assert.equal(state(fx, "t-purge"), "in_review");
		assert.equal(await page.locator(".done-card").count(), 0);
		const step = await page.locator(".second-step").innerText();
		assert.match(step, /删除数据[\s\S]*无法恢复[\s\S]*只会推送分支/, "不可逆类别排在最前");
		assert.doesNotMatch(step, /会执行上述操作/);
		const final = page.getByRole("button", { name: "确认并验收" });
		assert.equal(await final.isDisabled(), true);
		assert.equal(await acceptButton(page).count(), 0, "第一步按钮不留在原处");
		await page.locator(".second-step input").check();
		await until(async () => !(await final.isDisabled()), "第二步解锁");
		await final.click();
		await until(() => state(fx, "t-purge") === "accepted", "R3 验收");
		// 两次确认：最后一次之后才出完成卡
		await page.locator(".done-card").waitFor();
		const keys = writes(fx, "t-purge/accept").map((e: any) => e.headers["idempotency-key"]);
		assert.equal(new Set(keys).size, 2);

		// 清单剔除 → 重跑提示
		fx.touch("t-login", (t: any) => (t.manifests = ["m-auth"]));
		fx.db.tasks.get("t-auth").state = "in_review";
		await go(page, "#/context/m-auth/t-auth");
		assert.match(await page.locator(".memory-item").nth(1).innerText(), /有新版本[\s\S]*影响：补充埋点/);
		await page.getByLabel("搜索没带上的记忆").fill("Node 18");
		await page.getByRole("button", { name: "构建使用 Node 18" }).click();
		await page.locator(".answer", { hasText: "已过期" }).waitFor();
		await page.locator(".memory-item").first().getByRole("button", { name: "剔除" }).click();
		await page.locator(".flash", { hasText: "重跑" }).waitFor();
		await page.locator(".memory-item.removed").waitFor();
		await page.getByRole("button", { name: "看最新的" }).click();
		await until(async () => (await page.locator(".memory-item").count()) === 2, "新清单");
		assert.equal(state(fx, "t-auth"), "running");

		assert.deepEqual(s.problems, []);
		await s.close();
	});

	test("批量接受、任务详情、记忆库、驾驶舱", async () => {
		const s = await open();
		const { page, fx } = s;
		await page.getByRole("button", { name: "一起看结论" }).click();
		await page.getByRole("button", { name: "接受这 3 个" }).click();
		await until(async () => (await page.locator(".batch-list .ok-text").count()) === 3, "逐条结果");
		assert.equal(state(fx, "t-bug3"), "accepted");
		assert.deepEqual(writes(fx, "/batch/accept")[0].body.items.map((i: any) => i.inspected), [[], [], []]);

		await go(page, "#/task/t-failed");
		assert.match(await page.locator(".timeline").innerText(), /创建任务/);
		await page.getByRole("button", { name: "查看简报" }).click();
		await page.locator(".copyable textarea").waitFor();
		await page.getByRole("button", { name: "重试", exact: true }).click();
		await page.getByLabel("重试原因").fill("依赖源已修好");
		await page.getByRole("button", { name: "确定重试" }).click();
		await until(() => state(fx, "t-failed") === "ready", "重试");

		await go(page, "#/task/t-auto");
		await page.getByRole("button", { name: "报告缺陷" }).click();
		await page.getByLabel("验收后发现了什么问题").fill("链接失效");
		await page.getByRole("button", { name: "确定报告缺陷" }).click();
		await page.getByRole("button", { name: "没问题" }).click();
		await until(() => writes(fx, "/spot-checks/t-auto").length === 1, "抽检");

		await go(page, "#/memory");
		await page.locator('[data-id="mem-react"]').getByRole("button", { name: "确认", exact: true }).click();
		await until(() => fx.db.memories.get("mem-react").status === "active", "记忆确认");
		await page.locator('[data-id="mem-track2"]').getByRole("button", { name: "历史" }).click();
		await page.locator(".history li").nth(1).waitFor();
		const old = page.locator('[data-id="mem-old"]');
		await old.getByRole("button", { name: "删除", exact: true }).click();
		assert.equal(fx.db.memories.has("mem-old"), true, "删除要二次确认");
		await old.getByRole("button", { name: "确定删除" }).click();
		await old.waitFor({ state: "detached" });
		await page.getByRole("button", { name: "导出我的记忆" }).click();
		assert.match(await page.locator(".copyable textarea").inputValue(), /"owner": "lin"/);

		await go(page, "#/cockpit");
		assert.match(await page.locator("table").innerText(), /暂无数据/);
		assert.match(await page.locator('[data-id="pr-1"] .payload').innerText(), /npm run test:flags -- --strict/);
		await page.locator('[data-id="pr-1"]').getByRole("button", { name: "确认生效" }).click();
		await until(() => fx.db.proposals[0].status === "confirmed", "提议确认");
		await page.getByRole("button", { name: "回滚", exact: true }).click();
		await page.getByLabel("回滚原因").fill("先停一停");
		await page.getByRole("button", { name: "确定回滚" }).click();
		await until(() => fx.db.grants[0].status === "revoked", "回滚");

		assert.deepEqual(s.problems, []);
		await s.close();
	});

	test("409 保留输入并说明变化；丢失的响应用同一幂等键重试", async () => {
		const s = await open({ hash: "#/review/t-auth", allow: [409, 503] });
		const { page, fx } = s;
		await page.getByRole("button", { name: "要求修改" }).click();
		await page.getByLabel("要改什么").fill("补上老版本的提示文案");
		fx.bump("t-auth", (t: any) => t.risk.unverified.push("新发现的缺口"));
		await page.getByRole("button", { name: "提交修改要求" }).click();
		const notice = page.locator(".notice[role=alert]");
		await notice.waitFor();
		assert.match(await notice.innerText(), /没有执行[\s\S]*未验证项有变化/);
		assert.equal(await page.getByLabel("要改什么").inputValue(), "补上老版本的提示文案");
		assert.equal(state(fx, "t-auth"), "in_review");

		// R3 第一次确认的响应丢了：重试不能被算成第二次
		await go(page, "#/review/t-purge");
		await expand(page, "risk");
		await expand(page, "changes");
		let lost = false;
		fx.hooks.fail = (e: any) => (!lost && e.path.endsWith("/accept") ? ((lost = true), "after") : undefined);
		await until(async () => !(await acceptButton(page).isDisabled()), "可接受");
		// 服务端已执行但没发事件给本页之前就重试
		fx.hooks.delay = async (e: any) => {
			if (e.path.endsWith("/card")) await new Promise((r) => setTimeout(r, 600));
		};
		await acceptButton(page).click();
		await page.locator(".flash.bad").waitFor();
		// 点之前事件可能已经到了，按钮随之换掉：那就不用重试
		if ((await acceptButton(page).count()) > 0 && !(await acceptButton(page).isDisabled())) await acceptButton(page).click({ timeout: 1500 }).catch(() => {});
		await page.locator(".second-step").waitFor();
		assert.equal(fx.db.tasks.get("t-purge").reviewConfirmations.length, 1);
		assert.equal(state(fx, "t-purge"), "in_review");
		const keys = writes(fx, "t-purge/accept").map((e: any) => e.headers["idempotency-key"]);
		assert.equal(new Set(keys).size, 1);

		assert.deepEqual(s.problems, []);
		await s.close();
	});

	test("事件流：断线重连、后台刷新收起变过的区块、乱序响应不覆盖", async () => {
		// 掐断事件流时 Chromium 自己会记一条网络错误
		const s = await open({ hash: "#/review/t-auth", allowNetwork: "ERR_INCOMPLETE_CHUNKED_ENCODING" });
		const { page, fx } = s;
		await page.locator('#conn[data-status="live"]').waitFor();
		await expand(page, "unverified");
		fx.touch("t-auth", (t: any) => t.risk.unverified.push("后台新增的缺口"));
		await page.locator(".notice", { hasText: "内容刚刚更新" }).waitFor();
		assert.equal(await page.locator('[data-block="unverified"] .block-head').getAttribute("aria-expanded"), "false");
		assert.match(await page.locator(".block-unverified").innerText(), /后台新增的缺口[\s\S]*/);
		assert.match(await page.locator(".block-unverified").innerText(), /接受前要看/);

		assert.equal(fx.log.filter((e: any) => e.path === "/stream")[0].since, 0, "首次订阅不带游标");
		fx.dropStreams();
		await page.locator('#conn[data-status="retrying"]').waitFor();
		await page.locator('#conn[data-status="live"]').waitFor();
		fx.touch("t-auth", (t: any) => (t.title = "改过标题"));
		await page.locator("#view h1", { hasText: "改过标题" }).waitFor();

		let release: (() => void) | undefined;
		fx.hooks.delay = (e: any) => (e.path === "/tasks/t-purge/card" ? new Promise<void>((r) => (release = r)) : undefined);
		await page.evaluate(() => (location.hash = "#/review/t-purge"));
		await until(() => release, "慢请求发出");
		await go(page, "#/review/t-bug1");
		release!();
		await page.waitForTimeout(150);
		assert.match(await page.locator("#view h1").innerText(), /商城站重复提交/);

		assert.deepEqual(s.problems, []);
		await s.close();
	});

	test("侧栏与 ⌘K：分组、按项目看、跳到该去的页面", async () => {
		const s = await open();
		const { page } = s;
		const group = (name: string) => page.locator(".side-group", { has: page.locator(".side-group-head", { hasText: name }) });
		await group("需要你").locator(".side-row").first().waitFor();
		await group("进行中").locator(".side-row", { hasText: "整理账户注销的接口文档" }).waitFor();
		assert.equal(await page.locator("#nav-count").innerText(), await page.locator('.inbox .chip[aria-pressed="true"] .chip-count').innerText());

		await page.locator("#tasks .chip", { hasText: "支付中台" }).click();
		await until(async () => (await page.locator("#tasks").innerText()).includes("升级支付回调") && !(await page.locator("#tasks").innerText()).includes("清理 90 天前"), "只看一个项目");
		await page.locator("#tasks .chip", { hasText: "全部" }).click();
		// 等审阅的直接到审阅卡，不用先进任务页再点一次
		await page.locator(".side-row", { hasText: "清理 90 天前" }).click();
		await page.locator('#view[data-view="review"] .verdict').waitFor();
		assert.equal(await page.locator('.side-row[aria-current="page"]').innerText().then((t: string) => t.includes("清理 90 天前")), true);

		await page.keyboard.press("Control+b");
		assert.equal(await page.locator("#side").isVisible(), false);
		await page.keyboard.press("Control+k");
		await page.keyboard.type("注销");
		await page.keyboard.press("Enter");
		await page.locator('#view[data-view="task"] .timeline').waitFor();
		assert.match(page.url(), /t-running$/);
		assert.equal(await page.locator("#palette").evaluate((el: HTMLDialogElement) => el.open), false);
		await page.keyboard.press("Control+b");
		assert.equal(await page.locator("#side").isVisible(), true);
		assert.deepEqual(s.problems, []);
		await s.close();
	});

	test("数字键只选中决策选项，回车才生效；过程步骤点开才看", async () => {
		const s = await open({ hash: "#/task/t-decide" });
		const { page, fx } = s;
		const options = page.locator(".ask-dock .btn.option");
		await options.first().waitFor();
		const steps = page.locator(".steps-head").first();
		assert.equal(await page.locator(".steps-body").count(), 0);
		await steps.click();
		await page.locator(".steps-body li").first().waitFor();

		await page.locator("#view").focus();
		await page.keyboard.press("2");
		assert.equal(await options.nth(1).evaluate((el: Element) => el === document.activeElement), true);
		await page.waitForTimeout(100);
		assert.equal(writes(fx, "/decide").length + writes(fx, "/decisions").length, 0);
		assert.equal(state(fx, "t-decide"), "waiting", "只按数字不算决定");
		await page.keyboard.press("Enter");
		await until(() => state(fx, "t-decide") === "running", "回车确认");
		assert.deepEqual(s.problems, []);
		await s.close();
	});

	test("委派框：任务页直接补充给这个任务，也能改成交办别的；审阅页按 C 弹出", async () => {
		const s = await open({ hash: "#/task/t-running" });
		const { page, fx } = s;
		await page.locator(".timeline").waitFor();
		await page.fill(".delegate-text", "示例用 curl 写");
		await page.press(".delegate-text", "Shift+Enter");
		assert.equal(writes(fx, "/messages").length, 0, "Shift+回车只换行");
		await page.press(".delegate-text", "Enter");
		await page.locator(".delegate-result", { hasText: "已补充给" }).waitFor();
		assert.equal(writes(fx, "/messages")[0].body.taskId, "t-running");
		await page.locator(".delegate-result .close").click();

		await page.selectOption('.delegate-tools select[aria-label="发给谁"]', "auto");
		await page.fill(".delegate-text", "另外查一下验证码");
		await page.press(".delegate-text", "Enter");
		await until(() => writes(fx, "/messages").length === 2, "第二条消息");
		assert.equal(writes(fx, "/messages")[1].body.taskId, undefined);

		await go(page, "#/review/t-purge");
		assert.equal(await page.locator("#delegate").isVisible(), false, "审阅页底部留给操作条");
		await page.keyboard.press("c");
		await page.locator("#delegate.sheet .delegate-text").waitFor();
		assert.equal(await page.locator(".delegate-text").evaluate((el: Element) => el === document.activeElement), true, "弹出后直接能写");
		await page.keyboard.press("Escape");
		await until(async () => !(await page.locator("#delegate").isVisible()), "Esc 关闭");
		assert.deepEqual(s.problems, []);
		await s.close();
	});

	test("失败的任务：底部说明由人决定，一步到重试原因", async () => {
		const s = await open({ hash: "#/task/t-failed" });
		const { page, fx } = s;
		await page.getByRole("button", { name: "写明原因再试" }).click();
		await page.waitForFunction(() => (document.activeElement as HTMLElement)?.dataset.key === "task:t-failed:retry:reason");
		await page.keyboard.type("私有源已配好");
		await page.getByRole("button", { name: "确定重试" }).click();
		await until(() => writes(fx, "/retry").length === 1, "重试");
		assert.equal(writes(fx, "/retry")[0].body.reason, "私有源已配好");
		assert.deepEqual(s.problems, []);
		await s.close();
	});

	test("手机：无横向滚动、点按区域足够大、决策与 R3 审阅可完成", async () => {
		const s = await open({ viewport: { width: 390, height: 844 } });
		const { page, fx } = s;
		await page.locator(".item-row").first().waitFor();
		assert.equal(await overflow(page), 0);
		assert.deepEqual(await smallTargets(page), []);
		await page.locator('header [data-do="side"]').tap();
		await page.locator(".side-row").first().waitFor();
		assert.deepEqual(await smallTargets(page), [], "抽屉里的点按区域");
		await page.locator(".scrim").tap({ position: { x: 370, y: 400 } });
		await until(async () => !(await page.locator("#side").isVisible()), "点外面收起抽屉");
		// 事件流接通后会重读一次并重绘；点按落在重绘当中会丢，等它过去
		await until(() => fx.log.filter((e: any) => e.path === "/inbox").length >= 2, "接通后的重读");
		await page.waitForTimeout(100);
		await page.locator('li[data-id="decision:t-decide:d-1"] .btn.option').first().tap();
		await until(() => state(fx, "t-decide") === "running", "手机决策");

		for (const hash of ["#/contract/t-contract", "#/task/t-auth", "#/context/m-auth/t-auth", "#/memory", "#/cockpit", "#/trace/t-login", "#/trace/t-auth", "#/observe", "#/metrics", "#/admin/members", "#/admin/tokens", "#/admin/baselines", "#/admin/billing", "#/admin/webhooks", "#/admin/audit", "#/integrations", "#/task/t-ship", "#/task/t-ci", "#/review/t-login", "#/review/t-auth"]) {
			await go(page, hash);
			assert.equal(await overflow(page), 0, hash);
			if (/trace|observe|integrations|metrics|admin/.test(hash)) assert.deepEqual(await smallTargets(page), [], hash);
		}
		assert.deepEqual(await smallTargets(page), []);

		await go(page, "#/review/t-purge");
		assert.equal(await acceptButton(page).isDisabled(), true);
		assert.equal(await page.locator(".block-changes .line").count(), 0);
		await expand(page, "risk");
		await expand(page, "changes");
		await until(async () => !(await acceptButton(page).isDisabled()), "手机第一步");
		assert.deepEqual(await smallTargets(page), []);
		await acceptButton(page).tap();
		await page.locator(".second-step input").check();
		const final = page.getByRole("button", { name: "确认并验收" });
		await until(async () => !(await final.isDisabled()), "手机第二步");
		assert.equal(await overflow(page), 0);
		await final.tap();
		await until(() => state(fx, "t-purge") === "accepted", "手机 R3");

		assert.deepEqual(s.problems, []);
		await s.close();
	});

	test("production：凭证换 cookie 会话，写请求带 CSRF，可退出，401 回到登录", async () => {
		const s = await open({ fixture: { mode: "production", token: "corp-jwt" }, login: false, allow: [401] });
		const { page, fx } = s;
		const signIn = async () => {
			await page.locator("#login details").evaluate((el: HTMLDetailsElement) => (el.open = true));
			await page.fill("#credential", "corp-jwt");
			await page.click("#credential-form button");
			await page.locator(".item-row").first().waitFor();
		};
		await signIn();
		assert.equal(await page.inputValue("#credential"), "");
		assert.equal(await page.evaluate(() => JSON.stringify([{ ...localStorage }, { ...sessionStorage }, document.cookie]).includes("corp-jwt")), false);
		await page.locator('li[data-id="decision:t-decide:d-1"] .btn.option').first().click();
		await until(() => state(fx, "t-decide") === "running", "cookie 写入");
		const sent = writes(fx, "/resolve")[0].headers;
		assert.equal(sent["x-csrf-token"], "csrf-fixture");
		assert.equal(sent.authorization, undefined);
		assert.equal(fx.log.filter((e: any) => e.headers.authorization).every((e: any) => e.path === "/session" || e.path === "/me"), true);

		await page.click("#logout");
		await page.locator("#login-error", { hasText: "已退出" }).waitFor();
		assert.equal((await page.context().cookies()).length, 0);
		assert.equal(await page.locator("#shell").isVisible(), false);

		await signIn();
		await page.context().clearCookies();
		// 直接改地址而不是点导航：后台请求可能先一步收到 401，导航栏随之消失，页面也可能正好在重载
		await page.evaluate(() => (location.hash = "#/memory")).catch((err: unknown) => assert.match(String(err), /navigation/));
		await page.locator("#login-error", { hasText: "登录已失效" }).waitFor();
		assert.deepEqual(s.problems, []);
		await s.close();
	});

	test("启动链接：直接进来，地址里不留令牌，刷新不用重登；换人的链接换成那个人", async () => {
		const s = await open({ login: false, hash: `#login=demo-token&actor=${encodeURIComponent("王小明")}` });
		const { page, fx } = s;
		await page.locator(".item-row").first().waitFor();
		assert.equal(await page.innerText("#who"), "王小明");
		assert.equal(page.url(), `${fx.url}/`);
		assert.equal(await page.evaluate(() => JSON.stringify([{ ...localStorage }, { ...sessionStorage }, document.cookie, history.state]).includes("demo-token")), false);
		await s.reload();
		assert.equal(await page.innerText("#who"), "王小明");
		assert.equal(fx.log.filter((e: any) => e.headers.authorization).every((e: any) => e.path === "/session"), true, "令牌只用来登录");

		await page.evaluate(() => (location.hash = "#login=demo-token&actor=lin"));
		await until(async () => (await page.locator("#who").textContent().catch(() => "")) === "lin", "换人");
		assert.doesNotMatch(page.url(), /demo-token/);
		assert.deepEqual(s.problems, []);
		await s.close();

		const stale = await open({ login: false, hash: "#login=old&actor=lin", allow: [401] });
		await stale.page.locator("#login-error", { hasText: "重新运行 tna" }).waitFor();
		assert.doesNotMatch(stale.page.url(), /old/);
		await stale.close();
	});

	test("驾驶舱：非负责人没有授权与提议两块；需求进度把待审的子任务算完成", async () => {
		const s = await open({ fixture: { governor: false, agents: [{ id: "claude", name: "Claude Code", default: true }, { id: "sonnet", name: "Sonnet 助手" }] }, hash: "#/cockpit", allow: [403] });
		const { page } = s;
		await page.locator(".requirement").first().waitFor();
		const text = await page.locator("#view").innerText();
		assert.match(text, /3\/3 已完成/);
		assert.match(text, /指标/);
		assert.doesNotMatch(text, /自主授权|待确认的提议|读取失败/);
		await page.getByRole("button", { name: "多个站点登录页接入新验证码组件" }).click();
		await page.locator('#view[data-view="task"] h2', { hasText: "子任务" }).waitFor();
		assert.match(await page.locator("#view").innerText(), /3\/3 已完成/);
		assert.match(await page.locator(".facts-col").innerText(), /Sonnet 助手/, "每个子任务写明由谁做");
		assert.deepEqual(s.problems, []);
		await s.close();
	});

	test("清单：剔除记录刷新后还在；置顶只认本任务类型", async () => {
		const s = await open({ hash: "#/context/m-auth/t-auth" });
		const { page, fx } = s;
		fx.db.memories.get("mem-gray").pinnedFor = ["bug-fix"];
		await s.reload();
		const first = page.locator(".memory-item").first();
		await first.getByRole("button", { name: "置顶", exact: true }).click();
		await first.getByRole("button", { name: "取消置顶" }).waitFor();
		assert.deepEqual(fx.db.memories.get("mem-gray").pinnedFor, ["bug-fix", "feature"]);
		await first.getByRole("button", { name: "剔除" }).click();
		await page.locator(".memory-item.removed").waitFor();
		await s.reload();
		await page.locator(".memory-item.removed").waitFor();
		assert.match(await page.locator(".memory-item.removed").innerText(), /已剔除/);
		assert.equal(await page.locator(".memory-item.removed").getByRole("button", { name: "剔除" }).count(), 0);
		assert.deepEqual(s.problems, []);
		await s.close();
	});

	test("记一条：如实说明生效还是提议；任务并入另一个任务", async () => {
		const s = await open({ hash: "#/memory" });
		const { page, fx } = s;
		const content = page.getByLabel("要记的内容");
		await page.locator(".memory-list").waitFor();
		assert.equal(await content.count(), 0, "记一条默认收起");
		assert.equal(await page.evaluate(() => document.querySelector(".memory-list")!.getBoundingClientRect().top < 300), true, "打开就是内容");
		await page.getByRole("button", { name: "记一条" }).click();
		const save = page.getByRole("button", { name: "记下" });
		await content.fill("周五不发布");
		await save.click();
		await page.locator(".answer", { hasText: "现在就生效" }).waitFor();
		await page.getByLabel("记到哪里").selectOption("procedural");
		await page.getByLabel("记到哪个项目").selectOption("pay");
		await content.fill("对账脚本先跑演练");
		await save.click();
		await page.locator(".answer", { hasText: "还没有生效" }).waitFor();
		assert.deepEqual(writes(fx, "/memories").map((e: any) => [e.body.layer, e.body.namespace]), [["user", "user:lin"], ["procedural", "procedural:pay"]]);
		assert.equal(await content.inputValue(), "");

		for (const id of ["t-login", "t-site-a"]) {
			await go(page, `#/task/${id}`);
			assert.equal(await page.getByRole("button", { name: "并入另一个任务" }).count(), 0, id);
		}
		await go(page, "#/task/t-gray");
		await page.getByRole("button", { name: "并入另一个任务" }).click();
		const into = page.getByLabel("并入哪个任务");
		await into.waitFor();
		const offered = await into.locator("option").evaluateAll((all: HTMLOptionElement[]) => all.map((o) => o.value));
		assert.ok(offered.includes("t-track") && !offered.includes("t-gray") && !offered.includes("t-auto") && !offered.includes("t-failed"), offered.join());
		await into.selectOption("t-track");
		await page.getByRole("button", { name: "确定并入另一个任务" }).click();
		await until(() => state(fx, "t-gray") === "cancelled", "并入");
		await page.getByRole("button", { name: "补充验证码埋点" }).waitFor();
		assert.equal(writes(fx, "/merge")[0].body.into, "t-track");
		assert.deepEqual(s.problems, []);
		await s.close();
	});

	test("离开页面时补发看卡时长", async () => {
		const s = await open({ hash: "#/review/t-auth" });
		const { page, fx } = s;
		await page.locator(".verdict").waitFor();
		await page.waitForTimeout(1100);
		await page.goto("about:blank");
		await until(() => writes(fx, "/attention").length === 1, "keepalive 上报");
		const sent = writes(fx, "/attention")[0].body;
		assert.equal(sent.taskId, "t-auth");
		assert.equal(sent.surface, "review");
		assert.ok(sent.ms >= 1000);
		await s.close();
	});

	test("卡住的交付：重试后如实说明结果；已人工处理要写原因", async () => {
		const s = await open();
		const { page, fx } = s;
		const item = page.locator('li[data-id="delivery:t-auto:web-help"]');
		const retry = item.getByRole("button", { name: "重试", exact: true });
		const flash = (text: string) => page.locator(".flash", { hasText: text }).waitFor();
		fx.hooks.delivery = "fail";
		await retry.click();
		await flash("重试没有成功");
		assert.equal(await item.count(), 1);
		fx.hooks.delivery = "pending";
		await retry.click();
		await flash("还在推送");
		fx.hooks.delivery = undefined;
		await retry.click();
		await flash("已推送成功");
		await item.waitFor({ state: "detached" });
		assert.deepEqual(writes(fx, "/delivery/retry").map((e: any) => e.body), [{ repo: "web-help" }, { repo: "web-help" }, { repo: "web-help" }]);

		fx.db.deliveries.push({ taskId: "t-auto", repo: "web-help", status: "conflict", detail: "远端内容不同", at: Date.now() });
		fx.touch("t-auto");
		await item.getByRole("button", { name: "已人工处理" }).click();
		await item.getByRole("button", { name: "确定" }).click();
		assert.equal(writes(fx, "/delivery/abandon").length, 0, "没写原因不提交");
		await item.getByLabel("怎么处理的").fill("在远端手工合并了");
		await item.getByRole("button", { name: "确定" }).click();
		await item.waitFor({ state: "detached" });
		assert.deepEqual(writes(fx, "/delivery/abandon")[0].body, { repo: "web-help", reason: "在远端手工合并了" });
		assert.deepEqual(s.problems, []);
		await s.close();
	});

	test("发布：两次确认才执行，第二次要勾选并停一下；说不清的由人下结论；来源、PR 与 CI 都在任务页", async () => {
		const s = await open({ hash: "#/task/t-ship" });
		const { page, fx } = s;
		const release = () => fx.db.tasks.get("t-ship").releases[0];
		const facts = page.locator(".facts-col");
		await facts.getByText("PR #218").waitFor();
		assert.match(await facts.innerText(), /Sentry · 告警 · TypeError[\s\S]*已合并[\s\S]*检查通过 4\/4[\s\S]*zhao 合并于/);
		assert.deepEqual(await facts.locator("a").evaluateAll((all: HTMLAnchorElement[]) => all.map((a) => [a.protocol, a.target, a.rel])), Array(2).fill(["https:", "_blank", "noopener noreferrer"]));
		const card = page.locator(".release-card");
		assert.match(await card.innerText(), /deploy\.sh production[\s\S]*9a8b7c6d5e|9a8b7c6d5e[\s\S]*deploy\.sh production/);
		await card.getByRole("button", { name: "批准发布（第 1/2 次确认）" }).dblclick();
		const final = card.getByRole("button", { name: "确认并发布" });
		await final.waitFor();
		assert.deepEqual([release().confirmations, release().status], [["lin"], "ready"], "双击也只算一次");
		assert.equal(await final.isDisabled(), true);
		await card.locator(".second-step input").check();
		await until(async () => !(await final.isDisabled()), "停顿之后可以确认");
		await final.click();
		await card.getByText("由 lin 批准").waitFor();
		assert.deepEqual([release().confirmations.length, release().status], [2, "released"]);
		await facts.getByText("已上线").waitFor();
		await go(page, "#/review/t-ship");
		assert.match(await page.locator(".action-bar .shipped").innerText(), /PR #218 已合并[\s\S]*已上线/);

		await go(page, "#/task/t-ci");
		assert.match(await facts.innerText(), /检查没有通过：端到端测试、类型检查[\s\S]*审阅之后分支上又有新提交/);
		assert.equal(await facts.locator("a", { hasText: "PR #221" }).count(), 0, "不是 http 的地址不做成链接");
		assert.match(await card.innerText(), /不确定有没有上线/);
		await card.getByRole("button", { name: "没有上线" }).click();
		await card.getByRole("button", { name: "确定" }).click();
		await page.getByText("请填写：怎么核对的").waitFor();
		await card.locator(".panel input").fill("线上还是旧版本");
		await card.getByRole("button", { name: "确定" }).click();
		await card.getByRole("button", { name: "重新检查" }).waitFor();
		assert.deepEqual(s.problems, []);
		await s.close();
	});

	test("集成页：连接状态、错误与没同步成的任务；负责人能立即重试", async () => {
		const s = await open({ hash: "#/integrations" });
		const { page, fx } = s;
		const card = (id: string) => page.locator(`.connection[data-id="${id}"]`);
		await card("eng").waitFor();
		assert.match(await card("eng").innerText(), /有问题[\s\S]*请求被拒绝[\s\S]*对账单导出[\s\S]*没有状态/);
		fx.hooks.integration = "fail";
		await card("eng").getByRole("button", { name: "立即同步" }).click();
		await page.getByText("还是没有成功，原因见下方。").waitFor();
		fx.hooks.integration = undefined;
		await card("eng").getByRole("button", { name: "立即同步" }).click();
		await card("eng").getByText("正常").waitFor();
		assert.match(await card("hook:alerts").innerText(), /还没有动静/);
		assert.deepEqual(s.problems, []);
		await s.close();

		const member = await open({ hash: "#/integrations", fixture: { governor: false } });
		await member.page.locator(".connection").first().waitFor();
		assert.equal(await member.page.locator('.connection[data-id="eng"]').getByRole("button", { name: "立即同步" }).count(), 0, "不是负责人看得到状态，没有重试");
		await member.close();
	});

	test("撤回评论：变灰显示，不再进要求修改的清单", async () => {
		const s = await open({ hash: "#/review/t-auth" });
		const { page, fx } = s;
		const comments = page.locator(".comments li");
		await comments.first().waitFor();
		assert.match(await comments.nth(1).innerText(), /已撤回[\s\S]*日志先不用加/);
		assert.equal(await comments.nth(1).getAttribute("class"), "withdrawn");
		assert.equal(await comments.nth(1).getByRole("button", { name: "撤回" }).count(), 0);
		assert.match(await comments.first().innerText(), /src\/auth\/session\.ts:3 · 针对旧版本/);

		await page.getByRole("button", { name: "要求修改" }).click();
		const list = page.locator(".panel fieldset");
		assert.match(await list.innerText(), /指纹长度也要校验/);
		assert.doesNotMatch(await list.innerText(), /日志先不用加/);
		await list.getByRole("checkbox").uncheck();

		await comments.first().getByRole("button", { name: "撤回" }).click();
		await page.locator(".comments li.withdrawn").nth(1).waitFor();
		assert.equal(await page.locator(".panel fieldset").count(), 0);
		assert.equal(writes(fx, "/comments/cm-a/withdraw").length, 1);
		await page.getByLabel("要改什么").fill("补提示文案");
		await page.getByRole("button", { name: "提交修改要求" }).click();
		await until(() => state(fx, "t-auth") === "changes_requested", "要求修改");
		assert.deepEqual(writes(fx, "/request-changes")[0].body.commentIds, []);
		assert.deepEqual(s.problems, []);
		await s.close();
	});

	test("闲聊判断错了可以仍然建任务；提示随页面切换消失", async () => {
		const s = await open();
		const { page, fx } = s;
		await page.fill(".delegate-text", "首页要不要加公告？");
		await page.press(".delegate-text", "Enter");
		await page.getByRole("button", { name: "仍然建任务" }).click();
		await page.locator(".delegate-result", { hasText: "新建了任务" }).waitFor();
		assert.deepEqual(writes(fx, "/reassign")[0].body, { newTask: true });

		// 猜不出项目时让人选
		fx.hooks.needProject = true;
		await page.fill(".delegate-text", "周会改到几点？");
		await page.press(".delegate-text", "Enter");
		await page.getByRole("button", { name: "仍然建任务" }).click();
		await page.getByLabel("建在哪个项目").selectOption({ index: 1 });
		const project = await page.getByLabel("建在哪个项目").inputValue();
		await page.getByRole("button", { name: "仍然建任务" }).click();
		await page.locator(".delegate-result", { hasText: "新建了任务" }).waitFor();
		assert.deepEqual(writes(fx, "/reassign").at(-1)!.body, { newTask: true, project });
		assert.equal(await page.getByLabel("建在哪个项目").count(), 0);

		await go(page, "#/memory");
		await page.locator('[data-id="mem-react"]').getByRole("button", { name: "确认", exact: true }).click();
		await page.locator(".flash.show", { hasText: "已确认" }).waitFor();
		await page.locator('#nav a[data-view="cockpit"]').click();
		await page.locator('#view[data-view="cockpit"] h1').waitFor();
		assert.equal(await page.locator(".flash.show").count(), 0);
		// 「请指明项目」那次 400 是故意的，浏览器自己会记一条
		assert.deepEqual(s.problems.filter((p) => !p.includes("400 (Bad Request)")), []);
		await s.close();
	});

	test("契约：标准一条一行；不做子任务连带去掉该仓库的机器检查，可撤销", async () => {
		const s = await open({ hash: "#/contract/t-contract" });
		const { page, fx } = s;
		const rows = page.locator(".criterion-edit");
		await rows.first().waitFor();
		for (let i = 0; i < 3; i++) assert.ok((await rows.nth(i).boundingBox()).height < 60, `第 ${i + 1} 条应是一行`);
		const box = rows.first().locator("textarea");
		const before = (await box.boundingBox()).height;
		await box.fill("很长的验收标准".repeat(30));
		assert.ok((await box.boundingBox()).height > before, "写长了就长高");

		const scope = page.locator(".scope");
		await page.locator('.subtasks-edit li', { has: page.getByLabel("子任务 api 的目标") }).getByRole("button", { name: "不做" }).click();
		await until(async () => (await rows.count()) === 1, "1 条");
		assert.doesNotMatch(await scope.innerText(), /可改 orders/);
		assert.match(await scope.innerText(), /可改 admin-web[\s\S]*|report-db/);
		await page.getByRole("button", { name: "撤销不做" }).click();
		await until(async () => (await rows.count()) === 3, "3 条");
		assert.match(await scope.innerText(), /可改 orders/);

		await page.locator('.subtasks-edit li', { has: page.getByLabel("子任务 api 的目标") }).getByRole("button", { name: "不做" }).click();
		await page.getByRole("radio", { name: /M/ }).check();
		await page.getByRole("button", { name: "确认并开始" }).click();
		await until(() => state(fx, "t-contract") === "ready", "确认");
		const sent = writes(fx, "/confirm")[0].body;
		assert.deepEqual(sent.criteria.map((c: any) => c.id), ["c2"]);
		assert.deepEqual(sent.subtasks.map((x: any) => [x.key, x.dependsOn]), [["ui", []]]);
		await page.locator('#view[data-view="task"]').waitFor();
		assert.match(await page.locator(".flash.show").innerText(), /契约已确认/, "随跳转一起出现的提示要留着");
		assert.deepEqual(s.problems, []);
		await s.close();
	});

	test("分工：没拆的拆成几步，各选各的 agent；后一步默认接着前一步，可以改；手机上不横向溢出", async () => {
		const agents = [{ id: "claude", name: "Claude Code", default: true, model: "sonnet", models: ["opus"] }, { id: "codex", name: "Codex" }];
		const s = await open({ fixture: { agents }, viewport: { width: 390, height: 844 } });
		const { page, fx } = s;
		const id = "t-contract";
		const { draft } = fx.db.tasks.get(id);
		draft.subtasks = [];
		draft.scope.resources = [{ kind: "repo", id: "orders", access: "write" }];
		draft.contract.criteria = draft.contract.criteria.filter((c: any) => c.id !== "c2");
		await go(page, `#/contract/${id}`);
		await page.getByRole("button", { name: "拆成几步，分给不同的 agent" }).click();
		await page.getByRole("button", { name: "再加一步" }).click();
		const rows = page.locator(".subtasks-edit li");
		await until(async () => (await rows.count()) === 3, "3 步");
		for (const [key, goal] of [["s1", "后端接口"], ["s2", "前端页面"], ["s3", "补测试"]] as const) await page.getByLabel(`子任务 ${key} 的目标`).fill(goal);
		await page.getByLabel("子任务 s1 由谁做").selectOption("codex");
		await page.getByLabel("子任务 s2 由谁做").selectOption("claude/opus");
		assert.match(await page.getByLabel("子任务 s3 由谁做").locator("option:checked").innerText(), /默认（Claude Code.*）/);
		assert.equal(await page.getByLabel("子任务 s2 排在谁后面").locator("option:checked").innerText(), "接着第 1 步的代码做");
		assert.equal(await page.getByLabel("子任务 s1 排在谁后面").count(), 0, "会绕成圈的不给选");
		await page.getByLabel("子任务 s3 排在谁后面").selectOption("s1");
		assert.ok(await page.evaluate(() => document.documentElement.scrollWidth <= innerWidth));
		await page.getByRole("radio", { name: /M/ }).check();
		await page.getByRole("button", { name: "确认并开始" }).click();
		await until(() => state(fx, id) === "ready", "确认");
		assert.deepEqual(writes(fx, "/confirm")[0].body.subtasks.map((x: any) => [x.goal, x.executor, x.dependsOn]), [["后端接口", { agent: "codex" }, []], ["前端页面", { agent: "claude", model: "opus" }, ["s1"]], ["补测试", undefined, ["s1"]]]);
		assert.deepEqual(s.problems, []);
		await s.close();
	});

	test("聚合卡：相同改动只看一次，文件头写明仓库和子任务；自己操作后不提示内容更新", async () => {
		const s = await open({ hash: "#/review/t-login" });
		const { page, fx } = s;
		const shared = page.locator(".file", { has: page.locator(".path", { hasText: "src/captcha.js" }) });
		await shared.first().waitFor();
		assert.equal(await shared.count(), 1);
		assert.match(await page.locator(".diff .intent").first().innerText(), /^相同的改动[\s\S]*src\/captcha\.js/);
		assert.match(await shared.innerText(), /主站接入新验证码组件 · web-a[\s\S]*同样的改动也在：商家后台接入新验证码组件 · web-b、开放平台接入新验证码组件 · web-c/);
		assert.match(await page.locator(".file-head", { hasText: "sites/b/src/form.ts" }).innerText(), /web-b/);
		assert.doesNotMatch(await page.locator(".diff").innerText(), /说明里提到但没有改动内容/);

		// 自己拒绝：卡片状态整个变了，但不是「别人改的」
		await page.getByRole("button", { name: "要求修改" }).click();
		await page.getByLabel("要改什么").fill("补文案");
		fx.hooks.afterChanges = (t: any) => (t.risk = { ...(t.risk ?? {}), level: "R2", reasons: ["返工中"], sensitiveSurfaces: [], irreversible: [], unverified: ["返工中"], novelty: [], engineVersion: "r" });
		await page.getByRole("button", { name: "提交修改要求" }).click();
		await page.locator(".action-bar", { hasText: "当前状态" }).waitFor();
		await page.waitForTimeout(400);
		assert.equal(await page.locator(".notice", { hasText: "内容刚刚更新" }).count(), 0);
		assert.deepEqual(s.problems, []);
		await s.close();
	});

	test("契约草案更新：没改过就换成新的；改过就得先选，才能确认", async () => {
		const s = await open({ hash: "#/contract/t-contract" });
		const { page, fx } = s;
		const first = page.locator(".criterion-edit textarea").first();
		const confirm = page.getByRole("button", { name: "确认并开始" });
		await first.waitFor();
		await page.locator('#conn[data-status="live"]').waitFor();
		const redraft = (text: string, constraint: string) => fx.touch("t-contract", (t: any) => {
			const d = structuredClone(t.draft);
			d.contract.criteria[0].text = text;
			d.contract.constraints = [constraint];
			t.draft = d;
			t.version += 1;
		});
		redraft("第二版标准", "不得修改支付模块");
		await page.locator(".contract .notice", { hasText: "草案刚刚更新了" }).waitFor();
		assert.equal(await first.inputValue(), "第二版标准");
		assert.equal(await confirm.isDisabled(), false);

		await page.getByRole("spinbutton", { name: "费用（美元）" }).fill("9");
		redraft("第三版标准", "不得修改订单模块");
		await page.locator(".contract .notice[role=alert]").waitFor();
		assert.equal(await confirm.isDisabled(), true);
		await page.getByRole("button", { name: "保留我的修改" }).click();
		await until(async () => (await first.inputValue()) === "第三版标准", "没改过的字段跟新草案");
		assert.equal(await page.locator('[data-key="constraints"]').inputValue(), "不得修改订单模块");
		assert.equal(await page.getByRole("spinbutton", { name: "费用（美元）" }).inputValue(), "9");
		await page.getByRole("radio", { name: /M/ }).check();
		await confirm.click();
		await until(() => state(fx, "t-contract") === "ready", "确认");
		const sent = writes(fx, "/confirm")[0].body;
		assert.deepEqual([sent.constraints, sent.criteria, sent.budget.costUsd, typeof sent.draftHash], [undefined, undefined, 9, "string"]);
		assert.deepEqual(s.problems, []);
		await s.close();
	});

	test("会话失效后换人登录：上一个人的导出内容和已查看记录都不在了", async () => {
		const s = await open({ fixture: { mode: "production", token: "corp-jwt" }, login: false, allow: [401] });
		const { page } = s;
		const signIn = async () => {
			await page.locator("#login details").evaluate((el: HTMLDetailsElement) => (el.open = true));
			await page.fill("#credential", "corp-jwt");
			await page.click("#credential-form button");
			await page.locator("#view[data-view]").waitFor();
		};
		const expire = async () => {
			await page.context().clearCookies();
			await page.evaluate(() => (location.hash = "#/cockpit"));
			await page.locator("#login-error", { hasText: "登录已失效" }).waitFor();
		};
		await signIn();
		await go(page, "#/review/t-purge");
		await expand(page, "risk");
		await go(page, "#/memory");
		await page.getByRole("button", { name: "导出我的记忆" }).click();
		await page.locator(".copyable textarea").waitFor();

		await expire();
		await signIn();
		await go(page, "#/memory");
		await page.locator(".memory-list").waitFor();
		assert.equal(await page.locator(".copyable textarea").count(), 0);
		await go(page, "#/review/t-purge");
		assert.equal(await page.locator('[data-block="risk"] .tag.quiet').count(), 0);
		assert.equal(await page.locator('[data-block="risk"] .block-head').getAttribute("aria-expanded"), "false");
		assert.deepEqual(s.problems, []);
		await s.close();
	});

	test("纠正长记忆预填全文；读不到全文就不给纠正", async () => {
		const s = await open({ hash: "#/context/m-auth/t-auth" });
		const { page, fx } = s;
		const full = `${"登录改动先灰度。".repeat(700)}尾部规则：禁止在周五发布`;
		fx.db.memories.get("mem-gray").content = full;
		Object.assign(fx.db.manifests.get("m-auth").items[0], { content: `${full.slice(0, 60)}…（摘要，全文用 expand 读取）`, form: "summary_with_pointer" });
		fx.db.memories.delete("mem-wiki");
		await s.reload();
		const items = page.locator(".memory-item");
		await items.first().getByRole("button", { name: "纠正" }).click();
		const box = items.first().getByLabel("正确的内容");
		assert.equal(await box.inputValue(), full);
		assert.ok((await box.evaluate((el: HTMLTextAreaElement) => el.maxLength)) >= full.length);
		assert.equal(await items.nth(2).getByRole("button", { name: "纠正" }).count(), 0);
		assert.match(await items.nth(2).innerText(), /读不到这一条的全文/);
		assert.deepEqual(s.problems, []);
		await s.close();
	});

	test("链路：时间去哪了、逐步展开、筛出问题、导出；日志断开时点名", async () => {
		const s = await open({ hash: "#/task/t-auth" });
		const { page, fx } = s;
		await page.locator("#rail [aria-label='链路']").click();
		const view = page.locator('#view[data-view="trace"]');
		await view.locator(".lead").waitFor();
		assert.match(await view.locator(".legend").innerText(), /等人[\s\S]*模型[\s\S]*工具/);
		// 最后一次运行默认展开，前一次收着
		const row = (name: string) => view.locator(".wf-row", { hasText: name });
		assert.equal(await row("执行").first().getAttribute("aria-expanded"), "false");
		assert.equal(await row("执行").last().getAttribute("aria-expanded"), "true");
		const bars = await view.locator(".track .bar").evaluateAll((els: Element[]) => els.map((el) => {
			const [a, b] = [el.getBoundingClientRect(), el.parentElement!.getBoundingClientRect()];
			return a.width >= 2.9 && a.left >= b.left - 1 && a.right <= b.right + 4;
		}));
		assert.ok(bars.length > 20 && bars.every(Boolean), "每个条都看得见、不出轨道");

		await view.locator(".trace-facts .link").click();
		await until(async () => (await view.locator(".wf-row").count()) === 3, "只剩三处问题");
		await row("curl").click();
		assert.match(await view.locator(".span-detail").innerText(), /bash\.pipe_to_shell[\s\S]*不允许把下载的内容直接交给 shell 执行/);
		assert.match((await row("curl").getAttribute("aria-label"))!, /工具 · bash · 被拦下/);

		await view.getByRole("button", { name: "全部" }).click();
		const human = row("确认契约").locator(".bar");
		const before = (await human.boundingBox())!.width;
		await view.getByRole("button", { name: "按真实比例" }).click();
		await until(async () => ((await human.boundingBox())?.width ?? 0) > before * 3, "真实比例下等人占大头");

		await view.getByRole("button", { name: "导出" }).click();
		const text = await view.locator(".export textarea").inputValue();
		assert.ok(JSON.parse(text).resourceSpans[0].scopeSpans[0].spans.length > 20);
		assert.match(await view.locator(".chain").innerText(), /完整/);

		fx.trace.chains.set("t-auth", { ok: false, brokenAt: 2 });
		fx.touch("t-auth");
		await view.locator(".chain.broken", { hasText: "第 2 条" }).waitFor();
		assert.deepEqual(s.problems, []);
		await s.close();
	});

	test("链路：需求按子任务分泳道；在跑的任务自己刷新", async () => {
		const s = await open({ hash: "#/trace/t-login" });
		const { page, fx } = s;
		const heads = page.locator(".lane-head");
		await heads.first().waitFor();
		assert.equal(await heads.count(), 4);
		assert.equal(await heads.nth(1).getAttribute("aria-expanded"), "false");
		await heads.nth(1).click();
		await page.locator(".wf-row", { hasText: "执行" }).first().waitFor();

		await go(page, "#/trace/t-running");
		const step = page.locator(".wf-row", { has: page.locator(".bar.lane-model.is-running") });
		await step.waitFor();
		const steps = fx.trace.stepsOf(fx.db.tasks.get("t-running"));
		Object.assign(steps.at(-1), { status: "ok", endedAt: Date.now() });
		steps.push({ ...steps.at(-1), id: "late", kind: "tool", name: "刚发生的一步", startedAt: Date.now(), status: "running", endedAt: undefined, attrs: {} });
		await page.locator(".wf-row", { hasText: "刚发生的一步" }).waitFor();
		assert.deepEqual(s.problems, []);
		await s.close();
	});

	test("任务页：在跑时列出最近几步，新步骤自己出现；没有步骤时仍是转圈", async () => {
		const s = await open({ hash: "#/task/t-running" });
		const { page, fx } = s;
		const rows = page.locator(".activity-step");
		await rows.first().waitFor();
		assert.ok((await rows.count()) <= 5);
		const steps = fx.trace.stepsOf(fx.db.tasks.get("t-running"));
		steps.push({ ...steps.at(-1), id: "late", kind: "tool", name: "bash npm run late", startedAt: Date.now(), status: "running", endedAt: undefined, attrs: { tool: "bash", command: "npm run late" } });
		await page.locator(".activity-step.running", { hasText: "npm run late" }).waitFor();
		steps.length = 0;
		await page.locator(".now .spinner").waitFor();
		assert.equal(await page.locator(".activity").count(), 0);
		await page.locator(".now").getByRole("button", { name: "看链路" }).click();
		await page.waitForURL(/#\/trace\/t-running$/);
		assert.deepEqual(s.problems, []);
		await s.close();
	});

	test("运行观测：换时间范围、从问题跳到链路、校验日志；非管理员看不到接口耗时", async () => {
		const s = await open({ hash: "#/observe" });
		const { page, fx } = s;
		await page.locator(".plot").waitFor();
		assert.equal(await page.locator(".column").count(), 24);
		assert.equal(await page.getByText("GET /tasks/:id").count(), 1);
		await page.getByRole("button", { name: "7 天" }).click();
		await until(() => fx.log.some((e: any) => e.path === "/observability"), "重新取数");
		await page.locator('.chip[aria-pressed="true"]', { hasText: "7 天" }).waitFor();

		fx.trace.chains.set("t-purge", { ok: false, brokenAt: 3 });
		await page.getByRole("button", { name: "校验一遍" }).click();
		await page.locator(".chain.broken").waitFor();
		assert.match(await page.locator(".observe").innerText(), /清理 90 天前的验证码记录 从第 3 条起/);

		await page.locator(".item-row", { hasText: "不允许把下载的内容直接交给 shell 执行" }).click();
		await page.locator('#view[data-view="trace"] .lead').waitFor();
		assert.equal(await page.evaluate(() => location.hash), "#/trace/t-auth");
		assert.deepEqual(s.problems, []);
		await s.close();

		const plain = await open({ hash: "#/observe", fixture: { governor: false } });
		await plain.page.locator(".plot").waitFor();
		assert.equal(await plain.page.getByText("GET /tasks/:id").count(), 0);
		await plain.close();
	});

	test("语言：浏览器是英文就用英文；登录前能换，登录后记住，设置里能换回来", async () => {
		const s = await open({ login: false, allow: [401], locale: "en-US" });
		const { page, fx } = s;
		const lang = () => page.evaluate(() => document.documentElement.lang);
		assert.equal(await lang(), "en");
		assert.equal(await page.locator(".login h1").innerText(), "Sign in to TNA");
		await page.click("#login-lang");
		assert.equal(await page.locator(".login h1").innerText(), "登录 TNA");
		await page.click("#login-lang");
		await page.click("#login-lang");
		await page.reload();
		assert.equal(await page.locator(".login h1").innerText(), "登录 TNA", "刷新后还是刚选的");

		await page.fill("#token", fx.token);
		await page.fill("#actor", "lin");
		await page.click("#login-form button");
		await page.locator(".item-row").first().waitFor();
		assert.equal(await page.locator("#view h1").innerText(), "收件箱");
		await until(() => fx.preferences.get("lin")?.lang === "zh", "登录前选的语言存到服务端");

		await page.locator(".side-foot [data-do='settings']").click();
		await page.locator("#appearance .choice", { hasText: "English" }).click();
		assert.equal(await lang(), "en");
		assert.equal(await page.locator("#appearance h2").innerText(), "Settings", "对话框自己也换了");
		assert.equal(await page.evaluate(() => (document.activeElement as HTMLInputElement).value), "en", "焦点还在刚才那一项上");
		await page.locator("#view h1", { hasText: "Inbox" }).waitFor();
		await page.getByRole("button", { name: "Done" }).click();
		await until(() => fx.preferences.get("lin")?.lang === "en", "存到服务端");
		await until(async () => (await page.title()).endsWith("Inbox · TNA"), "标题也换了");
		await page.keyboard.press("Control+k");
		await page.keyboard.type("中文");
		await page.keyboard.press("Enter");
		await until(async () => (await lang()) === "zh-CN", "⌘K 换回中文");
		assert.deepEqual(s.problems, []);
		await s.close();
	});

	for (const viewport of [{ width: 1280, height: 800 }, { width: 390, height: 844 }]) {
		test(`英文界面 ${viewport.width}px：每一页都没有漏译，不横向溢出`, async () => {
			const s = await open({ locale: "en-US", viewport });
			const { page } = s;
			const { setLang, ts: say } = await import("../web/tna/i18n.js");
			setLang("en");
			try {
				/** 词典认得、却还以中文出现的文字，就是忘了翻译的地方；任务内容本来就是中文，词典不认得 */
				const untranslated = async () => {
					const texts: string[] = await page.evaluate(() => {
						const out: string[] = [];
						const walker = document.createTreeWalker(document.body, NodeFilter.SHOW_ELEMENT | NodeFilter.SHOW_TEXT);
						for (let n = walker.nextNode() as any; n; n = walker.nextNode()) {
							if (n.nodeType === Node.TEXT_NODE) {
								if (!n.parentElement.closest("#login, [name=lang] ~ span, textarea")) out.push(n.data);
							} else out.push(n.ariaLabel, n.title, n.placeholder);
						}
						return out.filter((x) => typeof x === "string" && /[\u4e00-\u9fff]/.test(x)).map((x) => x.trim());
					});
					return [...new Set(texts)].filter((x) => say(x) !== x);
				};
				for (const hash of ["#/inbox", "#/review/t-auth", "#/review/t-purge", "#/review/t-login", "#/contract/t-contract", "#/task/t-decide", "#/task/t-failed", "#/task/t-running", "#/context/m-auth/t-auth", "#/memory", "#/cockpit", "#/trace/t-auth", "#/observe", "#/metrics", "#/admin/members", "#/admin/tokens", "#/admin/baselines", "#/admin/billing", "#/admin/webhooks", "#/admin/audit", "#/integrations", "#/task/t-ship", "#/task/t-ci", "#/review/t-ship"]) {
					await go(page, hash);
					await page.evaluate(async () => {
						for (let i = 0; i < 12; i++) {
							const head = document.querySelector<HTMLElement>('#view .block-head[aria-expanded="false"], #view .wf-row[aria-expanded="false"]');
							if (!head) return;
							head.click();
							await new Promise((r) => requestAnimationFrame(() => requestAnimationFrame(r)));
						}
					});
					assert.deepEqual(await untranslated(), [], hash);
					assert.ok((await overflow(page)) <= 0, `${hash} 横向溢出 ${await overflow(page)}px`);
					if (viewport.width < 600) assert.deepEqual(await smallTargets(page), [], hash);
				}
				await page.evaluate(() => (location.hash = "#/settings"));
				await page.locator("#appearance[open]").waitFor();
				assert.deepEqual(await untranslated(), []);
				assert.ok(await page.evaluate(() => document.getElementById("appearance")!.scrollWidth <= document.getElementById("appearance")!.clientWidth), "设置里也不横向溢出");
				assert.deepEqual(s.problems, []);
			} finally {
				setLang("zh");
			}
			await s.close();
		});
	}

	test("动作地址：#/new、#/settings 直接打开入口，登录前带着也算数，地址里不留下", async () => {
		const s = await open({ hash: "#/settings" });
		const { page } = s;
		await page.locator("#appearance[open]").waitFor();
		assert.equal(await page.evaluate(() => location.hash), "#/inbox");
		await page.keyboard.press("Escape");
		await go(page, "#/task/t-running");
		await page.evaluate(() => (location.hash = "#/new"));
		await until(() => page.evaluate(() => document.activeElement?.classList.contains("delegate-text")), "光标在委派框里");
		assert.equal(await page.evaluate(() => location.hash), "#/task/t-running", "还停在原来的页面");
		assert.deepEqual(s.problems, []);
		await s.close();
	});

	test("提醒：在后台时新的事弹通知、点开就到；图标上有数字；关掉就不弹", async () => {
		const s = await open({ init: () => {
			const w = window as any;
			w.shown = [];
			w.background = false;
			w.Notification = class extends EventTarget {
				static permission = "default";
				static requestPermission = async () => (w.Notification.permission = "granted");
				constructor(title: string, options: any) {
					super();
					w.shown.push({ title, ...options, click: () => this.dispatchEvent(new Event("click")) });
				}
				close() {}
			};
			Object.defineProperty(Document.prototype, "visibilityState", { get: () => (w.background ? "hidden" : "visible") });
			Object.defineProperty(Navigator.prototype, "setAppBadge", { value: async (n: number) => void (w.badge = n), configurable: true });
		} });
		const { page, fx } = s;
		const stuck = (taskId: string) => {
			fx.db.deliveries.push({ taskId, repo: "web-shop", status: "failed", detail: "远端拒绝连接", at: Date.now() });
			fx.touch(taskId);
		};
		const shown = () => page.evaluate(() => (window as any).shown.map((n: any) => ({ title: n.title, body: n.body })));
		await until(() => page.evaluate(() => (window as any).badge > 0), "图标上有数字");
		const before = await page.evaluate(() => (window as any).badge);

		// 没授权时开关是关着的，点了才弹授权框
		await page.locator(".side-foot [data-do='settings']").click();
		const box = page.locator("#appearance [name='notify']");
		assert.equal(await box.isChecked(), false);
		await box.click();
		await until(() => box.isChecked(), "授权后打开");
		await page.keyboard.press("Escape");

		stuck("t-auth");
		await until(() => page.evaluate((n: number) => (window as any).badge > n, before), "数字更新");
		assert.deepEqual(await shown(), [], "人正看着页面，不弹");

		await page.evaluate(() => ((window as any).background = true));
		stuck("t-purge");
		await until(async () => (await shown()).length === 1, "弹出一条");
		assert.deepEqual(await shown(), [{ title: "例外 · 清理 90 天前的验证码记录", body: "分支 tna/t-purge 还没推上去（已尝试 1 次，稍后自动重试；任务仍是已验收）：远端拒绝连接" }]);
		await page.evaluate(() => (window as any).shown[0].click());
		await until(() => page.evaluate(() => location.hash.endsWith("/t-purge")), "点开就到那个任务");

		await page.evaluate(() => ((window as any).background = false));
		await page.locator(".side-foot [data-do='settings']").click();
		await box.click();
		await until(() => fx.preferences.get("lin")?.notify === false, "关掉也存");
		await page.keyboard.press("Escape");
		await page.evaluate(() => ((window as any).background = true));
		const now = await page.evaluate(() => (window as any).badge);
		stuck("t-login");
		await until(() => page.evaluate((n: number) => (window as any).badge > n, now), "数字照样更新");
		assert.equal((await shown()).length, 1);
		assert.deepEqual(s.problems, []);
		await s.close();
	});

	test("外观：立刻生效、刷新后还在；关掉毛玻璃就没有半透明；⌘K 也能换", async () => {
		const s = await open();
		const { page, fx } = s;
		const root = () => page.evaluate(() => ({ ...document.documentElement.dataset }));
		const blur = () => page.evaluate(() => getComputedStyle(document.getElementById("side")!).backdropFilter);
		assert.match(await blur(), /blur/);
		await page.locator(".side-foot [data-do='settings']").click();
		await page.locator(".swatches .choice", { hasText: "海洋" }).click();
		await page.locator(".segmented .choice", { hasText: "深色" }).click();
		await page.locator("#appearance [name='glass']").click();
		assert.deepEqual(await root(), { theme: "ocean", mode: "dark", glass: "off" });
		assert.equal(await blur(), "none");
		assert.equal(await page.evaluate(() => getComputedStyle(document.documentElement).colorScheme), "dark");
		await until(() => fx.preferences.get("lin")?.glass === false, "存到服务端");
		assert.deepEqual(writes(fx, "/me/preferences").at(-1).body, { theme: "ocean", mode: "dark", glass: false, lang: "auto", notify: true });
		await s.reload();
		await until(async () => (await root()).theme === "ocean", "刷新后还在");

		await page.keyboard.press("Control+k");
		assert.equal(await page.locator(".palette-item", { hasText: "配色：" }).count(), 0, "没搜时不占地方");
		await page.keyboard.type("玫瑰");
		await page.keyboard.press("Enter");
		await until(async () => (await root()).theme === "rose", "换成玫瑰");
		assert.deepEqual(s.problems, []);
		await s.close();
	});

	test("六套配色 × 深浅：正文、次要文字和按钮在最亮最暗的底色上都够 4.5:1", async () => {
		const s = await open();
		const bad = await s.page.evaluate(() => {
			const probe = document.body.appendChild(document.createElement("i"));
			const canvas = document.createElement("canvas");
			canvas.width = canvas.height = 1;
			const g = canvas.getContext("2d", { willReadFrequently: true })!;
			/** 把几层颜色依次叠上去，读出真正显示的颜色 */
			const paint = (...layers: string[]) => {
				g.clearRect(0, 0, 1, 1);
				for (const layer of layers) {
					probe.style.color = `var(--${layer})`;
					g.fillStyle = getComputedStyle(probe).color;
					g.fillRect(0, 0, 1, 1);
				}
				return [...g.getImageData(0, 0, 1, 1).data].slice(0, 3).map((v) => (v /= 255) <= 0.04045 ? v / 12.92 : ((v + 0.055) / 1.055) ** 2.4);
			};
			const lum = (c: number[]) => 0.2126 * c[0]! + 0.7152 * c[1]! + 0.0722 * c[2]!;
			const ratio = (a: number[], b: number[]) => (Math.max(lum(a), lum(b)) + 0.05) / (Math.min(lum(a), lum(b)) + 0.05);
			const out: string[] = [];
			const root = document.documentElement.dataset;
			for (const theme of ["graphite", "ocean", "forest", "dusk", "amber", "rose"]) for (const mode of ["light", "dark"]) {
				Object.assign(root, { theme, mode, glass: "on" });
				const grounds = [["bg"], ["surface"], ...["glow-1", "glow-2", "glow-3"].flatMap((x) => [[x], [x, "glass"], [x, "glass", "active"], [x, "card", "sunken"]])];
				for (const ground of grounds) for (const ink of ["text", "muted", "faint", "pass"]) {
					const r = ratio(paint(...ground, ink), paint(...ground));
					if (r < 4.5) out.push(`${theme}/${mode} ${ink} 在 ${ground.join("+")} 上 ${r.toFixed(2)}`);
				}
				const r = ratio(paint("on-accent"), paint("accent"));
				if (r < 4.5) out.push(`${theme}/${mode} 按钮 ${r.toFixed(2)}`);
			}
			return out;
		});
		assert.deepEqual(bad, []);
		await s.close();
	});

	test("要求修改发出后草稿清空，下一轮是空的", async () => {
		const s = await open({ hash: "#/review/t-auth" });
		const { page, fx } = s;
		await page.getByRole("button", { name: "要求修改" }).click();
		await page.getByLabel("要改什么").fill("第一轮：把超时改成 30 秒");
		await page.getByLabel("原因（可选）").selectOption({ index: 1 });
		await page.getByRole("button", { name: "提交修改要求" }).click();
		await until(() => state(fx, "t-auth") !== "in_review", "发回");
		await page.locator(".action-bar", { hasText: "返工中" }).waitFor();
		fx.touch("t-auth", (t: any) => {
			t.state = "in_review";
			t.version += 1;
		});
		await page.getByRole("button", { name: "要求修改" }).click();
		assert.equal(await page.getByLabel("要改什么").inputValue(), "");
		assert.equal(await page.getByLabel("原因（可选）").inputValue(), "");
		assert.deepEqual(s.problems, []);
		await s.close();
	});

	for (const hostile of ["text", "all"]) {
		test(`恶意字符串（${hostile === "text" ? "文本与 id" : "含枚举字段"}）只作为文字显示`, async () => {
			const s = await open({ fixture: { hostile } });
			const { page } = s;
			await page.locator(".item-row").first().waitFor();
			const payload = encodeURIComponent(hostileMarker);
			const id = (x: string) => encodeURIComponent(x) + (hostile ? payload : "");
			const inert = async (where: string) => {
				const injected = await page.evaluate(() => ({
					ran: (window as any).__xss,
					nodes: document.querySelectorAll("#view img, #delegate img, iframe, object, embed, body script:not([src]), [onerror], [onclick], a:not(#nav a, .skip, .external)").length,
					links: [...document.querySelectorAll<HTMLAnchorElement>("a.external")].filter((a) => !/^https?:$/.test(a.protocol) || a.rel !== "noopener noreferrer").length,
				}));
				assert.deepEqual(injected, { ran: undefined, nodes: 0, links: 0 }, where);
			};
			await page.locator("details.digest summary").click();
			await inert("inbox");
			await page.fill(".delegate-text", "验证码");
			await page.press(".delegate-text", "Enter");
			await page.locator(".delegate-result").waitFor();
			await inert("delegate");
			const views = [`#/review/${id("t-auth")}`, `#/review/${id("t-login")}`, `#/contract/${id("t-contract")}`, `#/task/${id("t-decide")}`, `#/context/${id("m-auth")}/${id("t-auth")}`, "#/memory", "#/cockpit", `#/trace/${id("t-auth")}`, "#/observe", "#/metrics", "#/admin/members", "#/admin/tokens", "#/admin/baselines", "#/admin/billing", "#/admin/webhooks", "#/admin/audit", "#/integrations", `#/task/${id("t-ship")}`, `#/task/${id("t-ci")}`];
			for (const hash of views) {
				await go(page, hash);
				// 把能展开的都展开
				await page.evaluate(async () => {
					for (let i = 0; i < 12; i++) {
						const head = document.querySelector<HTMLElement>('#view .block-head[aria-expanded="false"], #view .file-head[aria-expanded="false"], #view .wf-row[aria-expanded="false"]');
						if (!head) return;
						head.click();
						await new Promise((r) => requestAnimationFrame(() => requestAnimationFrame(r)));
					}
				});
				await inert(hash);
				assert.ok((await page.locator("#view").innerText()).includes("<img src=x"), `${hash} 应原样显示`);
			}
			assert.deepEqual(s.problems, []);
			await s.close();
		});
	}
});
