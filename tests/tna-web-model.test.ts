/** 界面纯模块：门槛、确认请求、diff 解析、幂等重试、事件流续传。 */
import assert from "node:assert/strict";
import { test } from "node:test";
import { THEMES as SERVER_THEMES } from "../src/tna/api/routes-trace.ts";
import { createApi } from "../web/tna/api.js";
import { normalizeAppearance, THEMES } from "../web/tna/appearance.js";
import { changedParts, groupByIntent, parseUnifiedDiff } from "../web/tna/diff.js";
import { addSubtask, splitTask, orderOptions, droppedRepos, dropSubtask, 	acceptState, batchEligibility, confirmRequest, contractForm, contractEdited, contractProblem, rebaseContract, createAttention, createInspection, createLatest,
	decisionTiming, describeChanges, describeEvent, foldEvents, formatMetric, formatSample, formatUsd, formatWhen, inboxRoute, isStale, progressText, riskInfo, searchEntries,
	goalState, niceMax, sidebarGroups, verdictView,
} from "../web/tna/model.js";
import { formatHash, parseHash } from "../web/tna/router.js";
import { backoffDelay, connectStream, createSseParser } from "../web/tna/sse.js";
import { breakdown, buildTree, chainSummary, createScale, describeSpan, detailRows, filterSpans, formatSpan, liveSteps, type Span, stepLabel, usageOf } from "../web/tna/trace-model.js";

const card = (over: Record<string, unknown> = {}) => ({
	taskId: "t1", risk: "R2", riskReasons: ["鉴权"], sensitiveSurfaces: [], irreversible: [] as string[], unverified: ["并发"], mustInspect: ["risk", "unverified"],
	criteria: [{ id: "c1", status: "pass" }], evidence: [], changeGroups: [], artifacts: [], agentNotes: {},
	verifier: { conclusion: "pass", findings: [] }, verdictLine: "1 条验收标准全部通过", actions: ["accept"], confirmations: { required: 1, by: [] as string[] }, ...over,
});

test("看过的区块在内容变化后作废", () => {
	const inspection = createInspection();
	inspection.record(card(), "risk");
	inspection.record(card(), "unverified");
	assert.deepEqual(inspection.list(card()).sort(), ["risk", "unverified"]);
	assert.equal(acceptState(card(), inspection.list(card()), "lin").ready, true);
	const changed = card({ unverified: ["并发", "迁移"] });
	assert.deepEqual(inspection.list(changed), ["risk"]);
	assert.deepEqual(acceptState(changed, inspection.list(changed), "lin").missing, ["unverified"]);
	assert.deepEqual(inspection.list(card({ taskId: "t2" })), [], "别的任务不沿用");
});

test("R3：第一次确认后进入第二步", () => {
	const r3 = (by: string[]) => card({ risk: "R3", mustInspect: [], confirmations: { required: 2, by } });
	assert.equal(acceptState(r3([]), [], "lin").step, 1);
	const second = acceptState(r3(["lin"]), [], "lin");
	assert.equal(second.step, 2);
	assert.equal(second.confirmedByMe, true);
	assert.equal(batchEligibility(r3([])), "R3 只能单独审阅");
	assert.match(batchEligibility(card()), /要先查看/);
	assert.equal(batchEligibility(card({ mustInspect: [] })), "");
});

test("有未验证项时结论不能是通过色，且一定写出未验证", () => {
	const verdict = verdictView(card({ risk: "R1" }));
	assert.equal(verdict.tone, "plain");
	assert.match(verdict.text, /1 项未验证/);
	assert.equal(verdictView(card({ risk: "R1", unverified: [] })).tone, "ok");
	assert.equal(verdictView(card({ risk: "R2", unverified: [] })).tone, "plain");
	assert.equal(verdictView(card({ risk: "R1", unverified: [], verifier: undefined })).tone, "plain");
	assert.equal(verdictView(card({ risk: "R1", unverified: [], criteria: [] })).tone, "plain");
});

const task = () => ({
	kind: "requirement", version: 3,
	draft: {
		contract: { criteria: [{ id: "c1", text: "甲", check: "machine", command: "rm -rf x" }, { id: "c2", text: "乙", check: "human" }], constraints: ["不改库"], budget: { timeMin: 10, costUsd: 1, interrupts: 2 }, autonomy: "L2" },
		subtasks: [{ key: "a", goal: "做甲", repo: "r", criteriaIds: ["c1"], dependsOn: [] }, { key: "b", goal: "做乙", repo: "r", criteriaIds: ["c2"], dependsOn: ["a"] }],
		openQuestions: [],
	},
});

test("确认请求只带改过的部分，且从不带命令", () => {
	const form = contractForm(task());
	assert.deepEqual(confirmRequest(task(), form, 1000), { expectedVersion: 3, tookMs: 1000 });
	assert.equal(contractProblem(task(), form), "请先选定需求规模");
	form.size = "M";
	assert.equal(contractProblem(task(), form), "");
	form.criteria.splice(0, 1);
	form.criteria.push({ key: "n1", text: " 丙 ", check: "machine", checkId: "e2e", repo: "r" });
	form.subtasks.splice(0, 1);
	const request = confirmRequest(task(), form, 1) as Record<string, any>;
	assert.deepEqual(request.criteria, [{ id: "c2", text: "乙", check: "human" }, { text: "丙", check: "machine", checkId: "e2e", repo: "r" }]);
	assert.deepEqual(request.subtasks, [{ key: "b", goal: "做乙", repo: "r", criteriaIds: ["c2"], dependsOn: [] }], "删掉的子任务和判据不能再被引用");
	assert.equal(request.size, "M");
	assert.ok(!JSON.stringify(request).includes("rm -rf"));
	assert.equal(request.budget, undefined);
	form.budget.costUsd = "";
	assert.equal(contractProblem(task(), form), "预算要填非负数字");
});

test("标签、时间与指标", () => {
	assert.equal(riskInfo("R3").tone, "r3");
	assert.deepEqual(riskInfo('x" onload="'), { label: 'x" onload="', tone: "unknown" });
	assert.equal(riskInfo("__proto__").tone, "unknown");
	assert.equal(formatMetric({ value: null, unit: "ratio" }), "暂无数据");
	assert.equal(formatMetric({ value: 0, unit: "ratio" }), "0.0%");
	const request = { createdAt: 0, timeout: { afterMin: 30, defaultOption: 1 }, options: [{ label: "甲" }, { label: "乙" }] };
	assert.equal(decisionTiming(request, 10 * 60_000), "20 分钟内不回应，按「乙」处理。");
	assert.match(decisionTiming(request, 31 * 60_000), /已超时/);
	assert.match(decisionTiming({ ...request, timeout: { afterMin: 1, defaultOption: "keep_waiting" } }, 0), /一直等你/);
	assert.equal(describeEvent({ at: 1, actor: { kind: "human", id: "lin" }, body: { type: "review.ready" } }).text, "进入审阅");
	assert.equal(describeEvent({ at: 1, actor: { kind: "system", id: "s" }, body: { type: "constructor" } }).text, "constructor");
	assert.equal(describeEvent({ at: 1, actor: { kind: "system", id: "s" }, body: { type: "run.started" } }).who, "系统");
	assert.deepEqual(describeChanges({ state: "in_review", comments: [] }, { state: "accepted", comments: [{}] }), ["状态从「待审阅」变为「已验收」", "新增 1 条评论"]);
});

test("乱序与旧版本不覆盖新状态", () => {
	const latest = createLatest();
	const first = latest("view");
	const second = latest("view");
	assert.equal(first(), false);
	assert.equal(second(), true);
	assert.equal(isStale(5, 4), true);
	assert.equal(isStale(5, 5), false);
	assert.equal(isStale(undefined, 1), false);
});

test("注意力只计可见聚焦且有操作的时间", () => {
	let t = 0;
	const attention = createAttention(() => t);
	t = 30_000;
	attention.touch();
	t = 200_000;
	assert.equal(attention.take(), 90_000, "无操作超过 60 秒后停表");
	attention.touch();
	attention.setActive(false);
	t = 260_000;
	assert.equal(attention.take(), 0);
	attention.setActive(true);
	t = 265_000;
	assert.equal(attention.take(), 5000);
});

test("diff：内容里像文件头的行仍是内容；没被意图认领的文件单列", () => {
	const text = [
		"diff --git a/a.md b/a.md", "--- a/a.md", "+++ b/a.md", "@@ -1,2 +1,2 @@", "--- a/fake", "+++ b/fake", " tail",
		"diff --git a/new.ts b/new.ts", "new file mode 100644", "--- /dev/null", "+++ b/new.ts", "@@ -0,0 +1 @@", "+x", "\\ No newline at end of file",
		"diff --git a/logo.png b/logo.png", "Binary files a/logo.png and b/logo.png differ",
	].join("\n");
	const files = parseUnifiedDiff(text);
	assert.deepEqual(files.map((f) => [f.path, f.status, f.additions, f.deletions, f.binary]), [["a.md", "modified", 1, 1, false], ["new.ts", "added", 1, 0, false], ["logo.png", "modified", 0, 0, true]]);
	assert.deepEqual(files[0]!.hunks[0]!.lines.map((l) => [l.kind, l.text, l.oldLine, l.newLine]), [["del", "-- a/fake", 1, undefined], ["add", "++ b/fake", undefined, 1], ["context", "tail", 2, 2]]);
	const groups = groupByIntent([{ intent: "甲", summary: "", files: ["a.md", "gone.ts"] }, { intent: "乙", summary: "", files: ["a.md"] }], files);
	assert.deepEqual(groups.map((g) => [g.intent, g.files.map((f) => f.path), g.missing]), [["甲", ["a.md"], ["gone.ts"]], ["乙", [], []], ["未归类的改动", ["new.ts", "logo.png"], []]]);
	assert.deepEqual(parseUnifiedDiff("乱写的内容")[0]!.notes, ["乱写的内容"], "看不懂也不丢");
});

test("路由往返，坏输入回收件箱", () => {
	const route = { view: "context" as const, id: "m/1 #?", task: "t%" };
	assert.deepEqual(parseHash(formatHash(route)), route);
	for (const bad of ["", "#/nope", "#/review", "#/review/%E0%A4%A"]) assert.deepEqual(parseHash(bad), { view: "inbox" });
});

test("结果不明时重试复用幂等键和请求体，明确拒绝后换新键", async () => {
	const sent: { key: string; body: string; headers: Record<string, string> }[] = [];
	const replies = [0, 503, 200, 409, 200];
	let n = 0;
	const api = createApi({
		auth: () => ({ csrfToken: "c" }),
		uuid: () => `k${++n}`,
		fetch: async (_url, init) => {
			sent.push({ key: init.headers["idempotency-key"], body: init.body, headers: init.headers });
			const status = replies.shift()!;
			if (status === 0) throw new TypeError("offline");
			return new Response(JSON.stringify(status === 200 ? {} : { error: { code: "conflict", message: "旧版本" } }), { status });
		},
	});
	const call = (attentionMs: number) => api.write("/tasks/t/accept", { expectedVersion: 1, attentionMs });
	await assert.rejects(call(1), { status: 0 });
	await assert.rejects(call(2), { status: 503 });
	await call(3);
	await assert.rejects(call(4), { status: 409, message: "旧版本" });
	await call(5);
	assert.deepEqual(sent.map((s) => s.key), ["k1", "k1", "k1", "k2", "k3"]);
	assert.equal(sent[2]!.body, sent[0]!.body);
	assert.equal(sent[0]!.headers["x-csrf-token"], "c");
	replies.push(200);
	await api.login("t", "小林");
	assert.deepEqual(sent.at(-1)!.headers, { authorization: "Bearer t", "x-actor": encodeURIComponent("小林") } as never, "头只能是 Latin-1");
});

test("SSE 解析与带游标续传、reset", async () => {
	const messages: string[] = [];
	const feed = createSseParser((m) => messages.push(`${m.id}|${m.event}|${m.data}`));
	for (const c of ": hi\r\nid: 5\nevent: task\nda") feed(c);
	feed("ta: {}\n\nevent: reset\ndata: {}\n\n");
	assert.deepEqual(messages, ["5|task|{}", "5|reset|{}"]);
	assert.equal(backoffDelay(20, () => 1), 30_000);
	assert.ok(backoffDelay(0, () => 0) >= 250);

	const cursors: number[] = [];
	const statuses: string[] = [];
	let events = 0;
	let resets = 0;
	const chunks = ["id: 7\nevent: task\ndata: {\"taskId\":\"a\"}\n\n", "event: reset\ndata: {}\n\n"];
	await new Promise<void>((done) => {
		const stream = connectStream({
			delay: () => 1,
			open: async (since) => {
				cursors.push(since);
				if (cursors.length === 3) {
					stream.stop();
					done();
				}
				return new Response(chunks.shift() ?? "");
			},
			onEvent: () => events++,
			onReset: () => resets++,
			onStatus: (s) => statuses.push(s),
		});
	});
	assert.deepEqual(cursors, [0, 7, 7]);
	assert.deepEqual([events, resets], [1, 1]);
	assert.deepEqual(statuses.slice(0, 3), ["live", "retrying", "live"]);
});

test("进度把待审算完成；不可逆类别变了要重看风险区块", () => {
	assert.equal(progressText({ total: 3, byState: { accepted: 1, in_review: 1, running: 1 }, blocked: [{}] }), "2/3 已完成 · 1 个在等处理");
	const inspection = createInspection();
	inspection.record(card(), "risk");
	assert.equal(inspection.has(card({ irreversible: ["payment"] }), "risk"), false);
});

test("写请求可以带 keepalive 透传给 fetch", async () => {
	const inits: any[] = [];
	const api = createApi({
		fetch: (async (_: string, init: any) => (inits.push(init), new Response("{}"))) as any,
		auth: () => ({ token: "t" }), uuid: () => "k",
	});
	await api.write("/attention", { ms: 1 }, "POST", { keepalive: true });
	assert.equal(inits[0].keepalive, true);
	assert.equal(inits[0].method, "POST");
});

test("很小的费用和样本量写成读得懂的数", () => {
	assert.equal(formatUsd(0), "$0.00");
	assert.equal(formatUsd(0.0004), "< $0.01");
	assert.equal(formatUsd(1.2), "$1.20");
	assert.equal(formatSample({ unit: "points_per_hour", numerator: 3, denominator: 0.002206388888888889 }), "3 点 / 不到 1 分钟");
	assert.equal(formatSample({ unit: "points_per_hour", numerator: 0, denominator: 0 }), "0");
	assert.equal(formatSample({ unit: "usd", numerator: 0.0001, denominator: 2 }), "2");
	assert.equal(formatSample({ unit: "ratio", numerator: 18, denominator: 25 }), "18/25");
});

test("记忆纠正引起的重跑，时间线不说成要求修改", () => {
	const { text } = describeEvent({ at: 1, actor: { kind: "human", id: "lin" }, body: { type: "rerun.requested", summary: "记忆已纠正（mem_1）", memoryIds: ["mem_1"] } } as any);
	assert.equal(text, "记忆已纠正，自动重跑");
});

test("相同路径相同内容的改动合并，来源都记着；不同内容分开", async () => {
	const { mergeIdentical, groupByIntent: group } = await import("../web/tna/diff.js");
	const file = (taskId: string, text: string) => ({ path: "a.js", oldPath: "a.js", status: "added", artifactId: `art-${taskId}`, taskId, repo: `r-${taskId}`,
		hunks: [{ header: "@@", lines: [{ kind: "add", text }] }], notes: [], binary: false, additions: 1, deletions: 0, size: 1 });
	const merged = mergeIdentical([file("1", "x"), file("2", "x"), file("3", "y")] as any);
	assert.deepEqual(merged.map((f: any) => [f.sources.map((s: any) => s.taskId), f.artifactIds]), [[["1", "2"], ["art-1", "art-2"]], [["3"], ["art-3"]]]);
	const groups = group([{ intent: "甲", summary: "", artifactRefs: [], files: ["a.js"], taskId: "2" }, { intent: "乙", summary: "", artifactRefs: [], files: ["a.js"], taskId: "3" }] as any, merged);
	assert.deepEqual(groups.map((g: any) => [g.intent, g.files.length, g.missing.length]), [["甲", 1, 0], ["乙", 1, 0]]);
	// 几个子任务同名的意图合成一组
	const same = group([{ intent: "接入", summary: "甲做法", files: ["a.js"], taskId: "2" }, { intent: "接入", summary: "乙做法", files: ["a.js"], taskId: "3" }] as any, merged);
	assert.deepEqual(same.map((g: any) => [g.summary, g.files.length, g.missing.length]), [["甲做法；乙做法", 2, 0]]);
});

test("成对的增删行只标出中间变了的部分，按词对齐；几乎不相干的两行不标", () => {
	const marked = (...rows: [("del" | "add" | "context"), string][]) => {
		const lines = rows.map(([kind, text]) => ({ kind, text }));
		const parts = changedParts(lines);
		return lines.map((l) => parts.has(l) ? l.text.slice(...parts.get(l)!) : null);
	};
	assert.deepEqual(marked(["del", "const a = readRate(usd);"], ["add", "const a = loadRate(usd);"]), ["readRate", "loadRate"]);
	// 纯插入：删掉的那行没有要标的
	assert.deepEqual(marked(["del", "\tlog(`${total}`);"], ["add", "\tlog(`${total} (about ${euros})`);"]), [null, " (about ${euros})"]);
	// 缩进相同不算相同内容
	assert.deepEqual(marked(["del", "\t\treturn items;"], ["add", "\t\tawait save(order)"]), [null, null]);
	// 按顺序两两配对，多出来的行和隔着上下文的行不标
	assert.deepEqual(marked(["del", "x = 1;"], ["del", "y = 2;"], ["add", "x = 3;"], ["add", "y = 4;"], ["add", "y = 5;"]), ["1", "2", "3", "4", null]);
	assert.deepEqual(marked(["del", "x = 1;"], ["context", ""], ["add", "x = 2;"]), [null, null, null]);
});

test("保留我的修改：只套人改过的部分；复用的判据 id 不会给旧文字配上新命令", () => {
	const draft = (text: string, command: string, constraints: string[], subtaskGoal = "做甲") => ({
		version: 3,
		draft: {
			contract: {
				criteria: [{ id: "c1", text, check: "machine", command }, { id: "c2", text: "看页面", check: "human" }],
				constraints, budget: { timeMin: 60, costUsd: 5, interrupts: 3 }, autonomy: "L2",
			},
			subtasks: [{ key: "a", goal: subtaskGoal, repo: "r", criteriaIds: ["c1"], dependsOn: [] }],
		},
	});
	const old = draft("旧：单测通过", "npm test", ["别动样式"]);
	const next = draft("新：支付回归通过", "npm run all", ["别动样式", "不得修改支付模块"]);
	const base = contractForm(old);
	const untouched = contractForm(old);
	untouched.added = 1;
	assert.equal(contractEdited(base, untouched), false);

	const mine = contractForm(old);
	mine.criteria[0]!.text = "我改过的";
	mine.criteria.splice(1, 1);
	mine.constraints = "别动文案";
	mine.budget.costUsd = "9";
	assert.equal(contractEdited(base, mine), true);
	const merged = rebaseContract(base, mine, next);
	assert.deepEqual(merged.criteria.map((c) => [c.id, c.text, c.check, c.command]), [["c1", "新：支付回归通过", "machine", "npm run all"], [undefined, "我改过的", "human", undefined]]);
	assert.equal(merged.constraints, "不得修改支付模块\n别动文案");
	assert.deepEqual([merged.budget.costUsd, merged.budget.timeMin], ["9", "60"]);

	// 只改了预算：判据与约束原样跟新草案，请求里不再带它们
	const budgetOnly = contractForm(old);
	budgetOnly.budget.costUsd = "9";
	const request = confirmRequest(next, rebaseContract(base, budgetOnly, next), 1);
	assert.deepEqual(Object.keys(request).sort(), ["budget", "expectedVersion", "tookMs"]);
	assert.equal(batchEligibility({ risk: "R0", sampled: true, actions: ["accept"], mustInspect: [] }), "抽中复核，要单独审阅");
});

test("时间线：过程步骤折成一行，出问题的那条不折", () => {
	const at = 1;
	const ev = (seq: number, kind: string, body: Record<string, unknown>) => ({ seq, at, taskId: "t1", actor: { kind, id: "x" }, body }) as any;
	const items = foldEvents([
		ev(1, "human", { type: "contract.confirmed", contract: { criteria: [{}] } }),
		ev(2, "system", { type: "run.started" }),
		ev(3, "agent", { type: "evidence.attached", evidence: { ok: true } }),
		ev(4, "agent", { type: "evidence.attached", evidence: { ok: true } }),
		ev(5, "agent", { type: "evidence.attached", evidence: { ok: false, title: "回归", kind: "test" } }),
		ev(6, "system", { type: "usage.recorded" }),
		ev(7, "system", { type: "effect.settled", outcome: "done" }),
	]);
	assert.deepEqual(items.map((i: any) => [i.kind, i.seq]), [["event", 1], ["steps", 2], ["event", 5], ["steps", 7]], "用量流水不进过程");
	assert.equal((items[1] as any).label, "运行 1 次，收集证据 2 条");
	assert.equal((items[3] as any).label, "外部操作已完成", "没有可数的名目时直接写内容");
	const verifier = (conclusion: string) => foldEvents([ev(1, "verifier", { type: "verifier.reported", report: { conclusion, findings: [] } })])[0]!.kind;
	assert.deepEqual([verifier("pass"), verifier("reject")], ["steps", "event"], "独立验证没过必须单列");
});

test("侧栏：需要你跟收件箱走，子任务并在父任务里，项目筛选不藏起等人的提示", () => {
	const task = (id: string, over: Record<string, unknown> = {}) => ({ id, title: id, project: "p", state: "running", ball: "agent", updatedAt: 1, version: 1, ...over }) as any;
	const item = (id: string, taskId: string, category: string, over: Record<string, unknown> = {}) => ({ id, taskId, category, title: taskId, project: "p", ask: "", since: 0, ...over }) as any;
	const tasks = [
		task("a", { updatedAt: 1 }), task("b", { updatedAt: 2 }), task("child", { parent: "a" }), task("asked-child", { parent: "a", state: "waiting" }),
		task("done", { state: "accepted" }), task("r", { state: "in_review", project: "q" }), task("n"),
	];
	const items = [item("review:r", "r", "review", { project: "q" }), item("decision:asked-child:d", "asked-child", "decision"), item("notice:n", "n", "notice")];
	const all = sidebarGroups(tasks, items);
	assert.deepEqual(all.needs.map((t) => t.id), ["r", "asked-child"], "顺序照收件箱");
	assert.deepEqual(all.working.map((t) => t.id), ["b", "a", "n"], "最近更新的在前；通知不算等你");
	assert.deepEqual(all.settled.map((t) => t.id), ["done"]);
	const only = sidebarGroups(tasks, items, "p");
	assert.deepEqual(only.needs.map((t) => t.id), ["asked-child"]);
	assert.deepEqual([...only.waiting].sort(), ["p", "q"]);
	assert.deepEqual(items.map((i) => inboxRoute(i).view), ["review", "task", "task"]);
	assert.deepEqual(inboxRoute(item("contract:c", "c", "decision")), { view: "contract", id: "c" });
});

test("搜索：每个词都要命中，标题开头的在前；列表时间按天写", () => {
	const entries = [{ title: "修复登录表单", hint: "账户体系" }, { title: "登录加设备指纹", hint: "账户体系" }, { title: "对账单导出", hint: "支付中台", keywords: "Orders" }];
	assert.deepEqual(searchEntries("登录", entries).map((e) => e.title), ["登录加设备指纹", "修复登录表单"]);
	assert.deepEqual(searchEntries("账户 指纹", entries).map((e) => e.title), ["登录加设备指纹"]);
	assert.deepEqual(searchEntries(" orders ", entries).map((e) => e.title), ["对账单导出"]);
	assert.equal(searchEntries("", entries).length, 3);
	const now = new Date(2026, 2, 1, 0, 30).getTime();
	assert.deepEqual([formatWhen(new Date(2026, 2, 1, 0, 5).getTime(), now), formatWhen(new Date(2026, 1, 28, 23, 59).getTime(), now), formatWhen(new Date(2026, 1, 27, 9).getTime(), now)], ["00:05", "昨天", "2月27日"]);
});

// ── 链路与外观 ──

const span = (over: Partial<Span>): Span => ({ id: "x", taskId: "t", kind: "tool", name: "x", status: "ok", startedAt: 0, attrs: {}, ...over });

test("时间占用：每一刻只算给一处，有人干活就不算等，各段相加等于总时长", () => {
	const spans = [
		span({ id: "r", kind: "run", startedAt: 0, endedAt: 100 }),
		span({ id: "m", kind: "model", parentId: "r", startedAt: 10, endedAt: 60 }),
		span({ id: "a", parentId: "r", startedAt: 50, endedAt: 80 }),
		span({ id: "h", kind: "human", startedAt: 90, endedAt: 200 }),
		span({ id: "q", kind: "queue", startedAt: 250, status: "running" }),
	];
	const { total, lanes } = breakdown(spans, 300);
	assert.equal(total, 300);
	assert.deepEqual(lanes, { human: 100, model: 40, tool: 30, system: 30, queue: 50, idle: 50 });
	assert.equal(Object.values(lanes).reduce((a, b) => a + b), total);
	assert.equal(breakdown([], 5).total, 0);
});

test("坐标：长等待压窄并报出断口，顺序不乱；可以按真实比例画", () => {
	const hour = 3_600_000;
	const spans = [
		span({ id: "a", startedAt: 0, endedAt: 60_000 }), span({ id: "h", kind: "human", startedAt: 60_000, endedAt: 5 * hour }),
		span({ id: "b", startedAt: 5 * hour, endedAt: 5 * hour + 60_000 }),
	];
	const scale = createScale(spans, 6 * hour);
	assert.equal(scale.breaks.length, 1);
	assert.deepEqual([scale.breaks[0]!.from, scale.breaks[0]!.to], [60_000, 5 * hour]);
	const xs = [0, 30_000, 60_000, 2 * hour, 5 * hour, 5 * hour + 60_000].map(scale.at);
	assert.deepEqual(xs, [...xs].sort((a, b) => a - b));
	assert.ok(scale.at(60_000) > 0.4, "干活的部分占大头");
	assert.ok(Math.abs(scale.at(scale.to) - 1) < 1e-9);
	assert.ok(createScale(spans, 6 * hour, { compress: false }).at(60_000) < 0.01);
	assert.equal(createScale([span({ kind: "human", startedAt: 0, endedAt: hour })], hour).breaks.length, 0, "只有等待时没有什么可突出的");
});

test("步骤树：找不到父级的提到最上层；用量不重复计", () => {
	const spans = [
		span({ id: "r", kind: "run", attrs: { inputTokens: 100, costUsd: 1 } }), span({ id: "m", kind: "model", parentId: "r", startedAt: 1, attrs: { inputTokens: 100, costUsd: 1 } }),
		span({ id: "v", kind: "model", parentId: "gone", startedAt: 2, attrs: { inputTokens: 7, costUsd: 0.5 } }), span({ id: "self", parentId: "self", startedAt: 3 }),
	];
	const tree = buildTree(spans);
	assert.deepEqual(tree.map((n) => n.span.id), ["r", "v", "self"]);
	assert.deepEqual(tree[0]!.children.map((n) => n.span.id), ["m"]);
	const usage = usageOf(spans);
	assert.deepEqual([usage.inputTokens, usage.costUsd, usage.modelCalls, usage.toolCalls], [107, 1.5, 2, 1]);
	assert.deepEqual(filterSpans([span({ status: "denied" }), span({ status: "ok" })], "bad").length, 1);
});

test("链路文案：时长保留两级单位；没登记的字段用原名；日志断开要点名", () => {
	assert.deepEqual([0, 999, 3200, 59_960, 252_000, 3_600_000, 9_600_000, 90_000_000].map(formatSpan), ["0 毫秒", "999 毫秒", "3.2 秒", "1 分", "4 分 12 秒", "1 小时", "2 小时 40 分", "1 天 1 小时"]);
	assert.deepEqual(detailRows(span({ attrs: { zzz: 1, command: "ls", firstTokenMs: 1200, path: "" } })), [["命令", "ls"], ["首字用时", "1.2 秒"], ["zzz", "1"]]);
	assert.match(describeSpan(span({ kind: "constructor", status: "toString", name: "甲", endedAt: 5 }), 9), /constructor · 甲 · toString · 5 毫秒/);
	assert.match(chainSummary([{ title: "甲", events: 3, chain: { ok: false, brokenAt: 2 } }]).text, /「甲」.*第 2 条/);
	assert.equal(chainSummary([{ title: "甲", events: 3, chain: { ok: true } }]).ok, true);
});

test("外观：不认识的配色和坏数据退回默认；列表与服务端一致", () => {
	const base = { theme: "graphite", mode: "auto", glass: true, lang: "auto", notify: true };
	assert.deepEqual(normalizeAppearance({ theme: "constructor", mode: 3, glass: "no", lang: "fr", notify: 1 }), base);
	assert.deepEqual(normalizeAppearance(null), base);
	assert.deepEqual(normalizeAppearance({ theme: "rose", mode: "dark", glass: false, lang: "en", notify: false }), { theme: "rose", mode: "dark", glass: false, lang: "en", notify: false });
	assert.deepEqual(Object.keys(THEMES), [...SERVER_THEMES]);
});

test("5xx 的报错带请求编号，4xx 不带", async () => {
	const reply = (status: number) => async () => new Response(JSON.stringify({ error: { code: "x", message: "服务出错" } }), { status, headers: { "x-request-id": "req-7" } });
	const make = (status: number) => createApi({ fetch: reply(status) as any, auth: () => ({}), uuid: () => "u" });
	await assert.rejects(make(500).get("/x"), { message: "服务出错（请求编号 req-7）" });
	await assert.rejects(make(404).get("/x"), { message: "服务出错" });
});

test("度量：有数字目标又有数据才判断；纵轴上限取整到好读的数", () => {
	const goal = { op: ">=", value: 0.9 };
	assert.deepEqual([goalState({ value: 0.9, goal }), goalState({ value: 0.89, goal }), goalState({ value: null, goal }), goalState({ value: 1 })], ["met", "missed", undefined, undefined]);
	assert.equal(goalState({ value: 0, goal: { op: "<=", value: 0 } }), "met");
	assert.deepEqual([niceMax(0.72, "ratio"), niceMax(0.03, "ratio"), niceMax(9.4, "points_per_hour"), niceMax(95_000, "ms"), niceMax(0, "count")], [1, 0.05, 10, 300_000, 1]);
	assert.equal(formatMetric({ unit: "points_per_hour", value: 0.0712 }), "0.071 点/小时");
});
test("管理页每一块有自己的地址", () => {
	assert.deepEqual(parseHash("#/admin/billing"), { view: "admin", id: "billing" });
	assert.deepEqual(parseHash("#/admin"), { view: "admin" });
	assert.equal(formatHash({ view: "admin", id: "tokens" }), "#/admin/tokens");
});

test("分工：没拆的拆成几步，默认一步接一步；每步的 agent 随请求发出", () => {
	const plain = { version: 1, draft: { ...task().draft, subtasks: [], scope: { resources: [{ kind: "repo", id: "r", access: "write" }, { kind: "repo", id: "ref", access: "read" }] } } };
	const form = contractForm(plain);
	assert.equal(confirmRequest(plain, form, 1).subtasks, undefined);
	splitTask(form, plain.draft);
	assert.match(contractProblem(plain, form), /没写目标/);
	Object.assign(form.subtasks[0]!, { goal: "后端", executor: "codex" });
	Object.assign(form.subtasks[1]!, { goal: "前端", executor: "claude/opus" });
	addSubtask(form, plain.draft, { goal: "测试" });
	assert.deepEqual(confirmRequest(plain, form, 1).subtasks, [
		{ key: "s1", goal: "后端", repo: "r", criteriaIds: [], dependsOn: [], executor: { agent: "codex" } },
		{ key: "s2", goal: "前端", repo: "r", criteriaIds: [], dependsOn: ["s1"], executor: { agent: "claude", model: "opus" } },
		{ key: "s3", goal: "测试", repo: "r", criteriaIds: [], dependsOn: ["s2"] },
	]);
	assert.deepEqual(orderOptions(form, form.subtasks[0]), [["", "不用等"]], "排在它后面的不能选，会绕成圈");
	assert.deepEqual(orderOptions(form, form.subtasks[2]).map(([v]) => v), ["", "s1", "s2"]);
	// 去掉中间一步，后面的接到前面去
	dropSubtask(form, form.subtasks[1]);
	assert.deepEqual(form.subtasks.map((s) => [s.key, s.dependsOn]), [["s1", []], ["s3", ["s1"]]]);
	dropSubtask(form, form.subtasks[1]);
	assert.match(contractProblem(plain, form), /只有一个子任务就不用拆/);
	dropSubtask(form, form.subtasks[0]);
	assert.equal(contractProblem(plain, form), "");
	assert.equal(confirmRequest(plain, form, 1).subtasks, undefined);
});

test("分工：几个仓库就各做各的；不做草案里的一步，后面的接它前面那步", () => {
	const scope = { resources: ["web", "api"].map((id) => ({ kind: "repo", id, access: "write" })) };
	const form = contractForm({ version: 1, draft: { ...task().draft, subtasks: [] } });
	splitTask(form, { subtasks: [], scope });
	assert.deepEqual(form.subtasks.map((s) => [s.repo, s.dependsOn]), [["web", []], ["api", []]]);
	assert.deepEqual([...droppedRepos({ subtasks: [], scope }, { subtasks: form.subtasks.slice(0, 1) })], ["api"]);

	const chain = task();
	chain.draft.subtasks.push({ key: "c", goal: "做丙", repo: "r", criteriaIds: [], dependsOn: ["b"] } as never);
	const kept = contractForm(chain);
	dropSubtask(kept, kept.subtasks[1]);
	assert.deepEqual((confirmRequest(chain, kept, 1).subtasks as any[]).map((s) => [s.key, s.dependsOn]), [["a", []], ["c", ["a"]]]);
	// 草案在编辑时更新：选好的 agent、先后和自己加的一步都留着
	const base = contractForm(chain);
	const mine = contractForm(chain);
	mine.subtasks[0]!.executor = "codex";
	mine.subtasks[2]!.dependsOn = ["a"];
	addSubtask(mine, chain.draft, { goal: "做丁" });
	const next = rebaseContract(base, mine, { ...chain, version: 4 });
	assert.deepEqual(next.subtasks.map((s) => [s.goal, s.executor, s.dependsOn]), [["做甲", "codex", []], ["做乙", "", ["a"]], ["做丙", "", ["a"]], ["做丁", "", ["c"]]]);
});

test("任务页的最近步骤：只列动作、取最新几条，计时从最后一次运行算起", () => {
	const spans = [
		span({ id: "old", kind: "run", startedAt: 0 }),
		span({ id: "run", kind: "run", startedAt: 100 }),
		span({ id: "wait", kind: "human", startedAt: 150 }),
		...["tool", "model", "check", "diff", "tool", "tool"].map((kind, i) => span({ id: `s${i}`, kind: kind as Span["kind"], startedAt: 200 + i })).reverse(),
	];
	const { steps, since } = liveSteps(spans);
	assert.deepEqual(steps.map((s) => s.id), ["s1", "s2", "s3", "s4", "s5"]);
	assert.equal(since, 100);
	assert.deepEqual(liveSteps([spans[1]!]).steps, []);
	assert.equal(stepLabel({ name: "bash npm test", attrs: { tool: "bash", command: "npm test", path: "a" } }), "npm test");
	assert.equal(stepLabel({ name: "read /w/CHANGELOG.md", attrs: { tool: "read", path: "/w/CHANGELOG.md" } }), "read CHANGELOG.md");
	assert.equal(stepLabel({ name: "gpt-x", attrs: {} }), "gpt-x");
});
