/**
 * W18：本地 soak 报告的纯计算层。
 *
 * 与 s5-token-benchmark 同纪律：纯函数、无 I/O、无副作用、不修改输入。
 * CLI 入口在 scripts/soak.ts；单测在 tests/soak-report.test.ts。
 *
 * 诚实性边界：所有阈值默认取 handoff.md §8 的「建议初始 SLO（未实测，不是 SLA）」
 * 数值（首 token p95 <3s、恢复到可操作 p95 <10s、无未处理 rejection、资源无持续增长），
 * mock 模型通道下首 token 只反映管道开销，不冒称真实模型 SLO。
 */

export interface SoakThresholds {
	/** 进程级 unhandledRejection 计数上限（默认 0；null = 不判定） */
	maxUnhandledRejections: number | null;
	/** 进程级 uncaughtException 计数上限（默认 0；null = 不判定） */
	maxUncaughtExceptions: number | null;
	/** 首 token p95 上限 ms（null = 不判定；默认 3000 = handoff §8 建议值） */
	ttftP95Ms: number | null;
	/** prompt 完成耗时 p95 上限 ms（null = 不判定；默认 null） */
	completionP95Ms: number | null;
	/** 重连到可操作 p95 上限 ms（null = 不判定；默认 10000 = handoff §8 建议值） */
	reconnectOperableP95Ms: number | null;
	/** 网关进程 RSS 线性回归斜率上限 bytes/min（null = 不判定；默认 1 MiB/min） */
	rssSlopeMaxBytesPerMin: number | null;
	/** heapUsed 斜率上限 bytes/min（null = 不判定；默认 1 MiB/min） */
	heapSlopeMaxBytesPerMin: number | null;
	/** 打开 fd 数斜率上限 个/min（null = 不判定；默认 2/min） */
	fdSlopeMaxPerMin: number | null;
}

export const DEFAULT_SOAK_THRESHOLDS: SoakThresholds = {
	maxUnhandledRejections: 0,
	maxUncaughtExceptions: 0,
	ttftP95Ms: 3_000,
	completionP95Ms: null,
	reconnectOperableP95Ms: 10_000,
	rssSlopeMaxBytesPerMin: 1_048_576,
	heapSlopeMaxBytesPerMin: 1_048_576,
	fdSlopeMaxPerMin: 2,
};

export interface SoakSample {
	/** 相对 run 开始的单调钟 ms */
	tMs: number;
	/** 进程 RSS bytes；null = 采样失败（探针超时/网关子进程已退出），不冒充数值 */
	rssBytes: number | null;
	/** JS 堆已用 bytes；null = 未采到 */
	heapUsedBytes: number | null;
	/** W19（gateway-rss-investigation）：process.memoryUsage() 附加字段，归因 RSS 增长来源用；null = 未采到 */
	heapTotalBytes: number | null;
	externalBytes: number | null;
	arrayBuffersBytes: number | null;
	/** state 目录内 *.sqlite-wal 总字节（du 的 stateDirBytes 之外的 sqlite 细分）；null = 未采到 */
	sqliteWalBytes: number | null;
	/** 打开 fd 数（lsof 取得；不可用平台为 null，不冒充 0） */
	fdCount: number | null;
	/** 驱动侧处于 OPEN 的 WS 连接数 */
	driverWs: number;
	/** 网关侧会话数（Gateway.sessionCount；split 模式经探针取得，探针失败为 null） */
	gatewaySessions: number | null;
	/** W19 r2：split 模式采样行内子进程单调钟 tMs（可核对的采样时间戳，父进程据此判新鲜度）；同进程模式 null */
	gatewaySampleTMs?: number | null;
	/** state 目录（含 sqlite）总大小 bytes（du 取得；不可用为 null） */
	stateDirBytes: number | null;
	/** 网关审计文件大小 bytes（不可用为 null） */
	auditBytes: number | null;
}

export interface LatencyStats {
	n: number;
	p50: number;
	p95: number;
	p99: number;
	min: number;
	max: number;
}

export interface SoakCounters {
	unhandledRejection: number;
	uncaughtException: number;
	/** 网关审计文件中 kind:"error" 条目数（收尾扫描，作为进程级计数的旁证） */
	auditErrorEntries: number;
	promptsSent: number;
	promptsCompleted: number;
	/** 超时/错误分理由 key 聚合（key 有界：固定枚举，不含动态串；收尾清理失败以 "cleanup: " 前缀并入） */
	errors: Record<string, number>;
	reconnects: number;
	sessionEnds: number;
	sessionsCreated: number;
	/** 停止窗口（到点/SIGINT/硬上限）内被放弃的在途 prompt：不计错误，从「发出−完成」差额中扣除 */
	promptsAbandoned: number;
	/** 收尾清理失败数（清理步骤互不遮挡；失败项同时并入 errors，"cleanup: " 前缀） */
	cleanupFailures: number;
}

export interface SoakVerdict {
	pass: boolean;
	criteria: Array<{
		name: string;
		value: number | null;
		threshold: number;
		pass: boolean;
		note?: string;
	}>;
}

/**
 * 线性插值分位数。空集返回 null（未知不写成 0）；无需预排序（内部复制后排序）。
 * 语义与 s5-token-benchmark 的 percentile 一致：位置 = (n-1)*p，小数部分线性插值。
 */
export function percentile(values: number[], p: number): number | null {
	if (values.length === 0) return null;
	const sorted = [...values].sort((a, b) => a - b);
	const pos = (sorted.length - 1) * p;
	const lo = Math.floor(pos);
	const hi = Math.ceil(pos);
	if (lo === hi) return sorted[lo]!;
	return sorted[lo]! + (sorted[hi]! - sorted[lo]!) * (pos - lo);
}

export function latencyStats(values: number[]): LatencyStats | null {
	if (values.length === 0) return null;
	// min/max 循环求值：参数展开在长跑大样本上会撞参数数量上限抛 RangeError
	let min = values[0]!, max = values[0]!;
	for (let i = 1; i < values.length; i++) {
		const v = values[i]!;
		if (v < min) min = v;
		if (v > max) max = v;
	}
	return {
		n: values.length,
		p50: percentile(values, 0.5)!,
		p95: percentile(values, 0.95)!,
		p99: percentile(values, 0.99)!,
		min,
		max,
	};
}

/**
 * 最小二乘线性回归斜率。样本 <2 或 x 无变异（全部相同）→ null（无法判定）。
 */
export function linSlope(points: Array<{ x: number; y: number }>): number | null {
	const n = points.length;
	if (n < 2) return null;
	let sx = 0, sy = 0, sxy = 0, sxx = 0;
	for (const { x, y } of points) { sx += x; sy += y; sxy += x * y; sxx += x * x; }
	const denom = n * sxx - sx * sx;
	if (denom === 0) return null;
	return (n * sxy - sx * sy) / denom;
}

/**
 * 对采样序列里某个数值字段求 bytes（或个数）/min 斜率。
 * x 用 tMs/60000；y 为 null 的样本跳过；有效样本 <2 或 t 无变异 → null。
 */
export function sampleSlopePerMin(samples: SoakSample[], pick: (s: SoakSample) => number | null, warmupMs = 0): number | null {
	const points: Array<{ x: number; y: number }> = [];
	for (const s of samples) {
		if (s.tMs < warmupMs) continue;
		const y = pick(s);
		if (y === null || !Number.isFinite(y)) continue;
		points.push({ x: s.tMs / 60_000, y });
	}
	return linSlope(points);
}

/** 预热窗：启动瞬态（运行时预热/首次稳定 GC 前）不计入趋势判定 */
export const SOAK_WARMUP_MS = 60_000;

/**
 * 阈值判定。阈值 null 表示该项不判定（不生成 criterion）；
 * 有阈值但无样本/斜率不可判 → 该项 FAIL（要求了门槛却没有证据，不得当通过）。
 */
export function evaluateSoak(input: {
	counters: Pick<SoakCounters, "unhandledRejection" | "uncaughtException" | "errors" | "promptsSent" | "promptsCompleted" | "promptsAbandoned">;
	/** 收尾清理失败数（无则 0）；同时已并入 counters.errors（"cleanup: " 前缀） */
	cleanupFailures?: number;
	/** 总时长硬上限（启动+运行+收尾全覆盖）是否触发；触发即 FAIL */
	hardDeadlineExceeded?: boolean;
	latency: { ttft: LatencyStats | null; completion: LatencyStats | null; reconnectOperable: LatencyStats | null };
	/** 资源斜率 = 剔除前 60s 预热窗后的线性回归（SOAK_WARMUP_MS）；整窗斜率仅在报告里透明保留 */
	resources: { rssSlopeBytesPerMin: number | null; heapSlopeBytesPerMin: number | null; fdSlopePerMin: number | null };
	/** 实际运行时长；资源斜率判据只在 ≥ 2min 的 run 下判定（短跑被启动瞬态支配，无法分辨泄漏） */
	actualDurationMs?: number;
}, t: SoakThresholds): SoakVerdict {
	const criteria: SoakVerdict["criteria"] = [];
	const push = (name: string, value: number | null, threshold: number, note?: string) => {
		criteria.push({ name, value, threshold, pass: value !== null && value <= threshold, note });
	};
	// 结构完整性判据（不受阈值配置影响，恒判定）：实际发生过的错误/丢任务/清理失败/硬上限
	// 都必须 FAIL —— 只验证延迟成功样本不能冒充健康
	const errorsTotal = Object.values(input.counters.errors).reduce((a, b) => a + b, 0);
	push("errorsTotal", errorsTotal, 0, "命令错误/超时聚合（含清理失败键）");
	push("promptLoss", input.counters.promptsSent - input.counters.promptsCompleted - input.counters.promptsAbandoned, 0, "发出−完成−停止放弃；>0 = prompt 丢失");
	push("cleanupFailures", input.cleanupFailures ?? 0, 0, "收尾清理失败数（清理步骤互不遮挡，确认 mock 退出后才返回）");
	push("hardDeadlineExceeded", input.hardDeadlineExceeded ? 1 : 0, 0, "总时长硬上限（覆盖启动+运行+收尾）触发即 FAIL");
	if (t.maxUnhandledRejections !== null) push("unhandledRejection", input.counters.unhandledRejection, t.maxUnhandledRejections);
	if (t.maxUncaughtExceptions !== null) push("uncaughtException", input.counters.uncaughtException, t.maxUncaughtExceptions);
	if (t.ttftP95Ms !== null) push("ttftP95Ms", input.latency.ttft?.p95 ?? null, t.ttftP95Ms, input.latency.ttft ? "mock 通道：仅反映管道开销，不冒称真实模型 SLO" : "无样本");
	if (t.completionP95Ms !== null) push("completionP95Ms", input.latency.completion?.p95 ?? null, t.completionP95Ms, input.latency.completion ? undefined : "无样本");
	if (t.reconnectOperableP95Ms !== null) push("reconnectOperableP95Ms", input.latency.reconnectOperable?.p95 ?? null, t.reconnectOperableP95Ms, input.latency.reconnectOperable ? "重连到收到服务端首帧（attached 控制帧或快照/增量首帧）" : "无样本");
	// 资源趋势判据：阈值关（null）或 run <2min（启动瞬态支配斜率）都不生成 criterion；
	// run 足够长但采样不足（斜率不可判）才 FAIL —— 要求了门槛却没有证据不得当通过
	const trendJudgeable = (input.actualDurationMs ?? Infinity) >= 120_000;
	const trendNote = (v: number | null): string | undefined => (v === null ? "采样不足，无法判定" : "剔除前 60s 启动瞬态后的线性回归斜率");
	if (trendJudgeable && t.rssSlopeMaxBytesPerMin !== null) push("rssSlopeBytesPerMin", input.resources.rssSlopeBytesPerMin, t.rssSlopeMaxBytesPerMin, trendNote(input.resources.rssSlopeBytesPerMin));
	if (trendJudgeable && t.heapSlopeMaxBytesPerMin !== null) push("heapSlopeBytesPerMin", input.resources.heapSlopeBytesPerMin, t.heapSlopeMaxBytesPerMin, trendNote(input.resources.heapSlopeBytesPerMin));
	if (trendJudgeable && t.fdSlopeMaxPerMin !== null) push("fdSlopePerMin", input.resources.fdSlopePerMin, t.fdSlopeMaxPerMin, trendNote(input.resources.fdSlopePerMin));
	return { pass: criteria.length > 0 && criteria.every((c) => c.pass), criteria };
}

/** 简表（人读）；JSON 报告仍是机器可核验的事实来源 */
export function renderSummary(report: {
	plannedDurationMs: number;
	actualDurationMs?: number;
	config: { sessions: number };
	totals: SoakCounters;
	hardDeadlineExceeded?: boolean;
	latency: { ttft: LatencyStats | null; completion: LatencyStats | null; reconnectOperable: LatencyStats | null };
	resources: {
		first: SoakSample | null; last: SoakSample | null;
		rssSlopeBytesPerMin: number | null; heapSlopeBytesPerMin: number | null; fdSlopePerMin: number | null;
		rssSlopePostWarmupBytesPerMin?: number | null; heapSlopePostWarmupBytesPerMin?: number | null; fdSlopePostWarmupPerMin?: number | null;
		externalSlopePostWarmupBytesPerMin?: number | null; arrayBuffersSlopePostWarmupBytesPerMin?: number | null; sqliteWalSlopePostWarmupBytesPerMin?: number | null;
	};
	verdict: SoakVerdict;
}): string {
	const L = [];
	L.push(`本地 soak 简表（mock 模型通道 · 单实例 · 非生产 24h soak）`);
	L.push(`并发会话 ${report.config.sessions} · 计划时长 ${Math.round(report.plannedDurationMs / 1000)}s`);
	L.push(`prompt 发出/完成: ${report.totals.promptsSent}/${report.totals.promptsCompleted} · 重连 ${report.totals.reconnects} · 显式终止 ${report.totals.sessionEnds} · 新建会话 ${report.totals.sessionsCreated}`);
	L.push(`unhandledRejection: ${report.totals.unhandledRejection} · uncaughtException: ${report.totals.uncaughtException} · 网关审计 error 条目: ${report.totals.auditErrorEntries}`);
	const errorEntries = Object.entries(report.totals.errors);
	const errorHead = errorEntries.slice(0, 3).map(([k, v]) => `${k}:${v}`).join(", ");
	L.push(`错误合计: ${errorEntries.reduce((a, [, v]) => a + v, 0)}（${errorHead}${errorEntries.length > 3 ? `, …共 ${errorEntries.length} 类` : ""}）· 停止放弃在途: ${report.totals.promptsAbandoned} · 清理失败: ${report.totals.cleanupFailures}${report.hardDeadlineExceeded ? " · 硬上限: 触发" : ""}`);
	const fmt = (s: LatencyStats | null) => s ? `p50 ${s.p50.toFixed(0)}ms · p95 ${s.p95.toFixed(0)}ms · p99 ${s.p99.toFixed(0)}ms (n=${s.n})` : "无样本";
	L.push(`首 token: ${fmt(report.latency.ttft)}（mock：管道开销参考）`);
	L.push(`完成耗时: ${fmt(report.latency.completion)}`);
	L.push(`重连到可操作: ${fmt(report.latency.reconnectOperable)}`);
	const f = report.resources.first;
	const l = report.resources.last;
	if (report.actualDurationMs !== undefined && report.actualDurationMs < 120_000) {
		L.push(`资源趋势: skipped（run <2min，启动瞬态支配斜率，不判定）`);
	}
	if (f && l) {
		L.push(`RSS 首末: ${fmtMb(f.rssBytes)} → ${fmtMb(l.rssBytes)} · 整窗斜率 ${fmtNum(report.resources.rssSlopeBytesPerMin)} · 判定斜率(去预热) ${fmtNum(report.resources.rssSlopePostWarmupBytesPerMin ?? null)} bytes/min`);
		L.push(`heapUsed 首末: ${fmtMb(f.heapUsedBytes)} → ${fmtMb(l.heapUsedBytes)} · 判定斜率(去预热) ${fmtNum(report.resources.heapSlopePostWarmupBytesPerMin ?? null)} bytes/min`);
		if (f.externalBytes !== null || l.externalBytes !== null) {
			L.push(`external 首末: ${fmtMb(f.externalBytes)} → ${fmtMb(l.externalBytes)} · 判定斜率(去预热) ${fmtNum(report.resources.externalSlopePostWarmupBytesPerMin ?? null)} bytes/min`);
			L.push(`arrayBuffers 首末: ${fmtMb(f.arrayBuffersBytes)} → ${fmtMb(l.arrayBuffersBytes)} · 判定斜率(去预热) ${fmtNum(report.resources.arrayBuffersSlopePostWarmupBytesPerMin ?? null)} bytes/min`);
		}
		if (f.sqliteWalBytes !== null || l.sqliteWalBytes !== null) {
			L.push(`sqlite WAL 首末: ${fmtBytes(f.sqliteWalBytes)} → ${fmtBytes(l.sqliteWalBytes)} · 判定斜率(去预热) ${fmtNum(report.resources.sqliteWalSlopePostWarmupBytesPerMin ?? null)} bytes/min`);
		}
		L.push(`fd 首末: ${f.fdCount ?? "?"} → ${l.fdCount ?? "?"} · 判定斜率(去预热) ${fmtNum(report.resources.fdSlopePostWarmupPerMin ?? null)} 个/min`);
		L.push(`state 目录首末: ${fmtBytes(f.stateDirBytes)} → ${fmtBytes(l.stateDirBytes)}（随会话/历史增长属活动比例，非泄漏判据）`);
		L.push(`审计文件首末: ${fmtBytes(f.auditBytes)} → ${fmtBytes(l.auditBytes)}`);
	}
	L.push(`判定: ${report.verdict.pass ? "PASS" : "FAIL"}`);
	for (const c of report.verdict.criteria) {
		L.push(`  ${c.pass ? "✓" : "✗"} ${c.name}: ${c.value === null ? "无样本/不可判" : Math.round(c.value * 100) / 100} ≤ ${c.threshold}${c.note ? `（${c.note}）` : ""}`);
	}
	return L.join("\n");
}

function fmtNum(v: number | null): string {
	return v === null ? "不可判" : String(Math.round(v * 100) / 100);
}

function fmtMb(v: number | null): string {
	return v === null ? "?" : `${(v / 1048576).toFixed(1)}MB`;
}

function fmtBytes(v: number | null): string {
	return v === null ? "?" : `${(v / 1024).toFixed(0)}KB`;
}
