/**
 * W21（scaling-bottleneck）：soak 逐组件指标采集原语（最小侵入、可关闭）。
 *
 * 目标：给单节点瓶颈归因提供逐组件证据——网关栈子进程（Gateway+ModelGateway）
 * CPU/事件循环利用率/事件循环延迟、网关侧持久化调用（审计 append+fdatasync）耗时
 * 分布、驱动进程同类指标、mock 模型进程 CPU（ps 探针）、宿主负载。
 *
 * 诚实性边界（与 soak-report 同纪律）：
 * - null = 未采到（区间无观测/探针失败/平台不可用），绝不冒充 0；
 * - 关闭开关（--perf 不传）时零开销：不建直方图、不定时器、不启动探针、不包审计；
 * - 采集只观测、不参与判定：evaluateSoak 判据与阈值完全不动。
 *
 * W21 r2 区间恰好一次协议（评审 r2 P2-1）：子进程每拍写一行（seq 单调递增），count/sum/CPU/ELU-idle 为累计快照，分位为逐窗清空的区间值；父进程按序号逐行消费完整 JSONL（不只读末行），重复行去重、相邻唯一行差分、序号缺口计数（GatewayChildPerfReader）。
 * 归因边界：网关字段只在 split-process 模式可分离（子进程采样行携带）；
 * 同进程形态下网关与驱动共享一个事件循环，gw 字段恒 null（不冒充）。
 * pi-durable sqlite 存储无现成写耗时钩子，本模块只覆盖网关侧审计 append；
 * sqlite 写路径不在归因直接测量内（见 scaling-bottleneck 文档）。
 */
import { monitorEventLoopDelay, performance, type IntervalHistogram } from "node:perf_hooks";
import type { AuditLog } from "../src/audit/log.ts";
import { percentile } from "./soak-report.ts";

/** 一拍逐组件指标（SoakSample.perf；网关字段由父进程对子进程采样行按序号差分合并而来） */
export interface PerfSample {
	/** 网关栈子进程累计 CPU（process.cpuUsage，ms；split 模式采到，同进程模式=null） */
	gwCpuUserMs: number | null;
	gwCpuSystemMs: number | null;
	/** 网关子进程区间 CPU 利用率（相邻唯一行累计 CPU 差分/子进程时钟 Δt；单核口径：1.0=一个满核，未除宿主核数；首拍/零间隔=null） */
	gwCpuUtil: number | null;
	/** 网关子进程区间事件循环利用率（相邻唯一行累计忙时差分 Δactive/Δt，0..1；首拍=null） */
	gwElu: number | null;
	/** 网关子进程区间事件循环延迟 p50/p99（monitorEventLoopDelay，ms；子进程逐窗清空、每唯一行恰一次消费；区间无观测=null） */
	gwDelayP50Ms: number | null;
	gwDelayP99Ms: number | null;
	/** 网关审计 append（含 fdatasync）区间计数/累计耗时（相邻唯一行累计差分，子进程覆盖窗口径）/耗时分布（未启用=null，count 0 也是实数） */
	auditCount: number | null;
	auditSumMs: number | null;
	auditP50Ms: number | null;
	auditP99Ms: number | null;
	/** 模型网关审计同上 */
	mAuditCount: number | null;
	mAuditSumMs: number | null;
	mAuditP50Ms: number | null;
	mAuditP99Ms: number | null;
	/** 驱动进程同类指标（process.cpuUsage / ELU / monitorEventLoopDelay） */
	drvCpuUserMs: number | null;
	drvCpuSystemMs: number | null;
	drvCpuUtil: number | null;
	drvElu: number | null;
	drvDelayP50Ms: number | null;
	drvDelayP99Ms: number | null;
	/** mock 模型进程累计 CPU（ps -o time= 探针；平台不可用/超时/无 pid=null） */
	mockCpuMs: number | null;
	/** 宿主 1 分钟负载（os.loadavg()[0]；不可用=null） */
	loadAvg1: number | null;
}

/** 全 null 的 PerfSample（关闭开关/无观测时的形状；null 不冒充数值） */
export function nullPerfSample(): PerfSample {
	return {
		gwCpuUserMs: null, gwCpuSystemMs: null, gwCpuUtil: null, gwElu: null, gwDelayP50Ms: null, gwDelayP99Ms: null,
		auditCount: null, auditSumMs: null, auditP50Ms: null, auditP99Ms: null,
		mAuditCount: null, mAuditSumMs: null, mAuditP50Ms: null, mAuditP99Ms: null,
		drvCpuUserMs: null, drvCpuSystemMs: null, drvCpuUtil: null, drvElu: null, drvDelayP50Ms: null, drvDelayP99Ms: null,
		mockCpuMs: null, loadAvg1: null,
	};
}

/**
 * 子进程采样行协议（gateway-mem.jsonl 每行；W21 r2 起为累计快照 + 单调序号）。
 *
 * 恰好一次消费协议（评审 r2 P2-1）：子进程每拍写一行、行内 seq 单调递增，count/sum/
 * CPU/ELU-idle 为自子进程启动起的累计快照；父进程按序号逐行消费完整 JSONL（不只读
 * 末行），重复行去重、相邻唯一行差分得区间值，序号跳过计缺口（不丢窗不重复计）。
 * 分位字段（delay/audit p50/p99）是子进程逐窗清空的区间值，每行只能消费一次。
 */
export interface GatewayChildPerfLine {
	/** 单调递增序号（子进程每写一行 +1，0 起） */
	seq: number;
	/** 子进程单调钟 ms（performance.now() − 网关就绪时刻） */
	tMs: number;
	/** 累计 CPU（process.cpuUsage，ms；--perf 时存在） */
	gwCpuUserMs?: number;
	gwCpuSystemMs?: number;
	/** 事件循环累计忙时 ms（perf_hooks.eventLoopUtilization().active；--perf 时存在；区间利用率=Δactive/Δt） */
	gwEluActiveMs?: number;
	/** 审计 append 累计计数/累计耗时 ms（--perf 时存在） */
	auditCount?: number;
	auditSumMs?: number;
	mAuditCount?: number;
	mAuditSumMs?: number;
	/** 区间分位（子进程逐窗清空；区间无观测=null，--perf 时存在） */
	gwDelayP50Ms?: number | null;
	gwDelayP99Ms?: number | null;
	auditP50Ms?: number | null;
	auditP99Ms?: number | null;
	mAuditP50Ms?: number | null;
	mAuditP99Ms?: number | null;
}

/**
 * 解析子进程采样 JSONL：seq/tMs 非法（半行写入/协议损坏）的行跳过，不抛。其余字段
 * 原样保留（perf 字段的有无由子进程 --perf 决定，消费端校验）。
 */
export function parseChildPerfLines(text: string): GatewayChildPerfLine[] {
	const out: GatewayChildPerfLine[] = [];
	for (const l of text.split("\n")) {
		if (l.trim() === "") continue;
		let obj: Record<string, unknown>;
		try { obj = JSON.parse(l) as Record<string, unknown>; } catch { continue; }
		const seq = obj.seq;
		const tMs = obj.tMs;
		if (typeof seq !== "number" || !Number.isInteger(seq) || seq < 0) continue;
		if (typeof tMs !== "number" || !Number.isFinite(tMs) || tMs < 0) continue;
		out.push(obj as unknown as GatewayChildPerfLine);
	}
	return out;
}

export interface GatewayChildPerfConsumeResult {
	/** 本拍新消费的唯一行（已消费序号不重复出现；按 seq 升序） */
	newLines: GatewayChildPerfLine[];
	/** 最新唯一行（跨拍：本拍无新行时为已消费的末行；内存快照字段用它，gatewaySampleTMs 可溯源） */
	latest: GatewayChildPerfLine | null;
	/** 相邻唯一行序号缺口总数（子进程停更/写失败/父进程漏读；累计差分仍归并进下一窗，缺口窗的分位=null 不伪造） */
	gaps: number;
	/** 相邻唯一行差分出的区间指标（PerfSample 网关字段；本拍无新行 → null 不复制旧观测） */
	merged: PerfSample;
	/** 最新唯一行的消费时刻距今 ≤ staleAfterMs（子进程停更 → false，内存字段置 null 不复制旧观测） */
	fresh: boolean;
}

/**
 * 子进程采样行的恰好一次消费者（W21 r2）。
 *
 * 替代 W19 的「读末行 + 同值新鲜度」协议：父进程每拍把完整 JSONL 喂给 consume，
 * 按 seq 去重后逐行消费；区间指标 = 相邻唯一行累计快照差分（子进程时钟 Δt），
 * 区间分位 = 每行自带的逐窗值（恰一次）。多行合并拍的 merged 分位取末行窗口值
 * （精确分位统计由报告层对唯一行序列整体重算，见 soak-report computeChildPerfCoverage）。
 */
export class GatewayChildPerfReader {
	#lastSeq = -1;
	#prev: GatewayChildPerfLine | null = null;
	#last: GatewayChildPerfLine | null = null;
	#lastNewAt = Number.NaN;
	consume(lines: GatewayChildPerfLine[], nowMs: number, staleAfterMs: number): GatewayChildPerfConsumeResult {
		// 按 seq 升序去重后恰一次消费：批内重复 seq 行（协议异常/半行重写）只取首个
		const newLines = lines.filter((l) => l.seq > this.#lastSeq).sort((a, b) => a.seq - b.seq)
			.filter((l, i, arr) => i === 0 || l.seq !== arr[i - 1]!.seq);
		let gaps = 0;
		let cursor = this.#prev;
		for (const l of newLines) {
			if (cursor !== null && l.seq > cursor.seq + 1) gaps += l.seq - cursor.seq - 1;
			cursor = l;
		}
		const latest = newLines.length > 0 ? newLines[newLines.length - 1]! : null;
		// 差分基行 = 本拍新行之前的最近已消费行；首拍无历史且批内多行时用本批首行
		// （区间=批内首末行，与覆盖窗逐对差分对齐；单行首拍无区间 → null，不冒充）
		const base = this.#prev ?? (newLines.length > 1 ? newLines[0]! : null);
		if (latest !== null) {
			this.#lastSeq = latest.seq;
			this.#prev = latest;
			this.#last = latest;
			this.#lastNewAt = nowMs;
		}
		const fresh = this.#last !== null && nowMs - this.#lastNewAt <= staleAfterMs;
		return { newLines, latest: this.#last, gaps, merged: diffChildPerf(base, latest), fresh };
	}
}

/**
 * 相邻唯一行差分：CPU util=Δcpu/Δt、ELU=Δactive/Δt（eventLoopUtilization 累计忙时）、审计 count/sum=Δ累计；
 * 无基行（首拍）/Δt≤0/累计字段缺失（子进程 --perf 关）→ null，不冒充。
 * 分位取末行自带窗口值（逐窗清空，恰一次消费）。
 */
function diffChildPerf(base: GatewayChildPerfLine | null, cur: GatewayChildPerfLine | null): PerfSample {
	const perf = nullPerfSample();
	if (cur === null) return perf;
	const n = (key: "gwCpuUserMs" | "gwCpuSystemMs"): void => {
		const v = cur[key];
		if (typeof v === "number" && Number.isFinite(v)) perf[key] = v;
	};
	// 累计快照字段：有无基行都可直接上报（无区间时利用率类字段仍 null）
	for (const key of ["gwCpuUserMs", "gwCpuSystemMs"] as const) n(key);
	const p = (key: "gwDelayP50Ms" | "gwDelayP99Ms" | "auditP50Ms" | "auditP99Ms" | "mAuditP50Ms" | "mAuditP99Ms"): void => {
		const v = cur[key];
		if (typeof v === "number" && Number.isFinite(v)) perf[key] = v;
	};
	for (const key of ["gwDelayP50Ms", "gwDelayP99Ms", "auditP50Ms", "auditP99Ms", "mAuditP50Ms", "mAuditP99Ms"] as const) p(key);
	if (base === null) return perf;
	const dt = cur.tMs - base.tMs;
	const need = (l: GatewayChildPerfLine, key: keyof GatewayChildPerfLine): l is GatewayChildPerfLine & Record<typeof key, number> =>
		typeof l[key] === "number" && Number.isFinite(l[key]);
	if (dt > 0
		&& need(base, "gwCpuUserMs") && need(base, "gwCpuSystemMs") && need(cur, "gwCpuUserMs") && need(cur, "gwCpuSystemMs")) {
		perf.gwCpuUtil = ((cur.gwCpuUserMs - base.gwCpuUserMs) + (cur.gwCpuSystemMs - base.gwCpuSystemMs)) / dt;
	}
	if (dt > 0 && need(base, "gwEluActiveMs") && need(cur, "gwEluActiveMs")) {
		// 时钟毫秒级抖动可致微越界：ELU 数学上是比率，截回 [0,1]（不是把缺失补成 0）
		perf.gwElu = Math.min(1, Math.max(0, (cur.gwEluActiveMs - base.gwEluActiveMs) / dt));
	}
	if (need(base, "auditCount") && need(cur, "auditCount")) perf.auditCount = cur.auditCount - base.auditCount;
	if (need(base, "auditSumMs") && need(cur, "auditSumMs")) perf.auditSumMs = cur.auditSumMs - base.auditSumMs;
	if (need(base, "mAuditCount") && need(cur, "mAuditCount")) perf.mAuditCount = cur.mAuditCount - base.mAuditCount;
	if (need(base, "mAuditSumMs") && need(cur, "mAuditSumMs")) perf.mAuditSumMs = cur.mAuditSumMs - base.mAuditSumMs;
	return perf;
}

/** 区间事件循环延迟窗（monitorEventLoopDelay 直方图；disabled 时不建直方图=零开销） */
export class LoopDelayWindow {
	readonly #hist: IntervalHistogram | null;
	constructor(enabled: boolean) {
		// resolution 1ms：本负载形态的循环延迟多在亚 ms~几十 ms，默认 10ms 分辨率太粗
		this.#hist = enabled ? monitorEventLoopDelay({ resolution: 1 }) : null;
		this.#hist?.enable(); // monitorEventLoopDelay 默认不启用，须显式 enable
	}
	get enabled(): boolean {
		return this.#hist !== null;
	}
	/** 取本窗 p50/p99（ms）并开新窗；禁用/区间无观测返回 null */
	sample(): { p50Ms: number | null; p99Ms: number | null } {
		const h = this.#hist;
		if (h === null) return { p50Ms: null, p99Ms: null };
		const has = h.count > 0;
		const out = { p50Ms: has ? h.percentile(50) / 1e6 : null, p99Ms: has ? h.percentile(99) / 1e6 : null };
		h.reset();
		return out;
	}
}

/** 进程 CPU 累计值（子进程行消费端按累计快照差分）；sample 附带区间利用率（驱动侧自测用） */
export class CpuMeter {
	#prev: NodeJS.CpuUsage | null = null;
	#prevWall = 0;
	sample(): { userMs: number; systemMs: number; util: number | null } {
		const wall = performance.now();
		const cur = process.cpuUsage();
		const prev = this.#prev;
		const prevWall = this.#prevWall;
		this.#prev = { user: cur.user, system: cur.system };
		this.#prevWall = wall;
		const util = prev !== null && wall > prevWall
			? ((cur.user - prev.user) + (cur.system - prev.system)) / 1000 / (wall - prevWall)
			: null;
		return { userMs: cur.user / 1000, systemMs: cur.system / 1000, util };
	}
}

/**
 * 区间事件循环利用率（ELU；首拍无区间=null）。经 perf_hooks 的 performance 对象取
 * （@types/node 22 未导出同名函数）。子进程行协议另用 snapshotActiveMs 上报累计忙时 ms，
 * 由父进程按相邻行差分 Δactive/Δt（评审 r2 P2-1 区间恰好一次）。
 */
export class EluMeter {
	#mark: ReturnType<typeof performance.eventLoopUtilization> | null = null;
	/** 累计忙时 ms 快照（自进程启动起；父进程 Δactive/Δt 得区间利用率） */
	snapshotActiveMs(): number {
		return performance.eventLoopUtilization().active;
	}
	sample(): number | null {
		const mark = this.#mark;
		this.#mark = performance.eventLoopUtilization();
		return mark === null ? null : performance.eventLoopUtilization(mark).utilization;
	}
}

/**
 * 审计 append 耗时窗（record 采样点）。W21 r2 恰好一次协议：snapshot() 为累计快照
 * （count/sumMs 自启动起不清零，父进程按相邻行差分），percentiles() 为自上次调用以来
 * 的区间分位（清缓冲，每行只能消费一次）。
 */
export class TimingWindow {
	#count = 0;
	#sumMs = 0;
	#durations: number[] = [];
	/** 超过上限后 count/sum 仍精确，p50/p99 只基于已缓冲样本（单窗长度上限内通常远不触顶） */
	static readonly CAP = 4096;
	record(ms: number): void {
		this.#count++;
		this.#sumMs += ms;
		if (this.#durations.length < TimingWindow.CAP) this.#durations.push(ms);
	}
	/** 累计快照（不清零；父进程差分） */
	snapshot(): { count: number; sumMs: number } {
		return { count: this.#count, sumMs: this.#sumMs };
	}
	/** 自上次调用以来的区间分位并清缓冲（区间无观测=null，不冒充 0） */
	percentiles(): { p50Ms: number | null; p99Ms: number | null } {
		const out = { p50Ms: percentile(this.#durations, 0.5), p99Ms: percentile(this.#durations, 0.99) };
		this.#durations = [];
		return out;
	}
}

/**
 * 给审计日志包一层 append 计时（ soak 专属观测缝，不进 src/）：
 * append 本身同步（appendFileSync+fdatasyncSync），计的是事件循环被持久化阻塞的时长。
 */
export function timedAuditLog(audit: AuditLog, win: TimingWindow): AuditLog {
	return new Proxy(audit, {
		get(target, prop) {
			if (prop === "append") {
				return (input: Parameters<AuditLog["append"]>[0]) => {
					const t0 = performance.now();
					try {
						return target.append(input);
					} finally {
						win.record(performance.now() - t0);
					}
				};
			}
			const v = Reflect.get(target, prop);
			return typeof v === "function" ? (v as (...args: unknown[]) => unknown).bind(target) : v;
		},
	});
}

/**
 * `ps -o time=` 输出解析为累计 CPU ms。已知形态：darwin "0:03.14"（分:秒.厘秒）、
 * linux "00:03" / "00:00:03" / "00:00:03.14"（[时:]分:秒[.厘秒]）、带天 "1-02:03:04"。
 * 解析不了返回 null（不冒充 0）。
 */
export function parsePsTimeToMs(raw: string): number | null {
	const s = raw.trim();
	if (s === "") return null;
	let days = 0;
	let body = s;
	const dm = /^(\d+)-/.exec(s);
	if (dm !== null) {
		days = Number(dm[1]);
		body = s.slice(dm[0].length);
	}
	const parts = body.split(":");
	if (parts.length < 1 || parts.length > 3) return null;
	let sec = 0;
	for (const p of parts) {
		const v = Number(p);
		if (!Number.isFinite(v) || v < 0) return null;
		sec = sec * 60 + v;
	}
	return Math.round((days * 86400 + sec) * 1000);
}
