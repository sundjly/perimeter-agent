/** 度量、管理、打断设置、公司账号登录的界面：真实 Chromium 对着假服务端走。零控制台错误、零 CSP 违规。 */
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { createRequire } from "node:module";
import { after, afterEach, before, describe, test } from "node:test";

let chromium: any;
try {
	chromium = createRequire(import.meta.url)("playwright").chromium;
} catch {
	chromium = undefined;
}
const FIXTURE = "./fixtures/tna-web-server.mjs";

describe("企业功能的界面", { skip: chromium ? false : "没有可用的 Playwright" }, () => {
	let browser: any;
	let startFixture: (o?: Record<string, unknown>) => Promise<any>;
	const closing: (() => Promise<void>)[] = [];
	before(async () => {
		({ startFixture } = await import(FIXTURE));
		browser = await chromium.launch();
	});
	after(() => browser?.close());
	afterEach(async () => { for (const close of closing.splice(0)) await close(); });

	async function open(hash: string, options: { fixture?: Record<string, unknown>; login?: boolean; allow?: string[] } = {}) {
		const fx = await startFixture(options.fixture);
		const context = await browser.newContext({ viewport: { width: 1280, height: 900 }, locale: "zh-CN", timezoneId: "Asia/Shanghai", acceptDownloads: true });
		context.setDefaultTimeout(5000);
		closing.push(async () => { await context.close(); await fx.close(); });
		const problems: string[] = [];
		await context.exposeBinding("__violation", (_: unknown, v: string) => problems.push(`CSP ${v}`));
		await context.addInitScript(() => document.addEventListener("securitypolicyviolation", (e) => (window as any).__violation(`${e.violatedDirective} ${e.blockedURI}`)));
		const page = await context.newPage();
		page.on("pageerror", (e: Error) => problems.push(e.stack ?? e.message));
		const allow = ["401", ...(options.allow ?? [])];
		page.on("console", (m: any) => {
			if (["error", "warning"].includes(m.type()) && !allow.some((s) => m.text().includes(`status of ${s}`))) problems.push(m.text());
		});
		await page.goto(`${fx.url}/${hash}`);
		if (options.login !== false) {
			await page.fill("#token", fx.token);
			await page.fill("#actor", "lin");
			await page.click("#login-form button");
			await page.locator("#view h1").waitFor();
		}
		return { fx, page, problems };
	}
	const saved = async (page: any, name: string) => {
		const [file] = await Promise.all([page.waitForEvent("download"), page.getByRole("button", { name, exact: true }).click()]);
		return { name: file.suggestedFilename(), text: readFileSync(await file.path(), "utf8") };
	};

	test("度量：倍数按团队分开，没有基线写未校准，缺数据的周留空，目标线与判断都有文字", async () => {
		const { page, problems } = await open("#/metrics");
		assert.match(await page.locator('.team[data-id="account"]').innerText(), /基线第 1 版[\s\S]*134×[\s\S]*8\.7×/);
		const pay = await page.locator('.team[data-id="pay"]').innerText();
		assert.match(pay, /未校准/);
		assert.doesNotMatch(pay, /×/);
		const card = page.locator('.trend[data-id="first_pass_rate"]');
		assert.match(await card.innerText(), /72\.0%[\s\S]*未达目标[\s\S]*目标 ≥ 90\.0%/);
		assert.deepEqual([await card.locator(".column").count(), await card.locator(".column > span").count()], [12, 11]);
		await card.locator(".column").nth(11).hover();
		assert.match(await page.locator("#tip").innerText(), /72\.0%/);
		await card.locator("summary").click();
		await card.locator("tbody tr").first().waitFor();
		assert.equal(await card.locator("tbody tr").count(), 12, "图上的每个数都能在表里读到");
		assert.match(await page.locator('.trend[data-id="repeated_explanations"]').innerText(), /暂无数据/);
		await page.getByRole("button", { name: "4 周" }).click();
		await page.locator('.trend[data-id="voah"] .column:nth-of-type(6)').waitFor({ state: "detached" });
		assert.equal(await page.locator('.trend[data-id="voah"] .column').count(), 4);
		assert.deepEqual(problems, []);
	});

	test("令牌：明文只出现一次，收好就没了；撤销要二次确认", async () => {
		const { fx, page, problems } = await open("#/admin/tokens");
		await page.getByLabel("名称").fill("codex");
		await page.getByLabel("委派与评论").check();
		await page.getByRole("button", { name: "新建令牌" }).click();
		const secret = await page.locator(".secret textarea").inputValue();
		assert.match(secret, /^tna_tok_/);
		assert.deepEqual(fx.enterprise.ent.tokens.verify(secret).token.scopes, ["read", "delegate"]);
		await page.getByRole("button", { name: "我已收好" }).click();
		await page.locator(".secret").waitFor({ state: "detached" });
		assert.ok(!(await page.content()).includes(secret));
		const row = page.locator(".rows li", { hasText: "codex" });
		await row.getByRole("button", { name: "撤销" }).click();
		assert.ok(fx.enterprise.ent.tokens.verify(secret), "点一下不算数");
		await row.getByRole("button", { name: "确定" }).click();
		await row.getByText("已撤销").first().waitFor();
		assert.equal(fx.enterprise.ent.tokens.verify(secret), undefined);
		assert.deepEqual(problems, []);
	});

	test("基线：坏文件整份拒绝并点名；导入后核对再锁定；复核规模", async () => {
		const { fx, page, problems } = await open("#/admin/baselines", { allow: ["400"] });
		await page.locator('[data-key="base:project"]').selectOption("pay");
		const head = "id,proposed_at,released_at,size,hours_pm,hours_dev,escaped_defects\n";
		const upload = async (body: string) => {
			await page.locator('input[type="file"]').setInputFiles({ name: "历史.csv", mimeType: "text/csv", buffer: Buffer.from(head + body) });
			await page.getByText("已选 历史.csv").waitFor();
			await page.getByRole("button", { name: "导入", exact: true }).click();
		};
		await upload("A,2025-01-01,2025-01-05,S,2,6,0\nA,2025-01-01,2025-01-05,S,2,6,0\n");
		await page.locator("#flash", { hasText: "第 2 条记录：id 重复" }).waitFor();
		assert.equal(fx.enterprise.ent.baselines.list("demo", "pay").length, 1);
		await upload("A,2025-01-01,2025-01-05,S,2,6,0\n");
		const row = page.locator('[data-id="pay:2"]');
		await row.waitFor();
		assert.match(await row.innerText(), /未锁定[\s\S]*1 条样本，不足 200，未达标/);
		await row.getByRole("button", { name: "锁定" }).click();
		await row.getByRole("button", { name: "确定" }).click();
		await row.getByText("现行").waitFor();
		assert.equal(fx.enterprise.ent.baselines.current("demo", "pay").version, 2);
		await page.getByRole("group", { name: "应该是哪一档" }).getByRole("button", { name: "L" }).click();
		await page.getByText("lin：应该是 L").waitFor();
		assert.deepEqual(problems, []);
	});

	test("账单与导出能下载；写明不收款；导出进审计，审计能校验", async () => {
		const { page, problems } = await open("#/admin/billing");
		assert.match(await page.locator("#view").innerText(), /不接支付渠道，也不会扣款[\s\S]*\$108\.00[\s\S]*已用 108%/);
		const csv = await saved(page, "下载 CSV");
		assert.match(csv.name, /^tna-bill-\d{4}-\d{2}\.csv$/);
		assert.match(csv.text, /^type,month,id/);
		assert.equal(JSON.parse((await saved(page, "下载 JSON")).text).total, 108);
		await page.locator(".tabs button", { hasText: "审计与导出" }).click();
		assert.match((await saved(page, "导出")).name, /\.ndjson$/);
		await page.locator("tbody tr", { hasText: "导出整租户" }).waitFor();
		await page.getByRole("button", { name: "校验一遍" }).click();
		await page.getByText("6 条都对得上").waitFor();
		assert.deepEqual(problems, []);
	});

	test("出站订阅：名单外的地址被拒；密钥只显示一次；死信能重投", async () => {
		const { fx, page, problems } = await open("#/admin/webhooks", { allow: ["400"] });
		const address = page.getByLabel("地址");
		await address.fill("https://evil.example/");
		await page.getByLabel("等人审阅").check();
		await page.getByRole("button", { name: "新建订阅" }).click();
		await page.locator("#flash", { hasText: "这个主机不在允许的名单里" }).waitFor();
		assert.equal(await address.inputValue(), "https://evil.example/", "填的内容还在");
		await address.fill("https://hooks.example.com/b");
		await page.getByRole("button", { name: "新建订阅" }).click();
		assert.match(await page.locator(".secret textarea").inputValue(), /^whsec_/);
		await page.locator('[data-id="dl_1"]').getByRole("button", { name: "重投" }).click();
		await page.locator('[data-id="dl_1"]').getByText("待投递").waitFor();
		assert.equal(fx.enterprise.ent.outbound.deliveries("demo")[0].status, "pending");
		assert.deepEqual(problems, []);
	});

	test("普通成员只有自己的令牌这一块，也不提供服务令牌", async () => {
		const { page, problems } = await open("#/admin/billing", { fixture: { governor: false }, allow: ["403"] });
		await page.getByText("已有的令牌").waitFor();
		assert.deepEqual([await page.locator(".tabs").count(), await page.getByLabel("类型").count(), await page.getByText("显示所有人的").count()], [0, 0, 0]);
		assert.deepEqual(problems, []);
	});

	test("打断设置：存下来，坏的时刻原样留着并说明；收件箱说清免打扰到几点", async () => {
		const { fx, page, problems } = await open("#/inbox", { allow: ["400"] });
		await page.locator('[data-do="settings"]').click();
		await page.locator('[name="limit"]').fill("3");
		await page.locator('[name="quiet"]').check();
		await page.locator('[name="from"]').fill("21:30");
		await page.locator('[name="digest"]').fill("9点");
		await page.getByRole("button", { name: "保存打断设置" }).click();
		await page.locator(".focus .error-text").waitFor();
		assert.deepEqual([await page.locator('[name="digest"]').inputValue(), await page.locator('[name="from"]').inputValue()], ["9点", "21:30"]);
		await page.locator('[name="digest"]').fill("09:00，17:00");
		await page.getByRole("button", { name: "保存打断设置" }).click();
		await page.locator(".focus .error-text").waitFor({ state: "detached" });
		assert.deepEqual(fx.log.filter((e: any) => e.path === "/me/focus" && e.method === "POST").at(-1).body, { dailyLimit: 3, quiet: { from: "21:30", to: "08:00" }, digestAt: ["09:00", "17:00"], timeZone: "Asia/Shanghai" });
		await page.getByRole("button", { name: "完成" }).click();

		fx.hooks.inbox = { quietUntil: Date.parse("2026-03-02T00:00:00Z"), nextDigestAt: Date.parse("2026-03-02T01:00:00Z"), budget: { ratio: 0.8 } };
		fx.touch("t-auth");
		await page.getByText("免打扰到 3月2日 08:00").waitFor();
		assert.match(await page.locator(".digest summary").innerText(), /3月2日 09:00 一起放出/);
		await page.getByRole("button", { name: "看账单" }).click();
		await page.locator(".stats", { hasText: "应付" }).waitFor();
		assert.deepEqual(problems, []);
	});

	test("公司账号登录：带着要去的页面走；失败说明原因且地址里不留；退出也退公司那边", async () => {
		const { fx, page, problems } = await open("#/task/t-auth", { fixture: { mode: "production", oidc: true }, login: false });
		await page.locator("#oidc-login").waitFor();
		assert.equal(await page.locator("#login-form").isVisible(), false);
		await page.goto(`${fx.url}/?login=no_tenant#/task/t-auth`);
		await page.getByText("没有可访问的团队").waitFor();
		assert.equal(new URL(page.url()).search, "");
		await page.locator("#oidc-login").click();
		await page.locator('#view[data-view="task"]').waitFor();
		assert.equal(fx.log.find((e: any) => e.path === "/auth/oidc/login").query.get("return"), "#/task/t-auth");
		await page.locator("#logout").click();
		await page.waitForURL(/\?bye=1$/);
		assert.deepEqual(problems, []);
	});
});
