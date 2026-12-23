import assert from "node:assert/strict";
import { test } from "node:test";
import { TnaError } from "../src/tna/db.ts";
import { MAX_NOTES_PER_RUN, MAX_SEARCHES_PER_RUN } from "../src/tna/orchestrator/agent-memory.ts";
import { PROMPT_MAX_BYTES } from "../src/tna/orchestrator/prompt.ts";
import { estimateTokens } from "../src/tna/memory/compiler.ts";
import { alice, as, harness, type Harness, reportText } from "./fixtures/tna-fakes.ts";
import { ROUTE_1 } from "../src/tna/memory/compiler.ts";

const code = (c: string) => (err: unknown) => err instanceof TnaError && err.code === c;
const sys = { tenantId: "t1", actor: { kind: "system" as const, id: "test" } };

test("七十多小时、几十轮运行、累计远超上下文窗口：提示词始终有界，关键决定一条不丢", { timeout: 110_000 }, async () => {
	const h = harness();
	const RUNS = 60;
	const prompts: string[] = [];
	let tokens = 0;
	h.executor.script = async (run) => {
		const n = prompts.push(run.spec.prompt);
		// 每一轮 agent 自己都吃掉接近一个窗口
		run.hooks.onUsage({ inputTokens: 150_000, outputTokens: 2000, cacheReadTokens: 0, costUsd: 0.01, activeMs: 1000 });
		tokens += 150_000;
		if (n === RUNS) return run.complete({ summary: "全部完成" });
		return { kind: "completed", finalText: reportText({
			status: "decision", summary: `第 ${n} 轮：${"迁移了一批表，跑通了校验。".repeat(20)}`,
			decision: { question: `第 ${n} 批数据表怎么处理冲突？`, recommended: 0, options: [{ label: `按方案${n}合并`, consequence: "保留两边" }, { label: "跳过", consequence: "之后再说" }] },
		}) };
	};
	await h.app.start();
	const id = await h.delegate("把旧库迁到新库");
	h.confirm(id, { budget: { timeMin: 100_000, costUsd: 1000, interrupts: 500 } });
	const start = h.clock.at;
	for (let n = 1; n < RUNS; n++) {
		await h.until(() => h.task(id).decisionRequests.some((r) => r.status === "open"), `第 ${n} 轮的提问`);
		h.app.resolveDecision(alice, id, h.openRequest(id).id, 0, n === 1 ? "主键冲突一律以旧库为准" : undefined);
		h.clock.at += 80 * 60_000;
	}
	await h.idle();
	assert.equal(h.task(id).state, "in_review", h.task(id).failure?.reason);
	assert.ok(h.clock.at - start > 72 * 3_600_000);
	assert.ok(tokens > 5_000_000);

	const sizes = prompts.map((p) => Buffer.byteLength(p));
	assert.ok(Math.max(...sizes) <= PROMPT_MAX_BYTES);
	// 不只是没撑爆：后半程不再随轮数增长
	assert.ok(sizes.at(-1)! < sizes[RUNS / 2]! * 1.5, `${sizes[RUNS / 2]} → ${sizes.at(-1)}`);
	const last = prompts.at(-1)!;
	for (let n = 1; n < RUNS; n++) assert.ok(last.includes(`按方案${n}合并`), `第 ${n} 轮的决定丢了`);
	const manifest = h.app.memory.manifest(sys, h.task(id).manifests.at(-1)!);
	assert.ok(manifest.tokensUsed <= manifest.tokenBudget);
	assert.ok(manifest.items.some((i) => i.layer === "task"));
	await h.close();
});

test("换了全新会话续跑：以前的决定、失败过的做法都在提示词里", async () => {
	const h = harness();
	let n = 0;
	const prompts: string[] = [];
	h.executor.script = async (run) => {
		prompts.push(run.spec.prompt);
		n++;
		if (n === 1) return { kind: "completed", finalText: reportText({ status: "decision", decision: { question: "缓存用什么？", recommended: 0, options: [{ label: "Redis", consequence: "多一个依赖" }, { label: "内存", consequence: "重启即失" }] } }) };
		if (n === 2) return { kind: "failed", reason: "依赖安装卡死" };
		if (n === 3) return { kind: "failed", reason: "工作区没了", sessionGone: true };
		run.write("a.ts", "ok");
		return run.complete();
	};
	await h.app.start();
	const id = await h.run("加缓存");
	h.app.resolveDecision(alice, id, h.openRequest(id).id, 1, "不想多一个依赖");
	await h.idle();
	h.app.retry(alice, id, "再试一次");
	await h.idle();
	h.app.retry(alice, id, "重来");
	await h.idle();
	assert.equal(h.task(id).state, "in_review");
	const last = prompts.at(-1)!;
	assert.match(last, /决定：缓存用什么？ → 内存（不想多一个依赖）/);
	assert.match(last, /没有通过的做法[^\n]*依赖安装卡死/);
	const manifest = h.app.memory.manifest(sys, h.task(id).manifests.at(-1)!);
	assert.equal(h.app.memory.replay(sys, manifest.id).identical, true);
	await h.close();
});

test("人删掉或改过的任务记忆不会从事件里又长出来", async () => {
	const h = harness();
	let n = 0;
	h.executor.script = async (run) => (++n <= 3
		? { kind: "completed", finalText: reportText({ status: "decision", decision: { question: `问题${n}`, recommended: 0, options: [{ label: `甲${n}`, consequence: "x" }, { label: `乙${n}`, consequence: "y" }] } }) }
		: run.complete());
	await h.app.start();
	const id = await h.run("加开关");
	for (let i = 1; i <= 2; i++) {
		h.app.resolveDecision(alice, id, h.openRequest(id).id, 0);
		await h.idle();
	}
	const entries = () => h.app.memory.list(alice, { namespace: `task:${id}`, status: "active" });
	const first = entries().find((e) => e.content.includes("甲1"))!;
	const second = entries().find((e) => e.content.includes("甲2"))!;
	assert.equal(first.trust, "instruction");
	assert.equal(first.source.author, "alice");
	h.app.memory.erase(as("root"), first.id);
	h.app.correctMemory(alice, second.id, "决定：问题2 → 改用丙");
	h.app.resolveDecision(alice, id, h.openRequest(id).id, 0);
	await h.idle();
	const now = entries().map((e) => e.content).join("\n");
	assert.doesNotMatch(now, /甲1|甲2/);
	assert.match(now, /改用丙/);
	assert.match(now, /甲3/);
	await h.close();
});

test("任务记忆只给看得到这个任务的人", async () => {
	const h = harness();
	h.executor.script = async (run) => (run.spec.prompt.includes("选哪个") ? run.complete()
		: { kind: "completed", finalText: reportText({ status: "decision", decision: { question: "选哪个", recommended: 0, options: [{ label: "甲", consequence: "x" }, { label: "乙", consequence: "y" }] } }) });
	await h.app.start();
	const id = await h.run("保险库改造", { project: "secret", actor: "mallory" });
	h.app.resolveDecision(as("mallory"), id, h.openRequest(id).id, 0);
	await h.idle();
	assert.ok(h.app.memory.list(as("mallory"), { layer: "task" }).length > 0);
	assert.deepEqual(h.app.memory.list(as("bob"), { layer: "task" }), []);
	await h.close();
});

test("运行内服务：查询记入清单、展开、记笔记，都只及本任务；运行结束即失效", async () => {
	const h = harness({ agentTools: true });
	const long = `支付回调的重试约定：${"先查订单状态再决定是否重放，".repeat(80)}`;
	const olivia = as("olivia");
	const stated = (content: string) => ({ namespace: "project:web", layer: "project" as const, content, source: { kind: "human_stated" as const, ref: "test", author: "olivia" } });
	// 用旧版策略：无关的条目开工时不装，运行中才查进来
	h.app.memory.policies.activate(olivia, "web", { ...ROUTE_1, version: "web-old" }, "旧版");
	const { entry } = h.app.memory.write(olivia, stated(long));
	h.app.memory.write(as("olivia"), { ...stated("保险库的支付回调走单独通道"), namespace: "project:secret" });
	let release = () => {};
	const gate = new Promise<void>((r) => { release = r; });
	let runId = "";
	let prompt = "";
	h.executor.script = async (run) => {
		runId = run.spec.runId;
		prompt = run.spec.prompt;
		await gate;
		return run.complete();
	};
	await h.app.start();
	const id = await h.delegate("修复登录超时");
	h.confirm(id);
	await h.until(() => runId !== "");
	const memory = h.app.agentMemory;

	assert.match(prompt, /memory_search/);
	const found = memory.search(runId, "支付回调 重试");
	assert.deepEqual(found.items.map((i) => i.form), ["summary_with_pointer"]);
	assert.doesNotMatch(found.text, /保险库/);
	const cite = found.items[0]!.cite;
	assert.ok(found.text.includes(`[${cite}]`));
	assert.equal(memory.expand(runId, cite).content, entry.content);
	const item = h.app.memory.manifest(sys, h.task(id).manifests.at(-1)!).items.find((i) => i.cite === cite)!;
	assert.equal(item.addedMidRun, true);

	memory.note(runId, "登录超时来自 session 表锁");
	assert.match(memory.search(runId, "session 表锁").text, /登录超时来自 session 表锁/);
	assert.throws(() => memory.note(runId, "  "), code("invalid_input"));
	assert.throws(() => memory.note(runId, "token=ghp_0123456789abcdefghijklmnopqrstuvwxyz"), code("gate_rejected"));
	for (let i = 1; i < MAX_NOTES_PER_RUN; i++) memory.note(runId, `笔记 ${i}`);
	assert.throws(() => memory.note(runId, "太多了"), code("forbidden"));
	for (let i = 2; i < MAX_SEARCHES_PER_RUN; i++) memory.search(runId, `查询 ${i}`);
	assert.throws(() => memory.search(runId, "还查"), code("forbidden"));

	release();
	await h.idle();
	assert.throws(() => memory.search(runId, "支付"), code("not_found"));
	assert.throws(() => memory.note("run_nope", "x"), code("not_found"));

	// 下一轮（可能是全新会话）看得到上一轮的笔记
	h.executor.script = async (run) => { prompt = run.spec.prompt; return run.complete(); };
	h.app.requestChanges(alice, id, { expectedVersion: h.task(id).version, summary: "登录超时的锁还在" });
	await h.idle();
	assert.match(prompt, /登录超时来自 session 表锁/);
	await h.close();
});

test("agent 没有展开工具时，长条目直接给全文，提示词里不出现 expand", async () => {
	const h = harness();
	const long = `登录超时的处理约定：${"先查会话表再重试，".repeat(70)}收尾写日志`;
	assert.ok(estimateTokens(long) > 400);
	h.app.memory.write(as("olivia"), { namespace: "project:web", layer: "project", content: long, source: { kind: "human_stated", ref: "test", author: "olivia" } });
	await h.app.start();
	await h.run("修复登录超时");
	const { prompt } = h.executor.specs[0]!;
	assert.match(prompt, /收尾写日志/);
	assert.doesNotMatch(prompt, /expand|memory_search/);
	await h.close();
});
