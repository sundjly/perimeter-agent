import assert from "node:assert/strict";
import { test } from "node:test";
import type { MemoryEntry, MemoryLayer } from "../src/tna/types.ts";
import {
	DEFAULT_POLICY, ROUTE_1, compileContext, estimateTokens, ngramVectorizer, tokenize, type CompileInput,
} from "../src/tna/memory/compiler.ts";
import { evaluateRouting } from "../src/tna/memory/evaluate.ts";
import { EVAL_CASES } from "../src/tna/memory/eval-cases.ts";

const NOW = 1_700_000_000_000;

function entry(id: string, namespace: string, content: string, extra: Partial<MemoryEntry> = {}): MemoryEntry {
	return {
		tenantId: "t1", id, version: 1, namespace, layer: namespace.split(":")[0] as MemoryLayer, content,
		source: { kind: "human_stated", ref: "r" }, status: "active", confidence: "high", trust: "instruction", tags: [], visibleTo: [], pinnedFor: [],
		proposedBy: "alice", confirmedAt: NOW, createdAt: NOW, updatedAt: NOW, stats: { loaded: 0, cited: 0, removed: 0 }, ...extra,
	};
}

function input(entries: MemoryEntry[], over: Partial<CompileInput> = {}): CompileInput {
	return {
		tenantId: "t1", manifestId: "m", run: { runId: "r1" }, entries, removed: [], policy: DEFAULT_POLICY, now: NOW, snapshot: 1,
		task: {
			id: "k", taskType: "bug-fix", project: "web", goal: "fix pnpm install", criteria: ["pnpm install works"], constraints: [],
			namespaces: ["org", "project:web"], delegator: "alice", repos: ["web"],
		},
		...over,
	};
}

function deepFreeze<T>(v: T): T {
	if (v && typeof v === "object") {
		for (const x of Object.values(v)) deepFreeze(x);
		Object.freeze(v);
	}
	return v;
}

test("纯函数：冻结输入可编译、输出深度相等、与条目顺序无关", () => {
	const entries = [entry("b", "project:web", "pnpm rule b"), entry("a", "project:web", "pnpm rule a"), entry("c", "org", "pnpm org rule")];
	const frozen = deepFreeze(input(entries));
	const before = JSON.stringify(frozen);
	const one = compileContext(frozen);
	assert.deepEqual(compileContext(frozen), one);
	assert.deepEqual(compileContext(input([...entries].reverse())), one);
	assert.equal(JSON.stringify(frozen), before);
	assert.deepEqual(one.manifest.items.map((i) => [i.memoryId, i.cite]), [["c", "M1"], ["a", "M2"], ["b", "M3"]]);
});

test("前缀稳定：任务层条目变化不改变其前面的 org 与项目内容", () => {
	const stable = [entry("z1", "org", "pnpm org rule"), entry("z2", "project:web", "pnpm project rule")];
	const before = compileContext(input([...stable, entry("a1", "task:k", "pnpm note one")])).sections.instructions;
	const after = compileContext(input([...stable, entry("a1", "task:k", "pnpm note changed entirely"), entry("a0", "task:k", "pnpm another")])).sections.instructions;
	const prefix = before.slice(0, before.indexOf("[M3]"));
	assert.match(prefix, /org rule[\s\S]*project rule/);
	assert.equal(after.slice(0, prefix.length), prefix);
});

test("预算：总量不超限；置顶超限时按确认时间装载，其余记 budget", () => {
	const pinned = ["old", "mid", "new"].map((id, i) => entry(id, "project:web", `${id} ${"x".repeat(200)}`, { pinnedFor: ["bug-fix"], confirmedAt: NOW - (3 - i) * 1000 }));
	const extra = entry("tiny", "project:web", "pnpm");
	const { manifest } = compileContext(input([...pinned, extra], { policy: { ...DEFAULT_POLICY, tokenBudget: 120, indexBudget: 0 } }));
	assert.deepEqual(manifest.items.map((i) => i.memoryId).sort(), ["mid", "new"]);
	assert.ok(manifest.tokensUsed <= 120);
	assert.equal(manifest.excludedCounts.budget, 2);
});

test("置顶仍受权限约束；并列分数按 id 决定", () => {
	const hidden = entry("h", "project:api", "pnpm", { pinnedFor: ["bug-fix"] });
	const twins = [entry("b", "project:web", "pnpm same"), entry("a", "project:web", "pnpm same")];
	const { manifest } = compileContext(input([hidden, ...twins], { policy: { ...DEFAULT_POLICY, tokenBudget: 9, indexBudget: 0 } }));
	assert.deepEqual(manifest.items.map((i) => i.memoryId), ["a"]);
	assert.equal(manifest.excludedCounts.permission, 1);
});

test("超长且无摘要的条目截断为指针；排除抽样上限 50、计数完整", () => {
	const long = entry("l", "project:web", `pnpm ${"很长".repeat(1000)}`);
	const noise = Array.from({ length: 80 }, (_, i) => entry(`n${String(i).padStart(3, "0")}`, "project:api", "x"));
	const { manifest } = compileContext(input([long, ...noise]));
	assert.equal(manifest.items[0]!.form, "summary_with_pointer");
	assert.ok(manifest.items[0]!.tokens < DEFAULT_POLICY.fullFormMaxTokens);
	assert.equal(manifest.excludedCounts.permission, 80);
	assert.equal(manifest.excludedSample.length, 50);
});

test("分词：中文二元组与标识符切分；令牌估算区分中英文", () => {
	const t = tokenize("修复日期 formatDate user_time_zone src/date-utils.ts 用React组件");
	for (const w of ["修复", "复日", "日期", "format", "date", "formatdate", "user", "time", "zone", "utils", "ts", "react", "组件"]) assert.ok(t.has(w), w);
	assert.equal(estimateTokens("中文四字"), 4);
	assert.equal(estimateTokens("abcdefghi"), 3);
	const v = ngramVectorizer.embed("abc");
	assert.ok(Math.abs(v.reduce((s, x) => s + x * x, 0) - 1) < 1e-6);
});

test("性能：5000 条编译低于 1.5s", (t) => {
	const entries = Array.from({ length: 5000 }, (_, i) => entry(`e${i}`, i % 2 ? "project:web" : "org", `第 ${i} 条约定：pnpm install 时处理 module_${i} 的依赖与日期格式，保持 lockfile 一致`));
	const start = performance.now();
	const { manifest } = compileContext(input(entries));
	const ms = performance.now() - start;
	t.diagnostic(`compile ${ms.toFixed(0)}ms`);
	assert.ok(manifest.tokensUsed <= DEFAULT_POLICY.tokenBudget + DEFAULT_POLICY.indexBudget!);
	assert.ok(ms < 1500, `耗时 ${ms.toFixed(0)}ms`);
});

test("评测集：召回与零违例阈值，且优于全量装载基线", (t) => {
	assert.ok(EVAL_CASES.length >= 12);
	// 阈值版的要求。分层版放得下就全装，「不该装」里的无关噪声会装进来，见 tna-memory-tiers
	const report = evaluateRouting(EVAL_CASES.map((c) => ({ ...c, input: { ...c.input, policy: ROUTE_1 } })), [ROUTE_1]);
	const [p] = report.policies;
	t.diagnostic(`routing recall=${p!.recall} violations=${p!.violations.length} tokens=${p!.tokens} cases=${report.cases}`);
	t.diagnostic(`baseline recall=${report.baseline.recall} violations=${report.baseline.violations.length} tokens=${report.baseline.tokens}`);
	assert.equal(p!.recall, 1, JSON.stringify(p!.missed));
	assert.deepEqual(p!.violations, []);
	assert.equal(report.baseline.recall, 1);
	assert.ok(report.baseline.violations.length > 0);
	assert.ok(p!.tokens < report.baseline.tokens / 2);
});
