import assert from "node:assert/strict";
import { describe, test } from "node:test";
import { computeMetrics, type MetricItem } from "../src/tna/api/metrics.ts";
import type { ContextManifest, Task, TaskEvent, TaskEventBody } from "../src/tna/types.ts";
import { confirmed, createTask, harness, HUMAN, toReview } from "./tna-api-fixture.test.ts";

const HOUR = 3_600_000;

function task(id: string, patch: Partial<Task> = {}): Task {
	return {
		tenantId: "t", id, kind: "task", taskType: "bug-fix", project: "p", title: id, intent: { goal: id, utteranceRefs: [] }, state: "accepted",
		relations: { children: [], dependsOn: [], related: [] }, ownership: { delegator: "a", reviewers: [], executor: "agent:m", watchers: [] },
		usage: { inputTokens: 0, outputTokens: 0, cacheReadTokens: 0, costUsd: 0, activeMs: 0 }, submissions: 1, escapedDefects: 0,
		createdAt: 0, enteredAt: { accepted: 1000 }, ...patch,
	} as Task;
}

let gseq = 0;
function event(taskId: string, at: number, body: TaskEventBody, kind: "human" | "system" = "system"): TaskEvent {
	return { tenantId: "t", taskId, seq: ++gseq, gseq, at, actor: { kind, id: "x" }, body, prevHash: "", hash: "" };
}

describe("指标（手算对照）", () => {
	const tasks = [
		// 已验收需求 M=3 点，带一个子任务
		task("R1", { kind: "requirement", size: "M", submissions: 1, enteredAt: { accepted: 10_000 }, relations: { children: ["C1"], dependsOn: [], related: [] }, risk: { level: "R2" } as Task["risk"], usage: { costUsd: 1 } as Task["usage"] }),
		task("C1", { relations: { parent: "R1", children: [], dependsOn: [], related: [] }, submissions: 2, usage: { costUsd: 2 } as Task["usage"], enteredAt: { accepted: 10_000 }, acceptedBy: { actor: { kind: "policy", id: "g" }, policyId: "g", confirmations: [] }, risk: { level: "R1" } as Task["risk"] }),
		// L=8 点但子任务逃逸了缺陷：不计入 VOAH
		task("R2", { kind: "requirement", size: "L", submissions: 1, enteredAt: { accepted: 30_000 }, escapedDefects: 1 }),
		task("W1", { state: "running", enteredAt: {} }),
		task("W2", { state: "waiting", enteredAt: {} }),
		task("W3", { state: "verifying", enteredAt: {}, ownership: { delegator: "b" } as Task["ownership"] }),
	];
	const attention = (id: string, at: number, ms: number, surface: "review" | "contract" = "review") =>
		event(id, at, { type: "attention.recorded", actor: "a", surface, ms }, "human");
	const events = [
		event("R1", 4_000, { type: "contract.confirmed" } as TaskEventBody, "human"),
		event("R1", 5_000, { type: "run.started" } as TaskEventBody),
		event("R1", 6_000, { type: "review.ready" }),
		attention("R1", 7_000, HOUR / 2),
		attention("R1", 7_500, HOUR / 2, "contract"),
		event("C1", 2_000, { type: "contract.confirmed" } as TaskEventBody, "system"),
		event("C1", 3_000, { type: "run.started" } as TaskEventBody),
		event("C1", 3_500, { type: "decision.requested" } as TaskEventBody),
		event("C1", 3_600, { type: "decision.requested" } as TaskEventBody),
		event("C1", 3_700, { type: "changes.requested", summary: "s", commentIds: [], cause: "context_wrong" }, "human"),
		event("C1", 3_800, { type: "changes.requested", summary: "s", commentIds: [], cause: "execution" }, "human"),
		event("C1", 3_900, { type: "changes.requested", summary: "s", commentIds: [] }, "human"),
		event("C1", 4_100, { type: "review.ready" }),
		attention("C1", 4_200, 20_000),
		event("R2", 8_000, { type: "contract.confirmed" } as TaskEventBody, "human"),
	];
	const manifests = [
		{ compiledAt: 5_000, items: [{ usage: { cited: true } }, {}, {}, { usage: { cited: true } }] },
		{ compiledAt: 99_000_000, items: [{}] },
	] as unknown as ContextManifest[];

	// 观察期满之后再算：VOAH 只计满 14 天无逃逸缺陷的需求
	const NOW = 30 * 86_400_000;
	const run = (extra: Partial<Parameters<typeof computeMetrics>[0]> = {}) => {
		const baselines = new Map([["p", { rows: [] }]]) as unknown as Parameters<typeof computeMetrics>[0]["baselines"];
		const out = computeMetrics({ tasks, events, manifests, now: NOW, to: 50_000_000, baselines, minMeasured: 1, ...extra });
		return { generatedAt: out.generatedAt, by: Object.fromEntries(out.items.map((i) => [i.id, i])) as Record<string, MetricItem>, items: out.items };
	};
	const triple = (i: MetricItem) => [i.numerator, i.denominator, i.value];

	test("记忆纠正引起的重跑：不算一次通过，计为上下文返工，父子只计一次", () => {
		const rerun: TaskEventBody = { type: "rerun.requested", summary: "s", memoryIds: ["m"] };
		const { by } = run({ events: [...events, event("C1", 8_900, rerun), event("R1", 9_000, rerun), event("R2", 9_100, rerun)] });
		assert.deepEqual(triple(by.first_pass_rate!), [0, 3, 0]);
		// R1 是父任务，只计子任务那条；R2 没有子任务，自己计
		assert.deepEqual(triple(by.context_rework_share!), [3, 4, 0.75]);
	});

	test("逐项", () => {
		const { by, generatedAt } = run({ verifierPlants: { total: 10, detected: 9 } });
		assert.equal(generatedAt, NOW);
		const hours = 1 + 20_000 / HOUR;
		assert.deepEqual(triple(by.voah!), [3, hours, 3 / hours]);
		// R1、R2 一次通过；C1 提交两次
		assert.deepEqual(triple(by.first_pass_rate!), [2, 3, 2 / 3]);
		// 只算人确认的：R1 4000、R2 8000
		assert.deepEqual(triple(by.contract_confirm_ms!), [6000, 2, 6000]);
		assert.deepEqual(triple(by.review_ms_R2!), [HOUR / 2, 1, HOUR / 2]);
		assert.deepEqual(triple(by.review_ms_R1!), [20_000, 1, 20_000]);
		assert.deepEqual(triple(by.review_ms_R0!), [0, 0, null]);
		assert.deepEqual(triple(by.interrupts_per_task!), [2, 2, 1]);
		assert.deepEqual(triple(by.active_tasks!), [3, 2, 1.5]);
		assert.deepEqual(triple(by.context_rework_share!), [1, 2, 0.5]);
		assert.match(by.context_rework_share!.note!, /1 次未归因/);
		assert.deepEqual(triple(by.memory_cite_rate!), [2, 4, 0.5]);
		assert.deepEqual(triple(by.escaped_defect_rate!), [1, 3, 1 / 3]);
		assert.deepEqual(triple(by.auto_accept_share!), [1, 3, 1 / 3]);
		// R1 无人介入；C1 有决策与返工
		assert.deepEqual(triple(by.unattended_rate!), [1, 2, 0.5]);
		assert.deepEqual(triple(by.cycle_ms!), [20_000, 2, 20_000]);
		assert.deepEqual(triple(by.cost_per_outcome_usd!), [3, 2, 1.5]);
		assert.deepEqual(triple(by.verifier_detection_rate!), [9, 10, 0.9]);
		for (const id of ["voah", "cycle_ms"]) assert.match(by[id]!.note!, /代理值/);
	});

	test("时间段过滤；分母为零是 null 而不是 0", () => {
		const { by } = run({ from: 20_000, to: 40_000 });
		assert.deepEqual(triple(by.first_pass_rate!), [1, 1, 1]);
		assert.equal(by.voah!.value, null);
		const empty = computeMetrics({ tasks: [], events: [], manifests: [], now: 0 });
		for (const i of empty.items) {
			assert.equal(i.value, null, i.id);
			assert.equal(i.denominator, 0, i.id);
		}
		assert.equal(empty.items.some((i) => i.id === "verifier_detection_rate"), false);
	});

	test("接口按可见任务与项目计算", async () => {
		const h = await harness();
		try {
			const mine = createTask(h.app, "alice", "alpha", "甲");
			toReview(h.app, mine.id);
			h.app.store.append(HUMAN("alice"), mine.id, [{ type: "task.accepted", confirmations: [] }]);
			const theirs = createTask(h.app, "carol", "vaultproj", "SECRET");
			confirmed(h.app, theirs.id);
			const get = async (actor: string, q = "") => Object.fromEntries(((await h.call(actor, "GET", `/metrics${q}`)).body.items as MetricItem[]).map((i) => [i.id, i]));
			assert.equal((await get("alice")).contract_confirm_ms!.denominator, 1);
			assert.equal((await get("carol")).contract_confirm_ms!.denominator, 1);
			assert.equal((await get("alice")).first_pass_rate!.value, 1);
			assert.equal((await get("alice", "?from=1&to=2")).first_pass_rate!.value, null);
			assert.equal((await get("alice", "?project=alpha")).verifier_detection_rate, undefined);
			assert.equal((await h.call("alice", "GET", "/metrics?project=vaultproj")).status, 404);
			const cockpit = (await h.call("alice", "GET", "/cockpit")).body;
			assert.deepEqual([cockpit.byState, cockpit.slots, cockpit.spend], [{ accepted: 1 }, { used: 1, total: 8 }, { todayUsd: 0, totalUsd: 0 }]);
		} finally {
			await h.close();
		}
	});
});
