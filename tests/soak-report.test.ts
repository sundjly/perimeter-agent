import assert from "node:assert/strict";
import { test } from "node:test";
import {
	DEFAULT_SOAK_THRESHOLDS,
	SOAK_WARMUP_MS,
	evaluateSoak,
	latencyStats,
	linSlope,
	percentile,
	renderSummary,
	sampleSlopePerMin,
	type SoakCounters,
	type SoakSample,
} from "../scripts/soak-report.ts";

/** Build a sample with defaults for fields not under test. */
function sample(tMs: number, over: Partial<SoakSample> = {}): SoakSample {
	return {
		tMs, rssBytes: 0, heapUsedBytes: 0, heapTotalBytes: 0, externalBytes: 0, arrayBuffersBytes: 0,
		sqliteWalBytes: 0, fdCount: 0, driverWs: 0, gatewaySessions: 0, stateDirBytes: 0, auditBytes: 0, ...over,
	};
}

function counters(over: Partial<SoakCounters> = {}): SoakCounters {
	return {
		unhandledRejection: 0, uncaughtException: 0, auditErrorEntries: 0,
		promptsSent: 0, promptsCompleted: 0, errors: {}, reconnects: 0, sessionEnds: 0, sessionsCreated: 0,
		promptsAbandoned: 0, cleanupFailures: 0,
		...over,
	};
}

const latencyOK = { ttft: latencyStats([100, 200]), completion: latencyStats([300]), reconnectOperable: latencyStats([5, 6]) };
const slopesZero = { rssSlopeBytesPerMin: 0, heapSlopeBytesPerMin: 0, fdSlopePerMin: 0 };

test("percentile: null on empty, single value, linear interpolation, unsorted input", () => {
	assert.equal(percentile([], 0.5), null);
	assert.equal(percentile([42], 0.5), 42);
	assert.equal(percentile([1, 2, 3, 4, 5, 6, 7, 8, 9, 10], 0.5), 5.5);
	// 1..100: pos = 99*0.95 = 94.05 -> 95 + 0.05*(96-95) = 95.05 (same semantics as s5)
	assert.equal(percentile(Array.from({ length: 100 }, (_, i) => i + 1), 0.95), 95.05);
	assert.equal(percentile([10, 1, 5, 3], 0.5), percentile([1, 3, 5, 10], 0.5));
});

test("latencyStats: null on empty; n/p50/min/max correct; no spread on huge samples", () => {
	assert.equal(latencyStats([]), null);
	const s = latencyStats([30, 10, 20])!;
	assert.equal(s.n, 3);
	assert.equal(s.p50, 20);
	assert.equal(s.min, 10);
	assert.equal(s.max, 30);
	// 评审 r1 P2：min/max 不用参数展开 —— 大于参数数量上限的样本不得抛 RangeError
	const huge = Array.from({ length: 200_001 }, () => 10);
	const big = latencyStats(huge)!;
	assert.equal(big.n, 200_001);
	assert.equal(big.min, 10);
	assert.equal(big.max, 10);
});

test("linSlope: exact line, two points, too few samples, zero x variance, least squares", () => {
	assert.equal(linSlope([{ x: 0, y: 0 }, { x: 1, y: 2 }, { x: 2, y: 4 }]), 2);
	assert.equal(linSlope([{ x: 0, y: 5 }, { x: 1, y: 7 }]), 2);
	assert.equal(linSlope([{ x: 0, y: 1 }]), null);
	assert.equal(linSlope([{ x: 3, y: 1 }, { x: 3, y: 9 }]), null);
	// least squares on (0,0),(1,1),(2,1): (3*3-3*2)/(3*5-9) = 0.5
	assert.equal(linSlope([{ x: 0, y: 0 }, { x: 1, y: 1 }, { x: 2, y: 1 }]), 0.5);
});

test("sampleSlopePerMin: per-minute slope, null samples skipped", () => {
	const slope = sampleSlopePerMin([
		sample(0, { rssBytes: 100 }),
		sample(30_000, { rssBytes: 130, fdCount: null }),
		sample(60_000, { rssBytes: 160 }),
	], (s) => s.rssBytes);
	assert.equal(slope, 60);
	assert.equal(sampleSlopePerMin([sample(0, { rssBytes: 1 })], (s) => s.rssBytes), null);
	assert.equal(sampleSlopePerMin([sample(0, { fdCount: null }), sample(1000, { fdCount: null })], (s) => s.fdCount), null);
});

test("sampleSlopePerMin: warmup window excluded before regression", () => {
	// first 60s ramps 100 -> 900 (startup transient), then flat 900/901
	const samples = [
		sample(0, { rssBytes: 100 }),
		sample(30_000, { rssBytes: 900 }),
		sample(120_000, { rssBytes: 900 }),
		sample(240_000, { rssBytes: 901 }),
	];
	const full = sampleSlopePerMin(samples, (s) => s.rssBytes)!;
	const warm = sampleSlopePerMin(samples, (s) => s.rssBytes, SOAK_WARMUP_MS)!;
	assert.ok(full > 1, "full-window slope keeps the transient");
	assert.ok(Math.abs(warm) < 1, "post-warmup slope ignores it");
	assert.equal(sampleSlopePerMin([sample(0, { rssBytes: 1 }), sample(30_000, { rssBytes: 2 })], (s) => s.rssBytes, SOAK_WARMUP_MS), null);
});

test("evaluateSoak: all pass; rejection overflow fails; threshold off drops criterion", () => {
	const base = {
		counters: counters(),
		latency: latencyOK,
		resources: slopesZero,
		actualDurationMs: 10 * 60_000,
	};
	const pass = evaluateSoak(base, DEFAULT_SOAK_THRESHOLDS);
	assert.equal(pass.pass, true);
	// rejection + uncaught + ttft + reconnect + 3 slopes + errorsTotal + promptLoss + cleanupFailures + hardDeadline
	assert.equal(pass.criteria.length, 11);

	const rejFail = evaluateSoak({ ...base, counters: counters({ unhandledRejection: 1 }) }, DEFAULT_SOAK_THRESHOLDS);
	assert.equal(rejFail.pass, false);
	assert.ok(rejFail.criteria.some((c) => c.name === "unhandledRejection" && !c.pass));

	const off = { ...DEFAULT_SOAK_THRESHOLDS };
	for (const k of Object.keys(off) as Array<keyof typeof off>) off[k] = null;
	const empty = evaluateSoak(base, off);
	// 结构完整性判据（errors/promptLoss/cleanup/hardDeadline）不受阈值配置影响：
	// 全部阈值 off 时仍剩这 4 条；零错误时它们全过、PASS 是有意义的（非"无判据假绿"）
	assert.ok(empty.criteria.length === 4);
	assert.equal(empty.pass, true);
	const emptyWithErr = evaluateSoak({ ...base, counters: counters({ errors: { x: 1 } }) }, off);
	assert.equal(emptyWithErr.pass, false, "结构判据在任何阈值配置下都拦截实际失败");
});

test("evaluateSoak: errors/prompt loss/cleanup failures/hard deadline are explicit FAIL criteria", () => {
	const base = {
		counters: counters(),
		latency: latencyOK,
		resources: slopesZero,
		actualDurationMs: 10 * 60_000,
	};
	// 命令错误计入判定（评审 r1 P1：实际失败不得 exit 0）
	const withErr = evaluateSoak({ ...base, counters: counters({ errors: { "首 token 超时": 2 } }) }, DEFAULT_SOAK_THRESHOLDS);
	assert.equal(withErr.pass, false);
	assert.ok(withErr.criteria.some((c) => c.name === "errorsTotal" && !c.pass && c.value === 2));
	// 发出/完成差额（无 abandoned 抵扣）计入判定
	const loss = evaluateSoak({ ...base, counters: counters({ promptsSent: 33, promptsCompleted: 32 }) }, DEFAULT_SOAK_THRESHOLDS);
	assert.equal(loss.pass, false);
	assert.ok(loss.criteria.some((c) => c.name === "promptLoss" && !c.pass && c.value === 1));
	// 停止窗口内的在途放弃从差额中扣除（硬上限触发另有判据）
	const abandonedOK = evaluateSoak({ ...base, counters: counters({ promptsSent: 33, promptsCompleted: 32, promptsAbandoned: 1 }) }, DEFAULT_SOAK_THRESHOLDS);
	assert.ok(abandonedOK.criteria.some((c) => c.name === "promptLoss" && c.pass));
	// 清理失败计入判定
	const cleanup = evaluateSoak({ ...base, cleanupFailures: 1 }, DEFAULT_SOAK_THRESHOLDS);
	assert.equal(cleanup.pass, false);
	assert.ok(cleanup.criteria.some((c) => c.name === "cleanupFailures" && !c.pass));
	// 总时长硬上限触发即 FAIL
	const deadline = evaluateSoak({ ...base, hardDeadlineExceeded: true }, DEFAULT_SOAK_THRESHOLDS);
	assert.equal(deadline.pass, false);
	assert.ok(deadline.criteria.some((c) => c.name === "hardDeadlineExceeded" && !c.pass));
});

test("evaluateSoak: latency with threshold but no samples fails; slopes only judged on long runs", () => {
	const noSamples = evaluateSoak({
		counters: counters(),
		latency: { ttft: null, completion: null, reconnectOperable: null },
		resources: { rssSlopeBytesPerMin: null, heapSlopeBytesPerMin: null, fdSlopePerMin: null },
		actualDurationMs: 10 * 60_000,
	}, DEFAULT_SOAK_THRESHOLDS);
	assert.equal(noSamples.pass, false);
	assert.ok(noSamples.criteria.filter((c) => !c.pass).length >= 2);

	// short run (<2min): slope criteria skipped even when slopes are huge
	const short = {
		counters: counters(),
		latency: latencyOK,
		resources: { rssSlopeBytesPerMin: 9e9, heapSlopeBytesPerMin: 9e9, fdSlopePerMin: 9e9 },
		actualDurationMs: 15_000,
	};
	const shortVerdict = evaluateSoak(short, DEFAULT_SOAK_THRESHOLDS);
	assert.equal(shortVerdict.pass, true);
	assert.ok(!shortVerdict.criteria.some((c) => ["rssSlopeBytesPerMin", "heapSlopeBytesPerMin", "fdSlopePerMin"].includes(c.name)));

	// long run: slope overflow fails
	const longVerdict = evaluateSoak({ ...short, actualDurationMs: 5 * 60_000 }, DEFAULT_SOAK_THRESHOLDS);
	assert.equal(longVerdict.pass, false);
	assert.ok(longVerdict.criteria.filter((c) => !c.pass).every((c) => ["rssSlopeBytesPerMin", "heapSlopeBytesPerMin", "fdSlopePerMin"].includes(c.name)));
});

test("renderSummary: key lines, verdict marker, error count and short-run skipped", () => {
	const out = renderSummary({
		plannedDurationMs: 300_000,
		actualDurationMs: 300_000,
		config: { sessions: 4 },
		totals: counters({ promptsSent: 10, promptsCompleted: 9, reconnects: 2, sessionEnds: 1, sessionsCreated: 3, errors: { "首 token 超时": 1 } }),
		latency: latencyOK,
		resources: {
			first: sample(0, { rssBytes: 1000, fdCount: 10, stateDirBytes: 2048, auditBytes: 512 }),
			last: sample(300_000, { rssBytes: 2000, fdCount: 12, stateDirBytes: 4096, auditBytes: 1024 }),
			rssSlopeBytesPerMin: 120, heapSlopeBytesPerMin: 0, fdSlopePerMin: 0.4,
		},
		verdict: { pass: false, criteria: [{ name: "unhandledRejection", value: 0, threshold: 0, pass: true }] },
	});
	assert.ok(out.includes("判定: FAIL"));
	assert.ok(out.includes("prompt"));
	assert.ok(out.includes("10/9"));
	assert.ok(out.includes("RSS"));
	assert.ok(out.includes("unhandledRejection"));
	// 评审 r1 P1：简表输出错误总数；长跑不出现 skipped
	assert.ok(out.includes("错误合计: 1"));
	assert.ok(out.includes("首 token 超时:1"));
	assert.ok(!out.includes("skipped"));

	// 短跑（<2min）：资源趋势显式 skipped，避免误读为已判定
	const short = renderSummary({
		plannedDurationMs: 15_000,
		actualDurationMs: 15_000,
		config: { sessions: 1 },
		totals: counters(),
		latency: latencyOK,
		resources: { first: null, last: null, rssSlopeBytesPerMin: null, heapSlopeBytesPerMin: null, fdSlopePerMin: null },
		verdict: { pass: true, criteria: [{ name: "unhandledRejection", value: 0, threshold: 0, pass: true }] },
	});
	assert.ok(short.includes("skipped"));
});
