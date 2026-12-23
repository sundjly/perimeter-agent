/** 审阅相关接口：方案稿的沙箱、接管路径只给本机、活预览与推送的开关。 */
import assert from "node:assert/strict";
import { test, type TestContext } from "node:test";
import { LivePreviews } from "../src/tna/evidence/live.ts";
import { EvidenceService } from "../src/tna/evidence/service.ts";
import type { WorkspaceRef } from "../src/tna/orchestrator/commands.ts";
import { confirmed, createTask, DEMO, harness, HUMAN, SYSTEM, toReview } from "./tna-api-fixture.test.ts";
import { evidenceRepo, page, SITE_SERVER } from "./fixtures/tna-evidence-repo.ts";

const PNG = Buffer.from("iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mNk+M9QDwADhgGAWjR9awAAAABJRU5ErkJggg==", "base64");

test("方案稿：图片与文字当附件给；HTML 只能经沙箱地址看，跑不了脚本也出不了网", async (t) => {
	const h = await harness();
	t.after(() => h.close());
	const task = createTask(h.app, "alice", "alpha", "选方案");
	const put = (body: string | Uint8Array, type?: string) => h.db.putBlob("t1", body, type);
	confirmed(h.app, task.id);
	h.app.store.append(SYSTEM(), task.id, [{ type: "run.started", runId: "r1", manifestId: "ctx_none", model: "m", reason: "first" }, { type: "decision.requested", request: {
		id: "d1", taskId: task.id, question: "哪版？", recommended: 0, reversible: true, kind: "choice", status: "open", createdAt: 1, timeout: { afterMin: 60, defaultOption: "keep_waiting" }, options: [
			{ label: "甲", consequence: "1", preview: { kind: "html", blob: put("<script>alert(1)</script><b>稿</b>", "text/plain; charset=utf-8"), path: "a.html" } },
			{ label: "乙", consequence: "2", preview: { kind: "image", blob: put(PNG, "image/png"), path: "b.png" } },
			{ label: "丙", consequence: "3" },
		],
	} } as never]);
	const at = (i: number) => `/tasks/${task.id}/decisions/d1/options/${i}`;
	const image = await h.call("alice", "GET", at(1));
	assert.equal(image.headers.get("content-type"), "image/png");
	const source = await h.call("alice", "GET", at(0));
	assert.match(source.headers.get("content-type")!, /^text\/plain/);
	assert.match(source.headers.get("content-disposition")!, /attachment/);
	for (const missing of [at(2), at(7), `/tasks/${task.id}/decisions/nope/options/0`]) assert.equal((await h.call("alice", "GET", missing)).status, 404, missing);
	assert.equal((await h.call("alice", "POST", `${at(1)}/open`)).status, 400);
	assert.equal((await h.call("carol", "POST", `${at(0)}/open`)).status, 404);

	const { url } = (await h.call("alice", "POST", `${at(0)}/open`)).body;
	assert.match(url, /^\/tna-sandbox\/[\w-]{43}$/);
	const res = await fetch(h.base + url);
	const csp = res.headers.get("content-security-policy")!;
	assert.equal(res.status, 200);
	assert.match(csp, /^sandbox; default-src 'none'/);
	assert.ok(!/script|allow-|https?:/.test(csp), csp);
	assert.match(csp, /frame-ancestors 'self'/);
	assert.equal(res.headers.get("x-frame-options"), null);
	assert.equal((await fetch(`${h.base}/tna-sandbox/${"a".repeat(43)}`)).status, 404);
	assert.equal((await fetch(`${h.base}/tna/`)).headers.get("x-frame-options"), "DENY", "别的页面照旧不许嵌");
});

test("留言可以指到截图上的一块；范围之外的坐标不收", async (t) => {
	const h = await harness();
	t.after(() => h.close());
	const task = createTask(h.app, "alice", "alpha", "x");
	const send = (region: unknown) => h.call("alice", "POST", `/tasks/${task.id}/comments`, { text: "太小", anchor: { artifactId: "a1", path: "/login", region, viewport: { width: 390, height: 844 } } });
	const region = { x: 0.1, y: 0.2, w: 0.3, h: 0.04 };
	assert.equal((await send(region)).status, 200);
	assert.deepEqual((h.calls.at(-1)!.args[1] as { anchor: { region: unknown } }).anchor.region, region);
	for (const bad of [{ ...region, x: 1.2 }, { ...region, w: -1 }, { x: 0, y: 0 }]) assert.equal((await send(bad)).status, 400);
});

async function withServices(t: TestContext, demo: boolean) {
	const repo = evidenceRepo({ "server.mjs": SITE_SERVER, "index.html": page("旧") }, { "index.html": page("新版") });
	const evidence = new EvidenceService({ workspaceRoot: repo.workspaceRoot, repos: { web: { source: repo.source } }, policy: { evaluate: () => ({ decision: "allow" }) } });
	const previews = new LivePreviews(evidence);
	const ref = (): WorkspaceRef => {
		const { baseCommit, tree } = repo.snapshot();
		return { repo: "web", sessionRef: "s1", config: { preview: { command: "node server.mjs", url: "http://127.0.0.1:{port}", paths: ["/"] } }, submitted: { baseCommit, tree } };
	};
	const h = await harness({ ...(demo ? { auth: DEMO } : {}), review: { workspace: ref, workspacePath: (r) => evidence.workspacePath(r), previews } });
	t.after(async () => {
		await previews.close();
		await h.close();
		repo.close();
	});
	const call = async (method: string, path: string, headers: Record<string, string> = {}) => {
		const res = await fetch(`${h.base}/api/v1${path}`, { method, headers: { authorization: demo ? "Bearer demo-shared-token" : "Bearer alice:t1", ...(demo ? { "x-actor": "alice" } : {}), ...headers } });
		return { status: res.status, body: await res.json() as any };
	};
	return { h, repo, call };
}

test("活预览：只有待审阅的能开；离开待审阅就停", async (t) => {
	const { h, call } = await withServices(t, false);
	const task = createTask(h.app, "alice", "alpha", "x");
	const at = `/tasks/${task.id}/preview`;
	assert.deepEqual((await call("GET", at)).body, { available: false, sameMachine: true, state: "off" });
	assert.equal((await call("POST", at)).status, 409);
	toReview(h.app, task.id);
	assert.equal((await call("GET", at)).body.available, true);
	assert.equal((await call("POST", at)).body.state, "starting");
	let live: any;
	for (let i = 0; i < 300 && live?.state !== "running"; i++) {
		await new Promise((r) => setTimeout(r, 20));
		live = (await call("GET", at, { "x-forwarded-for": "10.0.0.8" })).body;
	}
	assert.equal(live.state, "running");
	assert.equal(live.sameMachine, false, "经代理来的看不到回环地址，界面要给转发命令");
	assert.match(await (await fetch(live.urls[0])).text(), /新版/);
	h.app.store.append(HUMAN("alice"), task.id, [{ type: "changes.requested", summary: "改", commentIds: [] } as never]);
	for (let i = 0; i < 100 && (await call("GET", at)).body.state !== "off"; i++) await new Promise((r) => setTimeout(r, 20));
	assert.equal((await call("GET", at)).body.state, "off");
});

test("接管后的路径：只给 demo 模式下、在这台机器上、接管的那个人", async (t) => {
	const { h, repo, call } = await withServices(t, true);
	const task = createTask(h.app, "alice", "alpha", "x");
	const at = `/tasks/${task.id}/workspace`;
	assert.deepEqual((await call("GET", at)).body, { available: false, reason: "not_yours" });
	confirmed(h.app, task.id);
	h.app.store.append(HUMAN("alice"), task.id, [{ type: "task.taken_over", by: "alice" }]);
	assert.deepEqual((await call("GET", at)).body, { available: true, path: repo.workspace });
	assert.deepEqual((await call("GET", at, { "x-forwarded-for": "10.0.0.8" })).body, { available: false, reason: "remote" });
	const production = await withServices(t, false);
	const other = createTask(production.h.app, "alice", "alpha", "x");
	assert.deepEqual((await production.call("GET", `/tasks/${other.id}/workspace`)).body, { available: false, reason: "remote" });
});

test("没开推送时如实说没有", async (t) => {
	const h = await harness();
	t.after(() => h.close());
	assert.deepEqual((await h.call("alice", "GET", "/push")).body, { enabled: false, native: false });
	assert.equal((await h.call("alice", "POST", "/push/test")).status, 404);
});
