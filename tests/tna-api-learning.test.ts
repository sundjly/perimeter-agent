/** 导入、模板、技能、策略、校准那组接口：接真实编排器，核对权限、幂等与响应形状 */
import assert from "node:assert/strict";
import { after, before, describe, test } from "node:test";
import { createTnaServer, type TnaServer } from "../src/tna/api/server.ts";
import { learningRoutes } from "../src/tna/api/routes-learning.ts";
import { type Harness, harness, tenants } from "./fixtures/tna-fakes.ts";

type Reply = { status: number; text: string; body: any };

describe("学习类接口", () => {
	let h: Harness;
	let server: TnaServer;
	const call = async (actor: string | undefined, method: string, path: string, body?: unknown, key?: string): Promise<Reply> => {
		const res = await fetch(`http://127.0.0.1:${server.port}/api/v1${path}`, {
			method, headers: { ...(actor ? { authorization: "Bearer tok", "x-actor": actor } : {}), ...(body === undefined ? {} : { "content-type": "application/json" }), ...(key ? { "idempotency-key": key } : {}) },
			...(body === undefined ? {} : { body: JSON.stringify(body) }),
		});
		const text = await res.text();
		return { status: res.status, text, body: JSON.parse(text) };
	};
	const ok = async (...args: Parameters<typeof call>): Promise<any> => {
		const r = await call(...args);
		assert.equal(r.status, 200, `${args[1]} ${args[2]} → ${r.text}`);
		return r.body;
	};
	const template = { name: "修 bug", criteria: [{ text: "单测通过", check: "machine", checkId: "test" }], constraints: ["不改动对外接口"], subtasks: [] };
	const files = [{ path: "AGENTS.md", text: "# 约定\n\n- SECRET 提交前必须先运行类型检查\n- 数据库迁移只追加不修改\n" }];

	before(async () => {
		h = harness({ readRepo: async () => ({ rev: "a".repeat(40), files, skipped: [] }) });
		// 技能只从低风险任务里蒸馏：改动要有检查盯着
		h.executor.proven();
		h.executor.script = async (run) => {
			const file = `src/${run.spec.taskId}.ts`;
			run.write(file, "export const over = (n: number) => n > 1;");
			return run.complete({ changeGroups: [{ intent: "先写失败用例", summary: "SECRET 复现", files: [file] }, { intent: "再改条件", summary: "下推", files: [file] }] });
		};
		await h.app.start();
		server = createTnaServer({ app: h.app, db: h.db, auth: { mode: "demo", token: "tok", tenantId: "t1" }, tenants, webRoot: "." });
		await server.listen();
	});
	after(async () => {
		await server?.close();
		await h?.close();
	});

	test("导入 → 批量确认：正文不进幂等账本，重放得到同样结果", async () => {
		const out = await ok("olivia", "POST", "/projects/web/import/repos", {}, "imp");
		assert.equal(out.imports[0].created, 2);
		const view = await ok("olivia", "GET", "/projects/web/import");
		assert.equal(view.pending.length, 2);
		assert.equal(view.pending[0].canDecide, true);
		const items = [{ id: view.pending[0].id, action: "confirm", content: "SECRET 提交前跑类型检查与单测" }, { id: view.pending[1].id, action: "confirm" }, { id: "mem_x", action: "keep" }];
		const first = await ok("olivia", "POST", "/memories/batch", { items }, "b1");
		assert.deepEqual([first.done.length, first.failed[0].code], [2, "not_found"]);
		assert.deepEqual(await ok("olivia", "POST", "/memories/batch", { items }, "b1"), first);
		assert.equal((await call("olivia", "POST", "/memories/batch", { items: items.slice(1) }, "b1")).status, 409);
		const denied = await ok("alice", "POST", "/memories/batch", { items: [{ id: view.pending[1].id, action: "stale" }] });
		assert.deepEqual([denied.done, denied.failed[0].code], [[], "forbidden"]);

		await ok("olivia", "POST", "/projects/web/import/documents", { files: [{ path: "a.md", text: "- 接口错误码一律取自统一枚举\n" }] }, "doc");
		await ok("olivia", "POST", "/projects/web/import/requirements", { file: "r.json", format: "json", text: JSON.stringify(Array.from({ length: 4000 }, (_, i) => ({ title: `需求 ${i % 50}`, description: "x".repeat(60), criteria: ["操作写入审计日志"] })).slice(0, 1900)) }, "req");
		const ledger = JSON.stringify([h.db.all("SELECT result FROM tna_api_idem"), h.db.all("SELECT result FROM tna_orch_idem"), h.db.all("SELECT summary FROM tna_imports")]);
		assert.ok(!ledger.includes("SECRET") && !ledger.includes("审计日志"), "记忆正文进了账本，彻底删除就删不干净");
	});

	test("模板与提议", async () => {
		const path = `/projects/web/templates/${encodeURIComponent("bug-fix")}`;
		assert.equal((await ok("olivia", "POST", path, template, "t1")).template.version, 1);
		assert.equal((await ok("olivia", "POST", path, template, "t1")).template.version, 1, "重放不再存一份");
		assert.equal((await call("alice", "POST", path, template)).status, 403);
		assert.equal((await call("olivia", "POST", path, { ...template, criteria: [{ text: "x", check: "machine", command: "rm -rf /" }] })).status, 400, "不接受命令");
		assert.equal((await ok("olivia", "POST", `${path}/status`, { active: false })).template.status, "disabled");
		assert.deepEqual(await ok("olivia", "DELETE", path), { restored: false });
		const id = await h.run("修复导出", {}, { criteria: [{ text: "能打开", check: "human" }] });
		const { proposal } = await ok("alice", "POST", `/tasks/${id}/template`, { name: "导出" });
		assert.equal((await call("mallory", "POST", `/tasks/${id}/template`, {})).status, 404);
		assert.equal((await ok("alice", "GET", "/projects/web/templates")).proposals.length, 1);
		await ok("olivia", "POST", `/template-proposals/${proposal.id}/dismiss`);
		assert.equal((await call("olivia", "POST", `/template-proposals/${proposal.id}/confirm`, {})).status, 409);
	});

	test("一键确认：收件箱给出版本号与要确认的内容", async () => {
		await ok("olivia", "POST", "/projects/web/templates/bug-fix", template);
		const draft = h.draft;
		h.draft = async (r) => ({ ...(await draft(r)), origin: { kind: "template", templateId: r.template!.id!, templateName: r.template!.name! } });
		const id = await h.delegate("一键确认用");
		const item = (await ok("alice", "GET", "/inbox")).items.find((i: any) => i.id === `contract:${id}`);
		assert.equal(item.quickConfirm.template, "修 bug");
		assert.equal((await ok("alice", "POST", `/tasks/${id}/confirm`, { expectedVersion: item.quickConfirm.expectedVersion })).task.contractConfirmed, true);
		h.draft = draft;
	});

	test("技能：评测、发布、改写、回滚；重放不重复、账本里没有正文", async () => {
		await h.idle();
		h.accept(await h.run("修复列表排序"));
		await h.idle();
		const [skill] = (await ok("olivia", "GET", "/projects/web/skills")).skills;
		assert.equal((await call("olivia", "POST", `/skills/${skill.id}/publish`, {})).status, 409);
		assert.equal((await ok("olivia", "POST", `/skills/${skill.id}/evaluate`)).evaluation.verdict, "not_evaluated");
		const published = await ok("olivia", "POST", `/skills/${skill.id}/publish`, { acknowledged: true }, "p1");
		assert.equal(published.skill.status, "published");
		assert.equal((await ok("olivia", "POST", `/skills/${skill.id}/publish`, { acknowledged: true }, "p1")).skill.versions.length, 1);
		await ok("olivia", "POST", `/skills/${skill.id}/revise`, { content: "SECRET 新写法：先复现" }, "r1");
		assert.equal((await ok("olivia", "POST", `/skills/${skill.id}/revise`, { content: "SECRET 新写法：先复现" }, "r1")).skill.versions.length, 2);
		await ok("olivia", "POST", `/skills/${skill.id}/evaluate`);
		await ok("olivia", "POST", `/skills/${skill.id}/publish`, { acknowledged: true });
		assert.equal((await ok("olivia", "POST", `/skills/${skill.id}/rollback`, {})).skill.versions.length, 3);
		await ok("olivia", "POST", `/skills/${skill.id}/retire`);
		assert.ok(!JSON.stringify([h.db.all("SELECT result FROM tna_api_idem"), h.db.all("SELECT result FROM tna_orch_idem")]).includes("SECRET"));
	});

	test("路由策略：对比、切换、回滚", async () => {
		assert.equal((await ok("olivia", "GET", "/routing-policy?project=web")).from, "default");
		assert.equal((await call("olivia", "GET", "/routing-policy")).status, 403);
		assert.equal((await ok("root", "GET", "/routing-policy")).scope, "*");
		const out = await ok("olivia", "POST", "/routing-policy/compare", { project: "web", change: { minScore: 2, weights: { keyword: 1 } } });
		assert.ok(out.tasks > 0 && out.golden.cases > 0);
		assert.equal((await call("olivia", "POST", "/routing-policy/compare", { project: "web", change: { version: "x" } })).status, 400);
		await ok("olivia", "POST", "/routing-policy/activate", { project: "web", change: { tokenBudget: 8000 }, note: "试试" });
		assert.equal((await ok("olivia", "GET", "/routing-policy?project=web")).policy.tokenBudget, 8000);
		await ok("olivia", "POST", "/routing-policy/rollback", { project: "web", note: "撤" });
	});

	test("治理：有效期、可见范围、矛盾通知、评论记成记忆、记忆提议改措辞后确认", async () => {
		const { memory } = await ok("root", "POST", "/memories", { layer: "org", namespace: "org", content: "发布窗口在每周二上午", expiresAt: h.clock.at + 1000 });
		assert.equal(memory.expiresAt, h.clock.at + 1000);
		assert.equal((await ok("root", "POST", `/memories/${memory.id}/amend`, { expiresAt: null })).memory.expiresAt, undefined);
		assert.equal((await call("alice", "POST", `/memories/${memory.id}/amend`, { tags: ["x"] })).status, 403);

		const write = (content: string) => ok("olivia", "POST", "/memories", { layer: "project", namespace: "project:web", content });
		await write("所有列表接口都必须分页返回");
		await write("所有列表接口都不必分页返回");
		const notice = (await ok("olivia", "GET", "/memories/notices")).notices.find((n: any) => n.kind === "possible_conflict");
		assert.equal((await call("bob", "POST", `/memories/notices/${notice.id}/resolve`, { keep: "new" })).status, 404);
		await ok("olivia", "POST", `/memories/notices/${notice.id}/resolve`, { keep: "old" });
		assert.equal((await ok("olivia", "GET", "/memories/notices")).notices.some((n: any) => n.id === notice.id), false);

		const id = await h.run("修复标题");
		const { commentId } = await ok("alice", "POST", `/tasks/${id}/comments`, { text: "标题用句子大小写" });
		assert.equal((await ok("alice", "POST", `/tasks/${id}/comments/${commentId}/remember`, {})).memory.status, "proposed");
		const { version } = await ok("alice", "GET", `/tasks/${id}/card`);
		await ok("alice", "POST", `/tasks/${id}/request-changes`, { expectedVersion: version, summary: "时间一律存 UTC 再转换", cause: "context_missing" });
		const p = (await ok("olivia", "GET", "/proposals")).proposals.find((x: any) => x.kind === "memory" && x.status === "open");
		await ok("olivia", "POST", `/proposals/${p.id}/confirm`, { content: "时间一律以 UTC 存储" });
		assert.deepEqual((await ok("olivia", "GET", "/memories?status=active&namespace=project:web")).memories.map((m: any) => m.content).filter((c: string) => c.includes("UTC")), ["时间一律以 UTC 存储"]);
		await h.idle();
	});

	test("这组写接口逐条：未登录 401；项目外的人 403 或 404，不改任何东西", async () => {
		const id = await h.run("给越权测试用");
		const { commentId } = h.app.comment({ tenantId: "t1", actor: { kind: "human", id: "alice" } }, id, { text: "一条评论" });
		const skill = h.app.learning.skills.list({ tenantId: "t1", actor: { kind: "human", id: "olivia" } }, "web")[0]!.id;
		const mem = h.app.memory.list({ tenantId: "t1", actor: { kind: "human", id: "olivia" } }, { namespace: "project:web", status: "active" })[0]!.id;
		const change = { project: "web", change: {} };
		const probes: Record<string, [string, unknown?]> = {
			"GET /projects/:id/import": ["/projects/web/import"],
			"POST /projects/:id/import/repos": ["/projects/web/import/repos", {}],
			"POST /projects/:id/import/documents": ["/projects/web/import/documents", { files }],
			"POST /projects/:id/import/requirements": ["/projects/web/import/requirements", { file: "a", format: "json", text: "[]" }],
			"POST /memories/batch": ["/memories/batch", { items: [{ id: mem, action: "stale" }] }],
			"POST /memories/:id/amend": [`/memories/${mem}/amend`, { tags: [] }],
			"POST /memories/notices/:id/resolve": ["/memories/notices/ntc_1/resolve", {}],
			"POST /tasks/:id/comments/:commentId/remember": [`/tasks/${id}/comments/${commentId}/remember`, {}],
			"GET /projects/:id/templates": ["/projects/web/templates"],
			"POST /projects/:id/templates/:taskType": ["/projects/web/templates/bug-fix", template],
			"POST /projects/:id/templates/:taskType/status": ["/projects/web/templates/bug-fix/status", { active: false }],
			"DELETE /projects/:id/templates/:taskType": ["/projects/web/templates/bug-fix"],
			"POST /tasks/:id/template": [`/tasks/${id}/template`, {}],
			"POST /template-proposals/:id/confirm": ["/template-proposals/x/confirm", {}],
			"POST /template-proposals/:id/dismiss": ["/template-proposals/x/dismiss"],
			"GET /projects/:id/skills": ["/projects/web/skills"],
			"POST /skills/:id/revise": [`/skills/${skill}/revise`, { content: "x" }],
			"POST /skills/:id/evaluate": [`/skills/${skill}/evaluate`],
			"POST /skills/:id/publish": [`/skills/${skill}/publish`, {}],
			"POST /skills/:id/rollback": [`/skills/${skill}/rollback`, {}],
			"POST /skills/:id/retire": [`/skills/${skill}/retire`],
			"GET /routing-policy": ["/routing-policy?project=web"],
			"POST /routing-policy/compare": ["/routing-policy/compare", change],
			"POST /routing-policy/activate": ["/routing-policy/activate", { ...change, note: "x" }],
			"POST /routing-policy/rollback": ["/routing-policy/rollback", { project: "web", note: "x" }],
			"GET /projects/:id/calibration": ["/projects/web/calibration"],
			"POST /projects/:id/calibration": ["/projects/web/calibration", { everyDays: 1, verifier: true, humans: true }],
			"POST /projects/:id/calibration/start": ["/projects/web/calibration/start", { verifier: true, humans: true }],
		};
		const known = learningRoutes(h.app, h.app.learning).map((r) => `${r.method} ${r.path}`).filter((k) => k !== "GET /calibration");
		assert.deepEqual(Object.keys(probes).sort(), known.sort(), "新增的接口要在这里登记");
		const count = () => h.db.get<{ n: number }>("SELECT (SELECT COUNT(*) FROM memory_versions)+(SELECT COUNT(*) FROM tna_templates)+(SELECT COUNT(*) FROM memory_policies)+(SELECT COUNT(*) FROM tna_calibrations)+(SELECT COUNT(*) FROM tna_imports) AS n")!.n;
		const rows = count();
		for (const [key, [path, body]] of Object.entries(probes)) {
			const method = key.split(" ")[0]!;
			assert.equal((await call(undefined, method, path, body)).status, 401, key);
			const out = await call("mallory", method, path, body);
			if (key === "POST /memories/batch") assert.deepEqual([out.body.done, out.body.failed[0].code], [[], "not_found"]);
			else assert.equal(out.status, 404, `${key} → ${out.text}`);
		}
		assert.equal(count(), rows);
	});
});
