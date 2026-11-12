/**
 * W18：本地 soak 压测入口（local-soak-harness）；W19 增加 split-process 与归因采样；W21 增加 --perf 逐组件指标。
 *
 * 拓扑（复用 demo 既有接线，零新增运行时依赖，全部在本机组装）：
 *   默认（同进程，W18 形态）：
 *     mock 模型(tests/fixtures/mock-model.mjs 子进程, 仅文本回复)
 *       → ModelGateway(进程内, 唯一持上游凭据)
 *         → Gateway(进程内, 本机开发模式 loopback, 单实例)
 *           → soak 驱动(本进程, N 条并发会话 WS 客户端)
 *   --split-process（W19）：网关栈（mock + ModelGateway + Gateway）整体移入
 *     soak-gateway-child 子进程，驱动留在父进程；采样只取子进程内存（网关进程
 *     RSS 不再混入驱动自身）。子进程纳入统一 teardown 与总时长硬上限；子进程以
 *     detached（进程组 leader）启动，父进程收束以**进程组存在性**为准（kill -pgid 0
 *     探测）：组仍在即有界 TERM→KILL 整棵自有树 + 消失确认，不以 leader 存活或已知
 *     mock pid 为前提（覆盖 ready 前 leader 已退/已死而 mock 残留的窗口，评审 r3 P1）；
 *     正确清退（组消失确认）后解除 exit 兜底中的旧组身份（防 pid 复用误杀）。子进程
 *     整个生命周期内的非零退出/非收尾期信号终止计入恒定失败判据（评审 r2 P1）。
 *
 * 节奏：每会话循环 prompt → 等 agent.settled → 每 reconnectEvery 轮断线后带
 * lastSeq+epoch 游标重连（重连对象保留 sessionId：游标命中路径不发 session.ready，
 * 同会话可连续多次游标重连）→ 每 endEvery 轮 owner 显式 session.end（以服务端
 * 精确成功关闭 4003「会话已终止」计数，客户端 close/超时不算终止成功）→ 新会话。
 *
 * 生命周期：从创建临时目录起全部自有资源（mock 子进程、两份 AuditLog、ModelGateway、
 * Gateway、目录）在统一 try/finally 中持有；启动/采样/报告任一失败都清理，清理步骤
 * 互不遮挡（并发 + 各自 race 同一预算），确认 mock 子进程与 worker 完成后才关审计、
 * 删目录。SIGINT/SIGTERM 从创建 runRoot 起即注册：启动期信号取消启动等待走同一收尾，
 * 处理器在最外层 finally 移除。
 *
 * 全程有界：每步超时、总时长硬上限（planned+grace，覆盖启动与全部收尾）；grace 内预留
 * 固定 force 窗——优雅收束预算耗尽即直接强制收束（Gateway.close、ModelGateway.close、
 * 终止 mock、终止连接，绝不跳过）并判 FAIL（hardDeadlineExceeded）；采样探针（lsof/du）
 * 超时取 min(5s, 剩余预算)，deadline 已到则跳过末次采样，在途周期采样在收尾中强杀探针
 * 子进程并等待退出，采样不得把收尾拖过硬上限（评审 r3 P1）。
 *
 * 诚实声明：mock 模型通道、本机单实例、非生产 24h soak；首 token 仅管道开销参考。
 * 报告与证据不含 token/prompt 内容等敏感信息。
 */
import { spawn, type ChildProcess, type SpawnOptions } from "node:child_process";
import { randomBytes } from "node:crypto";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, readdirSync, rmSync, statSync, writeFileSync } from "node:fs";
import { tmpdir, loadavg } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { WebSocket } from "ws";
import { AuditLog } from "../src/audit/log.ts";
import { Gateway } from "../src/gateway/server.ts";
import { ModelGateway } from "../src/modelgw/server.ts";
import type { ClientEvent } from "../src/protocol/types.ts";
import {
	computeChildPerfCoverage,
	DEFAULT_SOAK_THRESHOLDS,
	evaluateSoak,
	latencyStats,
	renderSummary,
	SOAK_WARMUP_MS,
	sampleSlopePerMin,
	type ChildPerfCoverage,
	type LatencyStats,
	type SoakCounters,
	type SoakSample,
	type SoakThresholds,
	type SoakVerdict,
} from "./soak-report.ts";
import {
	CpuMeter,
	EluMeter,
	GatewayChildPerfReader,
	LoopDelayWindow,
	nullPerfSample,
	parseChildPerfLines,
	parsePsTimeToMs,
	type GatewayChildPerfConsumeResult,
	type GatewayChildPerfLine,
	type PerfSample,
} from "./soak-perf.ts";

const REPO = fileURLToPath(new URL("..", import.meta.url));
const MOCK = join(REPO, "tests/fixtures/mock-model.mjs");
/** W19：split-process 模式的网关栈子进程入口（子进程自行组装 mock+ModelGateway+Gateway） */
const GATEWAY_CHILD = join(REPO, "scripts/soak-gateway-child.ts");
const GW_TOKEN = randomBytes(12).toString("hex");
const MODEL_PROXY_TOKEN = randomBytes(12).toString("hex");
const STEP_TIMEOUT = {
	ready: 10_000,
	ttft: 15_000,
	settled: 30_000,
	reconnectFirstFrame: 10_000,
	endClose: 10_000,
} as const;
/** 默认总时长硬上限宽限（覆盖启动+运行+全部收尾）；测试可用 --hard-cap-grace 缩短 */
export const HARD_CAP_GRACE_MS_DEFAULT = 30_000;
/** 强制收束固定预留窗（grace 内保留）：优雅收束预算耗尽即直接强制收束，绝不跳过（评审 r2 P1） */
const FORCE_CLOSE_WINDOW_MS = 3_000;
/**
 * session.end 服务端成功关闭的精确原因（server.ts #handleSessionEndCommand 成功收尾
 * 唯一原因串；「会话已终止（终止中/已终止）…」拒绝串以其开头但未确认释放，web/app.js
 * 同款精确匹配口径，客户端只读）。
 */
export const SESSION_END_OK_REASON = "会话已终止";
export const SESSION_END_CLOSE_CODE = 4003;

/** 负控/测试注入点（CLI 不传；仅测试在进程内注入故障路径，验证失败路径的清理与判定） */
export interface SoakHooks {
	/** Gateway.listen 前调用；抛错即注入启动失败（验证生命周期清理）。ctx 暴露本次拥有的 mock 子进程 PID 与临时目录 */
	beforeGatewayListen?: (ctx: { mockPid: number; runRoot: string }) => Promise<void> | void;
	/** 包裹网关 shutdown（可注入挂起）；soak 保证总 deadline 内返回并判 FAIL */
	decorateGatewayShutdown?: (base: () => Promise<void>) => Promise<unknown>;
	/** 负控注入：第 N 次 send（1 起）抛错，验证错误计入判定并 FAIL */
	failSendAt?: number;
	/** 负控注入：静默吞掉全部驱动→网关帧（worker 挂在完成等待上，验证 worker 等待耗尽 deadline 的强制收束） */
	swallowSends?: boolean;
	/** 两个网关端口就绪后回调（负控断言端口释放用；CLI 不传） */
	onPorts?: (ports: { gatewayPort: number; modelPort: number }) => void;
	/** 负控注入：fd 采样探针命令替换（默认 lsof -Fn -p PID）；慢采样负控验证探针受总预算收束（评审 r3 P1） */
	fdProbeCommand?: { cmd: string; args: string[] };
	/** 负控/可观测注入：split 模式网关栈子进程 spawn 后回调（CLI 不传）；暴露 pid 与 runRoot 供冻结/中断负控（评审 r2 P1） */
	onGatewayChild?: (ctx: { pid: number; runRoot: string }) => void;
	/** 负控注入：改写网关栈子进程启动命令（如 --import 注入非零退出故障；CLI 不传）（评审 r2 P1） */
	wrapGatewayChildCommand?: (execPath: string, args: string[]) => { execPath: string; args: string[] };
}

export interface SoakOptions {
	sessions: number;
	plannedDurationMs: number;
	sampleIntervalMs: number;
	promptIntervalMs: number;
	reconnectEvery: number;
	endEvery: number;
	/** W19：网关栈运行在独立子进程，采样只取子进程内存（不混入驱动） */
	splitProcess: boolean;
	/** W19：周期强制 GC 间隔 ms（null = 不启用；启用时进程须 --expose-gc，split 模式由父进程传给子进程） */
	gcEveryMs: number | null;
	/** W21：逐组件指标采集（--perf；缺省 false。关闭时零开销：不建直方图/不启 ps 探针/不包审计） */
	perf?: boolean;
	/** 证据输出目录；缺省不落盘 */
	outputDir?: string;
	/** 保留临时 runRoot（默认收尾即删，只留报告数字） */
	keep?: boolean;
	thresholds: SoakThresholds;
	/** 总时长硬上限宽限（默认 30s；测试负控可缩短） */
	hardCapGraceMs?: number;
	/** 测试注入点 */
	hooks?: SoakHooks;
}

export interface SoakReport {
	runId: string;
	startedAt: string;
	endedAt: string;
	plannedDurationMs: number;
	actualDurationMs: number;
	config: {
		sessions: number;
		sampleIntervalMs: number;
		promptIntervalMs: number;
		reconnectEvery: number;
		endEvery: number;
		gatewayPid: number;
		splitProcess: boolean;
		gcEveryMs: number | null;
		/** W21：--perf 逐组件指标采集开关 */
		perf: boolean;
		backend: string;
		modelChannel: string;
		hardCapGraceMs: number;
		thresholds: SoakThresholds;
	};
	meta: {
		nodeVersion: string;
		platform: string;
		cpus: number;
		totalMemBytes: number;
		repoCommit: string | null;
	};
	declaration: string[];
	totals: SoakCounters;
	hardDeadlineExceeded: boolean;
	latency: { ttft: LatencyStats | null; completion: LatencyStats | null; reconnectOperable: LatencyStats | null };
	resources: {
		samples: SoakSample[];
		first: SoakSample | null;
		last: SoakSample | null;
		rssSlopeBytesPerMin: number | null;
		heapSlopeBytesPerMin: number | null;
		fdSlopePerMin: number | null;
		rssSlopePostWarmupBytesPerMin: number | null;
		heapSlopePostWarmupBytesPerMin: number | null;
		fdSlopePostWarmupPerMin: number | null;
		/** W19：RSS 归因用斜率（不参与判定） */
		externalSlopePostWarmupBytesPerMin: number | null;
		arrayBuffersSlopePostWarmupBytesPerMin: number | null;
		sqliteWalSlopePostWarmupBytesPerMin: number | null;
		stateDirSlopeBytesPerMin: number | null;
		auditSlopeBytesPerMin: number | null;
		/** W21 r2：split 子进程 perf 唯一序号行的覆盖窗聚合（--perf + split 且行数 ≥2 时存在；busy 分母=子进程覆盖窗墙钟） */
		childPerf?: ChildPerfCoverage | null;
	};
	verdict: SoakVerdict;
}

/** CLI 退出码映射（FAIL/异常 → 非零）；独立导出便于负控断言 */
export function exitCodeForReport(report: { verdict: { pass: boolean } }): number {
	return report.verdict.pass ? 0 : 1;
}

/** CLI 参数解析（纯函数，非法值返回 errors，不抛） */
export function parseSoakArgs(argv: string[]): { ok: true; options: SoakOptions } | { ok: false; errors: string[] } {
	const errors: string[] = [];
	const get = (name: string): string | undefined => {
		const i = argv.indexOf(name);
		return i >= 0 ? argv[i + 1] : undefined;
	};
	const num = (name: string, min: number, max: number): number | undefined => {
		const raw = get(name);
		if (raw === undefined) return undefined;
		const v = Number(raw);
		if (!Number.isFinite(v) || !Number.isInteger(v) || v < min || v > max) {
			errors.push(`${name} 必须为 [${min}, ${max}] 内的整数，当前为 "${raw}"`);
			return undefined;
		}
		return v;
	};
	const sessions = num("--sessions", 1, 128) ?? 2;
	const durationRaw = get("--duration") ?? "10m";
	let durationMs = parseDuration(durationRaw);
	if (durationMs === null) {
		errors.push(`--duration 须形如 45s / 30m / 1h（≥5s ≤24h），当前为 "${durationRaw}"`);
		durationMs = 0;
	}
	const sampleIntervalMs = num("--sample-interval", 500, 60_000) ?? 5_000;
	const promptIntervalMs = num("--prompt-interval", 100, 60_000) ?? 2_000;
	// 0 = 禁用该项节奏（不做重连 / 不做 session.end）——W19 分解实验需要
	const reconnectEvery = num("--reconnect-every", 0, 10_000) ?? 4;
	const endEvery = num("--end-every", 0, 100_000) ?? 8;
	const splitProcess = argv.includes("--split-process");
	const gcEveryMs = num("--gc-every-ms", 100, 3_600_000) ?? null;
	const perf = argv.includes("--perf");

	const thresholds: SoakThresholds = { ...DEFAULT_SOAK_THRESHOLDS };
	const override = (name: string, key: keyof SoakThresholds, min: number): void => {
		const raw = get(name);
		if (raw === undefined) return;
		if (raw === "off") { thresholds[key] = null; return; }
		const v = Number(raw);
		if (!Number.isFinite(v) || v < min) {
			errors.push(`${name} 须为 ≥${min} 的数值或 "off"（不判定），当前为 "${raw}"`);
			return;
		}
		thresholds[key] = v;
	};
	override("--max-rejections", "maxUnhandledRejections", 0);
	override("--max-uncaught", "maxUncaughtExceptions", 0);
	override("--ttft-p95-ms", "ttftP95Ms", 0);
	override("--completion-p95-ms", "completionP95Ms", 0);
	override("--reconnect-p95-ms", "reconnectOperableP95Ms", 0);
	override("--rss-slope-max", "rssSlopeMaxBytesPerMin", 0);
	override("--heap-slope-max", "heapSlopeMaxBytesPerMin", 0);
	override("--fd-slope-max", "fdSlopeMaxPerMin", 0);

	if (errors.length > 0) return { ok: false, errors };
	return {
		ok: true,
		options: {
			sessions,
			plannedDurationMs: durationMs,
			sampleIntervalMs,
			promptIntervalMs,
			reconnectEvery,
			endEvery,
			splitProcess,
			gcEveryMs,
			perf,
			outputDir: get("--output"),
			keep: argv.includes("--keep"),
			thresholds,
		},
	};
}

function parseDuration(raw: string): number | null {
	const m = /^(\d+)(ms|s|m|h)$/.exec(raw);
	if (!m) return null;
	const n = Number(m[1]);
	if (n <= 0) return null;
	const unitMs = m[2] === "ms" ? 1 : m[2] === "s" ? 1_000 : m[2] === "m" ? 60_000 : 3_600_000;
	const ms = n * unitMs;
	return ms >= 5_000 && ms <= 24 * 3_600_000 ? ms : null;
}

/* ---------------- 驱动侧 WS 会话客户端 ---------------- */

interface Waiter {
	pred: (e: ClientEvent) => boolean;
	resolve: (e: ClientEvent) => void;
	reject: (err: Error) => void;
	timer: NodeJS.Timeout;
}

interface SoakConn {
	ws: WebSocket;
	sessionId: string | null;
	epoch: string;
	lastSeq: number | null;
	waiters: Waiter[];
	firstFrameAt: number | null;
	closed: boolean;
}

function frameUrl(base: string, params: Record<string, string>): string {
	const url = new URL(base.replace(/^http/, "ws") + "/");
	for (const [k, v] of Object.entries(params)) url.searchParams.set(k, v);
	return url.toString();
}

async function connect(params: Record<string, string>, base: string, openTimeoutMs = 10_000): Promise<SoakConn> {
	const conn: SoakConn = {
		ws: new WebSocket(frameUrl(base, params)),
		sessionId: null, epoch: "", lastSeq: null, waiters: [], firstFrameAt: null, closed: false,
	};
	// handler 必须先于 await open 注册：服务端 attach 后同步发 attached 控制帧，
	// 握手完成后才挂 listener 会丢首帧（重连到可操作就永远等不到）
	conn.ws.on("message", (raw) => {
		const frame = JSON.parse(String(raw)) as { seq?: number; event?: ClientEvent; type?: string; control?: string; epoch?: string };
		if (conn.firstFrameAt === null) conn.firstFrameAt = performance.now();
		if (frame.type === "control") {
			if (frame.control === "attached" && frame.epoch) conn.epoch = frame.epoch;
			return;
		}
		if (typeof frame.seq === "number") conn.lastSeq = Math.max(conn.lastSeq ?? 0, frame.seq);
		if (!frame.event) return;
		const event = frame.event;
		if (event.type === "session.ready") conn.sessionId = event.sessionId;
		conn.waiters = conn.waiters.filter((w) => {
			if (!w.pred(event)) return true;
			clearTimeout(w.timer);
			w.resolve(event);
			return false;
		});
	});
	conn.ws.on("close", () => {
		conn.closed = true;
		// 连接关闭必须唤醒全部等待者（拒绝），否则 worker 会挂到各自超时甚至永远挂起
		for (const w of conn.waiters.splice(0)) {
			clearTimeout(w.timer);
			w.reject(new Error("连接已关闭"));
		}
	});
	const opened = new Promise<void>((resolve, reject) => {
		const timer = setTimeout(() => reject(new Error("WS 连接超时")), openTimeoutMs);
		conn.ws.once("open", () => { clearTimeout(timer); resolve(); });
		conn.ws.once("error", (err) => { clearTimeout(timer); reject(err); });
	});
	try {
		await opened;
	} catch (err) {
		conn.ws.terminate();
		throw err;
	}
	return conn;
}

function waitFor(conn: SoakConn, pred: (e: ClientEvent) => boolean, timeoutMs: number, label: string): Promise<ClientEvent> {
	return new Promise((resolve, reject) => {
		const timer = setTimeout(() => {
			conn.waiters = conn.waiters.filter((w) => w.resolve !== resolve);
			reject(new Error(`${label} 超时（${timeoutMs}ms）`));
		}, timeoutMs);
		conn.waiters.push({ pred, resolve, reject, timer });
	});
}

/**
 * 发送 session.end 并等待服务端精确成功关闭（4003 +「会话已终止」，server.ts 成功收尾
 * 唯一原因串；web/app.js 同款精确匹配）。客户端主动 close、超时、其他关闭码/原因都不算
 * 终止成功 —— 调用方不得据此递增 sessionEnds。导出供负控单测直测判定语义。
 */
export function endSessionBounded(ws: WebSocket, timeoutMs: number): Promise<void> {
	return new Promise((resolve, reject) => {
		const timer = setTimeout(() => {
			ws.removeListener("close", onClose);
			ws.terminate();
			reject(new Error(`session.end 服务端确认超时（${timeoutMs}ms，未收到 ${SESSION_END_CLOSE_CODE} "${SESSION_END_OK_REASON}"）`));
		}, timeoutMs);
		const onClose = (code: number, reason: Buffer): void => {
			clearTimeout(timer);
			if (code === SESSION_END_CLOSE_CODE && String(reason) === SESSION_END_OK_REASON) resolve();
			else reject(new Error(`session.end 非成功关闭：${code} "${String(reason)}"`));
		};
		ws.once("close", onClose);
		ws.send(JSON.stringify({ type: "session.end" }));
	});
}

async function closeWs(conn: SoakConn, timeoutMs = 3_000): Promise<void> {
	if (conn.closed || conn.ws.readyState !== conn.ws.OPEN) return;
	await new Promise<void>((resolve) => {
		const timer = setTimeout(resolve, timeoutMs);
		conn.ws.once("close", () => { clearTimeout(timer); resolve(); });
		conn.ws.close();
	});
}

/* ---------------- 子进程/系统探针 ---------------- */

function waitForPort(proc: ChildProcess, what: string): Promise<number> {
	return new Promise((resolve, reject) => {
		const timer = setTimeout(() => reject(new Error(`${what} 启动超时`)), 10_000);
		proc.stdout?.once("data", (d: Buffer) => {
			clearTimeout(timer);
			try {
				resolve(JSON.parse(d.toString()).port);
			} catch (e) {
				reject(new Error(`${what} 未报告端口：${String(e)}`));
			}
		});
	});
}

/** W19：同款，另含提前退出检查（子进程启动即败时不等满超时，报 stderr 尾部）；返回端口与子进程 mock pid */
function waitForChildReady(proc: ChildProcess, what: string): Promise<{ port: number; mockPid: number | null }> {
	return new Promise((resolve, reject) => {
		let stderrTail = "";
		proc.stderr?.on("data", (d: Buffer) => { stderrTail = (stderrTail + d.toString()).slice(-400); });
		const timer = setTimeout(() => reject(new Error(`${what} 启动超时`)), 10_000);
		const onExit = (code: number | null): void => {
			clearTimeout(timer);
			reject(new Error(`${what} 启动即退出（code=${code}）${stderrTail ? `：${stderrTail.trim().split("\n").at(-1)}` : ""}`));
		};
		proc.once("exit", onExit);
		proc.stdout?.once("data", (d: Buffer) => {
			clearTimeout(timer);
			proc.removeListener("exit", onExit);
			try {
				const parsed = JSON.parse(d.toString()) as { port: number; mockPid?: number };
				resolve({ port: parsed.port, mockPid: typeof parsed.mockPid === "number" ? parsed.mockPid : null });
			} catch (e) {
				reject(new Error(`${what} 未报告端口：${String(e)}`));
			}
		});
	});
}

function execLine(cmd: string, args: string[], timeoutMs = 5_000, probes?: Set<ChildProcess>): Promise<string | null> {
	return new Promise((resolve) => {
		let child: ChildProcess;
		try {
			child = spawn(cmd, args, { stdio: ["ignore", "pipe", "ignore"] });
		} catch {
			resolve(null);
			return;
		}
		probes?.add(child); // 在途探针登记：收尾强杀兜底（评审 r3 P1）
		let out = "";
		const timer = setTimeout(() => { child.kill("SIGKILL"); resolve(null); }, timeoutMs);
		child.stdout?.on("data", (d: Buffer) => { out += d.toString(); });
		child.on("error", () => { clearTimeout(timer); probes?.delete(child); resolve(null); });
		child.on("close", () => { clearTimeout(timer); probes?.delete(child); resolve(out); });
	});
}

/** 采样探针超时：固定上限 5s，且不超过剩余总预算（评审 r3 P1：采样不得把收尾拖过硬上限） */
function probeTimeoutMs(deadlineAt: number): number {
	return Math.min(5_000, deadlineAt - Date.now());
}

async function fdCount(pid: number, deadlineAt: number, probes?: Set<ChildProcess>): Promise<number | null> {
	// lsof -Fn -p PID：每个 fd 一行以 n 开头；不可用平台/预算耗尽返回 null，不冒充 0
	const budget = probeTimeoutMs(deadlineAt);
	if (budget <= 0) return null;
	const out = await execLine("lsof", ["-Fn", "-p", String(pid)], budget, probes);
	if (out === null) return null;
	return out.split("\n").filter((l) => l.startsWith("n")).length || null;
}

async function duSize(path: string, deadlineAt: number, probes?: Set<ChildProcess>): Promise<number | null> {
	const budget = probeTimeoutMs(deadlineAt);
	if (budget <= 0) return null;
	const out = await execLine("du", ["-sk", path], budget, probes);
	if (out === null) return null;
	const kb = Number(out.split("\t")[0]);
	return Number.isFinite(kb) ? kb * 1024 : null;
}

/** W21：mock 模型进程累计 CPU（ps -o time= 探针；超时/不可用/解析不了=null，不冒充 0） */
async function psCpuTimeMs(pid: number, deadlineAt: number, probes?: Set<ChildProcess>): Promise<number | null> {
	const budget = probeTimeoutMs(deadlineAt);
	if (budget <= 0) return null;
	const out = await execLine("ps", ["-o", "time=", "-p", String(pid)], budget, probes);
	if (out === null) return null;
	return parsePsTimeToMs(out.split("\n").find((l) => l.trim() !== "") ?? "");
}

function fileSize(path: string): number | null {
	try {
		return existsSync(path) ? statSync(path).size : null;
	} catch {
		return null;
	}
}

/**
 * W19：state 目录内全部 *.sqlite-wal 总字节（du 的 stateDirBytes 之外的 sqlite 细分）。
 * 目录不存在返回 null（未采到）；存在但尚无 WAL 返回 0。子进程复用（split 模式采样）。
 */
export function walBytes(root: string): number | null {
	let total = 0;
	const walk = (dir: string): void => {
		let entries;
		try { entries = readdirSync(dir, { withFileTypes: true }); } catch { return; }
		for (const e of entries) {
			const p = join(dir, e.name);
			if (e.isDirectory()) walk(p);
			else if (e.name.endsWith("-wal")) { try { total += statSync(p).size; } catch { /* 已被 checkpoint 删除 */ } }
		}
	};
	if (!existsSync(root)) return null;
	walk(root);
	return total;
}

function sleep(ms: number): Promise<void> {
	return new Promise((r) => setTimeout(r, ms));
}

/** 子进程退出等待：退出返回 true；超时返回 false。胜出路径清理定时器，不泄漏 */
function waitForExit(child: ChildProcess, ms: number): Promise<boolean> {
	return new Promise((resolve) => {
		if (child.exitCode !== null || child.signalCode !== null) { resolve(true); return; }
		const timer = setTimeout(() => { child.removeListener("exit", onExit); resolve(false); }, ms);
		const onExit = (): void => { clearTimeout(timer); resolve(true); };
		child.once("exit", onExit);
	});
}

/** 进程组存在探测（kill -pgid 0 不发信号）；split-process 仅支持 POSIX（评审 r4 P1） */
function groupAlive(pgid: number): boolean {
	try { process.kill(-pgid, 0); return true; } catch { return false; }
}

/** 有界等待进程组消失：消失返回 true；超时返回 false（有界轮询同款纪律） */
async function waitGroupGone(pgid: number, ms: number): Promise<boolean> {
	const start = Date.now();
	while (groupAlive(pgid)) {
		if (Date.now() - start > ms) return false;
		await sleep(50);
	}
	return true;
}

/**
 * 进程组信号：split 模式网关栈子进程以 detached（组 leader）启动，它 spawn 的 mock
 * 同组；负 pid 把 TERM/KILL 发给整棵树（含 ready 前启动失败窗口——SIGKILL 下子进程
 * 无法自清理，mock 只能由组信号收束，评审 r2 P1）。组不存在返回 false；split-process
 * 仅支持 POSIX（评审 r4 P1），不再有非 POSIX 退化分支。
 */
function killProcessGroup(pid: number, sig: NodeJS.Signals): boolean {
	if (typeof pid !== "number") return false;
	try { process.kill(-pid, sig); return true; } catch { return false; }
}

/** 有界 race：cap 到期抛 label；cap 持事件循环（不 unref），胜出路径清理定时器不泄漏 */
async function boundedRace<T>(p: Promise<T>, ms: number, label: string): Promise<T> {
	if (ms <= 0) throw new Error(`${label}（无剩余预算）`);
	let timer: NodeJS.Timeout | undefined;
	const cap = new Promise<never>((_, reject) => {
		timer = setTimeout(() => reject(new Error(label)), ms);
	});
	try {
		return await Promise.race([p, cap]);
	} finally {
		clearTimeout(timer);
	}
}

/** 有界等待：deadline 前未完成即抛（总上限覆盖启动/汇合/收尾的统一原语）；abort（启动期信号）同样取消等待 */
async function withDeadline<T>(p: Promise<T>, deadlineAt: number, label: string, abort?: Promise<never>): Promise<T> {
	const remaining = deadlineAt - Date.now();
	if (remaining <= 0) throw new Error(`总时长硬上限已到：${label}`);
	let timer: NodeJS.Timeout | undefined;
	const cap = new Promise<never>((_, reject) => { timer = setTimeout(() => reject(new Error(`总时长硬上限到期：${label}`)), remaining); });
	const races: Promise<T | never>[] = abort ? [p, cap, abort] : [p, cap];
	try {
		return await Promise.race(races);
	} finally {
		clearTimeout(timer);
	}
}

/* ---------------- soak 主流程 ---------------- */

export async function runSoak(options: SoakOptions): Promise<SoakReport> {
	// 评审 r4 P1：split-process 依赖 POSIX 进程组（detached 组 leader + kill -pgid 收束整棵
	// 子进程树），仅支持 POSIX——win32 在创建任何资源（runRoot/端口/子进程）之前明确拒绝，
	// 不留任何待清理状态（无退化分支）
	if (options.splitProcess && process.platform === "win32") {
		throw new Error("--split-process 仅支持 POSIX（依赖进程组收束整棵子进程树），win32 不支持");
	}
	const startedAt = new Date();
	const stamp = startedAt.toISOString().replace(/[-:T.]/g, "").slice(0, 14);
	const runId = `soak-${stamp}`;
	const graceMs = options.hardCapGraceMs ?? HARD_CAP_GRACE_MS_DEFAULT;
	// 总时长硬上限：覆盖启动 + 运行 + 全部收尾；到期强制终止并判 FAIL（hardDeadlineExceeded）
	const deadlineAt = Date.now() + options.plannedDurationMs + graceMs;
	// grace 内预留固定 force 窗：优雅收束只可用 deadline 前的预算，耗尽即强制收束（评审 r2 P1）
	const softDeadlineAt = deadlineAt - Math.min(FORCE_CLOSE_WINDOW_MS, graceMs);
	// 第一项自有资源：临时 runRoot。以下所有组件创建都在统一 try/finally 中持有，
	// 启动/采样/报告任一失败都走 teardown（评审 r1 P1：启动异常不得绕过清理）
	const runRoot = mkdtempSync(join(tmpdir(), `perimeter-${runId}-`));
	const stateRoot = join(runRoot, "state");
	const workspaceRoot = join(runRoot, "workspaces");
	const auditFile = join(runRoot, "gateway-audit.jsonl");
	const modelgwAuditFile = join(runRoot, "modelgw-audit.jsonl");
	mkdirSync(stateRoot, { recursive: true });
	mkdirSync(workspaceRoot, { recursive: true });

	// 信号窗口从第一项自有资源起闭合（评审 r2 P2）：启动期收到 SIGINT/SIGTERM → 取消启动
	// 等待并走同一 finally teardown；run 阶段置 stopping 走同一收尾；处理器在最外层 finally 移除
	let rejectStartup: ((err: Error) => void) | null = null;
	const startupAbort = new Promise<never>((_, reject) => { rejectStartup = reject; });
	startupAbort.catch(() => { /* 竞态窗口期的拒绝已处理，不污染 unhandledRejection 计数 */ });
	let startupSettled = false;
	let stopping = false;
	const onSignal = (): void => {
		if (!startupSettled) { rejectStartup?.(new Error("启动期收到中断信号")); return; }
		console.error("[soak] 收到中断信号，进入同一有界收尾路径");
		stopping = true;
	};
	process.once("SIGINT", onSignal);
	process.once("SIGTERM", onSignal);

	const counters: SoakCounters = {
		unhandledRejection: 0, uncaughtException: 0, auditErrorEntries: 0,
		promptsSent: 0, promptsCompleted: 0, errors: {}, reconnects: 0, sessionEnds: 0, sessionsCreated: 0,
		promptsAbandoned: 0, cleanupFailures: 0,
	};
	const errorOnce = (key: string): void => { counters.errors[key] = (counters.errors[key] ?? 0) + 1; };
	const ttftSamples: number[] = [];
	const completionSamples: number[] = [];
	const reconnectSamples: number[] = [];
	const samples: SoakSample[] = [];
	const conns: SoakConn[] = [];
	const liveWs = (): number => conns.filter((c) => !c.closed && c.ws.readyState === c.ws.OPEN).length;
	const teardownFailures: string[] = [];
	let hardDeadlineExceeded = false;

	// 进程级错误计数（网关与本驱动同进程；审计 error 条目在收尾扫描作旁证）
	const onRejection = (reason: unknown): void => {
		counters.unhandledRejection++;
		errorOnce(`unhandledRejection: ${reason instanceof Error ? reason.message.slice(0, 50) : String(reason).slice(0, 50)}`);
	};
	const onUncaught = (err: Error): void => {
		counters.uncaughtException++;
		errorOnce(`uncaughtException: ${err.message.slice(0, 50)}`);
	};
	process.on("unhandledRejection", onRejection);
	process.on("uncaughtException", onUncaught);

	// send 负控计数（hooks.failSendAt 注入第 N 次抛错）
	let sendSeq = 0;
	const send = (conn: SoakConn, cmd: unknown): void => {
		if (options.hooks?.swallowSends) return; // 负控：静默吞帧，worker 挂在完成等待上（测试注入）
		sendSeq++;
		if (options.hooks?.failSendAt !== undefined && sendSeq === options.hooks.failSendAt) {
			throw new Error("soak 负控注入 send 失败");
		}
		conn.ws.send(JSON.stringify(cmd));
	};

	// 拥有的组件（随创建逐项登记，teardown 逐项收束、互不遮挡）
	let mock: ChildProcess | undefined;
	let modelgwAudit: AuditLog | undefined;
	let modelGw: ModelGateway | undefined;
	let gateway: Gateway | undefined;
	// W19：split 模式下网关栈整体在这个子进程里（含它自己的 mock/审计）。子进程以
	// detached（组 leader）启动：父进程持有进程组，收束走 TERM→KILL 整组（含 mock）。
	let gatewayChild: ChildProcess | undefined;
	// split 子进程进程组 id（= 子进程 pid，detached 组 leader）。收束以组存在性为准，
	// 不以 leader 存活或已知 mock pid 为前提（评审 r3 P1：ready 前 leader 已死时
	// mock 等组员仍属本组，必须整组收束）
	let gatewayGroupPgid: number | null = null;
	// 组已被正确清退（消失确认）：exit 兜底不再对旧组身份发信号（防 pid 复用误杀，评审 r3 P1）
	let gatewayGroupSettled = false;
	// ready 行携带的子进程 mock pid（未知窗口=ready 前失败，由组信号覆盖）
	let gatewayChildMockPid: number | null = null;
	// 收尾开始置位：此后的子进程 TERM/KILL 属预期收束，不计非预期退出（评审 r2 P1）
	let gatewayChildClosing = false;
	// W19：同进程模式的强制 GC 定时器（split 模式下 GC 在子进程内）
	let gcTimer: NodeJS.Timeout | undefined;
	let workerJoin: Promise<PromiseSettledResult<void>[]> | null = null;
	// 采样状态（teardown 须收束在途采样与探针子进程，评审 r3 P1）：sampler 定时器、
	// 在途采样 promise、本次拥有的探针子进程登记
	let sampler: NodeJS.Timeout | undefined;
	let samplingInFlight: Promise<void> | null = null;
	const liveProbes = new Set<ChildProcess>();
	// 强制收束标记：优雅收束预算耗尽进入 force close 即置位 → hardDeadlineExceeded（评审 r2 P1）
	let enteredForceClose = false;

	const killMockBounded = async (): Promise<void> => {
		if (!mock) return;
		const alive = (): boolean => mock!.exitCode === null && mock!.signalCode === null;
		if (alive()) {
			mock.kill("SIGTERM");
			const termMs = Math.max(500, Math.min(3_000, deadlineAt - Date.now()));
			if (!await waitForExit(mock, termMs)) mock.kill("SIGKILL");
			if (!await waitForExit(mock, 3_000)) teardownFailures.push("mock 子进程退出确认超时");
		}
	};

	// W19：网关栈子进程收束（killMockBounded 同款纪律）。子进程是组 leader：leader 仍活时
	// 组 TERM→KILL 逐级；随后以组存在性为准收尾——组仍在（leader 已退/已被杀而 mock 等
	// 组员残留）即对整组有界 KILL + 消失确认，不以 leader 存活或已知 mock pid 为前提
	// （评审 r3 P1）。正确清退（组消失确认）后置 gatewayGroupSettled，解除 exit 兜底
	// 中的旧组身份
	const stopChildBounded = async (): Promise<void> => {
		const pgid = gatewayGroupPgid;
		if (pgid === null) return;
		if (gatewayChild && gatewayChild.exitCode === null && gatewayChild.signalCode === null) {
			killProcessGroup(pgid, "SIGTERM");
			const termMs = Math.max(500, Math.min(5_000, deadlineAt - Date.now()));
			if (!await waitForExit(gatewayChild, termMs)) killProcessGroup(pgid, "SIGKILL");
			if (!await waitForExit(gatewayChild, 3_000)) teardownFailures.push("网关栈子进程退出确认超时");
		}
		if (groupAlive(pgid)) {
			killProcessGroup(pgid, "SIGKILL");
			if (!await waitGroupGone(pgid, 3_000)) teardownFailures.push("网关栈进程组收束确认超时");
		}
		if (!groupAlive(pgid)) gatewayGroupSettled = true;
	};

	// 强制收束：未优雅关闭的组件直接 close。预算耗尽也不得跳过（评审 r2 P1）——
	// 强制预算下限 1s；越限部分由调用方在收尾后计入 hardDeadlineExceeded
	const forceCloseComponents = async (): Promise<void> => {
		enteredForceClose = true;
		const targets: Array<[string, Promise<unknown>]> = [];
		if (gatewayChild) {
			const pgid = gatewayGroupPgid;
			targets.push(["网关栈子进程强制收束", (async () => {
				if (gatewayChild!.exitCode === null && gatewayChild!.signalCode === null) {
					killProcessGroup(pgid!, "SIGKILL"); // 整组：子进程被 SIGSTOP/SIGKILL 时 mock 同被收束
					if (!await waitForExit(gatewayChild!, 3_000)) throw new Error("网关栈子进程退出确认超时");
				}
				// 组仍存在（leader 已退/已死而 mock 等组员残留）同样整组 KILL + 消失确认，
				// 不以 leader 存活或已知 mock pid 为前提（评审 r3 P1）
				if (pgid !== null && groupAlive(pgid)) {
					killProcessGroup(pgid, "SIGKILL");
					if (!await waitGroupGone(pgid, 2_000)) throw new Error("网关栈进程组未随收束消失");
				}
			})()]);
		}
		if (gateway) targets.push(["gateway 强制关闭", gateway.close()]);
		if (modelGw) targets.push(["modelgw 强制关闭", modelGw.close()]);
		await Promise.all(targets.map(async ([label, p]) => {
			try { await boundedRace(p, Math.max(1_000, deadlineAt - Date.now()), `${label} 超时`); }
			catch (err) {
				teardownFailures.push(`${label}: ${err instanceof Error ? err.message.slice(0, 40) : "?"}`);
				errorOnce(`cleanup: ${label}`);
			}
		}));
	};

	const teardown = async (): Promise<void> => {
		gatewayChildClosing = true; // 此后子进程 TERM/KILL 属预期收束，不计非预期退出
		// ⓪ 停止周期采样并收束在途采样（评审 r3 P1）：强杀本次拥有的探针子进程（lsof/du）——
		//   探针退出后 execLine 结算、在途采样 promise 随即 settle；有界等待汇合并确认探针退出，
		//   采样收束不得把探针进程留过总预算
		if (sampler) clearInterval(sampler);
		if (gcTimer) clearInterval(gcTimer); // W19：强制 GC 定时器（同进程模式）
		for (const p of liveProbes) { try { p.kill("SIGKILL"); } catch { /* 已退出 */ } }
		if (samplingInFlight) {
			const probing = samplingInFlight;
			try { await boundedRace(probing, 2_000, "在途采样收束超时"); }
			catch (err) {
				teardownFailures.push(`在途采样收束: ${err instanceof Error ? err.message.slice(0, 40) : "?"}`);
				errorOnce("cleanup: 在途采样收束");
			}
		}
		for (const p of [...liveProbes]) {
			if (!await waitForExit(p, 2_000)) teardownFailures.push("采样探针子进程退出确认超时");
		}
		// ① 本次拥有的连接：同步 terminate（立即释放，不等优雅 close；等待者已由 close 事件拒绝）
		for (const c of conns.splice(0)) { try { c.ws.terminate(); } catch { /* 已关 */ } }
		// ② 优雅关闭并发推进、互不遮挡（一个挂起不阻塞其他步骤），预算 = 距强制收束预留窗；
		//   预算耗尽/步骤超时不得跳过关闭，统一由强制收束兜底（评审 r2 P1）
		const gracefulBudget = (): number => softDeadlineAt - Date.now();
		const graceful = async (label: string, run: () => Promise<unknown>): Promise<boolean> => {
			const budget = gracefulBudget();
			if (budget <= 0) {
				// 无优雅预算：不启动优雅路径，交由强制收束兜底；未完成优雅收束如实计清理失败
				teardownFailures.push(`${label}: 优雅收束预算耗尽（由强制收束兜底）`);
				errorOnce(`cleanup: ${label}`);
				return false;
			}
			try {
				await boundedRace(run(), budget, "优雅收束预算耗尽");
				return true;
			} catch (err) {
				teardownFailures.push(`${label}: ${err instanceof Error ? err.message.slice(0, 60) : "?"}`);
				errorOnce(`cleanup: ${label}`);
				return false;
			}
		};
		const gracefulDone = await Promise.all([
			gatewayChild
				? graceful("网关栈子进程收束", async () => {
					if (gatewayChild!.exitCode === null && gatewayChild!.signalCode === null) {
						killProcessGroup(gatewayChild!.pid!, "SIGTERM"); // 整组 TERM：子进程优雅收束它的 mock/审计后退出
						if (!await waitForExit(gatewayChild!, 10_000)) throw new Error("子进程 TERM 后未在预期内退出");
					}
				})
				: Promise.resolve(true),
			gateway
				? graceful("gateway shutdown", async () => {
					const base = (): Promise<void> => gateway!.shutdown({ drainMs: 5_000 });
					return options.hooks?.decorateGatewayShutdown ? options.hooks.decorateGatewayShutdown(base) : base();
				})
				: Promise.resolve(true),
			modelGw ? graceful("modelgw close", () => modelGw!.close()) : Promise.resolve(true),
		]);
		if ((gatewayChild && !gracefulDone[0]) || (gateway && !gracefulDone[1]) || (modelGw && !gracefulDone[2])) await forceCloseComponents();
		// ③ 等待 worker 汇合（有界）后才关审计、删 runRoot（评审 r2 P1：先收束、确认、再清理）
		if (workerJoin) {
			try { await boundedRace(workerJoin, Math.max(1_000, Math.min(3_000, deadlineAt - Date.now())), "worker 汇合超时"); }
			catch (err) {
				teardownFailures.push(`worker 汇合: ${err instanceof Error ? err.message.slice(0, 40) : "?"}`);
				errorOnce("cleanup: worker 汇合");
			}
		}
		if (modelgwAudit) { try { modelgwAudit.close(); } catch (err) { teardownFailures.push(`modelgw audit close: ${err instanceof Error ? err.message.slice(0, 40) : "?"}`); } }
		// ④ mock 子进程：确认退出后才返回（TERM → KILL 逐级）；split 模式下网关栈子进程
		//   同样在此兜底确认（优雅/强制路径均应已退出，此处仅为不跳过的最后防线）
		await killMockBounded();
		await stopChildBounded();
		// ⑤ 临时 runRoot（审计扫描已在 teardown 前完成）
		if (!options.keep) {
			try { rmSync(runRoot, { recursive: true, force: true }); } catch (err) { teardownFailures.push(`runRoot 清理: ${err instanceof Error ? err.message.slice(0, 40) : "?"}`); }
		}
		process.removeListener("unhandledRejection", onRejection);
		process.removeListener("uncaughtException", onUncaught);
	};

	let phaseACollect: {
		t0: number;
		actualDurationMs: number;
	} | null = null;
	// W21 r2：split 子进程采样行的恰一次消费状态（报告层覆盖窗聚合用，出 try 作用域后仍可用）
	let childPerfReader: GatewayChildPerfReader | null = null;
	const childPerfLines: GatewayChildPerfLine[] = [];
	let childPerfGaps = 0;

	try {
		// W19：--gc-every-ms 在同进程模式下要求 --expose-gc（split 模式由父进程传给子进程）
		if (options.gcEveryMs && !options.splitProcess && typeof globalThis.gc !== "function") {
			throw new Error("--gc-every-ms 需以 node --expose-gc 运行（split 模式自动传给子进程）");
		}
		// W19：split 模式子进程的周期内存采样文件（memoryUsage 全字段 + sqlite WAL + sessionCount）
		const memFile = join(runRoot, "gateway-mem.jsonl");
		let gwPortAtStartup: number;

		if (options.splitProcess) {
			// ①' split 模式：网关栈（mock+ModelGateway+Gateway）整体在子进程
			//   （scripts/soak-gateway-child.ts），子进程纳入统一 teardown 与总时长硬上限
			//   （SIGTERM 优雅 → SIGKILL 强制）。临时 token 只经 argv 传给本机回环子进程，
			//   不落盘不入档
			const childCfg = {
				gwToken: GW_TOKEN, modelProxyToken: MODEL_PROXY_TOKEN, sessions: options.sessions,
				stateRoot, workspaceRoot, auditFile, modelgwAuditFile, memFile,
				sampleIntervalMs: options.sampleIntervalMs, gcEveryMs: options.gcEveryMs,
				perf: options.perf === true,
			};
			// spawn 无 fork 的 execArgv 语义：--expose-gc 以显式 CLI 参数传给子进程；
			// detached（POSIX）使子进程成为组 leader，父进程可整组收束含它的 mock（评审 r2 P1）
			let childCmd = process.execPath;
			let childArgs = [...(options.gcEveryMs ? ["--expose-gc"] : []), GATEWAY_CHILD, JSON.stringify(childCfg)];
			if (options.hooks?.wrapGatewayChildCommand) ({ execPath: childCmd, args: childArgs } = options.hooks.wrapGatewayChildCommand(childCmd, childArgs));
			const child = spawn(childCmd, childArgs, { stdio: ["ignore", "pipe", "inherit"], detached: true } as SpawnOptions);
			gatewayChild = child;
			gatewayGroupPgid = child.pid ?? null;
			console.error(`[soak] 网关栈子进程 pid ${child.pid} · runRoot ${runRoot}`);
			// 整个生命周期的退出观测（评审 r2 P1）：非零退出（含启动失败/子进程内收束失败
			// exit 1）恒计入 errors（errorsTotal 恒定 FAIL 判据）；非收尾期被信号终止同计
			child.on("exit", (code: number | null, signal: NodeJS.Signals | null) => {
				if (code !== null && code !== 0) errorOnce(`gatewayChildExit: code=${code}`);
				else if (signal !== null && !gatewayChildClosing) errorOnce(`gatewayChildExit: signal=${signal}`);
			});
			// 父进程退出兜底：组 SIGKILL（子进程被 SIGKILL 后无法自清理，mock 只能由组信号收束）；
			// runSoak 正常收尾确认组已消失后置 gatewayGroupSettled，兜底不再对旧组身份发信号
			//（防 pid 复用误杀无关进程组，评审 r3 P1）
			process.on("exit", () => {
				if (gatewayGroupSettled) return;
				if (!killProcessGroup(child.pid!, "SIGKILL")) { try { child.kill("SIGKILL"); } catch { /* 已退 */ } }
			});
			const ready = await withDeadline(waitForChildReady(child, "网关栈子进程"), deadlineAt, "网关栈子进程启动", startupAbort);
			gwPortAtStartup = ready.port;
			gatewayChildMockPid = ready.mockPid; // 父进程持有：收束后逐 pid 确认无孤儿（评审 r2 P1）
			startupSettled = true; // 此后的信号走 stopping 路径（同一收尾）
			options.hooks?.onGatewayChild?.({ pid: child.pid!, runRoot }); // 负控/可观测注入点（CLI 不传）
			options.hooks?.onPorts?.({ gatewayPort: gwPortAtStartup, modelPort: 0 }); // split 模式 hooks 仅端口通报（无进程内 modelgw）
			console.error(`[soak] 网关就绪 http://127.0.0.1:${gwPortAtStartup}（子进程 pid ${child.pid} · mock ${gatewayChildMockPid ?? "?"}）· 并发 ${options.sessions} · 计划 ${Math.round(options.plannedDurationMs / 1000)}s · 采样 ${options.sampleIntervalMs}ms`);
		} else {
			// ① mock 模型子进程（仅文本回复；脚本耗尽后 mock 自身返回兜底文本，不中断）。
			//   exit 兜底先于任何 await 注册：启动窗口失败不得孤儿化 mock（demo 同款教训）
			mock = spawn(process.execPath, [MOCK, "0", JSON.stringify([{ text: "soak-ok" }])], { stdio: ["ignore", "pipe", "inherit"] });
			console.error(`[soak] mock 模型 pid ${mock.pid} · runRoot ${runRoot}`);
			process.on("exit", () => mock!.kill("SIGKILL"));
			const mockPort = await withDeadline(waitForPort(mock, "mock 模型"), deadlineAt, "mock 模型启动", startupAbort);

			// ② ModelGateway（唯一持上游凭据，demo 同款接线）
			modelgwAudit = AuditLog.open(modelgwAuditFile);
			modelGw = new ModelGateway({
				port: 0, host: "127.0.0.1", token: MODEL_PROXY_TOKEN,
				upstreams: [{ id: "soak-mock", baseUrl: `http://127.0.0.1:${mockPort}/v1`, apiKey: "UPSTREAM-KEY-never-leaves-modelgw" }],
				egressAllowlist: ["127.0.0.1"], audit: modelgwAudit,
			});
			const modelPort = await withDeadline(modelGw.listen(), deadlineAt, "modelgw 启动", startupAbort);

			// ③ Gateway（本机开发模式 loopback；文本回复不触发工具，无 git wiring，
			//    与 benchmark 管道同款最小配置）
			gateway = new Gateway({
				mode: "demo",
				port: 0,
				host: "127.0.0.1",
				token: GW_TOKEN,
				policyFile: join(REPO, "config/policy.yaml"),
				auditFile,
				workspaceRoot,
				stateRoot,
				webRoot: join(REPO, "web"),
				approvalTimeoutMs: 10_000,
				maxSessions: options.sessions + 20,
				limits: { maxConnections: options.sessions * 2 + 20, maxConnectionsPerPrincipal: options.sessions * 2 + 20 },
				model: { baseUrl: `http://127.0.0.1:${modelPort}/v1`, token: MODEL_PROXY_TOKEN, model: "mock-model" },
			});
			if (options.hooks?.beforeGatewayListen) {
				await options.hooks.beforeGatewayListen({ mockPid: mock.pid!, runRoot });
			}
			gwPortAtStartup = await withDeadline(gateway.listen(), deadlineAt, "gateway 启动", startupAbort);
			startupSettled = true; // 此后的信号走 stopping 路径（同一收尾）
			options.hooks?.onPorts?.({ gatewayPort: gwPortAtStartup, modelPort });
			console.error(`[soak] 网关就绪 http://127.0.0.1:${gwPortAtStartup}（pid ${process.pid}）· 并发 ${options.sessions} · 计划 ${Math.round(options.plannedDurationMs / 1000)}s · 采样 ${options.sampleIntervalMs}ms`);
		}
		const gwBase = `http://127.0.0.1:${gwPortAtStartup}`;

		// ④ 采样器（固定间隔；重叠保护）。探针超时取 min(5s, 剩余总预算)（评审 r3 P1）
		const t0 = performance.now();
		const stopAt = t0 + options.plannedDurationMs;
		let sampling = true;
		// W21：--perf 时的驱动自身指标 meter（关闭时不建直方图/不采样，零开销）
		const drvCpu = options.perf ? new CpuMeter() : null;
		const drvElu = options.perf ? new EluMeter() : null;
		const drvDelay = new LoopDelayWindow(options.perf === true);
		const fdProbeCommand = options.hooks?.fdProbeCommand;
		// W21 r2（评审 r2 P2-1）：split 模式子进程采样行的恰好一次消费者。每拍读完整
		// JSONL（不只读末行）：重复行去重、相邻唯一行差分、序号缺口计数；内存字段只取
		// 最新唯一行且停更超 2 个采样周期视为陈旧置 null（不复制旧观测）。同进程模式下
		// 直接取本进程 memoryUsage 全字段
		if (options.splitProcess) childPerfReader = new GatewayChildPerfReader();
		const numField = (line: Record<string, unknown> | null, key: string): number | null => {
			const v = line?.[key];
			return typeof v === "number" && Number.isFinite(v) ? v : null;
		};
		const readChildSample = (): GatewayChildPerfConsumeResult | null => {
			if (!gatewayChild || gatewayChild.exitCode !== null || gatewayChild.signalCode !== null) return null; // 子进程已退出
			if (childPerfReader === null) return null;
			let text: string | null = null;
			try {
				if (existsSync(memFile)) text = readFileSync(memFile, "utf8");
			} catch { text = null; }
			if (text === null) return null;
			return childPerfReader.consume(parseChildPerfLines(text), performance.now(), 2 * options.sampleIntervalMs);
		};
		const takeSample = async (): Promise<SoakSample> => {
			const childConsume = options.splitProcess ? readChildSample() : null;
			if (childConsume !== null && childConsume.newLines.length > 0) {
				childPerfLines.push(...childConsume.newLines);
				childPerfGaps += childConsume.gaps;
			}
			// 停更（无新行超 2 个采样周期）：内存/会话字段置 null，不复制旧观测（评审 r2 P2 语义保留）
			const childLine = childConsume !== null && childConsume.fresh ? childConsume.latest as unknown as Record<string, unknown> | null : null;
			const num = (key: string): number | null => numField(childLine, key);
			const mem = options.splitProcess ? null : process.memoryUsage();
			// W21：逐组件指标（--perf 时；关闭 = perf null 零开销路径）。网关字段取子进程
			// 采样行差分（同进程形态网关与驱动不可分离，恒 null 不冒充）；mock CPU 用 ps
			// 探针（split = 子进程 mock pid，同进程 = 本进程 spawn 的 mock pid）
			let perf: PerfSample | null = null;
			if (options.perf && drvCpu !== null && drvElu !== null) {
				const mockPid = options.splitProcess ? gatewayChildMockPid : mock?.pid ?? null;
				const drvCpuSample = drvCpu.sample();
				const drvDelaySample = drvDelay.sample();
				perf = {
					...(options.splitProcess && childConsume !== null ? childConsume.merged : nullPerfSample()),
					drvCpuUserMs: drvCpuSample.userMs,
					drvCpuSystemMs: drvCpuSample.systemMs,
					drvCpuUtil: drvCpuSample.util,
					drvElu: drvElu.sample(),
					drvDelayP50Ms: drvDelaySample.p50Ms,
					drvDelayP99Ms: drvDelaySample.p99Ms,
					mockCpuMs: mockPid !== null ? await psCpuTimeMs(mockPid, deadlineAt, liveProbes) : null,
					loadAvg1: loadavg()[0] ?? null,
				};
			}
			const fdSample = async (): Promise<number | null> => {
				// 负控注入替换 fd 探针命令（默认 lsof）；超时同样受剩余总预算约束；
				// split 模式探针对象是网关栈子进程 pid
				const pid = options.splitProcess ? gatewayChild!.pid! : process.pid;
				if (fdProbeCommand) {
					const budget = probeTimeoutMs(deadlineAt);
					if (budget <= 0) return null;
					const out = await execLine(fdProbeCommand.cmd, fdProbeCommand.args, budget, liveProbes);
					const n = Number(out?.trim());
					return out !== null && Number.isFinite(n) ? n : null;
				}
				return fdCount(pid, deadlineAt, liveProbes);
			};
			return {
				tMs: performance.now() - t0,
				rssBytes: options.splitProcess ? num("rssBytes") : mem!.rss,
				heapUsedBytes: options.splitProcess ? num("heapUsedBytes") : mem!.heapUsed,
				heapTotalBytes: options.splitProcess ? num("heapTotalBytes") : mem!.heapTotal,
				externalBytes: options.splitProcess ? num("externalBytes") : mem!.external,
				arrayBuffersBytes: options.splitProcess ? num("arrayBuffersBytes") : mem!.arrayBuffers,
				// split 模式 sqlite WAL 由子进程采样行携带（避免父子重复遍历）；同进程模式自遍历
				sqliteWalBytes: options.splitProcess ? num("sqliteWalBytes") : walBytes(stateRoot),
				fdCount: await fdSample(),
				driverWs: liveWs(),
				gatewaySessions: options.splitProcess ? num("gatewaySessions") : gateway!.sessionCount,
				gatewaySampleTMs: options.splitProcess ? num("tMs") : null, // 子进程采样行自带 tMs：可核对的采样时间戳
				stateDirBytes: await duSize(stateRoot, deadlineAt, liveProbes),
				auditBytes: fileSize(auditFile),
				perf,
			};
		};
		const samplerTick = (): void => {
			if (samplingInFlight) return; // 重叠保护
			samplingInFlight = (async () => {
				try {
					const s = await takeSample();
					samples.push(s);
					if (samples.length % 12 === 0) {
						console.error(`[soak] ${(s.tMs / 1000).toFixed(0)}s · 完成 ${counters.promptsCompleted} · RSS ${s.rssBytes === null ? "?" : (s.rssBytes / 1048576).toFixed(0) + "MB"} · fd ${s.fdCount ?? "?"} · 会话 ${s.gatewaySessions ?? "?"} · WS ${s.driverWs}`);
					}
				} finally {
					samplingInFlight = null;
				}
			})();
			// 采样自身失败不冒泡为 unhandledRejection（探针均已内部兜底为 null，不影响错误判定语义）
			samplingInFlight.catch(() => {});
		};
		sampler = setInterval(samplerTick, options.sampleIntervalMs);
		sampler.unref();
		// W19：同进程模式的强制 GC 对照（启动时已校验 --expose-gc；split 模式在子进程内做）
		if (options.gcEveryMs && !options.splitProcess) {
			gcTimer = setInterval(() => globalThis.gc?.(), options.gcEveryMs);
			gcTimer.unref();
		}

		// ⑤ N 条并发会话 worker
		const worker = async (): Promise<void> => {
			let conn: SoakConn | null = null;
			let done = 0;
			while (!stopping && performance.now() < stopAt) {
				let promptInFlight = false;
				try {
					if (!conn) {
						conn = await connect({ token: GW_TOKEN, actor: "owner" }, gwBase);
						conns.push(conn);
						await waitFor(conn, (e) => e.type === "session.ready", STEP_TIMEOUT.ready, "session.ready");
						counters.sessionsCreated++;
					}
					const c = conn;
					const promptAt = performance.now();
					counters.promptsSent++;
					promptInFlight = true;
					send(c, { type: "prompt", text: "soak-prompt", requestId: `${runId}-${counters.promptsSent}` });
					const ttftWait = waitFor(c, (e) => e.type === "message.text", STEP_TIMEOUT.ttft, "首 token")
						.then(() => ttftSamples.push(performance.now() - promptAt));
					const settledWait = waitFor(c, (e) => e.type === "agent.settled", STEP_TIMEOUT.settled, "agent.settled")
						.then(() => {
							completionSamples.push(performance.now() - promptAt);
							counters.promptsCompleted++;
						});
					await Promise.all([ttftWait, settledWait]);
					promptInFlight = false;
					done++;
					if (options.reconnectEvery > 0 && done % options.reconnectEvery === 0 && performance.now() < stopAt) {
						// 游标断线重连：断开后带 lastSeq+epoch 重连同一会话；
						// 重连对象保留 sessionId（服务端游标命中直发增量、不再发 session.ready，
						// 不保留则后续重连被静默跳过 —— 评审 r1 P2）
						const sessionId = c.sessionId;
						if (sessionId === null) throw new Error("重连缺会话身份（session.ready 未携带 sessionId）");
						await closeWs(c);
						const at = performance.now();
						const next = await connect(
							{ token: GW_TOKEN, actor: "owner", session: sessionId, lastSeq: String(c.lastSeq ?? 0), epoch: c.epoch },
							gwBase,
						);
						conns.push(next);
						next.sessionId = sessionId;
						// 游标重连到可操作：等服务端首帧（attached 控制帧或快照/增量首帧，以先到者为准；
						// 窗口内增量补发无快照帧，不能只等 session.snapshot）
						const reconnectDeadline = performance.now() + STEP_TIMEOUT.reconnectFirstFrame;
						while (next.firstFrameAt === null && !next.closed && performance.now() < reconnectDeadline) await sleep(10);
						if (next.firstFrameAt === null) throw new Error("重连无服务端响应");
						reconnectSamples.push((next.firstFrameAt ?? performance.now()) - at);
						counters.reconnects++;
						conns.splice(conns.indexOf(c), 1);
						conn = next;
					}
					if (options.endEvery > 0 && done % options.endEvery === 0 && performance.now() < stopAt && conn !== null) {
						// owner 显式 session.end：以服务端精确成功关闭（4003「会话已终止」）计数，
						// 超时/其他关闭码计错，客户端 close 不算终止成功（评审 r1 P2）
						const c2 = conn;
						await endSessionBounded(c2.ws, STEP_TIMEOUT.endClose);
						conns.splice(conns.indexOf(c2), 1);
						counters.sessionEnds++;
						conn = null;
					} else {
						const wait = Math.min(options.promptIntervalMs, Math.max(0, stopAt - performance.now()));
						await sleep(wait);
					}
				} catch (err) {
					const stoppingNow = stopping || performance.now() >= stopAt;
					if (promptInFlight && stoppingNow) {
						// 停止窗口（到点/SIGINT/硬上限）内被放弃的在途 prompt：记 abandoned 不算
						// 错误（prompt 丢失判据中扣除；硬上限触发另有 FAIL 判据）
						counters.promptsAbandoned++;
					} else {
						errorOnce(err instanceof Error ? err.message.split("（")[0]?.slice(0, 60) ?? "unknown" : "unknown");
					}
					if (conn) {
						await closeWs(conn).catch(() => {});
						const i = conns.indexOf(conn);
						if (i >= 0) conns.splice(i, 1);
						conn = null;
					}
					if (!stoppingNow) await sleep(500);
				}
			}
			if (conn) {
				await closeWs(conn).catch(() => {});
				const i = conns.indexOf(conn);
				if (i >= 0) conns.splice(i, 1);
			}
		};
		const workerRuns = Array.from({ length: options.sessions }, () => worker());
		workerJoin = Promise.allSettled(workerRuns);

		// ⑥ 到点收尾：主等待只看 stopping/stopAt；worker 汇合有界（总上限约束），
		//   到期未汇合 → 强制关闭本次拥有的全部连接（等待者经 close 拒绝 → worker 收尾）
		while (!stopping && performance.now() < stopAt) await sleep(200);
		stopping = true;
		try {
			await withDeadline(workerJoin!, deadlineAt, "worker 汇合");
		} catch {
			hardDeadlineExceeded = true;
			for (const c of conns.splice(0)) { try { c.ws.terminate(); } catch { /* 已关 */ } }
			try {
				await withDeadline(workerJoin!, Math.min(deadlineAt, Date.now() + 3_000), "worker 强制汇合");
			} catch { /* hardDeadlineExceeded 已置位 */ }
		}

		sampling = false;
		clearInterval(sampler);
		// 末次采样受总预算约束（评审 r3 P1）：deadline 已到 → 跳过直接收尾（不再启动探针，
		// 末次采样不得把服务关闭推迟数秒）；未到 → 探针超时取 min(5s, 剩余预算)（takeSample 内部）
		if (Date.now() < deadlineAt) samples.push(await takeSample());

		// 审计 error 条目旁证（有界文件顺序扫描，teardown 关闭组件前完成）
		try {
			if (existsSync(auditFile)) {
				for (const line of readFileSync(auditFile, "utf8").split("\n")) {
					if (line.includes('"kind":"error"')) counters.auditErrorEntries++;
				}
			}
		} catch { /* 审计文件不可读时如实留空 */ }

		hardDeadlineExceeded = hardDeadlineExceeded || Date.now() >= deadlineAt;
		phaseACollect = { t0, actualDurationMs: performance.now() - t0 };
	} finally {
		// 信号处理器先摘：teardown 后不再需要；最外层 finally 必移除（评审 r2 P2）
		process.removeListener("SIGINT", onSignal);
		process.removeListener("SIGTERM", onSignal);
		// 全部自有资源统一收束（评审 r1 P1：启动异常同样走这里；mock 退出确认后才返回）。
		// 清理期间越过总上限/进入强制收束同样置硬上限标记（评审 r2 P1）
		if (Date.now() >= deadlineAt) hardDeadlineExceeded = true;
		await teardown();
		hardDeadlineExceeded = hardDeadlineExceeded || enteredForceClose || Date.now() >= deadlineAt;
	}

	if (!phaseACollect) {
		// 启动失败：资源已收束，把失败如实抛给调用方（CLI → 非零退出）
		const details = teardownFailures.length > 0 ? `（清理失败: ${teardownFailures.join("; ")}）` : "";
		throw new Error(`soak 启动失败${details}`);
	}
	const { t0, actualDurationMs } = phaseACollect;

	// ⑦ 报告（此时全部自有资源已释放；报告写盘失败直接抛 → CLI 非零退出）
	const endedAt = new Date();
	// 清理失败已在 teardown 中 errorOnce（"cleanup: " 前缀）；这里只归计数
	counters.cleanupFailures = teardownFailures.length;
	const latency = {
		ttft: latencyStats(ttftSamples),
		completion: latencyStats(completionSamples),
		reconnectOperable: latencyStats(reconnectSamples),
	};
	const resources = {
		rssSlopeBytesPerMin: sampleSlopePerMin(samples, (s) => s.rssBytes),
		heapSlopeBytesPerMin: sampleSlopePerMin(samples, (s) => s.heapUsedBytes),
		fdSlopePerMin: sampleSlopePerMin(samples, (s) => s.fdCount),
		rssSlopePostWarmupBytesPerMin: sampleSlopePerMin(samples, (s) => s.rssBytes, SOAK_WARMUP_MS),
		heapSlopePostWarmupBytesPerMin: sampleSlopePerMin(samples, (s) => s.heapUsedBytes, SOAK_WARMUP_MS),
		fdSlopePostWarmupPerMin: sampleSlopePerMin(samples, (s) => s.fdCount, SOAK_WARMUP_MS),
		// W19：RSS 增长归因用斜率（不参与判定，仅透明入报告）
		externalSlopePostWarmupBytesPerMin: sampleSlopePerMin(samples, (s) => s.externalBytes, SOAK_WARMUP_MS),
		arrayBuffersSlopePostWarmupBytesPerMin: sampleSlopePerMin(samples, (s) => s.arrayBuffersBytes, SOAK_WARMUP_MS),
		sqliteWalSlopePostWarmupBytesPerMin: sampleSlopePerMin(samples, (s) => s.sqliteWalBytes, SOAK_WARMUP_MS),
	};
	const verdict = evaluateSoak({
		counters,
		cleanupFailures: teardownFailures.length,
		hardDeadlineExceeded,
		latency,
		resources: {
			rssSlopeBytesPerMin: resources.rssSlopePostWarmupBytesPerMin,
			heapSlopeBytesPerMin: resources.heapSlopePostWarmupBytesPerMin,
			fdSlopePerMin: resources.fdSlopePostWarmupPerMin,
		},
		actualDurationMs,
	}, options.thresholds);
	const report: SoakReport = {
		runId,
		startedAt: startedAt.toISOString(),
		endedAt: endedAt.toISOString(),
		plannedDurationMs: options.plannedDurationMs,
		actualDurationMs,
		config: {
			sessions: options.sessions,
			sampleIntervalMs: options.sampleIntervalMs,
			promptIntervalMs: options.promptIntervalMs,
			reconnectEvery: options.reconnectEvery,
			endEvery: options.endEvery,
			gatewayPid: options.splitProcess ? gatewayChild!.pid! : process.pid,
			splitProcess: options.splitProcess,
			gcEveryMs: options.gcEveryMs,
			perf: options.perf === true,
			backend: "local（LocalBackend 宿主机子进程，无强隔离；本机开发模式 loopback 单实例）",
			modelChannel: "mock 模型 → ModelGateway → Gateway（mock 通道，无 git wiring，文本回复不触发工具）",
			hardCapGraceMs: graceMs,
			thresholds: options.thresholds,
		},
		meta: {
			nodeVersion: process.version,
			platform: `${process.platform}-${process.arch}`,
			cpus: (await import("node:os")).cpus().length,
			totalMemBytes: (await import("node:os")).totalmem(),
			repoCommit: (await execLine("git", ["rev-parse", "--short", "HEAD"], 2_000))?.trim() || null,
		},
		declaration: [
			"mock 模型通道（tests/fixtures/mock-model.mjs，仅文本回复），非真实模型 SLO",
			"本机单实例 Gateway（LocalBackend），非生产 24h soak，不外推生产结论",
			"首 token 延迟在 mock 通道下只反映管道开销（Gateway→Session→ModelGateway→mock）",
			"重连到可操作 = 重连发起到收到服务端首帧（attached 控制帧或快照/增量首帧，以先到者为准）",
			"session.end 以服务端精确成功关闭（4003「会话已终止」）计数；客户端 close/超时不算终止成功",
			"游标重连保留 sessionId（服务端游标命中不发 session.ready），同会话可连续多次游标重连",
			"停止窗口内的在途 prompt 记 abandoned 不计错误；prompt 丢失（发出−完成−放弃）>0 判 FAIL",
			"总时长硬上限覆盖启动+运行+收尾（grace 内预留固定 force 窗，优雅收束预算耗尽即强制收束）；触发即 FAIL。资源趋势仅 run ≥2min 判定（短跑 skipped）",
			"state 目录与审计文件大小随会话数与 prompt 数按比例增长，属活动量而非泄漏判据",
			"fd 数经 lsof 取得，state 目录大小经 du 取得；平台不可用时为 null（不冒充 0）",
			options.splitProcess
				? "W19 split-process：网关栈（mock+ModelGateway+Gateway）在独立子进程，RSS/memoryUsage 全字段取子进程采样（不混入驱动自身）"
				: "W18 同进程形态：RSS/heap 取本进程 memoryUsage，含驱动自身占用（归因实验用 split-process 模式分离）",
			options.gcEveryMs
				? `W19：每 ${options.gcEveryMs}ms 强制 GC 对照（--expose-gc）；GC 对照的斜率差仅为观察，不能据此量化来源份额`
				: "未启用强制 GC 对照（--gc-every-ms），RSS 含 V8 堆自然增长份额",
			options.perf
				? "W21 --perf：逐组件指标随采样落盘（网关子进程 CPU/事件循环/审计 append 耗时、驱动同类、mock CPU ps 探针、宿主 load1）；网关归因仅 split-process 可分离，null=未采到；区间指标为子进程累计快照按唯一序号差分（恰好一次消费，序号缺口计入 resources.childPerf.gaps），busy 分母=子进程覆盖窗墙钟，不参与判定"
				: "未启用 --perf 逐组件指标采集",
			"报告不含 token/prompt 内容等敏感信息；临时 runRoot 收尾即删（--keep 可保留调试）",
		],
		totals: counters,
		hardDeadlineExceeded,
		latency,
		resources: {
			samples,
			first: samples[0] ?? null,
			last: samples[samples.length - 1] ?? null,
			...resources,
			stateDirSlopeBytesPerMin: sampleSlopePerMin(samples, (s) => s.stateDirBytes),
			auditSlopeBytesPerMin: sampleSlopePerMin(samples, (s) => s.auditBytes),
			// W21 r2：唯一序号行覆盖窗聚合（busy 分母=子进程覆盖窗墙钟；收尾补采后仍恰一次）
			childPerf: options.perf && options.splitProcess ? computeChildPerfCoverage(childPerfLines, childPerfGaps) : null,
		},
		verdict,
	};

	if (options.outputDir) {
		mkdirSync(options.outputDir, { recursive: true });
		writeFileSync(join(options.outputDir, "report.json"), JSON.stringify(report, null, 2) + "\n");
		writeFileSync(join(options.outputDir, "summary.md"), `# soak ${runId}\n\n\`\`\`\n${renderSummary(report)}\n\`\`\`\n`);
	}
	console.error(renderSummary(report));
	return report;
}

/* ---------------- CLI ---------------- */

function main(): void {
	const parsed = parseSoakArgs(process.argv.slice(2));
	if (!parsed.ok) {
		for (const e of parsed.errors) console.error(`参数非法：${e}`);
		process.exit(2);
	}
	const options = parsed.options;
	if (!options.outputDir) {
		// 默认证据目录：docs/soak/evidence/<runid>（仓库内归档）
		const stamp = new Date().toISOString().replace(/[-:T.]/g, "").slice(0, 14);
		options.outputDir = join(REPO, "docs/soak/evidence", `soak-${stamp}`);
	}
	void runSoak(options).then((report) => {
		console.error(`[soak] ${report.runId} 判定 ${report.verdict.pass ? "PASS" : "FAIL"} · 报告 ${options.outputDir}/report.json`);
		// 显式退出：收尾后不遗留任何 handle（硬上限收尾后网关关闭可能未及优雅完成）
		process.exit(exitCodeForReport(report));
	}, (err) => {
		console.error(`[soak] 运行失败: ${err instanceof Error ? err.stack ?? err.message : String(err)}`);
		process.exit(1);
	});
}

if (process.argv[1] && import.meta.url === new URL(`file://${process.argv[1]}`).href) {
	main();
}
