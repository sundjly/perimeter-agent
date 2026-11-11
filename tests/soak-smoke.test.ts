import assert from "node:assert/strict";
import net from "node:net";
import { spawn, type ChildProcess } from "node:child_process";
import { existsSync, mkdtempSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import { fileURLToPath } from "node:url";

/**
 * W18 soak harness 有界冒烟：N=2、~13s 墙钟、必须 <60s 内结束。
 * r1（docs/reviews/codex-local-soak-harness-round-1.md 第 6 条）：
 * - outDir 在 finally 清理（任何断言失败/超时都不遗留）；
 * - 超时先有界优雅关闭（SIGTERM→等退出→SIGKILL），再清理明确归属的进程树并等待；
 * - 断言本次 mock PID、runRoot、网关端口均已释放；
 * - reconnect-every=1：游标重连保留 sessionId，重连数≈完成 prompt 数 − 显式终止数。
 * r2（round-2 第 3 条）：runRoot/PID/端口提升到外层记录；所有异常共用同一条
 * TERM→等待→KILL→等待退出收束链。
 * r3（round-3 问题 2）：SIGKILL 强杀路径 harness 的 finally 不执行——外层在确认退出后
 * 兜底 rmSync 已记录的本次专属 runRoot 再核验；收束、清理、核验放进互不跳过的 finally 链，
 * 核验失败单独记录、不覆盖原始失败；并以 SIGSTOP 冻结 harness + 注入异常的负控真实触发
 * SIGKILL 分支（断言冻结下 runRoot 仍在 → 外层清理后核验已删）。
 */
const REPO = fileURLToPath(new URL("..", import.meta.url));
const SOAK = join(REPO, "scripts/soak.ts");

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

async function portClosed(port: number, timeoutMs = 5_000): Promise<boolean> {
	const start = Date.now();
	while (Date.now() - start < timeoutMs) {
		const open = await new Promise<boolean>((resolve) => {
			const sock = net.connect({ port, host: "127.0.0.1" });
			sock.once("connect", () => { sock.destroy(); resolve(true); });
			sock.once("error", () => resolve(false));
		});
		if (!open) return true;
		await new Promise((r) => setTimeout(r, 200));
	}
	return false;
}

const sleep = (ms: number): Promise<void> => new Promise((r) => setTimeout(r, ms));

/** 所有异常共用的有界收束：TERM→等待退出（termGraceMs）→KILL→等待退出；返回是否升级到了 SIGKILL */
async function boundedStop(child: ChildProcess, termGraceMs = 10_000): Promise<"exited" | "killed"> {
	if (child.exitCode !== null || child.signalCode !== null) return "exited"; // 已退出（正常退出 signalCode 为 null，任一非空即已死）
	child.kill("SIGTERM");
	const graceful = await Promise.race([
		new Promise<boolean>((r) => child.once("exit", () => r(true))),
		sleep(termGraceMs).then(() => false),
	]);
	if (!graceful) child.kill("SIGKILL");
	await new Promise<void>((r) => {
		if (child.exitCode !== null || child.signalCode !== null) r();
		else child.once("exit", () => r());
	});
	return graceful ? "exited" : "killed";
}

/** 轮询 stderr 直到 mock pid/网关端口/runRoot 全部出现（10s 上限或子进程已退） */
async function waitStartupRefs(stderrBox: { value: string }, child: ChildProcess): Promise<{
	mockPid: number | null; gwPort: number | null; runRoot: string | null;
}> {
	const start = Date.now();
	const grab = (): { m: RegExpExecArray | null; p: RegExpExecArray | null; r: RegExpExecArray | null } => ({
		m: /mock 模型 pid (\d+)/.exec(stderrBox.value),
		p: /127\.0\.0\.1:(\d+)/.exec(stderrBox.value),
		r: /runRoot (\S+)/.exec(stderrBox.value),
	});
	let refs = grab();
	while ((refs.m === null || refs.p === null || refs.r === null) && Date.now() - start < 10_000 && child.exitCode === null) {
		await sleep(100);
		refs = grab();
	}
	return {
		mockPid: refs.m === null ? null : Number(refs.m[1]),
		gwPort: refs.p === null ? null : Number(refs.p[1]),
		runRoot: refs.r === null ? null : refs.r[1] ?? null,
	};
}

test("soak harness smoke: bounded run, clean report, no leftover pid/dir/port", async () => {
	const outDir = mkdtempSync(join(tmpdir(), "soak-smoke-"));
	const args = [
		SOAK,
		"--sessions", "2",
		"--duration", "12s",
		"--sample-interval", "1000",
		"--prompt-interval", "150",
		"--reconnect-every", "1",
		"--end-every", "4",
		"--output", outDir,
	];
	// 外层记录本次拥有的资源（runRoot/PID/端口）：任何异常路径都能收束与核验（评审 r2 P2）
	let child: ChildProcess | null = null;
	let mockPid: number | null = null;
	let gwPort: number | null = null;
	let runRoot: string | null = null;
	const stderrBox = { value: "" };
	let failure: unknown; // 原始失败（优先上抛，不被核验断言覆盖）
	try {
		try {
			child = spawn(process.execPath, args, { stdio: ["ignore", "pipe", "pipe"] });
			child.stderr?.on("data", (d: Buffer) => { stderrBox.value += String(d); });
			// 从 stderr 提取本次 mock PID 与网关端口（负控可观测性输出）
			const refs = await waitStartupRefs(stderrBox, child!);
			mockPid = refs.mockPid;
			gwPort = refs.gwPort;
			runRoot = refs.runRoot;
			assert.ok(mockPid !== null, `stderr 应含 mock pid：${stderrBox.value.slice(-500)}`);
			assert.ok(gwPort !== null, `stderr 应含网关端口：${stderrBox.value.slice(-500)}`);
			assert.ok(runRoot !== null, `stderr 应含 runRoot：${stderrBox.value.slice(-500)}`);

			// 有界等待退出（40s 内未退 → 断言失败 → finally 有界收束 TERM→KILL）
			const exit = await Promise.race([
				new Promise<{ code: number | null; signal: NodeJS.Signals | null }>((resolve) => {
					child!.once("exit", (code, signal) => resolve({ code, signal }));
				}),
				sleep(40_000).then(() => null),
			]);
			assert.ok(exit !== null, "子进程必须在 40s 内退出（超时走 finally 有界收束）");
			assert.equal(exit!.code, 0, `exit code, stderr: ${stderrBox.value.slice(-2000)}`);
			assert.equal(exit!.signal, null);

			const report = JSON.parse(readFileSync(join(outDir, "report.json"), "utf8")) as {
				runId: string;
				plannedDurationMs: number;
				actualDurationMs: number;
				totals: { promptsSent: number; promptsCompleted: number; promptsAbandoned: number; cleanupFailures: number; errors: Record<string, number>; reconnects: number; sessionEnds: number; sessionsCreated: number; unhandledRejection: number; uncaughtException: number };
				latency: { ttft: { p95: number } | null; reconnectOperable: { p95: number } | null };
				resources: { samples: unknown[] };
				declaration: string[];
				verdict: { pass: boolean; criteria: Array<{ name: string; pass: boolean }> };
				config: Record<string, unknown>;
			};
			assert.ok(report.actualDurationMs >= 10_000, "must run the planned duration");
			assert.ok(report.actualDurationMs < 55_000, "must stay bounded");
			assert.equal(report.totals.promptsSent, report.totals.promptsCompleted);
			assert.ok(report.totals.promptsCompleted > 0);
			assert.ok(report.totals.errors && Object.keys(report.totals.errors).length === 0, `errors 必须为空：${JSON.stringify(report.totals.errors)}`);
			// reconnect-every=1：每个完成 prompt 后同会话游标重连（end 轮也先重连再终止）；
			// 重连数 ≈ 完成 − 显式终止（边界裕量 2×并发）
			assert.ok(report.totals.reconnects > 0, "cursor reconnects must happen");
			assert.ok(report.totals.sessionEnds > 0, "explicit session.end must happen");
			assert.ok(
				report.totals.reconnects >= report.totals.promptsCompleted - report.totals.sessionEnds - 2 * 2,
				`重连数必须≈完成数：reconnects=${report.totals.reconnects} completed=${report.totals.promptsCompleted} ends=${report.totals.sessionEnds}`,
			);
			assert.ok(report.totals.sessionsCreated >= 2);
			assert.equal(report.totals.unhandledRejection, 0);
			assert.equal(report.totals.uncaughtException, 0);
			assert.ok(report.latency.ttft !== null);
			assert.ok(report.latency.reconnectOperable !== null);
			assert.ok(report.resources.samples.length >= 8);
			assert.ok(report.declaration.length >= 5);
			assert.equal(report.verdict.pass, true);
			assert.ok(report.verdict.criteria.every((c) => c.pass));
			// no tokens/secrets in evidence
			const raw = JSON.stringify(report);
			assert.ok(!raw.includes(GW_TOKEN_HINT) && !raw.includes('"token":'), "no token key in report");
			assert.ok(readFileSync(join(outDir, "summary.md")).length > 100);

			// 本次拥有的资源确认释放（评审 r1 第 6 条）：mock PID、runRoot、端口
			// （此断言验证 harness 自身清理；外层兜底清理在 finally，强杀路径由它兜住）
			await waitGone(mockPid!, 5_000);
			assert.equal(alive(mockPid!), false, "mock 子进程必须已退出");
			assert.ok(await portClosed(gwPort!, 5_000), "网关端口必须已释放");
			assert.equal(existsSync(runRoot!), false, "本次临时 runRoot 已删（精确路径断言，不受并行测试干扰）");
		} catch (err) {
			failure = err; // 先收束清理再上抛，避免 finally 断言遮蔽原始失败
		}
	} finally {
		// 收束 → 清理 → 核验：互不跳过的 finally 链（评审 r3 P2）
		if (child) { try { await boundedStop(child); } catch { /* 收束失败由下方核验暴露 */ } }
		if (mockPid !== null && alive(mockPid)) { try { process.kill(mockPid, "SIGKILL"); } catch { /* 已退出 */ } }
		if (mockPid !== null) await waitGone(mockPid, 5_000).catch(() => { /* 由核验断言兜底 */ });
		// SIGKILL 强杀路径 harness 的 finally 不执行 → 外层兜底删除已记录的本次专属 runRoot
		if (runRoot !== null) { try { rmSync(runRoot, { recursive: true, force: true }); } catch { /* 由核验断言兜底 */ } }
		try { rmSync(outDir, { recursive: true, force: true }); } catch { /* 由核验断言兜底 */ }
		// 核验（finally 内不跳过；失败单独记录，不覆盖原始失败）
		try {
			if (mockPid !== null) assert.equal(alive(mockPid), false, "mock 子进程必须已退出（含异常路径）");
			if (gwPort !== null) assert.ok(await portClosed(gwPort, 5_000), "网关端口必须已释放（含异常路径）");
			if (runRoot !== null) assert.equal(existsSync(runRoot), false, "本次 runRoot 已删（含异常路径；强杀路径由外层兜底清理）");
			assert.equal(existsSync(outDir), false, "outDir 已删（含异常路径）");
		} catch (err) {
			if (failure === undefined) failure = err; // 无原始失败时才作为测试失败上抛
		}
	}
	if (failure !== undefined) throw failure;
});

test("soak smoke 异常兜底负控：SIGSTOP 冻结 harness → 注入异常 → TERM 超时真实走 SIGKILL 分支 → 外层兜底清理 runRoot", async () => {
	const outDir = mkdtempSync(join(tmpdir(), "soak-smoke-"));
	const args = [
		SOAK,
		"--sessions", "1",
		"--duration", "6s",
		"--sample-interval", "500",
		"--prompt-interval", "150",
		"--output", outDir,
	];
	let child: ChildProcess | null = null;
	let mockPid: number | null = null;
	let gwPort: number | null = null;
	let runRoot: string | null = null;
	let runRootStillThere = false; // 冻结下 runRoot 必须仍在（证明兜底真实必要）
	let stopMode: "exited" | "killed" | null = null;
	const stderrBox = { value: "" };
	let failure: unknown; // 更早的真实失败（引用缺失等）优先上抛
	let killPathArmed = false; // 已到达注入点：注入异常属预期，不算测试失败
	let cleanupFailure: unknown; // 收束/核验失败，不覆盖原始失败
	try {
		try {
			child = spawn(process.execPath, args, { stdio: ["ignore", "pipe", "pipe"] });
			child.stderr?.on("data", (d: Buffer) => { stderrBox.value += String(d); });
			const refs = await waitStartupRefs(stderrBox, child!);
			mockPid = refs.mockPid;
			gwPort = refs.gwPort;
			runRoot = refs.runRoot;
			assert.ok(mockPid !== null, `stderr 应含 mock pid：${stderrBox.value.slice(-500)}`);
			assert.ok(gwPort !== null, `stderr 应含网关端口：${stderrBox.value.slice(-500)}`);
			assert.ok(runRoot !== null, `stderr 应含 runRoot：${stderrBox.value.slice(-500)}`);
			// 冻结 harness：SIGTERM 无法被处理 → 公共收束链 TERM 等待超时 → 真实升级 SIGKILL
			process.kill(child.pid!, "SIGSTOP");
			killPathArmed = true;
			throw new Error("负控注入：启动后异常（验证 SIGKILL 兜底路径）");
		} catch (err) {
			failure = err; // 注入异常落入 finally 收束链，不作为测试失败
		}
	} finally {
		// 收束 → 清理 → 核验：互不跳过的 finally 链（评审 r3 P2 第 2 条负控）
		if (child) { try { stopMode = await boundedStop(child, 2_000); } catch { /* 由核验断言兜底 */ } }
		if (mockPid !== null && alive(mockPid)) { try { process.kill(mockPid, "SIGKILL"); } catch { /* 已退出 */ } }
		if (mockPid !== null) await waitGone(mockPid, 5_000).catch(() => { /* 由核验断言兜底 */ });
		// SIGSTOP 冻结下 harness 的 finally 不执行：此刻 runRoot 必须仍在（SIGKILL 分支真实触发的前提）
		if (runRoot !== null) runRootStillThere = existsSync(runRoot);
		// SIGKILL 后 harness 无法自清 → 外层兜底删除已记录的本次专属 runRoot 再核验
		if (runRoot !== null) { try { rmSync(runRoot, { recursive: true, force: true }); } catch { /* 由核验断言兜底 */ } }
		try { rmSync(outDir, { recursive: true, force: true }); } catch { /* 由核验断言兜底 */ }
		try {
			assert.equal(stopMode, "killed", "SIGSTOP 下 TERM 必须等待超时并升级 SIGKILL（真实触发强杀分支）");
			assert.equal(child?.signalCode, "SIGKILL", "harness 必须死于 SIGKILL");
			assert.equal(runRootStillThere, true, "SIGSTOP 冻结下 harness 无法自清，runRoot 必须仍在（证明外层兜底真实必要）");
			if (mockPid !== null) assert.equal(alive(mockPid), false, "mock 子进程必须已退出（外层兜底）");
			if (gwPort !== null) assert.ok(await portClosed(gwPort, 5_000), "网关端口必须已释放");
			if (runRoot !== null) assert.equal(existsSync(runRoot), false, "本次 runRoot 必须由外层兜底清理");
			assert.equal(existsSync(outDir), false, "outDir 已删");
		} catch (err) {
			cleanupFailure = err;
		}
	}
	// 更早的真实失败（如启动引用缺失）优先原样上抛；注入异常本身不算失败
	if (!killPathArmed && failure !== undefined) throw failure;
	assert.ok(killPathArmed, "未到达注入点：负控未真实执行");
	assert.equal(cleanupFailure, undefined, `收束/核验失败：${String(cleanupFailure)}`);
});

test("soak smoke（W19 split-process）：网关栈在子进程、采样取子进程、gc 对照生效、收束无孤儿/遗留", async () => {
	const outDir = mkdtempSync(join(tmpdir(), "soak-smoke-split-"));
	const args = [
		SOAK,
		"--sessions", "2",
		"--duration", "12s",
		"--sample-interval", "1000",
		"--prompt-interval", "150",
		"--reconnect-every", "1",
		"--end-every", "4",
		"--split-process",
		"--gc-every-ms", "3000",
		"--output", outDir,
	];
	let child: ChildProcess | null = null;
	let gwChildPid: number | null = null;
	let childMockPid: number | null = null;
	let gwPort: number | null = null;
	let runRoot: string | null = null;
	const stderrBox = { value: "" };
	let failure: unknown;
	try {
		try {
			child = spawn(process.execPath, args, { stdio: ["ignore", "pipe", "pipe"] });
			child.stderr?.on("data", (d: Buffer) => { stderrBox.value += String(d); });
			// split 模式 stderr 无「mock 模型 pid」行，改抓网关栈子进程与子进程 mock pid
			const start = Date.now();
			const refs = () => ({
				c: /网关栈子进程 pid (\d+)/.exec(stderrBox.value),
				m: /mock (\d+)）/.exec(stderrBox.value),
				p: /127\.0\.0\.1:(\d+)/.exec(stderrBox.value),
				r: /runRoot (\S+)/.exec(stderrBox.value),
			});
			let rr = refs();
			while ((rr.c === null || rr.m === null || rr.p === null || rr.r === null) && Date.now() - start < 10_000 && child.exitCode === null) {
				await sleep(100);
				rr = refs();
			}
			gwChildPid = rr.c === null ? null : Number(rr.c[1]);
			childMockPid = rr.m === null ? null : Number(rr.m[1]);
			gwPort = rr.p === null ? null : Number(rr.p[1]);
			runRoot = rr.r === null ? null : rr.r[1] ?? null;
			assert.ok(gwChildPid !== null, `stderr 应含网关栈子进程 pid：${stderrBox.value.slice(-500)}`);
			assert.ok(childMockPid !== null, `stderr 应含子进程 mock pid：${stderrBox.value.slice(-500)}`);
			assert.ok(gwPort !== null, `stderr 应含网关端口：${stderrBox.value.slice(-500)}`);
			assert.ok(runRoot !== null, `stderr 应含 runRoot：${stderrBox.value.slice(-500)}`);
			assert.notEqual(gwChildPid, process.pid, "网关栈子进程不得是测试进程自身");

			const exit = await Promise.race([
				new Promise<{ code: number | null; signal: NodeJS.Signals | null }>((resolve) => {
					child!.once("exit", (code, signal) => resolve({ code, signal }));
				}),
				sleep(40_000).then(() => null),
			]);
			assert.ok(exit !== null, "子进程必须在 40s 内退出");
			assert.equal(exit!.code, 0, `exit code, stderr: ${stderrBox.value.slice(-2000)}`);
			assert.equal(exit!.signal, null);

			const report = JSON.parse(readFileSync(join(outDir, "report.json"), "utf8")) as {
				config: { splitProcess: boolean; gcEveryMs: number | null; gatewayPid: number };
				totals: { promptsSent: number; promptsCompleted: number; errors: Record<string, number>; cleanupFailures: number; reconnects: number; sessionEnds: number; unhandledRejection: number; uncaughtException: number };
				resources: { samples: Array<{ rssBytes: number | null; heapUsedBytes: number | null; heapTotalBytes: number | null; externalBytes: number | null; sqliteWalBytes: number | null; gatewaySessions: number | null }> };
				declaration: string[];
				verdict: { pass: boolean };
			};
			assert.equal(report.config.splitProcess, true, "报告必须标记 splitProcess");
			assert.equal(report.config.gcEveryMs, 3_000);
			assert.equal(report.config.gatewayPid, gwChildPid, "报告 gatewayPid 必须是网关栈子进程 pid");
			assert.equal(report.totals.promptsSent, report.totals.promptsCompleted);
			assert.ok(Object.keys(report.totals.errors).length === 0);
			assert.equal(report.totals.cleanupFailures, 0);
			assert.equal(report.totals.unhandledRejection, 0);
			assert.equal(report.totals.uncaughtException, 0);
			assert.ok(report.totals.reconnects > 0 && report.totals.sessionEnds > 0);
			assert.ok(report.resources.samples.length >= 8, "采样数必须覆盖 run 时长");
			// 采样必须来自子进程：RSS/heap/WAL 字段非 null（子进程首行即落盘）
			for (const s of report.resources.samples) {
				assert.ok(s.rssBytes !== null, "split 模式 RSS 必须采到子进程值（null 即探针失败）");
				assert.ok(s.heapUsedBytes !== null && s.heapTotalBytes !== null && s.externalBytes !== null);
				assert.ok(s.sqliteWalBytes !== null);
				assert.ok(s.gatewaySessions !== null);
			}
			assert.ok(report.declaration.some((d) => d.includes("split-process")), "声明必须标注 split 采样口径");
			assert.equal(report.verdict.pass, true);

			// 子进程、子进程 mock、端口、runRoot 全部确认释放（子进程内部 mock 不孤儿化）
			await waitGone(gwChildPid!, 5_000);
			await waitGone(childMockPid!, 5_000);
			assert.ok(await portClosed(gwPort!, 5_000), "网关端口必须已释放");
			assert.equal(existsSync(runRoot!), false, "本次临时 runRoot 已删");
		} catch (err) {
			failure = err;
		}
	} finally {
		if (child) { try { await boundedStop(child); } catch { /* 由核验断言兜底 */ } }
		for (const pid of [gwChildPid, childMockPid]) {
			if (pid !== null && alive(pid)) { try { process.kill(pid, "SIGKILL"); } catch { /* 已退出 */ } }
			if (pid !== null) await waitGone(pid, 5_000).catch(() => { /* 由核验断言兜底 */ });
		}
		if (runRoot !== null) { try { rmSync(runRoot, { recursive: true, force: true }); } catch { /* 由核验断言兜底 */ } }
		try { rmSync(outDir, { recursive: true, force: true }); } catch { /* 由核验断言兜底 */ }
		try {
			if (gwChildPid !== null) assert.equal(alive(gwChildPid), false, "网关栈子进程必须已退出（含异常路径）");
			if (childMockPid !== null) assert.equal(alive(childMockPid), false, "子进程 mock 必须已退出（含异常路径）");
			if (gwPort !== null) assert.ok(await portClosed(gwPort, 5_000), "网关端口必须已释放（含异常路径）");
			if (runRoot !== null) assert.equal(existsSync(runRoot), false, "本次 runRoot 已删（含异常路径）");
			assert.equal(existsSync(outDir), false, "outDir 已删（含异常路径）");
		} catch (err) {
			if (failure === undefined) failure = err;
		}
	}
	if (failure !== undefined) throw failure;
});

const GW_TOKEN_HINT = "Bearer soak";
