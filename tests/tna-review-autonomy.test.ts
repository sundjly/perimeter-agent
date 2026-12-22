import assert from "node:assert/strict";
import { test } from "node:test";
import { TnaDb, TnaError } from "../src/tna/db.ts";
import type { Actor, Ctx, Task } from "../src/tna/types.ts";
import { AutonomyService, isSampled } from "../src/tna/review/autonomy.ts";
import { buildCard } from "../src/tna/review/card.ts";
import { baselineInput } from "../src/tna/review/evaluate.ts";
import { PaceMonitor } from "../src/tna/review/pace.ts";
import { assessRisk } from "../src/tna/review/risk.ts";

const ctx = (kind: Actor["kind"] = "human", id = "u1", tenantId = "t1"): Ctx => ({ tenantId, actor: { kind, id } });
const system = ctx("system", "sys");
const unit = { taskType: "bug-fix", repo: "app" };
const forbidden = (fn: () => unknown) => assert.throws(fn, (e: TnaError) => e.code === "forbidden");

function setup() {
	const db = new TnaDb(":memory:");
	return { db, svc: new AutonomyService(db) };
}
function ready(id = "task_ok"): { task: Task; card: ReturnType<typeof buildCard> } {
	const input = baselineInput([], [{ path: "src/a.ts", added: ["x"] }]);
	const task = input.task;
	Object.assign(task, { id, tenantId: "t1", verifier: input.verifier, risk: assessRisk(input) });
	return { task, card: buildCard({ task }) };
}
const accept = (svc: AutonomyService, from: number, to: number, outcome: "accepted_as_is" | "rejected" = "accepted_as_is") => {
	const made = [];
	for (let i = from; i < to; i++) {
		const r = svc.recordOutcome(system, { ...unit, taskId: `k${i}`, outcome, by: "u1" });
		if (r.proposal) made.push(r.proposal);
	}
	return made;
};

test("agent、验证器、系统、策略都不能自授权或确认提议", () => {
	const { svc } = setup();
	for (const kind of ["agent", "verifier", "system", "policy"] as const) {
		forbidden(() => svc.grant(ctx(kind), { ...unit, level: "L4", sampleRate: 0 }));
	}
	const [p] = accept(svc, 0, 20);
	for (const kind of ["agent", "verifier", "system", "policy"] as const) {
		forbidden(() => svc.confirm(ctx(kind), p!.id));
		forbidden(() => svc.dismiss(ctx(kind), p!.id));
	}
	for (const kind of ["agent", "verifier", "policy"] as const) {
		forbidden(() => svc.downgrade(ctx(kind), unit, "x"));
		forbidden(() => svc.rollback(ctx(kind), { by: "all", reason: "x" }));
		forbidden(() => svc.recordOutcome(ctx(kind), { ...unit, taskId: "z", outcome: "accepted_as_is", by: "u" }));
	}
	forbidden(() => svc.grant(ctx("human", " "), { ...unit, level: "L4", sampleRate: 0 }));
	assert.deepEqual(svc.listGrants(ctx()), []);
	assert.throws(() => new AutonomyService(new TnaDb(":memory:"), { defaultMax: "L4" }));
});

test("有效级别：默认封顶 L3，精确单元优先，降级后不被通配复活", () => {
	const { svc } = setup();
	const eff = (repo = "app") => svc.effective(ctx(), "bug-fix", repo, "L4");
	assert.equal(eff(), "L3");
	assert.equal(svc.effective(ctx(), "bug-fix", "app", "L1"), "L1");
	svc.grant(ctx(), { taskType: "bug-fix", repo: "*", level: "L4", sampleRate: 0 });
	assert.equal(eff(), "L4");
	svc.downgrade(system, unit, "抽检失败");
	assert.equal(eff(), "L3");
	svc.grant(ctx(), { taskType: "bug-fix", repo: "*", level: "L4", sampleRate: 0 });
	assert.equal(eff(), "L3");
	assert.equal(eff("lib"), "L4");
	svc.grant(ctx(), { ...unit, level: "L2", sampleRate: 0 });
	assert.equal(eff(), "L2");
	assert.deepEqual(svc.history(ctx(), unit).map((h) => [h.action, h.status]), [["downgrade", "downgraded"], ["grant", "active"]]);
});

test("回滚：单元、确认人、全局；历史只追加", () => {
	const { db, svc } = setup();
	const eff = (repo: string) => svc.effective(ctx(), "bug-fix", repo, "L4");
	svc.grant(ctx("human", "a"), { taskType: "bug-fix", repo: "*", level: "L4", sampleRate: 0 });
	svc.rollback(ctx(), { by: "unit", ...unit, reason: "停" });
	assert.equal(eff("app"), "L3");
	assert.equal(eff("lib"), "L4");
	svc.grant(ctx("human", "b"), { taskType: "bug-fix", repo: "r2", level: "L4", sampleRate: 0 });
	assert.equal(svc.rollback(ctx(), { by: "confirmer", confirmer: "a", reason: "离职" }).length, 1);
	assert.equal(eff("lib"), "L3");
	assert.equal(eff("r2"), "L4");
	svc.rollback(system, { by: "all", reason: "事故" });
	assert.equal(eff("r2"), "L3");
	assert.throws(() => db.run("DELETE FROM review_grant_history"), /只追加/);
});

test("连续 20 次原样接受只提议一次，且从不自行授权", () => {
	const { svc } = setup();
	assert.equal(accept(svc, 0, 19).length, 0);
	assert.equal(accept(svc, 0, 19).length, 0, "重复记录不能凑数");
	const made = accept(svc, 19, 45);
	assert.equal(made.length, 1);
	assert.equal(made[0]!.kind, "auto_accept");
	assert.equal(made[0]!.evidenceTaskIds.length, 20);
	assert.deepEqual(svc.listGrants(ctx()), []);
	svc.dismiss(ctx(), made[0]!.id);
	assert.equal(accept(svc, 45, 64).length, 0);
	const again = accept(svc, 64, 65);
	assert.equal(again.length, 1);
	svc.confirm(ctx(), again[0]!.id);
	assert.equal(svc.effective(ctx(), "bug-fix", "app", "L4"), "L4");
	assert.throws(() => svc.confirm(ctx(), again[0]!.id), (e: TnaError) => e.code === "conflict");
});

test("拒绝与降级清零连续次数；抽检失败和逃逸缺陷立即降级", () => {
	const { svc } = setup();
	accept(svc, 0, 19);
	accept(svc, 19, 20, "rejected");
	assert.equal(accept(svc, 20, 39).length, 0);
	svc.downgrade(system, unit, "埋点未检出");
	assert.equal(accept(svc, 39, 58).length, 0);
	assert.equal(accept(svc, 58, 59).length, 1);
	for (const [n, outcome] of (["spot_check_fail", "escaped"] as const).entries()) {
		svc.grant(ctx(), { ...unit, level: "L4", sampleRate: 0 });
		assert.equal(svc.recordOutcome(system, { ...unit, taskId: `bad${n}`, outcome, by: "u1" }).downgraded, true);
		assert.equal(svc.effective(ctx(), "bug-fix", "app", "L4"), "L3");
	}
});

test("降级后旧的 L4 提议作废；同一任务的第二个逃逸缺陷照样降级", () => {
	const { svc } = setup();
	const [proposal] = accept(svc, 0, 20);
	const escaped = () => svc.recordOutcome(system, { ...unit, taskId: "bad", outcome: "escaped", by: "u1" }).downgraded;
	assert.equal(escaped(), true);
	assert.equal(svc.listProposals(ctx(), "open").length, 0);
	assert.throws(() => svc.confirm(ctx(), proposal!.id), (e: TnaError) => e.code === "conflict");
	svc.grant(ctx(), { ...unit, level: "L4", sampleRate: 0 });
	assert.equal(escaped(), true);
	assert.equal(svc.effective(ctx(), "bug-fix", "app", "L4"), "L3");
});

test("自动验收的每一项前提缺一不可", () => {
	const { svc } = setup();
	const { task, card } = ready();
	assert.equal(svc.decideAutoAccept(system, task, card).accept, false);
	const grant = svc.grant(ctx(), { ...unit, level: "L4", sampleRate: 0 });
	assert.deepEqual(svc.decideAutoAccept(system, task, card), { accept: true, policyId: grant.id, sampled: false, reason: "R0 且已授权 L4" });
	const breakers: ((t: Task, c: typeof card) => void)[] = [
		(_t, c) => { c.risk = "R1"; },
		(t) => { t.risk!.level = "R1"; },
		(_t, c) => { c.unverified = ["x"]; },
		(_t, c) => { c.criteria[0]!.status = "fail"; },
		(_t, c) => { c.criteria = []; },
		(_t, c) => { delete c.verifier; },
		(t) => { t.verifier!.conclusion = "mixed"; },
		(t) => { t.risk!.irreversible = ["payment"]; },
		(t) => { t.scope!.effects.push("prod_deploy"); },
		(t) => { t.scope!.resources.push({ kind: "path", id: "lib:src", access: "write" }); },
		(t) => { t.contract!.autonomy = "L3"; },
		(t) => { t.state = "running"; },
		(t) => { t.tenantId = "t2"; },
	];
	for (const b of breakers) {
		const copy = structuredClone({ task, card });
		b(copy.task, copy.card);
		assert.equal(svc.decideAutoAccept(system, copy.task, copy.card).accept, false, b.toString());
	}
	assert.equal(svc.decideAutoAccept(ctx("system", "s", "t2"), task, card).accept, false);
	svc.grant(ctx(), { ...unit, level: "L4", sampleRate: 1 });
	const sampled = svc.decideAutoAccept(system, task, card);
	assert.equal(sampled.accept, false);
	assert.equal(sampled.sampled, true);
});

test("抽样确定且比例大致正确", () => {
	const ids = Array.from({ length: 4000 }, (_, i) => `task_${i}`);
	const hit = ids.filter((id) => isSampled("s1", id, 0.1));
	assert.deepEqual(hit, ids.filter((id) => isSampled("s1", id, 0.1)));
	assert.ok(hit.length > 320 && hit.length < 480);
	assert.notDeepEqual(hit, ids.filter((id) => isSampled("s2", id, 0.1)), "不知道种子就算不出抽检名单");
	assert.equal(ids.some((id) => isSampled("s1", id, 0)), false);
	assert.equal(ids.every((id) => isSampled("s1", id, 1)), true);
});

test("同类修改连续三次提议默认判据，确认后生效", () => {
	const { svc } = setup();
	const say = (taskId: string, text: string) => svc.recordChangeTheme(system, { ...unit, taskId, text });
	say("a", "请补充单元测试");
	say("b", "补充单元测试！");
	accept(svc, 0, 1);
	assert.equal(say("c", "补充单元测试"), undefined, "中间有原样接受就不连续");
	say("d", "改一下命名");
	say("e", "补充单元测试");
	say("f", "补充单元测试");
	const p = say("g", "麻烦补充单元测试")!;
	assert.equal(p.kind, "default_criterion");
	assert.deepEqual(p.evidenceTaskIds, ["e", "f", "g"]);
	assert.equal(say("h", "补充单元测试"), undefined);
	assert.deepEqual(svc.defaultCriteria(ctx(), "bug-fix", "app"), []);
	svc.confirm(ctx(), p.id);
	const [c] = svc.defaultCriteria(ctx(), "bug-fix", "app");
	assert.equal(c!.check, "human");
	assert.equal(c!.repo, "app");
});

test("驳回默认判据后需要三个新任务", () => {
	const { svc } = setup();
	const say = (taskId: string) => svc.recordChangeTheme(system, { ...unit, taskId, text: "加注释" });
	say("a"); say("b");
	svc.dismiss(ctx(), say("c")!.id);
	assert.equal(say("d"), undefined);
	assert.equal(say("e"), undefined);
	assert.ok(say("f"));
});

test("租户隔离", () => {
	const { svc } = setup();
	const other = ctx("human", "u9", "t2");
	svc.grant(ctx(), { ...unit, level: "L4", sampleRate: 0 });
	const p = svc.propose(system, { kind: "memory", ...unit, evidenceTaskIds: [], summary: "s", payload: {} });
	assert.equal(svc.effective(other, "bug-fix", "app", "L4"), "L3");
	assert.deepEqual([svc.listGrants(other), svc.listProposals(other), svc.history(other, unit)], [[], [], []]);
	assert.throws(() => svc.confirm(other, p.id), (e: TnaError) => e.code === "not_found");
	svc.rollback(other, { by: "all", reason: "x" });
	assert.equal(svc.effective(ctx(), "bug-fix", "app", "L4"), "L4");
});

test("节奏检测与深度提档；个人检出率只有本人可见", () => {
	const db = new TnaDb(":memory:");
	const pace = new PaceMonitor(db);
	const rec = (n: number, ms: number, action: "accept" | "reject" = "accept") => {
		for (let i = 0; i < n; i++) pace.record(ctx(), { taskId: `t${i}`, risk: "R1", action, attentionMs: ms });
	};
	rec(19, 1000);
	assert.equal(pace.assess(ctx(), "u1").depthBump, 0);
	rec(1, 1000);
	assert.equal(pace.assess(ctx(), "u1").depthBump, 1);
	assert.ok(pace.assess(system, "u1").warning);
	assert.equal(pace.assess(system, "u2").depthBump, 0);
	assert.equal(pace.assess(ctx("human", "u1", "t2"), "u1").depthBump, 0);
	forbidden(() => pace.assess(ctx("human", "boss"), "u1"));
	rec(2, 1000, "reject");
	assert.equal(pace.assess(ctx(), "u1").depthBump, 0);
	rec(20, 25_000);
	assert.equal(pace.assess(ctx(), "u1").depthBump, 0);
	forbidden(() => pace.record(system, { taskId: "x", risk: "R1", action: "accept", attentionMs: 1 }));

	forbidden(() => pace.plantOutcome(ctx(), { taskId: "s", reviewer: "u1", detected: true }));
	pace.plantOutcome(system, { taskId: "s1", reviewer: "u1", detected: true });
	pace.plantOutcome(system, { taskId: "s2", reviewer: "u1", detected: false });
	pace.plantOutcome(system, { taskId: "s2", reviewer: "u1", detected: true });
	pace.plantOutcome(system, { taskId: "s1", reviewer: "verifier", detected: false });
	assert.deepEqual(pace.detectionRate(ctx(), "u1"), { total: 2, detected: 1, rate: 0.5 });
	assert.equal(pace.detectionRate(system, "verifier").rate, 0);
	forbidden(() => pace.detectionRate(system, "u1"));
	forbidden(() => pace.detectionRate(ctx("human", "boss"), "u1"));
	forbidden(() => pace.detectionRate(ctx("agent", "u1"), "u1"));
	assert.equal(pace.detectionRate(ctx("human", "u1", "t2"), "u1").total, 0);
});
