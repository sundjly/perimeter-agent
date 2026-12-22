/**
 * 真实 kill -9：TNA 是一个跑 src/tna/main.ts 的子进程，网关是一个跑 src/gateway/server.ts 的子进程，
 * 按 docs/tna/README.md 的设置接线。分别在运行中、等网关审批、验证中、交付推送后未记账时杀掉 TNA，
 * 再在运行中杀掉网关。
 */
import assert from "node:assert/strict";
import { type ChildProcess, spawn } from "node:child_process";
import { chmodSync, existsSync, mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { createServer } from "node:net";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { after, before, describe, test } from "node:test";
import { type Api, apiClient, EXECUTOR_MODEL, git, ROOT, type Stack, startStack, tnaConfig } from "../scripts/tna-scenario.ts";

async function until<T>(what: string, probe: () => Promise<T | undefined | false> | T | undefined | false, timeoutMs = 20_000): Promise<T> {
	const deadline = Date.now() + timeoutMs;
	for (;;) {
		const value = await probe();
		if (value) return value;
		if (Date.now() > deadline) throw new Error(`等待超时：${what}`);
		await new Promise((r) => setTimeout(r, 30));
	}
}

interface Proc { child: ChildProcess; url: string; output(): string; kill9(): Promise<void> }

/** 起子进程并等它打印监听地址 */
async function launch(args: string[], env: Record<string, string>, ready: RegExp, track: Set<ChildProcess>): Promise<Proc> {
	const child = spawn(process.execPath, args, { cwd: ROOT, env: { PATH: process.env.PATH!, HOME: process.env.HOME ?? tmpdir(), ...env }, stdio: ["ignore", "pipe", "pipe"] });
	track.add(child);
	let text = "";
	child.stdout!.on("data", (d) => (text += d));
	child.stderr!.on("data", (d) => (text += d));
	const exited = new Promise<void>((r) => child.once("exit", () => r()));
	const url = await until(`子进程就绪：${args[0]}`, () => {
		if (child.exitCode !== null) throw new Error(`子进程启动失败：${text}`);
		return ready.exec(text)?.[1];
	}, 10_000);
	return { child, url, output: () => text, kill9: async () => { child.kill("SIGKILL"); await exited; } };
}

const freePort = () => new Promise<number>((done) => {
	const server = createServer();
	server.listen(0, "127.0.0.1", () => {
		const { port } = server.address() as { port: number };
		server.close(() => done(port));
	});
});

describe("kill -9 与恢复", { concurrency: false, timeout: 90_000 }, () => {
	let dir: string;
	let stack: Stack;
	let gateway: Proc;
	let gatewayPort: number;
	let tna: Proc;
	let api: Api;
	const processes = new Set<ChildProcess>();

	const startGateway = () => launch(["src/gateway/server.ts"], {
		PERIMETER_MODE: "demo", PERIMETER_TOKEN: stack.gatewayToken, PORT: String(gatewayPort),
		PERIMETER_WORKSPACES: stack.workspaceRoot, PERIMETER_AUDIT_FILE: join(dir, "audit.jsonl"),
		PERIMETER_MODEL_GATEWAY_URL: stack.modelUrl, PERIMETER_MODEL_PROXY_TOKEN: stack.modelToken, PERIMETER_MODEL: EXECUTOR_MODEL,
	}, /(http:\/\/127\.0\.0\.1:\d+)\//, processes);

	const startServer = async () => {
		tna = await launch(["src/tna/main.ts", join(dir, "tna.json")], env, /TNA 已启动：(\S+)/, processes);
		api = apiClient(tna.url, "crash-token");
	};
	let env: Record<string, string>;

	before(async () => {
		dir = mkdtempSync(join(tmpdir(), "tna-e2e-crash-"));
		stack = await startStack(dir, { delayMs: 1200, noGateway: true });
		gatewayPort = await freePort();
		gateway = await startGateway();
		const built = tnaConfig({ ...stack, gatewayUrl: gateway.url }, { token: "crash-token" });
		// 交付中途被杀会留下 git 临时目录：让它落在本测试的目录里一起删掉
		mkdirSync(join(dir, "tmp"));
		env = { ...built.env, TMPDIR: join(dir, "tmp") };
		writeFileSync(join(dir, "tna.json"), JSON.stringify(built.config));
		await startServer();
	});
	after(async () => {
		for (const child of processes) child.kill("SIGKILL");
		await stack?.close();
		rmSync(dir, { recursive: true, force: true });
	});

	const detail = async (id: string) => (await api("GET", `/tasks/${id}`)).task;
	const events = async (id: string): Promise<any[]> => (await api("GET", `/tasks/${id}/events`)).events;
	const count = (list: any[], type: string) => list.filter((e) => e.body.type === type).length;
	/** 本任务的模型请求（按目标原文认领） */
	const calls = (kind: string, goal: string) => stack.requests().filter((r) => r.kind === kind && JSON.stringify(r.body).includes(goal));

	async function delegate(goal: string): Promise<string> {
		let out = await api("POST", "/messages", { text: goal, project: "account", kind: "task" });
		// 措辞相近的话会被归到进行中的任务上：照人的做法改成新任务
		if (out.action !== "created") out = await api("POST", `/messages/${out.messageId}/reassign`, { newTask: true });
		const { task } = out;
		await api("POST", `/tasks/${task.id}/confirm`, { expectedVersion: (await detail(task.id)).version });
		return task.id;
	}
	const inState = (id: string, state: string) => until(`进入 ${state}`, async () => {
		const task = await detail(id);
		if (task.state === "failed") throw new Error(`任务失败：${JSON.stringify((await events(id)).filter((e) => e.body.type === "task.failed").map((e) => e.body.reason))}`);
		return task.state === state && task;
	});

	/** 事件无缺号；用量恰好是每次模型回复记一次 */
	async function intact(id: string, goal: string, modelCalls: number) {
		const list = await events(id);
		assert.deepEqual(list.map((e) => e.seq), list.map((_, i) => i + 1), "事件序号连续");
		assert.equal(calls("agent", goal).length, modelCalls, "模型没有被要求重新生成");
		const records = list.filter((e) => e.body.type === "usage.recorded");
		const tokens = (of: any[]) => of.reduce((s, e) => s + e.body.usage.inputTokens, 0);
		// mock 每次回复 100 个输入 token：执行的用量带 runId，起草与验证的不带
		assert.equal(tokens(records.filter((e) => e.body.runId)), 100 * modelCalls, "执行用量既没漏记也没重复记");
		assert.ok(tokens(records.filter((e) => !e.body.runId)) <= 100 * (calls("drafter", goal).length + 1), "起草与验证的用量不重复记");
		assert.equal((await detail(id)).usage.inputTokens, tokens(records));
		assert.equal(count(list, "review.ready"), 1);
		assert.equal(count(list, "work.submitted"), 1);
		return list;
	}

	test("运行中被杀：重启后接回同一次运行", async () => {
		const goal = "商城登录页按钮文案改成「安全登录」";
		const id = await delegate(goal);
		await until("模型已收到请求", () => calls("agent", goal).length === 1);
		await tna.kill9();
		await startServer();
		await inState(id, "in_review");
		const list = await intact(id, goal, 2);
		assert.equal(count(list, "run.started"), 1);
	});

	test("等网关审批时被杀：重启后同一审批仍可批复", async () => {
		const goal = "帮助中心依赖版本升级";
		const id = await delegate(goal);
		const request = await until("审批请求", async () => (await detail(id)).decisionRequests.find((r: any) => r.kind === "step_approval" && r.status === "open"));
		await tna.kill9();
		await startServer();
		await until("重启后仍在等人", async () => (await detail(id)).state === "waiting");
		await api("POST", `/decisions/${id}/${request.id}/resolve`, { option: 0 });
		await inState(id, "in_review");
		const list = await intact(id, goal, 2);
		assert.equal(count(list, "run.started"), 1);
		assert.equal(count(list, "decision.requested"), 1, "同一个审批没有登记两次");
	});

	test("验证中被杀：验证整段重做，不重跑执行", async () => {
		const goal = "管理台登录页按钮文案改成「安全登录」";
		const id = await delegate(goal);
		await until("验证请求发出", () => calls("verifier", goal).length === 1);
		assert.equal((await detail(id)).state, "verifying");
		await tna.kill9();
		await startServer();
		await inState(id, "in_review");
		const list = await intact(id, goal, 2);
		assert.equal(calls("verifier", goal).length, 2, "验证没有副作用，从头再做一次");
		assert.equal(count(list, "verifier.reported"), 1);
		assert.equal(count(list, "evidence.attached"), 1);
	});

	test("推送之后、记账之前被杀：恰好一个交付提交", async () => {
		const goal = "旧版活动页登录页按钮文案改成「安全登录」";
		const id = await delegate(goal);
		await inState(id, "in_review");
		const source = stack.repos["web-legacy"]!;
		const marker = join(dir, "pushed");
		// 引用更新之后、git push 返回之前：正好是「已推送未记账」
		const hook = join(source, ".git/hooks/post-receive");
		writeFileSync(hook, `#!/bin/sh\necho x >> ${marker}\nkill -9 ${tna.child.pid}\n`);
		chmodSync(hook, 0o755);
		const { card, version } = await api("GET", `/tasks/${id}/card`);
		const dead = new Promise((r) => tna.child.once("exit", r));
		await api("POST", `/tasks/${id}/accept`, { expectedVersion: version, inspected: card.mustInspect }).catch(() => {});
		await dead;
		assert.ok(existsSync(marker), "推送确实发生过");
		const pushed = git(source, "rev-parse", `refs/heads/tna/${id}`);
		await startServer();
		const task = await until("补记交付", async () => {
			const t = await detail(id);
			return t.delivery.length > 0 && t;
		});
		assert.equal(task.state, "accepted");
		assert.equal(task.delivery.length, 1);
		assert.equal(task.delivery[0].commit, pushed);
		assert.equal(git(source, "rev-parse", `refs/heads/tna/${id}`), pushed);
		assert.equal(git(source, "rev-list", "--count", `main..tna/${id}`), "1");
		assert.equal(git(source, "for-each-ref", "--format=%(refname)", "refs/heads/tna").split("\n").length, 1);
		const list = await intact(id, goal, 2);
		for (const type of ["task.accepted", "effect.intended", "effect.settled", "delivery.recorded"]) assert.equal(count(list, type), 1, type);
		assert.equal(git(source, "log", "--format=%s", "-1", `tna/${id}`).startsWith("tna: "), true);
		assert.equal((await api("GET", "/inbox")).items.filter((i: any) => i.taskId === id).length, 0);
	});

	// 这条路径此前没人跑过：网关的 durable 层对中断中的模型调用是重发请求
	test("运行中网关被杀：网关重启后任务继续到待审阅", async () => {
		const goal = "帮助中心登录页按钮文案改成「安全登录」";
		const id = await delegate(goal);
		await until("模型已收到请求", () => calls("agent", goal).length === 1);
		await gateway.kill9();
		gateway = await startGateway();
		await inState(id, "in_review");
		const list = await events(id);
		const runs = count(list, "run.started");
		const requests = calls("agent", goal).length;
		const used = list.filter((e) => e.body.type === "usage.recorded" && e.body.runId).reduce((s, e) => s + e.body.usage.inputTokens, 0);
		console.log(`# 网关重启：run.started ${runs} 次，执行模型请求 ${requests} 次，记录输入 token ${used}`);
		assert.equal(count(list, "work.submitted"), 1);
		assert.equal(count(list, "task.failed"), 0);
		assert.ok(used <= 100 * requests, "用量不能多记");
	});
});
