import assert from "node:assert/strict";
import { test } from "node:test";
import { TnaError } from "../src/tna/db.ts";
import type { Task } from "../src/tna/types.ts";
import { buildCard, checkInspection, groupBatch, groupHomogeneous } from "../src/tna/review/card.ts";
import { baselineInput } from "../src/tna/review/evaluate.ts";
import { buildInbox, type InboxInput } from "../src/tna/review/inbox.ts";
import { assessRisk } from "../src/tna/review/risk.ts";

function reviewed(id: string, mutate: (t: Task) => void = () => {}): Task {
	const i = baselineInput([], [{ path: "src/a.ts", added: ["const a = 1;"] }]);
	const t = i.task;
	t.id = id;
	t.title = id;
	t.verifier = i.verifier!;
	mutate(t);
	t.risk = assessRisk(i);
	return t;
}

test("全部通过时直接可接受", () => {
	const card = buildCard({ task: reviewed("t1") });
	assert.equal(card.verdictLine, "验收标准 1/1 条已证明，没有未检查的项");
	assert.deepEqual(card.mustInspect, []);
	assert.deepEqual(card.actions, ["accept", "request_changes", "take_over", "reject"]);
	assert.equal(card.confirmations.required, 1);
	checkInspection(card, []);
});

test("失败、未验证、验证器不可用时结论行不得出现肯定表述", () => {
	const variants: ((t: Task) => void)[] = [
		(t) => { t.contract!.criteria[0]!.status = "fail"; },
		(t) => { t.contract!.criteria[0]!.status = "needs_judgment"; },
		(t) => { delete t.verifier; },
		(t) => { t.verifier!.conclusion = "unavailable"; },
		(t) => { t.verifier!.findings = [{ severity: "blocker", text: "x" }]; },
		(t) => { t.agentNotes = { tradeoffs: [], rejectedOptions: [], uncertainties: [] }; },
		(t) => { t.contract!.criteria = []; },
	];
	for (const v of variants) assert.doesNotMatch(buildCard({ task: reviewed("t", v) }).verdictLine, /全部通过|没有未检查的项/);
	const noRisk = reviewed("t");
	delete noRisk.risk;
	const card = buildCard({ task: noRisk });
	assert.equal(card.risk, "R3");
	assert.doesNotMatch(card.verdictLine, /全部通过|没有未检查的项/);
});

test("敏感面：通过但需要判断，且必须展开后才能接受", () => {
	const task = reviewed("t1");
	task.risk = { ...task.risk!, level: "R2", sensitiveSurfaces: ["鉴权"] };
	const card = buildCard({ task });
	assert.equal(card.verdictLine, "验收标准 1/1 条已证明，1 处需要你判断");
	assert.deepEqual(card.mustInspect, ["risk"]);
	assert.throws(() => checkInspection(card, ["criteria"]), (e: TnaError) => e.code === "forbidden" && e.message.includes("risk"));
	checkInspection(card, ["risk"]);
	assert.deepEqual(buildCard({ task: reviewed("t2"), reviewDepthBump: 1, paceWarning: "慢一点" }).mustInspect, ["criteria", "changes"]);
});

test("R3 需要两次确认；双人要求下同一人只算一次", () => {
	const task = reviewed("t1", (t) => { t.scope!.effects.push("prod_deploy"); });
	assert.equal(buildCard({ task }).confirmations.required, 2);
	assert.deepEqual(buildCard({ task }).confirmations.by, []);
	task.reviewConfirmations = ["u1", "u1"];
	assert.deepEqual(buildCard({ task }).confirmations.by, ["u1", "u1"]);
	assert.deepEqual(buildCard({ task, requireTwoPeople: true }).confirmations.by, ["u1"]);
	task.state = "accepted";
	task.acceptedBy = { actor: { kind: "human", id: "u2" }, confirmations: ["u2"] };
	assert.deepEqual(buildCard({ task }).confirmations.by, ["u2"]);
});

const group = (intent: string, file: string, summary = "改") => ({ intent, summary, artifactRefs: [], files: [file] });

test("父任务：共性合并、逐个差异、子任务失败不被掩盖", () => {
	const parent = reviewed("p", (t) => { t.kind = "requirement"; t.contract!.criteria[0]!.status = "pending"; });
	delete parent.risk;
	delete parent.verifier;
	const a = reviewed("a", (t) => { t.changeGroups = [group("加超时", "a.ts"), group("改文案", "b.ts")]; });
	const b = reviewed("b", (t) => { t.changeGroups = [group("加超时。", "c.ts")]; });
	const ok = buildCard({ task: parent, children: [a, b] });
	assert.equal(ok.criteria[0]!.status, "pass");
	assert.equal(ok.risk, "R0");
	assert.equal(ok.verdictLine, "改动：加超时。验收标准 1/1 条已证明，没有未检查的项");
	assert.deepEqual(ok.batch!.commonGroups.map((g) => g.files), [["a.ts", "c.ts"]]);
	assert.equal(ok.batch!.perTaskDiffs.a!.length, 1);
	assert.deepEqual(ok.batch!.perTaskDiffs.b, []);

	const bad = reviewed("c", (t) => { t.contract!.criteria[0]!.status = "fail"; });
	// 没通过的标准只在标准区块说；这里另给一个真正没检查到的缺口
	bad.risk!.unverified.push("依赖升级后的行为没有测试覆盖");
	const card = buildCard({ task: parent, children: [a, bad] });
	assert.equal(card.risk, "R2");
	assert.equal(card.criteria[0]!.status, "fail");
	assert.match(card.verdictLine, /未通过/);
	assert.ok(card.unverified.some((u) => /（仓库：[^）]+）$/.test(u)), JSON.stringify(card.unverified));
	assert.ok(card.mustInspect.includes("criteria"));
});

test("异质子任务没有共性；同质独立任务建议批量", () => {
	assert.deepEqual(groupBatch([reviewed("a", (t) => { t.changeGroups = [group("加缓存", "a")]; }), reviewed("b", (t) => { t.changeGroups = [group("删日志", "b")]; })]).commonGroups, []);
	const goal = (id: string, text: string) => reviewed(id, (t) => { t.intent.goal = text; });
	const groups = groupHomogeneous([goal("a", "升级订单服务的日志库到 v2"), goal("b", "升级支付服务的日志库到 v3"), goal("c", "给首页加深色模式")]);
	assert.deepEqual(groups, [{ taskType: "bug-fix", project: "p", taskIds: ["a", "b"] }]);
});

const inbox = (tasks: Task[], more: Partial<InboxInput> = {}) =>
	buildInbox({ tasks, blocking: () => 0, actor: "u1", now: 1000, interruptLimit: 100, interruptsToday: 0, notices: [], ...more });
const request = (taskId: string, kind: "choice" | "budget" = "choice") => ({
	id: `d-${taskId}`, taskId, kind, question: "选哪个", options: [{ label: "a", consequence: "" }, { label: "b", consequence: "" }],
	recommended: 0, timeout: { afterMin: 1, defaultOption: "keep_waiting" as const }, createdAt: 10, status: "open" as const,
});

test("分类、归属、父子聚合与通知", () => {
	const parent = reviewed("p", (t) => { t.relations.children = ["k1", "k2"]; });
	const k1 = reviewed("k1", (t) => { t.relations.parent = "p"; });
	const k2 = reviewed("k2", (t) => { t.relations.parent = "p"; t.state = "waiting"; t.decisionRequests = [request("k2")]; });
	const k3 = reviewed("k3", (t) => { t.relations.parent = "p"; t.state = "failed"; t.failure = { reason: "崩了", at: 5 }; });
	const clar = reviewed("c", (t) => { t.state = "clarifying"; });
	const budget = reviewed("b", (t) => { t.state = "waiting"; t.decisionRequests = [request("b", "budget")]; });
	const other = reviewed("o", (t) => { t.ownership = { ...t.ownership, delegator: "x", reviewers: [] }; });
	const { items } = inbox([parent, k1, k2, k3, clar, budget, other], { notices: [
		{ id: "n1", taskId: "p", kind: "spot_check", ask: "抽查", since: 1 },
		{ id: "n2", taskId: "p", kind: "superseded", ask: "记忆被取代", since: 1, to: "someone" },
	] });
	assert.deepEqual(items.map((i) => `${i.category}:${i.taskId}`).sort(), ["decision:c", "decision:k2", "exception:b", "exception:k3", "notice:p", "review:p"]);
});

test("没有决策单的等人任务、契约待确认的子任务都不能静默停着", () => {
	const parent = reviewed("p", (t) => { t.state = "running"; t.relations.children = ["k1", "k2"]; });
	const k1 = reviewed("k1", (t) => { t.relations.parent = "p"; t.state = "clarifying"; });
	const k2 = reviewed("k2", (t) => { t.relations.parent = "p"; t.state = "waiting"; t.waitingOn = { kind: "human", reason: "缺少测试账号" }; });
	const dep = reviewed("d", (t) => { t.state = "waiting"; t.waitingOn = { kind: "dependency", reason: "等上游" }; });
	const { items } = inbox([parent, k1, k2, dep], {});
	assert.deepEqual(items.map((i) => `${i.category}:${i.taskId}`).sort(), ["decision:k1", "exception:k2"]);
	assert.match(items.find((i) => i.taskId === "k2")!.ask, /缺少测试账号/);
});

test("等待时长从最近一次进入当前状态算起", () => {
	const t = reviewed("r", (x) => { x.enteredAt = { in_review: 10 }; x.stateSince = 900; });
	assert.equal(inbox([t]).items[0]!.since, 900);
});

test("排序、摘要与打断上限", () => {
	const r0 = reviewed("a");
	const r3 = reviewed("z", (t) => { t.scope!.effects.push("payment"); });
	const dec = reviewed("m", (t) => { t.state = "waiting"; t.decisionRequests = [request("m")]; });
	const { items, digest } = inbox([r0, r3, dec], { blocking: (id) => (id === "m" ? 3 : 0), interruptLimit: 2, interruptsToday: 2 });
	assert.deepEqual(items.map((i) => i.taskId), ["z", "m"]);
	assert.ok(items.every((i) => !i.digestible));
	assert.deepEqual(digest.map((i) => i.taskId), ["a"]);
	const tie = inbox([reviewed("b"), reviewed("a")]).items.map((i) => i.taskId);
	assert.deepEqual(tie, ["a", "b"]);
});

test("两千个任务在 200ms 内", () => {
	const base = reviewed("x");
	const tasks = Array.from({ length: 2000 }, (_, n) => ({ ...base, id: `t${n}`, relations: { children: [], dependsOn: [], related: [], ...(n % 3 ? { parent: `t${n - (n % 3)}` } : {}) } }));
	const started = performance.now();
	const { items } = inbox(tasks, { interruptLimit: 5000 });
	assert.ok(performance.now() - started < 200);
	assert.equal(items.length, 667);
});

test("审阅卡列出不可逆操作类别，父任务取子任务的并集", () => {
	const parent = reviewed("p");
	const child = (id: string, irreversible: ("data_delete" | "payment")[]) => {
		const t = reviewed(id);
		t.risk = { ...t.risk!, irreversible };
		return t;
	};
	assert.deepEqual(buildCard({ task: parent }).irreversible, []);
	assert.deepEqual(buildCard({ task: parent, children: [child("a", ["data_delete"]), child("b", ["payment", "data_delete"])] }).irreversible, ["data_delete", "payment"]);
});
