/**
 * 界面测试用的假服务端：按 docs/tna/http-api.md 实现接口，数据在内存里，状态真的会变。
 * 审阅卡、收件箱、批量分组直接用产品里的纯函数，保证 mustInspect 等语义一致。
 * 单独运行：node tests/fixtures/tna-web-server.mjs [端口]
 */
import { createHash, randomUUID } from "node:crypto";
import { readFileSync } from "node:fs";
import { createServer } from "node:http";
import { extname, join, normalize } from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";
import { crc32, deflateSync } from "node:zlib";
import { buildCard, groupHomogeneous } from "../../src/tna/review/card.ts";
import { buildInbox } from "../../src/tna/review/inbox.ts";
import { addReview, serveSandbox } from "./tna-web-review.mjs";
import { enterpriseRoutes } from "./tna-web-enterprise.mjs";
import { traceData } from "./tna-web-trace.mjs";

const WEB = fileURLToPath(new URL("../../web/tna", import.meta.url));
export const HOSTILE = `"'><img src=x onerror=window.__xss=1><script>window.__xss=1</script>`;
/** 这些字段决定界面走哪个分支；hostile="text" 时保持原值，"all" 时一并污染 */
const ENUMS = new Set(["kind", "state", "level", "risk", "check", "status", "category", "action", "actions", "mustInspect", "layer", "ball", "autonomy", "conclusion", "severity", "cause", "collectedBy", "phase", "unit", "trust", "confidence", "form", "access", "effects", "suggestedSize", "size", "theme"]);

const MIN = 60_000;
const HOUR = 60 * MIN;

// ── 素材 ──────────────────────────────────────────────

/** 画一张很小的登录页示意图 */
function png(after) {
	const w = 480;
	const h = 300;
	const raw = Buffer.alloc((w * 3 + 1) * h, 0);
	const rect = (x, y, rw, rh, [r, g, b]) => {
		for (let j = y; j < y + rh; j++) for (let i = x; i < x + rw; i++) raw.set([r, g, b], j * (w * 3 + 1) + 1 + i * 3);
	};
	rect(0, 0, w, h, [238, 240, 243]);
	rect(110, 30, 260, 240, [255, 255, 255]);
	rect(135, 55, 110, 14, [40, 46, 56]);
	rect(135, 90, 210, 30, [225, 228, 233]);
	rect(135, 130, 210, 30, [225, 228, 233]);
	if (after) {
		rect(135, 172, 210, 34, [222, 232, 250]);
		rect(137, 174, 40, 30, [36, 80, 184]);
	} else {
		rect(135, 172, 110, 34, [225, 228, 233]);
		for (let i = 0; i < 9; i++) rect(255 + i * 10, 176 + (i % 3) * 7, 6, 16, [90, 100, 115]);
	}
	rect(135, 222, 210, 30, [36, 80, 184]);
	return encodePng(w, h, raw);
}

/** raw：每行一个过滤字节加 RGB */
export function encodePng(w, h, raw) {
	const chunk = (type, data) => {
		const body = Buffer.concat([Buffer.from(type), data]);
		const out = Buffer.alloc(body.length + 8);
		out.writeUInt32BE(data.length, 0);
		body.copy(out, 4);
		out.writeUInt32BE(crc32(body), body.length + 4);
		return out;
	};
	const head = Buffer.alloc(13);
	head.writeUInt32BE(w, 0);
	head.writeUInt32BE(h, 4);
	head.set([8, 2, 0, 0, 0], 8);
	return Buffer.concat([Buffer.from([137, 80, 78, 71, 13, 10, 26, 10]), chunk("IHDR", head), chunk("IDAT", deflateSync(raw)), chunk("IEND", Buffer.alloc(0))]);
}

export function fileDiff(path, lines, start = 1) {
	const old = lines.filter((l) => l[0] !== "+").length;
	const next = lines.filter((l) => l[0] !== "-").length;
	return `diff --git a/${path} b/${path}\nindex 1111111..2222222 100644\n--- a/${path}\n+++ b/${path}\n@@ -${start},${old} +${start},${next} @@\n${lines.join("\n")}\n`;
}

const AUTH_DIFF = fileDiff("src/auth/login.ts", [
	" export async function login(req: LoginRequest) {",
	"-  const user = await users.verify(req.name, req.password);",
	"+  const fingerprint = readFingerprint(req.headers);",
	"+  if (!fingerprint) throw new LoginError(\"device_unknown\");",
	"+  const user = await users.verify(req.name, req.password);",
	"+  await devices.remember(user.id, fingerprint);",
	"   return sessions.issue(user);",
	" }",
], 40) + fileDiff("src/auth/fingerprint.ts", [
	"+export function readFingerprint(headers: Headers): string | undefined {",
	"+  const value = headers.get(\"x-device-fingerprint\");",
	"+  return value && /^[a-f0-9]{32}$/.test(value) ? value : undefined;",
	"+}",
]) + fileDiff("test/login.test.ts", [
	" test(\"密码错误返回 401\", async () => {",
	"+  headers.set(\"x-device-fingerprint\", FP);",
	"   assert.equal((await post(\"/login\", bad)).status, 401);",
	" });",
], 12) + fileDiff("package-lock.json", Array.from({ length: 2400 }, (_, i) => `+    "node_modules/dep-${i}": { "version": "1.0.${i}" },`));

const PURGE_DIFF = fileDiff("scripts/purge-captcha.sql", [
	"+-- 删除 90 天前的验证码记录",
	"+DELETE FROM captcha_attempts WHERE created_at < now() - interval '90 days';",
]);

const bugDiff = (site) => fileDiff(`sites/${site}/src/form.ts`, [
	" const submit = () => {",
	"-  send(form);",
	"+  if (!pending) send(form);",
	" };",
], 8);

// ── 数据 ──────────────────────────────────────────────

function seed(now) {
	const blobs = new Map();
	const task = (id, over) => ({
		tenantId: "demo", id, kind: "task", taskType: "feature", project: "account", title: id,
		intent: { goal: over.title ?? id, utteranceRefs: [] }, contractConfirmed: true, state: "ready", ball: "system",
		plan: [], checkpoints: [], manifests: [], artifacts: [], evidence: [], decisions: [], decisionRequests: [], changeGroups: [],
		agentNotes: { tradeoffs: [], rejectedOptions: [], uncertainties: [] }, comments: [],
		relations: { children: [], dependsOn: [], related: [] },
		ownership: { delegator: "lin", reviewers: ["lin"], executor: "agent:sonnet", watchers: [] },
		usage: { inputTokens: 41_000, outputTokens: 8_200, cacheReadTokens: 30_000, costUsd: 0.62, activeMs: 14 * MIN },
		interruptsUsed: 0, runs: 1, submissions: 1, delivery: [], attentionMs: 0, escapedDefects: 0,
		createdAt: now - 6 * HOUR, updatedAt: now - 20 * MIN, enteredAt: {}, version: 7,
		...over,
	});
	const criterion = (id, text, status = "pass", check = "machine", refs = []) => ({ id, text, status, check, evidenceRefs: refs, ...(check === "machine" ? { command: "npm test" } : {}) });
	const contract = (criteria, over = {}) => ({ criteria, constraints: ["不改数据库结构"], budget: { timeMin: 180, costUsd: 5, interrupts: 3 }, autonomy: "L3", ...over });
	const risk = (level, over = {}) => ({ level, reasons: [], sensitiveSurfaces: [], irreversible: [], unverified: [], novelty: [], engineVersion: "risk-1", ...over });
	const verifier = (conclusion = "pass", findings = []) => ({ id: `v-${conclusion}`, model: "opus", independentModel: true, conclusion, findings, at: now - HOUR });
	const diffArtifact = (id, repo, text, title = "改动") => {
		blobs.set(id, { type: "text/plain", body: text });
		return { id, kind: "diff", title, repo };
	};
	const testLog = (id, title, criterionIds) => {
		blobs.set(id, { type: "text/plain", body: "✔ 登录成功 (41ms)\n✔ 密码错误返回 401 (12ms)\n✔ 缺少设备指纹被拒 (9ms)\n3 passed, 0 failed" });
		return { id, kind: "test_result", title, ok: true, criterionIds, blob: id, collectedBy: "system", command: "npm test", exitCode: 0 };
	};
	const shot = (id, phase) => {
		blobs.set(id, { type: "image/png", body: png(phase === "after") });
		return { id, kind: "screenshot", title: "登录页", criterionIds: [], blob: id, collectedBy: "system", phase };
	};

	const tasks = [];
	tasks.push(task("t-decide", {
		title: "商城站接入新验证码组件", state: "waiting", ball: "human", taskType: "migration",
		waitingOn: { kind: "human", reason: "依赖版本冲突，等你决定", decisionId: "d-1" },
		contract: contract([criterion("c1", "登录页使用新验证码组件", "pending")]),
		plan: [{ id: "p1", text: "替换组件", status: "done" }, { id: "p2", text: "解决依赖冲突", status: "active" }, { id: "p3", text: "补端到端测试", status: "pending" }],
		decisionRequests: [{
			id: "d-1", taskId: "t-decide", kind: "choice", question: "新组件要求 React 18，商城站是 17。升级依赖还是加兼容层？",
			options: [
				{ label: "升级依赖", consequence: "一并升级到 React 18，需要回归整站，多花约 2 小时" },
				{ label: "加兼容层", consequence: "只改登录页，改动小；兼容层以后要拆" },
			],
			recommended: 1, timeout: { afterMin: 90, defaultOption: 1 }, createdAt: now - 38 * MIN, status: "open",
		}],
		manifests: ["m-auth"],
	}));
	tasks.push(task("t-gray", { title: "给登录改动加灰度开关", relations: { children: [], dependsOn: ["t-decide"], related: [] }, contract: contract([criterion("c1", "开关默认关闭", "pending")]) }));
	tasks.push(task("t-track", { title: "补充验证码埋点", relations: { children: [], dependsOn: ["t-decide"], related: [] }, contract: contract([criterion("c1", "通过与失败都有埋点", "pending")]) }));

	tasks.push(task("t-auth", {
		title: "登录接口增加设备指纹校验", state: "in_review", ball: "human", version: 14,
		enteredAt: { in_review: now - 2 * HOUR },
		contract: contract([
			criterion("c1", "缺少设备指纹的登录请求被拒绝", "pass", "machine", ["e-test"]),
			criterion("c2", "密码错误仍返回 401", "pass", "machine", ["e-test"]),
			criterion("c3", "老版本客户端有清晰的升级提示", "needs_judgment", "human"),
		]),
		changeGroups: [
			{ intent: "登录时校验设备指纹", summary: "读取请求头，缺失则拒绝，通过后记录设备。", artifactRefs: ["a-auth"], files: ["src/auth/login.ts", "src/auth/fingerprint.ts"] },
			{ intent: "同步测试", summary: "现有用例补上指纹请求头。", artifactRefs: ["a-auth"], files: ["test/login.test.ts"] },
		],
		artifacts: [diffArtifact("a-auth", "web-shop", AUTH_DIFF)],
		evidence: [testLog("e-test", "单元测试 3 项", ["c1", "c2"]), shot("e-before", "before"), shot("e-after", "after")],
		agentNotes: { tradeoffs: ["指纹缺失时直接拒绝，而不是降级放行"], rejectedOptions: ["在网关层校验：需要改网关配置，超出范围"], uncertainties: ["老版本 App 是否都会带这个请求头，没有数据"] },
		verifier: verifier("mixed", [{ criterionId: "c3", severity: "warn", text: "拒绝时只返回错误码，客户端没有对应文案。" }]),
		risk: risk("R2", { reasons: ["触及鉴权逻辑", "有 1 条标准需要人判断", "验证器有异议"], sensitiveSurfaces: ["鉴权", "依赖"], unverified: ["老版本 App 的兼容性没有任何测试覆盖", "并发登录时设备记录的写入没有验证"] }),
		manifests: ["m-auth"],
		comments: [
			{ id: "cm-a", at: now - 90 * MIN, by: "lin", text: "指纹长度也要校验", status: "open", anchor: { artifactId: "a-auth-old", path: "src/auth/session.ts", line: 3 } },
			{ id: "cm-b", at: now - 80 * MIN, by: "zhao", text: "日志先不用加", status: "withdrawn" },
		],
		decisions: [{ id: "dec-1", at: now - 3 * HOUR, by: { kind: "human", id: "lin" }, question: "指纹缺失时怎么办", choice: "拒绝登录", rationale: "安全优先", alternatives: ["放行并记录"] }],
	}));

	tasks.push(task("t-purge", {
		title: "清理 90 天前的验证码记录", state: "in_review", ball: "human", taskType: "data-ops", version: 9,
		enteredAt: { in_review: now - 45 * MIN },
		contract: contract([criterion("c1", "只删除 90 天以前的记录", "pass")], { autonomy: "L1" }),
		changeGroups: [{ intent: "删除过期记录", summary: "新增一条清理语句，接受后在生产库执行。", artifactRefs: ["a-purge"], files: ["scripts/purge-captcha.sql"] }],
		artifacts: [diffArtifact("a-purge", "web-shop", PURGE_DIFF)],
		verifier: verifier("pass"),
		risk: risk("R3", { reasons: ["接受后会在生产库删除约 120 万行记录，删除后无法恢复"], irreversible: ["data_delete"], sensitiveSurfaces: ["数据迁移"] }),
	}));

	for (const [i, site, name] of [[1, "shop", "商城"], [2, "club", "会员"], [3, "help", "帮助中心"]]) {
		tasks.push(task(`t-bug${i}`, {
			title: `修复${name}站重复提交登录表单的问题`, state: "in_review", ball: "human", taskType: "bug-fix", version: 5,
			enteredAt: { in_review: now - (20 + i) * MIN },
			contract: contract([criterion("c1", "连续点击只发一次登录请求", "pass", "machine", [`e-bug${i}`])]),
			changeGroups: [{ intent: "提交中忽略重复点击", summary: "发送前检查是否有进行中的请求。", artifactRefs: [`a-bug${i}`], files: [`sites/${site}/src/form.ts`] }],
			artifacts: [diffArtifact(`a-bug${i}`, `web-${site}`, bugDiff(site))],
			evidence: [testLog(`e-bug${i}`, "单元测试", ["c1"])],
			verifier: verifier("pass"),
			risk: risk("R1", { reasons: ["这类改动还不到 20 次历史记录"] }),
		}));
	}

	const sites = [["a", "主站"], ["b", "商家后台"], ["c", "开放平台"]];
	tasks.push(task("t-login", {
		kind: "requirement", size: "M", title: "多个站点登录页接入新验证码组件", state: "in_review", ball: "human", taskType: "migration", version: 21,
		enteredAt: { in_review: now - 30 * MIN },
		contract: contract([criterion("c1", "所有站点登录页使用新组件", "pass"), criterion("c2", "端到端登录测试通过", "pass")]),
		relations: { children: sites.map(([k]) => `t-site-${k}`), dependsOn: [], related: [] },
		manifests: ["m-auth"],
	}));
	for (const [k, name] of sites) {
		tasks.push(task(`t-site-${k}`, {
			title: `${name}接入新验证码组件`, state: "in_review", ball: "human", taskType: "migration", enteredAt: { in_review: now - 31 * MIN },
			relations: { parent: "t-login", children: [], dependsOn: [], related: [] },
			contract: contract([criterion("c1", "所有站点登录页使用新组件"), criterion("c2", "端到端登录测试通过")]),
			changeGroups: [
				{ intent: "替换验证码组件", summary: "换用统一的滑块验证组件。", artifactRefs: [`a-${k}`], files: [`sites/${k}/src/form.ts`, "src/captcha.js"] },
				...(k === "b" ? [{ intent: "保留图形验证码作为后备", summary: "内网环境加载不了滑块时回退。", artifactRefs: [`a-${k}`], files: [`sites/${k}/src/fallback.ts`] }] : []),
			],
			artifacts: [diffArtifact(`a-${k}`, `web-${k}`, bugDiff(k) + fileDiff("src/captcha.js", ["+export const verify = (token) => token === \"ok\";"]) + (k === "b" ? fileDiff("sites/b/src/fallback.ts", ["+export const fallback = imageCaptcha;"]) : ""))],
			verifier: verifier("pass"),
			risk: risk("R2", { reasons: ["触及登录页"], sensitiveSurfaces: ["鉴权"] }),
		}));
	}

	tasks.push(task("t-failed", {
		title: "升级支付回调的签名算法", state: "failed", ball: "human", project: "pay",
		failure: { reason: "沙箱里拉不到私有依赖 @corp/sign", at: now - 3 * HOUR },
		contract: contract([criterion("c1", "旧签名在过渡期内仍能通过", "pending")]),
	}));
	tasks.push(task("t-running", {
		title: "整理账户注销的接口文档", state: "running", ball: "agent", currentRunId: "r-9",
		contract: contract([criterion("c1", "每个接口有请求示例", "pending", "human")]),
		plan: [{ id: "p1", text: "梳理接口", status: "done" }, { id: "p2", text: "写示例", status: "active" }],
	}));
	tasks.push(task("t-auto", {
		title: "修正帮助页的错别字", state: "accepted", ball: "system", taskType: "doc-fix",
		contract: contract([criterion("c1", "拼写检查通过")], { autonomy: "L4" }), risk: risk("R0"), verifier: verifier("pass"),
		acceptedBy: { actor: { kind: "policy", id: "g-1" }, policyId: "g-1", confirmations: [] },
	}));
	tasks.push(task("t-ship", {
		title: "修复 iOS 上登录页白屏", state: "accepted", ball: "system", taskType: "bug-fix", updatedAt: now - 60 * HOUR,
		contract: contract([criterion("c1", "iOS 16 上能打开登录页")]), risk: risk("R2"), verifier: verifier("pass"),
		acceptedBy: { actor: { kind: "human", id: "lin" }, confirmations: ["lin"] },
		origin: { provider: "sentry", kind: "alert", key: "sentry:issue:900", label: "TypeError: undefined is not a function", url: "https://sentry.example/issues/900" },
		delivery: [{ repo: "web-shop", branch: "tna/t-ship", commit: "4f1c2d3e5a6b7c8d9e0f1a2b3c4d5e6f7a8b9c0d", at: now - 60 * HOUR }],
		pullRequests: [{ repo: "web-shop", number: 218, url: "https://github.example/acme/web-shop/pull/218", state: "merged", head: "4f1c2d3e5a6b7c8d9e0f1a2b3c4d5e6f7a8b9c0d", mergeCommit: "9a8b7c6d5e4f3a2b1c0d9e8f7a6b5c4d3e2f1a0b", mergedAt: now - 59 * HOUR, mergedBy: "zhao", checks: { state: "passed", total: 4, passed: 4, failing: [] } }],
		releases: [{ repo: "web-shop", label: "正式环境", attempt: 1, status: "ready", commit: "9a8b7c6d5e4f3a2b1c0d9e8f7a6b5c4d3e2f1a0b", command: "./scripts/deploy.sh production --wait", checks: [{ command: "npm run test:smoke", ok: true }, { command: "npm run build", ok: true }], confirmations: [], at: now - 58 * HOUR }],
	}));
	tasks.push(task("t-ci", {
		title: "CI: 端到端测试 (main)", state: "accepted", ball: "system", taskType: "bug-fix", updatedAt: now - 61 * HOUR,
		contract: contract([criterion("c1", "端到端测试通过")]), risk: risk("R1"), verifier: verifier("pass"),
		acceptedBy: { actor: { kind: "human", id: "lin" }, confirmations: ["lin"] },
		origin: { provider: "github", kind: "ci", key: "ci:acme/web-shop:7:main", label: "acme/web-shop · 端到端测试", url: "https://github.example/acme/web-shop/actions/runs/11" },
		delivery: [{ repo: "web-shop", branch: "tna/t-ci", commit: "1111111111111111111111111111111111111111", at: now - 61 * HOUR }],
		pullRequests: [{ repo: "web-shop", number: 221, url: "javascript:window.__xss=1", state: "open", head: "2222222222222222222222222222222222222222", checks: { state: "failed", total: 5, passed: 3, failing: ["端到端测试", "类型检查"] } }],
		releases: [{ repo: "web-shop", label: "预发环境", attempt: 2, status: "unknown", commit: "1111111111111111111111111111111111111111", command: "make deploy", checks: [], confirmations: ["lin", "zhao"], detail: "发布命令开始之后服务中断过，不知道有没有执行完。请到生产环境看一下", at: now - 60 * HOUR }],
	}));
	const draftCriteria = [
		{ id: "c1", text: "导出的对账单按门店分页，金额与订单一致", check: "machine", command: "npm run test:export", status: "pending", evidenceRefs: [], repo: "orders" },
		{ id: "c2", text: "超过 5 万行时转为后台任务并通知", check: "human", status: "pending", evidenceRefs: [] },
		{ id: "c3", text: "没有权限的门店导不出数据", check: "machine", command: "npm run test:acl", status: "pending", evidenceRefs: [], repo: "orders" },
	];
	tasks.push(task("t-contract", {
		kind: "requirement", title: "订单中心支持按门店导出对账单", state: "clarifying", ball: "human", project: "pay", contractConfirmed: false, version: 3,
		enteredAt: { clarifying: now - 12 * MIN },
		intent: { goal: "财务需要按门店导出月度对账单，现在只能整库导出后手工拆分。", utteranceRefs: [] },
		draft: {
			contract: contract(draftCriteria, { autonomy: "L2" }),
			scope: { resources: [{ kind: "repo", id: "orders", access: "write" }, { kind: "repo", id: "admin-web", access: "write" }, { kind: "service", id: "report-db", access: "read" }], memoryNamespaces: ["project:pay"], effects: ["repo_write", "branch_push"], credentialTtlMin: 60 },
			suggestedSize: "M",
			subtasks: [
				{ key: "api", goal: "订单服务提供按门店导出接口", repo: "orders", criteriaIds: ["c1", "c3"], dependsOn: [] },
				{ key: "ui", goal: "后台增加导出入口", repo: "admin-web", criteriaIds: ["c2"], dependsOn: ["api"] },
			],
			origin: { kind: "model", model: "sonnet" },
			openQuestions: ["退款订单算在下单月还是退款月？"],
		},
	}));

	const memory = (id, over) => ({
		tenantId: "demo", id, version: 1, namespace: "project:account", layer: "project", content: id,
		source: { kind: "human_stated", ref: "task:t-auth#3", author: "lin" }, status: "active", confidence: "high", trust: "instruction",
		tags: [], visibleTo: [], pinnedFor: [], proposedBy: "lin", createdAt: now - 72 * HOUR, updatedAt: now - 24 * HOUR,
		stats: { loaded: 12, cited: 8, removed: 0 }, canDecide: true, ...over,
	});
	const memories = [
		memory("mem-gray", { content: "登录相关改动必须带灰度开关", source: { kind: "human_stated", ref: "task:t-auto#9", author: "lin", quote: "以后动登录都先灰度" } }),
		memory("mem-track", { content: "埋点事件名使用旧版 login_click 规范", source: { kind: "document", ref: "doc:docs/track.md@a1b2c3" }, supersededBy: "mem-track2" }),
		memory("mem-track2", { content: "埋点事件名统一用 auth.login.submit 格式", version: 2 }),
		memory("mem-react", { content: "商城站还在用 React 17", layer: "project", status: "proposed", confidence: "low", source: { kind: "agent_inferred", ref: "task:t-decide#5" } }),
		memory("mem-pref", { content: "先给结论，再给细节", namespace: "user:lin", layer: "user" }),
		memory("mem-wiki", { content: "验证码组件的接入文档（外部页面摘录）", layer: "project", trust: "data", source: { kind: "external", ref: "url:https://wiki.example/captcha" } }),
		memory("mem-old", { content: "构建使用 Node 18", status: "stale" }),
	];
	const manifestItem = (m, cite, over = {}) => ({
		memoryId: m.id, version: m.version, cite, layer: m.layer, namespace: m.namespace, content: m.content, source: m.source,
		reason: "命中关键词「登录」，且属于本项目", confirmedAt: now - 48 * HOUR, tokens: 40, form: "full", pinned: false,
		usage: { cited: false, influencedSteps: [] }, ...(m.supersededBy ? { supersededBy: m.supersededBy } : {}), ...over,
	});
	const manifest = (id, items) => ({
		tenantId: "demo", id, runId: "r-1", taskId: "t-auth", policyVersion: "route-1", memorySnapshot: 80, compiledAt: now - 3 * HOUR,
		tokenBudget: 6000, tokensUsed: 40 * items.length, items,
		excludedSample: [{ memoryId: "mem-old", cause: "stale", detail: "已标为过期" }],
		excludedCounts: { permission: 2, budget: 0, relevance: 14, stale: 1, user_removed: 0 }, inputHash: "abc",
	});
	const manifests = new Map([["m-auth", manifest("m-auth", [
		manifestItem(memories[0], "M1", { usage: { cited: true, influencedSteps: ["计划第 3 步"] } }),
		manifestItem(memories[1], "M2", { usage: { cited: true, influencedSteps: ["补充埋点"] } }),
		manifestItem(memories[5], "M3", { reason: "关键词「验证码」", confirmedAt: undefined }),
	])]]);

	return {
		tasks: new Map(tasks.map((t) => [t.id, t])),
		blobs, memories: new Map(memories.map((m) => [m.id, m])), manifests,
		history: new Map([["mem-track2", [memory("mem-track2", { content: "埋点事件名用 login_submit" }), memories[2]]]]),
		notices: [{ id: "n-1", at: now - 5 * HOUR, recipient: "lin", kind: "superseded", memoryId: "mem-track", otherId: "mem-track2", message: "「埋点规范」有了新版本，旧版已被取代。" }],
		inboxNotices: [{ id: "spot-1", taskId: "t-auto", kind: "spot_check", ask: "抽检一条自动验收的结果", since: now - 4 * HOUR, to: "lin" }],
		grants: [
			{ tenantId: "demo", id: "g-1", taskType: "doc-fix", repo: "web-help", level: "L4", confirmedBy: "lin", confirmedAt: now - 200 * HOUR, status: "active", sampleRate: 0.1 },
			{ tenantId: "demo", id: "g-2", taskType: "bug-fix", repo: "web-shop", level: "L3", confirmedBy: "zhao", confirmedAt: now - 90 * HOUR, status: "downgraded", statusReason: "抽检发现缺陷", sampleRate: 0.2 },
		],
		proposals: [
			{ tenantId: "demo", id: "pr-1", kind: "default_criterion", taskType: "migration", repo: "web-shop", evidenceTaskIds: ["t-auth", "t-decide"], summary: "连续 3 次被要求补灰度开关，建议作为默认验收标准", payload: { text: "改动带灰度开关且默认关闭", check: "machine", command: "npm run test:flags -- --strict" }, status: "open", createdAt: now - 10 * HOUR },
			{ tenantId: "demo", id: "pr-2", kind: "auto_accept", taskType: "bug-fix", repo: "web-help", evidenceTaskIds: ["t-auto"], summary: "连续 20 次原样接受，建议升为自动验收", payload: { level: "L4", sampleRate: 0.2 }, status: "open", createdAt: now - 30 * HOUR },
		],
		messages: new Map(),
		removals: new Map(),
		connections: [
			{ id: "repo:web-shop", kind: "delivery", provider: "github", project: "account", name: "acme/web-shop", status: "ok", lastAt: now - 3 * MIN, linked: 1, problems: [] },
			{ id: "issues", kind: "requirement", provider: "github", project: "account", name: "acme/web-shop", status: "ok", lastAt: now - 4 * MIN, linked: 12, problems: [] },
			{ id: "eng", kind: "requirement", provider: "linear", project: "pay", name: "ENG", status: "error", lastAt: now - 9 * HOUR, linked: 3, error: "Linear：请求被拒绝（FORBIDDEN）", errorAt: now - 5 * MIN, problems: [{ taskId: "t-contract", label: "对账单导出", error: "Linear 的团队流程里没有状态「待发布」" }] },
			{ id: "hook:github", kind: "hook", provider: "github", project: "account", name: "/hooks/github", status: "ok", lastAt: now - 3 * MIN, problems: [] },
			{ id: "hook:alerts", kind: "hook", provider: "alertmanager", project: "account", name: "/hooks/alerts", status: "waiting", lastAt: null, problems: [] },
		],
		deliveries: [{ taskId: "t-auto", repo: "web-help", status: "failed", detail: "远端拒绝连接", at: now - 2 * HOUR }],
		events: new Map(),
	};
}

const PROJECTS = [
	{ id: "account", name: "账户体系", owner: "lin", repos: [{ id: "web-shop", name: "商城站", checks: [{ id: "unit", label: "单元测试" }, { id: "e2e", label: "端到端登录测试" }] }], taskTypes: ["feature", "bug-fix", "migration"], defaults: { budget: { timeMin: 180, costUsd: 5, interrupts: 3 }, autonomy: "L2" }, isOwner: true },
	{ id: "pay", name: "支付中台", owner: "zhao", repos: [{ id: "orders", name: "订单服务", checks: [{ id: "acl", label: "权限测试" }, { id: "lint", label: "静态检查" }] }, { id: "admin-web", name: "运营后台", checks: [] }], taskTypes: ["feature"], defaults: { budget: { timeMin: 120, costUsd: 3, interrupts: 2 }, autonomy: "L2" }, isOwner: false },
];

class Fail extends Error {
	constructor(status, code, message) {
		super(message);
		this.status = status;
		this.code = code;
	}
}
const conflict = (message = "任务已经有了新版本") => new Fail(409, "conflict", message);
const missing = () => new Fail(404, "not_found", "对象不存在");
const invalid = (message) => new Fail(400, "invalid_input", message);

const CSP = "default-src 'self'; form-action 'none'; base-uri 'none'";
const TYPES = { ".html": "text/html; charset=utf-8", ".js": "text/javascript; charset=utf-8", ".css": "text/css; charset=utf-8", ".svg": "image/svg+xml", ".png": "image/png" };
const TERMINAL = new Set(["accepted", "cancelled"]);

/** governor=false：本人既不是任何项目的负责人也不是管理员；review=true：再加上带截图、性能、方案稿的任务 */
export async function startFixture({ mode = "demo", oidc = false, token = "demo-token", port = 0, hostile, governor = true, review = false, agents } = {}) {
	const db = seed(Date.now());
	const streams = new Set();
	const idempotency = new Map();
	const log = [];
	const csrfToken = "csrf-fixture";
	const session = "session-fixture";
	let gseq = 100;
	/** delivery: undefined = 重试成功；"fail" = 仍然推不上去；"pending" = 推得慢 */
	const hooks = { delay: undefined, fail: undefined, delivery: undefined };
	const history = [];

	const get = (id) => db.tasks.get(id) ?? (() => { throw missing(); })();
	const taskEvents = (id) => {
		let list = db.events.get(id);
		if (!list) {
			const t = get(id);
			list = [];
			db.events.set(id, list);
			const add = (body, at, kind = "system") => list.push({ tenantId: "demo", taskId: id, seq: list.length + 1, gseq: list.length + 1, at, actor: { kind, id: kind === "human" ? "lin" : kind }, body, prevHash: "", hash: "" });
			add({ type: "task.created", kind: t.kind, taskType: t.taskType, project: t.project, title: t.title, intent: t.intent, ownership: t.ownership }, t.createdAt, "human");
			if (t.contract) add({ type: "contract.confirmed", contract: t.contract, scope: {}, subtasks: [] }, t.createdAt + MIN, "human");
			if (t.runs && t.contractConfirmed) add({ type: "run.started", runId: "r-1", manifestId: "m-auth", model: "sonnet", reason: "first" }, t.createdAt + 2 * MIN);
			if (t.state === "in_review") add({ type: "review.ready" }, t.enteredAt.in_review ?? t.updatedAt);
			for (const r of t.decisionRequests) add({ type: "decision.requested", request: r }, r.createdAt, "agent");
		}
		return list;
	};

	function emit(id, body, actor = "lin") {
		const t = get(id);
		const list = taskEvents(id);
		t.version += 1;
		t.updatedAt = Date.now();
		gseq += 1;
		if (body) list.push({ tenantId: "demo", taskId: id, seq: list.length + 1, gseq, at: t.updatedAt, actor: { kind: "human", id: actor }, body, prevHash: "", hash: "" });
		const data = { gseq, taskId: id, type: body?.type ?? "plan.updated", state: t.state, version: t.version, at: t.updatedAt };
		const frame = `id: ${gseq}\nevent: task\ndata: ${JSON.stringify(data)}\n\n`;
		history.push({ gseq, frame });
		for (const res of streams) res.write(frame);
	}

	const childrenOf = (id) => [...db.tasks.values()].filter((t) => t.relations.parent === id);
	const blocking = (id, seen = new Set()) => {
		for (const t of db.tasks.values()) {
			if (t.relations.dependsOn.includes(id) && !TERMINAL.has(t.state) && !seen.has(t.id)) {
				seen.add(t.id);
				blocking(t.id, seen);
			}
		}
		return seen.size;
	};
	const summary = (t) => ({
		id: t.id, kind: t.kind, taskType: t.taskType, project: t.project, title: t.title, state: t.state, ball: t.ball, waitingOn: t.waitingOn,
		size: t.size, createdAt: t.createdAt, updatedAt: t.updatedAt, version: t.version, risk: t.risk?.level, parent: t.relations.parent,
		children: childrenOf(t.id).length, blocking: blocking(t.id), autonomy: t.contract?.autonomy, costUsd: t.usage.costUsd, delegator: t.ownership.delegator, executor: t.ownership.executor, pullRequests: t.pullRequests, releasedAt: t.releasedAt,
	});
	const rollup = (all) => {
		const sum = (pick) => all.reduce((n, t) => n + pick(t), 0);
		return { activeMs: sum((t) => t.usage.activeMs), costUsd: sum((t) => t.usage.costUsd), interruptsUsed: sum((t) => t.interruptsUsed), decisions: all.flatMap((t) => t.decisions).sort((a, b) => a.at - b.at) };
	};
	const progress = (id) => {
		const list = childrenOf(id);
		const byState = {};
		for (const c of list) byState[c.state] = (byState[c.state] ?? 0) + 1;
		return { total: list.length, byState, blocked: list.filter((c) => c.waitingOn || c.failure).map((c) => ({ taskId: c.id, reason: c.waitingOn?.reason ?? c.failure.reason })) };
	};
	const card = (t) => buildCard({ task: t, children: childrenOf(t.id) });
	const hashOf = (value) => createHash("sha256").update(JSON.stringify(value)).digest("hex");

	function move(t, state, over = {}) {
		Object.assign(t, { state, ball: state === "running" ? "agent" : state === "in_review" || state === "failed" || state === "clarifying" ? "human" : "system" }, over);
		t.enteredAt[state] ??= Date.now();
		if (state !== "waiting") delete t.waitingOn;
		if (state !== "in_review") delete t.reviewConfirmations;
	}
	const expect = (t, body) => {
		if (body.expectedVersion !== t.version) throw conflict();
	};
	const need = (t, ...states) => {
		if (!states.includes(t.state)) throw new Fail(409, "invalid_transition", "当前状态不能这样操作");
	};
	const text = (value, name) => {
		if (typeof value !== "string" || !value.trim()) throw invalid(`${name}不能为空`);
		return value.trim();
	};

	function accept(id, body, actor) {
		const t = get(id);
		need(t, "in_review");
		expect(t, body);
		const c = card(t);
		const unseen = c.mustInspect.filter((b) => !body.inspected?.includes(b));
		if (unseen.length > 0) throw new Fail(403, "forbidden", `接受前需要先查看区块：${unseen.join(", ")}`);
		const required = c.confirmations.required;
		const confirmations = [...(t.reviewConfirmations ?? []), actor];
		if (confirmations.length < required) {
			t.reviewConfirmations = confirmations;
			emit(id, { type: "review.confirmed", by: actor }, actor);
			return { task: t, confirmed: confirmations.length, required };
		}
		move(t, "accepted", { acceptedBy: { actor: { kind: "human", id: actor }, confirmations } });
		emit(id, { type: "task.accepted", confirmations }, actor);
		for (const child of childrenOf(id)) {
			move(child, "accepted");
			emit(child.id, { type: "task.accepted", confirmations }, actor);
		}
		return { task: t, confirmed: confirmations.length, required };
	}

	function newTask(textValue, project, kind) {
		const id = `t-new-${db.tasks.size}`;
		const base = db.tasks.get("t-contract");
		const t = structuredClone(base);
		Object.assign(t, { id, kind: kind ?? "task", title: textValue.slice(0, 60), project: project ?? "account", createdAt: Date.now(), updatedAt: Date.now(), version: 1, enteredAt: { clarifying: Date.now() } });
		t.intent = { goal: textValue, utteranceRefs: [] };
		t.draft = { ...t.draft, subtasks: [], openQuestions: [], contract: { ...t.draft.contract, criteria: [{ id: "c1", text: `完成：${textValue}`, check: "human", status: "pending", evidenceRefs: [] }] } };
		delete t.draft.suggestedSize;
		db.tasks.set(id, t);
		emit(id);
		return t;
	}

	const routes = [];
	const route = (method, pattern, fn) => routes.push({ method, pattern: new RegExp(`^${pattern.replace(/:\w+/g, "([^/]+)")}$`), fn });

	route("GET", "/me", ({ actor, cookie }) => ({ actor, tenantId: "demo", mode, admin: governor, ...(agents ? { agents } : {}), ...(cookie ? { csrfToken } : {}) }));
	route("GET", "/projects", () => ({ projects: PROJECTS }));

	route("POST", "/messages", ({ body }) => {
		const value = text(body.text, "内容");
		const messageId = `msg-${randomUUID().slice(0, 8)}`;
		let out;
		if (body.taskId) out = { action: "attached", task: summary(get(body.taskId)), reason: "按你指定的任务归入" };
		else if (/[?？]$/.test(value)) out = { action: "chat", reason: "这是一个提问，不需要建任务。" };
		else if (value.includes("验证码") && !body.project) {
			out = { action: "ask", reason: "有两个任务都和验证码有关", options: [
				{ taskId: "t-decide", title: get("t-decide").title, confidence: 0.55, reason: "同样提到验证码组件" },
				{ taskId: "t-login", title: get("t-login").title, confidence: 0.4, reason: "同一组登录页" },
			] };
		} else if (value.includes("埋点")) out = { action: "attached", task: summary(get("t-track")), reason: "和进行中的埋点任务是同一件事" };
		else {
			const t = newTask(value, body.project, body.kind);
			out = { action: "created", task: summary(t), reason: "没有找到相关的进行中任务" };
		}
		db.messages.set(messageId, { text: value, project: body.project, taskId: out.task?.id, created: out.action === "created" });
		return { messageId, ...out };
	});
	route("POST", "/messages/:id/reassign", ({ params: [id], body }) => {
		const msg = db.messages.get(id) ?? (() => { throw missing(); })();
		if (body.newTask && hooks.needProject && !body.project) throw invalid("请指明项目");
		const t = body.newTask ? newTask(msg.text, body.project ?? msg.project) : get(body.taskId);
		if (msg.created && msg.taskId !== t.id) move(get(msg.taskId), "cancelled");
		Object.assign(msg, { taskId: t.id, created: Boolean(body.newTask) });
		return { messageId: id, action: body.newTask ? "created" : "attached", task: summary(t), reason: "按你的选择调整" };
	});
	route("POST", "/messages/:id/undo", ({ params: [id] }) => {
		const msg = db.messages.get(id) ?? (() => { throw missing(); })();
		if (msg.created) {
			move(get(msg.taskId), "cancelled", { cancelReason: "撤销委派" });
			emit(msg.taskId);
		}
		return { messageId: id, action: "undone", reason: "这条消息不再影响任何任务" };
	});

	route("GET", "/tasks", ({ query }) => {
		const states = query.get("state")?.split(",");
		const parent = query.get("parent");
		const project = query.get("project");
		return { tasks: [...db.tasks.values()].filter((t) => (!states || states.includes(t.state)) && (!parent || t.relations.parent === parent) && (!project || t.project === project)).map(summary) };
	});
	route("GET", "/tasks/:id", ({ params: [id] }) => {
		const t = get(id);
		const children = childrenOf(id).map(summary);
		return { task: t, summary: summary(t), children, ...(t.draft ? { draftHash: hashOf(t.draft) } : {}), ...(children.length ? { progress: progress(id), rollup: rollup([t, ...childrenOf(id)]) } : {}) };
	});
	route("GET", "/tasks/:id/events", ({ params: [id] }) => ({ events: taskEvents(id) }));
	route("GET", "/tasks/:id/brief", ({ params: [id] }) => {
		const t = get(id);
		return { brief: { taskId: id }, markdown: `# ${t.title}\n\n目标：${t.intent.goal}\n状态：${t.state}\n下一步：等待处理\n` };
	});
	const blob = ({ params: [id, blobId] }) => {
		const owners = [get(id), ...childrenOf(id)];
		if (!owners.some((t) => [...t.artifacts, ...t.evidence].some((a) => a.id === blobId))) throw missing();
		return { raw: db.blobs.get(blobId) };
	};
	route("GET", "/tasks/:id/artifacts/:artifactId", blob);
	route("GET", "/tasks/:id/evidence/:evidenceId", blob);

	route("POST", "/tasks/:id/confirm", ({ params: [id], body }) => {
		const t = get(id);
		need(t, "clarifying");
		expect(t, body);
		if (body.draftHash !== undefined && body.draftHash !== hashOf(t.draft)) throw conflict();
		const draft = t.draft.contract;
		const criteria = body.criteria
			? body.criteria.map((c, i) => {
				const old = draft.criteria.find((x) => x.id === c.id);
				if (c.check === "machine" && !old?.command && !c.checkId) throw invalid("机器判据必须引用项目检查");
				return { id: c.id ?? `c-new-${i}`, text: text(c.text, "验收标准"), check: c.check, status: "pending", evidenceRefs: [], ...(old?.command ? { command: old.command } : c.checkId ? { command: `check:${c.checkId}` } : {}), ...(c.repo ? { repo: c.repo } : {}) };
			})
			: draft.criteria;
		if (t.kind === "requirement" && !body.size) throw invalid("需求要先选定规模");
		t.contract = { criteria, constraints: body.constraints ?? draft.constraints, budget: body.budget ?? draft.budget, autonomy: body.autonomy ?? draft.autonomy };
		t.contractConfirmed = true;
		if (body.size) t.size = body.size;
		move(t, "ready");
		emit(id, { type: "contract.confirmed", contract: t.contract, scope: t.draft.scope, subtasks: body.subtasks ?? t.draft.subtasks });
		return { task: t };
	});
	route("POST", "/tasks/:id/redraft", ({ params: [id], body }) => {
		const t = get(id);
		need(t, "draft", "clarifying");
		t.draft = { ...t.draft, openQuestions: [], contract: { ...t.draft.contract, constraints: [...t.draft.contract.constraints, body.background ?? ""] } };
		emit(id, { type: "contract.drafted", draft: t.draft });
		return { task: t };
	});

	route("POST", "/tasks/:id/merge", ({ params: [id], body, actor }) => {
		const source = get(id);
		const target = get(body.into);
		if (source.id === target.id || source.project !== target.project) throw invalid("只能合并到同一项目的另一个任务");
		if (TERMINAL.has(source.state) || TERMINAL.has(target.state) || source.relations.parent || childrenOf(id).length) throw new Fail(409, "invalid_transition", "当前状态不能合并");
		source.relations.duplicateOf = target.id;
		target.relations.related.push(source.id);
		move(source, "cancelled", { cancelReason: `已并入任务 ${target.id}` });
		emit(id, { type: "task.cancelled", reason: source.cancelReason }, actor);
		emit(target.id);
		return { task: target };
	});

	const simple = (action, states, fn) => route("POST", `/tasks/:id/${action}`, ({ params: [id], body, actor }) => {
		const t = get(id);
		need(t, ...states);
		emit(id, fn(t, body, actor), actor);
		return { task: t };
	});
	const ALIVE = ["draft", "clarifying", "ready", "running", "waiting", "verifying", "in_review", "changes_requested"];
	simple("cancel", [...ALIVE, "failed"], (t, b) => {
		move(t, "cancelled", { cancelReason: text(b.reason, "原因") });
		return { type: "task.cancelled", reason: b.reason };
	});
	simple("retry", ["failed"], (t, b) => {
		text(b.reason, "原因");
		delete t.failure;
		move(t, "ready");
		return { type: "task.retried", reason: b.reason };
	});
	simple("takeover", ALIVE.slice(1), (t, _b, actor) => {
		move(t, "running");
		t.ownership.executor = `human:${actor}`;
		return { type: "task.taken_over", by: actor };
	});
	simple("submit", ["running"], (t, b) => {
		text(b.summary, "说明");
		move(t, "in_review");
		return { type: "review.ready" };
	});
	simple("handoff", ALIVE, (t, b) => {
		t.ownership = { ...t.ownership, delegator: text(b.to, "接收人"), reviewers: [b.to] };
		return { type: "ownership.changed", ownership: t.ownership, reason: text(b.note, "说明") };
	});
	simple("autonomy", ALIVE, (t, b) => {
		t.contract.autonomy = b.level;
		return { type: "autonomy.changed", level: b.level, reason: text(b.reason, "原因") };
	});
	simple("defects", ["accepted"], (t, b) => {
		t.escapedDefects += 1;
		return { type: "defect.escaped", description: text(b.description, "缺陷描述"), reportedBy: "lin" };
	});

	route("GET", "/inbox", () => {
		const tasks = [...db.tasks.values()];
		const { items, digest } = buildInbox({ tasks, blocking: (id) => blocking(id), actor: "lin", now: Date.now(), interruptLimit: 8, interruptsToday: 3, notices: db.inboxNotices });
		items.push(...db.deliveries.map((d) => {
			const t = get(d.taskId);
			return {
				id: `delivery:${d.taskId}:${d.repo}`, category: "exception", taskId: d.taskId, title: t.title, project: t.project, blocking: 0, score: 4,
				ask: `分支 tna/${d.taskId} 还没推上去（已尝试 1 次，稍后自动重试；任务仍是已验收）：${d.detail}`, since: d.at, digestible: false, delivery: { repo: d.repo, status: d.status },
			};
		}));
		return { items, digest, groups: groupHomogeneous(tasks), interruptsToday: 3, interruptLimit: 8, ...hooks.inbox };
	});
	route("POST", "/decisions/:taskId/:requestId/resolve", ({ params: [id, requestId], body, actor }) => {
		const t = get(id);
		const r = t.decisionRequests.find((x) => x.id === requestId) ?? (() => { throw missing(); })();
		if (r.status !== "open") throw conflict("决策请求已经结束");
		if (!r.options[body.option]) throw invalid("没有这个选项");
		r.status = "resolved";
		r.resolution = { option: body.option, by: { kind: "human", id: actor }, at: Date.now(), note: body.note };
		move(t, "running");
		emit(id, { type: "decision.resolved", requestId, option: body.option, by: { kind: "human", id: actor }, note: body.note, status: "resolved" }, actor);
		return { task: t };
	});
	route("GET", "/tasks/:id/card", ({ params: [id] }) => {
		const t = get(id);
		return { card: card(t), version: t.version };
	});
	route("POST", "/tasks/:id/accept", ({ params: [id], body, actor }) => accept(id, body, actor));
	route("POST", "/tasks/:id/request-changes", ({ params: [id], body, actor }) => {
		const t = get(id);
		need(t, "in_review");
		expect(t, body);
		text(body.summary, "说明");
		move(t, "changes_requested");
		hooks.afterChanges?.(t);
		emit(id, { type: "changes.requested", summary: body.summary, commentIds: body.commentIds ?? [], cause: body.cause }, actor);
		return { task: t };
	});
	route("POST", "/tasks/:id/comments/:commentId/withdraw", ({ params: [id, commentId], actor }) => {
		const t = get(id);
		const holder = [t, ...childrenOf(id)].find((x) => x.comments.some((c) => c.id === commentId)) ?? (() => { throw missing(); })();
		const comment = holder.comments.find((c) => c.id === commentId);
		if (comment.by !== actor && !governor) throw new Fail(403, "forbidden", "只有评论作者或能操作任务的人可以撤回");
		if (comment.status !== "open") throw new Fail(409, "invalid_transition", "只能撤回未处理的评论");
		comment.status = "withdrawn";
		emit(holder.id, { type: "comment.withdrawn", commentId }, actor);
		return { task: t };
	});
	const stuck = (id, repo) => {
		const rows = db.deliveries.filter((d) => d.taskId === id && (repo === undefined || d.repo === repo));
		if (rows.length === 0) throw new Fail(409, "invalid_transition", "没有需要处理的交付");
		return rows;
	};
	route("POST", "/tasks/:id/delivery/retry", ({ params: [id], body }) => {
		const rows = stuck(id, body.repo);
		if (hooks.delivery === undefined) db.deliveries = db.deliveries.filter((d) => !rows.includes(d));
		emit(id);
		return { task: get(id), pending: hooks.delivery === "pending" };
	});
	route("POST", "/tasks/:id/delivery/abandon", ({ params: [id], body }) => {
		const rows = stuck(id, text(body.repo, "仓库"));
		text(body.reason, "原因");
		db.deliveries = db.deliveries.filter((d) => !rows.includes(d));
		emit(id);
		return { task: get(id) };
	});
	const releaseOf = (id, body, ...states) => {
		const r = get(id).releases?.find((x) => x.repo === body.repo);
		if (!r || !states.includes(r.status)) throw new Fail(409, "invalid_transition", "当前状态不能这样操作");
		return r;
	};
	const finish = (id, r, outcome, detail) => {
		Object.assign(r, { status: outcome, detail });
		emit(id, { type: "release.finished", repo: r.repo, outcome, detail });
		if (outcome === "released") {
			get(id).releasedAt = Date.now();
			emit(id, { type: "release.recorded", repo: r.repo, at: Date.now(), ref: r.commit, by: "lin" });
		}
		return { task: get(id) };
	};
	route("POST", "/tasks/:id/release/confirm", ({ params: [id], body, actor }) => {
		const r = releaseOf(id, body, "ready");
		if (body.attempt !== r.attempt || body.commit !== r.commit || body.confirmed !== r.confirmations.length) throw conflict("确认情况已经变了，请重新查看");
		r.confirmations.push(actor);
		emit(id, { type: "release.confirmed", repo: r.repo, attempt: r.attempt, commit: r.commit }, actor);
		if (r.confirmations.length === 2) finish(id, r, "released");
		return { task: get(id), confirmed: r.confirmations.length, required: 2 };
	});
	route("POST", "/tasks/:id/release/check", ({ params: [id], body }) => {
		const r = releaseOf(id, body, "ready", "blocked", "failed");
		Object.assign(r, { status: "ready", attempt: r.attempt + 1, confirmations: [], detail: undefined });
		emit(id, { type: "release.checked", repo: r.repo, ok: true, checks: r.checks });
		return { task: get(id) };
	});
	route("POST", "/tasks/:id/release/resolve", ({ params: [id], body }) => finish(id, releaseOf(id, body, "unknown"), body.released ? "released" : "failed", text(body.note, "说明")));
	route("POST", "/tasks/:id/release/abandon", ({ params: [id], body }) => finish(id, releaseOf(id, body, "ready", "blocked", "failed"), "abandoned", text(body.reason, "原因")));
	route("GET", "/integrations", () => ({ connections: db.connections }));
	route("POST", "/integrations/:id/retry", ({ params: [id] }) => {
		const c = db.connections.find((x) => x.id === decodeURIComponent(id)) ?? (() => { throw missing(); })();
		if (hooks.integration !== "fail") Object.assign(c, { status: "ok", error: undefined, errorAt: undefined, problems: [], lastAt: Date.now() });
		return { connection: c };
	});
	route("POST", "/tasks/:id/reject", ({ params: [id], body, actor }) => {
		const t = get(id);
		need(t, "in_review");
		expect(t, body);
		move(t, "cancelled", { cancelReason: "rejected" });
		emit(id, { type: "task.cancelled", reason: text(body.reason, "原因") }, actor);
		return { task: t };
	});
	route("POST", "/tasks/:id/comments", ({ params: [id], body, actor }) => {
		const t = get(id);
		const comment = { id: `cm-${t.comments.length + 1}`, at: Date.now(), by: actor, text: text(body.text, "评论"), anchor: body.anchor, cause: body.cause, status: "open" };
		t.comments.push(comment);
		emit(id, { type: "comment.added", comment }, actor);
		return { task: t, commentId: comment.id };
	});
	route("POST", "/batch/accept", ({ body, actor }) => ({
		results: body.items.map((item) => {
			try {
				if (card(get(item.taskId)).risk === "R3") throw new Fail(403, "forbidden", "R3 不能批量接受");
				accept(item.taskId, item, actor);
				return { taskId: item.taskId, ok: true };
			} catch (err) {
				return { taskId: item.taskId, ok: false, error: { code: err.code, message: err.message } };
			}
		}),
	}));
	route("POST", "/attention", () => ({}));

	const memory = (id) => db.memories.get(id) ?? (() => { throw missing(); })();
	const affected = (memoryId) => [...db.manifests.values()].some((m) => m.items.some((i) => i.memoryId === memoryId && i.usage?.cited));
	const rerun = (memoryId) => {
		const hit = affected(memoryId);
		if (hit) {
			const t = get("t-auth");
			if (t.state === "in_review") {
				const next = structuredClone(db.manifests.get(t.manifests.at(-1)));
				next.id = `${next.id}-r`;
				next.items = next.items.filter((i) => i.memoryId !== memoryId);
				db.manifests.set(next.id, next);
				t.manifests.push(next.id);
				move(t, "running");
				emit(t.id, { type: "run.started", runId: "r-2", manifestId: next.id, model: "sonnet", reason: "context_corrected" });
			}
		}
		return hit;
	};
	route("GET", "/memories", ({ query }) => ({
		memories: [...db.memories.values()].filter((m) => (!query.get("layer") || m.layer === query.get("layer")) && (!query.get("status") || m.status === query.get("status")) && (!query.get("q") || m.content.includes(query.get("q")))),
	}));
	route("POST", "/memories", ({ body, actor }) => {
		const content = text(body.content, "内容");
		// 与真实门控一致：只有自己的记忆和自己负责项目的记忆直接生效
		const owned = body.namespace === `user:${actor}` || PROJECTS.some((p) => p.isOwner && body.namespace.endsWith(`:${p.id}`));
		const id = `mem-new-${db.memories.size}`;
		const entry = {
			...db.memories.get("mem-gray"), id, content, layer: body.layer, namespace: body.namespace, status: owned ? "active" : "proposed",
			source: { kind: "human_stated", ref: `api:${actor}`, author: actor }, updatedAt: Date.now(), stats: { loaded: 0, cited: 0, removed: 0 },
		};
		db.memories.set(id, entry);
		return { memory: entry };
	});
	route("GET", "/memories/export", () => ({ owner: "lin", entries: [...db.memories.values()].filter((m) => m.proposedBy === "lin"), history: [] }));
	route("GET", "/memories/notices", () => ({ notices: db.notices }));
	route("GET", "/memories/review-queue", () => ({ items: db.memories.has("mem-old") ? [{ entry: db.memories.get("mem-old"), reason: "长期未命中" }] : [] }));
	route("GET", "/memories/:id/history", ({ params: [id] }) => ({ versions: db.history.get(id) ?? [memory(id)] }));
	route("POST", "/memories/:id/confirm", ({ params: [id] }) => ({ memory: Object.assign(memory(id), { status: "active", confidence: "high" }) }));
	route("POST", "/memories/:id/reject", ({ params: [id] }) => ({ memory: Object.assign(memory(id), { status: "rejected" }) }));
	route("POST", "/memories/:id/correct", ({ params: [id], body }) => {
		const m = memory(id);
		db.history.set(id, [...(db.history.get(id) ?? [{ ...m }]), Object.assign(m, { content: text(body.content, "内容"), version: m.version + 1, updatedAt: Date.now() })]);
		return { memory: m, rerun: rerun(id) };
	});
	route("POST", "/memories/:id/stale", ({ params: [id], body }) => {
		const m = Object.assign(memory(id), { status: "stale", supersededBy: body.replacementId });
		return { memory: m, rerun: rerun(id) };
	});
	route("DELETE", "/memories/:id", ({ params: [id] }) => {
		memory(id);
		db.memories.delete(id);
		return {};
	});
	const manifest = (id) => db.manifests.get(id) ?? (() => { throw missing(); })();
	route("GET", "/manifests/:id", ({ params: [id] }) => ({ manifest: manifest(id), removed: [...(db.removals.get(manifest(id).taskId) ?? [])], citedBy: {} }));
	route("POST", "/manifests/:id/remove", ({ params: [id], body }) => {
		const { taskId } = manifest(id);
		db.removals.set(taskId, (db.removals.get(taskId) ?? new Set()).add(body.memoryId));
		return { rerun: rerun(body.memoryId) };
	});
	route("POST", "/manifests/:id/pin", ({ params: [id], body }) => {
		const { taskType } = get(manifest(id).taskId);
		const others = memory(body.memoryId).pinnedFor.filter((t) => t !== taskType);
		return { memory: Object.assign(memory(body.memoryId), { pinnedFor: body.on ? [...others, taskType] : others }) };
	});
	route("GET", "/manifests/:id/why/:memoryId", ({ params: [id, memoryId] }) => {
		const hit = manifest(id).items.find((i) => i.memoryId === memoryId);
		if (hit) return { included: true, detail: hit.reason };
		return memory(memoryId).status === "stale" ? { included: false, cause: "stale", detail: "这条记忆已标为过期" } : { included: false, cause: "relevance", detail: "和这个任务的关键词不匹配" };
	});

	const governed = () => {
		if (!governor) throw new Fail(403, "forbidden", "只有项目负责人或管理员可以管理授权");
	};
	route("GET", "/grants", () => (governed(), { grants: db.grants }));
	route("POST", "/grants/rollback", ({ body }) => {
		text(body.reason, "原因");
		const hit = db.grants.filter((g) => g.status === "active" && (body.by === "all" || (body.by === "confirmer" ? g.confirmedBy === body.confirmer : g.taskType === body.taskType && g.repo === body.repo)));
		for (const g of hit) Object.assign(g, { status: "revoked", statusReason: body.reason });
		return { grants: hit };
	});
	route("GET", "/proposals", () => (governed(), { proposals: db.proposals }));
	for (const [action, status] of [["confirm", "confirmed"], ["dismiss", "dismissed"]]) {
		route("POST", `/proposals/:id/${action}`, ({ params: [id], actor }) => {
			const p = db.proposals.find((x) => x.id === id) ?? (() => { throw missing(); })();
			if (p.status !== "open") throw conflict("这条提议已经处理过");
			Object.assign(p, { status, resolvedBy: actor, resolvedAt: Date.now() });
			return { proposal: p };
		});
	}
	route("POST", "/spot-checks/:taskId", ({ params: [id], body }) => {
		db.inboxNotices = db.inboxNotices.filter((n) => n.taskId !== id);
		if (!body.pass) get(id).escapedDefects += 1;
		emit(id);
		return { task: get(id) };
	});
	route("GET", "/cockpit", () => {
		const tasks = [...db.tasks.values()];
		const byState = {};
		for (const t of tasks) byState[t.state] = (byState[t.state] ?? 0) + 1;
		return {
			byState, active: tasks.filter((t) => !TERMINAL.has(t.state)).length, waitingOnHuman: tasks.filter((t) => t.ball === "human" && !TERMINAL.has(t.state)).length,
			slots: { used: byState.running ?? 0, total: 8 },
			requirements: tasks.filter((t) => t.kind === "requirement" && childrenOf(t.id).length).map((t) => ({ task: summary(t), progress: progress(t.id) })),
			blocked: tasks.filter((t) => !TERMINAL.has(t.state) && (t.waitingOn || t.failure)).map((t) => ({ task: summary(t), reason: t.waitingOn?.reason ?? t.failure.reason })),
			spend: { todayUsd: 4.18, totalUsd: 63.5 },
		};
	});
	const enterprise = enterpriseRoutes(route, { projects: PROJECTS, summary: (id) => summary(get(id)), isGovernor: () => governor, Fail, missing });

	const trace = traceData({ tasks: db.tasks, taskEvents, childrenOf, startedAt: Date.now() });
	route("GET", "/tasks/:id/trace", ({ params: [id], query }) => trace.forTask(get(id), query.get("format")));
	route("GET", "/observability", ({ query }) => trace.overview(Number(query.get("hours") ?? 24), governor));
	route("GET", "/observability/integrity", () => trace.integrity());
	route("GET", "/devices", () => ({ devices: [] }));
	route("GET", "/remote", () => ({ configurable: true, mode: "off", listening: false, routes: [] }));
	const preferences = new Map();
	route("GET", "/me/preferences", ({ actor }) => ({ preferences: preferences.get(actor) ?? null }));
	route("POST", "/me/preferences", ({ actor, body }) => {
		preferences.set(actor, body);
		return { preferences: body };
	});

	addReview({ db, route, get, missing, on: review });

	// ── HTTP ──

	const pollute = (value, key) => {
		if (!hostile) return value;
		if (typeof value === "string") return key === "mode" || key === "csrfToken" || key === "code" || (hostile === "text" && ENUMS.has(key)) ? value : value + HOSTILE;
		if (Array.isArray(value)) return value.map((v) => pollute(v, key));
		if (value && typeof value === "object") return Object.fromEntries(Object.entries(value).map(([k, v]) => [k, pollute(v, k)]));
		return value;
	};
	const clean = (value) => (typeof value === "string" ? value.replaceAll(HOSTILE, "") : value);

	const reply = (res, status, payload, headers = {}) => {
		res.writeHead(status, { "content-type": "application/json; charset=utf-8", "x-content-type-options": "nosniff", ...headers });
		res.end(JSON.stringify(payload));
	};

	const server = createServer(async (req, res) => {
		const url = new URL(req.url, "http://fixture");
		if (url.pathname === "/auth/config") return reply(res, 200, { oidc });
		if (url.pathname === "/auth/oidc/login" && oidc) {
			log.push({ method: "GET", path: url.pathname, query: url.searchParams });
			res.writeHead(303, { location: hooks.login ?? `/${url.searchParams.get("return")}`, "set-cookie": `tna_session=${session}.lin; Path=/; HttpOnly; SameSite=Strict` }).end();
			return;
		}
		if (!url.pathname.startsWith("/api/v1/")) {
			if (serveSandbox(url.pathname, res)) return;
			const rel = url.pathname === "/" || url.pathname === "/tna/" ? "index.html" : normalize(url.pathname.replace(/^\/tna\//, ""));
			const type = TYPES[extname(rel)];
			try {
				if (!type || rel.startsWith("..") || rel.startsWith("/")) throw new Error("no");
				const content = readFileSync(join(WEB, rel));
				res.writeHead(200, { "content-type": type, "content-security-policy": `${CSP}; frame-ancestors 'none'`, "x-content-type-options": "nosniff", "referrer-policy": "no-referrer" });
				res.end(content);
			} catch {
				res.writeHead(404).end();
			}
			return;
		}
		try {
			const path = url.pathname.slice("/api/v1".length);
			const chunks = [];
			for await (const chunk of req) chunks.push(chunk);
			const raw = Buffer.concat(chunks).toString("utf8");
			const cookie = new RegExp(`tna_session=${session}\\.([^;]+)`).exec(req.headers.cookie ?? "")?.[1];
			const bearer = req.headers.authorization === `Bearer ${token}`;
			const entry = { method: req.method, path, body: raw ? JSON.parse(raw) : undefined, headers: req.headers };
			log.push(entry);
			if (!cookie && !bearer) throw new Fail(401, "unauthenticated", "请先登录");
			if (path === "/session") {
				const sameOrigin = req.headers.origin === `http://${req.headers.host}`;
				if (req.method === "POST") {
					if (!bearer || !sameOrigin || raw) throw new Fail(403, "forbidden", "登录必须用 Bearer 凭证并来自本站");
					return reply(res, 200, {}, { "set-cookie": `tna_session=${session}.${req.headers["x-actor"] ?? "lin"}; Path=/; HttpOnly; SameSite=Strict` });
				}
				if (!cookie || !sameOrigin || req.headers["x-csrf-token"] !== csrfToken) throw new Fail(403, "forbidden", "CSRF 校验失败");
				return reply(res, 200, oidc ? { logoutUrl: "/?bye=1" } : {}, { "set-cookie": "tna_session=; Path=/; Max-Age=0; HttpOnly; SameSite=Strict" });
			}
			const actor = decodeURIComponent(bearer ? req.headers["x-actor"] ?? "lin" : cookie);
			const write = req.method !== "GET";
			if (write && !bearer && (req.headers["x-csrf-token"] !== csrfToken || req.headers.origin !== `http://${req.headers.host}`)) throw new Fail(403, "forbidden", "CSRF 校验失败");
			await hooks.delay?.(entry);
			if (path === "/stream") {
				res.writeHead(200, { "content-type": "text/event-stream", "cache-control": "no-store" });
				const since = Number(url.searchParams.get("since") ?? 0);
				entry.since = since;
				res.write(": hello\n\n");
				for (const h of history) if (since > 0 && h.gseq > since) res.write(h.frame);
				streams.add(res);
				req.on("close", () => streams.delete(res));
				return;
			}
			const forced = hooks.fail?.(entry);
			if (forced === "before") throw new Fail(503, "unavailable", "服务暂时不可用，请稍后重试");

			const idemKey = write ? req.headers["idempotency-key"] : undefined;
			const fingerprint = `${req.method} ${path} ${raw}`;
			const seen = idemKey && idempotency.get(idemKey);
			let out;
			if (seen) {
				if (seen.fingerprint !== fingerprint) throw new Fail(409, "idempotency_mismatch", "同一个请求键用在了不同内容上");
				out = seen.out;
			} else {
				const parts = path.split("/").map((p) => clean(decodeURIComponent(p)));
				const plain = parts.join("/");
				const match = routes.find((r) => r.method === req.method && r.pattern.test(plain));
				if (!match) throw missing();
				const body = raw ? JSON.parse(raw, (_k, v) => clean(v)) : {};
				out = structuredClone(match.fn({ params: match.pattern.exec(plain).slice(1), body, query: url.searchParams, actor, cookie }));
				if (idemKey) idempotency.set(idemKey, { fingerprint, out });
			}
			// 已经执行但响应丢了
			if (forced === "after") throw new Fail(503, "unavailable", "服务暂时不可用，请稍后重试");
			if (out.raw) {
				const textual = out.raw.type === "text/plain";
				res.writeHead(200, { "content-type": out.raw.type, "x-content-type-options": "nosniff", "content-disposition": "attachment" });
				res.end(textual ? Buffer.from(hostile ? `${Buffer.from(out.raw.body).toString("utf8")}\n+${HOSTILE}` : out.raw.body) : Buffer.from(out.raw.body));
				return;
			}
			reply(res, 200, pollute(out));
		} catch (err) {
			if (!(err instanceof Fail)) console.error(err);
			reply(res, err.status ?? 500, { error: { code: err.code ?? "unavailable", message: err instanceof Fail ? pollute(err.message) : "服务出错" } });
		}
	});
	await new Promise((resolve) => server.listen(port, "127.0.0.1", resolve));
	const actualPort = server.address().port;

	return {
		url: `http://127.0.0.1:${actualPort}`,
		db, log, hooks, streams, token, session, trace, preferences, enterprise,
		/** 模拟别处的改动 */
		touch(id, change) {
			change?.(get(id));
			emit(id);
		},
		/** 改了但不发事件：客户端只能靠 409 发现 */
		bump(id, change) {
			const t = get(id);
			change?.(t);
			t.version += 1;
		},
		dropStreams() {
			for (const res of streams) res.destroy();
		},
		resetStreams() {
			for (const res of streams) res.write("event: reset\ndata: {}\n\n");
		},
		close() {
			for (const res of streams) res.destroy();
			server.closeAllConnections();
			return new Promise((resolve) => server.close(resolve));
		},
	};
}

if (import.meta.url === pathToFileURL(process.argv[1] ?? "").href) {
	const fixture = await startFixture({ port: Number(process.argv[2] ?? 4600) });
	console.log(`${fixture.url}  令牌 ${fixture.token}`);
}
