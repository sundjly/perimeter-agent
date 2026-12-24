import assert from "node:assert/strict";
import { test } from "node:test";
import { alice, harness, latch, type FakeRun } from "./fixtures/tna-fakes.ts";

const DAY = 86_400_000;

/** 第一次运行声明等待，之后正常完成 */
async function waiting(wait: (run: FakeRun) => object, options: Parameters<typeof harness>[0] = {}) {
	const h = harness(options);
	await h.app.start();
	const inner = h.executor.script;
	let asked = false;
	h.executor.script = async (run) => {
		if (asked || !run.spec.prompt.includes("等依赖")) return inner(run);
		asked = true;
		return run.complete({ status: "blocked", summary: "要等一下", wait: wait(run) });
	};
	return h;
}

test("等到约定时间：不占槽，重启后仍算数，到点带着结果续跑", async () => {
	const h = await waiting(() => ({ time: new Date(h.clock.at + DAY).toISOString() }), { slots: 1 });
	try {
		const id = await h.run("迁移（等依赖）");
		assert.equal(h.task(id).state, "waiting");
		assert.equal(h.task(id).waitingOn!.kind, "dependency");
		assert.equal(h.app.slots().used, 0);
		await h.crash();
		await h.restart();
		await h.idle();
		assert.equal(h.task(id).state, "waiting");
		h.clock.at += DAY;
		await h.until(() => h.task(id).state === "in_review");
		assert.match(h.executor.specs.at(-1)!.prompt, /结果：约定的时间到了/);
	} finally {
		await h.close();
	}
});

test("等另一个任务验收", async () => {
	let other = "";
	const h = await waiting(() => ({ task: other }));
	try {
		other = await h.run("先改接口");
		const id = await h.run("再改调用方（等依赖）");
		assert.equal(h.task(id).state, "waiting");
		assert.deepEqual(h.task(id).waitingOn!.taskIds, [other]);
		h.accept(other);
		await h.until(() => h.task(id).state === "in_review");
		assert.match(h.executor.specs.at(-1)!.prompt, new RegExp(`任务 ${other} 已经验收`));
	} finally {
		await h.close();
	}
});

test("超过最长等待交给人，可以继续也可以停止", async () => {
	const h = await waiting(() => ({ time: new Date(h.clock.at + 30 * DAY).toISOString() }));
	try {
		const id = await h.run("迁移（等依赖）");
		h.clock.at += 8 * DAY;
		await h.until(() => h.task(id).decisionRequests.some((r) => r.status === "open"));
		assert.match(h.openRequest(id).question, /超过上限还没等到/);
		h.app.resolveDecision(alice, id, h.openRequest(id).id, 0);
		await h.idle();
		assert.equal(h.task(id).state, "in_review");
	} finally {
		await h.close();
	}
});

for (const [name, wait] of [
	["别人看不见的任务", (hidden: string) => ({ task: hidden })],
	["本项目没交付过的 PR", () => ({ pr: { repo: "site", number: 7, event: "merged" } })],
	["别的项目的仓库", () => ({ pr: { repo: "vault", number: 1, event: "merged" } })],
	["过去的时间", () => ({ time: "2001-01-01T00:00:00Z" })],
] as const) {
	test(`不能自动等待（${name}）：照旧问人`, async () => {
		let hidden = "";
		const h = await waiting(() => wait(hidden));
		try {
			hidden = await h.delegate("机密任务", { project: "secret", actor: "mallory" });
			const id = await h.run("迁移（等依赖）");
			assert.match(h.openRequest(id).question, /不能自动等待/);
		} finally {
			await h.close();
		}
	});
}

test("等 PR 合并", async () => {
	const h = await waiting(() => ({ pr: { repo: "site", number: 7, event: "merged" } }));
	try {
		const other = await h.run("先改接口");
		h.accept(other);
		await h.idle();
		const report = (state: "open" | "merged") => h.app.store.append({ tenantId: "t1", actor: { kind: "system", id: "github" } }, other,
			[{ type: "pull_request.updated", pullRequest: { repo: "site", number: 7, url: "https://example.test/pr/7", state, head: "abc" } }]);
		report("open");
		const id = await h.run("再改调用方（等依赖）");
		assert.equal(h.task(id).state, "waiting");
		report("merged");
		await h.until(() => h.task(id).state === "in_review");
		assert.match(h.executor.specs.at(-1)!.prompt, /site #7 已经合并/);
	} finally {
		await h.close();
	}
});
