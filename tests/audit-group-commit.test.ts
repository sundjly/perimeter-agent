import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { existsSync, mkdtempSync, readdirSync, readFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import { fileURLToPath } from "node:url";
import { AUDIT_CRITICAL_KINDS, AuditLog, type AuditSyncOptions } from "../src/audit/log.ts";

function tempLog(): string {
	return join(mkdtempSync(join(tmpdir(), "audit-gc-")), "audit.jsonl");
}

/** 普通事件（攒批）与关键事件（返回前必同步）的代表样本 */
function normal(kind: "tool.result" | "usage" | "error" = "usage") {
	return { kind, sessionId: "s1", actor: "alice@corp", summary: "普通事件" } as const;
}
function critical(kind: "prompt" | "tool.call" | "approval.decision" | "session.start" = "prompt") {
	return { kind, sessionId: "s1", actor: "alice@corp", summary: "关键事件" } as const;
}

/** fdatasync/fsync 计数注入缝：次数可观测，可注入失败 */
function countingSync(fail = false): { opts: AuditSyncOptions; fdatasyncs: () => number; fsyncs: () => number } {
	let fdatasyncs = 0;
	let fsyncs = 0;
	return {
		opts: {
			fdatasyncImpl: () => {
				fdatasyncs += 1;
				if (fail) throw new Error("注入的 fdatasync 失败（EIO）");
			},
			fsyncImpl: () => {
				fsyncs += 1;
				if (fail) throw new Error("注入的 fsync 失败（EIO）");
			},
		},
		fdatasyncs: () => fdatasyncs,
		fsyncs: () => fsyncs,
	};
}

function lines(path: string): string[] {
	return readFileSync(path, "utf8").split("\n").filter(Boolean);
}

// ── 普通事件：write 同步可见、fdatasync 合并 ────────────────

test("普通事件 write 同步进文件（不 close 即可读），fdatasync 由窗口合并", async () => {
	const p = tempLog();
	const c = countingSync();
	const log = AuditLog.open(p, { ...c.opts, syncWindowMs: 60_000, syncMaxEntries: 0 }); // 大窗口：测试期内定时器不触发
	for (let i = 0; i < 5; i++) log.append(normal());
	// write 已同步进文件：条目可读、seq 连续（顺序与链与逐条同步时代一致）
	const written = lines(p);
	assert.equal(written.length, 5);
	assert.equal(JSON.parse(written[4]!).seq, 5);
	// 但 fdatasync 被合并：窗口未到，0 次
	assert.equal(c.fdatasyncs(), 0);
	log.close();
});

test("窗口到期合并刷盘一次（多条一次 fdatasync）", async () => {
	const p = tempLog();
	const c = countingSync();
	const log = AuditLog.open(p, { ...c.opts, syncWindowMs: 30, syncMaxEntries: 0 });
	log.append(normal());
	log.append(normal());
	assert.equal(c.fdatasyncs(), 0);
	await new Promise((r) => setTimeout(r, 120)); // > 窗口
	assert.equal(c.fdatasyncs(), 1);
	log.close();
});

test("条数阈值提前刷盘（不等到窗口）", () => {
	const p = tempLog();
	const c = countingSync();
	const log = AuditLog.open(p, { ...c.opts, syncWindowMs: 60_000, syncMaxEntries: 3 });
	log.append(normal());
	log.append(normal());
	assert.equal(c.fdatasyncs(), 0);
	log.append(normal()); // 第 3 条触发
	assert.equal(c.fdatasyncs(), 1);
	log.close();
});

test("syncMaxEntries=0 表示不按条数触发（仅窗口）", () => {
	const p = tempLog();
	const c = countingSync();
	const log = AuditLog.open(p, { ...c.opts, syncWindowMs: 60_000, syncMaxEntries: 0 });
	for (let i = 0; i < 50; i++) log.append(normal());
	assert.equal(c.fdatasyncs(), 0);
	log.close();
});

// ── 关键事件：返回前已同步 ──────────────────────────────────

test("关键事件 append 返回前已 fdatasync，并顺带把积压一起刷", () => {
	const p = tempLog();
	const c = countingSync();
	const log = AuditLog.open(p, { ...c.opts, syncWindowMs: 60_000, syncMaxEntries: 0 });
	log.append(normal());
	log.append(normal());
	log.append(normal());
	assert.equal(c.fdatasyncs(), 0);
	for (const kind of ["prompt", "tool.call", "approval.decision", "session.start"] as const) {
		const before = c.fdatasyncs();
		log.append(critical(kind));
		assert.equal(c.fdatasyncs(), before + 1); // 不等窗口：返回前已同步
		assert.equal(log.healthy, true);
	}
	log.close();
});

test("关键事件类别清单恰好为「先审计后动作」十类（防误重分类）", () => {
	assert.deepEqual([...AUDIT_CRITICAL_KINDS].sort(), [
		"approval.decision",
		"approval.request",
		"git.push",
		"policy.verdict",
		"prompt",
		"repo.clone",
		"session.create",
		"session.end",
		"session.start",
		"tool.call",
	]);
});

// ── 窗口=0：逐条同步（W23 前行为） ──────────────────────────

test("窗口=0 退化为逐条同步（普通与关键事件逐条 fdatasync）", () => {
	const p = tempLog();
	const c = countingSync();
	const log = AuditLog.open(p, { ...c.opts, syncWindowMs: 0, syncMaxEntries: 0 });
	for (let i = 0; i < 3; i++) log.append(normal());
	assert.equal(c.fdatasyncs(), 3);
	log.append(critical());
	assert.equal(c.fdatasyncs(), 4);
	log.close();
});

// ── close / beforeExit：flush + fsync ───────────────────────

test("close 前 flush+fsync：窗口内普通事件不丢，链可校验，可续接，成功关闭返回 flushed=true", async () => {
	const p = tempLog();
	const c = countingSync();
	const log = AuditLog.open(p, { ...c.opts, syncWindowMs: 60_000, syncMaxEntries: 0 });
	const firstEntry = log.append(normal());
	const lastEntry = log.append(normal());
	assert.equal(c.fdatasyncs(), 0);
	const result = log.close();
	assert.deepEqual(result, { flushed: true }); // W23-r2：成功关闭（无 syncError）
	assert.equal(c.fdatasyncs(), 1); // flush
	assert.equal(c.fsyncs(), 1); // fsync
	const v = await AuditLog.verify(p);
	assert.equal(v.ok, true);
	assert.equal(v.lastSeq, 2);
	const second = AuditLog.open(p);
	assert.equal(second.lastSeq, 2);
	assert.equal(second.head, lastEntry.hash);
	assert.notEqual(second.head, firstEntry.hash);
	second.close();
});

test("定时器 unref + beforeExit 兜底：进程自然退出且窗口内事件已落盘", () => {
	const p = tempLog();
	// 子进程：大窗口攒批、append 普通事件后不 close —— timer 已 unref，进程应立即自然退出；
	// beforeExit 兜底 flush+fsync（同步计数经 exit 处理器上报 stderr）。若定时器阻止退出，
	// spawnSync 超时杀死（退出码 null）→ 红；若兜底未真刷盘（同步计数 0）→ 红（page cache
	// 会掩盖文件内容断言，故必须核同步计数，负面验证组③实证过这一点）。
	const repoRoot = fileURLToPath(new URL("..", import.meta.url));
	const code = `
import { AuditLog } from ${JSON.stringify("file://" + join(repoRoot, "src/audit/log.ts"))};
let fd = 0, fs = 0;
const log = AuditLog.open(${JSON.stringify(p)}, {
	syncWindowMs: 60_000, syncMaxEntries: 0,
	fdatasyncImpl: () => { fd += 1; },
	fsyncImpl: () => { fs += 1; },
});
log.append({ kind: "usage", sessionId: "s", actor: "a", summary: "exit-flush" });
process.on("exit", () => console.error("SYNC-COUNT " + fd + " " + fs));
// 刻意不 close：依赖 timer unref + beforeExit flush
`;
	const child = spawnSync(process.execPath, ["--input-type=module", "-e", code], { timeout: 20_000, encoding: "utf8" });
	assert.equal(child.status, 0, `子进程未自然退出（status=${child.status} signal=${child.signal} stderr=${child.stderr}）`);
	const m = child.stderr.match(/SYNC-COUNT (\d+) (\d+)/);
	assert.ok(m, `子进程未上报同步计数（stderr=${child.stderr}）`);
	assert.ok(Number(m[1]) >= 1 && Number(m[2]) >= 1, `beforeExit 兜底未 flush+fsync（fd=${m[1]} fs=${m[2]}）`);
	assert.ok(existsSync(p));
	const written = lines(p);
	assert.equal(written.length, 1);
	assert.equal(JSON.parse(written[0]!).summary, "exit-flush");
});

test("close 移除 beforeExit 钩子（监听器不泄漏）", () => {
	const p = tempLog();
	const baseline = process.listenerCount("beforeExit");
	const c = countingSync();
	const log = AuditLog.open(p, { ...c.opts, syncWindowMs: 60_000, syncMaxEntries: 0 });
	assert.equal(process.listenerCount("beforeExit"), baseline + 1); // group commit 模式才注册
	log.append(normal());
	log.close();
	assert.equal(process.listenerCount("beforeExit"), baseline);
});

// ── 失败语义：不放宽 fail-closed ────────────────────────────

test("关键事件同步失败：fail-closed 抛出、seq 不推进、通道粘滞不健康（与逐条同步时代同语义）", () => {
	const p = tempLog();
	const c = countingSync(true);
	const errors: string[] = [];
	const originalError = console.error;
	console.error = (msg: unknown) => errors.push(String(msg));
	try {
		const log = AuditLog.open(p, { ...c.opts, syncWindowMs: 60_000, syncMaxEntries: 0 });
		assert.throws(() => log.append(critical()), /注入的 fdatasync 失败/);
		assert.equal(log.healthy, false); // 粘滞：所有 fail-closed 门照旧关红
		assert.equal(log.lastSeq, 0); // seq 不推进（与 W23 前一致）
		assert.equal(lines(p).length, 1); // write 已进文件（与 W23 前一致）
		assert.ok(errors.some((e) => e.includes("fdatasync 失败"))); // 同步失败可观测，不静默
		assert.throws(() => log.checkWritable(), /注入的 fdatasync 失败/); // 就绪探针同样失败
		log.close();
	} finally {
		console.error = originalError;
	}
});

test("普通事件同步失败：append 不抛、seq 推进（条目已在文件）、粘滞不健康 + 上报，下次同步再上报一次", () => {
	const p = tempLog();
	const c = countingSync(true);
	const errors: string[] = [];
	const originalError = console.error;
	console.error = (msg: unknown) => errors.push(String(msg));
	try {
		const log = AuditLog.open(p, { ...c.opts, syncWindowMs: 60_000, syncMaxEntries: 1 });
		const e = log.append(normal()); // 阈值=1：写后立即刷，但普通路径失败不抛
		assert.equal(e.seq, 1);
		assert.equal(log.lastSeq, 1);
		assert.equal(log.healthy, false);
		assert.equal(lines(p).length, 1);
		assert.throws(() => log.checkWritable(), /注入的 fdatasync 失败/);
		// 下一次同步尝试：先上报「上次失败」再失败（可观测，不静默吞掉）
		const before = errors.length;
		log.append(normal());
		assert.ok(errors.length > before);
		assert.ok(errors.slice(before).some((m) => m.includes("上次审计 fdatasync 失败")));
		log.close();
	} finally {
		console.error = originalError;
	}
});

// ── 顺序与哈希链不变 ────────────────────────────────────────

test("关键/普通混批：顺序、seq、哈希链与逐条同步时代完全一致", async () => {
	const p = tempLog();
	const c = countingSync();
	const log = AuditLog.open(p, { ...c.opts, syncWindowMs: 30, syncMaxEntries: 2 });
	const entries = [
		log.append(critical("session.start")),
		log.append(normal("tool.result")),
		log.append(normal("usage")),
		log.append(critical("tool.call")),
		log.append(normal("error")),
		log.append(critical("approval.decision")),
	];
	log.close();
	for (let i = 0; i < entries.length; i++) {
		assert.equal(entries[i]!.seq, i + 1);
		if (i > 0) assert.equal(entries[i]!.prevHash, entries[i - 1]!.hash);
	}
	const v = await AuditLog.verify(p);
	assert.equal(v.ok, true);
	assert.equal(v.lastSeq, 6);
	assert.equal(lines(p).length, 6);
});

// ── 配置：env 缺省 / 覆盖 / 非法 fail-fast ──────────────────

test("env 配置：PERIMETER_AUDIT_SYNC_WINDOW_MS=0 即逐条同步；非法值 fail-fast（固定类别）", () => {
	const p = tempLog();
	const c = countingSync();
	const prev = process.env.PERIMETER_AUDIT_SYNC_WINDOW_MS;
	try {
		process.env.PERIMETER_AUDIT_SYNC_WINDOW_MS = "0";
		const log = AuditLog.open(p, { ...c.opts, syncMaxEntries: 0 });
		log.append(normal());
		assert.equal(c.fdatasyncs(), 1);
		log.close();

		process.env.PERIMETER_AUDIT_SYNC_WINDOW_MS = "-5";
		assert.throws(() => AuditLog.open(tempLog(), c.opts), /PERIMETER_AUDIT_SYNC_WINDOW_MS=-5 非法/);
		process.env.PERIMETER_AUDIT_SYNC_WINDOW_MS = "abc";
		assert.throws(() => AuditLog.open(tempLog(), c.opts), /非负安全整数/);
	} finally {
		if (prev === undefined) delete process.env.PERIMETER_AUDIT_SYNC_WINDOW_MS;
		else process.env.PERIMETER_AUDIT_SYNC_WINDOW_MS = prev;
	}
});

test("env 配置：PERIMETER_AUDIT_SYNC_MAX_ENTRIES 同样可配、非法 fail-fast", () => {
	const p = tempLog();
	const c = countingSync();
	const prev = process.env.PERIMETER_AUDIT_SYNC_MAX_ENTRIES;
	try {
		process.env.PERIMETER_AUDIT_SYNC_MAX_ENTRIES = "1";
		const log = AuditLog.open(p, { ...c.opts, syncWindowMs: 60_000 });
		log.append(normal());
		assert.equal(c.fdatasyncs(), 1); // 阈值=1 立即刷
		log.close();
		process.env.PERIMETER_AUDIT_SYNC_MAX_ENTRIES = "1.5";
		assert.throws(() => AuditLog.open(tempLog(), c.opts), /PERIMETER_AUDIT_SYNC_MAX_ENTRIES=1.5 非法/);
	} finally {
		if (prev === undefined) delete process.env.PERIMETER_AUDIT_SYNC_MAX_ENTRIES;
		else process.env.PERIMETER_AUDIT_SYNC_MAX_ENTRIES = prev;
	}
});

test("崩溃丢失窗口上界（文档口径）：缺省窗口 0（逐条同步，测量不支持默认开启）/阈值 64", () => {
	const p = tempLog();
	const prevW = process.env.PERIMETER_AUDIT_SYNC_WINDOW_MS;
	const prevM = process.env.PERIMETER_AUDIT_SYNC_MAX_ENTRIES;
	delete process.env.PERIMETER_AUDIT_SYNC_WINDOW_MS;
	delete process.env.PERIMETER_AUDIT_SYNC_MAX_ENTRIES;
	try {
		const log = AuditLog.open(p); // 不传 opts → 读 env（已清除）→ 缺省 0/64
		assert.equal(log.syncWindowMs, 0);
		assert.equal(log.syncMaxEntries, 64);
		log.close();
	} finally {
		if (prevW !== undefined) process.env.PERIMETER_AUDIT_SYNC_WINDOW_MS = prevW;
		if (prevM !== undefined) process.env.PERIMETER_AUDIT_SYNC_MAX_ENTRIES = prevM;
	}
});

// ── W23-r2 P2-1：编程式覆盖与 env 同一校验，先于取锁/openSync ──────────────

test("编程式覆盖非法值 fail-fast：负/NaN/Infinity/小数/超上界，且不遗留日志文件与锁文件", () => {
	const dir = mkdtempSync(join(tmpdir(), "audit-gc-"));
	const p = join(dir, "audit.jsonl");
	const c = countingSync();
	// 窗口：上界 2^31-1，超界/非法一律拒绝
	for (const w of [-1, NaN, Infinity, 0.5, 2 ** 31] as const) {
		assert.throws(() => AuditLog.open(p, { ...c.opts, syncWindowMs: w }), /syncWindowMs .*非法.*非负安全整数/);
	}
	// 条数：非负安全整数（上界 MAX_SAFE_INTEGER）
	for (const m of [-1, NaN, Infinity, 0.5] as const) {
		assert.throws(() => AuditLog.open(p, { ...c.opts, syncMaxEntries: m }), /syncMaxEntries .*非法/);
	}
	// 解析失败不遗留资源：校验先于取锁/openSync —— 目录应为空
	assert.equal(existsSync(p), false);
	assert.equal(existsSync(`${p}.lock.sqlite`), false);
	assert.equal(readdirSync(dir).length, 0);
});

test("上界边界值可接受：窗口 2^31-1 / 条数 MAX_SAFE_INTEGER，超界 env 负控", () => {
	const c = countingSync();
	const log = AuditLog.open(tempLog(), { ...c.opts, syncWindowMs: 2 ** 31 - 1, syncMaxEntries: Number.MAX_SAFE_INTEGER });
	assert.equal(log.syncWindowMs, 2 ** 31 - 1);
	assert.equal(log.syncMaxEntries, Number.MAX_SAFE_INTEGER);
	log.close();

	const prevW = process.env.PERIMETER_AUDIT_SYNC_WINDOW_MS;
	const prevM = process.env.PERIMETER_AUDIT_SYNC_MAX_ENTRIES;
	try {
		process.env.PERIMETER_AUDIT_SYNC_WINDOW_MS = "2147483648"; // 2^31：TimeoutOverflowWarning 区间，负控必须拒绝
		assert.throws(() => AuditLog.open(tempLog(), c.opts), /须为 0..2147483647 的非负安全整数/);
		process.env.PERIMETER_AUDIT_SYNC_WINDOW_MS = "2147483647";
		const ok = AuditLog.open(tempLog(), c.opts);
		assert.equal(ok.syncWindowMs, 2147483647);
		ok.close();
		process.env.PERIMETER_AUDIT_SYNC_MAX_ENTRIES = "9007199254740993"; // 2^53+1：Number() 舍入后仍非安全整数，负控必须拒绝
		assert.throws(() => AuditLog.open(tempLog(), c.opts), /PERIMETER_AUDIT_SYNC_MAX_ENTRIES=.*非负安全整数/);
	} finally {
		if (prevW === undefined) delete process.env.PERIMETER_AUDIT_SYNC_WINDOW_MS;
		else process.env.PERIMETER_AUDIT_SYNC_WINDOW_MS = prevW;
		if (prevM === undefined) delete process.env.PERIMETER_AUDIT_SYNC_MAX_ENTRIES;
		else process.env.PERIMETER_AUDIT_SYNC_MAX_ENTRIES = prevM;
	}
});

// ── W23-r2 P2-2：close / beforeExit 的 fsync 失败分支显式上报，close 可区分失败 ──

test("close 时仅 fsync 失败：返回 flushed=true + syncError、console.error 上报、清理照常执行", () => {
	const p = tempLog();
	const errors: string[] = [];
	const originalError = console.error;
	console.error = (msg: unknown) => errors.push(String(msg));
	try {
		const c = countingSync(false); // fdatasync 正常，只注入 fsync 失败
		const baseline = process.listenerCount("beforeExit");
		const log = AuditLog.open(p, {
			...c.opts,
			fsyncImpl: () => { throw new Error("注入的 fsync 失败（EIO）"); },
			syncWindowMs: 60_000,
			syncMaxEntries: 0,
		});
		log.append(normal());
		const result = log.close();
		assert.equal(result.flushed, true); // fdatasync（积压）成功
		assert.ok(result.syncError?.includes("注入的 fsync 失败")); // 调用方可区分失败关闭
		assert.ok(errors.some((e) => e.includes("close 时 fsync 失败"))); // 不静默
		assert.equal(process.listenerCount("beforeExit"), baseline); // 清理照常：监听器已移除
		// 清理照常：锁已释放 → 同路径可立即重新打开并续接
		const second = AuditLog.open(p);
		assert.equal(second.lastSeq, 1);
		assert.equal(second.healthy, true);
		second.close();
	} finally {
		console.error = originalError;
	}
});

test("close 时 fdatasync 失败：返回 flushed=false + syncError（调用方可区分失败关闭）", () => {
	const p = tempLog();
	const errors: string[] = [];
	const originalError = console.error;
	console.error = (msg: unknown) => errors.push(String(msg));
	try {
		const c = countingSync(true); // fdatasync 与 fsync 都失败
		const log = AuditLog.open(p, { ...c.opts, syncWindowMs: 60_000, syncMaxEntries: 0 });
		log.append(normal());
		const result = log.close();
		assert.equal(result.flushed, false); // fdatasync（积压）失败
		// 双失败时 syncError 记最后一次（fsync）；fdatasync 失败的详情在 console.error 与 flushed=false
		assert.ok(result.syncError?.includes("注入的 fsync 失败"));
		assert.equal(log.healthy, false);
		assert.ok(errors.some((e) => e.includes("fdatasync 失败")));
	} finally {
		console.error = originalError;
	}
});

test("beforeExit 退出路径仅 fsync 失败：console.error 上报（不静默）、不阻塞进程退出", () => {
	const p = tempLog();
	// 子进程：fdatasync 正常、fsync 抛错；append 普通事件后不 close，依赖 beforeExit 兑现 flush+fsync
	const repoRoot = fileURLToPath(new URL("..", import.meta.url));
	const code = `
import { AuditLog } from ${JSON.stringify("file://" + join(repoRoot, "src/audit/log.ts"))};
let fd = 0;
const log = AuditLog.open(${JSON.stringify(p)}, {
	syncWindowMs: 60_000, syncMaxEntries: 0,
	fdatasyncImpl: () => { fd += 1; },
	fsyncImpl: () => { throw new Error("注入的 fsync 失败（EIO）"); },
});
log.append({ kind: "usage", sessionId: "s", actor: "a", summary: "exit-fsync-fail" });
process.on("exit", () => console.error("FD-COUNT " + fd));
`;
	const child = spawnSync(process.execPath, ["--input-type=module", "-e", code], { timeout: 20_000, encoding: "utf8" });
	assert.equal(child.status, 0, `子进程未自然退出（status=${child.status} signal=${child.signal} stderr=${child.stderr}）`);
	assert.match(child.stderr, /beforeExit 退出 flush 的 fsync 失败/); // 失败显式上报，不静默
	assert.match(child.stderr, /FD-COUNT [1-9]/); // 兑现 flush（fdatasync 执行过）后 fsync 才失败
});

test("timer flush 失败分支：不向进程抛未捕获异常，粘滞不健康 + console.error 可观测，实例仍可 close", async () => {
	const p = tempLog();
	const c = countingSync(true);
	const errors: string[] = [];
	const originalError = console.error;
	console.error = (msg: unknown) => errors.push(String(msg));
	try {
		const log = AuditLog.open(p, { ...c.opts, syncWindowMs: 30, syncMaxEntries: 0 });
		log.append(normal());
		await new Promise((r) => setTimeout(r, 120)); // > 窗口：timer 触发 flush → fdatasync 失败
		assert.ok(errors.some((e) => e.includes("fdatasync 失败"))); // 可观测
		assert.equal(log.healthy, false); // 粘滞不健康
		log.close(); // timer 回调未把异常打进进程：实例仍可用、可关
	} finally {
		console.error = originalError;
	}
});
