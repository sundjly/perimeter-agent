/** 分层装载（放得下全装、放不下全文加目录）、使用证据、来源文件现状，以及冻结评测集 */
import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { mkdirSync, mkdtempSync, readFileSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import { TnaDb } from "../src/tna/db.ts";
import { compileContext, DEFAULT_POLICY, rankByWords, ROUTE_1, type CompileInput, type CompileTask } from "../src/tna/memory/compiler.ts";
import { importProject, type Checkout } from "../src/tna/memory/importer.ts";
import { MemoryService } from "../src/tna/memory/service.ts";
import { headFile, wantedPath, workFile } from "../src/tna/orchestrator/repo-scan.ts";
import type { Ctx, MemoryEntry, MemoryLayer } from "../src/tna/types.ts";

const NOW = 1_700_000_000_000;

function entry(id: string, content: string, extra: Partial<MemoryEntry> = {}): MemoryEntry {
	const namespace = extra.namespace ?? "project:web";
	return {
		tenantId: "t1", id, version: 1, namespace, layer: namespace.split(":")[0] as MemoryLayer, content,
		source: { kind: "human_stated", ref: "r" }, status: "active", confidence: "high", trust: "instruction", tags: [], visibleTo: [], pinnedFor: [],
		proposedBy: "alice", confirmedAt: NOW, createdAt: NOW, updatedAt: NOW, stats: { loaded: 0, cited: 0, removed: 0 }, ...extra,
	};
}

const task = (goal: string): CompileTask => ({
	id: "k", taskType: "feature", project: "web", goal, criteria: [], constraints: [],
	namespaces: ["org", "user:alice", "project:web", "procedural:web"], delegator: "alice", repos: ["web"],
});

const input = (entries: MemoryEntry[], goal: string, over: Partial<CompileInput> = {}): CompileInput => ({
	tenantId: "t1", manifestId: "m", run: { runId: "r1" }, entries, removed: [], policy: DEFAULT_POLICY, now: NOW, snapshot: 1, task: task(goal), ...over,
});

const filler = (n: number) => Array.from({ length: n }, (_, i) => entry(`f${String(i).padStart(4, "0")}`, `仓库第 ${i} 号模块的接口超时按网关配置读取，不在代码里写死`));

test("放得下就全装：和任务字面无关的也在，不再因为「不相关」排除", () => {
	const entries = [entry("a", "日期一律按用户时区显示"), entry("b", "金额用整数分存储")];
	const { manifest } = compileContext(input(entries, "Show the order creation moment correctly for customers abroad"));
	assert.deepEqual(manifest.items.map((i) => [i.memoryId, i.form]), [["a", "full"], ["b", "full"]]);
	assert.equal(manifest.excludedCounts.relevance, 0);
});

test("放不下：规则与命中的装全文，其余每条一行目录，内容在指令段里叫 agent 展开", () => {
	const entries = [...filler(80), entry("zz", "登录相关改动必须带灰度开关。其余细节见发布手册"), entry("org1", "客户数据不得发送到境外服务", { namespace: "org" })];
	const policy = { ...DEFAULT_POLICY, tokenBudget: 750, indexBudget: 750 };
	const { manifest, sections } = compileContext(input(entries, "改一下登录页的按钮文案", { policy }));
	const by = new Map(manifest.items.map((i) => [i.memoryId, i]));
	assert.equal(by.get("org1")!.form, "full");
	assert.equal(by.get("zz")!.form, "full");
	assert.match(by.get("zz")!.reason, /命中关键词「登录」.*属于本任务所在项目/);
	assert.ok(by.get("zz")!.scores!.keyword > 0);
	const rows = manifest.items.filter((i) => i.form === "index");
	assert.ok(rows.length > 10);
	assert.ok(rows.every((i) => !i.content.includes("\n") && i.reason.startsWith("只列了标题")));
	assert.match(sections.instructions, /记忆目录[^\n]*memory_expand/);
	assert.ok(sections.instructions.includes(`[${rows[0]!.cite}] (project) ${rows[0]!.content}`));
	assert.ok(manifest.tokensUsed <= 1500);
	// 目录也放不下的才算漏，且说得出原因
	assert.equal(rows.length + manifest.items.filter((i) => i.form === "full").length + manifest.excludedCounts.budget, entries.length);
	assert.ok(manifest.excludedCounts.budget > 0);
	assert.match(manifest.excludedSample.find((e) => e.cause === "budget")!.detail, /memory_search/);
});

test("没有记忆工具的运行不给目录；旧版策略照旧按阈值排除、清单字段不变", () => {
	const entries = [...filler(200), entry("zz", "登录相关改动必须带灰度开关")];
	const noTools = compileContext(input(entries, "改一下登录页", { canExpand: false }));
	assert.ok(noTools.manifest.items.every((i) => i.form === "full"));
	assert.doesNotMatch(noTools.sections.instructions, /记忆目录|memory_expand/);
	const old = compileContext(input([entry("a", "年会订场地", { namespace: "org" })], "修复登录", { policy: ROUTE_1 }));
	assert.equal(old.manifest.excludedCounts.relevance, 1);
	const kept = compileContext(input(entries.slice(-1), "登录灰度开关", { policy: ROUTE_1 })).manifest.items[0]!;
	assert.match(kept.reason, /^相关度 /);
	assert.ok(!("scores" in kept));
});

test("稀有词比常见词分量重；按词查不要求顺序与连续", () => {
	const entries = [...Array.from({ length: 30 }, (_, i) => entry(`c${i}`, `页面列表 ${i}`)), entry("rare", "页面灰度")];
	const { manifest } = compileContext(input(entries, "页面灰度", { policy: { ...DEFAULT_POLICY, tokenBudget: 30, indexBudget: 30 } }));
	assert.ok(manifest.items.some((i) => i.memoryId === "rare" && i.form === "full"));
	const docs = [entry("a", "支付回调超时要对账"), entry("b", "超时重试支付渠道"), entry("c", "深色模式")];
	assert.deepEqual(rankByWords("对账 支付 超时", docs).map((x) => x.entry.id), ["a", "b"]);
	assert.deepEqual(rankByWords("深色", docs).map((x) => x.entry.id), ["c"]);
});

const DOC = "# 约定\n\n- 包管理器是 pnpm，不要用 npm\n- 提交信息用 conventional commits 格式\n";

function service() {
	let now = NOW;
	let n = 0;
	const db = new TnaDb(":memory:", { clock: { now: () => now }, newId: (p) => `${p}_${String(++n).padStart(5, "0")}` });
	const memory = new MemoryService(db, { authority: { isProjectOwner: () => true, isAdmin: () => false, canActOnTask: () => true } });
	return { memory, tick: (ms: number) => { now += ms; } };
}
const olivia: Ctx = { tenantId: "t1", actor: { kind: "human", id: "olivia" } };
const sys: Ctx = { tenantId: "t1", actor: { kind: "system", id: "orchestrator" } };
const agent: Ctx = { tenantId: "t1", actor: { kind: "agent", id: "agent:m1" } };

function imported(memory: MemoryService) {
	const { created } = importProject(memory, olivia, { project: "web", repo: "web", rev: "abc", files: [{ path: "CLAUDE.md", text: DOC }] });
	return created.map((e) => memory.confirm(olivia, e.id).entry);
}
const checkout = (files: Record<string, string>, agentKind?: string, head = files): Checkout => ({
	repo: "web", ...(agentKind ? { agent: agentKind } : {}),
	read: (p) => files[p] ?? null, head: (p) => head[p] ?? null,
});

test("agent 自己会读的不重复装；不读它的 agent 照装；别处同名链接按内容认", () => {
	const { memory } = service();
	imported(memory);
	const run = (c: Checkout, runId: string) => memory.compileFor(sys, task("加功能"), { runId, checkout: c });
	const claude = run(checkout({ "CLAUDE.md": DOC }, "claude"), "r1");
	assert.deepEqual(claude.manifest.items.map((i) => [i.form, i.tokens]), [["native", 0], ["native", 0]]);
	assert.match(claude.manifest.items[0]!.reason, /agent 会自己从 CLAUDE\.md 读到/);
	assert.equal(claude.sections.instructions, "");
	assert.equal(memory.replay(sys, claude.manifest.id).identical, true);
	const codex = run(checkout({ "CLAUDE.md": DOC }, "codex"), "r2");
	assert.ok(codex.manifest.items.every((i) => i.form === "full"));
	assert.match(codex.sections.instructions, /pnpm/);
	assert.ok(run(checkout({ "CLAUDE.md": DOC, "AGENTS.md": DOC }, "codex"), "r3").manifest.items.every((i) => i.form === "native"));
	// codex 读不全的大文件、被 override 顶掉的文件都不算
	assert.ok(run(checkout({ "CLAUDE.md": DOC, "AGENTS.md": `${DOC}\n${"x".repeat(33 * 1024)}` }, "codex"), "r4").manifest.items.every((i) => i.form === "full"));
	assert.ok(run(checkout({ "CLAUDE.md": DOC, "AGENTS.md": DOC, "AGENTS.override.md": "别的" }, "codex"), "r5").manifest.items.every((i) => i.form === "full"));
	assert.ok(run(checkout({ "CLAUDE.md": DOC }), "r6").manifest.items.every((i) => i.form === "full"), "不知道是谁就照装");
});

test("来源文件改过：标出可能过时并进清理队列，改回去就消失", () => {
	const { memory } = service();
	const [pnpm] = imported(memory);
	const changed = DOC.replace("包管理器是 pnpm，不要用 npm", "包管理器换成 bun");
	const result = memory.compileFor(sys, task("加功能"), { runId: "r1", checkout: checkout({ "CLAUDE.md": changed }, "claude") });
	const item = result.manifest.items.find((i) => i.memoryId === pnpm!.id)!;
	assert.deepEqual([item.form, item.outdated], ["full", true]);
	assert.match(result.sections.instructions, /可能过时）约定：包管理器是 pnpm/);
	assert.equal(result.manifest.items.find((i) => i.memoryId !== pnpm!.id)!.form, "native", "同一文件里没动的那条不受影响");
	assert.deepEqual(memory.reviewQueue(olivia, "web").map((q) => [q.entry.id, q.reason]), [[pnpm!.id, "source_changed"]]);
	// 只是工作区被任务改过、仓库里没变：照装，不算过时
	const local = memory.compileFor(sys, task("加功能"), { runId: "r2", checkout: checkout({ "CLAUDE.md": changed }, "claude", { "CLAUDE.md": DOC }) });
	assert.ok(!local.manifest.items.find((i) => i.memoryId === pnpm!.id)!.outdated);
	assert.equal(local.manifest.items.find((i) => i.memoryId === pnpm!.id)!.form, "full");
	assert.deepEqual(memory.reviewQueue(olivia, "web"), []);
});

test("展开与查到是记下来的事实；装很多次没有用过的迹象只进队列，不降权", () => {
	const { memory } = service();
	const add = (content: string) => memory.write(olivia, { namespace: "project:web", layer: "project", content, source: { kind: "human_stated", ref: "t", author: "olivia" } }).entry;
	const used = add("日期按用户时区显示");
	const idle = add("弹窗关闭时清空表单");
	let last = memory.compileFor(sys, task("日期"), { runId: "r0" }).manifest;
	const cite = last.items.find((i) => i.memoryId === used.id)!.cite;
	memory.expand(agent, last.id, cite);
	memory.expand(agent, last.id, cite);
	assert.equal(memory.manifest(sys, last.id).items.find((i) => i.cite === cite)!.opened, true);
	assert.equal(memory.get(olivia, used.id).stats.opened, 1);
	for (let i = 1; i < 12; i++) last = memory.compileFor(sys, task("日期"), { runId: `r${i}` }).manifest;
	assert.deepEqual(memory.reviewQueue(olivia, "web").map((q) => [q.entry.id, q.reason]), [[idle.id, "no_sign_of_use"]]);
	assert.ok(last.items.some((i) => i.memoryId === idle.id && i.form === "full"), "照样装");
});

test("memory_search 能从目录里查出全文", () => {
	const { memory } = service();
	for (let i = 0; i < 600; i++) memory.write(olivia, { namespace: "project:web", layer: "project", content: `第 ${i} 号模块超时按网关配置读取`, source: { kind: "human_stated", ref: "t", author: "olivia" } });
	const { manifest } = memory.compileFor(sys, task("无关"), { runId: "r" });
	const row = manifest.items.find((i) => i.form === "index")!;
	const n = /第 (\d+) 号/.exec(row.content)![1]!;
	const found = memory.loadMore(agent, manifest.id, `${n} 模块`);
	assert.equal(found.items[0]!.cite, row.cite);
	assert.equal(found.items[0]!.form, "full");
	assert.equal(memory.manifest(sys, manifest.id).items.find((i) => i.cite === row.cite)!.opened, true);
	assert.equal(memory.replay(sys, manifest.id).identical, true);
});

test("导入认得别的工具的约定文件；读仓库与工作区只读得到里面的真文件", () => {
	for (const path of [".cursorrules", ".cursor/rules/web/ui.mdc", ".github/copilot-instructions.md", "GEMINI.md"]) assert.ok(wantedPath(path), path);
	const { memory } = service();
	const { created } = importProject(memory, olivia, { project: "web", repo: "web", rev: "a", files: [{ path: ".cursor/rules/ui.mdc", text: "---\ndescription: 界面规则不是这一行\nglobs: src/**\n---\n- 按钮文案用动词开头\n" }] });
	assert.deepEqual(created.map((e) => e.content), ["按钮文案用动词开头"]);
	const dir = mkdtempSync(join(tmpdir(), "tna-tiers-"));
	try {
		const repo = join(dir, "repo");
		mkdirSync(repo);
		writeFileSync(join(dir, "secret"), "outside");
		writeFileSync(join(repo, "AGENTS.md"), DOC);
		symlinkSync("AGENTS.md", join(repo, "CLAUDE.md"));
		symlinkSync("../secret", join(repo, "GEMINI.md"));
		const git = (...args: string[]) => execFileSync("git", ["-c", "user.name=t", "-c", "user.email=t@t", ...args], { cwd: repo, stdio: "ignore" });
		git("init", "-q");
		git("add", "-A");
		git("commit", "-qm", "x");
		assert.equal(headFile(repo, "AGENTS.md"), DOC);
		assert.equal(headFile(repo, "nope.md"), null);
		assert.equal(headFile(repo, "CLAUDE.md"), undefined);
		assert.equal(workFile(repo, "CLAUDE.md"), DOC);
		assert.equal(workFile(repo, "GEMINI.md"), undefined);
		assert.equal(workFile(repo, "../secret"), undefined);
		assert.equal(workFile(repo, "nope.md"), null);
	} finally {
		rmSync(dir, { recursive: true, force: true });
	}
});

const frozen = JSON.parse(readFileSync(join(import.meta.dirname, "fixtures/tna-routing-frozen.json"), "utf8")) as {
	memories: [string, string, string?][];
	tasks: [string, string[]][];
	fillerAreas: string[];
	fillerRules: string[];
};

/** 目录行只算 agent 看得见，不算用上了；真模型选得对不对见技术设计 §5 */
test("冻结评测集：30/180/500/1000 条时该看见的各在全文、目录还是看不见", (t) => {
	const needed = frozen.tasks.reduce((n, [, wanted]) => n + wanted.length, 0);
	assert.deepEqual([frozen.memories.length, frozen.tasks.length, needed], [30, 20, 31]);
	const measured: Record<number, { full: number; index: number; missing: number }> = {};
	for (const size of [30, 180, 500, 1000]) {
		const entries = [
			...frozen.memories.map(([key, content, namespace]) => entry(key, content, namespace ? { namespace } : {})),
			...Array.from({ length: size - 30 }, (_, i) => entry(`x${String(i).padStart(4, "0")}`, `${frozen.fillerAreas[i % frozen.fillerAreas.length]} ${frozen.fillerRules[i % frozen.fillerRules.length]}（第 ${i} 条）`)),
		];
		const sum = { full: 0, index: 0, missing: 0 };
		let tokens = 0;
		let rows = 0;
		let ms = 0;
		for (const [goal, wanted] of frozen.tasks) {
			const start = performance.now();
			const { manifest } = compileContext(input(entries, goal, { canExpand: true }));
			ms += performance.now() - start;
			tokens += manifest.tokensUsed;
			rows += manifest.items.filter((i) => i.form === "index").length;
			assert.ok(manifest.tokensUsed <= DEFAULT_POLICY.tokenBudget + DEFAULT_POLICY.indexBudget!);
			for (const key of wanted) {
				const form = manifest.items.find((i) => i.memoryId === key)?.form;
				sum[form === undefined ? "missing" : form === "index" ? "index" : "full"]++;
			}
		}
		measured[size] = sum;
		t.diagnostic(`${size} 条：全文 ${sum.full}/31，只在目录 ${sum.index}/31，看不见 ${sum.missing}/31；平均 ${Math.round(tokens / 20)} token，目录 ${Math.round(rows / 20)} 行，编译 ${(ms / 20).toFixed(0)}ms`);
	}
	assert.deepEqual(measured[30], { full: 31, index: 0, missing: 0 });
	// 回归线：实现完成时量到的数，不是目标
	for (const [size, floor] of Object.entries(FLOOR)) {
		const m = measured[Number(size)]!;
		assert.ok(m.full >= floor.full && m.full + m.index >= floor.visible, `${size}: ${JSON.stringify(m)}`);
	}
});

const FLOOR: Record<number, { full: number; visible: number }> = { 180: { full: 31, visible: 31 }, 500: { full: 17, visible: 31 }, 1000: { full: 15, visible: 31 } };
