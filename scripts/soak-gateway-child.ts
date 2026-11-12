/**
 * W19（gateway-rss-investigation）：split-process 模式的网关栈子进程。
 *
 * 目的：W18 中驱动与网关同进程，RSS 混入驱动自身；本脚本把 mock 模型、
 * ModelGateway、Gateway 组装在独立子进程里，父进程（soak 驱动）只经本进程
 * 的周期内存采样行取网关进程 RSS/memoryUsage 全字段，采样不再混入驱动。
 *
 * 协议（与 mock-model 同款约定，最小实现）：
 *   - argv[2] = JSON 配置（端口 0 由内核分配；token 为本次 run 的随机临时值，
 *     仅回环本机进程间传递，不落盘不入档）；
 *   - 就绪后向 stdout 打一行 {"pid":..,"port":..}（父进程 waitForPort 解析）；
 *   - 每 sampleIntervalMs 向 memFile 追加一行 JSON（单调 seq + 子进程单调钟 tMs +
 *     memoryUsage 全字段 + state 目录内 *.sqlite-wal 总字节 + Gateway.sessionCount；
 *     --perf 时另带 CPU/审计 count/sum/ELU-idle 累计快照与逐窗分位，父进程按 seq
 *     恰好一次消费并差分，评审 r2 P2-1）；
 *   - SIGTERM/SIGINT → 优雅收束（gateway.shutdown → modelgw.close → 关审计 →
 *     mock TERM→KILL）后 exit 0；收束任一步失败/确认超时则非零退出（1），父进程
 *     按退出码计入恒定失败判据（评审 r2 P1）。本进程自身被 SIGKILL 的收束由父
 *     进程以进程组信号负责（mock 同组一并收束）；本进程另有 process.on("exit")
 *     对 mock 的 SIGKILL 兜底（仅覆盖本进程自行退出路径）。
 *
 * 生命周期：全部自有资源（mock、两份 AuditLog、ModelGateway、Gateway、采样与
 * GC 定时器）在统一 try/finally 收束；启动失败同样清理后以非零退出。
 */
import { spawn } from "node:child_process";
import { randomBytes } from "node:crypto";
import { appendFileSync, openSync, closeSync } from "node:fs";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { AuditLog } from "../src/audit/log.ts";
import { Gateway } from "../src/gateway/server.ts";
import { ModelGateway } from "../src/modelgw/server.ts";
import { CpuMeter, EluMeter, LoopDelayWindow, timedAuditLog, TimingWindow } from "./soak-perf.ts";
import { walBytes } from "./soak.ts";

const REPO = fileURLToPath(new URL("..", import.meta.url));
const MOCK = join(REPO, "tests/fixtures/mock-model.mjs");

interface ChildConfig {
	gwToken: string;
	modelProxyToken: string;
	sessions: number;
	stateRoot: string;
	workspaceRoot: string;
	auditFile: string;
	modelgwAuditFile: string;
	memFile: string;
	sampleIntervalMs: number;
	gcEveryMs: number | null;
	/** W21：逐组件指标采集开关（false = 不建直方图/不包审计，零开销） */
	perf: boolean;
}

/** 有界子进程退出等待：退出/已退出返回 true，超时 false（soak 同款原语） */
function waitForExit(child: { exitCode: number | null; signalCode: string | null; once: (ev: string, fn: () => void) => unknown; removeListener: (ev: string, fn: () => void) => unknown }, ms: number): Promise<boolean> {
	return new Promise((resolve) => {
		if (child.exitCode !== null || child.signalCode !== null) { resolve(true); return; }
		const onExit = (): void => { clearTimeout(timer); resolve(true); };
		const timer = setTimeout(() => { child.removeListener("exit", onExit); resolve(false); }, ms);
		child.once("exit", onExit);
	});
}

async function main(): Promise<void> {
	const cfg = JSON.parse(process.argv[2] ?? "{}") as ChildConfig;
	if (cfg.gcEveryMs && typeof globalThis.gc !== "function") {
		throw new Error("子进程配置了 --gc-every-ms 但未以 --expose-gc 启动（父进程负责传 execArgv）");
	}
	let memFd: number | undefined;
	let mock: ReturnType<typeof spawn> | undefined;
	let modelgwAudit: AuditLog | undefined;
	let modelGw: ModelGateway | undefined;
	let gateway: Gateway | undefined;
	let sampler: NodeJS.Timeout | undefined;
	let gcTimer: NodeJS.Timeout | undefined;
	let t0 = performance.now();

	const killMockBounded = async (failures: string[]): Promise<void> => {
		if (!mock) return;
		if (mock.exitCode === null && mock.signalCode === null) {
			mock.kill("SIGTERM");
			if (!await waitForExit(mock, 2_000)) mock.kill("SIGKILL");
			if (!await waitForExit(mock, 3_000)) failures.push("mock 退出确认超时");
		}
	};

	// 收束失败逐项收集（评审 r2 P1）：调用方据非空列表非零退出 —— 子进程内收束失败
	// 必须可靠上报，不能静默 exit 0 冒充健康
	const teardown = async (): Promise<string[]> => {
		const failures: string[] = [];
		if (sampler) clearInterval(sampler);
		if (gcTimer) clearInterval(gcTimer);
		if (gateway) { try { await gateway.shutdown({ drainMs: 5_000 }); } catch (err) { failures.push(`gateway shutdown: ${err instanceof Error ? err.message : err}`); } }
		if (modelGw) { try { await modelGw.close(); } catch (err) { failures.push(`modelgw close: ${err instanceof Error ? err.message : err}`); } }
		if (modelgwAudit) { try { modelgwAudit.close(); } catch { /* 已关 */ } }
		await killMockBounded(failures);
		if (memFd !== undefined) { try { closeSync(memFd); } catch { /* 已关 */ } }
		return failures;
	};

	const onSignal = (): void => {
		void teardown().then((failures) => {
			if (failures.length > 0) {
				console.error("[soak-child] 收束失败（非零退出上报父进程）:", failures.join("; "));
				process.exit(1);
			}
			process.exit(0);
		}, (err) => {
			console.error("[soak-child] 收束失败:", err instanceof Error ? err.message : err);
			process.exit(1);
		});
	};
	process.once("SIGTERM", onSignal);
	process.once("SIGINT", onSignal);

	try {
		mock = spawn(process.execPath, [MOCK, "0", JSON.stringify([{ text: "soak-ok" }])], { stdio: ["ignore", "pipe", "inherit"] });
		// exit 兜底先于任何 await：仅覆盖本进程自行退出路径（父进程以进程组 TERM→KILL
		// 收束整棵树含 mock —— 本进程被 SIGKILL 时无法自清理，mock 由组信号收束）
		process.on("exit", () => mock!.kill("SIGKILL"));
		const mockPort = await new Promise<number>((resolve, reject) => {
			const timer = setTimeout(() => reject(new Error("mock 模型启动超时")), 10_000);
			mock!.stdout?.once("data", (d: Buffer) => {
				clearTimeout(timer);
				try { resolve(JSON.parse(d.toString()).port); } catch (e) { reject(new Error(`mock 未报告端口：${String(e)}`)); }
			});
		});

		modelgwAudit = AuditLog.open(cfg.modelgwAuditFile);
		// W21：--perf 时给两份审计包 append 计时（网关侧持久化调用耗时观测；不改变行为）。
		// modelgw 直接经 config.audit 传入包装；Gateway 经既有 auditInstance 注入缝传入包装，
		// 生命周期不变（Gateway close 时仍关同一实例）。关闭时保持原状零开销。
		const mAuditWin = new TimingWindow();
		const gwAuditWin = new TimingWindow();
		modelGw = new ModelGateway({
			port: 0, host: "127.0.0.1", token: cfg.modelProxyToken,
			upstreams: [{ id: "soak-mock", baseUrl: `http://127.0.0.1:${mockPort}/v1`, apiKey: "UPSTREAM-KEY-never-leaves-modelgw" }],
			egressAllowlist: ["127.0.0.1"], audit: cfg.perf ? timedAuditLog(modelgwAudit, mAuditWin) : modelgwAudit,
		});
		const modelPort = await modelGw.listen();

		// W21：--perf 时网关审计由本进程显式打开并包装后注入（auditInstance 为既有缝）；
		// 关闭时仍由 Gateway 自开（auditInstance 不传）
		const gatewayAuditInstance = cfg.perf ? timedAuditLog(AuditLog.open(cfg.auditFile), gwAuditWin) : undefined;
		gateway = new Gateway({
			mode: "demo",
			port: 0,
			host: "127.0.0.1",
			token: cfg.gwToken,
			policyFile: join(REPO, "config/policy.yaml"),
			auditFile: cfg.auditFile,
			auditInstance: gatewayAuditInstance,
			workspaceRoot: cfg.workspaceRoot,
			stateRoot: cfg.stateRoot,
			webRoot: join(REPO, "web"),
			approvalTimeoutMs: 10_000,
			maxSessions: cfg.sessions + 20,
			limits: { maxConnections: cfg.sessions * 2 + 20, maxConnectionsPerPrincipal: cfg.sessions * 2 + 20 },
			model: { baseUrl: `http://127.0.0.1:${modelPort}/v1`, token: cfg.modelProxyToken, model: "mock-model" },
		});
		const gwPort = await gateway.listen();
		t0 = performance.now();

		if (cfg.gcEveryMs) {
			gcTimer = setInterval(() => globalThis.gc?.(), cfg.gcEveryMs);
			gcTimer.unref();
		}
		memFd = openSync(cfg.memFile, "a");
		// W21：--perf 时的网关子进程自身指标（CPU/事件循环/延迟窗 + 两份审计耗时窗）。
		// r2 协议（评审 r2 P2-1）：每行带单调递增 seq；CPU/审计 count/sum/ELU-idle 为累计
		// 快照（父进程按相邻唯一行差分得区间），分位为逐窗清空的区间值（每行只能消费一次）
		const cpuMeter = new CpuMeter();
		const eluMeter = new EluMeter();
		const delayWin = new LoopDelayWindow(cfg.perf);
		let seq = 0;
		const sampleOnce = (): void => {
			seq++;
			const mem = process.memoryUsage();
			const line: Record<string, unknown> = {
				seq,
				tMs: Math.round(performance.now() - t0),
				rssBytes: mem.rss,
				heapUsedBytes: mem.heapUsed,
				heapTotalBytes: mem.heapTotal,
				externalBytes: mem.external,
				arrayBuffersBytes: mem.arrayBuffers,
				sqliteWalBytes: walBytes(cfg.stateRoot),
				gatewaySessions: gateway!.sessionCount,
			};
			if (cfg.perf) {
				const cpu = cpuMeter.sample();
				const delay = delayWin.sample();
				const audit = gwAuditWin.snapshot();
				const auditP = gwAuditWin.percentiles();
				const mAudit = mAuditWin.snapshot();
				const mAuditP = mAuditWin.percentiles();
				line.gwCpuUserMs = cpu.userMs;
				line.gwCpuSystemMs = cpu.systemMs;
				line.gwEluActiveMs = eluMeter.snapshotActiveMs();
				line.gwDelayP50Ms = delay.p50Ms;
				line.gwDelayP99Ms = delay.p99Ms;
				line.auditCount = audit.count;
				line.auditSumMs = audit.sumMs;
				line.auditP50Ms = auditP.p50Ms;
				line.auditP99Ms = auditP.p99Ms;
				line.mAuditCount = mAudit.count;
				line.mAuditSumMs = mAudit.sumMs;
				line.mAuditP50Ms = mAuditP.p50Ms;
				line.mAuditP99Ms = mAuditP.p99Ms;
			}
			appendFileSync(memFd!, JSON.stringify(line) + "\n");
		};
		sampleOnce(); // 首行先于就绪通告落盘：父进程 ready 后立即采样首拍不落空（评审 r2 P2 竞速修复）
		sampler = setInterval(sampleOnce, cfg.sampleIntervalMs);
		sampler.unref();
		// 就绪通告：单行 JSON，父进程解析（其余日志走 stderr；mockPid 供父进程日志与无孤儿断言）
		console.log(JSON.stringify({ pid: process.pid, port: gwPort, mockPid: mock.pid }));
		console.error(`[soak-child] 网关栈就绪 pid ${process.pid} · 网关 ${gwPort} · modelgw ${modelPort} · mock ${mockPort}${cfg.gcEveryMs ? ` · GC 每 ${cfg.gcEveryMs}ms` : ""}`);
		// 常驻：由父进程 SIGTERM 收束；父进程意外死亡时本进程随 disconnect 不设自动退出，
		// 依赖父进程 process.on("exit") 兜底 SIGKILL（与 mock 同款纪律）
		await new Promise<never>(() => { /* 常驻 */ });
	} finally {
		await teardown();
	}
}

main().then(() => process.exit(0), (err) => {
	console.error("[soak-child] 启动失败:", err instanceof Error ? err.message : err);
	process.exit(1);
});
