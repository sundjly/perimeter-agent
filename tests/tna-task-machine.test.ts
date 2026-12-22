import assert from "node:assert/strict";
import { mock, test } from "node:test";
import { TnaDb, TnaError, type TnaErrorCode } from "../src/tna/db.ts";
import { applyEvent, scopeWithin } from "../src/tna/task/machine.ts";
import { TaskStore } from "../src/tna/task/store.ts";
import type {
	Actor, Contract, Ctx, DecisionRequest, Scope, Task, TaskEventBody, TaskEventType, TaskState,
} from "../src/tna/types.ts";
import { TASK_STATES } from "../src/tna/types.ts";

const alice: Actor = { kind: "human", id: "alice" };
const bob: Actor = { kind: "human", id: "bob" };
const agent: Actor = { kind: "agent", id: "m1" };
const system: Actor = { kind: "system", id: "orch" };
const verifier: Actor = { kind: "verifier", id: "v1" };
const policy: Actor = { kind: "policy", id: "p1" };
const as = (actor: Actor, key?: string, tenantId = "t1"): Ctx => ({ tenantId, actor, ...(key === undefined ? {} : { idempotencyKey: key }) });

function harness(opts: { requireTwoPeople?: boolean } = {}) {
	let now = 1000;
	let n = 0;
	const db = new TnaDb(":memory:", { clock: { now: () => ++now }, newId: (p) => `${p}_${++n}` });
	const store = new TaskStore(db, opts);
	const create = (extra: Partial<Parameters<TaskStore["create"]>[1]> = {}, tenantId = "t1") => store.create(as(alice, undefined, tenantId), {
		kind: "task", taskType: "bug-fix", project: "proj", title: "修复", intent: { goal: "修好它", utteranceRefs: [] },
		ownership: { delegator: "alice", reviewers: ["alice"], executor: "agent:m1", watchers: [] }, ...extra,
	});
	const add = (id: string, actor: Actor, ...bodies: TaskEventBody[]) => store.append(as(actor), id, bodies);
	const count = () => db.get<{ n: number }>("SELECT COUNT(*) AS n FROM tna_task_events")!.n;
	return { db, store, create, add, count };
}
type H = ReturnType<typeof harness>;

const code = (expected: TnaErrorCode) => (err: unknown) => err instanceof TnaError && err.code === expected;

const contract = (over: Partial<Contract> = {}): Contract => ({
	criteria: [
		{ id: "c1", text: "界面正确", check: "human", status: "pending", evidenceRefs: [] },
		{ id: "c2", text: "测试通过", check: "machine", command: "npm test", status: "pending", evidenceRefs: [] },
	],
	constraints: [], budget: { timeMin: 10, costUsd: 1, interrupts: 3 }, autonomy: "L3", ...over,
});
const scope = (over: Partial<Scope> = {}): Scope => ({
	resources: [{ kind: "repo", id: "repo", access: "write" }], memoryNamespaces: ["project:proj"], effects: ["repo_write"], credentialTtlMin: 60, ...over,
});
const request = (taskId: string, over: Partial<DecisionRequest> = {}): DecisionRequest => ({
	id: "d1", taskId, kind: "choice", question: "用哪个方案？",
	options: [{ label: "A", consequence: "快" }, { label: "B", consequence: "稳" }],
	recommended: 0, timeout: { afterMin: 5, defaultOption: "keep_waiting" }, createdAt: 1000, status: "open", ...over,
});

const drafted: TaskEventBody = { type: "contract.drafted", draft: { contract: contract(), scope: scope(), subtasks: [], origin: { kind: "template" }, openQuestions: ["兼容旧版吗？"] } };
const confirmed = (over: Partial<Extract<TaskEventBody, { type: "contract.confirmed" }>> = {}): TaskEventBody =>
	({ type: "contract.confirmed", contract: contract(), scope: scope(), subtasks: [], ...over });
const started: TaskEventBody = { type: "run.started", runId: "r1", manifestId: "m1", model: "x", reason: "first" };
const submitted: TaskEventBody = { type: "work.submitted", runId: "r1", changeGroups: [], notes: { tradeoffs: [], rejectedOptions: [], uncertainties: [] } };
const risk = (level: "R0" | "R1" | "R2" | "R3"): TaskEventBody =>
	({ type: "risk.assessed", risk: { level, reasons: [], sensitiveSurfaces: [], irreversible: [], unverified: [], novelty: [], engineVersion: "1" } });
const accept: TaskEventBody = { type: "task.accepted", confirmations: [] };

function reviewing(h: H, level: "R0" | "R1" | "R3" = "R1", over: Partial<Contract> = {}): string {
	const { id } = h.create();
	h.add(id, alice, drafted, confirmed({ contract: contract(over) }));
	h.add(id, system, started, submitted, risk(level), { type: "review.ready" });
	return id;
}

/** 构造处于指定状态的任务 */
function inState(h: H, state: TaskState, waitingBy: "decision" | "entered" = "decision"): string {
	if (state === "in_review") return reviewing(h);
	if (state === "changes_requested" || state === "accepted") {
		const id = reviewing(h);
		h.add(id, alice, state === "accepted" ? accept : { type: "changes.requested", summary: "改", commentIds: [] });
		return id;
	}
	const { id } = h.create();
	if (state === "draft") return id;
	h.add(id, alice, drafted);
	if (state === "clarifying") return id;
	h.add(id, alice, confirmed());
	if (state === "ready") return id;
	if (state === "cancelled") { h.add(id, alice, { type: "task.cancelled", reason: "不做了" }); return id; }
	h.add(id, system, started);
	if (state === "waiting") {
		h.add(id, system, waitingBy === "decision" ? { type: "decision.requested", request: request(id) } : { type: "waiting.entered", on: { kind: "dependency", reason: "等依赖" } });
	}
	if (state === "verifying") h.add(id, system, submitted);
	if (state === "failed") h.add(id, system, { type: "task.failed", reason: "崩了" });
	return id;
}

const LIVE: TaskState[] = ["draft", "clarifying", "ready", "running", "waiting", "verifying", "in_review", "changes_requested"];
// 按技术方案 §4.1 手抄，不引用实现里的表
const TABLE: { type: TaskEventType; from: TaskState[]; to: TaskState; actor: Actor; body: (id: string) => TaskEventBody }[] = [
	{ type: "task.created", from: [], to: "draft", actor: alice, body: () => ({ type: "task.created", kind: "task", taskType: "x", project: "p", title: "t", intent: { goal: "g", utteranceRefs: [] }, ownership: { delegator: "alice", reviewers: [], executor: "agent:m", watchers: [] } }) },
	{ type: "contract.drafted", from: ["draft", "clarifying"], to: "clarifying", actor: agent, body: () => drafted },
	{ type: "contract.confirmed", from: ["clarifying"], to: "ready", actor: alice, body: () => confirmed() },
	{ type: "run.started", from: ["ready", "running", "changes_requested"], to: "running", actor: system, body: () => ({ ...started, runId: "r2" } as TaskEventBody) },
	{ type: "decision.requested", from: ["running", "verifying", "waiting"], to: "waiting", actor: agent, body: (id) => ({ type: "decision.requested", request: request(id, { id: "d2" }) }) },
	{ type: "waiting.entered", from: ["ready", "running"], to: "waiting", actor: system, body: () => ({ type: "waiting.entered", on: { kind: "dependency", reason: "等" } }) },
	{ type: "decision.resolved", from: ["waiting"], to: "waiting", actor: alice, body: () => ({ type: "decision.resolved", requestId: "d1", option: 1, by: alice, status: "resolved" }) },
	{ type: "waiting.left", from: ["waiting"], to: "running", actor: system, body: () => ({ type: "waiting.left", to: "running", reason: "好了" }) },
	{ type: "work.submitted", from: ["running"], to: "verifying", actor: agent, body: () => submitted },
	{ type: "self_check.failed", from: ["verifying"], to: "running", actor: system, body: () => ({ type: "self_check.failed", reason: "红" }) },
	{ type: "review.ready", from: ["verifying"], to: "in_review", actor: system, body: () => ({ type: "review.ready" }) },
	{ type: "changes.requested", from: ["in_review"], to: "changes_requested", actor: alice, body: () => ({ type: "changes.requested", summary: "改", commentIds: [] }) },
	{ type: "review.confirmed", from: ["in_review"], to: "in_review", actor: alice, body: () => ({ type: "review.confirmed", by: "alice" }) },
	{ type: "task.accepted", from: ["in_review"], to: "accepted", actor: alice, body: () => accept },
	{ type: "task.taken_over", from: ["clarifying", "ready", "running", "waiting", "verifying", "in_review", "changes_requested"], to: "running", actor: alice, body: () => ({ type: "task.taken_over", by: "alice" }) },
	{ type: "task.failed", from: LIVE, to: "failed", actor: system, body: () => ({ type: "task.failed", reason: "x" }) },
	{ type: "task.retried", from: ["failed"], to: "ready", actor: alice, body: () => ({ type: "task.retried", reason: "再来" }) },
	{ type: "task.cancelled", from: [...LIVE, "failed"], to: "cancelled", actor: alice, body: () => ({ type: "task.cancelled", reason: "rejected" }) },
];

test("迁移表：每个状态 × 每个改变状态的事件，合法的到达预期状态，非法的零写入", () => {
	const h = harness();
	let checked = 0;
	for (const state of TASK_STATES) {
		for (const row of TABLE) {
			const id = inState(h, state, row.type === "waiting.left" ? "entered" : "decision");
			if (state === "verifying" && row.type === "review.ready") h.add(id, system, risk("R1"));
			const before = h.store.get(as(alice), id);
			assert.equal(before.state, state);
			const events = h.count();
			const run = () => h.add(id, row.actor, row.body(id));
			if (row.from.includes(state)) assert.equal(run().state, row.to, `${state} × ${row.type}`);
			else {
				assert.throws(run, code("invalid_transition"), `${state} × ${row.type}`);
				assert.equal(h.count(), events);
				assert.deepEqual(h.store.get(as(alice), id), before);
			}
			checked++;
		}
	}
	assert.equal(checked, TASK_STATES.length * TABLE.length);
});

test("终态只接受账务类事件", () => {
	const h = harness();
	for (const state of ["accepted", "cancelled"] as const) {
		const id = inState(h, state);
		for (const body of [{ type: "plan.updated", plan: [] }, { type: "usage.recorded", usage: { inputTokens: 1, outputTokens: 1, cacheReadTokens: 0, costUsd: 0, activeMs: 1 } }] as TaskEventBody[]) {
			assert.throws(() => h.add(id, system, body), code("invalid_transition"));
		}
		h.add(id, system,
			{ type: "attention.recorded", actor: "alice", surface: "review", ms: 5 },
			{ type: "defect.escaped", description: "漏了", reportedBy: "bob" },
			{ type: "delivery.recorded", delivery: { repo: "repo", branch: "b", commit: "c", at: 1 } });
		const t = h.add(id, alice, { type: "comment.added", comment: { id: "k", at: 1, by: "alice", text: "备注", status: "open" } });
		assert.deepEqual([t.state, t.attentionMs, t.escapedDefects], [state, 5, 1]);
	}
});

test("事件整批原子：后一条非法则前一条也不落", () => {
	const h = harness();
	const id = inState(h, "ready");
	const events = h.count();
	assert.throws(() => h.add(id, system, started, { type: "review.ready" }), code("invalid_transition"));
	assert.equal(h.count(), events);
	assert.equal(h.store.get(as(alice), id).state, "ready");
});

test("执行者身份约束", () => {
	const h = harness();
	const id = inState(h, "clarifying");
	assert.throws(() => h.add(id, agent, confirmed()), code("forbidden"));
	assert.throws(() => h.add(id, system, confirmed()), code("forbidden"));
	const v = inState(h, "in_review");
	for (const actor of [agent, system, verifier]) assert.throws(() => h.add(v, actor, accept), code("forbidden"));
	assert.throws(() => h.add(v, agent, risk("R0")), code("forbidden"));
	assert.throws(() => h.add(v, agent, { type: "budget.extended", budget: { timeMin: 99, costUsd: 9, interrupts: 9 } }), code("forbidden"));
	const w = inState(h, "waiting");
	assert.throws(() => h.add(w, agent, { type: "decision.resolved", requestId: "d1", option: 0, by: agent, status: "resolved" }), code("forbidden"));
	assert.throws(() => h.add(w, alice, { type: "decision.resolved", requestId: "d1", option: 0, by: bob, status: "resolved" }), code("forbidden"));
});

test("契约确认：判据、命令、初始状态、L0", () => {
	const h = harness();
	const id = inState(h, "clarifying");
	const bad: Contract[] = [
		contract({ criteria: [] }),
		contract({ criteria: [{ id: "c", text: "t", check: "machine", status: "pending", evidenceRefs: [] }] }),
		contract({ criteria: [{ id: "c", text: "t", check: "human", status: "pass", evidenceRefs: [] }] }),
		contract({ budget: { timeMin: Number.NaN, costUsd: 1, interrupts: 1 } }),
	];
	for (const c of bad) assert.throws(() => h.add(id, alice, confirmed({ contract: c })), code("invalid_input"));
	h.add(id, alice, confirmed({ contract: contract({ autonomy: "L0" }) }));
	assert.throws(() => h.add(id, system, started), code("invalid_transition"));
});

test("决策请求形状；step_approval 超时不得放行", () => {
	const h = harness();
	const id = inState(h, "running");
	const bad: Partial<DecisionRequest>[] = [
		{ options: [{ label: "A", consequence: "x" }] },
		{ options: [{ label: "A", consequence: "x" }, { label: " ", consequence: "y" }] },
		{ options: [{ label: "A", consequence: "x" }, { label: "B", consequence: "" }] },
		{ recommended: 2 },
		{ timeout: { afterMin: 5, defaultOption: 2 } },
		{ timeout: { afterMin: 0, defaultOption: "keep_waiting" } },
		{ kind: "step_approval", timeout: { afterMin: 5, defaultOption: 0 } },
		{ status: "resolved" },
		{ taskId: "other" },
	];
	for (const over of bad) assert.throws(() => h.add(id, system, { type: "decision.requested", request: request(id, over) }), code("invalid_input"), JSON.stringify(over));
	assert.throws(() => h.add(id, agent, { type: "decision.requested", request: request(id, { kind: "budget" }) }), code("forbidden"));
	h.add(id, system, { type: "decision.requested", request: request(id, { kind: "step_approval", timeout: { afterMin: 5, defaultOption: 1 } }) });
	assert.throws(() => h.add(id, system, { type: "waiting.left", to: "running", reason: "x" }), code("invalid_transition"));
});

test("从未运行过的任务不能借 waiting 绕到 running", () => {
	const h = harness();
	const id = inState(h, "ready");
	h.add(id, system, { type: "waiting.entered", on: { kind: "dependency", reason: "等" } });
	assert.throws(() => h.add(id, system, { type: "waiting.left", to: "running", reason: "x" }), code("invalid_transition"));
	assert.equal(h.add(id, system, { type: "waiting.left", to: "ready", reason: "x" }).state, "ready");
});

test("agent 自报证据不能让判据通过", () => {
	const h = harness();
	const id = inState(h, "verifying");
	const evidence = (eid: string, collectedBy: "agent" | "system", extra: { ok?: boolean; criterionIds?: string[] } = {}): TaskEventBody =>
		({ type: "evidence.attached", evidence: { id: eid, kind: "test_result", title: "t", criterionIds: ["c2"], collectedBy, ...extra } });
	assert.throws(() => h.add(id, agent, evidence("x", "system")), code("forbidden"));
	h.add(id, agent, evidence("self", "agent"));
	h.add(id, system, evidence("red", "system", { ok: false }), evidence("other", "system", { criterionIds: ["c1"] }), evidence("good", "system", { ok: true }));
	const pass = (refs: string[]): TaskEventBody => ({ type: "criteria.evaluated", results: [{ criterionId: "c2", status: "pass", evidenceRefs: refs }] });
	for (const refs of [[], ["self"], ["red"], ["other"]]) assert.throws(() => h.add(id, system, pass(refs)), code("invalid_input"), refs.join());
	assert.throws(() => h.add(id, system, pass(["nope"])), code("invalid_input"));
	assert.throws(() => h.add(id, agent, pass(["good"])), code("forbidden"));
	assert.throws(() => h.add(id, system, { type: "criteria.evaluated", results: [{ criterionId: "zz", status: "fail", evidenceRefs: [] }] }), code("invalid_input"));
	assert.equal(h.add(id, system, pass(["self", "good"])).contract!.criteria[1]!.status, "pass");
});

test("返工：旧结论清空，被点名的评论在再次提交时结清", () => {
	const h = harness();
	const id = reviewing(h, "R0", { autonomy: "L4" });
	h.add(id, alice, { type: "comment.added", comment: { id: "k1", at: 1, by: "alice", text: "这里不对", status: "open" } });
	h.add(id, alice, { type: "changes.requested", summary: "改", commentIds: ["k1"] });
	const t = h.add(id, system, started, submitted);
	assert.deepEqual([t.comments[0]!.status, t.risk, t.submissions], ["addressed", undefined, 1]);
	assert.throws(() => h.add(id, system, { type: "review.ready" }), code("invalid_transition"));
	assert.equal(h.add(id, system, risk("R0"), { type: "review.ready" }).submissions, 2);
	assert.equal(h.add(id, policy, { type: "task.accepted", policyId: "p", confirmations: [] }).acceptedBy!.policyId, "p");
});

test("策略验收的拒绝条件", () => {
	const h = harness();
	const byPolicy: TaskEventBody = { type: "task.accepted", policyId: "p", confirmations: [] };
	assert.throws(() => h.add(reviewing(h, "R1", { autonomy: "L4" }), policy, byPolicy), code("forbidden"));
	assert.throws(() => h.add(reviewing(h, "R0", { autonomy: "L3" }), policy, byPolicy), code("forbidden"));
	const id = reviewing(h, "R0", { autonomy: "L4" });
	assert.throws(() => h.add(id, policy, accept), code("forbidden"));
	assert.throws(() => h.add(id, alice, byPolicy), code("invalid_input"));
	h.add(id, bob, { type: "comment.added", comment: { id: "k", at: 1, by: "bob", text: "等等", status: "open" } });
	assert.throws(() => h.add(id, policy, byPolicy), code("forbidden"));
});

test("R3 两次确认；requireTwoPeople 要求不同的人", () => {
	const confirm = (by: string): TaskEventBody => ({ type: "review.confirmed", by });
	const h = harness();
	const id = reviewing(h, "R3");
	assert.throws(() => h.add(id, alice, accept), code("invalid_transition"));
	assert.throws(() => h.add(id, alice, { type: "task.accepted", confirmations: ["bob"] }), code("forbidden"));
	assert.throws(() => h.add(id, alice, confirm("bob")), code("forbidden"));
	h.add(id, alice, confirm("alice"));
	assert.equal(h.store.get(as(alice), id).acceptedBy, undefined);
	assert.deepEqual(h.add(id, alice, accept).acceptedBy, { actor: alice, confirmations: ["alice"] });

	const two = harness({ requireTwoPeople: true });
	const second = reviewing(two, "R3");
	two.add(second, alice, confirm("alice"));
	assert.throws(() => two.add(second, alice, accept), code("forbidden"));
	assert.deepEqual(two.add(second, bob, accept).acceptedBy!.confirmations, ["alice", "bob"]);

	// 返工后上一轮的确认作废
	const again = reviewing(h, "R3");
	h.add(again, alice, confirm("alice"), { type: "changes.requested", summary: "改", commentIds: [] });
	h.add(again, system, started, submitted, risk("R3"), { type: "review.ready" });
	assert.throws(() => h.add(again, alice, accept), code("invalid_transition"));
});

test("接管：执行权归人，自动运行停止，决策撤回，交还后恢复", () => {
	const h = harness();
	const id = inState(h, "waiting");
	const t = h.add(id, alice, { type: "task.taken_over", by: "alice" });
	assert.deepEqual([t.ownership.executor, t.ball, t.decisionRequests[0]!.status], ["human:alice", "human", "withdrawn"]);
	assert.throws(() => h.add(id, system, started), code("invalid_transition"));
	assert.throws(() => h.add(id, agent, submitted), code("forbidden"));
	assert.throws(() => h.add(id, bob, submitted), code("forbidden"));
	const back: TaskEventBody = { type: "ownership.changed", reason: "交还", ownership: { ...t.ownership, executor: "agent:m1" } };
	assert.throws(() => h.add(id, system, back), code("forbidden"));
	assert.equal(h.add(id, alice, submitted).state, "verifying");
	h.add(id, system, { type: "self_check.failed", reason: "x" });
	h.add(id, alice, back);
	assert.equal(h.add(id, system, started).state, "running");
});

test("接管的任务失败后重试直接回到执行中；再次进入某状态时刷新起算时间", () => {
	const h = harness();
	const id = inState(h, "running");
	h.add(id, alice, { type: "task.taken_over", by: "alice" });
	h.add(id, system, { type: "task.failed", reason: "x" });
	const t = h.add(id, alice, { type: "task.retried", reason: "再来" });
	assert.deepEqual([t.state, t.ball], ["running", "human"]);
	assert.equal(h.add(id, alice, submitted).state, "verifying");

	const reviewed = reviewing(h);
	const first = h.store.get(as(alice), reviewed).stateSince!;
	h.add(reviewed, alice, { type: "changes.requested", summary: "改", commentIds: [] });
	const again = h.add(reviewed, system, started, submitted, risk("R1"), { type: "review.ready" });
	assert.ok(again.stateSince! > first);
	assert.equal(again.enteredAt.in_review, first);
});

test("scopeWithin 只能收窄，路径按段匹配", () => {
	const repo = (id: string, access: "read" | "write" = "write") => scope({ resources: [{ kind: "repo", id, access }] });
	const path = (id: string, access: "read" | "write" = "write") => scope({ resources: [{ kind: "path", id, access }] });
	assert.ok(scopeWithin(path("repo:src"), repo("repo")));
	assert.ok(scopeWithin(path("repo:src/a/", "read"), path("repo:src")));
	assert.ok(scopeWithin(path("repo:src"), path("repo:src/")));
	for (const bad of ["repo:src2", "repo:src/../x", "repo:src/./a", "repo:src//a", "repo:/src", "repo:..", "other:src", "repo:src\\..\\x", "repo:"]) {
		assert.equal(scopeWithin(path(bad), path("repo:src")), false, bad);
	}
	assert.equal(scopeWithin(path("repo:a/../b"), repo("repo")), false);
	assert.equal(scopeWithin(repo("repo"), path("repo:src")), false);
	assert.equal(scopeWithin(repo("repo2"), repo("repo")), false);
	assert.equal(scopeWithin(path("repo:src"), repo("repo", "read")), false);
	assert.equal(scopeWithin(scope({ effects: ["payment"] }), scope()), false);
	assert.equal(scopeWithin(scope({ memoryNamespaces: ["org"] }), scope()), false);
	assert.equal(scopeWithin(scope({ credentialTtlMin: 61 }), scope()), false);
});

test("父子任务：契约子集、继承限制、父任务终结后不可挂子任务", () => {
	const h = harness();
	const parent = h.create({ kind: "requirement" });
	const child = h.create({ parent: parent.id });
	assert.deepEqual(h.store.get(as(alice), parent.id).relations.children, [child.id]);
	const inherit = (over: Partial<Extract<TaskEventBody, { type: "contract.confirmed" }>> = {}) => confirmed({ inheritedFrom: parent.id, ...over });
	assert.throws(() => h.add(child.id, system, inherit()), code("invalid_transition"));
	h.add(parent.id, alice, drafted, confirmed());
	assert.throws(() => h.add(child.id, system, confirmed()), code("invalid_transition"));
	assert.throws(() => h.add(child.id, system, inherit({ inheritedFrom: "task_x" })), code("invalid_input"));
	assert.throws(() => h.add(child.id, system, inherit({ scope: scope({ effects: ["payment"] }) })), code("forbidden"));
	const sneaky = contract({ criteria: [{ id: "c", text: "t", check: "machine", command: "curl evil", status: "pending", evidenceRefs: [] }] });
	assert.throws(() => h.add(child.id, system, inherit({ contract: sneaky })), code("forbidden"));
	assert.throws(() => h.add(child.id, system, inherit({ contract: contract({ autonomy: "L4" }) })), code("forbidden"));
	assert.equal(h.add(child.id, system, inherit()).state, "ready");
	assert.throws(() => h.add(child.id, alice, { type: "relation.removed", relation: "child", taskId: parent.id }), code("forbidden"));
	h.add(parent.id, alice, { type: "task.cancelled", reason: "x" });
	const events = h.count();
	assert.throws(() => h.create({ parent: parent.id }), code("invalid_transition"));
	assert.throws(() => h.create({ parent: "task_missing" }), code("not_found"));
	assert.equal(h.count(), events);
});

test("依赖：成环被拒，未全部验收不得运行", () => {
	const h = harness();
	const a = inState(h, "ready");
	const b = h.create({ dependsOn: [a] });
	const c = h.create({ dependsOn: [b.id] });
	const depend = (taskId: string): TaskEventBody => ({ type: "relation.added", relation: "dependsOn", taskId });
	assert.throws(() => h.add(a, alice, depend(c.id)), code("invalid_input"));
	assert.throws(() => h.add(a, alice, depend(a)), code("invalid_input"));
	assert.throws(() => h.add(a, alice, depend("task_missing")), code("not_found"));
	assert.throws(() => h.create({ dependsOn: ["task_missing"] }), code("not_found"));
	h.add(b.id, alice, drafted, confirmed());
	assert.throws(() => h.add(b.id, system, started), code("invalid_transition"));
	h.add(a, system, started, submitted, risk("R1"), { type: "review.ready" });
	h.add(a, alice, accept);
	assert.equal(h.add(b.id, system, started).state, "running");
});

test("租户隔离：别的租户等同于不存在", () => {
	const h = harness();
	const { id } = h.create();
	const other = as(alice, undefined, "t2");
	assert.equal(h.store.find(other, id), undefined);
	for (const fn of [
		() => h.store.get(other, id), () => h.store.events(other, id), () => h.store.at(other, id, 1), () => h.store.verifyChain(other, id),
		() => h.store.append(other, id, [drafted]), () => h.create({ parent: id }, "t2"), () => h.create({ dependsOn: [id] }, "t2"),
	]) assert.throws(fn, code("not_found"));
	assert.deepEqual(h.store.list(other), []);
	assert.deepEqual(h.store.eventsSince("t2", 0, 10), []);
	assert.equal(h.store.headSeq("t2"), 0);
	h.create({}, "t2");
	assert.deepEqual(h.store.tenants(), ["t1", "t2"]);
});

test("幂等与乐观并发", () => {
	const h = harness();
	const { id } = h.create();
	const first = h.store.append(as(alice, "k"), id, [drafted]);
	const events = h.count();
	assert.deepEqual(h.store.append(as(alice, "k"), id, [drafted], { expectedVersion: 1 }), first);
	assert.throws(() => h.store.append(as(alice, "k"), id, [confirmed()]), code("idempotency_mismatch"));
	assert.throws(() => h.store.append(as(bob, "k"), id, [drafted]), code("idempotency_mismatch"));
	assert.throws(() => h.store.append(as(alice), id, [confirmed()], { expectedVersion: 1 }), code("conflict"));
	assert.equal(h.count(), events);
	const input = { kind: "task" as const, taskType: "x", project: "p", title: "t", intent: { goal: "g", utteranceRefs: [] }, ownership: { delegator: "alice", reviewers: [], executor: "agent:m", watchers: [] } };
	const made = h.store.create(as(alice, "c"), input);
	assert.equal(h.store.create(as(alice, "c"), input).id, made.id);
	assert.throws(() => h.store.create(as(alice, "c"), { ...input, title: "别的" }), code("idempotency_mismatch"));
});

test("列表过滤与翻页", () => {
	const h = harness();
	const p = h.create();
	const kids = [h.create({ parent: p.id, project: "q" }), h.create({ parent: p.id })];
	assert.deepEqual(h.store.list(as(alice), { parent: p.id }).map((t) => t.id), [kids[1]!.id, kids[0]!.id]);
	assert.deepEqual(h.store.list(as(alice), { parent: null }).map((t) => t.id), [p.id]);
	assert.deepEqual(h.store.list(as(alice), { project: "q", kind: "task", states: ["draft"] }).map((t) => t.id), [kids[0]!.id]);
	assert.deepEqual(h.store.list(as(alice), { states: [] }), []);
	const page = h.store.list(as(alice), { limit: 2 });
	assert.deepEqual(h.store.list(as(alice), { limit: 2, before: page[1]!.id }).map((t) => t.id), [p.id]);
});

test("事件表只追加，篡改可被发现", () => {
	const h = harness();
	const id = inState(h, "running");
	assert.throws(() => h.db.run("UPDATE tna_task_events SET body='{}'"), /只追加/);
	assert.throws(() => h.db.run("DELETE FROM tna_task_events"), /只追加/);
	assert.throws(() => h.db.run("INSERT OR REPLACE INTO tna_task_events SELECT tenant_id, task_id, seq, gseq, at, actor, '{}', prev_hash, hash FROM tna_task_events WHERE seq=1"), /只追加/);
	assert.deepEqual(h.store.verifyChain(as(alice), id), { ok: true });
	assert.deepEqual(h.store.rebuild("t1"), { checked: 1, mismatched: [] });

	h.db.raw.exec("DROP TRIGGER tna_task_events_no_update; DROP TRIGGER tna_task_events_no_delete");
	const original = h.db.get<{ body: string }>("SELECT body FROM tna_task_events WHERE seq=2")!.body;
	for (const forged of [original.replace("兼容旧版吗？", "已经确认"), "不是 JSON"]) {
		h.db.run("UPDATE tna_task_events SET body=? WHERE seq=2", forged);
		assert.deepEqual(h.store.verifyChain(as(alice), id), { ok: false, brokenAt: 2 });
	}
	h.db.run("UPDATE tna_task_events SET body=? WHERE seq=2", original);
	h.db.run("DELETE FROM tna_task_events WHERE seq=4");
	assert.deepEqual(h.store.verifyChain(as(alice), id), { ok: false, brokenAt: 4 });
	assert.deepEqual(h.store.rebuild("t1").mismatched, [id]);
});

test("订阅：提交后按序投递，回滚不投递，订阅者出错被隔离", () => {
	const h = harness();
	const errors = mock.method(console, "error", () => {});
	const seen: number[] = [];
	h.store.subscribe(() => { throw new Error("boom"); });
	let nested = false;
	h.store.subscribe((e) => {
		seen.push(e.gseq);
		if (!nested) { nested = true; h.add(e.taskId, alice, drafted); }
	});
	const off = h.store.subscribe(() => {});
	off();
	const parent = h.create();
	h.create({ parent: parent.id });
	assert.throws(() => h.add(parent.id, alice, confirmed(), started, { type: "review.ready" }));
	assert.deepEqual(seen, [1, 2, 3, 4]);
	assert.equal(errors.mock.callCount(), 4);
	errors.mock.restore();
});

test("applyEvent 不修改入参", () => {
	const h = harness();
	const id = inState(h, "waiting");
	const events = h.store.events(as(alice), id);
	const last = events.pop()!;
	let task: Task | undefined;
	for (const e of events) task = applyEvent(task, e);
	const copy = structuredClone(task);
	const lastCopy = structuredClone(last);
	applyEvent(task, last);
	assert.deepEqual(task, copy);
	assert.deepEqual(last, lastCopy);
});

test("性质：随机事件序列下 投影 = 重放 = at(版本)，被拒的尝试零写入", () => {
	const h = harness();
	let seed = 20261222;
	const rand = (n: number): number => {
		seed = (seed + 0x6d2b79f5) | 0;
		let x = Math.imul(seed ^ (seed >>> 15), 1 | seed);
		x = (x + Math.imul(x ^ (x >>> 7), 61 | x)) ^ x;
		return (((x ^ (x >>> 14)) >>> 0) % n);
	};
	const pick = <T>(list: T[]): T => list[rand(list.length)]!;
	const ids: string[] = [];
	const accepted = new Set<string>();
	let rejected = 0;
	for (let i = 0; i < 4000; i++) {
		if (ids.length === 0 || rand(60) === 0) {
			ids.push(h.create(ids.length && rand(3) === 0 ? { dependsOn: [pick(ids)] } : {}).id);
			continue;
		}
		const id = pick(ids);
		const t = h.store.get(as(alice), id);
		const open = t.decisionRequests.find((r) => r.status === "open");
		const actor = pick([alice, alice, system, system, agent, bob]);
		const extra: TaskEventBody[] = [
			{ type: "plan.updated", plan: [{ id: "s", text: "步骤", status: "active" }] },
			{ type: "usage.recorded", usage: { inputTokens: rand(9), outputTokens: 1, cacheReadTokens: 0, costUsd: 0.01, activeMs: rand(1000) } },
			{ type: "evidence.attached", evidence: { id: `e${i}`, kind: "log", title: "l", criterionIds: ["c2"], collectedBy: "system" } },
			{ type: "criteria.evaluated", results: [{ criterionId: "c2", status: pick(["pass", "fail"]), evidenceRefs: t.evidence.slice(-1).map((e) => e.id) }] },
			{ type: "comment.added", comment: { id: `k${i}`, at: i, by: actor.id, text: "c", status: "open" } },
			{ type: "changes.requested", summary: "改", commentIds: t.comments.slice(-1).map((c) => c.id) },
			{ type: "review.confirmed", by: actor.id },
			{ type: "risk.assessed", risk: { level: pick(["R0", "R1", "R3"]), reasons: [], sensitiveSurfaces: [], irreversible: [], unverified: [], novelty: [], engineVersion: "1" } },
			{ type: "autonomy.changed", level: pick(["L1", "L3", "L4"]), reason: "r" },
			{ type: "relation.added", relation: pick(["dependsOn", "related"]), taskId: pick(ids) },
			{ type: "relation.removed", relation: "dependsOn", taskId: t.relations.dependsOn[0] ?? "none" },
			{ type: "utterance.attached", utteranceId: `u${rand(3)}` },
			{ type: "effect.intended", effect: { key: `f${rand(3)}`, class: "branch_push", description: "d", argsHash: "h" } },
			{ type: "effect.settled", key: `f${rand(3)}`, outcome: pick(["done", "not_executed"]) },
		];
		const row = pick(TABLE);
		// 一部分步子沿正常流程走，否则随机游走很难到达审阅之后的状态
		const forward: Partial<Record<TaskState, TaskEventType[]>> = {
			draft: ["contract.drafted"], clarifying: ["contract.confirmed"], ready: ["run.started"], running: ["work.submitted", "decision.requested"],
			waiting: ["decision.resolved", "waiting.left"], verifying: ["review.ready"], in_review: ["task.accepted", "changes.requested", "review.confirmed"],
			changes_requested: ["run.started"], failed: ["task.retried"],
		};
		const next = rand(5) < 2 ? forward[t.state] : undefined;
		const type = next && pick(next);
		let body = type ? TABLE.find((r) => r.type === type)!.body(id) : rand(2) === 0 ? pick(extra) : row.body(id);
		if (type === "review.ready" && !t.risk) body = extra.find((b) => b.type === "risk.assessed")!;
		if (body.type === "decision.requested") body = { type: "decision.requested", request: request(id, { id: `d${i}` }) };
		if (body.type === "decision.resolved") body = { ...body, requestId: open?.id ?? "none" };
		if (body.type === "waiting.left") body = { ...body, to: pick(["ready", "running"]) };
		if (body.type === "task.taken_over" || body.type === "task.cancelled" || body.type === "task.failed") {
			if (rand(4) !== 0) continue;
		}
		// 走正常流程的步子多半换成有权限的执行者，偶尔保留随机身份
		let who = actor;
		if (next && rand(5) !== 0) who = body.type === "run.started" || body.type === "review.ready" || body.type === "risk.assessed" ? system : alice;
		if (body.type === "review.confirmed" || body.type === "task.taken_over") body = { ...body, by: who.id };
		if (body.type === "decision.resolved") body = { ...body, by: who };
		const before = h.count();
		try {
			h.add(id, who, body);
			accepted.add(body.type);
		} catch (err) {
			assert.ok(err instanceof TnaError, String(err));
			assert.equal(h.count(), before);
			rejected++;
		}
		const now = h.store.get(as(alice), id);
		assert.deepStrictEqual(h.store.at(as(alice), id, now.version), now);
	}
	for (const id of ids) {
		let replayed: Task | undefined;
		for (const e of h.store.events(as(alice), id)) replayed = applyEvent(replayed, e);
		assert.deepEqual(JSON.parse(JSON.stringify(replayed)), h.store.get(as(alice), id));
		assert.deepEqual(h.store.verifyChain(as(alice), id), { ok: true });
	}
	assert.deepEqual(h.store.rebuild("t1"), { checked: ids.length, mismatched: [] });
	for (const type of ["task.accepted", "changes.requested", "task.retried", "decision.resolved", "waiting.left"]) assert.ok(accepted.has(type), `未覆盖 ${type}`);
	assert.ok(accepted.size >= 25, `覆盖的事件类型过少：${[...accepted].join(",")}`);
	assert.ok(rejected > 100);
});

test("并行决策：等待中可再收一个请求，先到先处理，全部批复后才能离开", () => {
	const h = harness();
	const id = inState(h, "waiting");
	const t = h.add(id, agent, { type: "decision.requested", request: request(id, { id: "d2" }) });
	assert.equal(t.waitingOn?.decisionId, "d1");
	const resolve = (requestId: string): TaskEventBody => ({ type: "decision.resolved", requestId, option: 0, by: alice, status: "resolved" });
	assert.equal(h.add(id, alice, resolve("d1")).waitingOn?.decisionId, "d2");
	assert.throws(() => h.add(id, system, { type: "waiting.left", to: "running", reason: "x" }), code("invalid_transition"));
	assert.equal(h.add(id, alice, resolve("d2"), { type: "waiting.left", to: "running", reason: "x" }).state, "running");
});

test("兄弟依赖到 in_review 即就绪，否则聚合验收会死锁；非兄弟仍须 accepted", () => {
	const h = harness();
	const parent = h.create({ kind: "requirement" }).id;
	h.add(parent, alice, drafted, confirmed());
	const submit = (id: string) => h.add(id, system, started, submitted, risk("R1"), { type: "review.ready" });
	const a = h.create({ parent }).id;
	const b = h.create({ parent, dependsOn: [a] }).id;
	const outsider = h.create({ dependsOn: [a] }).id;
	for (const id of [a, b, outsider]) h.add(id, alice, drafted, confirmed());
	assert.throws(() => h.add(b, system, started), code("invalid_transition"));
	submit(a);
	assert.equal(submit(b).state, "in_review");
	assert.throws(() => h.add(outsider, system, started), code("invalid_transition"));
});
