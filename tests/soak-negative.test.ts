import assert from "node:assert/strict";
import { existsSync, mkdtempSync, readdirSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import { once } from "node:events";
import net, { type AddressInfo } from "node:net";
import { WebSocket, WebSocketServer } from "ws";
import { DEFAULT_SOAK_THRESHOLDS } from "../scripts/soak-report.ts";
import {
	endSessionBounded,
	parseSoakArgs,
	runSoak,
	SESSION_END_CLOSE_CODE,
	SESSION_END_OK_REASON,
	exitCodeForReport,
} from "../scripts/soak.ts";

/**
 * W18 r1 负控：评审 docs/reviews/codex-local-soak-harness-round-1.md 的失败路径回归。
 * 全部在进程内注入故障（SoakHooks），不依赖改坏源码；每次 runSoak 拥有的资源
 * （mock 子进程、临时 runRoot）结束后必须确认清理。
 */

function alive(pid: number): boolean {
	try { process.kill(pid, 0); return true; } catch { return false; }
}

async function waitGone(pid: number, timeoutMs = 5_000): Promise<void> {
	const start = Date.now();
	while (alive(pid)) {
		if (Date.now() - start > timeoutMs) throw new Error(`pid ${pid} 未按预期退出`);
		await new Promise((r) => setTimeout(r, 100));
	}
}

/** 断言端口已拒绝连接（轮询至 refusal；超时抛错）。负控验证强制收束真实生效 */
async function assertPortRejected(port: number, timeoutMs = 5_000): Promise<void> {
	const start = Date.now();
	while (Date.now() - start < timeoutMs) {
		const refused = await new Promise<boolean>((resolve) => {
			const sock = net.connect({ port, host: "127.0.0.1" });
			sock.once("connect", () => { sock.destroy(); resolve(false); });
			sock.once("error", () => resolve(true));
		});
		if (refused) return;
		await new Promise((r) => setTimeout(r, 100));
	}
	throw new Error(`端口 ${port} 仍在接受连接（强制收束未生效）`);
}

function baseOptions(): Parameters<typeof runSoak>[0] {
	return {
		sessions: 1,
		plannedDurationMs: 4_000,
		sampleIntervalMs: 1_000,
		promptIntervalMs: 100,
		reconnectEvery: 10_000,
		endEvery: 100_000,
		thresholds: { ...DEFAULT_SOAK_THRESHOLDS },
	};
}

test("parseSoakArgs: defaults, bounds and threshold overrides", () => {
	const ok = parseSoakArgs([]);
	assert.equal(ok.ok, true);
	if (!ok.ok) return;
	assert.equal(ok.options.sessions, 2);
	assert.equal(ok.options.plannedDurationMs, 600_000);
	assert.equal(ok.options.sampleIntervalMs, 5_000);
	assert.equal(ok.options.promptIntervalMs, 2_000);
	assert.equal(ok.options.reconnectEvery, 4);
	assert.equal(ok.options.endEvery, 8);
	assert.deepEqual(ok.options.thresholds, DEFAULT_SOAK_THRESHOLDS);

	const off = parseSoakArgs(["--ttft-p95-ms", "off", "--rss-slope-max", "999999", "--duration", "45s"]);
	assert.equal(off.ok, true);
	if (!off.ok) return;
	assert.equal(off.options.plannedDurationMs, 45_000);
	assert.equal(off.options.thresholds.ttftP95Ms, null);
	assert.equal(off.options.thresholds.rssSlopeMaxBytesPerMin, 999999);

	const bad = parseSoakArgs(["--sessions", "0", "--duration", "3s", "--duration", "abc", "--max-rejections", "-1"]);
	assert.equal(bad.ok, false);
	if (bad.ok) return;
	assert.ok(bad.errors.length >= 3);
});

test("endSessionBounded: 4003+精确原因才算成功；吞掉 end/其他关闭都拒绝", async () => {
	// 负例资源统一登记，finally 清理（断言中途失败也不遗留 server/socket，评审 r2 P2）
	const cleanup: Array<() => void> = [];
	try {
		// ① 正例：服务端 4003 +「会话已终止」（server.ts 成功收尾唯一原因串）
		const ok = new WebSocketServer({ port: 0, host: "127.0.0.1" });
		await once(ok, "listening");
		const okPort = (ok.address() as AddressInfo).port;
		ok.on("connection", (ws) => {
			ws.on("message", () => ws.close(SESSION_END_CLOSE_CODE, SESSION_END_OK_REASON));
		});
		const okWs = new WebSocket(`ws://127.0.0.1:${okPort}/`);
		cleanup.push(() => { okWs.terminate(); ok.close(); });
		await once(okWs, "open");
		await endSessionBounded(okWs, 2_000); // resolve 即终止确认成功

		// ② 负例：服务端吞掉 end（不关连接）→ 超时拒绝，客户端不冒充成功
		const swallow = new WebSocketServer({ port: 0, host: "127.0.0.1" });
		await once(swallow, "listening");
		const swallowPort = (swallow.address() as AddressInfo).port;
		swallow.on("connection", (ws) => { ws.on("message", () => { /* 吞掉，不关 */ }); });
		const swallowWs = new WebSocket(`ws://127.0.0.1:${swallowPort}/`);
		cleanup.push(() => { swallowWs.terminate(); swallow.close(); });
		await once(swallowWs, "open");
		await assert.rejects(endSessionBounded(swallowWs, 300), /session\.end 服务端确认超时/);

		// ③ 负例：其他关闭码/原因（含「会话终止未完成…」失败串前缀）不算成功
		const other = new WebSocketServer({ port: 0, host: "127.0.0.1" });
		await once(other, "listening");
		const otherPort = (other.address() as AddressInfo).port;
		other.on("connection", (ws) => {
			ws.on("message", () => ws.close(4000, "会话终止未完成：终止意图未落盘"));
		});
		const otherWs = new WebSocket(`ws://127.0.0.1:${otherPort}/`);
		cleanup.push(() => { otherWs.terminate(); other.close(); });
		await once(otherWs, "open");
		await assert.rejects(endSessionBounded(otherWs, 2_000), /session\.end 非成功关闭/);
	} finally {
		for (const fn of cleanup.splice(0)) { try { fn(); } catch { /* 已关 */ } }
	}
});

test("send 抛错 → FAIL（errorsTotal/promptLoss 判据）且退出码映射非零", async () => {
	const options = baseOptions();
	const ctx: { mockPid: number; runRoot: string } = { mockPid: 0, runRoot: "" };
	options.hooks = {
		failSendAt: 3, // 第 3 次 send（第 3 个 prompt）注入抛错
		beforeGatewayListen: (c) => { Object.assign(ctx, c); },
	};
	const report = await runSoak(options);
	assert.equal(report.verdict.pass, false, "实际失败必须 FAIL");
	assert.ok(report.totals.errors["soak 负控注入 send 失败"] === 1, "注入错误必须入 errors");
	const errorsTotal = report.verdict.criteria.find((c) => c.name === "errorsTotal")!;
	const promptLoss = report.verdict.criteria.find((c) => c.name === "promptLoss")!;
	assert.equal(errorsTotal.pass, false);
	assert.equal(promptLoss.pass, false);
	assert.ok(promptLoss.value! >= 1, "发出/完成差额必须体现丢失的 prompt");
	assert.equal(exitCodeForReport(report), 1, "FAIL 映射非零退出码");
	// 无遗留：本次 runRoot 已删（精确断言；全量并行下其他测试文件的 runRoot 不归本次管）
	assert.equal(existsSync(ctx.runRoot), false, "本次临时 runRoot 已删");
	await waitGone(ctx.mockPid, 5_000);
});

test("Gateway.listen 失败 → runSoak 拒绝且无遗留子进程/临时目录", async () => {
	const options = baseOptions();
	const ctx: { mockPid: number; runRoot: string } = { mockPid: 0, runRoot: "" };
	options.hooks = {
		beforeGatewayListen: (c) => {
			Object.assign(ctx, c);
			throw new Error("负控注入 Gateway.listen 失败");
		},
	};
	await assert.rejects(runSoak(options), /负控注入 Gateway\.listen 失败/);
	assert.ok(ctx.mockPid > 0 && ctx.runRoot !== "", "注入点必须先拿到本次 mock PID 与 runRoot");
	const captured = ctx;
	await waitGone(captured.mockPid, 5_000); // mock 子进程已退出确认
	assert.equal(alive(captured.mockPid), false);
	assert.equal(existsSync(captured.runRoot), false, "临时 runRoot 已删");
});

test("shutdown 挂起 → 优雅路径真实进入后预算耗尽即强制收束：钩子恰 1 次、上限内返回、FAIL、hardDeadlineExceeded、端口释放", async () => {
	const options = baseOptions();
	options.plannedDurationMs = 1_000;
	options.hardCapGraceMs = 5_000; // 总上限 6s；force 窗 = min(1s, 5s) = 1s → 优雅预算约 4s（r3：挂起钩子必须真实进入，不再只覆盖无预算 force 分支）
	let shutdownHookCalls = 0;
	const ctx: { mockPid: number; runRoot: string; gatewayPort: number; modelPort: number } = { mockPid: 0, runRoot: "", gatewayPort: 0, modelPort: 0 };
	options.hooks = {
		beforeGatewayListen: (c) => { Object.assign(ctx, c); },
		onPorts: (p) => { ctx.gatewayPort = p.gatewayPort; ctx.modelPort = p.modelPort; },
		decorateGatewayShutdown: () => {
			shutdownHookCalls++;
			return new Promise(() => { /* 负控：shutdown 永不完成 */ });
		},
	};
	const start = Date.now();
	const report = await runSoak(options);
	const wall = Date.now() - start;
	// r3：钩子恰好 1 次 —— 证明优雅收束路径真实执行；预算改坏/跳过优雅路径会让本断言退化变红
	assert.equal(shutdownHookCalls, 1, `优雅收束钩子必须真实进入恰 1 次，实测 ${shutdownHookCalls}`);
	// 评审 r2 P1：优雅预算耗尽即强制收束，总耗时 ≤ 预算+小容差（不再是 +15s 裕量）
	assert.ok(wall <= 6_000 + 2_000, `必须在预算+小容差内返回（deadline 6s；实测 ${wall}ms）`);
	assert.equal(report.hardDeadlineExceeded, true, "优雅收束预算耗尽/强制收束必须置硬上限标记");
	assert.equal(report.verdict.pass, false);
	const cleanup = report.verdict.criteria.find((c) => c.name === "cleanupFailures")!;
	assert.equal(cleanup.pass, false);
	assert.ok(report.totals.cleanupFailures >= 1);
	assert.ok(Object.keys(report.totals.errors).some((k) => k.startsWith("cleanup:")), "清理失败键入 errors");
	// 强制收束必须真实生效：两端口拒绝连接、mock 退出、runRoot 删除
	await assertPortRejected(ctx.gatewayPort);
	await assertPortRejected(ctx.modelPort);
	await waitGone(ctx.mockPid, 5_000);
	assert.equal(existsSync(ctx.runRoot), false, "临时 runRoot 已删");
});

test("worker 等待耗尽 deadline → 强制收束不跳过：端口拒绝连接、无 mock/目录遗留、hardDeadlineExceeded=true", async () => {
	const options = baseOptions();
	options.plannedDurationMs = 1_000;
	options.hardCapGraceMs = 1_000; // 总上限 = 2s；worker 挂在完成等待上必然耗尽 deadline
	const ctx: { mockPid: number; runRoot: string; gatewayPort: number; modelPort: number } = { mockPid: 0, runRoot: "", gatewayPort: 0, modelPort: 0 };
	options.hooks = {
		// 负控：静默吞帧 → worker 挂在首 token/settled 等待（15s/30s ≫ deadline），
		// 复现评审探针场景：worker 汇合耗尽 deadline 后收束预算已尽，强制收束不得跳过
		swallowSends: true,
		beforeGatewayListen: (c) => { Object.assign(ctx, c); },
		onPorts: (p) => { ctx.gatewayPort = p.gatewayPort; ctx.modelPort = p.modelPort; },
	};
	const start = Date.now();
	const report = await runSoak(options);
	const wall = Date.now() - start;
	assert.ok(wall <= 2_000 + 2_000, `必须在总上限+小容差内返回（deadline 2s；实测 ${wall}ms）`);
	assert.equal(report.hardDeadlineExceeded, true);
	assert.equal(report.verdict.pass, false);
	assert.ok(report.totals.cleanupFailures >= 1, "优雅收束未执行/超限必须计清理失败");
	// 评审 r2 P1 的核心回归：返回时两端口都必须拒绝连接（旧实现 modelgw.close 被跳过遗留监听）
	await assertPortRejected(ctx.gatewayPort);
	await assertPortRejected(ctx.modelPort);
	await waitGone(ctx.mockPid, 5_000);
	assert.equal(existsSync(ctx.runRoot), false, "临时 runRoot 已删");
});

test("启动期 SIGINT：beforeGatewayListen 注入点收信号 → 取消启动、同一 teardown（mock 退出、runRoot 删除）", async () => {
	const options = baseOptions();
	const ctx: { mockPid: number; runRoot: string } = { mockPid: 0, runRoot: "" };
	options.hooks = {
		beforeGatewayListen: (c) => {
			Object.assign(ctx, c);
			process.kill(process.pid, "SIGINT"); // 启动窗口（信号处理器已随 runRoot 创建注册）
			// 留出一个事件循环轮次，保证信号处理器先于 gateway.listen 竞速生效
			return new Promise((r) => setTimeout(r, 150));
		},
	};
	await assert.rejects(runSoak(options), /启动期收到中断信号/, "启动期信号必须取消启动等待并走同一 teardown");
	await waitGone(ctx.mockPid, 5_000); // mock 子进程已退出确认
	assert.equal(alive(ctx.mockPid), false);
	assert.equal(existsSync(ctx.runRoot), false, "临时 runRoot 已删");
});

test("慢采样负控：不退出的 fd 探针 → deadline 耗尽末次采样跳过、在途探针收尾强杀，总预算内返回、端口与探针子进程均释放", async () => {
	// 探针脚本/记号目录放 tmp：记录自身 PID 后永不退出（复现卡死的 lsof；由 soak 的预算/收尾强杀）
	const probeDir = mkdtempSync(join(tmpdir(), "soak-probe-"));
	const probeScript = join(probeDir, "slow-probe.cjs");
	writeFileSync(probeScript, "const fs=require('fs'),path=require('path');fs.writeFileSync(path.join(process.argv[2],process.pid+'.pid'),'');setInterval(()=>{},1000);");
	try {
		const options = baseOptions();
		options.plannedDurationMs = 1_000;
		options.hardCapGraceMs = 1_000; // 总预算 2s：worker 挂起耗尽 deadline（复现评审 7058ms 场景的输入）
		options.sampleIntervalMs = 100; // 高频采样：末次/在途采样都会撞上不退出的探针（启动占预算后仍能起多个）
		const ctx: { mockPid: number; runRoot: string; gatewayPort: number; modelPort: number } = { mockPid: 0, runRoot: "", gatewayPort: 0, modelPort: 0 };
		options.hooks = {
			swallowSends: true, // worker 挂在完成等待上，worker 汇合耗尽 deadline
			fdProbeCommand: { cmd: process.execPath, args: [probeScript, probeDir] }, // lsof 替换为不退出子进程（评审 r3 P1 负控）
			beforeGatewayListen: (c) => { Object.assign(ctx, c); },
			onPorts: (p) => { ctx.gatewayPort = p.gatewayPort; ctx.modelPort = p.modelPort; },
		};
		const start = Date.now();
		const report = await runSoak(options);
		const wall = Date.now() - start;
		assert.ok(wall <= 2_000 + 2_000, `总耗时必须 ≤ 预算+2s（预算 2s；实测 ${wall}ms，末次/在途采样不得绕过总预算）`);
		assert.equal(report.hardDeadlineExceeded, true);
		assert.equal(report.verdict.pass, false);
		// 强制收束真实生效：两端口拒绝连接、mock 退出、runRoot 删除
		await assertPortRejected(ctx.gatewayPort);
		await assertPortRejected(ctx.modelPort);
		await waitGone(ctx.mockPid, 5_000);
		assert.equal(existsSync(ctx.runRoot), false, "临时 runRoot 已删");
		// 本次全部探针子进程均已退出（预算到期 kill / 收尾强杀后确认；启动占预算后至少 1 个）
		const probePids = readdirSync(probeDir).filter((f) => f.endsWith(".pid")).map((f) => Number(f.replace(".pid", "")));
		assert.ok(probePids.length >= 1, `不退出探针至少应被 spawn 一次，实测 ${probePids.length}`);
		for (const pid of probePids) {
			await waitGone(pid, 5_000);
			assert.equal(alive(pid), false, `探针子进程 ${pid} 必须已退出`);
		}
	} finally {
		rmSync(probeDir, { recursive: true, force: true });
	}
});
