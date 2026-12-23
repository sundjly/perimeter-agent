/** 接力的编排：后一个子任务拿到前一个的成果；前一个变了，后面做过的换到新成果上重做；交付按先后。 */
import assert from "node:assert/strict";
import { test } from "node:test";
import { TnaError } from "../src/tna/db.ts";
import { chainSameRepo } from "../src/tna/orchestrator/drafter.ts";
import { alice, harness, type Harness, type HarnessOptions } from "./fixtures/tna-fakes.ts";

const it = (name: string, body: (h: Harness) => Promise<void>, options: HarnessOptions = {}) => test(name, async () => {
	// 巡检关掉：该接着走的要当场接着走，不能靠下一次巡检碰巧补上
	const h = harness({ sweepMs: 600_000, ...options });
	await h.app.start();
	try {
		await body(h);
	} finally {
		await h.close();
	}
});
const sub = (key: string, repo: string, dependsOn: string[] = [], extra = {}) => ({ key, goal: key, repo, criteriaIds: [], dependsOn, ...extra });
const agents = { agents: { default: "claude", list: [{ id: "claude", name: "Claude Code", model: "claude" }, { id: "codex", name: "Codex", model: "codex" }] } } as unknown as HarnessOptions;

/** 同一个仓库里 api → ui 两步 */
async function relay(h: Harness, over: Record<string, unknown> = {}) {
	const parent = await h.run("导出", { kind: "requirement" }, { subtasks: [sub("api", "site"), sub("ui", "site", ["api"])], ...over });
	const [api, ui] = h.task(parent).relations.children as [string, string];
	return { parent, api, ui };
}
const last = (h: Harness, id: string) => h.executor.specs.filter((s) => s.taskId === id).at(-1)!;
const treeOf = async (h: Harness, id: string) => (await h.executor.diff(last(h, id).sessionRef)).tree;

test("排成一条线：菱形补上先后，隔着别的仓库的补上直接依赖，已经是一条线的不动", () => {
	const deps = (plans: Parameters<typeof chainSameRepo>[0]) => Object.fromEntries(chainSameRepo(plans).map((p) => [p.key, p.dependsOn]));
	assert.deepEqual(deps([sub("a", "x"), sub("b", "x"), sub("c", "x", ["a", "b"])]), { a: [], b: ["a"], c: ["a", "b"] });
	assert.deepEqual(deps([sub("a", "x"), sub("m", "y", ["a"]), sub("b", "x", ["m"])]), { a: [], m: ["a"], b: ["m", "a"] });
	assert.deepEqual(deps([sub("a", "x"), sub("b", "x", ["a"]), sub("c", "x", ["b"]), sub("free", "x")]), { a: [], b: ["a"], c: ["b", "a"].slice(0, 1), free: [] });
});

it("后一步从前一步的成果起步，提示词说清楚；交付按先后，提交接在前一个后面", async (h) => {
	const { parent, api, ui } = await relay(h);
	assert.equal(h.task(parent).state, "in_review", h.task(parent).failure?.reason);
	assert.equal(last(h, api).base, undefined);
	const { base, prompt } = last(h, ui);
	assert.equal(base?.tree, await treeOf(h, api));
	assert.equal(base?.sessionRef, last(h, api).sessionRef);
	assert.match(prompt, /接着前一个子任务「api」做[\s\S]*git show HEAD/);
	assert.doesNotMatch(prompt, /refs\/tna\/before/);
	assert.match(JSON.stringify(h.verifications.at(-1)), /那部分改动已经在起点里/);
	h.accept(parent);
	await h.idle();
	const pushes = h.deliverer.pushes;
	assert.deepEqual(pushes.map((p) => p.taskId), [api, ui]);
	assert.equal(pushes[0]!.onto, undefined);
	assert.equal(pushes[1]!.onto, h.task(api).delivery[0]!.commit);
});

it("前一步推不上去：后一步等着；放弃之后后一步说清楚为什么推不了", async (h) => {
	const { parent, api, ui } = await relay(h);
	h.deliverer.fail = new TnaError("conflict", "分支被占了");
	h.accept(parent);
	await h.idle();
	assert.deepEqual(h.deliverer.pushes, []);
	const inbox = () => h.app.inbox(alice).items.map((i) => `${i.taskId} ${JSON.stringify(i)}`).join("\n");
	assert.match(inbox(), /分支被占了/);
	assert.doesNotMatch(inbox(), /分支没有推送/);
	h.deliverer.fail = undefined;
	h.app.abandonDelivery(alice, api, "site", "自己推");
	await h.idle();
	assert.match(inbox(), /「api」的分支没有推送/);
	assert.deepEqual(h.deliverer.pushes, []);
	assert.equal(h.task(ui).delivery.length, 0);
});

it("前一步返工：待审的后一步换到新成果上重做，提示词说明搬过；自己返工不算换起点", async (h) => {
	const { parent, api, ui } = await relay(h);
	const first = last(h, ui).base!.tree;
	h.app.requestChanges(alice, ui, { expectedVersion: h.task(ui).version, summary: "改界面" });
	await h.idle();
	assert.equal(last(h, ui).base!.tree, first);
	assert.doesNotMatch(last(h, ui).prompt, /refs\/tna\/before/);
	h.app.requestChanges(alice, api, { expectedVersion: h.task(api).version, summary: "改接口" });
	await h.idle();
	const now = last(h, ui);
	assert.equal(now.base!.tree, await treeOf(h, api));
	assert.notEqual(now.base!.tree, first);
	assert.match(now.prompt, /refs\/tna\/before/);
	assert.ok(h.types(ui).includes("upstream.changed"));
	assert.equal(h.task(ui).state, "in_review");
	assert.equal(h.task(parent).state, "in_review");
	assert.doesNotMatch(h.app.card(alice, ui).card.unverified.join("\n"), /基于旧版/);
});

it("前一步取消：后一步回到仓库原样重做", async (h) => {
	h.executor.script = async (run) => {
		run.write(`src/${run.spec.taskId}.ts`, run.spec.runId);
		return run.complete(run.spec.prompt.includes("接着前一个子任务") && !run.spec.prompt.includes("人的决定")
			? { status: "decision", decision: { question: "选哪个", options: [{ label: "甲", consequence: "后果" }, { label: "乙", consequence: "后果" }], recommended: 0 } }
			: {});
	};
	const { api, ui } = await relay(h);
	assert.equal(h.task(ui).state, "waiting", h.task(ui).failure?.reason);
	assert.ok(last(h, ui).base);
	h.app.cancel(alice, api, "不要了");
	await h.idle();
	// 问题还等着人答，答完再从新起点开跑
	h.app.resolveDecision(alice, ui, h.openRequest(ui).id, 0);
	await h.idle();
	assert.equal(h.task(ui).state, "in_review", h.task(ui).failure?.reason);
	assert.equal(last(h, ui).base, null);
	assert.doesNotMatch(last(h, ui).prompt, /接着前一个子任务「/);
});

it("后一步已经送审、前一步才取消：也换掉起点，不留着推不出去的结果", async (h) => {
	const { api, ui } = await relay(h);
	h.app.cancel(alice, api, "不要了");
	await h.idle();
	assert.equal(h.task(ui).state, "in_review", h.task(ui).failure?.reason);
	assert.equal(last(h, ui).base, null);
	assert.match(last(h, ui).prompt, /前面的子任务取消了，[\s\S]*refs\/tna\/before/);
});

it("人接管着后一步：不动他的活，提交时替他搬；有冲突就退回并点名文件", async (h) => {
	const { api, ui } = await relay(h);
	h.app.takeOver(alice, ui);
	const runs = h.executor.starts.length;
	h.app.requestChanges(alice, api, { expectedVersion: h.task(api).version, summary: "改接口" });
	await h.idle();
	assert.equal(h.executor.starts.length, runs + 1);
	assert.match(h.task(ui).comments.at(-1)!.text, /「api」的内容变了/);
	h.executor.conflicts = ["app.ts"];
	h.app.submitManual(alice, ui, "手工做完");
	await h.idle();
	assert.deepEqual(h.executor.rebases, [{ sessionRef: last(h, ui).sessionRef, tree: await treeOf(h, api) }]);
	assert.equal(h.task(ui).state, "running");
	assert.match(h.task(ui).comments.at(-1)!.text, /app\.ts/);
	h.app.submitManual(alice, ui, "冲突处理好了");
	await h.idle();
	assert.equal(h.executor.rebases.length, 1);
	assert.equal(h.task(ui).state, "in_review", h.task(ui).failure?.reason);
});

it("崩溃后接回：起点还是同一份", async (h) => {
	let open = () => {};
	const gate = new Promise<void>((r) => { open = r; });
	const inner = h.executor.script;
	h.executor.script = async (run) => {
		if (run.spec.base) await gate;
		return inner(run);
	};
	const parent = await h.delegate("导出", { kind: "requirement" });
	h.confirm(parent, { subtasks: [sub("api", "site"), sub("ui", "site", ["api"])] });
	await h.until(() => h.executor.specs.some((s) => s.base), "第二步开跑");
	await h.crash();
	await h.restart();
	open();
	await h.idle();
	const [api, ui] = h.task(parent).relations.children as [string, string];
	assert.equal(h.task(parent).state, "in_review", h.task(ui).failure?.reason);
	assert.equal(last(h, ui).base!.tree, await treeOf(h, api));
});

it("没有本地路径的仓库：说清楚为什么不行", async (h) => {
	h.executor.relay = () => false;
	const id = await h.delegate("导出", { kind: "requirement" });
	assert.throws(() => h.confirm(id, { subtasks: [sub("api", "site"), sub("ui", "site", ["api"])] }), (err) => err instanceof TnaError && err.code === "invalid_input" && /没有配置本地路径.*合并/.test(err.message));
});

it("每一步交给不同的 agent；没指定的随整份契约，不认识的当场拒绝", async (h) => {
	const id = await h.delegate("导出", { kind: "requirement" });
	assert.throws(() => h.confirm(id, { subtasks: [sub("api", "site", [], { executor: { agent: "nope" } }), sub("ui", "site")] }), (err) => err instanceof TnaError && err.code === "invalid_input");
	h.confirm(id, { executor: { agent: "claude", model: "opus" }, subtasks: [sub("api", "site", [], { executor: { agent: "codex" } }), sub("ui", "site", ["api"])] });
	await h.idle();
	const [api, ui] = h.task(id).relations.children as [string, string];
	assert.equal(last(h, api).agent, "codex");
	assert.deepEqual([last(h, ui).agent, last(h, ui).agentModel], ["claude", "opus"]);
	assert.match(h.task(api).ownership.executor, /codex/);
}, agents);
