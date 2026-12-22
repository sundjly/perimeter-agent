/** 不接网关、不配 API key：TNA 服务端直接驱动本机 agent，从委派到交付，只经 HTTP 操作。 */
import assert from "node:assert/strict";
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { after, before, describe, test } from "node:test";
import { type Api, apiClient, git } from "../scripts/tna-scenario.ts";
import { AuditLog } from "../src/audit/log.ts";
import { startTna, type TnaRuntime } from "../src/tna/main.ts";
import { parseServerConfig } from "../src/tna/server-config.ts";

const FAKE = join(import.meta.dirname, "fixtures/fake-agent.mjs");
const REPORT = `\`\`\`tna-report\n${JSON.stringify({ status: "done", summary: "加了问候", changeGroups: [{ intent: "问候", summary: "新文件", files: ["hello.txt"] }] })}\n\`\`\``;
const until = async <T>(what: string, probe: () => Promise<T | undefined | false>): Promise<T> => {
	for (let i = 0; i < 400; i++) {
		const value = await probe();
		if (value) return value;
		await new Promise((r) => setTimeout(r, 50));
	}
	throw new Error(`等待超时：${what}`);
};

describe("本机 agent 闭环", { concurrency: false, timeout: 60_000 }, () => {
	let dir: string;
	let source: string;
	let runtime: TnaRuntime;
	let api: Api;
	let count = 0;

	before(async () => {
		dir = mkdtempSync(join(tmpdir(), "tna-agents-loop-"));
		source = join(dir, "repo");
		mkdirSync(source);
		git(dir, "init", "-q", "-b", "main", source);
		writeFileSync(join(source, "a.txt"), "one\n");
		git(source, "add", "-A");
		git(source, "commit", "-qm", "init");
		const agent = (id: string, steps: object[], extra: object = {}) => ({ id, kind: "codex", command: process.execPath, args: [FAKE], env: { FAKE_STEPS: JSON.stringify(steps) }, ...extra });
		const work = [{ write: "hello.txt", content: "hi\n" }, { say: REPORT }];
		runtime = await startTna(parseServerConfig({
			server: { port: 0 }, db: "tna.sqlite", auth: { mode: "demo", tokenEnv: "T", tenant: "local" },
			agents: {
				workspaceRoot: "ws",
				list: [
					agent("writer", work, { name: "Writer", model: "m1", prices: { inputPerMTok: 1, outputPerMTok: 1 } }),
					agent("broken", [{ exit: 3 }]),
					agent("checker", [{ say: '{"conclusion":"pass","findings":[]}' }]),
				],
			},
			models: { verifier: { different: [{ agent: "checker" }] } },
			tenants: [{
				id: "local",
				projects: [{
					id: "app", owners: ["ann"], taskTypes: ["feature"], maxAutonomy: "L3",
					repos: [{ id: "app", source: "repo", checks: [{ id: "test", label: "测试通过", command: "git status" }] }],
					defaults: { budget: { timeMin: 30, costUsd: 5, interrupts: 5 }, autonomy: "L3" },
				}],
			}],
		}, { T: "local-token" }, dir));
		api = apiClient(runtime.url, "local-token", "ann");
	});
	after(async () => {
		await runtime?.close();
		rmSync(dir, { recursive: true, force: true });
	});

	const task = async (id: string): Promise<any> => (await api("GET", `/tasks/${id}`)).task;
	const inState = (id: string, state: string) => until(state, async () => { const t = await task(id); return t.state === state && t; });
	const delegate = async (confirm: object): Promise<string> => {
		const sent = await api("POST", "/messages", { text: `加一个问候文件 hello.txt（第 ${++count} 份）`, project: "app", kind: "task" });
		// 三次说的话差不多，会被认成同一件事：明确要新任务
		const { task: created } = sent.action === "created" ? sent : await api("POST", `/messages/${sent.messageId}/reassign`, { newTask: true });
		await inState(created.id, "clarifying");
		await api("POST", `/tasks/${created.id}/confirm`, { expectedVersion: (await task(created.id)).version, ...confirm });
		return created.id;
	};

	test("界面拿得到可选的 agent", async () => {
		assert.deepEqual((await api("GET", "/me")).agents, [
			{ id: "writer", name: "Writer", model: "m1", default: true }, { id: "broken", name: "broken", default: false }, { id: "checker", name: "checker", default: false },
		]);
	});

	test("L1 逐步批准 → 自检 → 由另一个 agent 独立验证 → 验收后推出分支", async () => {
		const id = await delegate({ autonomy: "L1" });
		const request = await until("写文件前来问人", async () => (await task(id)).decisionRequests.find((r: any) => r.status === "open"));
		assert.match(JSON.stringify(request), /hello\.txt/);
		await api("POST", `/decisions/${id}/${request.id}/resolve`, { option: 0 });
		const ready = await inState(id, "in_review");
		assert.equal(ready.ownership.executor, "agent:writer/m1");
		assert.equal(ready.verifier.conclusion, "pass");
		assert.equal(ready.verifier.model, "checker");
		assert.equal(ready.verifier.independentModel, true);
		assert.ok(ready.usage.outputTokens > 0);
		const { card, version } = await api("GET", `/tasks/${id}/card`);
		await api("POST", `/tasks/${id}/accept`, { expectedVersion: version, inspected: card.mustInspect, attentionMs: 1000 });
		await until("交付", async () => (await task(id)).delivery.length > 0);
		assert.equal(git(source, "show", `tna/${id}:hello.txt`), "hi");
		assert.equal(readFileSync(join(source, "a.txt"), "utf8"), "one\n");
	});

	test("agent 失败后换一个接着做", async () => {
		const id = await delegate({ executor: { agent: "broken" } });
		const failed = await inState(id, "failed");
		assert.equal(failed.ownership.executor, "agent:broken");
		await api("POST", `/tasks/${id}/executor`, { executor: { agent: "writer" }, reason: "它启动不了" });
		await api("POST", `/tasks/${id}/retry`, { reason: "换了 agent" });
		assert.equal((await inState(id, "in_review")).ownership.executor, "agent:writer");
	});

	test("不认识的 agent 说清楚地拒绝", async () => {
		await assert.rejects(delegate({ executor: { agent: "nope" } }), /没有配置这个 agent|400/);
	});

	test("每一次裁决都进了可校验的审计链", async () => {
		await runtime.close();
		const file = join(dir, "agent-audit.jsonl");
		const checked = await AuditLog.verify(file);
		assert.ok(checked.ok, JSON.stringify(checked));
		const log = readFileSync(file, "utf8");
		assert.match(log, /approval\.decision/);
		assert.match(log, /"approver":"ann"/);
	});
});
