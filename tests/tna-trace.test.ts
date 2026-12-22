import assert from "node:assert/strict";
import { createServer } from "node:http";
import type { AddressInfo } from "node:net";
import { describe, test } from "node:test";
import { OpenAiModelClient } from "../src/tna/orchestrator/model-client.ts";
import { createTna } from "../src/tna/orchestrator/wiring.ts";
import { mask, type SpanRecord, traceIdOf } from "../src/tna/trace/store.ts";
import { percentile, settleLost, summarize, type TimelineSpan, toOtlp, waitsOf } from "../src/tna/trace/timeline.ts";
import type { TaskEvent, TaskEventBody } from "../src/tna/types.ts";
import { confirmed, createTask, harness as apiHarness, HUMAN, toReview } from "./tna-api-fixture.test.ts";
import { alice, harness, type Harness, type HarnessOptions } from "./fixtures/tna-fakes.ts";

async function withApp(body: (h: Harness) => Promise<void>, options: HarnessOptions = {}): Promise<void> {
	const h = harness(options);
	await h.app.start();
	try {
		await body(h);
	} finally {
		await h.close();
	}
}
const spansOf = (h: Harness, id: string) => h.app.trace.forTask("t1", id).spans;
const pick = (spans: SpanRecord[], kind: string) => spans.filter((s) => s.kind === kind);

describe("采集", () => {
	test("从委派到交付，每一步都有记录且挂在正确的位置", () => withApp(async (h) => {
		h.executor.script = async (run) => {
			const { onStep, onUsage } = run.hooks;
			h.clock.at += 800;
			onStep!({ kind: "model", phase: "first" });
			h.clock.at += 200;
			onStep!({ kind: "model", phase: "end" });
			onUsage({ inputTokens: 100, outputTokens: 20, cacheReadTokens: 0, costUsd: 0.1, activeMs: 1000 });
			onStep!({ kind: "tool", phase: "start", callId: "c1", tool: "bash", command: "npm  test\n--silent" });
			h.clock.at += 3000;
			onStep!({ kind: "tool", phase: "end", callId: "c1", tool: "bash", ok: true });
			onStep!({ kind: "tool", phase: "start", callId: "c2", tool: "bash", command: "rm -rf /" });
			onStep!({ kind: "denied", callId: "c2", denial: { tool: "bash", command: "rm -rf /", rule: "no-rm", reason: "危险" } });
			onStep!({ kind: "tool", phase: "end", callId: "c2", tool: "bash", ok: false });
			run.write("src/a.ts", "a");
			return run.complete({});
		};
		const id = await h.run();
		h.accept(id);
		await h.idle();
		const spans = spansOf(h, id);
		assert.deepEqual([...new Set(spans.map((s) => s.kind))].sort(), ["check", "context", "deliver", "diff", "draft", "model", "route", "run", "tool", "verify"]);
		assert.ok(spans.every((s) => s.status !== "running" && s.endedAt !== undefined), "都有结论");

		const [run] = pick(spans, "run");
		assert.equal(run!.runId, h.task(id).currentRunId);
		assert.deepEqual([run!.status, run!.attrs.inputTokens, run!.attrs.costUsd], ["ok", 100, 0.1]);
		const [turn] = pick(spans, "model");
		assert.equal(turn!.parentId, run!.id);
		assert.deepEqual([turn!.endedAt! - turn!.startedAt, turn!.attrs.firstTokenMs, turn!.attrs.outputTokens], [1000, 800, 20]);
		const [ok, denied] = pick(spans, "tool");
		assert.deepEqual([ok!.name, ok!.status, ok!.endedAt! - ok!.startedAt], ["bash npm test --silent", "ok", 3000]);
		assert.deepEqual([denied!.status, denied!.attrs.rule], ["denied", "no-rm"], "随后的「失败」不能盖掉「被拦下」");

		const [verify] = pick(spans, "verify");
		assert.equal(pick(spans, "check")[0]!.parentId, verify!.id);
		assert.equal(verify!.attrs.verifier, "pass");
		assert.equal(pick(spans, "route")[0]!.attrs.action, "new");
		assert.equal(pick(spans, "deliver")[0]!.attrs.commit, h.task(id).delivery[0]!.commit);
	}));

	test("检查不过、交付失败、运行失败都留下出错的一步和原因", () => withApp(async (h) => {
		h.executor.execResult = () => ({ code: 1, stdout: "", stderr: "boom", timedOut: false });
		h.deliverer.fail = new Error("远端拒绝");
		const id = await h.run();
		const checks = pick(spansOf(h, id), "check");
		assert.equal(checks.length, 3, "两次自动重做也各有一次检查");
		assert.ok(checks.every((c) => c.status === "error" && c.attrs.exitCode === 1));
		h.accept(id);
		await h.idle();
		assert.deepEqual(pick(spansOf(h, id), "deliver").map((s) => [s.status, s.attrs.error])[0], ["error", "远端拒绝"]);

		h.executor.script = async (run) => {
			run.hooks.onStep!({ kind: "tool", phase: "start", callId: "x", tool: "bash", command: "sleep" });
			return { kind: "failed", reason: "模型网关返回 502" };
		};
		const bad = await h.run("另一个");
		const spans = spansOf(h, bad);
		assert.deepEqual([pick(spans, "run")[0]!.status, pick(spans, "run")[0]!.attrs.error], ["error", "模型网关返回 502"]);
		assert.equal(pick(spans, "tool")[0]!.status, "cancelled", "没等到结果的工具不留在「进行中」");
	}));

	test("一轮回复收完才报错：改的是这一轮；没有开头的报错单独记一轮", () => withApp(async (h) => {
		h.executor.script = async (run) => {
			const { onStep } = run.hooks;
			onStep!({ kind: "model", phase: "first" });
			onStep!({ kind: "model", phase: "end" });
			onStep!({ kind: "model", phase: "error", message: "overloaded" });
			onStep!({ kind: "model", phase: "error", message: "again" });
			return { kind: "failed", reason: "again" };
		};
		const id = await h.run();
		assert.deepEqual(pick(spansOf(h, id), "model").map((s) => [s.status, s.attrs.error]), [["error", "overloaded"], ["error", "again"]]);
	}));

	test("进程被杀后接回同一次运行：不产生第二条，用量接着累加，补报的步骤有标记", () => withApp(async (h) => {
		let finish = () => {};
		const gate = new Promise<void>((r) => { finish = r; });
		h.executor.script = async (run) => {
			run.hooks.onStep!({ kind: "tool", phase: "start", callId: "c1", tool: "bash", command: "make" });
			run.hooks.onUsage({ inputTokens: 100, outputTokens: 0, cacheReadTokens: 0, costUsd: 0, activeMs: 1 });
			await gate;
			run.hooks.onStep!({ kind: "tool", phase: "start", callId: "c1", tool: "bash", command: "make", replayed: true });
			run.hooks.onStep!({ kind: "tool", phase: "end", callId: "c1", tool: "bash", ok: true, replayed: true });
			run.hooks.onStep!({ kind: "tool", phase: "end", callId: "c2", tool: "bash", command: "ls", ok: true, replayed: true });
			run.hooks.onUsage({ inputTokens: 5, outputTokens: 0, cacheReadTokens: 0, costUsd: 0, activeMs: 1 });
			run.write("a", "a");
			return run.complete({});
		};
		const id = await h.delegate();
		h.confirm(id);
		await h.until(() => spansOf(h, id).some((s) => s.kind === "tool"));
		await h.crash();
		h.clock.at += 60_000;
		const app = h.open();
		assert.deepEqual(pick(app.trace.forTask("t1", id).spans, "run").map((s) => [s.status, s.endedAt]), [["lost", undefined]]);
		await app.start();
		await h.until(() => pick(spansOf(h, id), "run")[0]!.status === "running");
		finish();
		await h.idle();
		const spans = spansOf(h, id);
		assert.deepEqual(pick(spans, "run").map((s) => [s.status, s.attrs.inputTokens, s.attrs.resumed]), [["ok", 105, true]]);
		assert.deepEqual(pick(spans, "tool").map((s) => [s.name, s.status, s.attrs.replayed]), [["bash make", "ok", undefined], ["bash ls", "ok", true]]);
	}));

	test("起草与归属的模型调用挂在各自那一步下，并把 traceparent 带给模型网关", async () => {
		const seen: string[] = [];
		const server = createServer((req, res) => {
			seen.push(String(req.headers.traceparent));
			res.writeHead(500).end();
		});
		await new Promise<void>((r) => server.listen(0, "127.0.0.1", r));
		const h = harness();
		h.db.close();
		const { draft: _d, route: _r, verify: _v, ...options } = h.options();
		const drafter = new OpenAiModelClient({ baseUrl: `http://127.0.0.1:${(server.address() as AddressInfo).port}`, token: "x", model: "m" });
		h.app = createTna({ ...options, models: { drafter } });
		await h.app.start();
		try {
			const id = (await h.app.postMessage(alice, { text: "修复登录超时", project: "web", kind: "task" })).taskId!;
			await h.idle();
			const spans = spansOf(h, id);
			const [draft] = pick(spans, "draft");
			const [model] = pick(spans, "model");
			assert.deepEqual([model!.parentId, model!.status, model!.attrs.error], [draft!.id, "error", "模型网关返回 500"]);
			assert.equal(draft!.status, "ok", "模型不可用时退回模板，起草本身没有失败");
			assert.deepEqual(seen, [`00-${traceIdOf("t1", id)}-${model!.id}-01`]);
		} finally {
			await h.close();
			await new Promise((r) => server.close(r));
		}
	});

	test("凭据不进链路；写不进库也不影响任务", () => withApp(async (h) => {
		const secret = `ghp_${"a1".repeat(20)}`;
		assert.ok(!mask(`curl -H "Authorization: Bearer ${"x".repeat(20)}" https://u:${secret}@h`).includes("a1a1"));
		h.executor.script = async (run) => {
			run.hooks.onStep!({ kind: "tool", phase: "start", callId: "c", tool: "bash", command: `git push https://x:${secret}@github.com/a/b` });
			run.write("a", "a");
			h.db.raw.exec("ALTER TABLE tna_spans RENAME TO broken");
			run.hooks.onStep!({ kind: "tool", phase: "end", callId: "c", tool: "bash", ok: true });
			return run.complete({});
		};
		const original = console.error;
		console.error = () => {};
		try {
			const id = await h.run();
			assert.equal(h.task(id).state, "in_review", h.task(id).failure?.reason);
			assert.ok(!JSON.stringify(h.db.all("SELECT * FROM broken")).includes(secret));
		} finally {
			console.error = original;
			h.db.raw.exec("ALTER TABLE broken RENAME TO tna_spans");
		}
	}));
});

describe("整理", () => {
	const events = (...list: [number, TaskEventBody, string?][]): TaskEvent[] => list.map(([at, body, who], i) => ({
		tenantId: "t", taskId: "k", seq: i + 1, gseq: i + 1, at, actor: { kind: who ? "human" : "system", id: who ?? "sys" }, body, prevHash: "", hash: "",
	}));
	const body = (type: string, rest: object = {}) => ({ type, ...rest }) as unknown as TaskEventBody;

	test("由事件推出等人与排队；进行中的没有结束时间", () => {
		const list = events(
			[0, body("contract.drafted")], [5, body("contract.drafted")], [10, body("contract.confirmed"), "lin"], [14, body("run.started")],
			[20, body("decision.requested", { request: { id: "d1", question: "选哪个？" } })], [50, body("decision.resolved", { requestId: "d1", status: "resolved" }), "lin"],
			[60, body("review.ready")], [90, body("changes.requested"), "wu"], [95, body("run.started")], [99, body("review.ready")],
		);
		assert.deepEqual(waitsOf("tr", "k", list).map((s) => [s.kind, s.name, s.startedAt, s.endedAt, s.status, s.attrs.by]), [
			["human", "确认契约", 5, 10, "ok", "lin"], ["queue", "等执行槽", 10, 14, "ok", undefined],
			["human", "选哪个？", 20, 50, "ok", "lin"], ["human", "审阅结果", 60, 90, "ok", "wu"],
			["queue", "等执行槽", 90, 95, "ok", undefined], ["human", "审阅结果", 99, undefined, "running", undefined],
		]);
		assert.ok(!waitsOf("tr", "k", list, { parent: true }).some((s) => s.kind === "queue"), "需求自己不排队");
		assert.deepEqual(waitsOf("tr", "k", [...list, ...events([120, body("task.cancelled")])]).at(-1)!.status, "cancelled");
	});

	const span = (over: Partial<TimelineSpan>): TimelineSpan => ({ id: "a", traceId: "t", taskId: "k", kind: "tool", name: "n", status: "ok", startedAt: 0, attrs: {}, ...over });

	test("断掉的步骤以最后一个子步骤为下界，仍标为中断", () => {
		const out = settleLost([span({ id: "p", kind: "run", status: "lost", startedAt: 10 }), span({ id: "c", parentId: "p", startedAt: 20, endedAt: 35 })]);
		assert.deepEqual([out[0]!.endedAt, out[0]!.status], [35, "lost"]);
	});

	test("分位数、分桶与出错计数；被拦下与补报的不算进延迟", () => {
		assert.deepEqual([percentile([], 0.5), percentile([7], 0.95), percentile([1, 2, 3, 4], 0.5), percentile([1, 2, 3, 4], 0.95)], [null, 7, 2, 4]);
		const rows = [
			span({ startedAt: 1, endedAt: 11 }), span({ startedAt: 60, endedAt: 90, status: "error" }), span({ startedAt: 99, endedAt: 99, status: "denied" }),
			span({ startedAt: 50, endedAt: 50, attrs: { replayed: true } }), span({ startedAt: 70, status: "running" }), span({ startedAt: -5, endedAt: 1 }),
		] as SpanRecord[];
		const { kinds, series, denied } = summarize(rows, 0, 100, 2);
		assert.deepEqual(kinds, [{ kind: "tool", count: 5, failed: 1, p50: 10, p95: 30, max: 30 }]);
		assert.deepEqual(series.map((b) => [b.count, b.failed]), [[1, 0], [4, 1]]);
		assert.equal(denied, 1);
	});

	test("OTLP：id、时间与状态符合规范，进行中的不导出", () => {
		const out = toOtlp([span({ id: "b".repeat(16), traceId: "a".repeat(32), startedAt: 1_700_000_000_123, endedAt: 1_700_000_000_456, status: "error", attrs: { exitCode: 1, costUsd: 0.5 } }), span({ status: "running" })]);
		const { spans } = out.resourceSpans[0]!.scopeSpans[0]!;
		assert.equal(spans.length, 1);
		assert.deepEqual([spans[0]!.startTimeUnixNano, spans[0]!.status.code], ["1700000000123000000", 2]);
		assert.deepEqual(spans[0]!.attributes.at(-1), { key: "costUsd", value: { doubleValue: 0.5 } });
	});
});

describe("接口", () => {
	test("父任务带上看得见的子任务；概览只数看得见的；事件被改过能查出来", async () => {
		const h = await apiHarness();
		try {
			const { app, db } = h;
			const parent = createTask(app, "alice", "alpha", "父需求", { kind: "requirement" });
			const child = createTask(app, "alice", "alpha", "子任务", { parent: parent.id });
			const secret = createTask(app, "carol", "vaultproj", "SECRET-TITLE");
			confirmed(app, parent.id);
			toReview(app, child.id);
			app.trace.begin(app.store.get(HUMAN("alice"), child.id), { kind: "check", name: "单测" }).end("error", { error: "退出码 1" });
			app.trace.begin(app.store.get(HUMAN("alice"), child.id), { kind: "run", name: "执行" });
			app.trace.begin(app.store.get(HUMAN("carol"), secret.id), { kind: "run", name: "SECRET-RUN" }).end("error");

			const { body } = await h.call("bob", "GET", `/tasks/${parent.id}/trace`);
			assert.deepEqual(body.tasks.map((t: { id: string; chain: object }) => [t.id, t.chain]), [[parent.id, { ok: true }], [child.id, { ok: true }]]);
			assert.ok(body.spans.every((s: { traceId: string }) => s.traceId === body.traceId), "整棵树是同一条 trace");
			assert.ok(body.spans.some((s: { kind: string; name: string }) => s.kind === "human" && s.name === "审阅结果"));

			const seen = await h.call("bob", "GET", "/observability");
			assert.ok(!seen.text.includes("SECRET"));
			assert.deepEqual(seen.body.failures.map((f: { name: string; detail: string }) => [f.name, f.detail]), [["单测", "退出码 1"]]);
			assert.deepEqual(seen.body.running.map((f: { name: string }) => f.name), ["执行"]);
			assert.equal((await h.call("bob", "GET", "/observability?project=vaultproj")).status, 404);
			assert.equal((await h.call("bob", "GET", "/observability?hours=0")).status, 400);

			assert.deepEqual((await h.call("bob", "GET", "/observability/integrity")).body.broken, []);
			db.raw.exec("DROP TRIGGER tna_task_events_no_update");
			db.run("UPDATE tna_task_events SET actor=? WHERE task_id=? AND seq=1", JSON.stringify({ kind: "human", id: "mallory" }), child.id);
			const tampered = await h.call("bob", "GET", "/observability/integrity");
			assert.deepEqual(tampered.body.broken, [{ task: { id: child.id, title: "子任务" }, brokenAt: 1 }]);
		} finally {
			await h.close();
		}
	});

	test("界面偏好按人保存，非法取值拒绝；每个响应带请求编号", async () => {
		const h = await apiHarness();
		try {
			assert.equal((await h.call("alice", "GET", "/me/preferences")).body.preferences, null);
			const mine = { theme: "dusk", mode: "dark", glass: false };
			assert.deepEqual((await h.call("alice", "POST", "/me/preferences", mine)).body.preferences, mine);
			assert.deepEqual((await h.call("alice", "GET", "/me/preferences")).body.preferences, mine);
			assert.equal((await h.call("bob", "GET", "/me/preferences")).body.preferences, null);
			const bad = await h.call("alice", "POST", "/me/preferences", { ...mine, theme: "url(//evil)" });
			assert.equal(bad.status, 400);
			assert.match(bad.headers.get("x-request-id") ?? "", /^[0-9a-f]{12}$/);
		} finally {
			await h.close();
		}
	});
});
