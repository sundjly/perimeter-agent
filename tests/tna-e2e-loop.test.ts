/**
 * PRD §9 闭环，全链路真实组件，只经 HTTP 操作：
 * mock 模型 → 模型网关 → 网关（LocalBackend）→ TNA 服务端，真实 git 仓库与真实测试命令。
 */
import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { after, before, describe, test } from "node:test";
import { startTna, type TnaRuntime } from "../src/tna/main.ts";
import { loadServerConfig } from "../src/tna/server-config.ts";
import { type Api, apiClient, git, MEMBER, NOTE_MARK, REQUIREMENT, ROOT, seedMemories, type Stack, startStack, tnaConfig } from "../scripts/tna-scenario.ts";

async function until<T>(what: string, probe: () => Promise<T | undefined | false>, timeoutMs = 20_000): Promise<T> {
	const deadline = Date.now() + timeoutMs;
	for (;;) {
		const value = await probe();
		if (value) return value;
		if (Date.now() > deadline) throw new Error(`等待超时：${what}`);
		await new Promise((r) => setTimeout(r, 50));
	}
}

describe("PRD §9 闭环（真实全链路）", { concurrency: false, timeout: 60_000 }, () => {
	let dir: string;
	let stack: Stack;
	let runtime: TnaRuntime;
	let api: Api;
	let oldSpec: string;
	let parent: string;
	/** 仓库 → 子任务 id */
	const children: Record<string, string> = {};

	const detail = (id: string) => api("GET", `/tasks/${id}`);
	const events = async (id: string): Promise<any[]> => (await api("GET", `/tasks/${id}/events`)).events;
	const bodies = async (id: string, type: string): Promise<any[]> => (await events(id)).filter((e) => e.body.type === type);
	const inState = (id: string, state: string) => until(`任务 ${id} 进入 ${state}`, async () => {
		const { task } = await detail(id);
		if (task.state === "failed") throw new Error(`任务失败：${JSON.stringify((await bodies(id, "task.failed")).map((e) => e.body.reason))}`);
		return task.state === state && task;
	});
	const runs = async () => Object.fromEntries(await Promise.all(Object.entries(children).map(async ([repo, id]) => [repo, (await bodies(id, "run.started")).length] as const)));
	const manifestOf = async (id: string) => (await api("GET", `/manifests/${(await detail(id)).task.manifests.at(-1)}`)).manifest;

	before(async () => {
		dir = mkdtempSync(join(tmpdir(), "tna-e2e-loop-"));
		// 每个子任务的第一步都等一会儿，让并行看得见
		stack = await startStack(dir, { delayMs: 1200 });
		const { config, env } = tnaConfig(stack, { token: "e2e-token" });
		writeFileSync(join(dir, "tna.json"), JSON.stringify(config));
		runtime = await startTna(loadServerConfig(join(dir, "tna.json"), env));
		api = apiClient(runtime.url, "e2e-token");
		oldSpec = await seedMemories(api);
	});
	after(async () => {
		await runtime?.close();
		await stack?.close();
		rmSync(dir, { recursive: true, force: true });
	});

	test("委派一句话，得到带子任务分解的契约草案", async () => {
		const out = await api("POST", "/messages", { text: REQUIREMENT, project: "account", kind: "requirement" });
		assert.equal(out.action, "created");
		parent = out.task.id;
		const { task } = await detail(parent);
		assert.equal(task.state, "clarifying");
		assert.equal(task.draft.origin.kind, "model");
		assert.equal(task.draft.contract.criteria.length, 5);
		assert.equal(task.draft.subtasks.length, 4);
		assert.equal(task.draft.contract.autonomy, "L3");
	});

	test("排除一个仓库后确认，三个子任务真正并行", async () => {
		const { task, draftHash } = await detail(parent);
		await api("POST", `/tasks/${parent}/confirm`, {
			expectedVersion: task.version, draftHash, size: "L", tookMs: 40_000,
			criteria: task.draft.contract.criteria.filter((c: any) => c.repo !== "web-legacy").map((c: any) => ({ id: c.id, text: c.text, check: c.check, ...(c.repo ? { repo: c.repo } : {}) })),
			subtasks: task.draft.subtasks.filter((s: any) => s.repo !== "web-legacy"),
		});
		const list = (await api("GET", `/tasks?parent=${parent}`)).tasks;
		for (const t of list) children[(await detail(t.id)).task.scope.resources.find((r: any) => r.kind === "repo").id] = t.id;
		assert.deepEqual(Object.keys(children).sort(), ["web-admin", "web-help", "web-shop"]);
		await until("三个子任务同时在跑", async () => (await api("GET", `/tasks?parent=${parent}&state=running`)).tasks.length === 3);
	});

	test("上下文清单装载了记忆；运行时间段互相重叠", async () => {
		const manifest = await manifestOf(children["web-shop"]!);
		assert.equal(manifest.items.find((i: any) => i.memoryId === oldSpec)?.cite, "M1", JSON.stringify(manifest.items.map((i: any) => [i.cite, i.content])));
		assert.ok(manifest.items.some((i: any) => i.layer === "user"));
		assert.ok(manifest.items.some((i: any) => i.layer === "project"));
		const spans = await Promise.all(Object.values(children).map(async (id) => {
			await until("首轮结束", async () => (await bodies(id, "checkpoint.saved")).length > 0);
			return { start: (await bodies(id, "run.started"))[0].at, end: (await bodies(id, "checkpoint.saved"))[0].at };
		}));
		assert.ok(Math.max(...spans.map((s) => s.start)) < Math.min(...spans.map((s) => s.end)), JSON.stringify(spans));
	});

	test("版本冲突的子任务带推荐项来问，回答后续跑", async () => {
		const id = children["web-admin"]!;
		const item = await until("决策进收件箱", async () => (await api("GET", "/inbox")).items.find((i: any) => i.taskId === id && i.category === "decision"));
		const request = (await detail(id)).task.decisionRequests.find((r: any) => r.status === "open");
		assert.equal(request.options.length, 2);
		assert.equal(request.recommended, 0);
		assert.equal(request.timeout.afterMin, 30);
		assert.equal(request.timeout.defaultOption, 0, "L3 且无不可逆副作用：超时按推荐执行");
		await api("POST", `/decisions/${id}/${request.id}/resolve`, { option: 0 });
		assert.ok(item);
	});

	test("机器判据真的运行（含一次失败返工），独立验证看不到执行过程", async () => {
		await inState(parent, "in_review");
		const failed = await bodies(children["web-help"]!, "self_check.failed");
		assert.equal(failed.length, 1, "帮助中心第一次实现不过测试");
		for (const id of Object.values(children)) {
			const { task } = await detail(id);
			assert.equal(task.state, "in_review");
			const results = task.evidence.filter((e: any) => e.kind === "test_result");
			assert.equal(results.at(-1).exitCode, 0);
			assert.equal(results.at(-1).command, "node --test");
			assert.equal(task.verifier.conclusion, "pass");
			assert.equal(task.verifier.independentModel, true);
		}
		const log = await api("GET", `/tasks/${children["web-help"]}/events`);
		const first = log.events.find((e: any) => e.body.type === "evidence.attached").body.evidence;
		assert.equal(first.ok, false);

		const checked = stack.requests().filter((r) => r.kind === "verifier");
		assert.equal(checked.length, 3);
		for (const r of checked) {
			const body = JSON.stringify(r.body);
			assert.ok(body.includes("src/login/login.js"), "验证者看到的是改动");
			for (const leaked of [NOTE_MARK, "登录页接入了新验证码组件", "tna-report", "需要你拿个主意"]) assert.ok(!body.includes(leaked), `验证请求里出现了执行者内容：${leaked}`);
		}
	});

	test("整件事只有一张 R2 聚合审阅卡", async () => {
		const reviews = (await api("GET", "/inbox")).items.filter((i: any) => i.category === "review");
		assert.deepEqual(reviews.map((i: any) => i.taskId), [parent]);
		const { card } = await api("GET", `/tasks/${parent}/card`);
		assert.equal(card.risk, "R2", JSON.stringify(card.riskReasons ?? card));
	});

	test("旧埋点规范标为过期：只有用过它的子任务重跑", async () => {
		const up = await detail(parent);
		assert.equal(up.rollup.interruptsUsed, 1, "子任务里的决策算进父任务的合计");
		assert.deepEqual(up.rollup.decisions.map((d: any) => d.choice), ["加兼容层"]);
		const { citedBy } = await api("GET", `/manifests/${up.task.manifests.at(-1)}`);
		assert.deepEqual(citedBy[oldSpec], [(await detail(children["web-shop"]!)).task.title], "父任务的清单说得出哪个子任务用了它");
		const before = await runs();
		const others = await Promise.all(["web-admin", "web-help"].map(async (r) => (await detail(children[r]!)).task.version));
		const fresh = await api("POST", "/memories", { layer: "org", namespace: "org", content: "埋点规范 v2：登录页提交时打点 login_submit_v2", tags: ["改动"] });
		const out = await api("POST", `/memories/${oldSpec}/stale`, { replacementId: fresh.memory.id });
		assert.equal(out.rerun, true);
		await until("聚合重新进入待审阅", async () => {
			const { task } = await detail(parent);
			return task.state === "in_review" && (await detail(children["web-shop"]!)).task.state === "in_review" && (await runs())["web-shop"]! > before["web-shop"]!;
		});
		const after = await runs();
		assert.equal(after["web-shop"], before["web-shop"]! + 1);
		assert.equal(after["web-admin"], before["web-admin"]);
		assert.equal(after["web-help"], before["web-help"]);
		assert.deepEqual(await Promise.all(["web-admin", "web-help"].map(async (r) => (await detail(children[r]!)).task.version)), others, "其余子任务一个事件都没多");
		assert.ok(!(await manifestOf(children["web-shop"]!)).items.some((i: any) => i.memoryId === oldSpec), "过期条目不再装载");
	});

	test("验收后每个仓库推出 tna/<子任务> 分支，内容就是审过的那棵树", async () => {
		const { card, version } = await api("GET", `/tasks/${parent}/card`);
		const out = await api("POST", `/tasks/${parent}/accept`, { expectedVersion: version, inspected: card.mustInspect, attentionMs: 90_000 });
		assert.equal(out.task.state, "accepted");
		for (const [repo, id] of Object.entries(children)) {
			const task = await until("交付记录", async () => {
				const t = (await detail(id)).task;
				return t.delivery.length > 0 && t;
			});
			assert.equal(task.delivery.length, 1);
			const diffs = task.artifacts.filter((a: any) => a.kind === "diff");
			const source = stack.repos[repo]!;
			assert.equal(git(source, "rev-parse", `refs/heads/tna/${id}`), task.delivery[0].commit);
			assert.equal(git(source, "rev-parse", `tna/${id}^{tree}`), diffs.at(-1).meta.tree, repo);
			assert.equal(git(source, "rev-list", "--count", `main..tna/${id}`), "1");
		}
		assert.match(git(stack.repos["web-shop"]!, "show", `tna/${children["web-shop"]}:src/login/login.js`), /login_submit_v2/);
		assert.equal(git(stack.repos["web-legacy"]!, "branch", "--list", "tna/*"), "", "排除掉的仓库没有分支");
	});

	test("同一类返工连着三次后系统提议默认判据，确认后出现在下一份草案里", async () => {
		const RULE = "登录相关改动必须带灰度开关";
		const ask = "商城登录页把按钮文案改成「安全登录」";
		for (let round = 0; round < 3; round++) {
			const { task: created } = await api("POST", "/messages", { text: ask, project: "account", kind: "task" });
			const draft = (await detail(created.id)).task;
			assert.ok(!draft.draft.contract.criteria.some((c: any) => c.text === RULE));
			await api("POST", `/tasks/${created.id}/confirm`, { expectedVersion: draft.version });
			const first = await inState(created.id, "in_review");
			await api("POST", `/tasks/${created.id}/request-changes`, { expectedVersion: first.version, summary: RULE });
			await until("返工后重新待审", async () => {
				const t = (await detail(created.id)).task;
				return t.state === "in_review" && t.submissions >= 2 && t;
			});
			const { card, version } = await api("GET", `/tasks/${created.id}/card`);
			await api("POST", `/tasks/${created.id}/accept`, { expectedVersion: version, inspected: card.mustInspect });
		}
		const proposal = (await api("GET", "/proposals")).proposals.find((p: any) => p.kind === "default_criterion" && p.status === "open");
		assert.ok(proposal, "应当提议默认验收标准");
		await assert.rejects(api("POST", `/proposals/${proposal.id}/confirm`, undefined, MEMBER), /403/);
		await api("POST", `/proposals/${proposal.id}/confirm`);
		const { task: next } = await api("POST", "/messages", { text: ask, project: "account", kind: "task" });
		const criteria = (await detail(next.id)).task.draft.contract.criteria;
		assert.ok(criteria.some((c: any) => c.text === RULE), JSON.stringify(criteria));
		await api("POST", `/tasks/${next.id}/cancel`, { reason: "只看草案" });
	});

	test("度量与发生过的事对得上", async () => {
		const { tasks } = await api("GET", "/tasks?limit=100");
		const all = await Promise.all(tasks.map(async (t: any) => ({ task: (await detail(t.id)).task, events: await events(t.id) })));
		const flat = all.flatMap((a) => a.events);
		const count = (type: string) => flat.filter((e) => e.body.type === type).length;
		const { items } = await api("GET", "/metrics");
		const metric = (id: string) => items.find((i: any) => i.id === id);

		assert.equal(metric("interrupts_per_task").numerator, count("decision.requested"));
		assert.equal(count("decision.requested"), 1);
		assert.equal(metric("contract_confirm_ms").denominator, flat.filter((e) => e.body.type === "contract.confirmed" && e.actor.kind === "human").length);
		const accepted = all.filter((a) => a.task.state === "accepted");
		assert.equal(accepted.length, 7, "需求、三个子任务、三个小任务");
		// 只有人没要求过返工的两个子任务算一次通过（判据自己打回的不算人的返工）
		assert.equal(metric("first_pass_rate").numerator, 2);
		assert.equal(metric("first_pass_rate").denominator, 7);
		const outcomes = accepted.filter((a) => !a.task.relations.parent);
		assert.equal(metric("cost_per_outcome_usd").denominator, outcomes.length);
		const spent = accepted.reduce((s, a) => s + a.task.usage.costUsd, 0);
		assert.ok(spent > 0);
		assert.ok(Math.abs(metric("cost_per_outcome_usd").numerator - spent) < 1e-9);
		// 费用等于事件里逐次记下的用量之和
		const recorded = flat.filter((e) => e.body.type === "usage.recorded").reduce((s, e) => s + e.body.usage.costUsd, 0);
		assert.ok(Math.abs(recorded - all.reduce((s, a) => s + a.task.usage.costUsd, 0)) < 1e-9);
		const cockpit = await api("GET", "/cockpit");
		assert.equal(cockpit.byState.accepted, 7);
		assert.ok(cockpit.spend.totalUsd >= spent - 1e-9);
	});

	test("离线评测能在运行中的库上回放每一份上下文清单", () => {
		const out = execFileSync(process.execPath, [join(ROOT, "scripts/tna-eval.ts"), join(dir, "tna.sqlite")], { encoding: "utf8", stdio: ["ignore", "pipe", "pipe"] });
		const hit = /记忆编译回放一致（你给的库）：100\.0%（(\d+)\/(\d+)）/.exec(out);
		assert.ok(hit && Number(hit[2]) >= 7, out);
	});
});
