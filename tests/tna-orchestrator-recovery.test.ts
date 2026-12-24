import assert from "node:assert/strict";
import { test } from "node:test";
import { TnaApp } from "../src/tna/orchestrator/app.ts";
import { alice, hang, harness, latch, tenants, type Harness } from "./fixtures/tna-fakes.ts";

/** 驱动闭环直到验收并交付完；每一步都可能被故障点截住 */
async function drive(h: Harness): Promise<void> {
	let items = h.app.store.list(alice);
	if (items.length === 0) {
		await h.delegate("修复登录");
		items = h.app.store.list(alice);
	}
	const id = items[0]!.id;
	for (let i = 0; i < 2000; i++) {
		const t = h.task(id);
		if (t.state === "clarifying") h.confirm(id);
		else if (t.state === "waiting" && t.decisionRequests.some((r) => r.status === "open")) h.app.resolveDecision(alice, id, h.openRequest(id).id, 0);
		else if (t.state === "in_review") h.accept(id);
		else if (t.state === "accepted" && t.delivery.length === 1 && h.executor.released.length > 0) return;
		else if (t.state === "failed") assert.fail(t.failure!.reason);
		await new Promise((r) => setTimeout(r, 2));
	}
	assert.fail(`没有走完：${h.task(id).state}`);
}

async function crashAt(arm: (h: Harness) => Promise<void>, options: { approval?: boolean; lose?: boolean } = {}): Promise<Harness> {
	const h = harness();
	await h.app.start();
	const gate = latch();
	const inner = h.executor.script;
	h.executor.script = async (run) => {
		if (options.approval) await run.waitApproval("apr1");
		else if (h.faults.trip("run")) await gate.opened;
		return inner(run);
	};
	const reached = arm(h);
	let dead = false;
	void (async () => {
		try {
			await drive(h);
		} catch (err) {
			if (!dead) throw err;
		}
	})();
	await reached;
	dead = true;
	await h.crash();
	if (options.lose) for (const runId of h.executor.runs.keys()) h.executor.lost.add(runId);
	await h.restart();
	gate.open();
	await drive(h);
	return h;
}

function check(h: Harness): string {
	const [task] = h.app.store.list(alice);
	assert.equal(task!.state, "accepted");
	assert.ok(h.types(task!.id).includes("review.ready"));
	assert.equal(h.deliverer.pushes.length, 1, "恰好交付一次");
	assert.equal(task!.delivery.length, 1);
	const started = h.events(task!.id).flatMap((e) => (e.body.type === "run.started" ? [e.body.runId] : []));
	assert.equal(new Set(started).size, started.length);
	return task!.id;
}

for (const point of ["draft", "run", "diff", "exec", "verify", "deliver:before", "deliver:after", "release"]) {
	test(`在「${point}」处崩溃：重启后走完，交付一次，不重复运行`, async () => {
		const h = await crashAt((h) => h.faults.arm(point));
		try {
			check(h);
			assert.equal(h.executor.runs.size, 1, "没有多开运行");
		} finally {
			await h.close();
		}
	});
}

test("run.started 已落盘、执行端还没启动时崩溃：用同一 runId 启动", async () => {
	const h = await crashAt((h) => {
		const start = h.executor.start.bind(h.executor);
		return new Promise<void>((resolve) => {
			h.executor.start = () => {
				h.executor.start = start;
				resolve();
				return { result: hang(), resolveApproval: async () => {}, abort: async () => {} };
			};
		});
	});
	try {
		const id = check(h);
		assert.equal(h.executor.runs.size, 1);
		assert.equal(h.executor.specs[0]!.runId, h.task(id).currentRunId);
	} finally {
		await h.close();
	}
});

test("运行丢失：新 runId、原因 recovered、带检查点", async () => {
	const h = await crashAt((h) => h.faults.arm("run"), { lose: true });
	try {
		const id = check(h);
		const runs = h.events(id).flatMap((e) => (e.body.type === "run.started" ? [e.body] : []));
		assert.deepEqual(runs.map((r) => r.reason), ["first", "recovered"]);
		assert.notEqual(runs[0]!.runId, runs[1]!.runId);
	} finally {
		await h.close();
	}
});

test("等待审批时崩溃：接回后审批重新提出，人的答复送达", async () => {
	const h = await crashAt((h) => new Promise<void>((resolve) => {
		const set = h.executor.pending.set.bind(h.executor.pending);
		h.executor.pending.set = (key, request) => {
			// 审批决策落盘（同步）之后立刻杀，赶在驱动脚本替人批复之前
			queueMicrotask(resolve);
			return set(key, request);
		};
	}), { approval: true });
	try {
		const id = check(h);
		assert.equal(h.task(id).decisionRequests.filter((r) => r.kind === "step_approval").length, 1);
		assert.deepEqual([...h.executor.runs.values()][0]!.run.approvals.map((a) => a.allow), [true]);
	} finally {
		await h.close();
	}
});

test("stop() 放手不中止，start() 接回同一运行", async () => {
	const h = harness();
	await h.app.start();
	const gate = latch();
	const inner = h.executor.script;
	h.executor.script = async (run) => {
		await gate.opened;
		return inner(run);
	};
	try {
		const id = await h.delegate();
		h.confirm(id);
		await h.until(() => h.executor.starts.length === 1, "开跑");
		await h.app.stop();
		assert.equal([...h.executor.runs.values()][0]!.run.aborted, false);
		await h.app.start();
		gate.open();
		await h.until(() => h.task(id).state === "in_review", "接回");
		assert.equal(h.executor.runs.size, 1);
		assert.equal(h.executor.starts.length, 2);
	} finally {
		await h.close();
	}
});

test("配置里删掉项目后，带着它的旧任务仍能启动", async () => {
	const h = harness();
	await h.app.start();
	try {
		const id = await h.delegate("误建");
		h.app.cancel(alice, id, "误建");
		await h.idle();
		await h.crash();
		const options = h.options();
		options.tenants = tenants.map((t) => (t.id === "t1" ? { ...t, projects: t.projects.filter((p) => p.id !== "web") } : t));
		h.app = new TnaApp(options);
		await h.app.start();
	} finally {
		await h.close();
	}
});

/** 第一次运行放行了 calls 里的命令（true = 看到结果）后丢失，第二次正常完成 */
async function interrupted(calls: [command: string, settled: boolean][]) {
	const h = harness();
	await h.app.start();
	const inner = h.executor.script;
	h.executor.script = async (run) => {
		if (h.executor.runs.size > 1) return inner(run);
		for (const [i, [action, settled]] of calls.entries()) {
			run.hooks.onEffect!({ callId: `c${i}`, action, command: true });
			if (settled) run.hooks.onEffect!({ callId: `c${i}`, action, command: true, ok: true });
		}
		return { kind: "lost", reason: "agent 被杀" };
	};
	const id = await h.run("修复登录");
	return { h, id };
}

test("中断后续跑：做过的命令写进提示词，有外部效果的那些原样再来要人批", async () => {
	const { h, id } = await interrupted([["curl -X POST https://pay.example/charge", true], ["echo one >> notes.txt", true], ["rm -rf build", false]]);
	try {
		assert.equal(h.task(id).state, "in_review");
		const [, second] = h.executor.specs;
		assert.match(second!.prompt, /不要再做一遍[^]*"curl -X POST https:\/\/pay\.example\/charge"\n- "echo one >> notes\.txt"[^]*没有记到结果[^]*"rm -rf build"/);
		assert.deepEqual(second!.ran, ["curl -X POST https://pay.example/charge"]);
	} finally {
		await h.close();
	}
});

test("有外部效果又不知道做没做的命令：问人，不自动重来", async () => {
	const { h, id } = await interrupted([[`curl -H "Authorization: Bearer abcdefghijklmnop1234" https://api.example/deploy`, false]]);
	try {
		assert.equal(h.task(id).state, "waiting");
		assert.equal(h.executor.specs.length, 1, "人答复之前不再开跑");
		const request = h.openRequest(id);
		assert.equal(request.timeout.defaultOption, "keep_waiting");
		assert.match(request.question, /api\.example\/deploy/);
		assert.doesNotMatch(JSON.stringify(h.events(id)), /abcdefghijklmnop1234/);
		h.app.resolveDecision(alice, id, request.id, 0);
		await h.idle();
		const second = h.executor.specs[1]!;
		assert.match(second.prompt, /不要再做一遍[^]*api\.example\/deploy/);
		assert.equal(second.ran?.length, 1);
		assert.doesNotMatch(second.prompt, /abcdefghijklmnop1234/);
	} finally {
		await h.close();
	}
});

test("正常结束后流水清掉：返工时不再拦同样的命令", async () => {
	const { h, id } = await interrupted([["curl https://docs.example", true]]);
	try {
		const { version } = h.app.card(alice, id);
		h.app.requestChanges(alice, id, { expectedVersion: version, summary: "再改改" });
		await h.idle();
		const third = h.executor.specs[2]!;
		assert.deepEqual(third.ran, []);
		assert.doesNotMatch(third.prompt, /中断前执行过的操作/);
	} finally {
		await h.close();
	}
});
