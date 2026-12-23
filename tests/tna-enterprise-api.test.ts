import assert from "node:assert/strict";
import { execFileSync, spawnSync } from "node:child_process";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { after, before, describe, test } from "node:test";
import { TOKEN_ROUTES } from "../src/tna/enterprise/tokens.ts";
import { DEMO, HUMAN, type Harness, createTask, harness, toReview } from "./tna-api-fixture.test.ts";
import { as, harness as orchestra } from "./fixtures/tna-fakes.ts";

const DAY = 86_400_000;
const SCRIPT = join(import.meta.dirname, "../src/tna/cli.ts");

/** 以访问令牌调用 */
const using = (h: Harness, secret: string) => (method: string, path: string, body?: unknown, headers: Record<string, string> = {}) =>
	h.call(undefined, method, path, body, { headers: { authorization: `Bearer ${secret}`, ...headers } });
const mint = async (h: Harness, actor: string, input: Record<string, unknown> = {}) => {
	const res = await h.call(actor, "POST", "/tokens", { kind: "personal", name: "claude-code", scopes: ["read", "delegate", "review"], days: 30, ...input });
	assert.equal(res.status, 200, res.text);
	return res.body as { token: { id: string }; secret: string };
};

describe("访问令牌", () => {
	let h: Harness;
	before(async () => { h = await harness(); });
	after(async () => { await h?.close(); });

	test("明文只出现一次：库里、列表里、审计里都没有", async () => {
		const { token, secret } = await mint(h, "alice");
		assert.match(secret, /^tna_tok_\w+\.[\w-]{43}$/);
		const tail = secret.split(".")[1]!;
		assert.ok(!(await h.call("alice", "GET", "/tokens")).text.includes(tail));
		assert.ok(!(await h.call("root", "GET", "/admin/audit")).text.includes(tail));
		assert.ok(!JSON.stringify(h.db.all("SELECT * FROM tna_access_tokens")).includes(tail));
		// 幂等重放也拿不到第二次
		const body = { kind: "personal", name: "again", scopes: ["read"], days: 1 };
		const [one, two] = [await h.call("alice", "POST", "/tokens", body, { headers: { "idempotency-key": "k" } }), await h.call("alice", "POST", "/tokens", body, { headers: { "idempotency-key": "k" } })];
		assert.equal(one.body.token.id, two.body.token.id);
		assert.deepEqual([typeof one.body.secret, two.body.secret], ["string", undefined]);
		assert.ok(!JSON.stringify(h.db.all("SELECT * FROM tna_api_idem")).includes(one.body.secret));
		assert.ok(token.id);
	});

	test("只能调白名单里的接口；没有作用域的说缺哪个", async () => {
		const full = using(h, (await mint(h, "alice")).secret);
		const task = createTask(h.app, "alice", "alpha", "要验收的");
		toReview(h.app, task.id);
		// 白名单里的每一条都真实存在
		const real = new Set(h.server.routes.map((r) => `${r.method} ${r.path}`));
		assert.deepEqual(Object.keys(TOKEN_ROUTES).filter((k) => !real.has(k)), []);
		for (const r of h.server.routes) {
			if (TOKEN_ROUTES[`${r.method} ${r.path}`]) continue;
			const res = await full(r.method, r.path.replace(/:\w+/g, task.id));
			assert.deepEqual([res.status, res.body.error.message.includes("本人在界面上")], [403, true], `${r.method} ${r.path}`);
		}
		for (const forbidden of ["POST /tasks/:id/accept", "POST /tasks/:id/confirm", "POST /grants", "POST /tokens", "POST /batch/accept", "POST /tasks/:id/autonomy", "POST /admin/export"]) assert.equal(TOKEN_ROUTES[forbidden], undefined, forbidden);
		const readOnly = using(h, (await mint(h, "alice", { scopes: ["read"] })).secret);
		assert.equal((await readOnly("GET", "/tasks")).status, 200);
		const denied = await readOnly("POST", `/tasks/${task.id}/comments`, { text: "x" });
		assert.deepEqual([denied.status, /delegate/.test(denied.body.error.message)], [403, true]);
	});

	test("/me 报出是代谁的哪个 agent；管理员的令牌没有管理员权力", async () => {
		const me = (await using(h, (await mint(h, "root")).secret)("GET", "/me")).body;
		assert.equal(me.actor, "root");
		assert.equal(me.mode, "token");
		assert.match(me.agent, /^agent:claude-code\/tok_/);
		// 夹具的 isAdmin 不看 via；真实实现见下面的编排器用例
		assert.deepEqual(me.scopes, ["read", "delegate", "review"]);
	});

	test("撤销、过期、改过一个字符都立刻失效；别人的令牌撤不了也看不见", async () => {
		const { token, secret } = await mint(h, "alice");
		assert.equal((await using(h, `${secret.slice(0, -1)}${secret.endsWith("A") ? "B" : "A"}`)("GET", "/me")).status, 401);
		assert.equal((await h.call("bob", "POST", `/tokens/${token.id}/revoke`)).status, 404);
		assert.equal((await h.call("bob", "GET", "/tokens?all=1")).status, 403);
		assert.ok((await h.call("root", "GET", "/tokens?all=1")).body.tokens.some((t: { id: string }) => t.id === token.id));
		assert.equal((await h.call("root", "POST", `/tokens/${token.id}/revoke`)).status, 200);
		assert.equal((await using(h, secret)("GET", "/me")).status, 401);
		assert.equal((await h.call("alice", "POST", `/tokens/${token.id}/revoke`)).status, 409);

		const clock = { at: 1_800_000_000_000, now() { return this.at; } };
		const timed = await harness({}, clock);
		try {
			const mine = await mint(timed, "alice", { days: 1 });
			assert.equal((await using(timed, mine.secret)("GET", "/me")).status, 200);
			clock.at += DAY;
			assert.equal((await using(timed, mine.secret)("GET", "/me")).status, 401);
		} finally {
			await timed.close();
		}
	});

	test("服务令牌只能由管理员建且必须限定项目；demo 模式同样认令牌", async () => {
		assert.equal((await h.call("alice", "POST", "/tokens", { kind: "service", name: "x", scopes: ["read"], projects: ["alpha"], days: 1 })).status, 403);
		assert.equal((await h.call("root", "POST", "/tokens", { kind: "service", name: "x", scopes: ["read"], days: 1 })).status, 400);
		assert.equal((await h.call("alice", "POST", "/tokens", { kind: "personal", name: "x", scopes: [], days: 1 })).status, 400);
		assert.equal((await h.call("alice", "POST", "/tokens", { kind: "personal", name: "x", scopes: ["read"], days: 366 })).status, 400);
		const demo = await harness({ auth: DEMO });
		try {
			const { secret } = demo.server.enterprise.tokens.create(HUMAN("alice"), { kind: "personal", name: "cli", scopes: ["read"], days: 1 });
			// 自报的 X-Actor 不能把令牌变成别人的
			assert.equal((await using(demo, secret)("GET", "/me", undefined, { "x-actor": "root" })).body.actor, "alice");
		} finally {
			await demo.close();
		}
	});

	test("令牌提议的记忆永远只是提议，署名是代谁的 agent；限定项目的令牌看不到个人记忆", async () => {
		h.app.memory.write(HUMAN("alice"), { namespace: "user:alice", layer: "user", content: "个人偏好：深色主题", source: { kind: "human_stated", ref: "m", author: "alice" } });
		const free = using(h, (await mint(h, "alice")).secret);
		const scoped = using(h, (await mint(h, "alice", { projects: ["alpha"] })).secret);
		assert.ok((await free("GET", "/memories")).text.includes("深色主题"));
		assert.ok(!(await scoped("GET", "/memories")).text.includes("深色主题"));
		// alice 是负责人，本人写会直接生效；经令牌只能提议
		const out = await scoped("POST", "/memories/propose", { namespace: "project:alpha", content: "发布前跑冒烟", reason: "上次漏了" });
		assert.equal(out.status, 200, out.text);
		assert.deepEqual([out.body.memory.status, out.body.memory.proposedBy, out.body.memory.source.kind], ["proposed", "alice", "agent_inferred"]);
		assert.equal((await scoped("POST", "/memories/propose", { namespace: "user:alice", content: "x" })).status, 403);
		assert.equal((await scoped("POST", "/memories/propose", { namespace: "project:vaultproj", content: "x" })).status, 404);
	});
});

describe("令牌背后的 agent 在真实编排器里", () => {
	const via = "agent:cursor/tok_1";
	const agent = (id: string, only?: string[]) => ({ tenantId: as(id).tenantId, actor: { kind: "human" as const, id, via, ...(only ? { only } : {}) } });

	test("能委派与评论，事件记在 agent 名下；确认、验收、R3 与放行类决定都要本人", async () => {
		const h = orchestra();
		try {
			await h.app.start();
			const posted = await h.app.postMessage(agent("alice"), { text: "修复登录超时", project: "web" });
			const id = posted.taskId!;
			assert.deepEqual(h.events(id)[0]!.actor, { kind: "agent", id: via, onBehalfOf: "alice" });
			assert.equal(h.task(id).ownership.delegator, "alice");
			assert.throws(() => h.app.confirmContract(agent("alice"), id, { expectedVersion: h.task(id).version }), /本人在界面上/);
			h.confirm(id);
			await h.idle();
			const { card, version } = h.app.card(as("alice"), id);
			const attentionBefore = h.types(id).filter((t) => t === "attention.recorded").length;
			assert.throws(() => h.app.accept(agent("alice"), id, { expectedVersion: version, inspected: card.mustInspect, attentionMs: 5 }), /本人在界面上/);
			assert.equal(h.task(id).state, "in_review");
			h.app.comment(agent("alice"), id, { text: "看下边界" });
			assert.equal(h.task(id).comments.at(-1)!.by, via);
			h.app.requestChanges(agent("alice"), id, { expectedVersion: h.task(id).version, summary: "补测试", attentionMs: 9_000 });
			assert.equal(h.types(id).filter((t) => t === "attention.recorded").length, attentionBefore, "agent 的停留不算人的注意力");
			assert.equal(h.app.store.verifyChain(as("alice"), id).ok, true);
			assert.deepEqual(h.app.store.rebuild(as("alice").tenantId).mismatched, [], "带代理身份的事件可以重放");
			assert.throws(() => h.app.readableTask(agent("alice", ["别的项目"]), id), /不存在/);
		} finally {
			await h.close();
		}
	});

	test("只能回答选择题；计划、预算这类放行必须本人", () => {
		const h = orchestra();
		try {
			const system = { tenantId: as("alice").tenantId, actor: { kind: "system" as const, id: "orchestrator" } };
			const make = (kind: "choice" | "plan_approval", risk: "R1" | "R3") => {
				const t = h.app.store.create(as("alice"), { kind: "task", taskType: "x", project: "web", title: "t", intent: { goal: "g", utteranceRefs: [] }, ownership: { delegator: "alice", reviewers: ["alice"], executor: "agent:m", watchers: [] } });
				h.app.store.append(system, t.id, [
					{ type: "contract.drafted", draft: { contract: { criteria: [{ id: "c1", text: "好", check: "human", status: "pending", evidenceRefs: [] }], constraints: [], budget: { timeMin: 1, costUsd: 1, interrupts: 1 }, autonomy: "L2" }, scope: { resources: [], memoryNamespaces: [], effects: [], credentialTtlMin: 1 }, subtasks: [], origin: { kind: "template" }, openQuestions: [] } },
				]);
				h.confirm(t.id);
				h.app.store.append(system, t.id, [
					{ type: "run.started", runId: "r", manifestId: "m", model: "m", reason: "first" },
					{ type: "risk.assessed", risk: { level: risk, reasons: [], sensitiveSurfaces: [], irreversible: [], unverified: [], novelty: [], engineVersion: "1" } },
					{ type: "decision.requested", request: { id: "d", taskId: t.id, kind, question: "选哪个", options: [{ label: "A", consequence: "甲" }, { label: "B", consequence: "乙" }], recommended: 0, timeout: { afterMin: 60, defaultOption: "keep_waiting" }, status: "open", createdAt: h.clock.now() } },
				]);
				return () => h.app.tasks.resolveDecision(agent("alice"), t.id, "d", 1);
			};
			const answered = make("choice", "R1")();
			assert.deepEqual(answered.decisions.at(-1)!.by, { kind: "agent", id: via, onBehalfOf: "alice" });
			assert.throws(make("plan_approval", "R1"), /本人在界面上/);
			assert.throws(make("choice", "R3"), /本人在界面上/);
		} finally {
			void h.close();
		}
	});

	test("管理员的令牌没有管理员身份", () => {
		const h = orchestra();
		try {
			assert.deepEqual([h.app.isAdmin(as("root")), h.app.isAdmin(agent("root"))], [true, false]);
		} finally {
			void h.close();
		}
	});
});

describe("管理审计、导出与校验脚本", () => {
	let h: Harness;
	const dir = mkdtempSync(join(tmpdir(), "tna-export-"));
	before(async () => { h = await harness(); });
	after(async () => { await h?.close(); rmSync(dir, { recursive: true, force: true }); });
	const verify = (text: string) => {
		const file = join(dir, "x.ndjson");
		writeFileSync(file, text);
		const r = spawnSync(process.execPath, [SCRIPT, "verify-export", file], { encoding: "utf8", env: { ...process.env, TNA_LANG: "zh" } });
		return { code: r.status, out: r.stdout };
	};

	test("配置性操作各留一条；失败的不留；只追加；成链", async () => {
		await h.call("alice", "POST", "/grants", { taskType: "bug-fix", repo: "web", level: "L3", sampleRate: 0.1 }, { headers: { "idempotency-key": "g1" } });
		await h.call("alice", "POST", "/grants", { taskType: "bug-fix", repo: "web", level: "L3", sampleRate: 0.1 }, { headers: { "idempotency-key": "g1" } });
		assert.equal((await h.call("alice", "POST", "/grants", { taskType: "bug-fix", repo: "vault", level: "L3", sampleRate: 0 })).status, 403);
		await h.call("alice", "POST", "/grants/rollback", { by: "unit", taskType: "bug-fix", repo: "web", reason: "出问题" });
		const { entries } = (await h.call("root", "GET", "/admin/audit")).body;
		assert.deepEqual(entries.map((e: { action: string; actor: { id: string } }) => [e.action, e.actor.id]), [["grant.rolled_back", "alice"], ["grant.set", "alice"]]);
		assert.equal((await h.call("alice", "GET", "/admin/audit")).status, 403);
		assert.throws(() => h.db.run("UPDATE tna_admin_audit SET action='x'"), /只追加/);
		assert.throws(() => h.db.run("DELETE FROM tna_admin_audit"), /只追加/);
		assert.deepEqual((await h.call("root", "GET", "/admin/audit/verify")).body, { ok: true, checked: 2 });
	});

	test("导出整租户：别的租户不在内，个人记忆只报数量，令牌只有元数据；校验通过，改一个字就不过", async () => {
		const mine = createTask(h.app, "alice", "alpha", "含\u2028行分隔符的标题");
		toReview(h.app, mine.id);
		createTask(h.app, "mallory", "other", "OTHER-TENANT", { tenantId: "t2" });
		h.app.memory.write(HUMAN("alice"), { namespace: "user:alice", layer: "user", content: "PRIVATE-NOTE", source: { kind: "human_stated", ref: "m", author: "alice" } });
		h.app.memory.write(HUMAN("alice"), { namespace: "project:alpha", layer: "project", content: "TEAM-NOTE", source: { kind: "human_stated", ref: "m", author: "alice" } });
		h.app.memory.compileFor(HUMAN("alice"), { id: mine.id, project: "alpha", taskType: "bug-fix", delegator: "alice", goal: "PRIVATE-NOTE TEAM-NOTE", criteria: [], constraints: [], namespaces: ["user:alice", "project:alpha"], repos: [] }, { runId: "run1" });
		h.db.putBlob("t1", "附件正文");
		const { secret } = await mint(h, "alice");

		assert.equal((await h.call("alice", "POST", "/admin/export", {})).status, 403);
		const res = await h.call("root", "POST", "/admin/export", { blobs: true });
		assert.equal(res.status, 200);
		assert.match(res.headers.get("content-disposition")!, /tna-export-t1-/);
		const text = res.text;
		for (const leak of ["OTHER-TENANT", "PRIVATE-NOTE\"", secret.split(".")[1]!]) assert.ok(!text.includes(leak), leak);
		assert.ok(text.includes("TEAM-NOTE"));
		const rows = text.trimEnd().split("\n").map((l) => JSON.parse(l) as { type: string; data: Record<string, unknown> });
		assert.equal(rows[0]!.data.withheldPersonalMemoryVersions, 1);
		assert.equal(rows.filter((r) => r.type === "memory").length, 1);
		assert.equal((rows.filter((r) => r.type === "audit").at(-1)!.data as { action: string }).action, "tenant.exported");
		assert.deepEqual([verify(text).code, /校验通过/.test(verify(text).out)], [0, true]);

		const tampered = verify(text.replaceAll("行分隔符", "行分隔苻"));
		assert.equal(tampered.code, 1);
		assert.match(tampered.out, /事件链在第 1 条对不上/);
		assert.match(tampered.out, /整份校验和对不上/);
		// 只改投影、不动事件：重放一遍就露馅
		assert.match(verify(text.replace("行分隔符", "行分隔苻")).out, /重放后与导出的状态不一致/);
		const lines = text.trimEnd().split("\n");
		const without = (pred: (r: { type: string; data: any }) => boolean) => `${lines.filter((l) => !pred(JSON.parse(l))).join("\n")}\n`;
		assert.match(verify(without((r) => r.type === "event" && r.data.seq === 5)).out, /事件链|不完整/);
		assert.match(verify(without((r) => r.type === "footer")).out, /没有传完/);
		assert.match(verify(without((r) => r.type === "audit" && r.data.action === "tenant.exported")).out, /管理审计不完整/);
	});

	test("脚本没给文件时说用法", () => {
		assert.throws(() => execFileSync(process.execPath, [SCRIPT, "verify-export"], { stdio: "pipe", env: { ...process.env, TNA_LANG: "zh" } }), /用法/);
	});
});

describe("基线、规模复核、账单、打断设置的接口", () => {
	const clock = { at: Date.UTC(2026, 3, 20), now() { return this.at; } };
	let h: Harness;
	before(async () => { h = await harness({ enterprise: { billing: { seatPrice: 30, pointPrice: 10, monthlyBudget: 50 }, hourlyRateUsd: 60 } }, clock); });
	after(async () => { await h?.close(); });

	const requirement = (title: string, project = "alpha", actor = "alice") => {
		const t = createTask(h.app, actor, project, title, { kind: "requirement" });
		toReview(h.app, t.id);
		h.db.run("UPDATE tna_tasks SET data=json_set(data,'$.size','M') WHERE id=?", t.id);
		h.app.store.append(HUMAN(actor), t.id, [{ type: "task.accepted", confirmations: [] }]);
		h.db.run("UPDATE tna_tasks SET data=json_set(data,'$.size','M') WHERE id=?", t.id);
		return t.id;
	};

	test("负责人导入，锁定后指标给出倍数；非负责人与别的项目一律当不存在", async () => {
		const content = "id,proposed_at,released_at,size,escaped_defects,hours_dev\nA,2025-01-01,2025-01-11,M,0,30";
		assert.equal((await h.call("bob", "POST", "/baselines", { project: "alpha", format: "csv", content })).status, 403);
		assert.equal((await h.call("alice", "POST", "/baselines", { project: "vaultproj", format: "csv", content })).status, 404);
		const bad = await h.call("alice", "POST", "/baselines", { project: "alpha", format: "csv", content: `${content}\nA,x,y,Z,0,1` });
		assert.deepEqual([bad.status, /第 2 条/.test(bad.body.error.message)], [400, true]);
		assert.equal((await h.call("alice", "POST", "/baselines", { project: "alpha", format: "csv", content })).body.baseline.sufficient, false);
		// 凑够 5 个有查看记录的需求，才给 VOAH 和倍数
		for (let i = 0; i < 5; i++) h.app.store.append(HUMAN("alice"), requirement(`老需求 ${i}`), [{ type: "attention.recorded", actor: "alice", surface: "review", ms: 3_600_000 }]);
		clock.at += 15 * DAY;
		const row = async () => (await h.call("alice", "GET", "/metrics?project=alpha")).body.groups.voah.find((g: { size: string | null }) => g.size === null);
		assert.deepEqual([(await row()).value, (await row()).baseline], [null, null]);
		assert.equal((await h.call("root", "POST", "/baselines/alpha/1/lock")).status, 200);
		assert.deepEqual([Math.round((await row()).multiple), (await row()).baseline.version], [30, 1]);
		const listed = (await h.call("alice", "GET", "/baselines")).body.projects;
		assert.deepEqual([listed.length, listed[0].current, listed[0].versions[0].lockedBy], [1, 1, "root"]);
	});

	test("趋势按周给点，带目标", async () => {
		const { series } = (await h.call("alice", "GET", "/metrics/trend?project=alpha&weeks=4")).body;
		const voah = series.find((s: { id: string }) => s.id === "voah");
		assert.equal(voah.points.length, 4);
		assert.ok(voah.points.some((p: { value: number | null }) => p.value === null), "没有数据的周是空，不是 0");
		assert.deepEqual(series.find((s: { id: string }) => s.id === "unattended_rate").goal, { op: ">=", value: 0.8 });
		assert.equal((await h.call("alice", "GET", "/metrics/trend?weeks=99")).status, 400);
	});

	test("上月样本由项目负责人复核；别人看不到也交不了", async () => {
		const items = (await h.call("alice", "GET", "/size-reviews")).body.items;
		assert.deepEqual(items.map((i: { month: string }) => i.month), ["2026-04"]);
		const path = `/size-reviews/${items[0].task.id}`;
		assert.deepEqual((await h.call("bob", "GET", "/size-reviews")).body.items, []);
		assert.equal((await h.call("bob", "POST", path, { size: "S" })).status, 404);
		assert.equal((await h.call("alice", "POST", path, { size: "S", note: "很小" })).body.review.chosen, "M");
		assert.equal((await h.call("alice", "GET", "/metrics")).body.items.find((i: { id: string }) => i.id === "size_mismatch_rate").value, 1);
	});

	test("账单只给管理员；看不见的任务不露标题；预算告警进管理员的收件箱", async () => {
		requirement("SECRET 需求", "vaultproj", "carol");
		assert.equal((await h.call("alice", "GET", "/billing")).status, 403);
		const { bill, payment } = (await h.call("root", "GET", "/billing?month=2026-05")).body;
		assert.deepEqual([bill.points.count, bill.seats.people.map((p: { actor: string }) => p.actor), bill.total, payment], [3, ["carol"], 60, "none"]);
		assert.equal(bill.points.lines[0].title, "[无权查看]");
		const csv = await h.call("root", "GET", "/billing?month=2026-05&format=csv");
		assert.match(csv.headers.get("content-type")!, /text\/csv/);
		assert.ok(!csv.text.includes("SECRET"));
		assert.equal((await h.call("root", "GET", "/inbox")).body.budget.ratio, 1);
		assert.equal((await h.call("alice", "GET", "/inbox")).body.budget, undefined);
		assert.equal((await h.call("root", "GET", "/billing?month=2026-5")).status, 400);
	});

	test("个人打断设置只能比管理员更严", async () => {
		const save = (body: object) => h.call("alice", "POST", "/me/focus", { digestAt: [], timeZone: "UTC", ...body });
		assert.equal((await save({ dailyLimit: 11 })).status, 400);
		assert.equal((await save({ timeZone: "Mars/Base" })).status, 400);
		assert.equal((await save({ digestAt: ["9:99"] })).status, 400);
		assert.equal((await save({ dailyLimit: 3, digestAt: ["18:00", "09:00", "09:00"] })).status, 200);
		assert.deepEqual((await h.call("alice", "GET", "/me/focus")).body, { focus: { dailyLimit: 3, digestAt: ["09:00", "18:00"], timeZone: "UTC" }, adminLimit: 10 });
		assert.equal((await h.call("bob", "GET", "/me/focus")).body.focus.dailyLimit, undefined);
	});

	test("openapi.json 与路由表一致，请求体来自校验器", async () => {
		const spec = (await h.call("alice", "GET", "/openapi.json")).body;
		const listed = Object.entries(spec.paths as Record<string, object>).flatMap(([p, ops]) => Object.keys(ops).map((m) => `${m.toUpperCase()} ${p}`)).sort();
		assert.deepEqual(listed, h.server.routes.map((r) => `${r.method} /api/v1${r.path.replace(/:(\w+)/g, "{$1}")}`).sort());
		const body = spec.paths["/api/v1/tokens"].post.requestBody.content["application/json"].schema;
		assert.deepEqual([body.required, body.properties.days], [["kind", "name", "scopes", "days"], { type: "integer", minimum: 1, maximum: 365 }]);
		assert.deepEqual(spec.paths["/api/v1/tasks/{id}/comments"].post.security[0], { accessToken: ["delegate"] });
	});
});
