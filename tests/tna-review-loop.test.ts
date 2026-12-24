/** 证据、方案稿与留言位置在编排里的走向：采集端是假的，其余都是真的。 */
import assert from "node:assert/strict";
import { test } from "node:test";
import type { Collected, CollectRequest, EvidenceConfig, EvidenceCollector } from "../src/tna/evidence/ports.ts";
import { anchorText } from "../src/tna/orchestrator/evidence.ts";
import { parseReport } from "../src/tna/orchestrator/report.ts";
import type { OptionPreview } from "../src/tna/types.ts";
import { alice, harness, type Harness, type HarnessOptions, reportText, tenants } from "./fixtures/tna-fakes.ts";

const PNG = Buffer.from("iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mNk+M9QDwADhgGAWjR9awAAAABJRU5ErkJggg==", "base64");
const CONFIG: EvidenceConfig = { setup: "npm ci", preview: { command: "npm run dev -- --port {port}", url: "http://127.0.0.1:{port}", paths: ["/", "/login"] } };
const empty: Collected = { items: [], documents: [], unverified: [], failures: [] };

class FakeCollector implements EvidenceCollector {
	requests: CollectRequest[] = [];
	out: Partial<Collected> | Error = {};
	files = new Map<string, Uint8Array>();
	gate: Promise<void> | undefined;
	async collect(r: CollectRequest): Promise<Collected> {
		this.requests.push(r);
		await this.gate;
		if (this.out instanceof Error) throw this.out;
		return { ...empty, ...this.out };
	}
	async readFile(_ref: string, path: string, max: number) {
		const b = this.files.get(path);
		return b && b.length <= max ? b : undefined;
	}
}

const it = (name: string, body: (h: Harness, collector: FakeCollector) => Promise<void>, options: HarnessOptions = {}) => test(name, async () => {
	const evidence = new FakeCollector();
	const configured = tenants.map((t) => ({ ...t, projects: t.projects.map((p) => ({ ...p, repos: p.repos.map((r) => ({ ...r, evidence: CONFIG })) })) }));
	const h = harness({ evidence, tenants: configured, ...options });
	await h.app.start();
	try {
		await body(h, evidence);
	} finally {
		await h.close();
	}
});
const shot = (phase: "before" | "after", more = {}) => ({ kind: "screenshot" as const, title: `/ ${phase}`, phase, body: PNG, mediaType: "image/png", shot: { path: "/", viewport: { width: 1280, height: 800 }, ...more } });

it("界面改动带着前后截图、文档与复现步骤送审，「缺截图」不再提示", async (h, c) => {
	h.executor.script = async (run) => {
		run.write("web/login.css", "a{}");
		return run.complete({});
	};
	c.out = { items: [shot("before"), shot("after", { diffRatio: 0.2, changed: { x: 0, y: 0, w: 1, h: 0.2 } })], documents: [{ path: "docs/a.md", text: "# 标题", truncated: false }] };
	const id = await h.run();
	assert.equal(c.requests[0]!.touchesUi, true);
	assert.equal(c.requests[0]!.config, CONFIG);
	const { card } = h.app.card(alice, id);
	const shots = card.evidence.filter((e) => e.kind === "screenshot");
	assert.deepEqual(shots.map((e) => [e.phase, e.shot!.path, e.shot!.diffRatio, e.collectedBy]), [["before", "/", undefined, "system"], ["after", "/", 0.2, "system"]]);
	assert.deepEqual(Buffer.from(h.db.getBlob("t1", shots[0]!.blob!)!.bytes), PNG);
	assert.ok(!card.unverified.some((u) => u.includes("截图")), card.unverified.join());
	const doc = card.artifacts.find((a) => a.kind === "document")!;
	assert.deepEqual([doc.title, doc.repo, Buffer.from(h.db.getBlob("t1", doc.blob!)!.bytes).toString()], ["docs/a.md", "site", "# 标题"]);
	assert.deepEqual(card.evidence.find((e) => e.kind === "repro")!.repro, {
		repo: "site", base: "base", branch: `tna/${id}`, checks: ["npm test"], setup: "npm ci",
		preview: { command: "npm run dev -- --port 4173", urls: ["http://127.0.0.1:4173/", "http://127.0.0.1:4173/login"] },
	});
});

it("截图缺在哪里说具体的，不再叠一句泛泛的缺截图；没说具体原因时照旧提示", async (h, c) => {
	h.executor.script = async (run) => {
		run.write("web/login.css", "a{}");
		return run.complete({});
	};
	c.out = { unverified: ["界面截图没有采到：这台机器上没有可用的浏览器"] };
	const first = h.app.card(alice, await h.run()).card.unverified;
	assert.deepEqual(first.filter((u) => u.includes("截图")), ["界面截图没有采到：这台机器上没有可用的浏览器"]);
	c.out = {};
	assert.ok(h.app.card(alice, await h.run("再改一处样式")).card.unverified.includes("界面改动缺少改动前后两张截图"));
});

it("性能变差是未通过：风险抬到 R2，写进结论与未验证项", async (h, c) => {
	c.out = {
		items: [{ kind: "perf", title: "包体积", ok: false, body: "x", mediaType: "text/plain; charset=utf-8", perf: { id: "size", unit: "B", before: 100, after: 200, changePct: 100, better: "lower", tolerancePct: 5 } }],
		failures: ["性能变差：包体积（+100%，容差 5%）"],
	};
	const id = await h.run();
	const { card } = h.app.card(alice, id);
	assert.equal(card.risk, "R2");
	assert.match(card.verdictLine, /1 项性能变差/);
	assert.ok(card.unverified.includes("性能变差：包体积（+100%，容差 5%）"));
});

it("采集本身出错不拦送审，记成未验证", async (h, c) => {
	c.out = new Error("磁盘满了");
	const id = await h.run();
	assert.equal(h.task(id).state, "in_review");
	assert.ok(h.task(id).risk!.unverified.includes("证据没有采全：磁盘满了"));
	assert.ok(h.app.card(alice, id).card.evidence.some((e) => e.kind === "repro"));
});

it("采集途中取消：立即中止，不再送审", async (h, c) => {
	let release = () => {};
	c.gate = new Promise((r) => { release = r; });
	const id = await h.delegate();
	h.confirm(id);
	await h.until(() => c.requests.length === 1, "开始采集");
	h.app.cancel(alice, id, "不做了");
	assert.equal(c.requests[0]!.signal.aborted, true);
	release();
	await h.idle();
	assert.equal(h.task(id).state, "cancelled");
	assert.ok(!h.types(id).includes("review.ready"));
});

it("返工时把留言指的位置说给 agent；处理过的留言记下是第几版", async (h) => {
	const id = await h.run();
	const artifactId = h.task(id).artifacts[0]!.id;
	const commentIds: string[] = [];
	const region = { x: 0.1, y: 0.25, w: 0.5, h: 0.1 };
	for (const [text, anchor] of [
		["按钮太小", { artifactId, path: "/login", region, viewport: { width: 390, height: 844 } }],
		["这段说反了", { artifactId, path: "docs/a.md", selector: "block:2", quote: "先删后建" }],
	] as const) commentIds.push(h.app.comment(alice, id, { text, anchor }).commentId);
	const { version } = h.app.card(alice, id);
	h.app.requestChanges(alice, id, { expectedVersion: version, summary: "两处要改", commentIds });
	await h.idle();
	const prompt = h.executor.specs.at(-1)!.prompt;
	assert.match(prompt, /按钮太小 @页面 \/login（改动后的截图，视口 390×844）上框选的区域：左 10%、上 25%、宽 50%、高 10%/);
	assert.match(prompt, /这段说反了 @docs\/a\.md，第 3 段（所指原文：先删后建）/);
	const { comments, submissions, state } = h.task(id);
	assert.equal(state, "in_review");
	assert.equal(submissions, 2);
	assert.deepEqual(comments.map((x) => [x.status, x.addressedIn]), [["addressed", 2], ["addressed", 2]]);
});

test("锚点成文：行、元素、只有原文", () => {
	assert.equal(anchorText(undefined), "");
	assert.equal(anchorText({ artifactId: "a", path: "a.ts", line: 3, quote: "x" }), " @a.ts:3（所指原文：x）");
	assert.equal(anchorText({ artifactId: "a", path: "a.ts" }), " @a.ts");
	assert.equal(anchorText({ artifactId: "a", selector: "#save" }), " @元素 #save");
});

const ask = (options: unknown[]) => ({ status: "decision", decision: { question: "用哪版？", options, recommended: 0 } });

it("方案带预览：提问那一刻的稿子存下来；读不到、内容不对的当没有", async (h, c) => {
	c.files.set("design/a.html", Buffer.from("<h1>甲</h1>"));
	c.files.set("design/b.png", PNG);
	c.files.set("design/fake.png", Buffer.from("<script>"));
	h.executor.script = async (run) => run.complete(ask([
		{ label: "甲", consequence: "1", preview: { file: "./design/a.html" } },
		{ label: "乙", consequence: "2", preview: { file: "design/b.png" } },
		{ label: "丙", consequence: "3", preview: { file: "design/fake.png" } },
	]));
	const id = await h.delegate();
	h.confirm(id);
	await h.until(() => h.task(id).decisionRequests.length > 0, "问人");
	const previews = h.openRequest(id).options.map((o) => o.preview);
	assert.deepEqual(previews.map((p) => p && [p.kind, p.path]), [["html", "design/a.html"], ["image", "design/b.png"], undefined]);
	const stored = (p: OptionPreview | undefined) => h.db.getBlob("t1", p!.blob)!;
	assert.equal(Buffer.from(stored(previews[0]).bytes).toString(), "<h1>甲</h1>");
	assert.match(stored(previews[0]).mediaType, /^text\/plain/, "取走时也不能当网页执行");
	assert.equal(stored(previews[1]).mediaType, "image/png");
});

test("报告里的预览：路径只能在工作区内，写错了只丢预览不退回报告", () => {
	const parse = (preview: unknown) => {
		const r = parseReport(reportText(ask([{ label: "甲", consequence: "1", preview }, { label: "乙", consequence: "2" }])));
		assert.ok("report" in r && r.report, JSON.stringify(r));
		return r.report.decision!.options[0]!.preview;
	};
	assert.deepEqual(parse({ markdown: "| a |" }), { markdown: "| a |" });
	assert.deepEqual(parse({ file: "a/b.md" }), { file: "a/b.md" });
	for (const file of ["../a.png", "a/../../b.png", "/etc/a.png", "~/a.png", "a\\b.png", "C:/a.png", "file:///a.png", ".git/a.md", "a.svg", "a.exe", "a//b.png", "x".repeat(400) + ".png", ""]) assert.equal(parse({ file }), undefined, file);
	assert.equal(parse("a.png"), undefined);
});
