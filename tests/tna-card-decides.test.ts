/** 审阅卡一次定案：阻断意见推翻标准、误报可驳回、约束真的核对、批量按相似归组。 */
import assert from "node:assert/strict";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import { TnaError } from "../src/tna/db.ts";
import { computeMetrics } from "../src/tna/api/metrics.ts";
import { detectPreview } from "../src/tna/cli/project.ts";
import { buildCard, groupBatch } from "../src/tna/review/card.ts";
import { checkConstraints } from "../src/tna/review/constraints.ts";
import type { Task, TaskEvent, VerifierReport } from "../src/tna/types.ts";
import { parseConstraint } from "../web/tna/constraints.js";
import { alice, as, harness, type Harness, type HarnessOptions } from "./fixtures/tna-fakes.ts";

const it = (name: string, body: (h: Harness) => Promise<void>, options: HarnessOptions = {}) => test(name, async () => {
	const h = harness(options);
	await h.app.start();
	try {
		await body(h);
	} finally {
		await h.close();
	}
});

const NEGATIVE = "一张 10 美元的订单用两张券会变成 −3 美元";
const draftWith = (h: Harness, constraints: string[] = []) => {
	const base = h.draft;
	h.draft = async (r) => {
		const d = await base(r);
		d.contract.constraints = constraints;
		d.contract.criteria.push({ id: "c2", text: "总价不会低于零", check: "human", status: "pending", evidenceRefs: [] });
		return d;
	};
};
const finding = (severity: "warn" | "blocker", criterionId?: string): Partial<VerifierReport> => ({
	conclusion: severity === "blocker" ? "fail" : "mixed", findings: [{ ...(criterionId ? { criterionId } : {}), severity, text: NEGATIVE }],
});

it("阻断意见把那条标准判为被推翻，意见就是它的证据，第一句话说清什么定了胜负", async (h) => {
	h.executor.proven();
	draftWith(h);
	h.verifyResult = () => finding("blocker", "c2");
	const id = await h.run();
	const { card } = h.app.card(alice, id);
	const c2 = card.criteria[1]!;
	assert.equal(c2.status, "fail");
	const proof = card.evidence.find((e) => c2.evidenceRefs.includes(e.id))!;
	assert.deepEqual([proof.kind, proof.title, proof.collectedBy, proof.ok], ["verifier", NEGATIVE, "verifier", false]);
	assert.equal(card.verifier!.findings[0]!.evidenceId, proof.id);
	assert.equal(card.verdictLine, `先别接受：第 2 条验收标准被推翻。${NEGATIVE}。1 条已证明`);
	// 每件事只说一次：风险与未验证项不再复述标准和验证结论
	assert.ok(![...card.unverified, ...card.riskReasons].some((s) => /验收标准|独立验证|总价/.test(s)), JSON.stringify([card.unverified, card.riskReasons]));
	assert.ok(card.mustInspect.includes("criteria") && !card.mustInspect.includes("verifier"), card.mustInspect.join());
});

it("普通提醒不推翻标准；机器没通过的标准，验证方也说不成通过", async (h) => {
	draftWith(h);
	h.verifyResult = () => finding("warn", "c2");
	assert.equal(h.app.card(alice, await h.run()).card.criteria[1]!.status, "needs_judgment");
	h.executor.execResult = () => ({ code: 1, stdout: "", stderr: "boom", timedOut: false });
	h.verifyResult = () => ({ conclusion: "pass", findings: [] });
	const failed = h.app.card(alice, await h.run("再来一个")).card;
	assert.equal(failed.criteria[0]!.status, "fail");
	assert.match(failed.verdictLine, /^先别接受：第 1 条验收标准未通过/);
});

it("人把意见标为误报：记下原因，标准回到由人判断；代理身份与重复驳回都不行", async (h) => {
	draftWith(h);
	h.verifyResult = () => finding("blocker", "c2");
	const id = await h.run();
	const { card, version } = h.app.card(alice, id);
	const evidenceId = card.criteria[1]!.evidenceRefs[0]!;
	const input = { expectedVersion: version, evidenceId, reason: "下单页面会先校验券的总额" };
	assert.throws(() => h.app.dismissFinding({ ...alice, actor: { ...alice.actor, via: "agent-x" } }, id, input), (e: TnaError) => e.code === "forbidden");
	assert.throws(() => h.app.dismissFinding(as("mallory"), id, input), TnaError);
	assert.throws(() => h.app.dismissFinding(alice, id, { ...input, reason: " " }), (e: TnaError) => e.code === "invalid_input");
	h.app.dismissFinding(alice, id, input);
	const after = h.app.card(alice, id);
	assert.equal(after.card.criteria[1]!.status, "needs_judgment");
	assert.deepEqual(after.card.evidence.find((e) => e.id === evidenceId)!.dismissed, { by: "alice", reason: input.reason, at: h.clock.at });
	assert.equal(after.card.verifier!.conclusion, "mixed");
	assert.doesNotMatch(after.card.verdictLine, /先别接受/);
	assert.match(after.card.verdictLine, /1 条验证意见被标为误报/);
	assert.throws(() => h.app.dismissFinding(alice, id, { ...input, expectedVersion: after.version }), TnaError);
	// 事件重放得到同样的状态
	assert.equal(h.task(id).contract!.criteria[1]!.status, "needs_judgment");
	assert.ok(h.types(id).includes("finding.dismissed"));
});

it("能对着改动核对的约束真的核对：违反了写在卡上，说不清的标明只是提示", async (h) => {
	draftWith(h, ["只改 CHANGELOG.md", "公共接口保持兼容"]);
	const id = await h.run();
	const { card } = h.app.card(alice, id);
	assert.deepEqual(card.constraints.map((c) => [c.text, c.status]), [["只改 CHANGELOG.md", "violated"], ["公共接口保持兼容", "advice"]]);
	assert.match(card.constraints[0]!.detail!, /^src\//);
	assert.match(card.verdictLine, /^先别接受：改动越过了约束/);
	assert.ok(card.risk === "R2" && card.mustInspect.includes("criteria"));
});

test("约束分类：认得出路径才核对，认不出一律只当提示", () => {
	const rule = (s: string) => parseConstraint(s)?.rule;
	for (const s of ["只改 CHANGELOG.md", "Only the changelog changes", "仅修改 src/api/ 和 README", "Only change `src/a.ts`"]) assert.equal(rule(s), "only", s);
	for (const s of ["不要修改 package.json", "Don't touch src/auth/", "tests unchanged", "不改测试"]) assert.equal(rule(s), "never", s);
	for (const s of ["不引入新依赖", "No new dependencies", "不得新增任何第三方依赖"]) assert.equal(rule(s), "no_deps", s);
	for (const s of ["公共接口不变", "Keep it simple", "site 的敏感路径改动需单独说明：src/auth", "只改文案里的错别字", "性能不能变差"]) assert.equal(rule(s), undefined, s);
});

const patch = (path: string, added: string[], removed: string[] = []) =>
	`diff --git a/${path} b/${path}\n--- a/${path}\n+++ b/${path}\n@@ -1,${removed.length + 1} +1,${added.length + 1} @@\n {\n${removed.map((l) => `-${l}\n`).join("")}${added.map((l) => `+${l}\n`).join("")}`;

test("新依赖：升级版本不算，新增才算；看不懂的清单说没核对", () => {
	const check = (text: string, truncated = false) => checkConstraints(["不引入新依赖"], "site", { text, files: [], truncated })[0]!;
	assert.equal(check(patch("package.json", ['"ws": "^9.0.0",'], ['"ws": "^8.0.0",'])).status, "met");
	assert.deepEqual([check(patch("package.json", ['"lodash": "^4.17.0",'])).status, check(patch("package.json", ['"lodash": "^4.17.0",'])).detail], ["violated", "lodash"]);
	assert.equal(check(patch("package.json", ['"version": "1.2.0",', '"build": "tsc -p .",'])).status, "met");
	assert.equal(check(patch("Cargo.toml", ['serde = "1"'])).status, "unknown");
	assert.equal(check(patch("src/a.ts", ["x"]), true).status, "unknown");
	assert.equal(check("").status, "met");
});

function child(id: string, groups: [string, string, string[]][]): Task {
	return { id, title: id, changeGroups: groups.map(([intent, summary, files]) => ({ intent, summary, files, artifactRefs: [] })) } as unknown as Task;
}

test("批量归组按改了什么：多数一致的合成一组，差异只说一次", () => {
	const files = ["src/login/captcha.js", "src/login/login.js"];
	const batch = groupBatch([
		child("shop", [["接入验证码", "登录前校验", files]]),
		child("admin", [["兼容层接入", "适配旧版组件库", [...files, "src/login/compat.js"]]]),
		child("help", [["接入验证码", "加上灰度判断", files]]),
		child("legacy", [["接入验证码", "登录前校验", files]]),
		child("odd", [["改文案", "按钮文字", ["src/copy.js"]]]),
	]);
	assert.deepEqual(batch.commonGroups.map((g) => [g.intent, g.parts.map((p) => p.taskId)]), [["接入验证码", ["shop", "admin", "help", "legacy"]]]);
	assert.deepEqual(batch.perTaskDiffs, {
		shop: [], legacy: [],
		admin: ["做法：兼容层接入，适配旧版组件库", "另外还改了：src/login/compat.js"],
		help: ["做法：加上灰度判断"],
		odd: ["没有做：接入验证码", "改文案：按钮文字（src/copy.js）"],
	});
});


test("批量：没证明或没通过的子任务一定点名", () => {
	const kids = ["a", "b", "c"].map((id) => child(id, [["接入验证码", "登录前校验", ["src/login.js"]]]));
	for (const [i, k] of kids.entries()) k.contract = { criteria: [{ id: "c1", text: "测试通过", check: "machine", status: i === 2 ? "fail" : "pass", evidenceRefs: [] }] } as unknown as Task["contract"];
	assert.deepEqual(groupBatch(kids).perTaskDiffs, { a: [], b: [], c: ["这件没通过：测试通过"] });
});

it("注意力只认服务端看到的打开到决定：虚报被截断，没打开过记为没有记录", async (h) => {
	const id = await h.run();
	const { card } = h.app.card(alice, id);
	h.clock.at += 20_000;
	for (let i = 0; i < 20; i++) h.app.recordAttention(alice, id, "review", 86_400_000);
	h.app.accept(alice, id, { expectedVersion: h.task(id).version, inspected: card.mustInspect, attentionMs: 86_400_000 });
	assert.equal(h.task(id).attentionMs, 20_000);
	const other = await h.run("第二个");
	const before = h.task(other).version;
	h.app.accept(alice, other, { expectedVersion: before, inspected: ["criteria", "unverified", "risk", "notes", "changes", "verifier"], attentionMs: 60_000 });
	assert.equal(h.task(other).attentionMs, 0);
	const accepted = h.app.store.events(alice, other).find((e) => e.body.type === "task.accepted")!.body;
	assert.equal(accepted.type === "task.accepted" && accepted.unviewed, true);
});

test("没有锁定基线或记录不够时不给 VOAH；快得读不完的审阅不算达标", () => {
	const out = computeMetrics({
		tasks: [{ id: "a", kind: "task", risk: { level: "R1" }, relations: { children: [] }, enteredAt: {} } as unknown as Task],
		events: [{ taskId: "a", at: 1, actor: { kind: "human", id: "u" }, body: { type: "attention.recorded", actor: "u", surface: "review", ms: 500 } } as unknown as TaskEvent],
		manifests: [], now: 2,
	});
	const by = Object.fromEntries(out.items.map((i) => [i.id, i]));
	assert.deepEqual([by.voah!.value, by.voah!.pending], [null, "还没有锁定的基线"]);
	assert.equal(by.review_ms_R1!.value, null);
	assert.match(by.review_ms_R1!.note!, /1 件不到 5 秒/);
});

it("界面改动没配预览：记为未验证、至少 R2，并说清怎么配", async (h) => {
	h.executor.script = async (run) => {
		run.write("src/app.css", "body { color: red; }\n");
		return run.complete({});
	};
	const { card } = h.app.card(alice, await h.run("换个颜色"));
	assert.equal(card.risk, "R2");
	assert.equal(card.unverified.filter((u) => /截图/.test(u)).length, 1, JSON.stringify(card.unverified));
	assert.match(card.unverified.join(), /tna add/);
});

test("认得出常见的开发服务器和静态页面，认不出不猜", () => {
	const root = mkdtempSync(join(tmpdir(), "tna-preview-"));
	const at = (name: string, files: Record<string, string>) => {
		mkdirSync(join(root, name));
		for (const [file, body] of Object.entries(files)) writeFileSync(join(root, name, file), body);
		return detectPreview(join(root, name), () => true)?.command;
	};
	try {
		assert.equal(at("vite", { "package.json": '{"scripts":{"dev":"vite"}}' }), "npm run dev -- --port {port} --host {host}");
		assert.equal(at("next", { "package.json": '{"scripts":{"dev":"next dev --turbo"}}', "pnpm-lock.yaml": "" }), "pnpm run dev -p {port} -H {host}");
		assert.equal(at("static", { "index.html": "<p>hi</p>" }), "python3 -m http.server {port} --bind {host}");
		assert.equal(at("custom", { "package.json": '{"scripts":{"dev":"node server.js"}}' }), undefined);
		assert.equal(at("none", { "a.py": "" }), undefined);
		assert.equal(detectPreview(join(root, "vite"), () => false), undefined);
	} finally {
		rmSync(root, { recursive: true, force: true });
	}
});
