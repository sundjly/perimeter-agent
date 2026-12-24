/** `tna try`：不装 agent、不登录也能从头走到尾；说过的「会被抓出来」真的会被抓出来；关掉什么都不留。 */
import assert from "node:assert/strict";
import { execFileSync, spawn } from "node:child_process";
import { existsSync, mkdtempSync, readdirSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { after, before, describe, test } from "node:test";
import { Client } from "../src/tna/cli/client.ts";
import { openHome } from "../src/tna/cli/home.ts";
import { type Practice, startPractice } from "../src/tna/practice/run.ts";
import { GOALS, langOf, perform } from "../src/tna/practice/script.ts";

const until = async <T>(what: string, look: () => Promise<T | undefined>): Promise<T> => {
	for (let i = 0; i < 300; i++) {
		const found = await look();
		if (found !== undefined) return found;
		await new Promise((r) => setTimeout(r, 100));
	}
	throw new Error(`没有等到：${what}`);
};

for (const lang of ["zh", "en"] as const) {
	describe(`练习（${lang}）`, () => {
		let p: Practice;
		let client: Client;
		before(async () => {
			p = await startPractice({ lang, pace: 0 });
			client = new Client({ url: p.url, where: "local" }, openHome({ TNA_HOME: join(p.dir, "tna") }));
		});
		after(() => p.close());
		const show = async (id: string) => (await client.json("GET", `/tasks/${id}`)).task;
		const reach = (id: string, state: string) => until(`${id} ${state}`, async () => { const t = await show(id); return t.state === state ? t : undefined; });
		const asked = (id: string) => until(`${id} 来问`, async () => (await client.json("GET", "/inbox")).items.find((i: { taskId: string; decision?: object }) => i.taskId === id && i.decision)?.decision);
		const decide = (id: string, decision: { id: string }, option: number) => client.json("POST", `/decisions/${id}/${decision.id}/resolve`, { body: { option } });

		test("界面知道这是练习", async () => {
			const me = await client.json("GET", "/me");
			assert.equal(me.practice, true);
			assert.deepEqual(me.agents.map((a: { id: string }) => a.id), ["builder", "checker"]);
		});

		test("agent 说做完了：先被测试挡回去，再被独立验证抓住，打回之后才真的做对", async () => {
			const first = await reach(p.tasks.coupons, "in_review");
			assert.equal(first.verifier.conclusion, "fail");
			assert.equal(first.verifier.independentModel, true);
			const blocker = first.verifier.findings.find((f: { severity: string }) => f.severity === "blocker");
			assert.equal(blocker.criterionId, "c3");
			assert.equal(langOf(blocker.text), lang);
			const { events } = await client.json("GET", `/tasks/${p.tasks.coupons}/events`);
			const seen = events.map((e: { type?: string; body?: { type: string } }) => e.type ?? e.body?.type);
			assert.equal(seen.filter((t: string) => t === "self_check.failed").length, 1, "第一次没过测试，系统自己退回去重做");
			await client.json("POST", `/tasks/${p.tasks.coupons}/request-changes`, { body: { expectedVersion: first.version, summary: blocker.text, commentIds: [], attentionMs: 0 } });
			const second = await until("改好", async () => { const t = await show(p.tasks.coupons); return t.state === "in_review" && t.version > first.version + 1 ? t : undefined; });
			assert.equal(second.verifier.conclusion, "pass");
			const { card } = await client.json("GET", `/tasks/${p.tasks.coupons}/card`);
			await client.json("POST", `/tasks/${p.tasks.coupons}/accept`, { body: { expectedVersion: second.version, inspected: card.mustInspect, attentionMs: 0 } });
			await until("推出分支", async () => ((await show(p.tasks.coupons)).delivery.length ? true : undefined));
			assert.match(execFileSync("git", ["-C", join(p.dir, "corner-shop"), "show", `tna/${p.tasks.coupons}:src/cart.js`], { encoding: "utf8" }), /Math\.max\(0/);
		});

		test("要人选的停下来问，照选的做", async () => {
			const decision = await asked(p.tasks.euros);
			assert.equal(decision.options.length, 2);
			assert.equal(langOf(decision.question), lang);
			await decide(p.tasks.euros, decision, 1);
			const done = await reach(p.tasks.euros, "in_review");
			assert.equal(done.contract.criteria[0].status, "pass");
			assert.ok(done.artifacts.length > 0);
			assert.ok((await client.json("GET", `/tasks/${p.tasks.euros}/card`)).card.changeGroups[0].files.includes("rates.json"));
		});

		test("契约由人确认；打标签要批，批了才有标签", async () => {
			const task = await show(p.tasks.notes);
			assert.equal(task.state, "clarifying");
			assert.equal(langOf(task.draft.contract.criteria[1].text), lang);
			await client.json("POST", `/tasks/${task.id}/confirm`, { body: { expectedVersion: task.version, tookMs: 0, ...(task.draftHash ? { draftHash: task.draftHash } : {}) } });
			const approval = await asked(task.id);
			assert.match(approval.question, /git tag v1\.1\.0/);
			await decide(task.id, approval, 0);
			await reach(task.id, "in_review");
		});

		test("剧本之外的活：起草时就说清楚做不了", async () => {
			const { task } = await client.json("POST", "/messages", { body: { text: lang === "zh" ? "把数据库换成 Postgres" : "Move the database to Postgres", project: "corner-shop", kind: "task" } });
			const drafted = await until("起草", async () => { const t = await show(task.id); return t.draft ? t : undefined; });
			assert.match(JSON.stringify(drafted.draft), /npx tna-cli/);
			// 确认之后直接结束：不变成「被卡住了」来问人，收件箱另列一张卡
			await client.json("POST", `/tasks/${task.id}/confirm`, { body: { expectedVersion: drafted.version, tookMs: 0, ...(drafted.draftHash ? { draftHash: drafted.draftHash } : {}) } });
			const ended = await reach(task.id, "cancelled");
			assert.equal(ended.practiceOnly, true);
			assert.deepEqual(ended.decisionRequests, []);
			const inbox = await client.json("GET", "/inbox");
			assert.ok(!inbox.items.some((i: { taskId: string }) => i.taskId === task.id));
			assert.deepEqual(inbox.practiceOnly, [{ taskId: task.id, goal: ended.intent.goal }]);
		});
	});
}

test("演完了再打回，不会编造新的改动", () => {
	const steps = perform(`目标：${GOALS.coupons.en}`, () => "applyCoupons function applyCoupon( Math.max(0");
	assert.equal(steps.length, 1);
	assert.ok("say" in steps[0]!);
});

test("命令：给出登录链接；Ctrl-C 之后练习用的目录就没了", async () => {
	const temp = mkdtempSync(join(tmpdir(), "tna-try-test-"));
	try {
		const child = spawn(process.execPath, ["--disable-warning=ExperimentalWarning", resolve(import.meta.dirname, "../src/tna/cli.ts"), "try", "--no-open"], { cwd: temp, env: { ...process.env, TMPDIR: temp, TNA_HOME: join(temp, "real-home"), PATH: `/usr/bin:/bin:${resolve(process.execPath, "..")}`, TNA_LANG: "en" } });
		let out = "";
		child.stdout.on("data", (d) => { out += d; });
		child.stderr.on("data", (d) => { out += d; });
		const link = await until("登录链接", async () => /http:\/\/127\.0\.0\.1:\d+\/#login=\S+/.exec(out)?.[0]);
		assert.equal((await fetch(link.split("#")[0]!)).status, 200);
		assert.equal(readdirSync(temp).filter((n) => n.startsWith("tna-try-")).length, 1);
		child.kill("SIGINT");
		const code = await new Promise((done) => child.on("exit", done));
		assert.equal(code, 0, out);
		assert.deepEqual(readdirSync(temp).filter((n) => n.startsWith("tna-try-")), []);
		assert.equal(existsSync(join(temp, "real-home")), false, "不碰人自己的 ~/.tna");
		assert.doesNotMatch(out, /[\u4e00-\u9fff]/, "英文界面不夹中文");
	} finally {
		rmSync(temp, { recursive: true, force: true });
	}
});
