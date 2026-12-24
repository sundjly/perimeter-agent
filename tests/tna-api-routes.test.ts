import assert from "node:assert/strict";
import { after, before, describe, test } from "node:test";
import { SESSION_COOKIE } from "../src/tna/api/auth.ts";
import { TnaError } from "../src/tna/db.ts";
import { createTnaServer } from "../src/tna/api/server.ts";
import { as, harness as realHarness, tenants as realTenants } from "./fixtures/tna-fakes.ts";
import { confirmed, createTask, harness, type Harness, HUMAN, ORIGIN, toReview } from "./tna-api-fixture.test.ts";

interface World {
	h: Harness;
	task: string;
	child: string;
	secret: string;
	mem: string;
	secretMem: string;
	secretTaskMem: string;
	manifest: string;
	secretManifest: string;
	secretProposal: string;
	secretMessage: string;
	secretArtifact: string;
	secretToken: string;
}

async function world(): Promise<World> {
	const h = await harness();
	const { app, db } = h;
	const write = (actor: string, namespace: string, layer: "project" | "task", content: string) =>
		app.memory.write(HUMAN(actor), { namespace, layer, content, source: { kind: "human_stated", ref: "manual:test", author: actor } }).entry.id;

	const parent = createTask(app, "alice", "alpha", "父需求", { kind: "requirement" });
	const child = createTask(app, "alice", "alpha", "子任务", { parent: parent.id });
	const secret = createTask(app, "carol", "vaultproj", "SECRET-TITLE");
	const mem = write("alice", "project:alpha", "project", "alpha 用 pnpm");
	const secretMem = write("carol", "project:vaultproj", "project", "SECRET-MEMORY 密钥轮换");
	// 任务层记忆：记忆服务本身不按项目过滤
	const secretTaskMem = write("carol", `task:${secret.id}`, "task", "SECRET-TASK-NOTE");

	const compile = (actor: string, taskId: string, projectId: string) => app.memory.compileFor(HUMAN(actor), {
		id: taskId, project: projectId, taskType: "bug-fix", delegator: actor, goal: `${projectId} 用 pnpm 密钥轮换`, criteria: [], constraints: [], namespaces: [`project:${projectId}`], repos: [],
	}, { runId: "run1" }).manifest.id;
	const manifest = compile("alice", parent.id, "alpha");
	const secretManifest = compile("carol", secret.id, "vaultproj");

	const blob = db.putBlob("t1", "SECRET-DIFF");
	app.store.append(HUMAN("carol"), secret.id, [{ type: "artifact.attached", artifact: { id: "art_secret", kind: "diff", title: "SECRET-ARTIFACT", blob } }]);
	app.store.append(HUMAN("carol"), secret.id, [{ type: "evidence.attached", evidence: { id: "ev_secret", kind: "log", title: "SECRET-LOG", criterionIds: [], collectedBy: "human", blob } }]);
	const secretProposal = app.autonomy.propose(HUMAN("carol"), {
		kind: "default_criterion", taskType: "bug-fix", repo: "vault", evidenceTaskIds: [secret.id], summary: "SECRET-PROPOSAL", payload: { text: "SECRET" },
	}).id;
	app.autonomy.grant(HUMAN("carol"), { taskType: "bug-fix", repo: "vault", level: "L2", sampleRate: 0 });
	toReview(app, secret.id);
	const secretToken = h.server.enterprise.tokens.create(HUMAN("carol"), { kind: "personal", name: "SECRET", scopes: ["read"], days: 30 }).token.id;
	const secretMessage = (await app.postMessage(HUMAN("carol"), { text: "x", taskId: secret.id })).messageId;
	return { h, task: parent.id, child: child.id, secret: secret.id, mem, secretMem, secretTaskMem, manifest, secretManifest, secretProposal, secretMessage, secretArtifact: "art_secret", secretToken };
}

/** 每条路由一个合法请求，全部指向另一个项目的对象。新增路由不在这里登记就会测试失败 */
const probes = (w: World): Record<string, { path?: string; body?: unknown }> => {
	const t = `/tasks/${w.secret}`;
	return {
		"GET /me": {},
		"GET /projects": {},
		"POST /messages": { body: { text: "看一下", taskId: w.secret } },
		"POST /messages/:id/reassign": { path: `/messages/${w.secretMessage}/reassign`, body: { newTask: true } },
		"POST /messages/:id/undo": { path: `/messages/${w.secretMessage}/undo` },
		"POST /tasks/:id/merge": { path: `${t}/merge`, body: { into: w.secret } },
		"GET /tasks": { path: "/tasks?project=vaultproj" },
		"GET /tasks/:id": { path: t },
		"GET /tasks/:id/events": { path: `${t}/events` },
		"GET /tasks/:id/brief": { path: `${t}/brief` },
		"GET /tasks/:id/artifacts/:artifactId": { path: `${t}/artifacts/${w.secretArtifact}` },
		"GET /tasks/:id/evidence/:evidenceId": { path: `${t}/evidence/ev_secret` },
		"POST /tasks/:id/confirm": { path: `${t}/confirm`, body: { expectedVersion: 1 } },
		"POST /tasks/:id/redraft": { path: `${t}/redraft`, body: {} },
		"POST /tasks/:id/cancel": { path: `${t}/cancel`, body: { reason: "r" } },
		"POST /tasks/:id/retry": { path: `${t}/retry`, body: { reason: "r" } },
		"POST /tasks/:id/takeover": { path: `${t}/takeover` },
		"POST /tasks/:id/submit": { path: `${t}/submit`, body: { summary: "s" } },
		"POST /tasks/:id/handoff": { path: `${t}/handoff`, body: { to: "bob", note: "" } },
		"POST /tasks/:id/executor": { path: `${t}/executor`, body: { executor: { agent: "a" }, reason: "r" } },
		"POST /tasks/:id/autonomy": { path: `${t}/autonomy`, body: { level: "L1", reason: "r" } },
		"POST /tasks/:id/defects": { path: `${t}/defects`, body: { description: "d" } },
		"POST /tasks/:id/steps/:stepId/flag": { path: `${t}/steps/s1/flag`, body: {} },
		"POST /projects/:id/step-filter": { path: "/projects/vaultproj/step-filter", body: { on: true } },
		"POST /tasks/:id/findings/dismiss": { path: `${t}/findings/dismiss`, body: { expectedVersion: 1, evidenceId: "ev1", reason: "r" } },
		"GET /inbox": {},
		"POST /decisions/:taskId/:requestId/resolve": { path: `/decisions/${w.secret}/dec1/resolve`, body: { option: 0 } },
		"GET /tasks/:id/card": { path: `${t}/card` },
		"POST /tasks/:id/accept": { path: `${t}/accept`, body: { expectedVersion: 1, inspected: [] } },
		"POST /tasks/:id/request-changes": { path: `${t}/request-changes`, body: { expectedVersion: 1, summary: "s" } },
		"POST /tasks/:id/reject": { path: `${t}/reject`, body: { expectedVersion: 1, reason: "r" } },
		"POST /tasks/:id/comments": { path: `${t}/comments`, body: { text: "c" } },
		"POST /batch/accept": { body: { items: [{ taskId: w.secret, expectedVersion: 1, inspected: [] }] } },
		"POST /tasks/:id/comments/:commentId/withdraw": { path: `${t}/comments/c1/withdraw` },
		"POST /tasks/:id/delivery/retry": { path: `${t}/delivery/retry`, body: {} },
		"POST /tasks/:id/delivery/abandon": { path: `${t}/delivery/abandon`, body: { repo: "vault", reason: "r" } },
		"GET /integrations": {},
		"POST /integrations/:id/retry": { path: "/integrations/repo:vault/retry" },
		"POST /tasks/:id/release/confirm": { path: `${t}/release/confirm`, body: { repo: "vault", attempt: 1, commit: "c", confirmed: 0 } },
		"POST /tasks/:id/release/check": { path: `${t}/release/check`, body: { repo: "vault" } },
		"POST /tasks/:id/release/resolve": { path: `${t}/release/resolve`, body: { repo: "vault", released: true, note: "n" } },
		"POST /tasks/:id/release/abandon": { path: `${t}/release/abandon`, body: { repo: "vault", reason: "r" } },
		"POST /attention": { body: { taskId: w.secret, surface: "review", ms: 5 } },
		"GET /memories": {},
		"POST /memories": { body: { layer: "project", namespace: "project:vaultproj", content: "注入" } },
		"GET /memories/export": {},
		"GET /memories/notices": {},
		"GET /memories/review-queue": { path: "/memories/review-queue?project=vaultproj" },
		"GET /memories/:id/history": { path: `/memories/${w.secretMem}/history` },
		"POST /memories/:id/confirm": { path: `/memories/${w.secretMem}/confirm` },
		"POST /memories/:id/reject": { path: `/memories/${w.secretMem}/reject` },
		"POST /memories/:id/correct": { path: `/memories/${w.secretTaskMem}/correct`, body: { content: "改" } },
		"POST /memories/:id/stale": { path: `/memories/${w.secretMem}/stale`, body: {} },
		"DELETE /memories/:id": { path: `/memories/${w.secretTaskMem}` },
		"POST /memories/:id/recall": { path: `/memories/${w.secretMem}/recall` },
		"GET /recalls/:id": { path: "/recalls/rcl_secret" },
		"POST /recalls/:id": { path: "/recalls/rcl_secret", body: { taskId: w.secret, action: "fine" } },
		"GET /manifests/:id": { path: `/manifests/${w.secretManifest}` },
		"POST /manifests/:id/remove": { path: `/manifests/${w.secretManifest}/remove`, body: { memoryId: w.secretMem } },
		"POST /manifests/:id/pin": { path: `/manifests/${w.secretManifest}/pin`, body: { memoryId: w.secretMem, on: true } },
		"GET /manifests/:id/open/:cite": { path: `/manifests/${w.secretManifest}/open/M1` },
		"POST /memories/session": { body: { commonDir: "/nowhere", session: "s", run: "tna" } },
		"GET /manifests/:id/why/:memoryId": { path: `/manifests/${w.secretManifest}/why/${w.secretMem}` },
		"GET /grants": {},
		"POST /grants": { body: { taskType: "bug-fix", repo: "vault", level: "L1", sampleRate: 0 } },
		"POST /grants/rollback": { body: { by: "unit", taskType: "bug-fix", repo: "vault", reason: "r" } },
		"GET /proposals": {},
		"POST /proposals/:id/confirm": { path: `/proposals/${w.secretProposal}/confirm` },
		"POST /proposals/:id/dismiss": { path: `/proposals/${w.secretProposal}/dismiss` },
		"POST /spot-checks/:taskId": { path: `/spot-checks/${w.secret}`, body: { pass: true } },
		"GET /cockpit": {},
		"GET /metrics": {},
		"GET /stream": {},
		"GET /tasks/:id/trace": { path: `/tasks/${w.secret}/trace` },
		"GET /observability": {},
		"GET /observability/integrity": {},
		"GET /me/preferences": {},
		"POST /me/preferences": { body: { theme: "ocean", mode: "auto", glass: true } },
		"GET /metrics/trend": {},
		"POST /memories/propose": { body: { namespace: "project:vaultproj", content: "注入" } },
		"GET /admin/members": {},
		"GET /tokens": {},
		"POST /tokens": { body: { kind: "personal", name: "x", scopes: ["read"], projects: ["vaultproj"], days: 1 } },
		"POST /tokens/:id/revoke": { path: `/tokens/${w.secretToken}/revoke` },
		"GET /baselines": { path: "/baselines?project=vaultproj" },
		"POST /baselines": { body: { project: "vaultproj", format: "json", content: "[]" } },
		"POST /baselines/:project/:version/lock": { path: "/baselines/vaultproj/1/lock" },
		"GET /size-reviews": {},
		"POST /size-reviews/:taskId": { path: `/size-reviews/${w.secret}`, body: { size: "S" } },
		"GET /billing": {},
		"GET /admin/audit": {},
		"GET /admin/audit/verify": {},
		"POST /admin/export": { body: {} },
		"GET /admin/webhooks": {},
		"POST /admin/webhooks": { body: { url: "https://hooks.example.com/x", events: ["task.created"] } },
		"POST /admin/webhooks/:id/disable": { path: "/admin/webhooks/sub_x/disable" },
		"GET /admin/deliveries": {},
		"POST /admin/deliveries/:id/redeliver": { path: "/admin/deliveries/dlv_x/redeliver" },
		"GET /me/focus": {},
		"POST /me/focus": { body: { digestAt: [], timeZone: "UTC" } },
		"GET /openapi.json": {},
		"POST /session": {},
		"POST /session/cli": { body: { challenge: "c".repeat(43) } },
		"DELETE /session": {},
		"GET /tasks/:id/preview": { path: `${t}/preview` },
		"POST /tasks/:id/preview": { path: `${t}/preview` },
		"POST /tasks/:id/preview/stop": { path: `${t}/preview/stop` },
		"GET /tasks/:id/workspace": { path: `${t}/workspace` },
		"GET /tasks/:id/decisions/:requestId/options/:option": { path: `${t}/decisions/dec1/options/0` },
		"POST /tasks/:id/decisions/:requestId/options/:option/open": { path: `${t}/decisions/dec1/options/0/open` },
		"GET /push": {},
		"POST /push/subscriptions": { body: { endpoint: "https://fcm.googleapis.com/x", keys: { p256dh: "a", auth: "b" }, lang: "zh" } },
		"POST /push/unsubscribe": { body: { endpoint: "https://fcm.googleapis.com/x" } },
		"POST /push/test": {},
		"GET /devices": { path: "/devices?all=1" },
		"POST /devices/pairings": {},
		"POST /devices/:id/revoke": { path: "/devices/dev_x/revoke" },
		"POST /devices/push": { body: { token: "ExponentPushToken[abcdefghij]", lang: "zh" } },
		"DELETE /devices/push": {},
		"POST /session/web": {},
		"GET /remote": {},
		"POST /remote": { body: { mode: "off" } },
		"POST /remote/relay": { body: {} },
	};
};

describe("路由表逐条鉴权", () => {
	let w: World;
	before(async () => { w = await world(); });
	after(async () => { await w?.h.close(); });

	const leaks = (text: string) => ["SECRET", w.secret, w.secretMem, w.secretTaskMem, w.secretManifest, w.secretProposal, "vaultproj", "\"vault\""].filter((s) => text.includes(s));

	test("每条路由都登记了探针", () => {
		assert.deepEqual(Object.keys(probes(w)).sort(), w.h.server.routes.map((r) => `${r.method} ${r.path}`).sort());
	});

	test("未鉴权、坏凭证、无租户一律拒绝", async () => {
		for (const [key, probe] of Object.entries(probes(w))) {
			const [method, path] = key.split(" ") as [string, string];
			const target = probe.path ?? path;
			const anon = await w.h.call(undefined, method, target, probe.body);
			assert.equal(anon.status, 401, key);
			assert.equal(anon.body.error.code, "unauthenticated", key);
			const garbage = await w.h.call(undefined, method, target, probe.body, { headers: { authorization: "Bearer nonsense" } });
			assert.equal(garbage.status, 401, key);
			const homeless = await w.h.call("carol", method, target, probe.body, { tenant: "nowhere" });
			assert.equal(homeless.status, 403, key);
			assert.deepEqual(leaks(anon.text + garbage.text + homeless.text), [], key);
		}
	});

	for (const [who, actor, tenant] of [["其他租户（同名成员）", "carol", "t2"], ["同租户非成员", "bob", "t1"]] as const) {
		test(`${who}拿不到也改不了别的项目`, async () => {
			const before = w.h.app.store.headSeq("t1");
			const memories = w.h.db.get<{ n: number }>("SELECT COUNT(*) AS n FROM memory_versions")!.n;
			w.h.calls.length = 0;
			for (const [key, probe] of Object.entries(probes(w))) {
				if (key === "GET /stream") continue;
				const [method, path] = key.split(" ") as [string, string];
				const res = await w.h.call(actor, method, probe.path ?? path, probe.body, { tenant });
				// 自己名下的令牌点名别人的项目时，与点名不存在的项目得到同一句 400
				assert.ok([200, 403, 404].includes(res.status) || (key === "POST /tokens" && res.status === 400), `${key} → ${res.status} ${res.text}`);
				// 批量结果会原样带回调用者自己提交的 id
				assert.deepEqual(leaks(res.text).filter((s) => !(key === "POST /batch/accept" && s === w.secret)), [], `${key} → ${res.text}`);
				// 指向具体对象的请求不能得到 200（批量接口逐条报错）
				if (/:(id|taskId)/.test(path)) assert.notEqual(res.status, 200, key);
				if (key === "POST /batch/accept") assert.equal(res.body.results[0].ok, false);
			}
			assert.equal(w.h.app.store.headSeq("t1"), before, "任务事件没有变化");
			assert.equal(w.h.db.get<{ n: number }>("SELECT COUNT(*) AS n FROM memory_versions")!.n, memories, "记忆没有变化");
			assert.deepEqual(w.h.calls.filter((c) => c.ctx?.tenantId === "t1" && JSON.stringify(c.args).includes(w.secret)), []);
			assert.equal(w.h.app.autonomy.listGrants(HUMAN("carol"))[0]!.status, "active");
			assert.equal(w.h.app.autonomy.listProposals(HUMAN("carol"))[0]!.status, "open");
		});
	}
});

describe("各接口的正常路径", () => {
	let w: World;
	before(async () => { w = await world(); });
	after(async () => { await w?.h.close(); });

	test("每条路由对有权者返回 200", async () => {
		const { h } = w;
		const message = (await h.app.postMessage(HUMAN("alice"), { text: "x", taskId: w.task })).messageId;
		const t = `/tasks/${w.task}`;
		const blob = h.db.putBlob("t1", "diff 正文");
		h.app.store.append(HUMAN("alice"), w.child, [{ type: "artifact.attached", artifact: { id: "art1", kind: "diff", title: "改动", blob } }]);
		h.app.store.append(HUMAN("alice"), w.task, [{ type: "evidence.attached", evidence: { id: "ev1", kind: "screenshot", title: "截图", criterionIds: [], collectedBy: "human", blob } }]);
		const proposed = h.app.memory.propose(HUMAN("bob"), { namespace: "project:alpha", layer: "project", content: "待确认一", source: { kind: "human_stated", ref: "x:1", author: "bob" } }).entry.id;
		const rejected = h.app.memory.propose(HUMAN("bob"), { namespace: "project:alpha", layer: "project", content: "待确认二", source: { kind: "human_stated", ref: "x:2", author: "bob" } }).entry.id;
		const version = () => h.app.store.get(HUMAN("alice"), w.task).version;
		const item = h.app.memory.manifest(HUMAN("alice"), w.manifest).items[0]!.memoryId;

		const ok: [string, string, unknown?, string?][] = [
			["GET", "/me"], ["GET", "/projects"],
			["POST", "/messages", { text: "新需求", project: "alpha", kind: "requirement" }],
			["POST", `/messages/${message}/reassign`, { taskId: w.child }],
			["POST", `/messages/${message}/undo`],
			["POST", `${t}/merge`, { into: w.child }],
			["GET", "/tasks?project=alpha&state=draft,in_review&kind=task&limit=1"], ["GET", `/tasks?parent=${w.task}`],
			["GET", t], ["GET", `${t}/events?from=2`], ["GET", `${t}/brief`], ["GET", `${t}/artifacts/art1`], ["GET", `${t}/evidence/ev1`],
			["POST", `${t}/confirm`, { expectedVersion: 1, size: "M", criteria: [{ text: "新判据", check: "machine", checkId: "test" }], budget: { timeMin: 1, costUsd: 0.5, interrupts: 1 }, subtasks: [{ key: "a", goal: "g", repo: "web", criteriaIds: [], dependsOn: [] }] }],
			["POST", `${t}/redraft`, { goal: "新目标" }], ["POST", `${t}/cancel`, { reason: "r" }], ["POST", `${t}/retry`, { reason: "r" }],
			["POST", `${t}/takeover`, {}], ["POST", `${t}/submit`, { summary: "s" }], ["POST", `${t}/handoff`, { to: "bob", note: "" }],
			["POST", `${t}/autonomy`, { level: "L1", reason: "r" }], ["POST", `${t}/executor`, { executor: { agent: "a" }, reason: "r" }], ["POST", `${t}/defects`, { description: "d" }],
			["POST", `${t}/steps/s1/flag`, {}],
			["POST", `${t}/findings/dismiss`, { expectedVersion: 1, evidenceId: "ev1", reason: "r" }],
			["GET", "/inbox"], ["POST", `/decisions/${w.task}/dec1/resolve`, { option: 0, note: "好" }], ["GET", `${t}/card`],
			["POST", `${t}/accept`, { expectedVersion: version(), inspected: ["risk"], attentionMs: 10 }],
			["POST", `${t}/request-changes`, { expectedVersion: 1, summary: "s", cause: "context_wrong", theme: "lint", commentIds: [] }],
			["POST", `${t}/reject`, { expectedVersion: 1, reason: "r" }],
			["POST", `${t}/comments`, { text: "c", anchor: { artifactId: "art1", path: "a.ts", line: 3 } }],
			["POST", `${t}/delivery/retry`, { repo: "web" }],
			["POST", `${t}/delivery/abandon`, { repo: "web", reason: "手工推过了" }],
			["POST", "/batch/accept", { items: [{ taskId: w.task, expectedVersion: version(), inspected: [] }] }],
			["POST", "/attention", { taskId: w.task, surface: "review", ms: 1200 }],
			["GET", "/memories?layer=project&status=active&q=PNPM"],
			["POST", "/memories", { layer: "project", namespace: "project:alpha", content: "用 vite", subject: "bundler", tags: ["build"] }],
			["GET", "/memories/export"], ["GET", "/memories/notices"], ["GET", "/memories/review-queue?project=alpha"], ["GET", "/memories/review-queue"],
			["GET", `/memories/${w.mem}/history`],
			["POST", `/memories/${proposed}/confirm`], ["POST", `/memories/${rejected}/reject`],
			["GET", `/manifests/${w.manifest}`], ["GET", `/manifests/${w.manifest}/why/${item}`],
			["POST", `/manifests/${w.manifest}/pin`, { memoryId: item, on: true }],
			["POST", `/manifests/${w.manifest}/remove`, { memoryId: item }],
			["POST", `/memories/${w.mem}/correct`, { content: "alpha 改用 bun" }],
			["POST", `/memories/${proposed}/stale`, {}],
			["DELETE", `/memories/${rejected}`],
			["GET", "/grants"], ["POST", "/grants", { taskType: "bug-fix", repo: "web", level: "L3", sampleRate: 0.2 }],
			["POST", "/grants/rollback", { by: "confirmer", confirmer: "alice", reason: "r" }],
			["GET", "/proposals"], ["POST", `/spot-checks/${w.task}`, { pass: false, note: "n" }],
			["GET", "/cockpit?project=alpha"], ["GET", "/metrics?project=alpha&from=0&to=9999999999999"],
			["GET", `${t}/trace`], ["GET", `${t}/trace?format=otlp`],
			["GET", "/observability?project=alpha&hours=6"], ["GET", "/observability/integrity?project=alpha"],
			["GET", "/metrics/trend?project=alpha&weeks=2"], ["GET", "/admin/members"], ["GET", "/tokens"],
			["POST", "/tokens", { kind: "personal", name: "ci", scopes: ["read"], projects: ["alpha"], days: 30 }],
			["POST", "/memories/propose", { namespace: "project:alpha", content: "提交前跑 lint", reason: "上次漏了" }],
			["GET", "/baselines?project=alpha"], ["POST", "/baselines", { project: "alpha", format: "json", content: JSON.stringify([{ id: "h1", proposedAt: "2025-01-01", releasedAt: "2025-01-10", size: "S", hours: { dev: 8 }, escapedDefects: 0 }]) }],
			["POST", "/baselines/alpha/1/lock"], ["GET", "/size-reviews"], ["GET", "/me/focus"],
			["POST", "/me/focus", { dailyLimit: 5, quiet: { from: "22:00", to: "08:00" }, digestAt: ["09:30"], timeZone: "Asia/Shanghai" }], ["GET", "/openapi.json"],
			["POST", "/me/preferences", { theme: "forest", mode: "dark", glass: false }], ["GET", "/me/preferences"],
		];
		for (const [method, path, body] of ok) {
			const res = await h.call("alice", method, path, body);
			assert.equal(res.status, 200, `${method} ${path} → ${res.text}`);
			assert.equal(res.headers.get("cache-control"), "no-store", path);
			assert.equal(res.headers.get("x-content-type-options"), "nosniff", path);
			assert.ok(!res.text.includes("SECRET") && !res.text.includes("secret-command"), `${method} ${path} → ${res.text}`);
		}
		for (const [decision, expected] of [["confirm", "confirmed"], ["dismiss", "dismissed"]] as const) {
			const id = h.app.autonomy.propose(HUMAN("alice"), { kind: "default_criterion", taskType: "bug-fix", repo: "web", evidenceTaskIds: [w.task, w.secret], summary: "s", payload: { text: "t" } }).id;
			const res = await h.call("alice", "POST", `/proposals/${id}/${decision}`);
			assert.equal(res.body.proposal.status, expected);
			assert.deepEqual(res.body.proposal.evidenceTaskIds, [w.task]);
		}
		const confirm = h.calls.find((c) => c.name === "confirmContract")!;
		assert.equal(confirm.ctx!.actor.id, "alice");
		assert.deepEqual(h.calls.find((c) => c.name === "resolveDecision")!.args, [w.task, "dec1", 0, "好"]);
	});

	test("响应形状：/me、/projects、下载、详情与批量", async () => {
		const { h } = w;
		assert.deepEqual((await h.call("root", "GET", "/me")).body, { actor: "root", tenantId: "t1", mode: "production", admin: true });
		const [alpha, ...rest] = (await h.call("bob", "GET", "/projects")).body.projects;
		assert.equal(rest.length, 0);
		assert.equal(alpha.owner, "alice");
		assert.equal(alpha.isOwner, false);
		assert.deepEqual(alpha.repos[0].checks, [{ id: "test", label: "单元测试" }]);

		const art = await h.call("alice", "GET", `/tasks/${w.task}/artifacts/art1`);
		assert.equal(art.text, "diff 正文");
		assert.equal(art.headers.get("content-type"), "text/plain; charset=utf-8");
		assert.match(art.headers.get("content-disposition")!, /^attachment;/);
		assert.equal(art.headers.get("x-truncated"), null);
		assert.equal((await h.call("alice", "GET", `/tasks/${w.task}/evidence/ev1`)).headers.get("content-type"), "image/png");
		// 别的任务上的产物不能借一个可读任务取到
		assert.equal((await h.call("alice", "GET", `/tasks/${w.task}/artifacts/art_secret`)).status, 404);
		assert.equal((await h.call("alice", "GET", `/tasks/${w.child}/evidence/ev1`)).status, 404);
		const big = h.db.putBlob("t1", "a".repeat(1024 * 1024 + 5));
		h.app.store.append(HUMAN("alice"), w.task, [{ type: "artifact.attached", artifact: { id: "big", kind: "data", title: "大", blob: big } }]);
		const cut = await h.call("alice", "GET", `/tasks/${w.task}/artifacts/big`);
		assert.equal(cut.headers.get("x-truncated"), "1");
		assert.equal(cut.text.length, 1024 * 1024);

		const detail = (await h.call("alice", "GET", `/tasks/${w.task}`)).body;
		assert.equal(detail.summary.children, 1);
		assert.equal(detail.progress.total, 1);
		assert.equal(detail.children[0].parent, w.task);

		const missing = await h.call("alice", "GET", "/tasks/task_nope");
		const hidden = await h.call("alice", "GET", `/tasks/${w.secret}`);
		assert.deepEqual(missing.body, hidden.body);
	});

	test("跨项目引用在列表、详情、事件、简报与收件箱里都被抹掉", async () => {
		const { h } = w;
		const mine = createTask(h.app, "alice", "alpha", "依赖别人的任务", { dependsOn: [w.secret] });
		const blockedByMe = createTask(h.app, "carol", "vaultproj", "SECRET-DOWNSTREAM", { dependsOn: [mine.id] });
		confirmed(h.app, mine.id);
		h.app.store.append({ tenantId: "t1", actor: { kind: "system", id: "s" } }, mine.id, [
			{ type: "waiting.entered", on: { kind: "dependency", reason: `等 SECRET-TITLE（${w.secret}）`, taskIds: [w.secret] } },
		]);
		for (const path of [`/tasks/${mine.id}`, `/tasks/${mine.id}/events`, `/tasks/${mine.id}/brief`, "/tasks?project=alpha", "/cockpit", "/inbox", "/metrics"]) {
			const res = await h.call("alice", "GET", path);
			assert.equal(res.status, 200, path);
			for (const s of ["SECRET", w.secret, blockedByMe.id]) assert.ok(!res.text.includes(s), `${path} 泄露 ${s}: ${res.text}`);
		}
		const summary = (await h.call("alice", "GET", `/tasks/${mine.id}`)).body.summary;
		assert.equal(summary.blocking, 0);
		assert.deepEqual(summary.waitingOn, { kind: "dependency", reason: "等待其他任务", taskIds: [] });
		const inbox = (await h.call("alice", "GET", "/inbox")).body;
		assert.ok(inbox.items.length > 0 && inbox.items.every((i: { blocking: number }) => i.blocking === 0));
		assert.equal((await h.call("alice", "GET", `/tasks?before=${w.secret}`)).status, 404);
		assert.deepEqual((await h.call("alice", "GET", `/tasks?parent=${w.secret}`)).body, { tasks: [] });
		// 有两边权限的人照常看到
		assert.ok((await h.call("carol", "GET", `/tasks/${blockedByMe.id}`)).text.includes("SECRET-DOWNSTREAM"));
	});

	test("回放到某个时点：序号或时间，只读且权限与现查相同", async () => {
		const { h } = w;
		const task = createTask(h.app, "alice", "alpha", "回放用", { dependsOn: [w.secret] });
		confirmed(h.app, task.id);
		const events = h.app.store.events(HUMAN("alice"), task.id);
		const at = async (value: string | number, who = "alice") => h.call(who, "GET", `/tasks/${task.id}?at=${encodeURIComponent(value)}`);
		const first = (await at(1)).body;
		assert.deepEqual([first.task.state, first.task.version, first.history.seq, first.history.readOnly, first.history.version], ["draft", 1, 1, true, events.length]);
		assert.equal(first.history.time, events[0]!.at);
		assert.deepEqual([first.draftHash, first.children, first.summary], [undefined, undefined, undefined]);
		assert.ok(!JSON.stringify(first).includes(w.secret), "历史快照同样抹掉看不见的任务");
		const byTime = (await at(new Date(events.at(-1)!.at).toISOString())).body;
		assert.deepEqual([byTime.task.state, byTime.history.seq], ["ready", events.length]);
		assert.equal((await at(999)).body.history.seq, events.length);
		assert.equal((await at("2000-01-01T00:00:00Z")).status, 404);
		for (const bad of ["0", "昨天", "2026-01-01T10:00:00", "1.5", ""]) assert.equal((await at(bad)).status, 400, bad);
		assert.equal((await h.call("alice", "GET", `/tasks/${w.secret}?at=1`)).status, 404);
		assert.equal(h.app.store.events(HUMAN("alice"), task.id).length, events.length);
	});

	test("翻页跳过看不见的任务", async () => {
		const { h } = w;
		const seen: string[] = [];
		let next: string | undefined;
		do {
			const page: { tasks: { id: string; project: string }[]; next?: string } = (await h.call("alice", "GET", `/tasks?limit=2${next ? `&before=${next}` : ""}`)).body;
			seen.push(...page.tasks.map((t) => t.id));
			assert.ok(page.tasks.every((t) => t.project === "alpha"));
			next = page.next;
		} while (next);
		assert.equal(new Set(seen).size, seen.length);
		assert.equal(seen.length, h.app.store.list(HUMAN("alice"), { project: "alpha" }).length);
	});

	test("写记忆的作用域、清单里的他项目任务记忆", async () => {
		const { h } = w;
		const post = (namespace: string, layer: string) => h.call("alice", "POST", "/memories", { layer, namespace, content: "内容" });
		assert.equal((await post("user:bob", "user")).status, 403);
		assert.equal((await post(`task:${w.secret}`, "task")).status, 404);
		assert.equal((await post("working:run1", "working")).status, 400);
		assert.equal((await post("project:alpha", "org")).body.error.code, "gate_rejected");
		assert.equal((await post("user:alice", "user")).body.memory.canDecide, true);
		assert.equal((await post("org", "org")).body.memory.status, "proposed");

		const list = (await h.call("bob", "GET", "/memories")).text;
		assert.ok(!list.includes("SECRET"));
		assert.equal((await h.call("alice", "GET", `/memories/${w.secretTaskMem}/history`)).status, 404);
		const why = await h.call("alice", "GET", `/manifests/${w.manifest}/why/${w.secretTaskMem}`);
		const none = await h.call("alice", "GET", `/manifests/${w.manifest}/why/mem_nothing`);
		assert.deepEqual(why.body, none.body);
		const manifest = (await h.call("alice", "GET", `/manifests/${w.manifest}`)).text;
		for (const s of ["SECRET", w.secretMem, w.secretTaskMem]) assert.ok(!manifest.includes(s), manifest);
		assert.deepEqual((await h.call("bob", "GET", "/memories/review-queue")).body, { items: [] });
		assert.equal((await h.call("bob", "GET", "/memories/review-queue?project=alpha")).status, 403);
		// 管理员可以删除自己看不见的条目（合规删除）
		assert.equal((await h.call("root", "DELETE", `/memories/${w.secretTaskMem}`)).status, 200);
		assert.equal((await h.call("root", "GET", `/memories/${w.secretTaskMem}/history`)).status, 404);
	});

	test("清单返回本任务已剔除的记忆", async () => {
		const { h } = w;
		const get = async () => (await h.call("alice", "GET", `/manifests/${w.manifest}`)).body;
		assert.equal((await h.call("alice", "POST", `/manifests/${w.manifest}/remove`, { memoryId: w.mem })).status, 200);
		// 世界是整组测试共用的，前面的用例可能已经剔除过；重复剔除结果不变
		assert.deepEqual((await get()).removed, [w.mem]);
	});

	test("撤回评论：评论必须在本任务或看得见的子任务上", async () => {
		const { h } = w;
		const comment = (id: string, commentId: string) => h.app.store.append(HUMAN("alice"), id, [
			{ type: "comment.added", comment: { id: commentId, at: 1, by: "alice", text: "x", status: "open" } },
		]);
		comment(w.task, "cm_own");
		comment(w.child, "cm_child");
		const withdraw = (commentId: string) => h.call("alice", "POST", `/tasks/${w.task}/comments/${commentId}/withdraw`);
		for (const id of ["cm_own", "cm_child"]) assert.equal((await withdraw(id)).status, 200, id);
		assert.deepEqual(h.calls.filter((c) => c.name === "withdrawComment").map((c) => c.args), [[w.task, "cm_own"], [w.task, "cm_child"]]);
		assert.equal((await withdraw("cm_nothing")).status, 404);
	});

	test("消息改成新任务：project 透传，只能和 newTask 一起给", async () => {
		const { h } = w;
		const posted = await h.call("alice", "POST", "/messages", { text: "改一下", taskId: w.task });
		const reassign = (body: unknown) => h.call("alice", "POST", `/messages/${posted.body.messageId}/reassign`, body);
		assert.equal((await reassign({ newTask: true, project: "p1" })).status, 200);
		assert.deepEqual(h.calls.filter((c) => c.name === "reassignMessage").at(-1)!.args[1], { newTask: true, project: "p1" });
		assert.equal((await reassign({ taskId: w.task, project: "p1" })).status, 400);
	});

	test("重试交付：很快就结束的直接给结果，慢的先回 pending，错误照常映射", async () => {
		const slow = await harness({ timeouts: { handlerMs: 200 } });
		try {
			const task = createTask(slow.app, "alice", "alpha", "交付").id;
			const retry = () => slow.call("alice", "POST", `/tasks/${task}/delivery/retry`, {});
			assert.equal((await retry()).body.pending, false);
			let finish!: () => void;
			slow.app.retryDelivery = () => new Promise((resolve) => (finish = () => resolve(slow.app.store.get(HUMAN("alice"), task))));
			const res = await retry();
			assert.equal(res.status, 200, res.text);
			assert.equal(res.body.pending, true);
			assert.equal(res.body.task.id, task);
			finish();
			slow.app.retryDelivery = async () => { throw new TnaError("invalid_transition", "没有需要处理的交付"); };
			assert.equal((await retry()).status, 409);
			// 超时之后才失败也不能变成未捕获的拒绝
			slow.app.retryDelivery = () => new Promise((_, reject) => setTimeout(() => reject(new Error("late")), 150));
			assert.equal((await retry()).body.pending, true);
			await new Promise((r) => setTimeout(r, 100));
		} finally {
			await slow.close();
		}
	});

	test("治理：只有受影响范围的负责人或管理员", async () => {
		const { h } = w;
		const grant = (actor: string, repo: string, level = "L2") => h.call(actor, "POST", "/grants", { taskType: "bug-fix", repo, level, sampleRate: 0 });
		assert.equal((await h.call("bob", "GET", "/grants")).status, 403);
		assert.equal((await h.call("bob", "GET", "/proposals")).status, 403);
		assert.equal((await grant("bob", "web")).status, 403);
		assert.equal((await grant("alice", "vault")).status, 403);
		assert.equal((await grant("alice", "lib")).status, 403, "lib 被两个项目共用");
		assert.equal((await grant("alice", "*")).status, 403);
		assert.equal((await grant("root", "nope")).status, 400);
		assert.equal((await grant("root", "vault", "L4")).status, 403, "超出项目上限");
		assert.equal((await grant("root", "*", "L3")).status, 403, "* 取全部项目里最低的上限");
		assert.equal((await grant("root", "lib", "L1")).status, 200);
		assert.ok((await h.call("alice", "GET", "/grants")).body.grants.every((g: { repo: string }) => g.repo === "web"));

		const all = await h.call("alice", "POST", "/grants/rollback", { by: "all", reason: "r" });
		assert.equal(all.status, 403);
		assert.ok(h.app.autonomy.listGrants(HUMAN("root")).some((g) => g.repo === "vault" && g.status === "active"));
		assert.equal((await h.call("root", "POST", "/grants/rollback", { by: "unit", repo: "web", reason: "r" })).status, 400);
		assert.equal((await h.call("root", "POST", "/grants/rollback", { by: "all", reason: "r" })).status, 200);

		const l4 = h.app.autonomy.propose(HUMAN("carol"), { kind: "auto_accept", taskType: "bug-fix", repo: "vault", evidenceTaskIds: [], summary: "s", payload: {} }).id;
		assert.equal((await h.call("carol", "POST", `/proposals/${l4}/confirm`)).status, 403);
		assert.equal((await h.call("alice", "POST", `/proposals/${l4}/dismiss`)).status, 404);
	});

	test("聚合卡含看不见的子任务时拒绝；批量不收 R3", async () => {
		const { h } = w;
		const parent = createTask(h.app, "alice", "alpha", "跨项目需求", { kind: "requirement" });
		createTask(h.app, "carol", "vaultproj", "SECRET-CHILD", { parent: parent.id });
		const card = await h.call("alice", "GET", `/tasks/${parent.id}/card`);
		assert.equal(card.status, 403);
		assert.ok(!card.text.includes("SECRET"));
		assert.equal((await h.call("alice", "GET", `/tasks/${parent.id}`)).body.summary.children, 0);

		const risky = createTask(h.app, "alice", "alpha", "高风险");
		const task = toReview(h.app, risky.id, { risk: "R3" });
		h.calls.length = 0;
		const res = await h.call("alice", "POST", "/batch/accept", { items: [{ taskId: risky.id, expectedVersion: task.version, inspected: [] }] });
		assert.equal(res.body.results[0].error.code, "forbidden");
		assert.equal(h.calls.filter((c) => c.name === "accept").length, 0);
		const single = await h.call("alice", "POST", `/tasks/${risky.id}/accept`, { expectedVersion: task.version, inspected: [] });
		assert.deepEqual([single.body.confirmed, single.body.required], [1, 2]);
		assert.equal((await h.call("alice", "POST", `/tasks/${risky.id}/accept`, { expectedVersion: 1, inspected: [] })).status, 409);
	});

	test("cookie 会话：登录、CSRF、Origin、登出", async () => {
		const { h } = w;
		assert.equal((await h.call("alice", "POST", "/session")).status, 403, "登录要带本站 Origin");
		const login = await h.call("alice", "POST", "/session", undefined, { headers: { origin: ORIGIN } });
		assert.equal(login.status, 200);
		const set = login.headers.get("set-cookie")!;
		assert.match(set, new RegExp(`^${SESSION_COOKIE}=[^;]+; Path=/; Max-Age=\\d+; HttpOnly; Secure; SameSite=Strict$`));
		const cookie = set.split(";")[0]!;

		const me = await h.call(undefined, "GET", "/me", undefined, { headers: { cookie } });
		const csrf = me.body.csrfToken as string;
		assert.ok(csrf);
		const write = (headers: Record<string, string>) => h.call(undefined, "POST", "/attention", { taskId: w.task, surface: "other", ms: 1 }, { headers: { cookie, ...headers } });
		for (const headers of [
			{}, { origin: ORIGIN }, { "x-csrf-token": csrf }, { origin: ORIGIN, "x-csrf-token": `${csrf.slice(0, -1)}_` },
			{ origin: "https://tna.example.evil", "x-csrf-token": csrf }, { origin: "http://tna.example", "x-csrf-token": csrf }, { origin: "null", "x-csrf-token": csrf },
		] as Record<string, string>[]) assert.equal((await write(headers)).status, 403, JSON.stringify(headers));
		assert.equal((await write({ origin: ORIGIN, "x-csrf-token": csrf })).status, 200);
		assert.equal((await h.call(undefined, "DELETE", "/memories/x", undefined, { headers: { cookie } })).status, 403);
		// 带了 Authorization 就不回落到 cookie
		assert.equal((await h.call(undefined, "GET", "/me", undefined, { headers: { cookie, authorization: "Bearer bad" } })).status, 401);
		assert.equal((await h.call(undefined, "DELETE", "/session", undefined, { headers: { cookie, origin: ORIGIN, "x-csrf-token": csrf } })).status, 200);
		assert.equal((await h.call(undefined, "GET", "/me", undefined, { headers: { cookie } })).status, 401);
	});

	test("请求体里的身份字段一律拒收；幂等键按操作者与端点隔离", async () => {
		const { h } = w;
		for (const field of ["actor", "tenantId", "by", "__proto__"]) {
			const res = await h.call("alice", "POST", `/tasks/${w.task}/cancel`, undefined, { raw: `{"reason":"r","${field}":"carol"}` });
			assert.equal(res.status, 400, field);
		}
		h.calls.length = 0;
		for (const actor of ["alice", "alice", "bob"]) {
			await h.call(actor, "POST", `/tasks/${w.task}/cancel`, { reason: "r" }, { headers: { "idempotency-key": "k1" } });
		}
		const keys = h.calls.map((c) => c.ctx!.idempotencyKey);
		assert.equal(keys[0], keys[1]);
		assert.notEqual(keys[0], keys[2]);
		assert.equal((await h.call("alice", "POST", `/tasks/${w.task}/takeover`, undefined, { headers: { "idempotency-key": "x".repeat(129) } })).status, 400);
		const write = () => h.call("alice", "POST", "/memories", { layer: "user", namespace: "user:alice", content: "幂等" }, { headers: { "idempotency-key": "m1" } });
		assert.equal((await write()).body.memory.id, (await write()).body.memory.id);
	});
});

describe("写接口的 Idempotency-Key", () => {
	let h: Harness;
	before(async () => { h = await harness(); });
	after(async () => { await h?.close(); });
	const key = (k: string) => ({ headers: { "idempotency-key": k } });
	const twice = async (actor: string, method: string, path: string, body: unknown, k: string) => {
		const first = await h.call(actor, method, path, body, key(k));
		const again = await h.call(actor, method, path, body, key(k));
		assert.equal(first.status, 200, `${method} ${path} ${first.text}`);
		assert.deepEqual([again.status, again.body], [200, first.body], `${method} ${path}`);
		return first.body;
	};
	const ledger = () => JSON.stringify([
		h.db.all("SELECT * FROM tna_api_idem"),
		h.db.all("SELECT name FROM sqlite_master WHERE name='tna_orch_idem'").length ? h.db.all("SELECT * FROM tna_orch_idem") : [],
	]);

	test("记忆与授权的写接口重发返回首次结果；账本里没有正文，删除后指纹也清掉", async () => {
		const add = (content: string, k: string) => twice("bob", "POST", "/memories", { layer: "project", namespace: "project:alpha", content }, k);
		const one = (await add("不可外传的约定甲", "add-1")).memory.id;
		const two = (await add("不可外传的约定乙", "add-2")).memory.id;
		await twice("alice", "POST", `/memories/${one}/confirm`, undefined, "k-confirm");
		await twice("alice", "POST", `/memories/${two}/reject`, undefined, "k-reject");
		const corrected = await twice("alice", "POST", `/memories/${one}/correct`, { content: "不可外传的约定丙" }, "k-correct");
		const mismatch = await h.call("alice", "POST", `/memories/${one}/correct`, { content: "别的内容" }, key("k-correct"));
		assert.deepEqual([mismatch.status, mismatch.body.error.code], [409, "idempotency_mismatch"]);
		const next = corrected.memory.id;
		await twice("alice", "POST", `/memories/${next}/stale`, {}, "k-stale");
		assert.doesNotMatch(ledger(), /不可外传/);

		await twice("alice", "DELETE", `/memories/${next}`, undefined, "k-delete");
		assert.equal(h.db.all("SELECT 1 FROM tna_api_idem WHERE subject=? OR json_extract(result, '$.memoryId')=?", next, next).length, 1, "只剩删除本身这一条");

		const grant = await twice("alice", "POST", "/grants", { taskType: "bug-fix", repo: "web", level: "L3", sampleRate: 0.1 }, "k-grant");
		assert.equal(h.app.autonomy.listGrants(HUMAN("alice")).length, 1);
		assert.equal(h.app.autonomy.listGrants(HUMAN("alice"))[0]!.id, grant.grant.id);
		await twice("alice", "POST", "/grants/rollback", { by: "unit", taskType: "bug-fix", repo: "web", reason: "停" }, "k-rollback");
	});
});

describe("接真实编排器", () => {
	async function real() {
		const h = realHarness();
		await h.app.start();
		const server = createTnaServer({ app: h.app, db: h.db, auth: { mode: "demo", token: "tok", tenantId: "t1" }, tenants: realTenants, webRoot: "." });
		await server.listen();
		const call = async (actor: string, method: string, path: string, body?: unknown, headers: Record<string, string> = {}) => {
			const res = await fetch(`http://127.0.0.1:${server.port}/api/v1${path}`, {
				method, headers: { authorization: "Bearer tok", "x-actor": actor, ...(body === undefined ? {} : { "content-type": "application/json" }), ...headers },
				...(body === undefined ? {} : { body: JSON.stringify(body) }),
			});
			return { status: res.status, body: (await res.json()) as any };
		};
		return { h, call, async close() { await server.close(); await h.close(); } };
	}

	test("确认契约核对草案标识：判据 id 相同的另一版草案不会被当成看过的那版", async () => {
		const w = await real();
		try {
			const draft = w.h.draft;
			w.h.draft = async (r) => {
				const d = await draft(r);
				if (r.background?.includes("支付")) d.contract.constraints = ["不得修改支付模块"];
				return d;
			};
			const id = await w.h.delegate();
			const before = (await w.call("alice", "GET", `/tasks/${id}`)).body;
			await w.call("olivia", "POST", `/tasks/${id}/redraft`, { background: "不要动支付" });
			const now = (await w.call("alice", "GET", `/tasks/${id}`)).body;
			assert.notEqual(now.draftHash, before.draftHash);
			const criteria = before.task.draft.contract.criteria.map((c: any) => ({ id: c.id, text: c.text, check: c.check }));
			const stale = await w.call("alice", "POST", `/tasks/${id}/confirm`, { expectedVersion: now.task.version, draftHash: before.draftHash, criteria });
			assert.deepEqual([stale.status, stale.body.error.code], [409, "conflict"]);
			const blind = await w.call("alice", "POST", `/tasks/${id}/confirm`, { expectedVersion: now.task.version, criteria });
			assert.equal(blind.status, 400);
			const body = { expectedVersion: now.task.version, draftHash: now.draftHash, criteria };
			const ok = await w.call("alice", "POST", `/tasks/${id}/confirm`, body, { "idempotency-key": "c1" });
			assert.equal(ok.status, 200, JSON.stringify(ok.body));
			const again = await w.call("alice", "POST", `/tasks/${id}/confirm`, body, { "idempotency-key": "c1" });
			assert.equal(again.status, 200, "同键重发拿到首次结果");
		} finally {
			await w.close();
		}
	});

	test("抽中复核的任务不进批量分组，批量接受拒绝，审阅卡标明并要求查看", async () => {
		const w = await real();
		try {
			// 抽检只发生在本可自动验收的任务上：改动要有检查盯着
			w.h.executor.proven();
			// 先攒够按原样接受的记录，L4 授权才生效
			for (let i = 0; i < 21; i++) {
				w.h.accept(await w.h.run(`修复登录超时 ${i}`));
				await w.h.idle();
			}
			const grant = await w.call("olivia", "POST", "/grants", { taskType: "bug-fix", repo: "site", level: "L4", sampleRate: 1 });
			assert.equal(grant.status, 200, JSON.stringify(grant.body));
			const ids = [await w.h.run("修复登录超时 X", {}, { autonomy: "L4" }), await w.h.run("修复登录超时 Y", {}, { autonomy: "L4" })];
			assert.deepEqual(ids.map((id) => w.h.task(id).state), ["in_review", "in_review"]);
			assert.deepEqual((await w.call("alice", "GET", "/inbox")).body.groups, []);
			const cards = await Promise.all(ids.map((id) => w.call("alice", "GET", `/tasks/${id}/card`)));
			assert.equal(cards[0]!.body.card.sampled, true);
			assert.deepEqual(cards[0]!.body.card.mustInspect, ["criteria", "changes", "verifier"]);
			const items = cards.map((c) => ({ taskId: c.body.card.taskId, expectedVersion: c.body.version, inspected: c.body.card.mustInspect }));
			const out = await w.call("alice", "POST", "/batch/accept", { items });
			assert.deepEqual(out.body.results.map((r: any) => [r.ok, r.error.code]), [[false, "forbidden"], [false, "forbidden"]]);
			const single = await w.call("alice", "POST", `/tasks/${ids[0]}/accept`, { expectedVersion: items[0]!.expectedVersion, inspected: [] });
			assert.equal(single.status, 403);
		} finally {
			await w.close();
		}
	});
});
