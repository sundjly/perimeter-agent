/** 纠正一定作数，错过的结论追得回来（PRD S-5、M-3） */
import assert from "node:assert/strict";
import { describe, it } from "node:test";
import { alice, as, type FakeRun, type Harness, harness } from "./fixtures/tna-fakes.ts";

const owner = as("olivia");
const test = (name: string, fn: (h: Harness) => Promise<void>): void => {
	it(name, async () => {
		const h = harness();
		await h.app.start();
		try {
			await fn(h);
		} finally {
			await h.close();
		}
	});
};
const rule = (h: Harness, content: string): string => h.app.writeMemory(owner, {
	namespace: "project:web", layer: "project", content, source: { kind: "human_stated", ref: "doc:x@1", author: "olivia" },
}).memory.id;
/** 照着做但从不自述引用 */
const silent = async (run: FakeRun) => {
	run.write("src/a.ts", run.spec.runId);
	return run.complete({});
};
const latest = (h: Harness, id: string): string => h.task(id).manifests.at(-1)!;
const prompt = (h: Harness, n: number): string => h.executor.specs[n]!.prompt;

describe("从任务的清单里纠正：没自述引用也重跑", () => {
	const OLD = "修复登录超时要用旧版埋点规范 v1";
	for (const [how, act] of [
		["剔除", (h: Harness, id: string, m: string) => h.app.removeFromManifest(alice, latest(h, id), m)],
		["纠正", (h: Harness, id: string, m: string) => h.app.correctMemory(owner, m, "修复登录超时要用埋点规范 v2", { manifestId: latest(h, id) })],
		["标过期", (h: Harness, id: string, m: string) => h.app.staleMemory(owner, m, undefined, { manifestId: latest(h, id) })],
	] as const) {
		test(`${how}：接着现有工作改，提示词说清哪条错了`, async (h) => {
			h.executor.script = silent;
			const memory = rule(h, OLD);
			const id = await h.run("修复登录超时");
			assert.equal(act(h, id, memory).rerun, true);
			await h.idle();
			assert.equal(h.task(id).runs, 2);
			assert.equal(h.executor.specs[1]!.sessionRef, h.executor.specs[0]!.sessionRef);
			assert.match(prompt(h, 1), /上下文更正[^\n]*旧版埋点规范 v1/);
			assert.match(prompt(h, 1), /不要从头重做/);
			if (how === "纠正") assert.match(prompt(h, 1), /上下文更正[^\n]*埋点规范 v2/);
		});
	}

	test("需求的清单里剔除：装过它的子任务重跑，之后也不再带", async (h) => {
		h.executor.script = silent;
		const memory = h.app.writeMemory(owner, { namespace: "project:multi", layer: "project", content: "暗色模式用变量 v1", source: { kind: "human_stated", ref: "t", author: "olivia" } }).memory.id;
		const parent = await h.run("暗色模式", { project: "multi", kind: "requirement" });
		const children = h.task(parent).relations.children;
		assert.equal(h.app.removeFromManifest(alice, latest(h, parent), memory).rerun, true);
		await h.idle();
		for (const c of children) {
			assert.equal(h.task(c).runs, 2);
			assert.ok(!h.app.memory.manifest(alice, latest(h, c)).items.some((i) => i.memoryId === memory));
		}
	});

	test("更正写进的提示词随旧条目一起彻底删除", async (h) => {
		h.executor.script = silent;
		const memory = rule(h, OLD);
		const id = await h.run("修复登录超时");
		h.app.correctMemory(owner, memory, "修复登录超时要用埋点规范 v2", { manifestId: latest(h, id) });
		await h.idle();
		h.app.memory.erase(owner, memory);
		const blobs = h.db.all<{ bytes: Uint8Array }>("SELECT bytes FROM tna_blobs");
		assert.ok(!blobs.some((b) => Buffer.from(b.bytes).toString("utf8").includes("旧版埋点规范")));
	});
});
