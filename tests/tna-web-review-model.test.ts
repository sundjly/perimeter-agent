/** 审阅体验的纯逻辑。 */
import assert from "node:assert/strict";
import { test } from "node:test";
import { parseUnifiedDiff } from "../web/tna/diff.js";
import { parseBlocks, parseInline } from "../web/tna/markdown.js";
import {
	anchorLabel, answer, batchBlocker, cardFacts, deepReview, editorLinks, formatRatio, lastReturn, quoteFate, reproSteps, reviewQueue, shellQuote, shotPairs, splitCommon, stoppers,
} from "../web/tna/review-model.js";

const card = (over: Record<string, unknown> = {}): any => ({
	taskId: "t", risk: "R1", criteria: [{ id: "c1", status: "pass" }], unverified: [], evidence: [], irreversible: [], mustInspect: [], actions: ["accept"],
	verifier: { conclusion: "pass", findings: [] }, confirmations: { required: 1, by: [] }, ...over,
});
const shot = (phase: string, path: string, width: number, more = {}) => ({ id: `${phase}${path}${width}`, kind: "screenshot", phase, title: path, shot: { path, viewport: { width, height: 800 }, ...more } });

test("一句话回答：有没通过的先别接受；没看完说还差几处；全过且低风险才说可以", () => {
	assert.equal(answer(card(), []).text, "检查都通过了，可以接受");
	assert.equal(answer(card(), []).tone, "ok");
	assert.equal(answer(card({ criteria: [{ status: "fail" }] }), []).tone, "bad");
	assert.equal(answer(card({ evidence: [{ kind: "perf", ok: false }] }), []).tone, "bad");
	assert.equal(answer(card({ verifier: { conclusion: "pass", findings: [{ severity: "blocker" }] } }), []).tone, "bad");
	const findings = [{ severity: "info", text: "顺序正确" }, { severity: "blocker", text: "总价会变成负数" }, { severity: "warn", text: "命名不一致" }];
	assert.deepEqual(stoppers(card({ criteria: [{ status: "fail", text: "测试通过" }, { status: "pass", text: "x" }], verifier: { conclusion: "fail", findings } })), ["标准没通过：测试通过", "总价会变成负数"]);
	assert.deepEqual(stoppers(card({ verifier: { conclusion: "fail", findings: findings.filter((f) => f.severity !== "blocker") } })), ["命名不一致"], "没有阻断的才列提醒");
	assert.deepEqual(stoppers(card({ verifier: { conclusion: "mixed", findings: findings.filter((f) => f.severity !== "blocker") } })), []);
	assert.equal(answer(card({ mustInspect: ["risk", "changes"] }), ["risk"]).text, "看过 1 处再决定");
	for (const over of [{ risk: "R2" }, { unverified: ["x"] }, { verifier: undefined }, { criteria: [] }, { criteria: [{ status: "needs_judgment" }] }]) {
		assert.deepEqual(answer(card(over), []), { tone: "plain", text: "该看的都看过了，由你决定" }, JSON.stringify(over));
	}
	assert.equal(answer(card({ risk: "R3", irreversible: ["data_delete"], confirmations: { required: 2, by: ["lin"] } }), []).text, "再确认一次才算验收");
});

test("第一屏的事实：坏的在前，未验证排在通过之前", () => {
	const facts = cardFacts(card({ criteria: [{ status: "pass" }, { status: "fail" }], unverified: ["a", "b"], evidence: [{ kind: "perf", ok: true }] }));
	assert.deepEqual(facts.map((f) => [f.tone, f.text]), [["bad", "1 条标准没通过"], ["ask", "2 项未验证"], ["ok", "1 条标准通过"], ["ok", "独立验证通过"], ["ok", "性能没有变差"]]);
});

test("截图按页面与视口配对，变得多的在前；差异为 0 说清没有可见变化", () => {
	const pairs = shotPairs(card({ evidence: [
		shot("before", "/", 1280), shot("after", "/", 1280, { diffRatio: 0 }), shot("before", "/login", 390), shot("after", "/login", 390, { diffRatio: 0.2, changed: { x: 0, y: 0, w: 1, h: 1 } }),
		shot("after", "/new", 1280), { kind: "screenshot", title: "agent 自己截的" },
	] }));
	assert.deepEqual(pairs.map((p) => [p.path, p.viewport!.width, !!p.before, !!p.after, p.diffRatio]), [["/new", 1280, false, true, undefined], ["/login", 390, true, true, 0.2], ["/", 1280, true, true, 0]]);
	assert.deepEqual([0, 0.0002, 0.034, 0.5].map(formatRatio), ["无可见变化", "变了不到 0.1%", "变了 3.4%", "变了 50%"]);
});

test("队列跟收件箱走；刚接受的那件不在队列里时接着原来的位置", () => {
	const items = ["a", "b", "c"].map((taskId) => ({ category: "review", taskId })).concat([{ category: "decision", taskId: "d" }]);
	assert.deepEqual(reviewQueue(items, "b"), { total: 3, at: 1, prev: "a", next: "c" });
	assert.equal(reviewQueue(items, "c").next, undefined);
	assert.equal(reviewQueue(items.filter((i) => i.taskId !== "b"), "b", 1).next, "c");
	assert.equal(reviewQueue(items.filter((i) => i.taskId !== "c"), "c", 2).next, "b");
	assert.equal(reviewQueue([], "x").next, undefined);
});

test("意见落实没有：看所指的原文还在不在，拿不准就不说", () => {
	const files = parseUnifiedDiff("diff --git a/a.ts b/a.ts\n--- a/a.ts\n+++ b/a.ts\n@@ -1,1 +1,1 @@\n-old\n+new\n");
	const documents = [{ path: "d.md", text: "一段\n\n二段" }];
	const fate = (anchor: any) => quoteFate({ anchor }, { files, documents });
	assert.equal(fate({ path: "a.ts", line: 1, quote: "+new" }), "same");
	assert.equal(fate({ path: "a.ts", line: 1, quote: "+旧写法" }), "changed");
	assert.equal(fate({ path: "b.ts", line: 1, quote: "+x" }), undefined);
	assert.equal(fate({ path: "d.md", selector: "block:1", quote: "二段" }), "same");
	assert.equal(fate({ path: "d.md", selector: "block:1", quote: "三段" }), "changed");
	assert.equal(fate({ path: "/login", region: { x: 0, y: 0, w: 1, h: 1 } }), undefined);
	assert.equal(quoteFate({}, { files }), undefined);
	assert.deepEqual([anchorLabel({ path: "d.md", selector: "block:1" }), anchorLabel({ path: "a.ts", line: 3 }), anchorLabel(undefined)], ["d.md 第 2 段", "a.ts:3", ""]);
});

test("复现步骤：验收前从起点打补丁，验收后检出分支；命令原样照抄", () => {
	const repro = { repo: "web", base: "abc", branch: "tna/t", checks: ["npm test"], setup: "npm ci", preview: { command: "npm run dev", urls: ["http://127.0.0.1:4173/"] } };
	assert.deepEqual(reproSteps(repro, { accepted: false, patch: "t.patch" }).flatMap((s: any) => s.commands), ["git switch --detach abc", "git apply t.patch", "npm ci", "npm test", "npm run dev"]);
	assert.deepEqual(reproSteps({ ...repro, setup: undefined, preview: undefined, checks: [] }, { accepted: true, patch: "" }).flatMap((s: any) => s.commands), ["git fetch origin tna/t", "git switch --detach FETCH_HEAD"]);
	assert.equal(shellQuote("/a/b-c"), "/a/b-c");
	assert.equal(shellQuote("/a b/it's"), "'/a b/it'\\''s'");
	const links = Object.fromEntries(editorLinks("/ws/a b?x#y"));
	assert.equal(links["VS Code"], "vscode://file/ws/a%20b%3Fx%23y");
	assert.equal(links.JetBrains, "idea://open?file=%2Fws%2Fa%20b%3Fx%23y");
	assert.equal(Object.fromEntries(editorLinks("C:\\ws"))["Zed"], "zed://file/C%3A/ws");
});

test("批量：内容相同的改动归到共性，路径不同也算；各自的留在各自名下", () => {
	const diff = (path: string, line: string) => parseUnifiedDiff(`diff --git a/${path} b/${path}\n--- a/${path}\n+++ b/${path}\n@@ -1,0 +1,1 @@\n+${line}\n`);
	const per = ([["a", "sites/a/f.ts"], ["b", "sites/b/f.ts"]] as [string, string][]).map(([taskId, path]) => ({ taskId, files: [...diff(path, "same"), ...(taskId === "b" ? diff("only.ts", "x") : [])].map((f) => ({ ...f, artifactId: taskId, taskId })) }));
	const { common, rest } = splitCommon(per);
	assert.deepEqual(common.map((f: any) => f.paths), [["sites/a/f.ts", "sites/b/f.ts"]]);
	assert.deepEqual([...rest].map(([id, files]: any) => [id, files.map((f: any) => f.path)]), [["a", []], ["b", ["only.ts"]]]);
	assert.equal(splitCommon([per[0]!]).common.length, 0);
	assert.match(batchBlocker(card({ mustInspect: ["risk"] }), []), /要先查看/);
	assert.equal(batchBlocker(card({ mustInspect: ["risk"] }), ["risk"]), "");
	assert.match(batchBlocker(card({ risk: "R3", mustInspect: ["risk"] }), ["risk"]), /R3/);
	assert.deepEqual([card(), card({ risk: "R2" }), card({ mustInspect: ["a", "b", "c"] })].map(deepReview), [false, true, true]);
});

test("markdown：分块带原文，块号就是留言的位置；看不懂的原样留着", () => {
	const text = "# 标题 #\n\n一段\n还是一段\n- 甲\n  - 乙\n    续行\n\n```js\nconst a = 1;\n\n# 不是标题\n```\n\n> 引用\n> 二\n\n| a | b |\n|---|:-:|\n| 1 | 2 |\n\n---\n<script>x</script>";
	const blocks = parseBlocks(text);
	assert.deepEqual(blocks.map((b: any) => b.kind), ["heading", "paragraph", "list", "code", "quote", "table", "rule", "paragraph"]);
	assert.equal(blocks[1]!.raw, "一段\n还是一段");
	assert.deepEqual((blocks[2] as any).items.map((i: any) => [i.depth, i.text]), [[0, "甲"], [1, "乙\n续行"]]);
	assert.equal((blocks[3] as any).text, "const a = 1;\n\n# 不是标题");
	assert.deepEqual((blocks[5] as any).rows, [["1", "2"]]);
	assert.equal((blocks[7] as any).text, "<script>x</script>");
	for (const b of blocks) assert.ok(text.includes(b.raw), b.raw);
	assert.deepEqual(parseBlocks("# a\nb\n\nc", { plain: true }).map((b: any) => b.text), ["# a\nb", "c"]);
	assert.equal(parseBlocks("```\n没有结尾").length, 1);
	assert.deepEqual(parseInline("看 `a*b` 和 **粗** [文档](javascript:alert(1)) [x](https://a.b \"t\")").map((x: any) => x.kind), ["text", "code", "text", "strong", "text", "link"]);
});

test("上一次打回：按打回那一刻重放，之后的提交不改它；驳回过的验证意见不算推翻", () => {
	const event = (seq: number, body: any, kind = "human") => ({ seq, actor: { kind, id: kind === "human" ? "lin" : kind }, body });
	const evaluated = (...results: [string, string, string[]][]) => ({ type: "criteria.evaluated", results: results.map(([criterionId, status, evidenceRefs]) => ({ criterionId, status, evidenceRefs })) });
	const events = [
		event(1, { type: "contract.confirmed", contract: { criteria: ["c1", "c2", "c3", "c4"].map((id) => ({ id, text: id })) } }),
		event(2, { type: "evidence.attached", evidence: { id: "v1", kind: "verifier", ok: false } }, "system"),
		event(3, { type: "evidence.attached", evidence: { id: "t1", kind: "test_result", ok: false } }, "system"),
		event(4, { type: "evidence.attached", evidence: { id: "v2", kind: "verifier", ok: false } }, "system"),
		event(5, evaluated(["c1", "fail", ["v1"]], ["c2", "fail", ["t1"]], ["c3", "fail", ["v2"]], ["c4", "needs_judgment", []]), "system"),
		event(6, { type: "finding.dismissed", evidenceId: "v2", reason: "x" }),
		event(7, { type: "comment.added", comment: { id: "m1", text: "别减成负数" } }),
		event(8, { type: "changes.requested", summary: "改一下", commentIds: ["m1"] }),
		event(9, { type: "work.submitted" }, "agent"),
		event(10, evaluated(["c1", "pass", []]), "system"),
		event(11, { type: "changes.requested", summary: "系统发起的不算", commentIds: [] }, "system"),
	];
	assert.deepEqual(lastReturn(events), {
		seq: 8, by: "lin", summary: "改一下", comments: ["别减成负数"],
		items: [{ id: "c1", text: "c1", refuted: true }, { id: "c2", text: "c2", refuted: false }],
	});
	assert.equal(lastReturn(events.slice(0, 7)), undefined);
});
