import assert from "node:assert/strict";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import { TnaDb, TnaError, type TnaErrorCode } from "../src/tna/db.ts";
import { EffectLedger, type EffectIo, type EffectRequest, type ReconcileResult } from "../src/tna/task/effects.ts";
import { renderBrief, TaskService } from "../src/tna/task/service.ts";
import { TaskStore } from "../src/tna/task/store.ts";
import type { Actor, Contract, Ctx, RiskLevel, Scope, Task, TaskEventBody } from "../src/tna/types.ts";

const alice: Actor = { kind: "human", id: "alice" };
const system: Actor = { kind: "system", id: "orch" };
const human: Ctx = { tenantId: "t1", actor: alice };
const sys: Ctx = { tenantId: "t1", actor: system };
const code = (expected: TnaErrorCode) => (err: unknown) => err instanceof TnaError && err.code === expected;

function harness(file = ":memory:") {
	const clock = { at: 1_000_000, now() { return this.at; } };
	let n = 0;
	const db = new TnaDb(file, { clock, newId: (p) => `${p}_${++n}` });
	const store = new TaskStore(db);
	const service = new TaskService(store, db);
	const create = (extra: Partial<Parameters<TaskStore["create"]>[1]> = {}) => store.create(human, {
		kind: "task", taskType: "bug-fix", project: "proj", title: "修复登录", intent: { goal: "登录不再超时", utteranceRefs: [] },
		ownership: { delegator: "alice", reviewers: ["alice"], executor: "agent:m1", watchers: [] }, ...extra,
	});
	return { db, store, service, clock, create };
}
type H = ReturnType<typeof harness>;

const contract: Contract = {
	criteria: [{ id: "c1", text: "测试通过", check: "machine", command: "npm test", status: "pending", evidenceRefs: [] }],
	constraints: [], budget: { timeMin: 10, costUsd: 1, interrupts: 3 }, autonomy: "L3",
};
const scope: Scope = { resources: [{ kind: "repo", id: "repo", access: "write" }], memoryNamespaces: [], effects: ["branch_push"], credentialTtlMin: 60 };
const confirmed: TaskEventBody[] = [
	{ type: "contract.drafted", draft: { contract, scope, subtasks: [], origin: { kind: "template" }, openQuestions: [] } },
	{ type: "contract.confirmed", contract, scope, subtasks: [] },
];
const run: TaskEventBody = { type: "run.started", runId: "r1", manifestId: "m1", model: "x", reason: "first" };
const finish = (level: RiskLevel): TaskEventBody[] => [
	{ type: "work.submitted", runId: "r1", changeGroups: [], notes: { tradeoffs: [], rejectedOptions: [], uncertainties: [] } },
	{ type: "risk.assessed", risk: { level, reasons: [], sensitiveSurfaces: [], irreversible: [], unverified: [], novelty: [], engineVersion: "1" } },
	{ type: "review.ready" },
];

function running(h: H, extra: Parameters<H["create"]>[0] = {}): string {
	const { id } = h.create(extra);
	h.store.append(human, id, confirmed);
	h.store.append(sys, id, [run]);
	return id;
}

function ask(h: H, id: string, rid: string, defaultOption: number | "keep_waiting", kind: "choice" | "step_approval" = "choice"): void {
	h.store.append(sys, id, [{
		type: "decision.requested",
		request: {
			id: rid, taskId: id, kind, question: "放行吗？", options: [{ label: "批准", consequence: "执行" }, { label: "拒绝", consequence: "跳过" }],
			recommended: 1, timeout: { afterMin: 5, defaultOption }, createdAt: h.clock.now(), status: "open",
		},
	}]);
}

const push: EffectRequest = { key: "push", class: "branch_push", description: "推送分支", args: { branch: "tna/1" } };

/** 记录调用次数的假外部世界 */
function world(over: { execute?: () => Promise<string>; reconcile?: ReconcileResult } = {}) {
	const calls = { execute: 0, reconcile: 0 };
	const io: EffectIo = {
		execute: async () => { calls.execute++; return over.execute ? over.execute() : "sha1"; },
		reconcile: async () => { calls.reconcile++; return over.reconcile ?? { happened: false }; },
	};
	return { calls, io };
}

test("副作用：执行一次，之后返回已存结果；同键异参拒绝", async () => {
	const h = harness();
	const id = running(h);
	const w = world();
	assert.equal(await h.service.effects.perform({ ...sys, idempotencyKey: "k" }, id, push, w.io), "sha1");
	assert.equal(await h.service.effects.perform(sys, id, push, w.io), "sha1");
	assert.deepEqual(w.calls, { execute: 1, reconcile: 0 });
	await assert.rejects(h.service.effects.perform(sys, id, { ...push, args: { branch: "main" } }, w.io), code("idempotency_mismatch"));
	await assert.rejects(h.service.effects.perform({ tenantId: "t2", actor: system }, id, push, w.io), code("not_found"));
	assert.deepEqual(h.service.effects.unsettled("t1"), []);
	assert.deepEqual(h.store.rebuild("t1").mismatched, []);
});

test("副作用：并发同键共享一次执行，跨账本实例也一样", async () => {
	const h = harness();
	const id = running(h);
	let release!: (v: string) => void;
	const w = world({ execute: () => new Promise<string>((r) => { release = r; }) });
	const first = h.service.effects.perform(sys, id, push, w.io);
	const second = new EffectLedger(h.store, h.db).perform(sys, id, push, w.io);
	await assert.rejects(h.service.effects.perform(sys, id, { ...push, args: 1 }, w.io), code("idempotency_mismatch"));
	release("sha2");
	assert.deepEqual(await Promise.all([first, second]), ["sha2", "sha2"]);
	assert.equal(w.calls.execute, 1);
});

test("副作用：意图之后崩溃，重启先对账再决定", async () => {
	const dir = mkdtempSync(join(tmpdir(), "tna-task-"));
	try {
		for (const [reconcile, executes] of [[{ happened: true, result: "found" }, 0], [{ happened: false }, 1], [{ happened: "unknown" }, 0]] as [ReconcileResult, number][]) {
			const file = join(dir, `${executes}-${String(reconcile.happened)}.sqlite`);
			const before = harness(file);
			const id = running(before);
			// execute 永不返回 = 进程死在执行途中
			const hung = world({ execute: () => new Promise<string>(() => {}) });
			void before.service.effects.perform(sys, id, push, hung.io);
			before.db.close();

			const after = harness(file);
			assert.equal(after.service.effects.unsettled("t1").length, 1);
			const w = world({ reconcile });
			const result = after.service.effects.perform(sys, id, push, w.io);
			if (reconcile.happened === "unknown") {
				await assert.rejects(result, code("unavailable"));
				assert.equal(after.service.effects.unsettled("t1").length, 1);
			} else {
				assert.equal(await result, reconcile.happened ? "found" : "sha1");
				assert.equal(after.service.effects.unsettled("t1").length, 0);
			}
			assert.deepEqual(w.calls, { execute: executes, reconcile: 1 });
			after.db.close();
		}
	} finally {
		rmSync(dir, { recursive: true, force: true });
	}
});

test("副作用：execute 抛错后按对账结果结算", async () => {
	const h = harness();
	const boom = () => Promise.reject(new Error("网络断了"));
	const id = running(h);
	const call = (key: string, reconcile: ReconcileResult) => h.service.effects.perform(sys, id, { ...push, key }, world({ execute: boom, reconcile }).io);
	assert.equal(await call("done", { happened: true, result: "其实成功了" }), "其实成功了");
	await assert.rejects(call("no", { happened: false }), /网络断了/);
	await assert.rejects(call("unsure", { happened: "unknown" }), /网络断了/);
	await assert.rejects(
		h.service.effects.perform(sys, id, { ...push, key: "both" }, { execute: boom, reconcile: () => Promise.reject(new Error("查不了")) }),
		(err: unknown) => err instanceof AggregateError && err.errors.length === 2,
	);
	assert.deepEqual(h.service.effects.unsettled("t1").map((e) => e.key).sort(), ["both", "unsure"]);
	// 确认没发生过的可以重试
	assert.equal(await h.service.effects.perform(sys, id, { ...push, key: "no" }, world().io), "sha1");
});

test("不可逆副作用需要 R3 人工验收", async () => {
	const h = harness();
	const id = running(h);
	const deploy: EffectRequest = { key: "deploy", class: "prod_deploy", description: "发布", args: {} };
	const w = world();
	await assert.rejects(h.service.effects.perform(sys, id, deploy, w.io), code("forbidden"));
	h.store.append(sys, id, finish("R3"));
	h.store.append(human, id, [{ type: "review.confirmed", by: "alice" }]);
	await assert.rejects(h.service.effects.perform(sys, id, deploy, w.io), code("forbidden"));
	assert.equal(w.calls.execute, 0);
	h.store.append(human, id, [{ type: "task.accepted", confirmations: ["alice"] }]);
	assert.equal(await h.service.effects.perform(sys, id, deploy, w.io), "sha1");
});

test("预算：超限转等待，追加后继续或停止", () => {
	const h = harness();
	const id = running(h);
	assert.deepEqual(h.service.checkBudget(h.store.get(sys, id)).exceeded, []);
	assert.throws(() => h.service.enterBudgetWait(sys, id, ["time"]), code("invalid_input"));
	h.store.append(sys, id, [{ type: "usage.recorded", usage: { inputTokens: 0, outputTokens: 0, cacheReadTokens: 0, costUsd: 2.5, activeMs: 600_000 } }]);
	assert.deepEqual(h.service.checkBudget(h.store.get(sys, id)).exceeded, ["time", "cost"]);
	const key = { ...sys, idempotencyKey: "budget" };
	const waiting = h.service.enterBudgetWait(key, id, ["time", "cost"]);
	assert.deepEqual([waiting.state, waiting.waitingOn!.kind], ["waiting", "budget"]);
	assert.equal(h.service.enterBudgetWait(key, id, ["time", "cost"]).version, waiting.version);
	const rid = waiting.decisionRequests[0]!.id;
	assert.equal(waiting.decisionRequests[0]!.recommended, 1);
	assert.throws(() => h.service.resolveDecision(sys, id, rid, 0), code("forbidden"));
	const answer = { ...human, idempotencyKey: "answer" };
	const resumed = h.service.resolveDecision(answer, id, rid, 0);
	assert.deepEqual([resumed.state, resumed.contract!.budget.timeMin, resumed.contract!.budget.costUsd], ["running", 15, 3]);
	assert.deepEqual(h.service.checkBudget(resumed).exceeded, []);
	assert.equal(h.service.resolveDecision(answer, id, rid, 0).version, resumed.version);
	assert.throws(() => h.service.resolveDecision(answer, id, rid, 1), code("idempotency_mismatch"));
	assert.throws(() => h.service.resolveDecision(human, id, rid, 0), code("conflict"));

	const stop = running(h);
	for (const d of ["a", "b", "c"]) { ask(h, stop, d, "keep_waiting"); h.service.resolveDecision(human, stop, d, 0); }
	assert.deepEqual(h.service.checkBudget(h.store.get(sys, stop)).exceeded, ["interrupts"]);
	const last = h.service.enterBudgetWait(sys, stop, ["interrupts"]);
	const cancelled = h.service.resolveDecision(human, stop, last.decisionRequests.at(-1)!.id, 1);
	assert.equal(cancelled.state, "cancelled");
});

test("超时：到点按默认项结算，keep_waiting 一直等", () => {
	const h = harness();
	const step = running(h);
	ask(h, step, "s", 1, "step_approval");
	const keep = running(h);
	ask(h, keep, "k", "keep_waiting");
	const due = h.clock.now() + 5 * 60_000;
	assert.deepEqual(h.service.sweepDecisions(due - 1), []);
	const changed = h.service.sweepDecisions(due);
	assert.deepEqual(changed.map((t) => t.id), [step]);
	const t = changed[0]!;
	assert.deepEqual([t.state, t.decisionRequests[0]!.status, t.decisionRequests[0]!.resolution!.option, t.decisionRequests[0]!.resolution!.by.kind], ["running", "expired", 1, "system"]);
	assert.equal(h.store.get(sys, keep).state, "waiting");
	assert.deepEqual(h.service.sweepDecisions(due + 1e9), []);
});

test("阻塞链：传递下游，跳过终态", () => {
	const h = harness();
	const a = h.create();
	const b = h.create({ dependsOn: [a.id] });
	const c = h.create({ dependsOn: [b.id] });
	const d = h.create({ dependsOn: [a.id, c.id] });
	assert.deepEqual(h.service.blockingChain(human, a.id).map((t) => t.id), [b.id, d.id, c.id]);
	assert.equal(h.service.blockingCount(human, a.id), 3);
	h.store.append(human, b.id, [{ type: "task.cancelled", reason: "x" }]);
	assert.equal(h.service.blockingCount(human, a.id), 1);
	assert.throws(() => h.service.blockingCount({ tenantId: "t2", actor: alice }, a.id), code("not_found"));
});

test("父任务聚合与整体验收：任一子任务不满足则全部不写", () => {
	const h = harness();
	const parent = h.create({ kind: "requirement" });
	h.store.append(human, parent.id, confirmed);
	const one = running(h, { parent: parent.id });
	const two = running(h, { parent: parent.id, dependsOn: [] });
	const three = h.create({ parent: parent.id, dependsOn: [one] });
	h.store.append(human, three.id, confirmed);
	assert.deepEqual(h.service.aggregateProgress(human, parent.id).blocked, [{ taskId: three.id, reason: `依赖未完成：${one}` }]);
	h.store.append(sys, one, finish("R1"));
	h.store.append(sys, two, [{ type: "waiting.entered", on: { kind: "human", reason: "等密钥" } }]);
	assert.deepEqual(h.service.aggregateProgress(human, parent.id), {
		total: 3, byState: { in_review: 1, waiting: 1, ready: 1 },
		blocked: [{ taskId: two, reason: "等密钥" }],
	});

	h.store.append(sys, parent.id, [run, ...finish("R3")]);
	assert.throws(() => h.service.acceptWithChildren(human, parent.id), code("invalid_transition"));
	h.store.append(sys, two, [{ type: "waiting.left", to: "running", reason: "有了" }, ...finish("R3")]);
	h.store.append(human, three.id, [{ type: "task.cancelled", reason: "x" }]);
	assert.throws(() => h.service.acceptWithChildren(human, parent.id), code("invalid_transition"));
	assert.equal(h.store.get(human, one).state, "in_review");

	h.service.confirmWithChildren(human, parent.id);
	const key = { ...human, idempotencyKey: "accept" };
	assert.equal(h.service.acceptWithChildren(key, parent.id).state, "accepted");
	assert.equal(h.service.acceptWithChildren(key, parent.id).state, "accepted");
	assert.deepEqual([one, two, three.id].map((id) => h.store.get(human, id).state), ["accepted", "accepted", "cancelled"]);
});

test("简报与交接", () => {
	const h = harness();
	const id = running(h);
	h.store.append(sys, id, [
		{ type: "plan.updated", plan: [{ id: "1", text: "复现问题", status: "active" }] },
		{ type: "checkpoint.saved", checkpoint: { id: "cp", runId: "r1", at: 1, executorRef: "s", summary: "已定位到连接池。".repeat(500) } },
		{ type: "artifact.attached", artifact: { id: "a", kind: "diff", title: "补丁" } },
	]);
	for (let i = 0; i < 12; i++) h.store.append(sys, id, [{ type: "decision.recorded", decision: { id: `x${i}`, at: i, by: system, question: `问题${i}`, choice: "甲", rationale: "理由".repeat(300), alternatives: [] } }]);
	ask(h, id, "open", "keep_waiting");
	const brief = h.service.brief(human, id);
	assert.deepEqual([brief.state, brief.ball, brief.openQuestions.length, brief.decisions.length], ["waiting", "human", 1, 12]);
	assert.deepEqual(brief.criteria, [{ text: "测试通过", status: "pending" }]);
	const markdown = renderBrief(brief);
	for (const part of ["登录不再超时", "放行吗？", "测试通过", "问题11", "补丁", "另有 6 项"]) assert.ok(markdown.includes(part), part);
	assert.ok(!markdown.includes("问题0 "));
	assert.ok(markdown.length < 3000, String(markdown.length));

	assert.throws(() => h.service.handoff(sys, id, "bob", "x"), code("forbidden"));
	const key = { ...human, idempotencyKey: "h" };
	const t: Task = h.service.handoff(key, id, "bob", "我休假");
	assert.deepEqual([t.ownership.delegator, t.ownership.reviewers, t.ownership.watchers, t.ownership.executor], ["bob", ["bob"], ["alice"], "agent:m1"]);
	assert.equal(t.decisions.at(-1)!.rationale, "我休假");
	assert.equal(h.service.handoff(key, id, "bob", "我休假").version, t.version);
});
