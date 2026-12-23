import assert from "node:assert/strict";
import { describe, test } from "node:test";
import { computeMetrics, type MetricItem } from "../src/tna/api/metrics.ts";
import { adoption, missedIrreversible } from "../src/tna/api/metrics/signals.ts";
import { TnaDb } from "../src/tna/db.ts";
import { AdminAudit } from "../src/tna/enterprise/audit.ts";
import { type Baseline, type BaselineRecord, BaselineStore, calibratePoints, parseBaseline, summarizeBaseline } from "../src/tna/enterprise/baseline.ts";
import { billCsv, BudgetAlerts, computeBill } from "../src/tna/enterprise/billing.ts";
import { parseCsv, toCsv } from "../src/tna/enterprise/csv.ts";
import { monthRange, sampleOf, SizeReviews } from "../src/tna/enterprise/sizing.ts";
import type { Ctx, Task, TaskEvent, TaskEventBody } from "../src/tna/types.ts";

const HOUR = 3_600_000;
const DAY = 24 * HOUR;
const ALICE: Ctx = { tenantId: "t", actor: { kind: "human", id: "alice" } };

function task(id: string, patch: Partial<Task> & { releasedAt?: number } = {}): Task {
	return {
		tenantId: "t", id, kind: "requirement", size: "M", taskType: "x", project: "p", title: id, intent: { goal: id, utteranceRefs: [] }, state: "accepted",
		relations: { children: [], dependsOn: [], related: [] }, ownership: { delegator: "a", reviewers: [], executor: "agent:m", watchers: [] },
		usage: { inputTokens: 0, outputTokens: 0, cacheReadTokens: 0, costUsd: 0, activeMs: 0 }, submissions: 1, escapedDefects: 0, createdAt: 0, enteredAt: { accepted: DAY }, ...patch,
	} as Task;
}
let gseq = 0;
const event = (taskId: string, at: number, body: unknown, kind: "human" | "system" | "policy" = "system", id = "x"): TaskEvent =>
	({ tenantId: "t", taskId, seq: ++gseq, gseq, at, actor: { kind, id }, body: body as TaskEventBody, prevHash: "", hash: "" });
const attention = (id: string, at: number, ms: number) => event(id, at, { type: "attention.recorded", actor: "a", surface: "review", ms }, "human");
const byId = (items: MetricItem[]) => Object.fromEntries(items.map((i) => [i.id, i])) as Record<string, MetricItem>;
const triple = (i: MetricItem) => [i.numerator, i.denominator, i.value];

const HEAD = "id,proposed_at,released_at,size,escaped_defects,hours_dev,hours_pm";

describe("基线校准", () => {
	test("CSV：带引号的字段、角色工时；按规模档算出每点工时、周期中位数与逃逸率", () => {
		const records = parseBaseline("csv", `\uFEFF${HEAD}\r\n"需求,甲",2025-01-01,2025-01-11,S,0,10,2\r\nB,2025-01-01,2025-01-21,s,1,20,4\r\nC,2025-01-01T00:00:00+08:00,2025-02-01T00:00:00+08:00,M,0,30,\r\n`);
		assert.equal(records[0]!.id, "需求,甲");
		assert.deepEqual(records[2]!.hours, { dev: 30, pm: 0 });
		const [all, s, m, l] = summarizeBaseline(records);
		assert.deepEqual([all!.samples, all!.points, all!.hours, all!.voah], [3, 5, 66, 5 / 66]);
		assert.deepEqual([s!.hoursPerPoint, s!.cycleMs, s!.escapedRate], [18, 15 * DAY, 0.5]);
		assert.equal(m!.hoursPerPoint, 10);
		assert.deepEqual([l!.samples, l!.voah, l!.cycleMs, l!.escapedRate], [0, null, null, null]);
	});

	test("有一行不对就整份拒绝并指出是哪条、为什么", () => {
		const bad = (rows: string, why: RegExp) => assert.throws(() => parseBaseline("csv", `${HEAD}\n${rows}`), why);
		bad("A,2025-01-01,2025-01-02,S,0,1,0\nA,2025-01-01,2025-01-02,S,0,1,0", /第 2 条记录：id 重复/);
		bad("A,2025-02-30,2025-03-02,S,0,1,0", /时间要写成/);
		bad("A,2025-01-01T10:00,2025-03-02,S,0,1,0", /时间要写成/);
		bad("A,2025-01-05,2025-01-02,S,0,1,0", /上线早于提出/);
		bad("A,2025-01-01,2025-01-02,XL,0,1,0", /规模只能是/);
		bad("A,2025-01-01,2025-01-02,S,0,-1,0", /工时必须是非负数/);
		bad("A,2025-01-01,2025-01-02,S,0,0,0", /工时合计为 0/);
		bad("A,2025-01-01,2025-01-02,S,1.5,1,0", /非负整数/);
		assert.throws(() => parseBaseline("csv", "id,size\nA,S"), /缺少列：proposed_at/);
		assert.throws(() => parseBaseline("csv", `${HEAD}\n"A,2025`), /引号/);
		assert.throws(() => parseBaseline("json", "{}"), /数组/);
	});

	test("版本递增、锁定留痕且不可再改；没锁定就没有现行基线", () => {
		const clock = { at: 1000, now() { return this.at++; } };
		const db = new TnaDb(":memory:", { clock });
		const audit = new AdminAudit(db);
		const store = new BaselineStore(db, audit);
		const records = parseBaseline("json", JSON.stringify([{ id: 1, proposedAt: "2025-01-01", releasedAt: "2025-01-03", size: "L", hours: { dev: 80 }, escapedDefects: 0 }]));
		assert.equal(store.import(ALICE, "p", records).version, 1);
		assert.equal(store.import(ALICE, "p", records).version, 2);
		assert.equal(store.current("t", "p"), undefined);
		const locked = store.lock(ALICE, "p", 1);
		assert.deepEqual([locked.lockedBy, locked.sufficient, store.current("t", "p")!.version], ["alice", false, 1]);
		assert.throws(() => store.lock(ALICE, "p", 1), /已经锁定/);
		assert.throws(() => db.run("UPDATE tna_baselines SET records='[]' WHERE version=2"), /不可改/);
		assert.throws(() => db.run("DELETE FROM tna_baselines"), /不可删/);
		assert.deepEqual(audit.list("t").map((e) => e.action), ["baseline.locked", "baseline.imported", "baseline.imported"]);
		assert.equal(store.current("other", "p"), undefined);
		db.close();
	});

	test("用历史工时校准点数：以 S 档中位工时为 1", () => {
		const rec = (id: string, size: "S" | "M" | "L", h: number): BaselineRecord => ({ id, size, proposedAt: 1, releasedAt: 2, hours: { dev: h }, escapedDefects: 0 });
		assert.deepEqual(calibratePoints([rec("a", "S", 10), rec("b", "M", 25), rec("c", "M", 35)]).map((r) => r.suggested), [1, 3, null]);
		assert.deepEqual(calibratePoints([rec("b", "M", 25)]).map((r) => r.suggested), [null, null, null]);
	});
});

describe("14 天观察期与按组报告", () => {
	const baseline: Baseline = {
		project: "p", version: 2, importedBy: "a", importedAt: 0, note: "", samples: 200, sufficient: true, roles: {},
		rows: summarizeBaseline(Array.from({ length: 200 }, (_, i): BaselineRecord => ({ id: String(i), size: "M", proposedAt: 0, releasedAt: 10 * DAY, hours: { dev: 30 }, escapedDefects: i < 20 ? 1 : 0 }))),
	};
	const now = 40 * DAY;
	const tasks = [
		task("old", { releasedAt: 20 * DAY, enteredAt: { accepted: 2 * DAY } }),
		// 验收早就满 14 天，但上线还不满：仍在观察
		task("fresh", { size: "L", releasedAt: 30 * DAY, enteredAt: { accepted: 3 * DAY } }),
		task("broken", { releasedAt: 5 * DAY, escapedDefects: 1 }),
		// 缺陷在观察期之后才出现：仍然算数
		task("late", { size: "S", releasedAt: 5 * DAY, escapedDefects: 1 }),
		task("other", { project: "q", size: "S" }),
		task("chore", { kind: "task", size: undefined as never }),
	];
	const defect = { type: "defect.escaped", description: "d", reportedBy: "a" };
	const events = [
		attention("old", DAY, HOUR), attention("fresh", DAY, 5 * HOUR), attention("broken", DAY, HOUR), attention("chore", DAY, HOUR), attention("other", DAY, HOUR),
		event("broken", 6 * DAY, defect, "human"), event("late", 20 * DAY, defect, "human"),
	];
	const out = computeMetrics({ tasks, events, manifests: [], now, baselines: new Map([["p", baseline]]), minMeasured: 1 });

	test("VOAH 只计期满无缺陷的；观察中的单列，花在它身上的注意力也不进分母", () => {
		const items = byId(out.items);
		// old 3 + other 1 点；late 一点查看记录都没有，不当 0 小时算进去。注意力 old、broken、chore、other 各 1 小时
		assert.deepEqual(triple(items.voah!), [4, 4, 1]);
		assert.deepEqual(triple(items.observing_share!), [1, 5, 0.2]);
		assert.match(items.voah!.note!, /1 个需求没有上线记录/);
	});

	test("按项目与规模档给倍数，不跨团队平均；没有基线的项目是空而不是假数字", () => {
		const pick = (project: string, size: string | null) => out.groups.voah.find((r) => r.project === project && r.size === size)!;
		const all = pick("p", null);
		assert.deepEqual([all.numerator, all.denominator], [3, 3]);
		assert.equal(all.baseline!.value, 0.1);
		assert.ok(Math.abs(all.multiple! - 1 / 0.1) < 1e-9);
		// M 档：old 3 点，注意力 old + broken
		assert.deepEqual([pick("p", "M").numerator, pick("p", "M").denominator, Math.round(pick("p", "M").multiple!)], [3, 2, 15]);
		assert.deepEqual([pick("q", null).baseline, pick("q", null).multiple], [null, null]);
		const cycle = out.groups.cycle_ms.find((r) => r.project === "p" && r.size === "M")!;
		assert.deepEqual([cycle.value, cycle.multiple], [12.5 * DAY, 10 / 12.5]);
		assert.deepEqual(out.groups.escaped_rate.filter((r) => r.project === "p" && r.size === "M").map((r) => [r.value, r.baseline!.value]), [[0.5, 0.1]]);
	});

	test("成本占比要有基线与时薪", () => {
		const priced = [task("old", { releasedAt: 20 * DAY, usage: { costUsd: 18 } as Task["usage"] }), task("other", { project: "q", usage: { costUsd: 999 } as Task["usage"] })];
		const run = (rate?: number) => byId(computeMetrics({ tasks: priced, events: [], manifests: [], now, baselines: new Map([["p", baseline]]), signals: rate ? { hourlyRateUsd: rate } : {} }).items).cost_vs_human!;
		assert.equal(run().value, null);
		// 3 点 × 10 小时/点 × 60 美元 = 1800；没有基线的 q 不参与
		assert.deepEqual(triple(run(60)), [18, 1800, 0.01]);
	});
});

describe("其余 §11 指标", () => {
	const effect = (key: string, cls = "prod_deploy") => ({ type: "effect.intended", effect: { key, class: cls, description: "", argsHash: "" } });
	test("R3 漏判：没有人放行就登记的不可逆动作；批复一步只放行一个", () => {
		const request = { type: "decision.requested", request: { id: "d1", kind: "step_approval" } };
		const granted = event("a", 2, { type: "decision.resolved", requestId: "d1", option: 0, by: { kind: "human", id: "x" }, status: "resolved" }, "human");
		assert.deepEqual(missedIrreversible([event("a", 1, effect("k1"))]), { total: 1, missed: 1 });
		assert.deepEqual(missedIrreversible([event("a", 1, request), granted, event("a", 3, effect("k1")), event("a", 4, effect("k2"))]), { total: 2, missed: 1 });
		assert.deepEqual(missedIrreversible([event("a", 1, { type: "task.accepted", confirmations: [] }, "human"), event("a", 3, effect("k1")), event("a", 4, effect("k2"))]), { total: 2, missed: 0 });
		assert.deepEqual(missedIrreversible([event("a", 1, { type: "task.accepted", confirmations: [] }, "policy"), event("a", 3, effect("k1"))]), { total: 1, missed: 1 });
		assert.deepEqual(missedIrreversible([event("a", 1, effect("k", "branch_push"))]), { total: 0, missed: 0 });
		assert.deepEqual(missedIrreversible([event("a", 1, effect("k")), event("a", 2, { type: "effect.settled", key: "k", outcome: "not_executed" })]), { total: 0, missed: 0 });
	});

	test("归属准确率、打断、规模复核；埋点参与者太少时不给合计", () => {
		const run = (reviewers: number) => byId(computeMetrics({
			tasks: [], events: [], manifests: [], now: 0,
			signals: { attribution: { routed: 20, corrected: 1 }, interrupts: [{ count: 3, limit: 5 }, { count: 9, limit: 5 }], sizeReviews: { reviewed: 4, changed: 1 }, humanPlants: { total: 10, detected: 9, reviewers } },
		}).items);
		const items = run(3);
		assert.deepEqual(triple(items.attribution_accuracy!), [19, 20, 0.95]);
		assert.deepEqual(triple(items.interrupts_per_day!), [12, 2, 6]);
		assert.match(items.interrupts_per_day!.note!, /1 个人·天超过上限/);
		assert.equal(items.size_mismatch_rate!.value, 0.25);
		assert.equal(items.human_detection_rate!.value, 0.9);
		const few = run(2).human_detection_rate!;
		assert.deepEqual([...triple(few), /9|10/.test(few.note!)], [0, 0, null, false]);
	});

	test("记忆质量没接上是暂无数据，接上后照用", () => {
		const run = (memory?: object) => byId(computeMetrics({ tasks: [], events: [], manifests: [], now: 0, signals: memory ? { memory } : {} }).items);
		assert.equal(run().repeated_explanations!.value, null);
		assert.match(run().repeated_explanations!.note!, /还没接上/);
		assert.equal(run({ repeatedExplanations: { numerator: 2, denominator: 40 } }).repeated_explanations!.value, 2);
	});

	test("首周可用率与 12 周留存：未满期的团队不进分母，外部触发不算委派", () => {
		const now = 100 * DAY;
		const created = (id: string, project: string, at: number, accepted?: number) => task(id, { project, createdAt: at, state: accepted ? "accepted" : "running", enteredAt: accepted ? { accepted } : {} });
		const weekly = (project: string) => [1, 8, 15, 22].map((ago) => created(`${project}${ago}`, project, now - ago * DAY));
		const tasks = [created("a0", "a", 0, 3 * DAY), ...weekly("a"), created("b0", "b", 0, 30 * DAY), ...weekly("b"), created("c0", "c", now - 2 * DAY)];
		const bySystem = (id: string) => [event(id, 0, { type: "task.created" }, id.startsWith("b") ? "system" : "human")];
		assert.deepEqual(adoption(tasks, bySystem, now), { firstWeek: { numerator: 1, denominator: 2 }, retention: { numerator: 1, denominator: 2 } });
	});
});

describe("规模复核抽样", () => {
	const { from } = monthRange("2026-03");
	const month = Array.from({ length: 41 }, (_, i) => task(`r${i}`, { enteredAt: { accepted: from + i * HOUR } }));
	test("5% 向上取整，至少 1 个；同一输入永远抽到同样的几个", () => {
		const picked = sampleOf(month, "2026-03").map((t) => t.id);
		assert.equal(picked.length, 3);
		assert.deepEqual(sampleOf([...month].reverse(), "2026-03").map((t) => t.id), picked);
		assert.equal(sampleOf(month.slice(0, 2), "2026-03").length, 1);
		assert.deepEqual(sampleOf(month, "2026-04"), []);
		assert.throws(() => monthRange("2026-13"), /月份/);
	});
	test("只抽过完的月份；复核一次，差异计入指标，不改原点数", () => {
		const db = new TnaDb(":memory:");
		const sizes = new SizeReviews(db, new AdminAudit(db));
		assert.deepEqual(sizes.queue("t", month, from + 5 * DAY), []);
		const [first] = sizes.queue("t", month, monthRange("2026-04").from + DAY);
		assert.equal(sizes.review(ALICE, first!.task, first!.month, "S", "其实很小").chosen, "M");
		assert.throws(() => sizes.review(ALICE, first!.task, first!.month, "S"), /已经复核过/);
		assert.deepEqual(sizes.outcome("t", new Set([first!.task.id]), 0, Number.MAX_SAFE_INTEGER), { reviewed: 1, changed: 1 });
		assert.deepEqual(sizes.outcome("t", new Set(), 0, Number.MAX_SAFE_INTEGER), { reviewed: 0, changed: 0 });
		db.close();
	});
});

describe("账单", () => {
	const { from, to } = monthRange("2026-03");
	const config = { currency: "USD", seatPrice: 30, pointPrice: 12.5, monthlyBudget: 100, alertAt: [0.8, 1] };
	const tasks = [
		task("ok", { enteredAt: { accepted: from + DAY }, title: "=cmd()" }),
		task("feb", { enteredAt: { accepted: from - DAY }, escapedDefects: 1 }),
		task("old", { enteredAt: { accepted: from - 20 * DAY }, escapedDefects: 1 }),
		task("auto", { kind: "task", enteredAt: { accepted: from + DAY } }),
	];
	const defect = (id: string, at: number) => event(id, at, { type: "defect.escaped", description: "d", reportedBy: "bob" }, "human", "bob");
	const usage = (id: string, at: number, costUsd: number) => event(id, at, { type: "usage.recorded", usage: { costUsd } });
	const events: Record<string, TaskEvent[]> = {
		ok: [
			usage("ok", from + 1, 1), event("ok", from + 2, { type: "changes.requested" }, "human", "alice"), usage("ok", from + 3, 2),
			event("ok", from + DAY, { type: "task.accepted" }, "human", "alice"),
			event("ok", from + DAY, { type: "review.confirmed" }, "policy", "auto"),
		],
		feb: [defect("feb", from + 2 * DAY), defect("feb", from + 3 * DAY)], old: [defect("old", from + DAY)], auto: [],
	};
	const run = (now = to) => computeBill({ month: "2026-03", tasks, eventsOf: (id) => events[id]!, paces: [{ actor: "alice", at: from + 5 }, { actor: "carol", at: from + 6 }, { actor: "dave", at: to }], config, now });

	test("席位 = 当月审阅过的具名的人；点数按当月验收；观察期内出缺陷的只冲减一次；返工不收钱", () => {
		const bill = run();
		assert.deepEqual(bill.seats.people.map((p) => p.actor), ["alice", "carol"]);
		assert.deepEqual([bill.points.count, bill.points.amount], [3, 37.5]);
		assert.deepEqual([bill.credits.count, bill.credits.lines.map((l) => l.taskId)], [3, ["feb"]]);
		assert.deepEqual(bill.rework, { modelCostUsd: 2, tasks: 1 });
		assert.equal(bill.total, 60);
		assert.deepEqual([bill.open, run(from + 1).open], [false, true]);
	});

	test("CSV 合计对得上，公式开头的标题被转义；告警每档每月一次", () => {
		const bill = { ...run(), total: 85, budget: { limit: 100, used: 0.85, reached: [0.8] } };
		const rows = parseCsv(billCsv(run()))!;
		assert.equal(rows.find((r) => r[0] === "points")![3], "'=cmd()");
		assert.equal(rows.at(-1)![8], "60");
		const sum = rows.slice(1, -1).reduce((n, r) => n + Number(r[8]), 0);
		assert.equal(sum, 60);
		const db = new TnaDb(":memory:");
		const alerts = new BudgetAlerts(db);
		assert.deepEqual([alerts.reach("t", bill), alerts.reach("t", bill), alerts.list("t", "2026-03").length], [[0.8], [], 1]);
		db.close();
	});
	test("CSV 读写互逆", () => {
		const rows = [["a,b", 'c"d', "e\nf"], ["1", "", "x"]];
		assert.deepEqual(parseCsv(toCsv(rows)), rows);
	});
});
