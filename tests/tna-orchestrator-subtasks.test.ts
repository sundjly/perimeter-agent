import assert from "node:assert/strict";
import { test } from "node:test";
import { TnaError, type TnaErrorCode } from "../src/tna/db.ts";
import { alice, as, harness, type Harness, type HarnessOptions } from "./fixtures/tna-fakes.ts";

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

/** 三个仓库的需求：确认后自动按仓库分解 */
async function requirement(h: Harness, confirm: Record<string, unknown> = {}) {
	const parent = await h.run("暗色模式", { project: "multi", kind: "requirement" }, confirm);
	const children = h.task(parent).relations.children;
	const byRepo = (repo: string) => children.find((id) => h.task(id).scope!.resources.some((r) => r.id === repo))!;
	return { parent, children, byRepo };
}
const state = (h: Harness, ids: string[]) => ids.map((id) => h.task(id).state);

it("分解：子任务继承并收窄契约，父任务不执行，全部就绪后聚合；接受一次，三个仓库各交付一次", async (h) => {
	const { parent, children, byRepo } = await requirement(h);
	assert.equal(children.length, 3);
	const child = h.task(byRepo("a"));
	const confirmation = h.events(child.id).find((e) => e.body.type === "contract.confirmed")!;
	assert.equal(confirmation.actor.kind, "system");
	assert.deepEqual(child.scope!.resources.map((r) => r.id), ["a"]);
	assert.deepEqual(child.contract!.criteria.map((c) => c.id), ["c1"]);
	assert.equal(child.contract!.budget.costUsd, 5 / 3);
	const p = h.task(parent);
	assert.equal(p.state, "in_review", p.failure?.reason);
	assert.ok(h.executor.specs.every((s) => s.taskId !== parent));
	assert.deepEqual(state(h, children), ["in_review", "in_review", "in_review"]);
	assert.deepEqual(p.contract!.criteria.map((c) => c.status), ["pass", "pass", "pass"]);
	const inbox = h.app.inbox(alice);
	assert.deepEqual(inbox.items.map((i) => i.taskId), [parent]);

	assert.throws(() => h.accept(children[0]!), code("invalid_transition"));
	h.accept(parent);
	await h.idle();
	assert.deepEqual(state(h, [parent, ...children]), ["accepted", "accepted", "accepted", "accepted"]);
	assert.deepEqual(h.deliverer.pushes.map((d) => d.repo).sort(), ["a", "b", "c"]);
	assert.equal(h.executor.released.filter((s) => h.executor.specs.some((spec) => spec.sessionRef === s)).length, 3);
});

it("依赖顺序：后置子任务等前置就绪才开跑", async (h) => {
	const inner = h.draft;
	h.draft = async (r) => ({
		...await inner(r),
		subtasks: [
			{ key: "ui", goal: "界面", repo: "b", criteriaIds: ["c2"], dependsOn: ["api"] },
			{ key: "api", goal: "接口", repo: "a", criteriaIds: ["c1", "c3"], dependsOn: [] },
		],
	});
	const { parent, children } = await requirement(h);
	assert.equal(h.task(parent).state, "in_review", h.task(parent).failure?.reason);
	assert.deepEqual(h.executor.specs.map((s) => s.repo), ["a", "b"]);
	assert.equal(children.length, 2);
});

it("要求修改子任务：只有它回炉，父任务离开审阅后重新聚合", async (h) => {
	const { parent, children, byRepo } = await requirement(h);
	const target = byRepo("b");
	const before = h.executor.starts.length;
	h.app.requestChanges(alice, target, { expectedVersion: h.task(target).version, summary: "按钮颜色不对" });
	assert.equal(h.task(parent).state, "changes_requested");
	await h.idle();
	assert.equal(h.executor.starts.length, before + 1);
	assert.deepEqual(state(h, [parent, ...children]), ["in_review", "in_review", "in_review", "in_review"]);
	h.accept(parent);
	await h.idle();
	assert.equal(h.task(parent).state, "accepted");
});

it("在父任务上要求修改：锚定评论只退对应子任务，否则全部", async (h) => {
	const { parent, byRepo } = await requirement(h);
	const target = byRepo("c");
	const { commentId } = h.app.comment(alice, parent, { text: "这里", anchor: { artifactId: h.task(target).artifacts[0]!.id } });
	let before = h.executor.starts.length;
	h.app.requestChanges(alice, parent, { expectedVersion: h.task(parent).version, summary: "改", commentIds: [commentId] });
	await h.idle();
	assert.equal(h.executor.starts.length, before + 1);
	assert.match(h.executor.specs.at(-1)!.prompt, /这里/);
	assert.equal(h.task(parent).state, "in_review", h.task(parent).failure?.reason);

	before = h.executor.starts.length;
	h.app.requestChanges(alice, parent, { expectedVersion: h.task(parent).version, summary: "全部重来" });
	await h.idle();
	assert.equal(h.executor.starts.length, before + 3);
	assert.equal(h.task(parent).state, "in_review");
});

it("取消一个子任务：父任务按剩下的聚合并写明缺口；全部取消则失败", async (h) => {
	const { parent, children } = await requirement(h);
	h.app.cancel(alice, children[0]!, "不需要");
	await h.idle();
	const p = h.task(parent);
	assert.equal(p.state, "in_review", p.failure?.reason);
	assert.ok(p.risk!.unverified.some((u) => u.includes("子任务已取消")));
	h.app.cancel(alice, children[1]!, "不需要");
	h.app.cancel(alice, children[2]!, "不需要");
	await h.idle();
	assert.equal(h.task(parent).state, "failed");
});

it("拒绝或取消父任务连带子任务；有子任务时不能整体接管", async (h) => {
	const first = await requirement(h);
	assert.throws(() => h.app.takeOver(alice, first.parent), code("invalid_transition"));
	h.app.reject(alice, first.parent, { expectedVersion: h.task(first.parent).version, reason: "方向不对" });
	await h.idle();
	assert.deepEqual(state(h, [first.parent, ...first.children]), ["cancelled", "cancelled", "cancelled", "cancelled"]);
	assert.equal(h.deliverer.pushes.length, 0);
});

it("运行中取消父任务中止全部子运行", async (h) => {
	h.executor.script = async (run) => {
		await run.onAbort;
		return run.complete({});
	};
	const id = await h.delegate("暗色模式", { project: "multi", kind: "requirement" });
	h.confirm(id);
	await h.until(() => h.executor.starts.length === 3, "三个子任务开跑");
	h.app.cancel(as("olivia"), id, "停");
	await h.idle();
	assert.ok([...h.executor.runs.values()].every((r) => r.run.aborted));
	assert.equal(h.app.slots().used, 0);
});

it("父任务 R3 两步确认传到子任务", async (h) => {
	h.executor.truncated = true;
	const { parent, children } = await requirement(h);
	assert.equal(h.task(parent).risk!.level, "R3");
	assert.equal(h.accept(parent).confirmed, 1);
	h.accept(parent);
	assert.deepEqual(state(h, [parent, ...children]), ["accepted", "accepted", "accepted", "accepted"]);
});

it("子任务看到的父需求原话只是背景，验证者也知道它只负责一个仓库", async (h) => {
	await requirement(h);
	const goals = h.verifications.map((v) => v.goal);
	const prompt = h.executor.specs[0]!.prompt;
	assert.match(prompt, /所属需求的原话（仅供了解背景[^）]*）：暗色模式/);
	assert.doesNotMatch(prompt, /补充说明/);
	assert.equal(goals.length, 3);
	assert.ok(goals.every((g) => /只负责仓库 [abc]；其他仓库由别的任务交付/.test(g)));
});

it("L0 的多仓需求：人逐个接管提交后父任务照常聚合", async (h) => {
	const { parent, children } = await requirement(h, { autonomy: "L0" });
	for (const child of children) {
		h.app.takeOver(alice, child);
		h.app.submitManual(alice, child, "做完了");
	}
	await h.idle();
	assert.equal(h.task(parent).state, "in_review", h.task(parent).failure?.reason);
});

it("上游离开 in_review 后下游不再开跑并说明原因，别的项目照常调度", async (h) => {
	const inner = h.draft;
	h.draft = async (r) => ({
		...await inner(r),
		...(r.project.repos.length > 1 ? { subtasks: [
			{ key: "api", goal: "接口", repo: "a", criteriaIds: ["c1"], dependsOn: [] },
			{ key: "ui", goal: "界面", repo: "b", criteriaIds: ["c2"], dependsOn: ["api"] },
		] } : {}),
	});
	h.executor.script = async (run) => run.complete(run.spec.repo === "b" && !run.spec.prompt.includes("人的决定")
		? { status: "decision", decision: { question: "选哪个", options: [{ label: "甲", consequence: "后果" }, { label: "乙", consequence: "后果" }], recommended: 0 } }
		: {});
	const parent = await h.run("暗色模式", { project: "multi", kind: "requirement" });
	const [api, ui] = h.task(parent).relations.children as [string, string];
	assert.equal(h.task(ui).state, "waiting", h.task(ui).failure?.reason);
	h.app.cancel(alice, api, "不要了");
	h.app.resolveDecision(alice, ui, h.openRequest(ui).id, 0);
	const other = await h.run("无关任务");
	assert.equal(h.task(other).state, "in_review", h.task(other).failure?.reason);
	assert.equal(h.task(ui).state, "failed");
	assert.match(h.task(ui).failure!.reason, /依赖的任务 .* 已取消/);
});

it("子任务的自主等级永远不高于父任务：单独调、整体调、授权收紧都一样", async (h) => {
	h.executor.script = async (run) => {
		await run.onAbort;
		return { kind: "aborted" };
	};
	const id = await h.delegate("跨仓库改动", { project: "multi" });
	h.confirm(id, { autonomy: "L1" });
	const [first] = h.task(id).relations.children;
	h.app.setAutonomy(alice, first!, "L4", "想快一点");
	assert.equal(h.task(first!).contract!.autonomy, "L1");
	assert.throws(() => h.app.store.append(alice, first!, [{ type: "autonomy.changed", level: "L3", reason: "绕过" }]), code("forbidden"));
	h.app.setAutonomy(alice, id, "L3", "放开");
	for (const t of [id, ...h.task(id).relations.children]) assert.equal(h.task(t).contract!.autonomy, "L3");
	// 授权只收紧了一个仓库：父任务降级，别的仓库的子任务也不能高过它
	h.app.autonomy.grant(as("olivia"), { taskType: "bug-fix", repo: "b", level: "L2", sampleRate: 0 });
	for (const t of [id, ...h.task(id).relations.children]) assert.equal(h.task(t).contract!.autonomy, "L2");
});

it("子任务共用父任务的打断额度，不再每个各得至少一次", async (h) => {
	h.executor.script = async (run) => run.complete({ status: "decision", decision: { question: "怎么做", options: [{ label: "a", consequence: "x" }, { label: "b", consequence: "y" }], recommended: 0 } });
	const id = await h.delegate("跨仓库改动", { project: "multi" });
	h.confirm(id, { budget: { timeMin: 60, costUsd: 6, interrupts: 1 } });
	await h.idle();
	const children = h.task(id).relations.children.map((c) => h.task(c));
	const asked = children.flatMap((c) => c.decisionRequests);
	assert.equal(asked.filter((r) => r.kind === "choice").length, 1);
	assert.equal(asked.filter((r) => r.kind === "budget").length, children.length - 1);
	assert.equal(children.reduce((n, c) => n + c.contract!.budget.costUsd, 0), 6);
	// 追加额度后能继续问，不会立刻又超限
	const waiting = children.find((c) => c.decisionRequests.some((r) => r.kind === "budget"))!;
	h.app.resolveDecision(alice, waiting.id, h.openRequest(waiting.id).id, 0);
	await h.idle();
	assert.equal(h.openRequest(waiting.id).kind, "choice");
});
