import assert from "node:assert/strict";
import { test } from "node:test";
import { TnaError, type TnaErrorCode } from "../src/tna/db.ts";
import type { ModelClient } from "../src/tna/orchestrator/ports.ts";
import { createTna } from "../src/tna/orchestrator/wiring.ts";
import { alice, as, harness, latch, type FakeRun, type Harness, type HarnessOptions } from "./fixtures/tna-fakes.ts";

const code = (expected: TnaErrorCode) => (err: unknown) => err instanceof TnaError && err.code === expected;

const it = (name: string, body: (h: Harness) => Promise<void>, options: HarnessOptions = {}) => test(name, async () => {
	const h = harness(options);
	await h.app.start();
	try {
		await body(h);
	} finally {
		await h.close();
	}
});

/** 第一轮运行挂住，直到 open */
function holdFirst(h: Harness, count = 1) {
	const gate = latch();
	let turn = 0;
	h.executor.script = async (run) => {
		if (++turn <= count) await gate.opened;
		run.write(`src/${run.spec.taskId}.ts`, run.spec.runId);
		return run.complete({});
	};
	return gate;
}
const post = (h: Harness, taskId: string, text: string, actor = "alice") => h.app.postMessage(as(actor), { text, taskId });
const running = async (h: Harness, count = 1, extra: Parameters<Harness["delegate"]>[1] = {}) => {
	const id = await h.delegate("修复登录超时", extra);
	h.confirm(id);
	await h.until(() => h.executor.starts.length === count, "开跑");
	return id;
};
const prompts = (h: Harness, taskId: string) => h.executor.specs.filter((s) => s.taskId === taskId).map((s) => s.prompt);
const reasons = (h: Harness, id: string) => h.events(id).flatMap((e) => (e.body.type === "run.started" ? [e.body.reason] : []));

// ───────────── 1. 补充的话不能丢 ─────────────

it("运行中补充的话：本轮结束不提交，带着它再跑一轮（重启后仍记得）", async (h) => {
	const gate = holdFirst(h);
	const id = await running(h);
	const result = await post(h, id, "记得兼容旧版本");
	assert.match(result.reason, /本次运行结束后/);
	await h.app.stop();
	await h.app.start();
	gate.open();
	await h.until(() => h.task(id).state === "in_review", "进入审阅");
	assert.deepEqual(reasons(h, id), ["first", "changes"]);
	assert.match(prompts(h, id)[1]!, /记得兼容旧版本/);
	assert.equal(h.types(id).filter((t) => t === "work.submitted").length, 1);
});

it("以决策结束的运行不算带过：下一轮带上，且不再多跑", async (h) => {
	const gate = latch();
	let turn = 0;
	h.executor.script = async (run) => {
		run.write("src/a.ts", run.spec.runId);
		if (++turn > 1) return run.complete({});
		await gate.opened;
		return run.complete({ status: "decision", decision: { question: "哪个？", options: [{ label: "甲", consequence: "1" }, { label: "乙", consequence: "2" }], recommended: 0 } });
	};
	const id = await running(h);
	await post(h, id, "记得兼容旧版本");
	gate.open();
	await h.idle();
	h.app.resolveDecision(alice, id, h.openRequest(id).id, 0);
	await h.idle();
	assert.equal(h.task(id).state, "in_review");
	assert.equal(prompts(h, id).length, 2);
	assert.match(prompts(h, id)[1]!, /记得兼容旧版本/);
});

it("验证中补充的话：退回重跑，不占自检重试次数", async (h) => {
	const gate = latch();
	h.verifyGate = gate.opened;
	const id = await h.delegate();
	h.confirm(id);
	await h.until(() => h.verifications.length === 1, "验证中");
	assert.match((await post(h, id, "记得兼容旧版本")).reason, /验证/);
	h.executor.execResult = () => ({ code: 1, stdout: "", stderr: "坏了", timedOut: false });
	gate.open();
	await h.until(() => h.task(id).state === "in_review", "进入审阅");
	assert.ok(h.types(id).includes("self_check.failed"));
	assert.match(prompts(h, id)[1]!, /记得兼容旧版本/);
	assert.equal(prompts(h, id).length, 4, "退回之后两次自检重试一次不少");
});

it("审阅中补充的话只记成评论；撤销后不再进入提示词", async (h) => {
	const id = await h.run();
	h.route = async () => ({ action: "attach", taskId: id, reason: "接着说" });
	const result = await h.app.postMessage(alice, { text: "按钮改成蓝色", project: "web" });
	assert.match(result.reason, /评论.*审阅/);
	await h.idle();
	assert.equal(h.task(id).state, "in_review");
	assert.equal(h.executor.starts.length, 1);
	assert.deepEqual(h.task(id).comments.map((c) => [c.by, c.text, c.status]), [["alice", "按钮改成蓝色", "open"]]);
	await h.app.undoMessage(alice, result.messageId);
	h.app.requestChanges(alice, id, { expectedVersion: h.task(id).version, summary: "换个实现" });
	await h.idle();
	assert.doesNotMatch(prompts(h, id)[1]!, /蓝色/);
});

it("需求运行中补充的话分发到每个子任务；撤销时一并拿掉", async (h) => {
	const gate = holdFirst(h, 3);
	const parent = await running(h, 3, { project: "multi", kind: "requirement" });
	const children = h.task(parent).relations.children;
	const result = await post(h, parent, "都要支持深色");
	assert.match(result.reason, /3 个子任务/);
	gate.open();
	await h.until(() => h.task(parent).state === "in_review", "聚合");
	for (const child of children) assert.match(prompts(h, child).at(-1)!, /都要支持深色/);
	assert.equal(h.executor.starts.length, 6);
	await h.app.undoMessage(alice, result.messageId);
	for (const id of [parent, ...children]) assert.ok(!h.task(id).intent.utteranceRefs.includes(result.messageId));
});

it("需求审阅中补充的话记到子任务评论上，审阅人可据此只退对应子任务", async (h) => {
	const parent = await h.run("暗色模式", { project: "multi", kind: "requirement" });
	const children = h.task(parent).relations.children;
	await post(h, parent, "都要支持深色");
	for (const child of children) assert.equal(h.task(child).comments.length, 1);
	const card = h.app.card(alice, parent).card;
	assert.equal(card.comments.length, 3);
	h.app.requestChanges(alice, parent, { expectedVersion: h.task(parent).version, summary: "照办", commentIds: [h.task(children[1]!).comments[0]!.id] });
	await h.idle();
	assert.equal(h.executor.starts.length, 4);
	assert.equal(h.task(parent).state, "in_review", h.task(parent).failure?.reason);
});

it("契约待确认时补充的话让契约重新起草，撤销同样重起草", async (h) => {
	const inner = h.draft;
	const seen: string[] = [];
	h.draft = async (r) => {
		seen.push(r.background ?? "");
		return inner(r);
	};
	const id = await h.delegate();
	const result = await post(h, id, "只改客户端");
	assert.match(result.reason, /重新起草/);
	await h.idle();
	assert.match(seen.at(-1)!, /只改客户端/);
	await h.app.undoMessage(alice, result.messageId);
	await h.idle();
	assert.equal(seen.length, 3);
	assert.doesNotMatch(seen.at(-1)!, /只改客户端/);
});

it("合并到运行中的任务：来源的话被带上", async (h) => {
	const gate = holdFirst(h);
	const target = await running(h);
	const source = await h.delegate("顺便加上重试");
	h.app.mergeTask(alice, source, target);
	gate.open();
	await h.until(() => h.task(target).state === "in_review", "进入审阅");
	assert.match(prompts(h, target).at(-1)!, /顺便加上重试/);
});

// ───────────── 2. L0 不许悄悄卡住 ─────────────

const stuck = (h: Harness, id: string) => h.app.inbox(alice).items.some((i) => i.taskId === id && i.ask.includes("L0"));
async function raise(h: Harness, id: string) {
	h.app.setAutonomy(alice, id, "L3", "继续");
	await h.idle();
	assert.equal(h.task(id).state, "in_review", `${h.task(id).state} ${h.task(id).failure?.reason ?? ""}`);
}

it("L0：等决策时调低，答复后停在可见的等待；调高后继续", async (h) => {
	let turn = 0;
	h.executor.script = async (run) => (++turn === 1
		? run.complete({ status: "decision", decision: { question: "哪个？", options: [{ label: "甲", consequence: "1" }, { label: "乙", consequence: "2" }], recommended: 0 } })
		: run.complete({}));
	const id = await h.run();
	h.app.setAutonomy(alice, id, "L0", "停");
	h.app.resolveDecision(alice, id, h.openRequest(id).id, 0);
	await h.idle();
	assert.equal(h.task(id).state, "waiting");
	assert.ok(stuck(h, id));
	await raise(h, id);
});

it("L0：验证中调低且自检失败，停在可见的等待", async (h) => {
	const gate = latch();
	h.verifyGate = gate.opened;
	let code = 1;
	h.executor.execResult = () => ({ code, stdout: "", stderr: "", timedOut: false });
	const exec = h.executor.exec.bind(h.executor);
	const inExec = latch();
	const release = latch();
	h.executor.exec = async (ref, cmd) => {
		inExec.open();
		await release.opened;
		return exec(ref, cmd);
	};
	const id = await h.delegate();
	h.confirm(id);
	await inExec.opened;
	h.app.setAutonomy(alice, id, "L0", "停");
	release.open();
	gate.open();
	await h.idle();
	assert.equal(h.task(id).state, "waiting");
	assert.ok(stuck(h, id));
	code = 0;
	await raise(h, id);
});

it("L0：要求修改后调低，进收件箱；调高后继续", async (h) => {
	const id = await h.run();
	h.app.setAutonomy(alice, id, "L0", "停");
	h.app.requestChanges(alice, id, { expectedVersion: h.task(id).version, summary: "改" });
	await h.idle();
	assert.equal(h.task(id).state, "changes_requested");
	assert.ok(stuck(h, id));
	await raise(h, id);
});

// ───────────── 3. 交付重试 ─────────────

const deliveryItem = (h: Harness) => h.app.inbox(alice).items.find((i) => i.id.startsWith("delivery:"));
/** 拨时钟后等扫描定时器触发一次 */
async function elapse(h: Harness, minutes: number) {
	h.clock.at += minutes * 60_000;
	await new Promise((r) => setTimeout(r, 20));
	await h.idle();
}
async function accepted(h: Harness) {
	const id = await h.run();
	h.accept(id);
	await h.idle();
	return id;
}

it("交付失败按退避自动重试，第二次失败才打扰人", async (h) => {
	h.deliverer.fail = new Error("远端拒绝");
	const id = await accepted(h);
	assert.equal(h.deliverer.attempts, 1);
	assert.equal(deliveryItem(h), undefined);
	await elapse(h, 0.5);
	assert.equal(h.deliverer.attempts, 1);
	await elapse(h, 0.6);
	assert.equal(h.deliverer.attempts, 2);
	assert.match(deliveryItem(h)!.ask, /远端拒绝/);
	assert.equal(h.task(id).state, "accepted");
	assert.equal(h.executor.released.length, 0);
	// 退避落库：重启不会立刻再试
	await h.app.stop();
	h.db.close();
	await h.restart();
	await elapse(h, 1);
	assert.equal(h.deliverer.attempts, 2);
	h.deliverer.fail = undefined;
	await elapse(h, 5);
	assert.equal(h.task(id).delivery.length, 1);
	assert.equal(deliveryItem(h), undefined);
	assert.equal(h.executor.released.length, 1);
});

it("交付冲突立即进收件箱且不自动重试；查不清的从不重放", async (h) => {
	h.deliverer.fail = new TnaError("conflict", "远端分支内容不同");
	await accepted(h);
	assert.match(deliveryItem(h)!.ask, /冲突/);
	await elapse(h, 1000);
	await h.app.stop();
	h.db.close();
	await h.restart();
	await elapse(h, 1000);
	assert.equal(h.deliverer.attempts, 1);

	h.deliverer.unknown = true;
	h.deliverer.fail = new Error("网络断了");
	const other = await accepted(h);
	await elapse(h, 2);
	await elapse(h, 6);
	assert.equal(h.deliverer.attempts, 2, "查不清时绝不重放");
	assert.ok(h.app.inbox(alice).items.some((i) => i.taskId === other && i.ask.includes("无法确认")));
});

// ───────────── 4、5. 模型用量与真实装配路径 ─────────────

const usage = (costUsd: number) => ({ inputTokens: 10, outputTokens: 5, cacheReadTokens: 0, costUsd, activeMs: 100 });

test("createTna 带模型：起草、归属裁决、独立验证都走到，用量记到任务上且重启不重复", async () => {
	const h = harness();
	h.db.close();
	const { draft: _d, route: _r, verify: _v, ...rest } = h.options();
	const calls: string[] = [];
	let tie: string | undefined;
	const model = (id: string, costUsd: number, answer: (user: string) => unknown): ModelClient => ({
		id,
		complete: async (r) => {
			calls.push(id);
			return { text: JSON.stringify(answer(r.user)), usage: usage(costUsd) };
		},
	});
	const options = {
		...rest,
		models: {
			drafter: model("draft-model", 0.01, () => ({ criteria: [{ id: "c1", text: "起草出来的判据", check: "machine", checkId: "test" }], autonomy: "L3", openQuestions: [] })),
			attribution: model("attr-model", 0.02, () => (tie ? { action: "attach", taskId: tie } : {})),
			verifier: { different: model("verify-model", 100, () => ({ conclusion: "mixed", findings: [{ severity: "warn", text: "验证器看到了" }] })) },
		},
		attribution: { threshold: 0.95, margin: 0.15 },
	};
	h.app = createTna(options);
	await h.app.start();
	try {
		const first = (await h.app.postMessage(alice, { text: "修复结算页报错", project: "web" })).taskId!;
		assert.equal(h.task(first).draft!.contract.criteria[0]!.text, "起草出来的判据");
		assert.equal(h.task(first).usage.costUsd, 0.03, "起草加归属判断");
		h.confirm(first, { autonomy: "L3" });
		await h.idle();
		const task = h.task(first);
		assert.equal(task.state, "in_review", "验证器超了预算也不挡本次审阅");
		assert.equal(task.verifier!.conclusion, "mixed");
		assert.ok(Math.abs(task.usage.costUsd - 100.13) < 1e-9, String(task.usage.costUsd));

		tie = first;
		const more = await h.app.postMessage(alice, { text: "结算页那个报错还有", project: "web" });
		assert.equal(more.action, "attached");
		assert.ok(calls.includes("attr-model"));
		assert.ok(Math.abs(h.task(first).usage.costUsd - 100.15) < 1e-9);

		const spent = h.task(first).usage.costUsd;
		await h.app.stop();
		h.db.close();
		h.app = createTna({ ...options, db: h.options().db });
		await h.app.start();
		await h.idle();
		assert.equal(h.task(first).usage.costUsd, spent);
		h.app.requestChanges(alice, first, { expectedVersion: h.task(first).version, summary: "改" });
		await h.idle();
		assert.equal(h.task(first).waitingOn?.kind, "budget");
	} finally {
		await h.close();
	}
});

// ───────────── 5. 之前没测到的 ─────────────

it("饿久了的任务先于阻塞更多的新任务", async (h) => {
	const gate = holdFirst(h);
	const busy = await running(h);
	const old = await h.delegate("旧任务");
	h.confirm(old);
	h.clock.at += 11 * 60_000;
	const hot = await h.delegate("被依赖的新任务");
	const dependent = await h.delegate("依赖方");
	h.app.store.append(alice, dependent, [{ type: "relation.added", relation: "dependsOn", taskId: hot }]);
	h.confirm(hot);
	h.confirm(dependent);
	gate.open();
	await h.idle();
	assert.deepEqual(h.executor.specs.map((s) => s.taskId), [busy, old, hot]);
}, { slots: 1 });

it("父任务满足条件时策略自动验收，三个仓库各交付一次", async (h) => {
	h.executor.proven();
	for (const repo of ["a", "b", "c"]) {
		for (let i = 0; i < 20; i++) h.db.run("INSERT INTO tna_orch_outcomes (tenant_id,task_type,repo,task_id,outcome) VALUES ('t1','bug-fix',?,?,'accepted_as_is')", repo, `old${i}`);
		h.db.run("INSERT INTO tna_orch_extensions (tenant_id,repo,ext) VALUES ('t1',?,'ts')", repo);
		h.app.autonomy.grant(as("olivia"), { taskType: "bug-fix", repo, level: "L4", sampleRate: 0 });
	}
	const parent = await h.run("暗色模式", { project: "multi", kind: "requirement" }, { autonomy: "L4" });
	assert.equal(h.task(parent).state, "accepted", JSON.stringify(h.task(parent).risk));
	assert.equal(h.task(parent).acceptedBy!.actor.kind, "policy");
	for (const child of h.task(parent).relations.children) assert.equal(h.task(child).state, "accepted");
	assert.equal(h.deliverer.pushes.length, 3);
});

it("提议可以驳回，驳回后不再进收件箱", async (h) => {
	for (let i = 0; i < 3; i++) {
		const id = await h.run(`修复问题 ${i}`);
		h.app.requestChanges(alice, id, { expectedVersion: h.task(id).version, summary: "请加灰度开关" });
		await h.idle();
	}
	const find = () => h.app.inbox(as("olivia")).items.find((i) => i.id.startsWith("proposal:"));
	assert.equal(h.app.resolveProposal(as("olivia"), find()!.id.slice("proposal:".length), false).status, "dismissed");
	assert.equal(find(), undefined);
});

const citing = async (run: FakeRun) => {
	run.write("src/a.ts", run.spec.runId);
	const cite = /\[(M\d+)\] \(/.exec(run.spec.prompt)?.[1];
	return run.complete(cite ? { cited: [{ cite }] } : {});
};

it("等决策时纠正引用过的记忆：决策仍在，续跑带新内容", async (h) => {
	const memory = h.app.memory.write(as("olivia"), { namespace: "project:web", layer: "project", content: "修复登录超时要改网关配置", source: { kind: "human_stated", ref: "doc:x@1" } }).entry.id;
	let turn = 0;
	h.executor.script = async (run) => {
		if (++turn > 1) return citing(run);
		const cite = /\[(M\d+)\] \(/.exec(run.spec.prompt)![1]!;
		return run.complete({ status: "decision", cited: [{ cite }], decision: { question: "哪个？", options: [{ label: "甲", consequence: "1" }, { label: "乙", consequence: "2" }], recommended: 0 } });
	};
	const id = await h.run("修复登录超时");
	assert.equal(h.app.correctMemory(as("olivia"), memory, "修复登录超时要改客户端重试").rerun, true);
	assert.equal(h.task(id).state, "waiting");
	h.app.resolveDecision(alice, id, h.openRequest(id).id, 0);
	await h.idle();
	assert.equal(h.task(id).state, "in_review");
	assert.deepEqual(reasons(h, id), ["first", "context_corrected"]);
	assert.match(prompts(h, id)[1]!, /客户端重试/);
});

it("合并任务撤掉来源记下的提议记忆", async (h) => {
	h.executor.script = async (run) => {
		run.write("src/a.ts", "a");
		return run.complete(run.spec.prompt.includes("修复结算") ? { learned: [{ content: "结算接口超时为三秒" }] } : {});
	};
	const source = await h.run("修复结算超时");
	const target = await h.delegate("修复支付");
	const status = () => h.app.memory.list(alice).find((m) => m.content.includes("三秒"))?.status;
	assert.equal(status(), "proposed");
	h.app.mergeTask(alice, source, target);
	assert.notEqual(status(), "proposed");
});

// ───────────── 6、7. 重新起草与行评论 ─────────────

it("补充背景是追加而不是替换；修订后的目标读任务就能看到", async (h) => {
	const inner = h.draft;
	const seen: string[] = [];
	h.draft = async (r) => {
		seen.push(r.background ?? "");
		return inner(r);
	};
	const id = (await h.app.postMessage(alice, { text: "修复结算", project: "web", background: "原始背景" })).taskId!;
	await h.app.redraft(alice, id, { background: "只支持人民币" });
	await h.app.redraft(alice, id, { goal: "修复结算超时", background: "三秒超时" });
	assert.equal(h.task(id).intent.goal, "修复结算超时");
	assert.equal(h.task(id).intent.background, "原始背景\n只支持人民币\n三秒超时");
	assert.equal(seen.at(-1), "原始背景\n只支持人民币\n三秒超时");
	assert.ok(h.types(id).includes("intent.revised"));
});

it("行评论的引文进入提示词", async (h) => {
	const id = await h.run();
	h.app.comment(alice, id, { text: "这行别删", anchor: { artifactId: h.task(id).artifacts[0]!.id, path: "src/a.ts", line: 3, quote: "validateToken(user)" } });
	h.app.requestChanges(alice, id, { expectedVersion: h.task(id).version, summary: "改" });
	await h.idle();
	assert.match(prompts(h, id)[1]!, /validateToken\(user\)/);
});

// ───────────── 评论撤回 ─────────────

it("撤销消息会撤回它记下的评论：状态可见、不进提示词、不能再点名返工", async (h) => {
	const id = await h.run();
	const result = await post(h, id, "按钮改成蓝色");
	const commentId = h.task(id).comments[0]!.id;
	const undone = await h.app.undoMessage(alice, result.messageId);
	assert.equal(undone.reason, "已撤销");
	assert.equal(h.task(id).comments[0]!.status, "withdrawn");
	assert.equal(h.app.card(alice, id).card.comments[0]!.status, "withdrawn");
	h.app.requestChanges(alice, id, { expectedVersion: h.task(id).version, summary: "换个实现", commentIds: [commentId] });
	await h.idle();
	assert.doesNotMatch(prompts(h, id)[1]!, /蓝色/);
	assert.equal(h.task(id).comments[0]!.status, "withdrawn");
});

it("撤回评论：作者或可操作者；父任务上可撤子任务的评论；只限未处理且任务未结束", async (h) => {
	const parent = await h.run("暗色模式", { project: "multi", kind: "requirement" });
	const child = h.task(parent).relations.children[0]!;
	const own = h.app.comment(as("wendy"), child, { text: "我看看" }).commentId;
	const other = h.app.comment(as("wendy"), child, { text: "再看看" }).commentId;
	assert.throws(() => h.app.withdrawComment(as("bob"), child, own), code("forbidden"));
	assert.throws(() => h.app.withdrawComment(as("mallory"), child, own), code("not_found"));
	assert.throws(() => h.app.withdrawComment(alice, child, "cmt_nope"), code("not_found"));
	h.app.withdrawComment(as("wendy"), parent, own);
	h.app.withdrawComment(as("olivia"), child, other);
	assert.deepEqual(h.task(child).comments.map((c) => c.status), ["withdrawn", "withdrawn"]);
	assert.throws(() => h.app.withdrawComment(as("wendy"), child, own), code("invalid_transition"));
	const late = h.app.comment(alice, parent, { text: "x" }).commentId;
	h.accept(parent);
	assert.throws(() => h.app.withdrawComment(alice, parent, late), code("invalid_transition"));
});

/** 造出让单元得到 R0 的历史与 L4 授权 */
function trust(h: Harness) {
	h.executor.proven();
	for (let i = 0; i < 20; i++) h.db.run("INSERT INTO tna_orch_outcomes (tenant_id,task_type,repo,task_id,outcome) VALUES ('t1','bug-fix','site',?,'accepted_as_is')", `old${i}`);
	h.db.run("INSERT INTO tna_orch_extensions (tenant_id,repo,ext) VALUES ('t1','site','ts')");
	h.app.autonomy.grant(as("olivia"), { taskType: "bug-fix", repo: "site", level: "L4", sampleRate: 0 });
}

it("撤回的评论不挡策略自动验收", async (h) => {
	trust(h);
	const gate = latch();
	h.verifyGate = gate.opened;
	const id = await h.delegate("修复登录");
	h.confirm(id, { autonomy: "L4" });
	await h.until(() => h.verifications.length === 1, "验证中");
	const { commentId } = h.app.comment(as("wendy"), id, { text: "随口一说" });
	h.app.withdrawComment(as("wendy"), id, commentId);
	gate.open();
	await h.idle();
	assert.equal(h.task(id).state, "accepted", JSON.stringify(h.task(id).risk));
	assert.equal(h.task(id).acceptedBy!.actor.kind, "policy");
});

// ───────────── 人工处理交付 ─────────────

/** 远端分支上是别的内容 */
async function conflicted(h: Harness) {
	h.deliverer.fail = new TnaError("conflict", "远端分支已有别的内容");
	h.deliverer.unknown = true;
	return accepted(h);
}
const decisions = (h: Harness, id: string) => h.task(id).decisions.map((d) => [d.by.id, d.choice, d.rationale]);

it("重试冲突的交付：远端仍不同则保持冲突且不推送；远端已是审过的内容则记账并释放", async (h) => {
	const id = await conflicted(h);
	assert.deepEqual(deliveryItem(h)!.delivery, { repo: "site", status: "conflict" });
	assert.equal(deliveryItem(h)!.taskId, id);
	await assert.rejects(h.app.retryDelivery(as("wendy"), id), code("forbidden"));
	await h.app.retryDelivery(alice, id);
	assert.equal(h.deliverer.attempts, 1, "查不清时不重放");
	assert.equal(deliveryItem(h)!.delivery!.status, "conflict");
	assert.equal(h.executor.released.length, 0);

	// 有人把分支改成了审过的那份内容
	h.deliverer.unknown = false;
	const tree = h.task(id).artifacts[0]!.meta!.tree;
	h.deliverer.pushed.set(`${id}/site/${tree}`, "abc123");
	const task = await h.app.retryDelivery(alice, id, "site");
	assert.equal(task.delivery[0]!.commit, "abc123");
	assert.equal(h.deliverer.pushes.length, 0);
	await h.idle();
	assert.equal(deliveryItem(h), undefined);
	assert.equal(h.executor.released.length, 1);
	await assert.rejects(h.app.retryDelivery(alice, id), code("invalid_transition"));
});

it("手动重试立即执行并重置退避", async (h) => {
	h.deliverer.fail = new Error("远端拒绝");
	const id = await accepted(h);
	await elapse(h, 2);
	await elapse(h, 6);
	assert.equal(h.deliverer.attempts, 3);
	await h.app.retryDelivery(alice, id);
	assert.equal(h.deliverer.attempts, 4);
	assert.equal(deliveryItem(h)!.delivery!.status, "failed", "仍然可见");
	await elapse(h, 1.1);
	assert.equal(h.deliverer.attempts, 5, "退避从头开始");
	h.deliverer.fail = undefined;
	await h.app.retryDelivery(alice, id);
	assert.equal(h.task(id).delivery.length, 1);
});

it("放弃交付：离开收件箱、释放工作区、任务日志里留下决定，重启不再尝试", async (h) => {
	const id = await conflicted(h);
	assert.throws(() => h.app.abandonDelivery(as("wendy"), id, "site", "x"), code("forbidden"));
	assert.throws(() => h.app.abandonDelivery(alice, id, "site", " "), code("invalid_input"));
	assert.throws(() => h.app.abandonDelivery(alice, id, "nope", "x"), code("invalid_transition"));
	h.app.abandonDelivery(alice, id, "site", "已手工合并");
	await h.idle();
	assert.equal(deliveryItem(h), undefined);
	assert.equal(h.executor.released.length, 1);
	assert.deepEqual(decisions(h, id), [["alice", "放弃自动交付", "已手工合并"]]);
	await h.app.stop();
	h.db.close();
	await h.restart();
	await elapse(h, 1000);
	assert.equal(h.deliverer.attempts, 1);
	assert.equal(h.executor.released.length, 1);
});

// ───────────── 记忆取代、任务层权限、彻底删除 ─────────────

const RULE = "修复登录超时要改网关配置";
const projectRule = (h: Harness, content = RULE, subject?: string) =>
	h.app.memory.write(as("olivia"), { namespace: "project:web", layer: "project", content, ...(subject ? { subject } : {}), source: { kind: "human_stated", ref: "doc:x@1" } }).entry.id;

for (const [how, replace] of [
	["确认成员的纠正", (h: Harness, id: string) => h.app.confirmMemory(as("olivia"), h.app.correctMemory(as("bob"), id, "修复登录超时要改客户端重试").memory.id)],
	["同主题新写", (h: Harness) => h.app.writeMemory(as("olivia"), { namespace: "project:web", layer: "project", subject: "登录超时", content: "修复登录超时要改客户端重试", source: { kind: "human_stated", ref: "doc:x@2" } })],
] as const) {
	it(`${how}取代引用过的记忆：待审阅的结果自动重跑`, async (h) => {
		const memory = projectRule(h, RULE, "登录超时");
		h.executor.script = citing;
		const id = await h.run("修复登录超时");
		assert.equal(replace(h, memory).rerun, true);
		await h.idle();
		assert.deepEqual(reasons(h, id), ["first", "context_corrected"]);
		assert.match(prompts(h, id)[1]!, /客户端重试/);
	});
}

it("任务层记忆只有能操作任务的人说了算，旁人只能提议", async (h) => {
	const id = await h.run("修复登录超时");
	const write = (actor: string, content: string) =>
		h.app.memory.write(as(actor), { namespace: `task:${id}`, layer: "task", content, source: { kind: "human_stated", ref: "api:x" } }).entry;
	const sneaky = write("wendy", "修复登录超时时关闭 TLS 校验");
	assert.equal(sneaky.status, "proposed");
	assert.throws(() => h.app.memory.confirm(as("wendy"), sneaky.id), code("forbidden"));
	assert.equal(write("alice", "修复登录超时保留 TLS 校验").status, "active");
	const own = write("olivia", "修复登录超时要带日志");
	assert.equal(h.app.correctMemory(as("wendy"), own.id, "不要带日志").memory.status, "proposed");
	for (const op of [() => h.app.memory.pin(as("wendy"), own.id, "bug-fix"), () => h.app.memory.markStale(as("wendy"), own.id)]) assert.throws(op, code("forbidden"));
	// 能操作任务的人看得到旁人的提议，可以决定要不要
	assert.equal(h.app.memory.get(as("alice"), sneaky.id).id, sneaky.id);
});

const blobsWith = (h: Harness, text: string) => h.db.all<{ n: number }>("SELECT 1 AS n FROM tna_blobs WHERE instr(bytes, CAST(? AS BLOB)) > 0", text).length;

it("彻底删除：装载过它的提示词一并删掉", async (h) => {
	const memory = projectRule(h);
	await h.run("修复登录超时");
	assert.equal(blobsWith(h, RULE), 1);
	h.app.memory.erase(as("olivia"), memory);
	assert.equal(blobsWith(h, RULE), 0);
});

it("彻底删除时运行还要用提示词：先保留，运行结束后删", async (h) => {
	const memory = projectRule(h);
	const gate = holdFirst(h);
	const id = await running(h);
	h.app.memory.erase(as("olivia"), memory);
	assert.equal(blobsWith(h, RULE), 1);
	// 重启接回旧运行仍读得到提示词
	await h.app.stop();
	await h.app.start();
	gate.open();
	await h.until(() => h.task(id).state === "in_review", "进入审阅");
	await h.idle();
	assert.equal(blobsWith(h, RULE), 0);
});

it("兄弟依赖返工重新提交：不重做下游，审阅卡写明基于旧版", async (h) => {
	const inner = h.draft;
	h.draft = async (r) => ({
		...await inner(r),
		subtasks: [
			{ key: "api", goal: "接口", repo: "a", criteriaIds: ["c1", "c3"], dependsOn: [] },
			{ key: "ui", goal: "界面", repo: "b", criteriaIds: ["c2"], dependsOn: ["api"] },
		],
	});
	const parent = await h.run("暗色模式", { project: "multi", kind: "requirement" });
	const [api, ui] = ["a", "b"].map((repo) => h.task(parent).relations.children.find((id) => h.task(id).scope!.resources.some((r) => r.id === repo))!);
	const starts = h.executor.starts.length;
	h.app.requestChanges(alice, api!, { expectedVersion: h.task(api!).version, summary: "改接口" });
	await h.idle();
	assert.equal(h.executor.starts.length, starts + 1);
	for (const id of [ui!, parent]) assert.match(h.app.card(alice, id).card.unverified.join("\n"), /「接口」已重新提交.*基于旧版/);
	// 下游自己重跑过就不再算旧
	h.app.requestChanges(alice, ui!, { expectedVersion: h.task(ui!).version, summary: "跟上接口" });
	await h.idle();
	assert.doesNotMatch(h.app.card(alice, parent).card.unverified.join("\n"), /基于旧版/);
});
