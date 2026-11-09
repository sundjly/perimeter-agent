import { spawn, type ChildProcess } from "node:child_process";
import assert from "node:assert/strict";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, writeFileSync, chmodSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { after, test } from "node:test";
import { fileURLToPath } from "node:url";
import { WebSocket } from "ws";
import { AuditLog } from "../src/audit/log.ts";
import { LocalBackend, type ExecutionBackend, type LaunchContext } from "../src/gateway/execution-backend.ts";
import { Gateway } from "../src/gateway/server.ts";
import type { ClientEvent } from "../src/protocol/types.ts";

/**
 * W16-r1：`session.end`（会话显式终止）的协议面回归。
 *
 * 效果链：停止执行 → Session.stop({releaseWorkspace:true}) → 释放 workspace PVC →
 * durable 标记终止（之后 attach 一律拒绝，含网关重启后），owner 专属、幂等。
 * 用真实 Gateway（demo 模式 + WS）驱动产品路径；releaseWorkspace 用记录型后端观测，
 * 空闲回收与网关 drain 同款「只删 Pod 保留 PVC」语义也在这里钉死。
 */

const REPO = fileURLToPath(new URL("..", import.meta.url));
const MOCK = join(REPO, "tests/fixtures/mock-model.mjs");
const TOKEN = "session-end-test-token";
const OWNER = "owner@local";
const EDITOR = "editor@local";

const cleanups: (() => Promise<void> | void)[] = [];
after(async () => {
	for (const c of cleanups.reverse()) await c();
});

/** releaseWorkspace/cleanup 记录型后端：launch 委托真实 LocalBackend（会话要能真正起来） */
function recordingBackend(piEnv: NodeJS.ProcessEnv): {
	backend: ExecutionBackend;
	released: () => string[];
	cleaned: () => string[];
	setReleaseGate: (on: boolean) => void;
	setReleaseFail: (on: boolean) => void;
	setCleanupGate: (on: boolean) => void;
} {
	const released: string[] = [];
	const cleaned: string[] = [];
	const local = new LocalBackend(piEnv);
	// 可控暂停/失败注入（W16-r3）：释放挂起=终止窗口；释放失败=重试路径；cleanup 挂起=
	// 意图写失败分支的停执行窗口 —— 都是确定性卡位，不靠 sleep 碰时序
	let releaseGateOn = false;
	let releaseFail = false;
	let pendingRelease: (() => void)[] = [];
	let cleanupGateOn = false;
	let pendingCleanup: (() => void)[] = [];
	const backend: ExecutionBackend = {
		kind: "local",
		launch: (ctx: LaunchContext) => local.launch(ctx),
		cleanup: (id: string) => {
			cleaned.push(id);
			return cleanupGateOn ? new Promise<void>((r) => pendingCleanup.push(r)) : Promise.resolve();
		},
		releaseWorkspace: (id: string) => {
			released.push(id);
			if (releaseFail) return Promise.reject(new Error("fake release failure"));
			return releaseGateOn ? new Promise<void>((r) => pendingRelease.push(r)) : Promise.resolve();
		},
	};
	return {
		backend,
		released: () => released,
		cleaned: () => cleaned,
		setReleaseGate: (on: boolean) => {
			releaseGateOn = on;
			if (!on) { const flush = pendingRelease; pendingRelease = []; for (const r of flush) r(); }
		},
		setReleaseFail: (on: boolean) => { releaseFail = on; },
		setCleanupGate: (on: boolean) => {
			cleanupGateOn = on;
			if (!on) { const flush = pendingCleanup; pendingCleanup = []; for (const r of flush) r(); }
		},
	};
}



interface Env {
	url: string;
	gateway: Gateway;
	stateRoot: string;
	released: () => string[];
	cleaned: () => string[];
	setReleaseGate: (on: boolean) => void;
	setReleaseFail: (on: boolean) => void;
	setCleanupGate: (on: boolean) => void;
	auditFile: string;
}

async function startGateway(extra: Partial<ConstructorParameters<typeof Gateway>[0]> = {}, mockScript: unknown[] = [{ text: "ok" }]): Promise<Env> {
	const mock: ChildProcess = spawn(process.execPath, [MOCK, "0", JSON.stringify(mockScript)], {
		stdio: ["ignore", "pipe", "inherit"],
	});
	cleanups.push(() => void mock.kill());
	const mockPort: number = await new Promise((r) => mock.stdout?.once("data", (d) => r(JSON.parse(d.toString()).port)));

	const home = mkdtempSync(join(tmpdir(), "pihome-"));
	mkdirSync(join(home, ".pi", "agent"), { recursive: true });
	writeFileSync(
		join(home, ".pi", "agent", "models.json"),
		JSON.stringify({
			providers: {
				mock: {
					baseUrl: `http://127.0.0.1:${mockPort}/v1`,
					api: "openai-completions",
					apiKey: "dummy",
					compat: { supportsDeveloperRole: false, supportsReasoningEffort: false },
					models: [{ id: "mock-model" }],
				},
			},
		}),
	);

	const dir = mkdtempSync(join(tmpdir(), "session-end-"));
	// extra 可覆盖 stateRoot/auditFile（重启流形测试复用上一实例的 state）—— 返回值必须
	// 与 gateway 实际用的路径一致，否则测试会读错目录
	const stateRoot = (extra.stateRoot as string | undefined) ?? join(dir, "state");
	const auditFile = (extra.auditFile as string | undefined) ?? join(dir, "audit.jsonl");
	const piEnv = { PATH: process.env.PATH ?? "", HOME: home };
	const { backend, released, cleaned, setReleaseGate, setReleaseFail, setCleanupGate } = recordingBackend(piEnv);
	const gateway = new Gateway({
		mode: "demo",
		port: 0,
		host: "127.0.0.1",
		token: TOKEN,
		policyFile: join(REPO, "config/policy.yaml"),
		auditFile,
		workspaceRoot: join(dir, "workspaces"),
		stateRoot,
		webRoot: join(REPO, "web"),
		model: { baseUrl: `http://127.0.0.1:${mockPort}/v1`, token: "dummy", model: "mock-model" },
		backend,
		...extra,
	});
	cleanups.push(() => gateway.close());
	const port = await gateway.listen();
	return { url: `http://127.0.0.1:${port}`, gateway, stateRoot, released, cleaned, setReleaseGate, setReleaseFail, setCleanupGate, auditFile };
}

interface Client {
	ws: WebSocket;
	events: ClientEvent[];
	controls: { control?: string; message?: string }[];
	closeCode: Promise<number | undefined>;
	closeReason: Promise<string>;
	waitFor: (pred: () => boolean, ms?: number) => Promise<void>;
	waitCommandError: (re: RegExp, ms?: number) => Promise<string>;
	send: (cmd: unknown) => void;
	close: () => void;
}

async function connect(env: Env, query = ""): Promise<Client> {
	const ws = new WebSocket(`${env.url.replace("http", "ws")}/?token=${TOKEN}${query}`);
	const events: ClientEvent[] = [];
	const controls: { control?: string; message?: string }[] = [];
	let resolveClose: (code: number | undefined) => void;
	const closeCode = new Promise<number | undefined>((r) => { resolveClose = r; });
	let resolveCloseReason: (reason: string) => void;
	const closeReason = new Promise<string>((r) => { resolveCloseReason = r; });
	ws.on("close", (code, reason) => { resolveClose(code); resolveCloseReason(String(reason)); });
	ws.on("message", (raw) => {
		const msg = JSON.parse(String(raw));
		if (msg.type === "control") controls.push(msg);
		else if (msg.event) events.push(msg.event);
	});
	await new Promise((r, j) => {
		ws.once("open", r);
		ws.once("error", j);
	});
	cleanups.push(() => void ws.close());
	const waitFor = async (pred: () => boolean, ms = 20_000): Promise<void> => {
		const deadline = Date.now() + ms;
		while (!pred()) {
			if (Date.now() > deadline) throw new Error(`waitFor 超时；已收到 ${[...events.map((e) => e.type), ...controls.map((c) => c.control ?? "")].join(",")}`);
			await new Promise((r) => setTimeout(r, 20));
		}
	};
	return {
		ws, events, controls, closeCode, closeReason, waitFor,
		// 网关的命令拒绝走 sendError（event 面 error，code=command_failed），不是 control 帧
		waitCommandError: async (re: RegExp, ms = 5_000) => {
			const deadline = Date.now() + ms;
			for (;;) {
				const hit = events.find((e) => e.type === "error" && re.test((e as { message: string }).message));
				if (hit) return (hit as { message: string }).message;
				if (Date.now() > deadline) throw new Error(`未等到匹配 ${re} 的命令拒绝；events=${events.map((e) => e.type).join(",")}`);
				await new Promise((r) => setTimeout(r, 20));
			}
		},
		send: (cmd) => ws.send(JSON.stringify(cmd)),
		close: () => ws.close(),
	};
}

async function auditEntries(file: string): Promise<import("../src/audit/log.ts").AuditEntry[]> {
	const out: import("../src/audit/log.ts").AuditEntry[] = [];
	for await (const e of AuditLog.replay(file)) out.push(e);
	return out;
}

test("owner 发 session.end：停止执行 + 释放 workspace PVC + durable 标记终止 + 连接关闭（4003）", async () => {
	const sid = "end-owner-1";
	const env = await startGateway();
	const c = await connect(env, `&actor=${OWNER}&session=${sid}`);
	await c.waitFor(() => c.events.some((e) => e.type === "session.ready"));
	assert.equal(env.gateway.sessionCount, 1);

	c.send({ type: "session.end" });
	assert.equal(await c.closeCode, 4003, "终止后该会话的全部连接以 4003 关闭");
	assert.deepEqual(env.released(), [sid], "owner 显式终止必须释放工作区 PVC（恰好一次）");
	assert.equal(env.gateway.sessionCount, 0, "会话从表里摘除（不占 maxSessions）");
	assert.ok(existsSync(join(env.stateRoot, "sessions", sid, "terminated.json")), "durable 终止标记必须在案（重启后 attach 也拒绝）");

	const entries = await auditEntries(env.auditFile);
	const end = entries.find((e) => e.kind === "session.end" && /显式终止/.test(e.summary));
	assert.ok(end, "审计必须含显式终止条目（与空闲回收可分辨）");

	// 幂等/终止语义：同会话再 attach 一律拒绝（4003；durable 标记在案）
	const again = await connect(env, `&actor=${OWNER}&session=${sid}`);
	assert.equal(await again.closeCode, 4003, "已终止会话的 attach 必须被拒");
	assert.deepEqual(env.released(), [sid], "拒绝路径不产生第二次释放");
});

test("editor 发 session.end：固定拒绝，会话与工作区不动（owner 专属）", async () => {
	const sid = "end-editor-1";
	const env = await startGateway();
	const owner = await connect(env, `&actor=${OWNER}&session=${sid}`);
	await owner.waitFor(() => owner.events.some((e) => e.type === "session.ready"));
	owner.send({ type: "share", actor: EDITOR, role: "editor" });

	const editor = await connect(env, `&actor=${EDITOR}&session=${sid}`);
	await editor.waitFor(() => editor.events.some((e) => e.type === "session.snapshot"));
	editor.send({ type: "session.end" });
	await editor.waitCommandError(/无权终止会话：只有 owner 可显式终止/);
	await new Promise((r) => setTimeout(r, 300));
	assert.deepEqual(env.released(), [], "非 owner 终止不得释放工作区");
	assert.equal(env.gateway.sessionCount, 1, "会话必须仍然在案（未终止）");

	// viewer 同拒（更弱角色自然被 role 门挡下）
	owner.send({ type: "share", actor: "viewer@local", role: "viewer" });
	const viewer = await connect(env, "&actor=viewer@local&session=end-editor-1");
	await viewer.waitFor(() => viewer.events.some((e) => e.type === "session.snapshot"));
	viewer.send({ type: "session.end" });
	await viewer.waitCommandError(/无权执行命令/);
	owner.close();
});

test("空闲回收不释放 workspace PVC（网关级：只删 Pod 保留卷，durable 会话可再 attach 复用）", async () => {
	const sid = "end-idle-1";
	const env = await startGateway({ idleTimeoutMs: 1_000 });
	const c = await connect(env, `&actor=${OWNER}&session=${sid}`);
	await c.waitFor(() => c.events.some((e) => e.type === "session.ready"));
	const deadline = Date.now() + 10_000;
	while (env.gateway.sessionCount > 0 && Date.now() < deadline) await new Promise((r) => setTimeout(r, 100));
	assert.equal(env.gateway.sessionCount, 0, "空闲会话被回收");
	await new Promise((r) => setTimeout(r, 200));
	assert.deepEqual(env.released(), [], "空闲回收绝不释放工作区 PVC（attach 时复用）");
	const entries = await auditEntries(env.auditFile);
	assert.ok(entries.some((e) => e.kind === "session.end" && /空闲 .* 被网关回收/.test(e.summary)), "空闲回收审计口径不变");
});

test("网关 drain/close 不释放 workspace PVC（升级路径保留卷）", async () => {
	const sid = "end-drain-1";
	const env = await startGateway();
	const c = await connect(env, `&actor=${OWNER}&session=${sid}`);
	await c.waitFor(() => c.events.some((e) => e.type === "session.ready"));
	await env.gateway.close();
	assert.deepEqual(env.released(), [], "网关关停（drain）绝不释放工作区 PVC");
});

// ── W16-r2：终止竞态与终止持久性（round-2 P1×2）────────────────────────────

function terminationMarker(sid: string, state: "terminating" | "terminated", stateRoot: string): void {
	mkdirSync(join(stateRoot, "sessions", sid), { recursive: true });
	writeFileSync(join(stateRoot, "sessions", sid, "terminated.json"), JSON.stringify({ sessionId: sid, state, terminatedBy: "test", terminatedAt: new Date().toISOString() }), { mode: 0o600 });
}

function markerState(sid: string, stateRoot: string): string {
	return (JSON.parse(readFileSync(join(stateRoot, "sessions", sid, "terminated.json"), "utf8")) as { state?: string }).state ?? "terminated";
}

const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));

test("终止闸：清理窗口内同 ID attach 被拒且不建第二实例；重复 end 幂等；放行后收尾完成", { timeout: 60_000 }, async () => {
	const sid = "end-gate-1";
	const env = await startGateway();
	const c = await connect(env, `&actor=${OWNER}&session=${sid}`);
	await c.waitFor(() => c.events.some((e) => e.type === "session.ready"));
	env.setReleaseGate(true); // 释放挂起：终止进入清理窗口
	c.send({ type: "session.end" });
	const gateDeadline = Date.now() + 5_000;
	while (env.released().length === 0 && Date.now() < gateDeadline) await sleep(20);
	assert.deepEqual(env.released(), [sid], "释放已被调用（现挂起在 gate）");
	assert.equal(env.gateway.sessionCount, 0, "会话已摘表（闸建立后不占 maxSessions）");

	// 清理窗口内：同 ID attach 命中终止闸 → 4003，且不创建第二实例
	const b = await connect(env, `&actor=${OWNER}&session=${sid}`);
	assert.equal(await b.closeCode, 4003, "终止中的会话 attach 必须被闸拒绝（不可重接）");
	await sleep(200);
	assert.equal(env.gateway.sessionCount, 0, "窗口内不得建立第二实例");

	// 清理窗口内：同连接重复 end → 幂等（无错误、无第二次释放）
	const errorsBefore = c.events.filter((e) => e.type === "error").length;
	c.send({ type: "session.end" });
	await sleep(300);
	assert.equal(c.events.filter((e) => e.type === "error").length, errorsBefore, "重复 end 在终止中必须幂等（无错误事件）");
	assert.deepEqual(env.released(), [sid], "幂等路径不得产生第二次释放");
	assert.equal(await Promise.race([c.closeCode.then(() => "closed"), sleep(200).then(() => "open")]), "open", "终止未完成前发起者连接保持");

	// 放行释放 → 收尾完成：发起者 4003、标记转 terminated、后续 attach 永久拒绝
	env.setReleaseGate(false); // 放行：flush 全部挂起的释放
	assert.equal(await c.closeCode, 4003, "终止完成后会话全部连接以 4003 关闭");
	assert.equal(markerState(sid, env.stateRoot), "terminated", "完成后标记必须是 terminated");
	const entries = await auditEntries(env.auditFile);
	assert.ok(entries.some((e) => e.kind === "session.end" && /显式终止/.test(e.summary)), "审计含显式终止条目");
	const again = await connect(env, `&actor=${OWNER}&session=${sid}`);
	assert.equal(await again.closeCode, 4003, "已完成终止的会话 attach 仍被拒");
});

test("多连接同时终止：释放窗口内旧连接命令被闸拒绝、ACL 不变；放行后全部关闭（4003）", { timeout: 60_000 }, async () => {
	const sid = "end-multi-1";
	const env = await startGateway();
	const owner = await connect(env, `&actor=${OWNER}&session=${sid}`);
	await owner.waitFor(() => owner.events.some((e) => e.type === "session.ready"));
	owner.send({ type: "share", actor: EDITOR, role: "editor" });
	const editor1 = await connect(env, `&actor=${EDITOR}&session=${sid}`);
	const editor2 = await connect(env, `&actor=${EDITOR}&session=${sid}`);
	await editor2.waitFor(() => editor2.events.some((e) => e.type === "session.snapshot"));

	env.setReleaseGate(true); // 释放挂起 → 终止确定性停在清理窗口
	owner.send({ type: "session.end" });
	const winDeadline = Date.now() + 5_000;
	while (env.released().length === 0 && Date.now() < winDeadline) await sleep(20);
	assert.deepEqual(env.released(), [sid], "释放已调用（挂起在确认窗口）");

	// 窗口内：旧连接的命令（prompt/share）在分派与副作用前一律拒绝 —— r3 P1 核心窗口
	editor1.send({ type: "prompt", text: "窗口内命令", requestId: "r-multi-1" });
	assert.equal(await editor1.closeCode, 4003, "窗口内 editor 的 prompt 被终止闸拒绝");
	owner.send({ type: "share", actor: "viewer@local", role: "viewer" });
	assert.equal(await owner.closeCode, 4003, "窗口内 owner 的 share 被终止闸拒绝");
	const meta = JSON.parse(readFileSync(join(env.stateRoot, "sessions", sid, "meta.json"), "utf8")) as { members?: Record<string, string> };
	assert.equal(meta.members?.[EDITOR], "editor", "窗口内既有 ACL 不变");
	assert.equal(meta.members?.["viewer@local"], undefined, "窗口内 share 未生效（ACL 未被改动）");
	assert.equal(env.released().filter((x) => x === sid).length, 1, "窗口内恰一次释放调用");

	env.setReleaseGate(false); // 放行 → 收尾：剩余连接（editor2）按终止语义关闭
	assert.equal(await editor2.closeCode, 4003, "收尾后剩余连接以 4003 关闭");
	assert.equal(markerState(sid, env.stateRoot), "terminated");
});


test("意图写失败（r3）：不摘表不删 PVC、停执行、关全部连接；窗口内旧连接命令被闸拒绝；空闲回收收束", { timeout: 60_000 }, async () => {
	const sid = "end-intent-fail-1";
	const env = await startGateway({ idleTimeoutMs: 1_000 });
	const owner = await connect(env, `&actor=${OWNER}&session=${sid}`);
	await owner.waitFor(() => owner.events.some((e) => e.type === "session.ready"));
	owner.send({ type: "share", actor: EDITOR, role: "editor" });
	const editor = await connect(env, `&actor=${EDITOR}&session=${sid}`);
	await editor.waitFor(() => editor.events.some((e) => e.type === "session.snapshot"));
	// bystander（r4）：窗口内不发命令 → 分派闸不触发它；意图写失败分支收尾由
	// server 的 close 循环关闭 —— 用来捕获「意图未落盘」路径的关闭原因串
	const bystander = await connect(env, `&actor=${OWNER}&session=${sid}`);
	await bystander.waitFor(() => bystander.events.some((e) => e.type === "session.snapshot"));

	// 注入：会话目录只读 → terminated.json(state=terminating) 写入必败；cleanup 门把
	// 意图写失败分支的停执行确定性卡在窗口内（r3：写失败不摘表，先停执行再关连接）
	const sessionDir = join(env.stateRoot, "sessions", sid);
	chmodSync(sessionDir, 0o500);
	env.setCleanupGate(true);
	try {
		owner.send({ type: "session.end" });
		const winDeadline = Date.now() + 5_000;
		while (env.cleaned().length === 0 && Date.now() < winDeadline) await sleep(20);
		assert.equal(env.cleaned().length, 1, "停执行已开始（意图写失败分支：审计后先 stop 再关连接）");

		// 窗口内：旧连接的一切命令在分派与副作用前被闸拒绝（4003）
		editor.send({ type: "prompt", text: "窗口内命令", requestId: "r-win-1" });
		assert.equal(await editor.closeCode, 4003, "意图写失败窗口内 editor 的 prompt 被闸拒绝");
		owner.send({ type: "share", actor: "viewer@local", role: "viewer" });
		assert.equal(await owner.closeCode, 4003, "意图写失败窗口内 owner 的 share 被闸拒绝（未到 ACL 写入）");
		const meta = JSON.parse(readFileSync(join(sessionDir, "meta.json"), "utf8")) as { members?: Record<string, string> };
		assert.equal(meta.members?.["viewer@local"], undefined, "窗口内 share 未改 ACL");

		// 放行停执行 → 分支收尾：关闭全部连接、不摘表、不删 PVC
		env.setCleanupGate(false);
		await sleep(300);
		assert.equal(env.gateway.sessionCount, 1, "意图写失败不摘表（仍受空闲回收与 Gateway.close 管理）");
		assert.deepEqual(env.released(), [], "意图写失败绝不释放工作区 PVC");
		assert.ok(!existsSync(join(sessionDir, "terminated.json")), "意图未落盘");
		const closeMsg = await bystander.closeReason;
		assert.match(closeMsg, /终止意图未落盘、工作区 PVC 未释放/, "意图写失败的关闭原因必须如实点名 PVC 未释放");
		assert.ok(!/资源未删除/.test(closeMsg), "不得再称「资源未删除」（stop 仍会删 Pod，只有 PVC 未释放）");

		// 空闲回收收束闸内会话（r3：#reap 对闸内会话只停执行、不带释放意图）
		const reapDeadline = Date.now() + 10_000;
		while (env.gateway.sessionCount > 0 && Date.now() < reapDeadline) await sleep(100);
		assert.equal(env.gateway.sessionCount, 0, "闸内死会话被空闲回收收束");
		assert.deepEqual(env.released(), [], "回收闸内会话不带释放意图（PVC 保留）");

		// 闸保持：回收/放行后同 ID attach 仍被拒（本进程内）
		const blocked = await connect(env, `&actor=${OWNER}&session=${sid}`);
		assert.equal(await blocked.closeCode, 4003, "意图写失败后闸保持拒绝接入");
		const entries = await auditEntries(env.auditFile);
		assert.ok(entries.some((e) => e.kind === "error" && /终止意图写入失败/.test(e.summary)), "审计含意图写失败固定类别条目");
	} finally {
		env.setCleanupGate(false);
		try { chmodSync(sessionDir, 0o700); } catch { /* 已恢复则忽略 */ }
	}
});


test("进程重启遇 terminating 意图：启动扫描重试释放并转 terminated；attach 拒绝", { timeout: 60_000 }, async () => {
	const sid = "end-restart-term-1";
	const env = await startGateway();
	const c = await connect(env, `&actor=${OWNER}&session=${sid}`);
	await c.waitFor(() => c.events.some((e) => e.type === "session.ready"));
	await env.gateway.close(); // 模拟：上次终止写意图后进程死亡（标记停在 terminating）
	terminationMarker(sid, "terminating", env.stateRoot);

	const env2 = await startGateway({ stateRoot: env.stateRoot, auditFile: env.auditFile });
	const deadline = Date.now() + 5_000;
	while (!env2.released().includes(sid) && Date.now() < deadline) await sleep(20);
	assert.ok(env2.released().includes(sid), "启动扫描必须重试释放（删 PVC 前后端核验 session-id 注解）");
	assert.equal(markerState(sid, env2.stateRoot), "terminated", "重试成功后转 terminated");
	const again = await connect(env2, `&actor=${OWNER}&session=${sid}`);
	assert.equal(await again.closeCode, 4003, "重启后遇 terminating/terminated 的会话 attach 一律拒绝");
});

test("attach 时遇 terminating 意图：拒绝接入并后台重试释放（幂等、不阻塞拒绝）", { timeout: 60_000 }, async () => {
	const sid = "end-attach-retry-1";
	const env = await startGateway();
	// 网关已启动后出现的遗留意图（等价于跨进程/崩溃窗口的中间态）
	terminationMarker(sid, "terminating", env.stateRoot);
	const a = await connect(env, `&actor=${OWNER}&session=${sid}`);
	assert.equal(await a.closeCode, 4003, "terminating 意图的会话 attach 同步拒绝");
	const deadline = Date.now() + 5_000;
	while (!env.released().includes(sid) && Date.now() < deadline) await sleep(20);
	assert.ok(env.released().includes(sid), "attach 入口必须触发后台重试释放");
	assert.equal(markerState(sid, env.stateRoot), "terminated", "重试成功后转 terminated");
	// 并发 attach 不叠加重试：第二次 attach 仍拒绝，释放恰好一次
	const b = await connect(env, `&actor=${OWNER}&session=${sid}`);
	assert.equal(await b.closeCode, 4003);
	await sleep(300);
	assert.equal(env.released().filter((x) => x === sid).length, 1, "重试单飞：释放恰好一次");
});

test("执行中终止（r3）：执行真正开始且保持在途（mock delayMs + 释放挂起可控）时 owner 发 end 照常完成终止", { timeout: 60_000 }, async () => {
	const sid = "end-busy-1";
	const env = await startGateway({}, [{ text: "慢响应，保持执行在途", delayMs: 30_000 }]);
	const c = await connect(env, `&actor=${OWNER}&session=${sid}`);
	await c.waitFor(() => c.events.some((e) => e.type === "session.ready"));
	c.send({ type: "prompt", text: "写一个函数", requestId: "r-busy-1" });
	// r2 的缺口：连续发送不算「执行中」。这里等到 agent.start —— 模型请求已真正在途
	await c.waitFor(() => c.events.some((e) => e.type === "agent.start"), 10_000);
	env.setReleaseGate(true); // 释放挂起：终止停在清理窗口而执行仍未完成（可控 Promise）
	c.send({ type: "session.end" });
	const winDeadline = Date.now() + 5_000;
	while (env.released().length === 0 && Date.now() < winDeadline) await sleep(20);
	assert.deepEqual(env.released(), [sid], "执行在途时终止照常释放工作区（挂起在确认窗口）");
	env.setReleaseGate(false);
	assert.equal(await c.closeCode, 4003, "执行中终止完成后连接按终止语义关闭");
	assert.deepEqual(env.released(), [sid], "释放恰好一次");
	assert.equal(markerState(sid, env.stateRoot), "terminated");
});

// ── W16-r3：同进程重试可达（round-3 P2）────────────────────────────────────

test("释放失败后：attach/重复 end 触发单飞后台重试；故障恢复后同进程收口转 terminated", { timeout: 60_000 }, async () => {
	const sid = "end-retry-1";
	const env = await startGateway();
	const c = await connect(env, `&actor=${OWNER}&session=${sid}`);
	await c.waitFor(() => c.events.some((e) => e.type === "session.ready"));

	env.setReleaseFail(true); // 释放一律失败（模拟 API 瞬时错误/finalizer 未清）
	c.send({ type: "session.end" });
	const msg = await c.waitCommandError(/释放未确认完成/);
	assert.ok(!/意图未落盘|资源未删除/.test(msg), "失败文案必须区分「意图未落盘、资源未动」与「释放未确认完成」");
	assert.equal(markerState(sid, env.stateRoot), "terminating", "意图已在案（先落盘后释放）");
	assert.equal(await Promise.race([c.closeCode.then(() => "closed"), sleep(200).then(() => "open")]), "open", "释放失败连接保持（r2 语义）");
	await sleep(200);
	assert.equal(env.released().length, 1, "初始失败本身不触发重试（重试由闸内 attach/end 触发）");

	// 故障未恢复时 attach：命中闸拒绝 + 触发重试（重试同样失败，保持拒绝接入）
	const b = await connect(env, `&actor=${OWNER}&session=${sid}`);
	assert.equal(await b.closeCode, 4003, "闸内 attach 被拒");
	const winDeadline = Date.now() + 5_000;
	while (env.released().length < 2 && Date.now() < winDeadline) await sleep(20);
	assert.equal(env.released().length, 2, "attach 触发了后台重试释放（同进程内可达，不再只能等重启）");
	// 等重试失败收尾（审计留痕），再进入恢复阶段 —— 不与在途重试赛跑
	const failDeadline = Date.now() + 5_000;
	for (;;) {
		const entriesNow = await auditEntries(env.auditFile);
		if (entriesNow.some((e) => e.kind === "error" && /重试释放失败/.test(e.summary)) && env.released().length >= 2) break;
		if (Date.now() > failDeadline) throw new Error("未等到重试失败审计");
		await sleep(50);
	}
	assert.equal(markerState(sid, env.stateRoot), "terminating", "重试失败保持 terminating");

	// 故障恢复：重复 end 触发下一次单飞重试 → 成功收口转 terminated，连接按终止语义关闭
	env.setReleaseFail(false);
	c.send({ type: "session.end" });
	const doneDeadline = Date.now() + 5_000;
	while (markerState(sid, env.stateRoot) !== "terminated" && Date.now() < doneDeadline) await sleep(20);
	assert.equal(markerState(sid, env.stateRoot), "terminated", "恢复后重试收口");
	assert.equal(await c.closeCode, 4003, "重试收口后发起者连接以 4003 关闭");
	const entries = await auditEntries(env.auditFile);
	assert.ok(entries.some((e) => e.kind === "session.end" && /显式终止/.test(e.summary)), "审计含显式终止条目");
	const again = await connect(env, `&actor=${OWNER}&session=${sid}`);
	assert.equal(await again.closeCode, 4003, "终止完成后再 attach 永久拒绝");
});

test("重试释放挂起窗口：并发多个 attach 均拒绝且只触发一次后台重试（单飞）", { timeout: 60_000 }, async () => {
	const sid = "end-retry-hang-1";
	const env = await startGateway();
	const c = await connect(env, `&actor=${OWNER}&session=${sid}`);
	await c.waitFor(() => c.events.some((e) => e.type === "session.ready"));

	// 制造「清理已失败」状态：先让释放失败一次（不触发重试）
	env.setReleaseFail(true);
	c.send({ type: "session.end" });
	await c.waitCommandError(/释放未确认完成/);
	await sleep(200);
	assert.equal(env.released().length, 1, "初始失败本身不触发重试（重试由闸内 attach/end 触发）");

	// 恢复但让释放挂起（可控 Promise）：attach 触发重试 → 挂起在窗口
	env.setReleaseFail(false);
	env.setReleaseGate(true);
	const a1 = await connect(env, `&actor=${OWNER}&session=${sid}`);
	assert.equal(await a1.closeCode, 4003, "重试窗口内 attach 被拒");
	const winDeadline = Date.now() + 5_000;
	while (env.released().length < 2 && Date.now() < winDeadline) await sleep(20);
	assert.equal(env.released().length, 2, "重试已在途（挂起在 releaseWorkspace）");

	// 挂起窗口内并发 attach ×2：全部拒绝，不得叠加第二次重试/释放
	const a2 = await connect(env, `&actor=${OWNER}&session=${sid}`);
	const a3 = await connect(env, `&actor=${OWNER}&session=${sid}`);
	assert.equal(await a2.closeCode, 4003);
	assert.equal(await a3.closeCode, 4003);
	await sleep(300);
	assert.equal(env.released().length, 2, "单飞：挂起窗口内不产生第二次释放调用");

	env.setReleaseGate(false); // 放行 → 收口转 terminated
	const doneDeadline = Date.now() + 5_000;
	while (markerState(sid, env.stateRoot) !== "terminated" && Date.now() < doneDeadline) await sleep(20);
	assert.equal(markerState(sid, env.stateRoot), "terminated");
	assert.equal(env.released().length, 2, "全程恰好两次释放调用（初次失败 + 单飞重试成功）");
});
