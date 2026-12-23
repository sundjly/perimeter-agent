/** 路由策略回放、对比、切换与回滚（M-5） */
import assert from "node:assert/strict";
import { execFileSync, spawnSync } from "node:child_process";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import { TnaError } from "../src/tna/db.ts";
import { DEFAULT_POLICY, ROUTE_1 } from "../src/tna/memory/compiler.ts";
import { estimateFirstPass, MIN_ESTIMATE_SAMPLE } from "../src/tna/orchestrator/policy-lab.ts";
import { alice, as, type Harness, harness } from "./fixtures/tna-fakes.ts";

const olivia = as("olivia");
const root = as("root");
const code = (c: string) => (err: unknown) => err instanceof TnaError && err.code === c;
const teach = (h: Harness, content: string) => h.app.writeMemory(olivia, { namespace: "project:web", layer: "project", content, source: { kind: "human_stated", ref: "t", author: "olivia" } }).memory;

async function withHistory(n: number, run: (h: Harness, cited: string) => Promise<void>, policy?: typeof ROUTE_1) {
	const h = harness();
	try {
		await h.app.start();
		// minScore 只在旧版策略下决定装不装
		if (policy) h.app.memory.policies.activate(olivia, "web", { ...policy, version: "web-old" }, "旧版");
		const cited = teach(h, "登录超时要先看网关的连接池设置").id;
		teach(h, "页面标题用句子大小写");
		h.executor.script = async (r) => {
			const cite = /\[(M\d+)[^\]]*\][^\n]*连接池/.exec(r.spec.prompt)?.[1];
			const file = `src/${r.spec.taskId}.ts`;
			r.write(file, "1");
			return r.complete({ ...(cite ? { cited: [{ cite, step: "排查" }] } : {}), changeGroups: [{ intent: "改", summary: "改", files: [file] }] });
		};
		for (let i = 0; i < n; i++) {
			h.accept(await h.run(`修复登录超时 ${i}`));
			await h.idle();
		}
		await run(h, cited);
	} finally {
		await h.close();
	}
}

test("对比：同样的历史任务用两套参数各编译一遍，给出差异、引用保留率与样本量", async () => {
	await withHistory(3, async (h) => {
		const { policies } = h.app.learning;
		const same = policies.compare(olivia, "web", {});
		assert.deepEqual([same.tasks, same.changed, same.cited], [3, 0, { total: 3, keptCurrent: 3, keptProposed: 3 }]);
		assert.equal(same.estimate.delta, null);

		const strict = policies.compare(olivia, "web", { minScore: 3 });
		assert.equal(strict.changed, 3);
		assert.equal(strict.cited.keptProposed, 0, "被引用过的都装不进来了");
		assert.equal(strict.examples[0]!.droppedCited, 1);
		assert.ok(strict.tokens.proposed < strict.tokens.current);
		assert.deepEqual([strict.estimate.sample, strict.estimate.observed, strict.estimate.delta], [3, 1, null], "样本不够就不给估计");
		assert.match(strict.estimate.method, /相关性估计/);
		assert.ok(strict.golden.proposed.recall < strict.golden.current.recall);

		assert.throws(() => policies.compare(alice, "web", {}), code("forbidden"));
		assert.throws(() => policies.compare(as("mallory"), "web", {}), code("not_found"));
		assert.throws(() => policies.compare(olivia, "*", {}), code("forbidden"), "全租户的归管理员");
		assert.throws(() => policies.compare(olivia, "web", { tokenBudget: 5 }), code("invalid_input"));
	}, ROUTE_1);
});

test("切换后新任务的清单记下新版本；回滚回到原来的；全租户策略被项目的盖过", async () => {
	await withHistory(1, async (h) => {
		const { policies } = h.app.learning;
		const versionOf = async (text: string) => {
			const id = await h.run(text);
			return h.app.memory.manifest(olivia, h.task(id).manifests[0]!).policyVersion;
		};
		assert.equal(await versionOf("一"), DEFAULT_POLICY.version);
		const v1 = policies.activate(olivia, "web", { tokenBudget: 9000 }, "放宽预算");
		assert.equal(await versionOf("二"), v1.policy!.version);
		policies.activate(root, "*", { tokenBudget: 7000 }, "全租户");
		assert.equal(await versionOf("三"), v1.policy!.version);
		policies.rollback(olivia, "web", "不合适");
		assert.equal(policies.get(olivia, "web").from, "tenant");
		assert.match(await versionOf("四"), /tenant/);
		policies.rollback(root, "*", "撤回");
		assert.equal(await versionOf("五"), DEFAULT_POLICY.version);
		assert.throws(() => policies.rollback(root, "*", "再撤"), code("invalid_transition"));
		assert.deepEqual(policies.get(olivia, "web").history.map((v) => v.action), ["rollback", "activate"]);
		assert.throws(() => policies.activate(alice, "web", {}, "x"), code("forbidden"));
	});
});

test("估计：样本够才给，只看装载有变化的条目，单个任务封顶", () => {
	const row = (passed: boolean, current: string[], proposed: string[]) => ({ passed, current: new Set(current), proposed: new Set(proposed) });
	const rows = (n: number, drop: boolean) => Array.from({ length: n }, (_, i) => row(i % 2 === 0, i % 2 === 0 ? ["good", "x"] : ["x"], i % 2 === 0 && !drop ? ["good", "x"] : ["x"]));
	assert.equal(estimateFirstPass(rows(MIN_ESTIMATE_SAMPLE - 1, true)).delta, null);
	assert.equal(estimateFirstPass(rows(40, false)).delta, null, "装载一样就没有可估的");
	const worse = estimateFirstPass(rows(40, true));
	assert.ok(worse.delta! < 0 && worse.delta! > -0.5, String(worse.delta));
	assert.deepEqual([worse.sample, worse.observed], [40, 0.5]);
	assert.deepEqual([estimateFirstPass([]).observed, estimateFirstPass([]).delta], [null, null]);
});

test("命令行：给库文件与参数文件就能离线对比，不改动原库", async () => {
	const dir = mkdtempSync(join(tmpdir(), "tna-lab-"));
	try {
		await withHistory(2, async (h) => {
			const db = join(dir, "a.sqlite");
			h.db.raw.prepare("VACUUM INTO ?").run(db);
			writeFileSync(join(dir, "p.json"), JSON.stringify({ minScore: 3 }));
			const script = join(import.meta.dirname, "../scripts/tna-eval.ts");
			const out = execFileSync(process.execPath, [script, db, "--policy", join(dir, "p.json"), "--project", "web", "--tenant", "t1"], { encoding: "utf8", stdio: ["ignore", "pipe", "ignore"] });
			assert.match(out, /回放 2 个任务，2 个的装载有变化/);
			assert.match(out, /现行 100\.0%（2\/2），新策略 0\.0%（0\/2）/);
			assert.match(out, /估计变化 不给（样本少于 20/);
			assert.equal(spawnSync(process.execPath, [script, "--policy", join(dir, "p.json")]).status, 2);
		}, ROUTE_1);
	} finally {
		rmSync(dir, { recursive: true, force: true });
	}
});
