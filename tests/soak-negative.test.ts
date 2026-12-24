import assert from "node:assert/strict";
import { existsSync, mkdtempSync, readdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import { once } from "node:events";
import net, { type AddressInfo } from "node:net";
import { spawnSync } from "node:child_process";
import { fileURLToPath } from "node:url";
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
		splitProcess: false, // 负控用同进程形态（hooks 注入面在进程内）
		gcEveryMs: null,
		thresholds: { ...DEFAULT_SOAK_THRESHOLDS },
	};
}

/** split 负控：列出网关栈子进程的直接子 pid（即它 spawn 的 mock）；不可用返回空集 */
function childPids(pid: number): number[] {
	if (process.platform === "win32") return [];
	const r = spawnSync("pgrep", ["-P", String(pid)], { encoding: "utf8" });
	if (r.status !== 0 || !r.stdout) return [];
	return r.stdout.split("\n").filter((l) => l.trim() !== "").map(Number).filter(Number.isFinite);
}

const REPO = fileURLToPath(new URL("..", import.meta.url));
const SOAK = join(REPO, "scripts/soak.ts");

/** 快照 tmp 下既有 soak 临时目录（runRoot 是 runSoak 第一项自有资源，创建前拒绝即无泄漏面） */
function soakTmpDirs(): string[] {
	return readdirSync(tmpdir()).filter((f) => f.startsWith("perimeter-soak-")).sort();
}

/**
 * split 启动中断负控共用流程（评审 r3 P1）：经 --import data: 内存注入（不改文件）拦截
 * 子进程的 ready 行 —— 真实阻止 ready 交付（父进程永远收不到就绪 JSON），且此时 mock
 * 必已 spawn；按 sig 冻结（SIGSTOP）或强杀（SIGKILL）leader。断言 runSoak 以启动拒绝
 * 返回、且返回前 mock/网关端口/临时 runRoot 全释放（leader 已死时收尾不得跳过存活 mock）。
 */
async function startupInterruptCase(sig: "SIGSTOP" | "SIGKILL"): Promise<void> {
	const probeDir = mkdtempSync(join(tmpdir(), "soak-probe-"));
	const probeFile = join(probeDir, "ready.json");
	// 注入模块在子进程启动时替换 console.log：拦到含 mockPid 的就绪行后写入探针文件，
	// 再按 sig 处置自身 —— ready 不再到达父进程，mock 已 spawn 且不受影响
	const injection = [
		"import { writeFileSync } from 'node:fs';",
		"import { dirname } from 'node:path';",
		"const orig = console.log.bind(console);",
		"let runRoot = '';",
		"try { runRoot = dirname(JSON.parse(process.argv[2]).stateRoot); } catch { /* 探针失败留空 */ }",
		"console.log = (...a) => {",
		"  const line = a.join(' ');",
		"  if (!line.includes('mockPid')) { orig(...a); return; }",
		"  try { writeFileSync(QUOTE_PROBE, JSON.stringify({ line, runRoot })); } catch { /* 探针失败不阻断 */ }",
		"  process.kill(process.pid, QUOTE_SIG);",
		"};",
	].join("\n").replaceAll("QUOTE_PROBE", JSON.stringify(probeFile)).replaceAll("QUOTE_SIG", JSON.stringify(sig));
	try {
		const options = baseOptions();
		options.plannedDurationMs = 1_000;
		options.hardCapGraceMs = 4_000; // 总上限 5s：SIGKILL 路径退出即秒级拒绝；SIGSTOP 路径由总硬上限取消启动等待
		options.sampleIntervalMs = 500;
		options.splitProcess = true;
		options.hooks = {
			wrapGatewayChildCommand: (execPath, args) => ({
				execPath,
				args: ["--import", `data:text/javascript,${encodeURIComponent(injection)}`, ...args],
			}),
		};
		const start = Date.now();
		let rejected: unknown = null;
		try {
			await runSoak(options);
		} catch (err) {
			rejected = err;
		}
		const wall = Date.now() - start;
		assert.ok(rejected !== null, `ready 被拦截：runSoak 必须以启动失败拒绝返回（实测 wall=${wall}ms）`);
		assert.ok(wall <= 5_000 + 2_500, `必须在上限+小容差内返回（deadline 5s；实测 ${wall}ms）`);
		assert.ok(/启动|硬上限/.test(String((rejected as Error).message)), `拒绝原因应为启动失败：${String((rejected as Error).message)}`);
		// 启动失败路径 onPorts/onGatewayChild 不会触发：网关端口/mock pid/runRoot 由拦截到的 ready 行核对
		assert.ok(existsSync(probeFile), "注入必须先于 ready 交付拿到含 mockPid 的就绪行（负控前置）");
		const probe = JSON.parse(readFileSync(probeFile, "utf8")) as { line: string; runRoot: string };
		const ready = JSON.parse(probe.line) as { port: number; mockPid: number };
		assert.ok(Number.isFinite(ready.port) && ready.mockPid > 0, "ready 行必须携带网关端口与 mock pid");
		assert.ok(probe.runRoot.startsWith(tmpdir()) && probe.runRoot.includes("perimeter-soak-"), "注入必须捕获本次 runRoot（argv 可用）");
		// 返回前整棵自有进程组必须已清退：mock 与 leader 均退、网关端口拒绝连接、runRoot 已删
		await waitGone(ready.mockPid, 5_000);
		assert.equal(alive(ready.mockPid), false, "mock 必须在 runSoak 返回前退出（组收束不以 leader 存活为前提）");
		await assertPortRejected(ready.port, 5_000);
		assert.equal(existsSync(probe.runRoot), false, "临时 runRoot 必须在返回前删除");
	} finally {
		rmSync(probeDir, { recursive: true, force: true }); // 断言失败（改坏验证红跑）也不遗留探针目录
	}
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

	// W19：split-process / gc-every-ms / 0 禁用 end 与重连
	const w19 = parseSoakArgs(["--split-process", "--gc-every-ms", "30000", "--end-every", "0", "--reconnect-every", "0"]);
	assert.equal(w19.ok, true);
	if (!w19.ok) return;
	assert.equal(w19.options.splitProcess, true);
	assert.equal(w19.options.gcEveryMs, 30_000);
	assert.equal(w19.options.endEvery, 0);
	assert.equal(w19.options.reconnectEvery, 0);
	const w19Off = parseSoakArgs([]);
	if (!w19Off.ok) return;
	assert.equal(w19Off.options.splitProcess, false);
	assert.equal(w19Off.options.gcEveryMs, null);
	const badGc = parseSoakArgs(["--gc-every-ms", "99"]);
	assert.equal(badGc.ok, false);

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
	options.hardCapGraceMs = 5_000; // 总上限 6s；force 窗 = min(3000ms, grace) = 3s → 优雅预算约 3s（W19 更正：原注释误写 min(1s,5s)=1s；r3：挂起钩子必须真实进入，不再只覆盖无预算 force 分支）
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

test("split 冻结负控：SIGSTOP 网关栈子进程 → 优雅路径超时 → 组强杀整棵树（mock 不孤儿）：FAIL、有界返回、冻结后采样 null、端口/runRoot/mock 全释放", async () => {
	const options = baseOptions();
	options.plannedDurationMs = 2_000;
	options.hardCapGraceMs = 4_000; // 总上限 6s；force 窗 3s → 优雅预算约 1s（起点见 local-soak-harness §7.7 口径）
	options.sampleIntervalMs = 500;
	options.splitProcess = true;
	const ctx: { childPid: number; runRoot: string; gatewayPort: number; mockPid: number } = { childPid: 0, runRoot: "", gatewayPort: 0, mockPid: 0 };
	options.hooks = {
		onGatewayChild: (c) => { ctx.childPid = c.pid; ctx.runRoot = c.runRoot; },
		onPorts: (p) => {
			ctx.gatewayPort = p.gatewayPort;
			// 评审 r2 P1 负控：ready 后冻结网关栈子进程（SIGTERM 无法被处理 → 优雅路径超时 → 组 SIGKILL）
			process.kill(ctx.childPid, "SIGSTOP");
			const kids = childPids(ctx.childPid);
			ctx.mockPid = kids[0] ?? 0;
		},
	};
	const start = Date.now();
	const report = await runSoak(options);
	const wall = Date.now() - start;
	assert.ok(wall <= 6_000 + 2_500, `必须在上限+小容差内返回（deadline 6s；实测 ${wall}ms）`);
	assert.equal(report.hardDeadlineExceeded, true);
	assert.equal(report.verdict.pass, false);
	assert.ok(report.totals.cleanupFailures >= 1, "优雅收束预算耗尽必须计清理失败");
	// 整棵树收束：子进程与它的 mock 都必须退出（SIGSTOP 下子进程无法自清理，mock 只能由组信号收束）
	await waitGone(ctx.childPid, 5_000);
	await waitGone(ctx.mockPid, 5_000);
	assert.equal(alive(ctx.mockPid), false, "mock 必须已退出（组强杀收束）");
	await assertPortRejected(ctx.gatewayPort);
	assert.equal(existsSync(ctx.runRoot), false, "临时 runRoot 已删");
	// 陈旧采样负控（评审 r2 P2）：冻结后末行停更 → 超过 2 个采样周期必须置 null，
	// 不把同一观测复制成新样本；冻结前（子进程首行落盘时）至少一个有效采样
	const samples = report.resources.samples;
	assert.ok(samples.some((s) => s.rssBytes !== null), "冻结前应有有效采样");
	for (const s of samples.slice(-2)) {
		assert.equal(s.rssBytes, null, "冻结 2 个周期后采样必须置 null（不冒充新样本）");
		assert.equal(s.gatewaySampleTMs ?? null, null, "陈旧采样不得携带子进程 tMs");
	}
});

test("split 启动中断负控（leader 冻结）：--import 拦截 ready 后 SIGSTOP → 启动拒绝，返回前 mock/端口/runRoot 全释放", async () => {
	await startupInterruptCase("SIGSTOP");
});

test("split 启动中断负控（leader 已 SIGKILL）：--import 拦截 ready 后 leader 自杀 → 启动拒绝，存活的 mock 被组收束、端口/runRoot 全释放", async () => {
	// 评审 r3 P1 场景本体：leader 已退且 ready 未交付（gatewayChildMockPid=null），
	// mock 与 leader 同组仍活 —— 收尾必须按组存在性清退，不得以 leader 存活为前提
	await startupInterruptCase("SIGKILL");
});

test("split 异常退出负控：子进程非零退出（--import 注入 exit 23）→ gatewayChildExit 计入恒定判据 FAIL、退出后采样 null、mock/runRoot/端口无遗留", async () => {
	const options = baseOptions();
	options.plannedDurationMs = 4_000;
	options.hardCapGraceMs = 3_000;
	options.sampleIntervalMs = 500;
	options.splitProcess = true;
	const ctx: { childPid: number; runRoot: string; gatewayPort: number; mockPid: number } = { childPid: 0, runRoot: "", gatewayPort: 0, mockPid: 0 };
	options.hooks = {
		onGatewayChild: (c) => { ctx.childPid = c.pid; ctx.runRoot = c.runRoot; },
		onPorts: (p) => {
			ctx.gatewayPort = p.gatewayPort;
			ctx.mockPid = childPids(ctx.childPid)[0] ?? 0;
		},
		// 评审 r2 P1 负控：不改文件，经 --import data: 注入「采样落盘 4 行后非零退出」。
		// 从采样算起而不是从启动算起：慢机器上启动就可能超过固定的秒数，父进程一次都采不到
		wrapGatewayChildCommand: (execPath, args) => {
			const { memFile } = JSON.parse(args.at(-1)!) as { memFile: string };
			const exitAfterSamples = `import { readFileSync } from "node:fs";
				setInterval(() => { try { if (readFileSync(${JSON.stringify(memFile)}, "utf8").split("\\n").length > 4) process.exit(23); } catch {} }, 50);`;
			return { execPath, args: ["--import", `data:text/javascript,${encodeURIComponent(exitAfterSamples)}`, ...args] };
		},
	};
	const report = await runSoak(options);
	assert.equal(report.verdict.pass, false, "子进程非零退出必须 FAIL");
	const exitKey = Object.keys(report.totals.errors).find((k) => k.startsWith("gatewayChildExit"));
	assert.ok(exitKey !== undefined, `gatewayChildExit 必须入 errors：${JSON.stringify(report.totals.errors)}`);
	assert.ok(report.totals.errors[exitKey!] === 1);
	const errorsTotal = report.verdict.criteria.find((c) => c.name === "errorsTotal")!;
	assert.equal(errorsTotal.pass, false, "恒定失败判据必须拦截");
	assert.equal(exitCodeForReport(report), 1, "FAIL 映射非零退出码");
	// 子进程退出后的采样：readChildSample 退出检查 → null（不冒充数值）
	const samples = report.resources.samples;
	assert.ok(samples.some((s) => s.rssBytes !== null), "退出前应有有效采样");
	for (const s of samples.slice(-2)) assert.equal(s.rssBytes, null, "子进程退出后采样必须置 null");
	// 无孤儿：子进程的 mock（随其 exit 兜底/父进程组收束）必须已退出；runRoot/端口释放
	await waitGone(ctx.childPid, 5_000);
	await waitGone(ctx.mockPid, 5_000);
	assert.equal(alive(ctx.mockPid), false, "mock 必须已退出");
	await assertPortRejected(ctx.gatewayPort);
	assert.equal(existsSync(ctx.runRoot), false, "临时 runRoot 已删");
});

test("win32 平台拒绝负控（runSoak）：splitProcess + 平台内存改写为 win32 → 创建任何资源前拒绝，无目录/进程/端口遗留", async () => {
	// 评审 r4 P1：split-process 仅支持 POSIX——win32 必须在第一项资源（runRoot）创建之前拒绝
	const realDesc = Object.getOwnPropertyDescriptor(process, "platform")!;
	const before = soakTmpDirs();
	Object.defineProperty(process, "platform", { ...realDesc, value: "win32" });
	let rejected: unknown = null;
	try {
		const options = baseOptions();
		options.splitProcess = true;
		await runSoak(options);
	} catch (err) {
		rejected = err;
	} finally {
		Object.defineProperty(process, "platform", realDesc); // finally 恢复：断言失败也不影响后续测试
	}
	assert.ok(rejected !== null, "win32 + splitProcess 必须 runSoak 拒绝");
	assert.ok(/仅支持 POSIX/.test(String((rejected as Error).message)), `拒绝原因须写明 POSIX 限制：${String((rejected as Error).message)}`);
	assert.deepEqual(soakTmpDirs(), before, "拒绝必须先于 runRoot 创建——无目录遗留（端口/子进程在其后，必然未创建）");
});

test("win32 平台拒绝负控（CLI）：--import 注入平台改 win32 → 创建任何资源前非零退出，stderr 写明 POSIX 限制，无目录遗留", async () => {
	const before = soakTmpDirs();
	// --import data: 在主进程加载 soak.ts 之前内存改写 platform（不改文件，同子进程注入口径）
	const injection = "Object.defineProperty(process,'platform',{value:'win32'});";
	const r = spawnSync(process.execPath, [
		"--import", `data:text/javascript,${encodeURIComponent(injection)}`,
		SOAK, "--split-process", "--duration", "45s",
	], { encoding: "utf8", timeout: 60_000 });
	assert.equal(r.status, 1, `CLI 必须非零退出拒绝（实测 status=${r.status} stderr=${r.stderr?.slice(0, 200)}）`);
	assert.ok(/仅支持 POSIX/.test(r.stderr ?? ""), `stderr 须写明 POSIX 限制：${r.stderr?.slice(0, 300)}`);
	assert.deepEqual(soakTmpDirs(), before, "CLI 拒绝不得创建任何 runRoot");
});
