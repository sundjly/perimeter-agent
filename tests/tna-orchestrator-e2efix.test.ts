/** 首次全链路运行暴露的问题 */
import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { existsSync, mkdirSync, mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import { TnaError } from "../src/tna/db.ts";
import { sweepGitTemps } from "../src/tna/orchestrator/gateway-executor.ts";
import { ModelError } from "../src/tna/orchestrator/model-client.ts";
import { createTna } from "../src/tna/orchestrator/wiring.ts";
import { alice, as, harness, type Harness, type HarnessOptions } from "./fixtures/tna-fakes.ts";

const it = (name: string, body: (h: Harness) => Promise<void>, options: HarnessOptions = {}) => test(name, async () => {
	const h = harness(options);
	await h.app.start();
	try {
		await body(h);
	} finally {
		await h.close();
	}
});

async function requirement(h: Harness, confirm: Record<string, unknown> = {}) {
	const parent = await h.run("暗色模式", { project: "multi", kind: "requirement" }, confirm);
	const children = h.task(parent).relations.children;
	const byRepo = (repo: string) => children.find((id) => h.task(id).scope!.resources.some((r) => r.id === repo))!;
	return { parent, children, byRepo };
}
const card = (h: Harness, id: string) => h.app.card(alice, id).card;

it("审阅卡只给当前提交的 diff 与证据，并标明任务与仓库", async (h) => {
	const id = await h.run();
	h.app.requestChanges(alice, id, { expectedVersion: h.task(id).version, summary: "换个写法" });
	await h.idle();
	assert.ok(h.task(id).artifacts.length >= 2, "历史仍在事件里");
	const c = card(h, id);
	assert.equal(c.artifacts.length, 1);
	assert.equal(c.artifacts[0]!.runId, h.task(id).submissionRunId);
	assert.deepEqual([c.artifacts[0]!.taskId, c.artifacts[0]!.repo], [id, "site"]);
	assert.equal(c.evidence.length, 1);
	assert.deepEqual([c.evidence[0]!.taskId, c.evidence[0]!.repo], [id, "site"]);
	assert.ok(c.changeGroups.every((g) => g.taskId === id && g.repo === "site"));
});

it("父卡片：子任务证据与父任务的抄件只出现一次；重新聚合后仍然如此", async (h) => {
	const { parent, byRepo } = await requirement(h);
	const check = () => {
		const c = card(h, parent);
		assert.deepEqual(c.artifacts.map((a) => a.repo).sort(), ["a", "b", "c"]);
		assert.equal(c.evidence.length, 3);
		assert.equal(new Set(c.evidence.map((e) => e.id)).size, 3);
		assert.deepEqual(c.evidence.map((e) => e.repo).sort(), ["a", "b", "c"]);
		const ids = new Set(c.evidence.map((e) => e.id));
		assert.ok(c.criteria.every((x) => x.evidenceRefs.length === 1 && ids.has(x.evidenceRefs[0]!)), JSON.stringify(c.criteria));
		assert.deepEqual(c.changeGroups.map((g) => g.repo).sort(), ["a", "b", "c"]);
		assert.deepEqual(c.batch!.commonGroups[0]!.parts.map((p) => p.repo).sort(), ["a", "b", "c"]);
	};
	check();
	const target = byRepo("b");
	h.app.requestChanges(alice, target, { expectedVersion: h.task(target).version, summary: "按钮颜色不对" });
	await h.idle();
	assert.equal(h.task(parent).state, "in_review", h.task(parent).failure?.reason);
	check();
});

const skipping = (rounds: { expire: boolean }) => async (h: Harness) => {
	// 第一轮审批过期（执行端自己拒绝），之后照常完成
	let turn = 0;
	h.executor.script = async (run) => {
		run.write("src/a.ts", `v${++turn}`);
		if (turn === 1 || !rounds.expire) await run.waitApproval(`apr${turn}`);
		return run.complete({ changeGroups: [{ intent: "实现", summary: "改动", files: ["src/a.ts"] }] });
	};
	const id = await h.delegate();
	h.clock.at = 10 ** 13 - 90_000;
	h.confirm(id);
	await h.until(() => h.task(id).state === "waiting", "等审批");
	h.clock.at = 10 ** 13 + 60_000;
	await h.until(() => h.task(id).decisionRequests.some((r) => r.status === "open" && r.kind === "choice"), "问人");
	return id;
};

it("审批过期无人批复：不按完成提交，问人且不超时；按原样提交时记为未验证", async (h) => {
	const id = await skipping({ expire: true })(h);
	const request = h.openRequest(id);
	assert.match(request.question, /rm apr1/);
	assert.deepEqual(request.options.map((o) => o.label), ["重新尝试（会再次请求批准）", "按没有执行的结果提交审阅"]);
	assert.equal(request.recommended, 0);
	assert.equal(request.timeout.defaultOption, "keep_waiting");
	assert.ok(!h.types(id).includes("work.submitted"));
	h.clock.at += 30 * 86_400_000;
	await new Promise((r) => setTimeout(r, 40));
	assert.equal(h.task(id).state, "waiting");
	h.app.resolveDecision(alice, id, request.id, 1);
	await h.idle();
	assert.equal(h.task(id).state, "in_review", h.task(id).failure?.reason);
	assert.equal(h.executor.specs.length, 1);
	assert.ok(card(h, id).unverified.some((u) => u.includes("rm apr1")), JSON.stringify(card(h, id).unverified));
	assert.equal(card(h, id).artifacts.length, 1);
});

it("审批过期后选择重试：重开一次运行并再次请求批准，批了就照常提交", async (h) => {
	h.clock.at = 1_700_000_000_000;
	const id = await skipping({ expire: false })(h);
	h.app.resolveDecision(alice, id, h.openRequest(id).id, 0);
	h.clock.at = 10 ** 13 - 90_000;
	await h.until(() => h.task(id).decisionRequests.some((r) => r.status === "open" && r.kind === "step_approval"), "再次请求批准");
	assert.match(h.executor.specs[1]!.prompt, /rm apr1/);
	h.app.resolveDecision(alice, id, h.openRequest(id).id, 0);
	// 这一轮的操作名与过期那次不同：旧的那次仍算没做，按原样提交
	await h.until(() => h.task(id).decisionRequests.some((r) => r.status === "open" && r.kind === "choice"), "再问");
	h.app.resolveDecision(alice, id, h.openRequest(id).id, 1);
	await h.idle();
	assert.equal(h.task(id).state, "in_review");
});

it("同一操作重试后被人批准：不再追问", async (h) => {
	let turn = 0;
	h.executor.script = async (run) => {
		run.write("src/a.ts", `v${++turn}`);
		await run.waitApproval("apr1");
		return run.complete({});
	};
	const id = await h.delegate();
	h.clock.at = 10 ** 13 - 90_000;
	h.confirm(id);
	await h.until(() => h.task(id).state === "waiting", "等审批");
	h.clock.at = 10 ** 13 + 60_000;
	await h.until(() => h.task(id).decisionRequests.some((r) => r.status === "open" && r.kind === "choice"), "问人");
	h.clock.at = 10 ** 13 - 90_000;
	h.app.resolveDecision(alice, id, h.openRequest(id).id, 0);
	await h.until(() => h.task(id).decisionRequests.some((r) => r.status === "open" && r.kind === "step_approval"), "再次请求批准");
	h.app.resolveDecision(alice, id, h.openRequest(id).id, 0);
	await h.idle();
	assert.equal(h.task(id).state, "in_review", h.task(id).failure?.reason);
	assert.ok(!card(h, id).unverified.some((u) => u.includes("rm apr1")));
});

it("人拒绝的审批不追问", async (h) => {
	h.executor.script = async (run) => {
		await run.waitApproval("apr1");
		run.write("src/a.ts", "a");
		return run.complete({});
	};
	const id = await h.run();
	h.app.resolveDecision(alice, id, h.openRequest(id).id, 1);
	await h.idle();
	assert.equal(h.task(id).state, "in_review");
});

it("确认时排除一个仓库：写权限一并收走，它的机器判据丢掉", async (h) => {
	const parent = await h.delegate("暗色模式", { project: "multi", kind: "requirement" });
	const subtasks = ["a", "b"].map((repo, i) => ({ key: repo, goal: repo, repo, criteriaIds: [`c${i + 1}`], dependsOn: [] }));
	// 草案里 c 的判据原样带回：应当丢掉
	h.confirm(parent, { subtasks });
	await h.idle();
	assert.deepEqual(h.task(parent).scope!.resources.map((r) => r.id), ["a", "b"]);
	assert.deepEqual(h.task(parent).contract!.criteria.map((c) => c.id), ["c1", "c2"]);
	assert.equal(h.task(parent).state, "in_review", h.task(parent).failure?.reason);
	assert.ok(card(h, parent).criteria.every((c) => c.status === "pass"));
});

it("给被排除的仓库新加机器判据：说清楚地拒绝", async (h) => {
	const parent = await h.delegate("暗色模式", { project: "multi", kind: "requirement" });
	const subtasks = [{ key: "a", goal: "a", repo: "a", criteriaIds: ["c1"], dependsOn: [] }];
	assert.throws(
		() => h.confirm(parent, { subtasks, criteria: [{ text: "c 的单测", check: "machine", checkId: "test", repo: "c" }] }),
		(e: TnaError) => e.code === "invalid_input" && e.message.includes("仓库 c 不在"),
	);
});

it("不分解时按保留的判据收窄仓库", async (h) => {
	const parent = await h.delegate("暗色模式", { project: "multi", kind: "requirement" });
	h.confirm(parent, { criteria: [{ id: "c1", text: "a 单测通过", check: "machine" }] });
	await h.idle();
	assert.deepEqual(h.task(parent).scope!.resources.map((r) => r.id), ["a"]);
	assert.ok(h.executor.specs.every((s) => s.repo === "a"));
});

it("返工后新报告没提到的文件沿用此前的说明", async (h) => {
	let turn = 0;
	h.executor.script = async (run) => {
		if (++turn === 1) {
			run.write("src/a.ts", "a");
			run.write("src/x.ts", "x");
			return run.complete({ changeGroups: [{ intent: "登录改造", summary: "新组件", files: ["src/a.ts"] }] });
		}
		run.write("src/b.ts", "b");
		return run.complete({ changeGroups: [{ intent: "补测试", summary: "新增", files: ["src/b.ts"] }] });
	};
	const id = await h.run();
	h.app.requestChanges(alice, id, { expectedVersion: h.task(id).version, summary: "补测试" });
	await h.idle();
	const groups = h.task(id).changeGroups.map((g) => [g.intent, g.files]);
	assert.deepEqual(groups, [["补测试", ["src/b.ts"]], ["登录改造", ["src/a.ts"]], ["未说明的改动", ["src/x.ts"]]]);
	assert.deepEqual(h.task(id).changeGroups[1]!.artifactRefs, h.task(id).changeGroups[0]!.artifactRefs);
});

it("记忆纠正引起的重跑单独记录，不是原样接受", async (h) => {
	const entry = h.app.memory.write(as("olivia"), { namespace: "project:multi", layer: "project", content: "暗色模式用变量 v1", source: { kind: "human_stated", ref: "t", author: "olivia" } }).entry;
	h.executor.script = async (run) => {
		run.write("src/a.ts", run.spec.runId);
		const cite = /\[(M\d+)\] \(/.exec(run.spec.prompt)?.[1];
		return run.complete({ cited: cite ? [{ cite }] : [] });
	};
	const { parent, children } = await requirement(h);
	assert.equal(h.app.correctMemory(as("olivia"), entry.id, "暗色模式用变量 v2").rerun, true);
	await h.idle();
	for (const id of [parent, ...children]) {
		const types = h.types(id);
		assert.ok(types.includes("rerun.requested"), `${id} ${types}`);
		assert.ok(!types.includes("changes.requested"));
		assert.equal(h.task(id).submissions, 2);
		const event = h.events(id).find((e) => e.body.type === "rerun.requested")!;
		assert.ok(event.body.type === "rerun.requested" && event.body.memoryIds.includes(entry.id) && event.body.summary.includes(entry.id));
	}
	h.accept(parent);
	await h.idle();
	const outcomes = h.db.all<{ outcome: string }>("SELECT DISTINCT outcome FROM tna_orch_outcomes");
	assert.deepEqual(outcomes.map((o) => o.outcome), ["accepted_after_changes"]);
});

it("聚合卡片合并相同的未验证项与风险原因", async (h) => {
	h.executor.script = async (run) => {
		run.write(`src/auth/${run.spec.repo}.ts`, "const a = 1;");
		return run.complete({ changeGroups: [{ intent: "实现", summary: "改动", files: [`src/auth/${run.spec.repo}.ts`] }] });
	};
	h.verifyResult = () => ({ conclusion: "unavailable" });
	const { parent } = await requirement(h);
	const c = card(h, parent);
	const reason = c.riskReasons.filter((r) => r.startsWith("改动触及鉴权"));
	assert.equal(reason.length, 1, JSON.stringify(c.riskReasons));
	for (const repo of ["a", "b", "c"]) assert.ok(reason[0]!.includes(`src/auth/${repo}.ts（${repo}）`), reason[0]);
	assert.equal(new Set(c.unverified).size, c.unverified.length);
	assert.ok(c.unverified.some((u) => u.endsWith("（仓库：a、b、c）")), JSON.stringify(c.unverified));
});

test("归属：闲聊是例外", async () => {
	const h = harness();
	const app = createTna({ ...(h.db.close(), await h.app.stop(), h.options()) });
	await app.start();
	try {
		const post = (text: string, extra: Record<string, unknown> = {}) => app.postMessage(alice, { text, project: "web", ...extra });
		for (const text of ["给帮助中心首页的标题换个颜色", "帮我记一下下周要对账", "首页打开很慢。", "好的，把标题改了", "为什么登录总是超时？", "今天之内发版"]) {
			assert.notEqual((await post(text)).action, "chat", text);
		}
		for (const text of ["早上好", "辛苦了，谢谢！", "什么是幂等键？", "👍"]) assert.equal((await post(text)).action, "chat", text);
		assert.equal((await post("早上好", { kind: "task" })).action, "created", "显式类别不当闲聊");
		const chat = await app.postMessage(alice, { text: "什么是灰度发布？" });
		assert.equal(chat.action, "chat");
		const task = await app.reassignMessage(alice, chat.messageId, { newTask: true, project: "web" });
		assert.equal(task.action, "created");
		const named = await app.postMessage(alice, { text: "web 是什么？" });
		assert.equal((await app.reassignMessage(alice, named.messageId, { newTask: true })).action, "created");
	} finally {
		await app.stop();
		h.db.close();
	}
});

test("清理自己死掉的进程留下的 git 临时目录，不碰别人的", () => {
	const root = mkdtempSync(join(tmpdir(), "tna-sweep-"));
	const dead = spawnSync(process.execPath, ["-e", ""]).pid;
	const names = { dead: `tna-git-${dead}-abc`, alive: `tna-git-${process.ppid}-abc`, other: "tna-git-zzz", unrelated: `tna-orch-${dead}-abc` };
	for (const n of Object.values(names)) mkdirSync(join(root, n));
	sweepGitTemps(root);
	assert.ok(!existsSync(join(root, names.dead)));
	for (const n of [names.alive, names.other, names.unrelated]) assert.ok(existsSync(join(root, n)), n);
	rmSync(root, { recursive: true, force: true });
});

it("模型端拒绝请求内容后，重试换全新的会话；重试原因带给 agent", async (h) => {
	const seen: { session: string; prompt: string }[] = [];
	h.executor.script = async (run) => {
		seen.push({ session: run.spec.sessionRef, prompt: run.spec.prompt });
		if (seen.length === 1) return { kind: "failed", reason: "网关炸了" };
		if (seen.length === 2) return { kind: "failed", reason: '403: {"message":"出站内容命中凭据特征（dlp_block）"}' };
		run.write("src/a.ts", "const a = 1;");
		return run.complete({});
	};
	const id = await h.run();
	h.app.retry(alice, id, "网络恢复了");
	await h.idle();
	assert.match(h.task(id).failure!.reason, /疑似密钥.*重试会换一个全新的工作区/);
	h.app.retry(alice, id, "假令牌换个写法");
	await h.idle();
	assert.equal(h.task(id).state, "in_review", h.task(id).failure?.reason);
	assert.equal(seen[0]!.session, seen[1]!.session, "一般失败接着原来的工作区");
	assert.notEqual(seen[1]!.session, seen[2]!.session);
	assert.match(seen[1]!.prompt, /网络恢复了/);
	assert.match(seen[2]!.prompt, /假令牌换个写法[\s\S]*从头做/);
	const card = h.app.card(alice, id);
	assert.ok(card.card.artifacts.some((a) => a.kind === "diff"), "验证与快照用的是新工作区");
});

it("起草模型的回答被截断：退回模板并说明原因，花掉的钱照样记账", async (h) => {
	const usage = { inputTokens: 10, outputTokens: 8000, cacheReadTokens: 0, costUsd: 0.02, activeMs: 5 };
	const drafter = { id: "drafter", complete: async () => { throw new ModelError("bad_response", "模型输出达到长度上限被截断", usage); } };
	const app = createTna({ ...(h.db.close(), await h.app.stop(), h.options()), models: { drafter } });
	await app.start();
	try {
		const { taskId } = await app.postMessage(alice, { text: "把首页标题改成蓝色", project: "web", kind: "task" });
		await app.idle();
		const task = app.store.get(alice, taskId!);
		assert.equal(task.draft!.origin.kind, "fallback");
		assert.match(task.draft!.openQuestions.join(), /达到长度上限/);
		assert.equal(task.usage.costUsd, 0.02);
	} finally {
		await app.stop();
		h.db.close();
	}
});

const twoWays = { question: "用哪个库", options: [{ label: "MYSQL-B", consequence: "后果" }, { label: "PG", consequence: "后果" }], recommended: 1 };

for (const [name, failure, notice] of [
	["内容被拒", { kind: "failed", reason: '403: {"message":"dlp_block"}' }, /内容被拒绝/],
	["会话丢失", { kind: "failed", reason: "工作区丢失", sessionGone: true }, /无法恢复/],
	["接回时会话已终止", { kind: "lost", reason: "会话已终止", sessionGone: true }, /无法恢复/],
] as const) {
	it(`${name}后重试：换全新会话，带上历次人工决定与修改意见`, async (h) => {
		const seen: { session: string; prompt: string }[] = [];
		h.executor.script = async (run) => {
			seen.push({ session: run.spec.sessionRef, prompt: run.spec.prompt });
			if (seen.length === 1) return run.complete({ status: "decision", decision: twoWays });
			if (seen.length === 3) return failure;
			run.write("src/a.ts", `const a = ${seen.length};`);
			return run.complete({});
		};
		const id = await h.run();
		h.app.resolveDecision(alice, id, h.openRequest(id).id, 0);
		await h.idle();
		h.app.requestChanges(alice, id, { expectedVersion: h.task(id).version, summary: "早先的修改意见" });
		await h.idle();
		h.app.retry(alice, id, "再来");
		await h.idle();
		assert.notEqual(seen[3]!.session, seen[2]!.session);
		assert.match(seen[3]!.prompt, /MYSQL-B/);
		assert.match(seen[3]!.prompt, /早先的修改意见/);
		assert.match(seen[3]!.prompt, notice);
		assert.match(seen[3]!.prompt, /之前的改动都丢失了/);
	});
}

it("普通的 400/403 不换工作区", async (h) => {
	const sessions: string[] = [];
	h.executor.script = async (run) => {
		sessions.push(run.spec.sessionRef);
		if (sessions.length === 1) return { kind: "failed", reason: "403: 上游没有权限" };
		if (sessions.length === 2) return { kind: "failed", reason: "400: bad request" };
		return run.complete({});
	};
	const id = await h.run();
	for (let i = 0; i < 2; i++) {
		h.app.retry(alice, id, "配置修好了");
		await h.idle();
	}
	assert.equal(new Set(sessions).size, 1);
});
