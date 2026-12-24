/** 埋点校准（PRD §8.5、R-5、R-10） */
import assert from "node:assert/strict";
import { test } from "node:test";
import { createTnaServer } from "../src/tna/api/server.ts";
import { TnaError } from "../src/tna/db.ts";
import { PLANT_TTL_DAYS, VERIFIER_CLEAN, VERIFIER_SAMPLES } from "../src/tna/orchestrator/calibration.ts";
import { parseDiff } from "../src/tna/review/diff.ts";
import { DEFECTS, PLANT_CASES } from "../src/tna/review/plant-cases.ts";
import { builtinPlant, mutateAccepted, pickBuiltin, pointsAt } from "../src/tna/review/plants.ts";
import { alice, as, type Harness, harness, tenants } from "./fixtures/tna-fakes.ts";

const olivia = as("olivia");
const code = (c: string) => (err: unknown) => err instanceof TnaError && err.code === c;
const DAY = 86_400_000;

async function withApp(run: (h: Harness) => Promise<void>) {
	const h = harness();
	try {
		await h.app.start();
		await run(h);
	} finally {
		await h.close();
	}
}

test("内置样本：每类缺陷都有，双语文字齐全，diff 合法且互不重名", () => {
	assert.ok(PLANT_CASES.length >= 10);
	assert.deepEqual([...new Set(PLANT_CASES.map((c) => c.defect))].sort(), Object.keys(DEFECTS).sort());
	assert.equal(new Set(PLANT_CASES.map((c) => c.id)).size, PLANT_CASES.length);
	for (const c of PLANT_CASES) for (const lang of ["zh", "en"] as const) {
		const p = builtinPlant(c, lang);
		const files = parseDiff(p.diff);
		assert.deepEqual(files.map((f) => f.newPath), p.files, c.id);
		assert.ok(files.every((f) => f.hunks[0]!.lines.some((l) => l.kind === "add")), c.id);
		assert.ok([p.title, p.goal, p.criterion, p.intent, p.explanation].every((s) => s.length >= 4), c.id);
		assert.equal(/\p{Script=Han}/u.test(p.title + p.explanation), lang === "zh", c.id);
	}
	const used = new Map(PLANT_CASES.slice(1).map((c) => [c.id, 5]));
	assert.equal(pickBuiltin(used, "s", "zh")[0]!.key, PLANT_CASES[0]!.id, "没用过的先出");
});

test("由历史改动变异：只改坏一行、说得出改了哪里、结果仍是合法 diff；找不到合适位置就不造", () => {
	const diff = (path: string, ...lines: string[]) => `diff --git a/${path} b/${path}\nindex 1111111..2222222 100644\n--- a/${path}\n+++ b/${path}\n@@ -10,1 +10,${lines.length + 1} @@\n keep\n${lines.map((l) => `+${l}`).join("\n")}\n`;
	const from = (d: string) => ({ taskId: "t", title: "标题", goal: "目标", criterion: "标准", intent: "意图", diff: d });
	const cases: [string, string, string, string][] = [
		["src/a.ts", "if (!user) return;", "if (user) return;", "logic_inversion"],
		["src/a.ts", "for (let i = 0; i < n; i++) {", "for (let i = 0; i <= n; i++) {", "off_by_one"],
		["src/a.ts", "const x = row?.name;", "const x = row.name;", "missing_null_check"],
		["src/a.ts", "\tthrow new Error(\"x\");", "\treturn;", "swallowed_error"],
		["src/a.py", "    raise ValueError(x)", "    pass", "swallowed_error"],
		["tests/a.test.ts", "\tassert.equal(sum(1, 2), 3);", "\tassert.ok(sum(1, 2));", "weakened_test"],
	];
	for (const [path, before, after, defect] of cases) {
		const p = mutateAccepted(from(diff(path, "const a = 1;", before)), "s", "zh")!;
		assert.ok(p, before);
		const added = parseDiff(p.diff)[0]!.hunks[0]!.lines.filter((l) => l.kind === "add").map((l) => l.text);
		assert.deepEqual(added, ["const a = 1;", after]);
		assert.equal(p.defect, defect);
		assert.ok(p.explanation.includes("第 12 行") && p.explanation.includes(before.trim()), p.explanation);
	}
	assert.equal(mutateAccepted(from(diff("README.md", "if (!user) return;")), "s", "zh"), undefined, "文档里没有代码缺陷");
	assert.equal(mutateAccepted(from(diff("src/a.ts", "// if (!user) return;")), "s", "zh"), undefined, "注释不算");
	assert.equal(mutateAccepted(from("不是 diff"), "s", "zh"), undefined);
});

test("验证器校准：指得出埋在哪才算发现；干净样本拦了算误报；没跑成不算", async () => {
	await withApp(async (h) => {
		const { calibration } = h.app.learning;
		h.verifyResult = () => {
			const { diffs, goal } = h.verifications.at(-1)!;
			const sample = PLANT_CASES.find((c) => c.zh.goal === goal)!;
			const clean = builtinPlant(sample, "zh", true).diff === diffs[0]!.text;
			// 「什么都没看」式的回答：说有问题，却指不出在哪
			return clean ? { conclusion: "pass", findings: [] } : { conclusion: "fail", findings: [{ severity: "blocker", text: "我什么都没看" }] };
		};
		const headBefore = h.app.store.headSeq("t1");
		assert.deepEqual(calibration.start(olivia, "web", { verifier: true, humans: false }), { verifier: VERIFIER_SAMPLES + VERIFIER_CLEAN, humans: 0 });
		await h.idle();
		assert.equal(h.verifications.length, VERIFIER_SAMPLES + VERIFIER_CLEAN);
		assert.ok(h.verifications.every((v) => v.diffs[0]!.text.startsWith("diff --git") && !JSON.stringify(v).includes("explanation")), "不能把答案一起给它");
		const out = calibration.verifierRuns(olivia, "web");
		assert.deepEqual([out.total, out.detected, out.cleanTotal, out.falseAlarms], [VERIFIER_SAMPLES, 0, VERIFIER_CLEAN, 0]);
		assert.equal(h.app.pace.detectionRate(olivia, "verifier").rate, 0);
		assert.equal(h.app.store.headSeq("t1"), headBefore, "没有任何任务事件");
		const grant = h.app.autonomy.listGrants(olivia).find((g) => g.repo === "site")!;
		assert.equal(grant.status, "downgraded");
		assert.match(grant.statusReason!, /^校准未检出：/);
	});
});

test("指到埋点那几行才算发现；逐条说有问题的验证器在干净样本上记误报；同模型另算", async () => {
	for (const c of PLANT_CASES) for (const lang of ["zh", "en"] as const) {
		const p = builtinPlant(c, lang);
		assert.equal(p.sites.length, c.fix.length, c.id);
		assert.notEqual(builtinPlant(c, lang, true).diff, p.diff, c.id);
		for (const site of p.sites) {
			assert.ok(pointsAt({ severity: "warn", text: "x", path: site.path, line: site.from }, p), c.id);
			assert.ok(!pointsAt({ severity: "info", text: "x", path: site.path, line: site.from }, p));
			assert.ok(!pointsAt({ severity: "blocker", text: "x", path: site.path, line: site.to + 20 }, p));
			assert.ok(!pointsAt({ severity: "blocker", text: "x", path: "src/other.ts", line: site.from }, p));
		}
		assert.equal(pointsAt({ severity: "blocker", text: "没做到", criterionId: "c1" }, p), c.defect === "missing_authorization" || c.defect === "missing_null_check", c.id);
	}
	const h = harness({ calibrateSameModel: true });
	try {
		await h.app.start();
		h.verifyResult = () => ({ conclusion: "mixed", findings: [{ severity: "warn", text: "可能有问题" }] });
		h.app.learning.calibration.start(olivia, "web", { verifier: true, humans: false });
		await h.idle();
		assert.equal(h.verifications.filter((v) => v.only === "same").length, VERIFIER_SAMPLES + VERIFIER_CLEAN);
		const out = h.app.learning.calibration.verifierRuns(olivia, "web");
		assert.deepEqual([out.detected, out.falseAlarms, out.same!.total, out.same!.falseAlarms], [0, VERIFIER_CLEAN, VERIFIER_SAMPLES, VERIFIER_CLEAN]);
		assert.equal(h.app.pace.detectionRate(olivia, "verifier").total, VERIFIER_SAMPLES);
	} finally {
		await h.close();
	}
});

test("人的校准：本人在收件箱里看到它，接受即漏检，当场揭晓；别人看不见，不留任务痕迹", async () => {
	await withApp(async (h) => {
		const real = await h.run();
		h.app.autonomy.grant(olivia, { taskType: "bug-fix", repo: "site", level: "L4", sampleRate: 0 });
		const { calibration } = h.app.learning;
		assert.throws(() => calibration.start(alice, "web", { verifier: false, humans: true }), code("forbidden"));
		assert.deepEqual(calibration.start(olivia, "web", { verifier: false, humans: true }), { verifier: 0, humans: 1 });
		assert.equal(calibration.start(olivia, "web", { verifier: false, humans: true }).humans, 0, "手上有没处理的就不再给");
		const [item] = calibration.inboxItems(alice);
		assert.equal(item!.category, "review");
		assert.deepEqual(calibration.inboxItems(as("bob")), []);
		assert.throws(() => calibration.task(as("bob"), item!.taskId), code("not_found"));
		assert.throws(() => calibration.task(olivia, item!.taskId), code("not_found"), "负责人也看不到别人的");
		assert.equal(h.app.store.find(alice, item!.taskId), undefined);

		const head = h.app.store.headSeq("t1");
		const { card, version } = calibration.card(alice, item!.taskId);
		const out = calibration.decide(alice, item!.taskId, "accept", { expectedVersion: version, inspected: card.mustInspect });
		assert.equal(out.reveal.detected, false);
		assert.ok(out.reveal.explanation.length > 10);
		assert.equal(out.task.state, "cancelled");
		assert.equal(h.app.store.headSeq("t1"), head);
		assert.equal(h.deliverer.attempts, 0);
		const grant = h.app.autonomy.listGrants(olivia)[0]!;
		assert.equal(grant.status, "downgraded", "漏检收回这个单元的自动验收");
		assert.ok(!grant.statusReason!.includes("alice"), "不写是谁漏的");
		const mine = calibration.mine(alice);
		assert.deepEqual([mine.total, mine.detected, mine.results.length], [1, 0, 1]);
		assert.throws(() => h.app.pace.detectionRate(olivia, "alice"), code("forbidden"));
		assert.equal(calibration.mine(olivia).total, 0);
		assert.throws(() => calibration.decide(alice, item!.taskId, "reject", { expectedVersion: version }), code("invalid_transition"), "不能反悔");
		assert.equal(h.task(real).state, "in_review", "真任务不受影响");
	});
});

test("要求修改算检出，不降级；漏得多的人之后审阅要多看几块", async () => {
	await withApp(async (h) => {
		const id = await h.run();
		const { calibration } = h.app.learning;
		const round = (action: "accept" | "request_changes") => {
			calibration.start(olivia, "web", { verifier: false, humans: true });
			const plant = calibration.inboxItems(alice)[0]!.taskId;
			const { card, version } = calibration.card(alice, plant);
			h.clock.at += 1000;
			return calibration.decide(alice, plant, action, { expectedVersion: version, inspected: card.mustInspect }).reveal;
		};
		const first = round("request_changes");
		assert.equal(first.detected, true);
		assert.equal(h.app.autonomy.listGrants(olivia).length, 0);
		assert.equal(h.app.card(alice, id).card.paceWarning, undefined);
		const second = round("accept");
		round("accept");
		assert.notEqual(second.path + second.defect, first.path + first.defect, "不重复出同一道");
		const { card } = h.app.card(alice, id);
		assert.match(card.paceWarning!, /最近 3 次校准你发现了 1 处/);
		assert.ok(card.mustInspect.includes("changes"));
		assert.equal(h.app.card(olivia, id).card.paceWarning, undefined, "只对本人说");
	});
});

test("缺省不投放；设了频率到点投放一次；没人理的过期作废，不算漏检", async () => {
	await withApp(async (h) => {
		await h.run();
		const { calibration } = h.app.learning;
		assert.deepEqual(calibration.settings(olivia, "web"), { everyDays: 0, verifier: true, humans: true });
		h.clock.at += 400 * DAY;
		calibration.sweep();
		assert.deepEqual(calibration.inboxItems(alice), []);
		assert.throws(() => calibration.configure(alice, "web", { everyDays: 7, verifier: false, humans: true }), code("forbidden"));
		assert.throws(() => calibration.configure(olivia, "web", { everyDays: 7, verifier: false, humans: false }), code("invalid_input"));

		const id = await h.run("近期还有活动");
		assert.equal(h.task(id).state, "in_review");
		const { nextAt } = calibration.configure(olivia, "web", { everyDays: 8, verifier: false, humans: true });
		assert.ok(nextAt! >= h.clock.at + 6 * DAY && nextAt! <= h.clock.at + 10 * DAY);
		h.clock.at = nextAt!;
		calibration.sweep();
		calibration.sweep();
		assert.equal(calibration.inboxItems(alice).length, 1);
		calibration.configure(olivia, "web", { everyDays: 0, verifier: false, humans: true });
		h.clock.at += (PLANT_TTL_DAYS + 1) * DAY;
		calibration.sweep();
		assert.deepEqual(calibration.inboxItems(alice), []);
		assert.equal(calibration.mine(alice).total, 0);
	});
});

test("重启后接着跑没跑完的验证器校准", async () => {
	const h = harness();
	try {
		await h.app.start();
		const reached = h.faults.arm("verify");
		h.app.learning.calibration.start(olivia, "web", { verifier: true, humans: false });
		await reached;
		await h.crash();
		await h.restart();
		h.app.learning.calibration.sweep();
		await h.idle();
		assert.equal(h.app.learning.calibration.verifierRuns(olivia, "web").total, 3);
	} finally {
		await h.close();
	}
});

test("经接口：埋点与真任务走同一套地址；揭晓只在作出决定的响应里；做别的操作就作废", async () => {
	await withApp(async (h) => {
		const real = await h.run();
		const server = createTnaServer({ app: h.app, db: h.db, auth: { mode: "demo", token: "tok", tenantId: "t1" }, tenants, webRoot: "." });
		await server.listen();
		const call = async (actor: string, method: string, path: string, body?: unknown) => {
			const res = await fetch(`http://127.0.0.1:${server.port}/api/v1${path}`, {
				method, headers: { authorization: "Bearer tok", "x-actor": actor, ...(body === undefined ? {} : { "content-type": "application/json" }) }, ...(body === undefined ? {} : { body: JSON.stringify(body) }),
			});
			const text = await res.text();
			return { status: res.status, text, body: (text.startsWith("{") ? JSON.parse(text) : undefined) as any };
		};
		try {
			const plant = async () => {
				assert.equal((await call("olivia", "POST", "/projects/web/calibration/start", { verifier: false, humans: true })).body.started.humans, 1);
				return (await call("alice", "GET", "/inbox")).body.items.find((i: any) => i.category === "review" && i.taskId !== real).taskId as string;
			};
			const id = await plant();
			const before: string[] = [];
			for (const path of ["", "/card", "/events", "/trace", "/preview"]) {
				const r = await call("alice", "GET", `/tasks/${id}${path}`);
				assert.equal(r.status, 200, path);
				before.push(r.text);
				assert.equal((await call("bob", "GET", `/tasks/${id}${path}`)).status, 404, path);
				assert.deepEqual((await call("bob", "GET", `/tasks/${id}${path}`)).text, (await call("bob", "GET", `/tasks/没有${path}`)).text, "和不存在一个样");
			}
			const card = JSON.parse(before[1]!);
			const diff = await call("alice", "GET", `/tasks/${id}/artifacts/${card.card.artifacts[0].id}`);
			assert.match(diff.text, /^diff --git/);
			// 决定之前，任何响应都不能带出「这是埋点」
			assert.doesNotMatch([...before, diff.text, (await call("alice", "GET", "/inbox")).text].join("\n"), /埋点|校准|calibration|plant|explanation|"defect"/i);
			const realCard = (await call("alice", "GET", `/tasks/${real}/card`)).body.card;
			assert.deepEqual(Object.keys(card.card).filter((k) => !(k in realCard)), [], "没有真任务没有的字段");
			assert.equal((await call("alice", "GET", "/tasks")).body.tasks.some((t: any) => t.id === id), false);

			assert.equal((await call("alice", "POST", "/attention", { taskId: id, surface: "review", ms: 10 })).status, 200);
			const comment = await call("alice", "POST", `/tasks/${id}/comments`, { text: "这里不对" });
			assert.equal(comment.body.task.comments.length, 1);
			const out = await call("alice", "POST", `/tasks/${id}/request-changes`, { expectedVersion: comment.body.task.version, summary: "条件反了" });
			assert.equal(out.body.calibration.detected, true);
			assert.equal((await call("alice", "GET", "/calibration")).body.results.length, 1);
			assert.equal((await call("bob", "GET", "/calibration")).body.results.length, 0);
			assert.equal((await call("alice", "GET", "/projects/web/calibration")).status, 403);

			const second = await plant();
			const taken = await call("alice", "POST", `/tasks/${second}/takeover`);
			assert.deepEqual([taken.status, /已经作废/.test(taken.body.error.message)], [409, true]);
			assert.equal((await call("alice", "GET", "/inbox")).body.items.some((i: any) => i.taskId === second), false);
			assert.equal((await call("alice", "GET", "/calibration")).body.total, 1, "作废的不计");

			// 访问令牌背后是 agent：看不见埋点，也不能算到人头上
			const third = await plant();
			const viaToken = { ...alice, actor: { ...alice.actor, via: "agent:ci/1" } };
			assert.equal(h.app.learning.calibration.owns(alice, third), true);
			assert.equal(h.app.learning.calibration.owns(viaToken, third), false);
			assert.deepEqual(h.app.learning.calibration.inboxItems(viaToken), []);
			const batch = await call("alice", "POST", "/batch/accept", { items: [{ taskId: third, expectedVersion: 1, inspected: [] }, { taskId: "没有", expectedVersion: 1, inspected: [] }] });
			assert.deepEqual(batch.body.results.map((r: any) => [r.taskId, r.ok, r.calibration?.detected]), [["没有", false, undefined], [third, true, false]]);
			// 指标里没有它们的影子
			const metrics = await call("alice", "GET", "/metrics");
			assert.doesNotMatch(metrics.text, new RegExp(`${id}|${third}`));
		} finally {
			await server.close();
		}
	});
});

test("升级前量的验证器结果留着但不计数，没跑完的作废", async () => {
	await withApp(async (h) => {
		const { db } = h;
		// 退回到旧表结构，写一条旧判法的结果，再让迁移跑一遍
		db.raw.exec("ALTER TABLE tna_calibrations DROP COLUMN rule; ALTER TABLE tna_calibrations DROP COLUMN track");
		db.run("DELETE FROM tna_migrations WHERE id='orch-calibration-2'");
		for (const [id, status] of [["task_old", "detected"], ["task_open", "open"]]) db.run(
			"INSERT INTO tna_calibrations (tenant_id, id, project, task_type, repo, subject, plant_key, defect, plant, comments, status, created_at) VALUES ('t1',?,'web','bug-fix','site','verifier','logic-coupon','logic_inversion',?,'[]',?,1)",
			id!, JSON.stringify(builtinPlant(PLANT_CASES[0]!, "zh")), status!);
		h.app.pace.plantOutcome({ tenantId: "t1", actor: { kind: "system", id: "s" } }, { taskId: "task_old", reviewer: "verifier", detected: true });
		await h.crash();
		await h.restart();
		const out = h.app.learning.calibration.verifierRuns(olivia, "web");
		assert.deepEqual([out.total, out.detected, out.runs.map((r) => [r.id, r.status, r.oldRule]).sort()], [0, 0, [["task_old", "detected", true], ["task_open", "void", true]]]);
		assert.equal(h.app.pace.detectionRate(olivia, "verifier").total, 0);
	});
});
