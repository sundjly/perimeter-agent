/** 网关空闲回收会话之后：返工、验收照常，工作区内容还在；等审批的运行不被回收。 */
import assert from "node:assert/strict";
import { existsSync, mkdtempSync, readdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { after, before, describe, test } from "node:test";
import { startTna, type TnaRuntime } from "../src/tna/main.ts";
import { loadServerConfig } from "../src/tna/server-config.ts";
import { type Api, apiClient, git, type Stack, startStack, tnaConfig } from "../scripts/tna-scenario.ts";

const IDLE_MS = 1500;

async function until<T>(what: string, probe: () => Promise<T | undefined | false> | T | undefined | false, timeoutMs = 20_000): Promise<T> {
	const deadline = Date.now() + timeoutMs;
	for (;;) {
		const value = await probe();
		if (value) return value;
		if (Date.now() > deadline) throw new Error(`等待超时：${what}`);
		await new Promise((r) => setTimeout(r, 50));
	}
}

describe("网关空闲回收", { concurrency: false, timeout: 60_000 }, () => {
	let dir: string;
	let stack: Stack;
	let runtime: TnaRuntime;
	let api: Api;

	before(async () => {
		dir = mkdtempSync(join(tmpdir(), "tna-e2e-idle-"));
		stack = await startStack(dir, { idleTimeoutMs: IDLE_MS, approvalTimeoutMs: 60_000 });
		const { config, env } = tnaConfig(stack, { token: "idle-token" });
		// 停滞判定也压短：等人批复的时间不能被它算进去
		(config.gateway as { stallTimeoutMs: number }).stallTimeoutMs = 2000;
		writeFileSync(join(dir, "tna.json"), JSON.stringify(config));
		runtime = await startTna(loadServerConfig(join(dir, "tna.json"), env));
		api = apiClient(runtime.url, "idle-token");
	});
	after(async () => {
		await runtime?.close();
		await stack?.close();
		rmSync(dir, { recursive: true, force: true });
	});

	const detail = async (id: string) => (await api("GET", `/tasks/${id}`)).task;
	const events = async (id: string): Promise<any[]> => (await api("GET", `/tasks/${id}/events`)).events;
	const inState = (id: string, state: string, more: (t: any) => boolean = () => true) => until(`进入 ${state}`, async () => {
		const task = await detail(id);
		if (task.state === "failed") throw new Error(`任务失败：${JSON.stringify((await events(id)).filter((e) => e.body.type === "task.failed").map((e) => e.body.reason))}`);
		return task.state === state && more(task) && task;
	});
	const reaped = () => until("会话被回收", () => stack.sessionCount() === 0, 10_000);
	const workspaces = () => readdirSync(stack.workspaceRoot).filter((n) => n.startsWith("tna-"));
	const file = (path: string) => workspaces().map((w) => join(stack.workspaceRoot, w, path)).find((p) => existsSync(p));
	async function delegate(goal: string): Promise<string> {
		const out = await api("POST", "/messages", { text: goal, project: "account", kind: "task" });
		const task = out.action === "created" ? out.task : (await api("POST", `/messages/${out.messageId}/reassign`, { newTask: true })).task;
		await api("POST", `/tasks/${task.id}/confirm`, { expectedVersion: (await detail(task.id)).version });
		return task.id;
	}

	test("回收后要求修改：在同一工作区、带着原会话接着做", async () => {
		const id = await delegate("商城登录页按钮文案改成「安全登录」");
		const first = await inState(id, "in_review");
		await reaped();
		assert.ok(file("src/login/copy.js"), "回收不删工作区");
		await api("POST", `/tasks/${id}/request-changes`, { expectedVersion: first.version, summary: "顺手记一下改动" });
		const second = await inState(id, "in_review", (t) => t.submissions >= 2);
		assert.match(readFileSync(file("src/login/copy.js")!, "utf8"), /安全登录/);
		assert.ok(second.changeGroups.some((g: any) => g.files.includes("src/login/copy.js")), "上一轮的改动仍在结果里");
		assert.ok(second.changeGroups.some((g: any) => g.files.includes("CHANGES.md")));
		const rework = stack.requests().filter((r) => r.kind === "agent" && r.user.includes("审阅要求修改"));
		assert.ok(JSON.stringify(rework[0]!.body.messages).includes("改了登录按钮文案"), "会话历史没有丢");

		await reaped();
		const { card, version } = await api("GET", `/tasks/${id}/card`);
		await api("POST", `/tasks/${id}/accept`, { expectedVersion: version, inspected: card.mustInspect });
		await inState(id, "accepted", (t) => t.delivery.length === 1);
		const source = stack.repos["web-shop"]!;
		assert.match(git(source, "show", `tna/${id}:src/login/copy.js`), /安全登录/);
		assert.match(git(source, "show", `tna/${id}:CHANGES.md`), /按审阅意见调整/);
		await until("工作区与会话释放", () => workspaces().length === 0 && stack.sessionCount() === 0, 10_000);
	});

	test("等审批超过空闲时限与停滞时限：运行不被回收，批复后完成", async () => {
		const id = await delegate("帮助中心依赖版本升级");
		const request = await until("审批请求", async () => (await detail(id)).decisionRequests.find((r: any) => r.status === "open"));
		await new Promise((r) => setTimeout(r, IDLE_MS * 4));
		assert.equal(stack.sessionCount(), 1, "等审批的会话不算空闲");
		assert.equal((await detail(id)).state, "waiting");
		await api("POST", `/decisions/${id}/${request.id}/resolve`, { option: 0 });
		await inState(id, "in_review");
		assert.match(readFileSync(file("package.json")!, "utf8"), /2\.0\.0/);
		const list = await events(id);
		assert.equal(list.filter((e) => e.body.type === "run.started").length, 1);
		await reaped();
	});
});
