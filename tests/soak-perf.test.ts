import assert from "node:assert/strict";
import { spawn, type ChildProcess } from "node:child_process";
import { existsSync, mkdtempSync, readFileSync, rmSync } from "node:fs";
import net from "node:net";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import { fileURLToPath } from "node:url";
import { renderSummary } from "../scripts/soak-report.ts";
import { parseSoakArgs } from "../scripts/soak.ts";
import {
	CpuMeter,
	EluMeter,
	GatewayChildPerfReader,
	LoopDelayWindow,
	nullPerfSample,
	parseChildPerfLines,
	parsePsTimeToMs,
	TimingWindow,
	timedAuditLog,
	type GatewayChildPerfLine,
} from "../scripts/soak-perf.ts";
import { computeChildPerfCoverage } from "../scripts/soak-report.ts";
import { AuditLog } from "../src/audit/log.ts";

/**
 * W21（scaling-bottleneck）：逐组件指标采集的守卫。
 *
 * 验收口径：
 * 1. 采样字段存在：--perf 开启时 perf 对象齐全、端到端有数（E2E split 短跑）；
 * 2. null 不冒充数值：无观测/禁用/探针失败一律 null（本文件各单测 + perf 关闭 E2E）；
 * 3. 关闭开关零开销路径：LoopDelayWindow(false) 不建直方图、parse 无 --perf、
 *    E2E perf 关闭时全部样本 perf=null（不采、不探、不包审计）；
 * 4. 区间指标恰好一次（评审 r2 P2-1）：重复读取不重复计数、序号缺口计数不丢累计、
 *    收尾补采后区间和=累计差分、busy 分母=子进程覆盖窗墙钟。
 * 判定逻辑与阈值未动（evaluateSoak 不看 perf），由 soak-report.test 既有用例钉住。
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

const sleep = (ms: number): Promise<void> => new Promise((r) => setTimeout(r, ms));

async function portClosed(port: number, timeoutMs = 5_000): Promise<boolean> {
	const start = Date.now();
	while (Date.now() - start < timeoutMs) {
		const open = await new Promise<boolean>((resolve) => {
			const sock = net.connect({ port, host: "127.0.0.1" });
			sock.once("connect", () => { sock.destroy(); resolve(true); });
			sock.once("error", () => resolve(false));
		});
		if (!open) return true;
		await sleep(200);
	}
	return false;
}

/** 有界收束：TERM → 等 → KILL（soak-smoke 同款纪律） */
async function boundedStop(child: ChildProcess, termGraceMs = 10_000): Promise<void> {
	if (child.exitCode !== null || child.signalCode !== null) return;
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
}

test("parsePsTimeToMs: darwin/linux 形态、带天、垃圾输入", () => {
	assert.equal(parsePsTimeToMs("0:03.14"), 3140); // darwin 分:秒.厘秒
	assert.equal(parsePsTimeToMs(" 12:20.5 "), 740_500); // darwin 12分20.5秒
	assert.equal(parsePsTimeToMs("00:03"), 3000); // linux 分:秒
	assert.equal(parsePsTimeToMs("00:00:03"), 3000); // linux 时:分:秒
	assert.equal(parsePsTimeToMs("00:00:03.14"), 3140);
	assert.equal(parsePsTimeToMs("1-02:03:04"), 93784_000); // 带（天-）
	assert.equal(parsePsTimeToMs(""), null);
	assert.equal(parsePsTimeToMs("nope"), null);
	assert.equal(parsePsTimeToMs("1:2:3:4"), null); // 4 段不认
	assert.equal(parsePsTimeToMs("-1:00"), null);
});

test("TimingWindow: 累计快照不清零，percentiles 逐窗清缓冲；空窗=null（不冒充0）", () => {
	const win = new TimingWindow();
	assert.deepEqual(win.snapshot(), { count: 0, sumMs: 0 });
	assert.deepEqual(win.percentiles(), { p50Ms: null, p99Ms: null });
	for (const ms of [1, 2, 3, 4, 100]) win.record(ms);
	assert.deepEqual(win.snapshot(), { count: 5, sumMs: 110 }); // 累计快照不被 percentiles 清掉
	const p = win.percentiles();
	assert.equal(p.p50Ms, 3);
	assert.equal(p.p99Ms, 96.16); // (n-1)*0.99=3.96 → 4 + 0.96*(100-4)
	// percentiles 即开新窗；累计 count/sum 不受影响（差分口径保持精确）
	assert.deepEqual(win.percentiles(), { p50Ms: null, p99Ms: null });
	assert.deepEqual(win.snapshot(), { count: 5, sumMs: 110 });
	// CAP 之上 count/sum 仍精确（分位只基于缓冲样本）
	const cap = new TimingWindow();
	for (let i = 0; i < TimingWindow.CAP + 10; i++) cap.record(1);
	assert.equal(cap.snapshot().count, TimingWindow.CAP + 10);
	assert.equal(cap.percentiles().p50Ms, 1);
});

test("LoopDelayWindow: disabled 不建直方图（零开销路径），enabled 有观测后非 null 并自动清窗", async () => {
	const off = new LoopDelayWindow(false);
	assert.equal(off.enabled, false);
	assert.deepEqual(off.sample(), { p50Ms: null, p99Ms: null });
	const on = new LoopDelayWindow(true);
	assert.equal(on.enabled, true);
	let out = on.sample();
	let tries = 0;
	// 空闲进程首拍可能无观测（null 合法）：制造事件循环翻转后重试
	while (out.p50Ms === null && tries < 20) {
		for (let i = 0; i < 5; i++) await sleep(3);
		out = on.sample();
		tries++;
	}
	assert.ok(out.p50Ms !== null, `20 轮事件循环活动后直方图仍无观测`);
	assert.ok(out.p99Ms !== null && out.p99Ms >= out.p50Ms!);
	assert.ok(out.p50Ms >= 0);
});

test("CpuMeter/EluMeter: 首拍无区间=null（不冒充），随后有数且落在合法范围；EluMeter 累计忙时单调", async () => {
	const cpu = new CpuMeter();
	const first = cpu.sample();
	assert.equal(first.util, null);
	assert.ok(first.userMs >= 0);
	const busyStart = performance.now();
	while (performance.now() - busyStart < 40) { /* 同步忙等制造 CPU 占用 */ }
	const second = cpu.sample();
	assert.ok(second.util !== null && second.util > 0, `忙等后 util 应 >0：${second.util}`);
	assert.ok(second.userMs >= first.userMs);

	const elu = new EluMeter();
	assert.equal(elu.sample(), null);
	for (let i = 0; i < 5; i++) await sleep(2);
	const v = elu.sample();
	assert.ok(v !== null && v >= 0 && v <= 1, `ELU 应在 [0,1]：${v}`);
	const a = elu.snapshotActiveMs();
	for (let i = 0; i < 5; i++) await sleep(2);
	const b = elu.snapshotActiveMs();
	assert.ok(b >= a, `累计忙时应单调不减：${a} -> ${b}`);
});

/** 合成子进程采样行（累计快照 + 逐窗分位） */
function childLine(seq: number, tMs: number, cum: { cpu: number; active: number; count: number; sumMs: number }, p99 = 10): GatewayChildPerfLine {
	return {
		seq, tMs,
		gwCpuUserMs: cum.cpu, gwCpuSystemMs: 0, gwEluActiveMs: cum.active,
		auditCount: cum.count, auditSumMs: cum.sumMs,
		mAuditCount: 0, mAuditSumMs: 0,
		gwDelayP50Ms: p99 / 2, gwDelayP99Ms: p99,
		auditP50Ms: p99 / 2, auditP99Ms: p99,
		mAuditP50Ms: null, mAuditP99Ms: null,
	};
}

function gatewayNulls(perf: Record<string, unknown>): boolean {
	return ["gwCpuUtil", "gwElu", "gwDelayP50Ms", "gwDelayP99Ms", "auditCount", "auditSumMs", "auditP50Ms", "auditP99Ms", "mAuditCount", "mAuditSumMs"]
		.every((k) => perf[k] === null);
}

const NOW = 1_000_000;

function makeLines(): GatewayChildPerfLine[] {
	return [
		childLine(0, 0, { cpu: 100, active: 0, count: 0, sumMs: 0 }),
		childLine(1, 2000, { cpu: 300, active: 800, count: 10, sumMs: 50 }, 10),
		childLine(2, 4000, { cpu: 500, active: 1600, count: 20, sumMs: 120 }, 20),
		childLine(3, 6000, { cpu: 600, active: 2000, count: 25, sumMs: 150 }, 30),
	];
}

test("GatewayChildPerfReader: 首拍只报累计、区间差分正确（CPU util/ELU/审计）", () => {
	const r = new GatewayChildPerfReader();
	const c1 = r.consume([makeLines()[0]!], NOW, 4000);
	assert.equal(c1.newLines.length, 1);
	assert.equal(c1.merged.gwCpuUserMs, 100); // 累计可报
	assert.equal(c1.merged.gwCpuUtil, null); // 首拍无区间=null 不冒充
	assert.equal(c1.merged.gwElu, null);
	assert.equal(c1.merged.auditCount, null);
	assert.ok(c1.fresh);
	const c2 = r.consume(makeLines(), NOW + 100, 4000);
	assert.equal(c2.newLines.length, 3); // seq 1,2,3 新消费（0 已消费去重）
	assert.equal(c2.gaps, 0);
	// 区间 = 基行(seq0) → 末行(seq3)：Δcpu=(600-100)/6000ms、Δactive=2000/6000ms
	assert.ok(Math.abs(c2.merged.gwCpuUtil! - 500 / 6000) < 1e-12);
	assert.ok(Math.abs(c2.merged.gwElu! - 2000 / 6000) < 1e-12);
	assert.equal(c2.merged.auditCount, 25); // Δ累计
	assert.ok(Math.abs(c2.merged.auditSumMs! - 150) < 1e-9);
	assert.equal(c2.merged.auditP99Ms, 30); // 分位取末行窗口值
	assert.equal(c2.merged.mAuditCount, 0); // Δ累计为 0 也是实数（count 0 不冒充 null）
	// 首拍多行：区间 = 批内首末行差分（与覆盖窗逐对差分对齐，评审 r2 P2-1 总量守恒）
	const r2 = new GatewayChildPerfReader();
	const first = makeLines();
	const cFirst = r2.consume([first[0]!, first[1]!], NOW, 4000);
	assert.equal(cFirst.newLines.length, 2);
	assert.ok(Math.abs(cFirst.merged.gwCpuUtil! - 200 / 2000) < 1e-12); // Δcpu=(300-100)/2000ms
	assert.equal(cFirst.merged.auditCount, 10); // cum(seq1)−cum(seq0)
	assert.equal(cFirst.merged.auditP99Ms, 10); // 分位取批末行窗口值
});

test("GatewayChildPerfReader: 重复读取不重复计数（同拍重喂/整文件重读/重复行）", () => {
	const r = new GatewayChildPerfReader();
	const lines = makeLines();
	const all = [...lines, lines[3]!, lines[3]!]; // 子进程行重复（协议异常）也应去重
	const c1 = r.consume(all, NOW, 4000);
	assert.equal(c1.newLines.length, 4);
	assert.equal(c1.gaps, 0);
	const total = c1.merged.auditCount;
	// 重复读取同一完整文件：无新行、区间字段全 null（不把旧观测复制成新样本）
	const c2 = r.consume(all, NOW + 100, 4000);
	assert.equal(c2.newLines.length, 0);
	assert.equal(c2.gaps, 0);
	assert.ok(gatewayNulls(c2.merged as unknown as Record<string, unknown>), "重复读取拍不得再报区间值");
	assert.equal(c2.merged.gwCpuUserMs, null);
	// 累计总量不因重复读取膨胀：新窗口只差分一次
	const c3 = r.consume([...all, childLine(4, 8000, { cpu: 700, active: 2400, count: 30, sumMs: 200 })], NOW + 200, 4000);
	assert.equal(c3.newLines.length, 1);
	assert.equal(c3.merged.auditCount, 5); // Δ = cum(seq4)−cum(seq3) = 30−25，与重复读取次数无关
});

test("GatewayChildPerfReader: 序号缺口计数、跨行差分归并、缺口窗分位不伪造", () => {
	const r = new GatewayChildPerfReader();
	const c0 = r.consume([makeLines()[0]!, makeLines()[1]!], NOW, 8000); // seq0、seq1 已消费
	assert.equal(c0.newLines.length, 2);
	assert.equal(c0.gaps, 0);
	const c1 = r.consume([childLine(4, 8000, { cpu: 700, active: 2400, count: 30, sumMs: 200 }, 40)], NOW + 100, 8000);
	assert.equal(c1.newLines.length, 1);
	assert.equal(c1.gaps, 2); // 缺 seq2、seq3 共 2 行
	// 累计差分跨缺口归并：Δ = cum(seq4) − cum(seq1)，不因缺口丢总量
	assert.ok(Math.abs(c1.merged.gwCpuUtil! - 400 / 6000) < 1e-12);
	assert.equal(c1.merged.auditCount, 20); // 30−10
	assert.equal(c1.merged.auditP99Ms, 40); // 只有已消费窗口的分位；缺口窗不伪造
	// 后续补上缺口行（迟到的重复写入）不得重复计数
	const c2 = r.consume([makeLines()[2]!], NOW + 200, 8000); // seq2 < lastSeq=4 → 丢弃
	assert.equal(c2.newLines.length, 0);
	assert.equal(c2.gaps, 0);
});

test("GatewayChildPerfReader: 收尾补采后区间和=累计差分（总量守恒）", () => {
	const r = new GatewayChildPerfReader();
	const lines = makeLines();
	let sumCount = 0;
	let sumSumMs = 0;
	for (let i = 0; i < lines.length; i++) {
		const c = r.consume(lines.slice(0, i + 1), NOW + i, 8000); // 每拍只多一行（相位漂移模拟）
		if (i > 0) { sumCount += c.merged.auditCount ?? 0; sumSumMs += c.merged.auditSumMs ?? 0; }
	}
	const last = lines[lines.length - 1]!;
	assert.equal(sumCount, last.auditCount! - lines[0]!.auditCount!);
	assert.ok(Math.abs(sumSumMs - (last.auditSumMs! - lines[0]!.auditSumMs!)) < 1e-9);
});

test("GatewayChildPerfReader: 停更超 2 周期 fresh=false；perf 字段缺失=网关字段 null", () => {
	const r = new GatewayChildPerfReader();
	const lines = makeLines();
	const c1 = r.consume(lines, NOW, 4000);
	assert.ok(c1.fresh);
	const stale = r.consume(lines, NOW + 4500, 4000); // 无新行且超 staleAfter
	assert.equal(stale.fresh, false);
	assert.equal(stale.newLines.length, 0);
	// 子进程 --perf 关闭：行无 perf 字段 → 网关字段 null（内存字段不受影响）
	const r2 = new GatewayChildPerfReader();
	const memOnly = [{ seq: 0, tMs: 0, rssBytes: 1 }, { seq: 1, tMs: 2000, rssBytes: 2 }] as unknown as GatewayChildPerfLine[];
	const c3 = r2.consume(memOnly, NOW, 4000);
	assert.ok(gatewayNulls(c3.merged as unknown as Record<string, unknown>));
	assert.equal((c3.latest as unknown as { rssBytes?: number }).rssBytes, 2); // 内存字段不受 perf 缺失影响
});

test("parseChildPerfLines: seq/tMs 非法行跳过不抛，合法行保留", () => {
	const good = JSON.stringify(childLine(0, 0, { cpu: 0, active: 0, count: 0, sumMs: 0 }));
	const out = parseChildPerfLines(["not json", "{bad", JSON.stringify({ tMs: 1 }), JSON.stringify({ seq: -1, tMs: 1 }), JSON.stringify({ seq: 0.5, tMs: 1 }), good, ""].join("\n"));
	assert.equal(out.length, 1);
	assert.equal(out[0]!.seq, 0);
});

test("computeChildPerfCoverage: busy 分母=子进程覆盖窗墙钟，行数<2=null", () => {
	assert.equal(computeChildPerfCoverage([], 0), null);
	assert.equal(computeChildPerfCoverage([makeLines()[0]!], 0), null);
	const lines = makeLines();
	const cov = computeChildPerfCoverage(lines, 0)!;
	assert.equal(cov.lineCount, 4);
	assert.equal(cov.firstTMs, 0);
	assert.equal(cov.lastTMs, 6000);
	assert.ok(Math.abs(cov.busyMs - 150) < 1e-9); // 覆盖窗内审计累计差分（不含首行前的 0）
	assert.ok(Math.abs(cov.busyRatio! - 150 / 6000) < 1e-12); // 分母=lastTMs−firstTMs
	assert.equal(cov.auditCount, 25);
	assert.equal(cov.gaps, 0);
});

test("timedAuditLog: append 计时入窗（累计快照+区间分位）、其余成员透传（healthy/checkWritable 可用）", (t) => {
	const dir = mkdtempSync(join(tmpdir(), "soak-perf-audit-"));
	const file = join(dir, "audit.jsonl");
	const tmpAudit = AuditLog.open(file);
	t.after(() => tmpAudit.close());
	const win = new TimingWindow();
	const wrapped = timedAuditLog(tmpAudit, win);
	wrapped.append({ kind: "prompt", sessionId: "s1", actor: "owner", summary: "x" });
	assert.equal(win.snapshot().count, 1); // 累计快照
	const p = win.percentiles();
	assert.ok(p.p50Ms !== null && p.p50Ms >= 0);
	assert.deepEqual(win.percentiles(), { p50Ms: null, p99Ms: null }); // percentiles 清缓冲
	assert.equal(win.snapshot().count, 1); // 累计口径不受清缓冲影响
	assert.equal(wrapped.healthy, true); // 透传 getter 语义不变
	wrapped.checkWritable(); // 透传方法不抛
	rmSync(dir, { recursive: true, force: true });
});

test("parseSoakArgs: --perf 开关与 sessions 上限 128", () => {
	const off = parseSoakArgs([]);
	assert.equal(off.ok && off.options.perf, false);
	const on = parseSoakArgs(["--perf"]);
	assert.equal(on.ok && on.options.perf, true);
	assert.equal(parseSoakArgs(["--sessions", "128"]).ok, true);
	assert.equal(parseSoakArgs(["--sessions", "129"]).ok, false);
});

test("renderSummary: 有 perf 采样时输出 perf 简表，无 perf 采样不影响既有输出", () => {
	const base = {
		plannedDurationMs: 180_000,
		config: { sessions: 4 },
		totals: {
			unhandledRejection: 0, uncaughtException: 0, auditErrorEntries: 0,
			promptsSent: 10, promptsCompleted: 10, errors: {}, reconnects: 0, sessionEnds: 0,
			sessionsCreated: 1, promptsAbandoned: 0, cleanupFailures: 0,
		},
		latency: { ttft: null, completion: null, reconnectOperable: null },
		resources: { first: null, last: null, rssSlopeBytesPerMin: null, heapSlopeBytesPerMin: null, fdSlopePerMin: null },
		verdict: { pass: true, criteria: [{ name: "errorsTotal", value: 0, threshold: 0, pass: true }] },
	} as Parameters<typeof renderSummary>[0];
	const noPerf = renderSummary(base);
	assert.ok(!noPerf.includes("perf 网关子进程"));
	const sample = {
		tMs: 5_000, rssBytes: 1, heapUsedBytes: 1, heapTotalBytes: 1, externalBytes: 1, arrayBuffersBytes: 1,
		sqliteWalBytes: 1, fdCount: 1, driverWs: 1, gatewaySessions: 1, stateDirBytes: 1, auditBytes: 1,
		perf: { ...nullPerfSample(), gwElu: 0.4, drvElu: 0.1, auditCount: 3, auditP99Ms: 2, mAuditCount: 1, mAuditP99Ms: 1, mockCpuMs: 1_500, loadAvg1: 2.5 },
	};
	const withPerf = renderSummary({
		...base,
		resources: { ...base.resources, samples: [sample] },
	});
	assert.ok(withPerf.includes("perf 网关子进程"));
	assert.ok(withPerf.includes("perf 驱动进程"));
	assert.ok(withPerf.includes("perf 持久化"));
	assert.ok(withPerf.includes("1.5s")); // mock CPU 末值
});

test("soak --perf E2E（split-process）：逐组件字段齐备且合理，收束无遗留", async () => {
	const outDir = mkdtempSync(join(tmpdir(), "soak-perf-on-"));
	const args = [
		SOAK,
		"--sessions", "1",
		"--duration", "10s",
		"--sample-interval", "500",
		"--prompt-interval", "150",
		"--split-process",
		"--perf",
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
			assert.ok(gwChildPid !== null && childMockPid !== null && gwPort !== null && runRoot !== null,
				`stderr 应含启动引用：${stderrBox.value.slice(-500)}`);

			const exit = await Promise.race([
				new Promise<{ code: number | null }>((resolve) => child!.once("exit", (code) => resolve({ code }))),
				sleep(45_000).then(() => null),
			]);
			assert.ok(exit !== null, "子进程必须在 45s 内退出");
			assert.equal(exit!.code, 0, `exit code, stderr: ${stderrBox.value.slice(-2000)}`);

			const report = JSON.parse(readFileSync(join(outDir, "report.json"), "utf8")) as {
				config: { perf: boolean; splitProcess: boolean };
				totals: { promptsCompleted: number; errors: Record<string, number> };
				resources: { samples: Array<{ perf: Record<string, number | null> | null }> };
				declaration: string[];
				verdict: { pass: boolean; criteria: Array<{ name: string; pass: boolean }> };
			};
			assert.equal(report.config.perf, true);
			assert.equal(report.config.splitProcess, true);
			assert.equal(Object.keys(report.totals.errors).length === 0, true, `errors: ${JSON.stringify(report.totals.errors)}`);
			assert.ok(report.totals.promptsCompleted > 0);
			assert.ok(report.resources.samples.length >= 10, "采样数必须覆盖 run 时长");
			assert.ok(report.declaration.some((d) => d.includes("--perf")), "declaration 必须标注 --perf 口径");

			// 1) 采样字段存在：每拍 perf 对象齐全（网关字段经子进程行合并）
			for (const s of report.resources.samples) {
				assert.ok(s.perf !== null, "perf 开启时每拍必须带 perf 对象（null 即冒充缺失）");
				for (const [k, v] of Object.entries(s.perf!)) {
					assert.ok(v === null || typeof v === "number", `perf.${k} 必须是 number 或 null`);
				}
			}
			const perfs = report.resources.samples.map((s) => s.perf!) as Array<Record<string, number | null>>;
			const num = (k: string): number[] => perfs.map((p) => p[k]).filter((v): v is number => typeof v === "number");
			// 末个非 null（无新行的拍网关字段如实为 null，不复制旧观测 —— 评审 r2 P2-1）
			const fin = (k: string): number | null => {
				for (let i = perfs.length - 1; i >= 0; i--) { const v = perfs[i]![k]; if (typeof v === "number") return v; }
				return null;
			};
			// 2) 网关侧字段非 null 且合理（首拍 util/elu 无区间为 null 属合法，但累计值/计数应持续出现）
			assert.ok(num("gwCpuUserMs").length > 0 && fin("gwCpuUserMs")! > 0, "网关子进程累计 CPU 必须采到且 >0");
			const gwElu = num("gwElu");
			assert.ok(gwElu.length > 0, "网关 ELU 必须采到区间值");
			assert.ok(gwElu.every((v) => v >= 0 && v <= 1), `ELU 应在 [0,1]：${gwElu.join(",")}`);
			assert.ok(num("gwDelayP50Ms").length > 0, "网关事件循环延迟必须采到");
			// 3) 网关侧持久化调用耗时：有审计写入（prompt 流量下 count>0）
			const auditTotal = num("auditCount").reduce((a, b) => a + b, 0);
			const mAuditTotal = num("mAuditCount").reduce((a, b) => a + b, 0);
			assert.ok(auditTotal > 0, "网关审计 append 计数必须 >0");
			assert.ok(mAuditTotal > 0, "modelgw 审计 append 计数必须 >0");
			assert.ok(num("auditP50Ms").every((v) => v >= 0), "审计耗时分位不得为负");
			// 4) 驱动侧字段
			const drvElu = num("drvElu");
			assert.ok(drvElu.length > 0 && drvElu.every((v) => v >= 0 && v <= 1));
			assert.ok(fin("drvCpuUserMs") !== null && fin("drvCpuUserMs")! > 0);
			// 5) mock CPU（ps 探针）与宿主负载
			assert.ok(num("mockCpuMs").length > 0, "mock CPU ps 探针必须采到（null 即平台不可用应暴露）");
			assert.ok(num("loadAvg1").every((v) => v >= 0), "load1 应非负");
			// 6) W21 r2 覆盖窗聚合：唯一序号行恰一次消费、无缺口、busy 分母=子进程覆盖窗墙钟；
			//    覆盖窗审计条数与样本区间差分之和一致（恰一次消费的总量守恒）
			const cov = (report.resources as { childPerf?: { lineCount: number; gaps: number; busyRatio: number | null; auditCount: number; mAuditCount: number; firstTMs: number; lastTMs: number } | null }).childPerf;
			assert.ok(cov !== null && cov !== undefined, "--perf + split 必须产出 childPerf 覆盖窗聚合");
			assert.ok(cov!.lineCount >= 2, `唯一序号行数 ≥2：${cov!.lineCount}`);
			assert.equal(cov!.gaps, 0, "正常短跑不得有序号缺口");
			assert.ok(cov!.busyRatio !== null && cov!.busyRatio > 0 && cov!.busyRatio <= 1, `busy 占比应在 (0,1]：${cov!.busyRatio}`);
			assert.equal(cov!.auditCount, auditTotal, "覆盖窗审计条数应等于样本区间差分之和（不重复不丢失）");
			assert.equal(cov!.mAuditCount, mAuditTotal, "覆盖窗 modelgw 审计条数同上");
			assert.ok(cov!.lastTMs >= cov!.firstTMs, "覆盖窗方向必须正确");
			assert.equal(report.verdict.pass, true, `判定应 PASS：${JSON.stringify(report.verdict.criteria.filter((c) => !c.pass))}`);

			// 收束无遗留：网关栈子进程、子进程 mock、端口、runRoot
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

test("soak perf 关闭（零开销路径）：全部样本 perf=null，不冒充数值", async () => {
	const outDir = mkdtempSync(join(tmpdir(), "soak-perf-off-"));
	const args = [
		SOAK,
		"--sessions", "1",
		"--duration", "6s",
		"--sample-interval", "500",
		"--prompt-interval", "150",
		"--split-process",
		"--output", outDir,
	];
	let child: ChildProcess | null = null;
	let gwChildPid: number | null = null;
	let runRoot: string | null = null;
	const stderrBox = { value: "" };
	let failure: unknown;
	try {
		try {
			child = spawn(process.execPath, args, { stdio: ["ignore", "pipe", "pipe"] });
			child.stderr?.on("data", (d: Buffer) => { stderrBox.value += String(d); });
			const start = Date.now();
			const refs = () => ({
				c: /网关栈子进程 pid (\d+)/.exec(stderrBox.value),
				r: /runRoot (\S+)/.exec(stderrBox.value),
			});
			let rr = refs();
			while ((rr.c === null || rr.r === null) && Date.now() - start < 10_000 && child.exitCode === null) {
				await sleep(100);
				rr = refs();
			}
			gwChildPid = rr.c === null ? null : Number(rr.c[1]);
			runRoot = rr.r === null ? null : rr.r[1] ?? null;
			assert.ok(gwChildPid !== null && runRoot !== null, `stderr 应含启动引用：${stderrBox.value.slice(-500)}`);
			const exit = await Promise.race([
				new Promise<{ code: number | null }>((resolve) => child!.once("exit", (code) => resolve({ code }))),
				sleep(40_000).then(() => null),
			]);
			assert.ok(exit !== null, "子进程必须在 40s 内退出");
			assert.equal(exit!.code, 0);
			const report = JSON.parse(readFileSync(join(outDir, "report.json"), "utf8")) as {
				config: { perf: boolean };
				resources: { samples: Array<{ perf: unknown }> };
				declaration: string[];
			};
			assert.equal(report.config.perf, false);
			assert.ok(report.resources.samples.length >= 6);
			for (const s of report.resources.samples) assert.equal(s.perf, null, "perf 关闭时不得输出 perf 对象（null 不冒充数值）");
			assert.ok(!report.declaration.some((d) => d.includes("--perf：")), "关闭时不得标注 --perf 口径");
		} catch (err) {
			failure = err;
		}
	} finally {
		if (child) { try { await boundedStop(child); } catch { /* 由核验断言兜底 */ } }
		if (gwChildPid !== null && alive(gwChildPid)) { try { process.kill(gwChildPid, "SIGKILL"); } catch { /* 已退出 */ } }
		if (gwChildPid !== null) await waitGone(gwChildPid, 5_000).catch(() => { /* 由核验断言兜底 */ });
		if (runRoot !== null) { try { rmSync(runRoot, { recursive: true, force: true }); } catch { /* 由核验断言兜底 */ } }
		try { rmSync(outDir, { recursive: true, force: true }); } catch { /* 由核验断言兜底 */ }
		try {
			if (gwChildPid !== null) assert.equal(alive(gwChildPid), false);
			if (runRoot !== null) assert.equal(existsSync(runRoot), false);
			assert.equal(existsSync(outDir), false);
		} catch (err) {
			if (failure === undefined) failure = err;
		}
	}
	if (failure !== undefined) throw failure;
});
