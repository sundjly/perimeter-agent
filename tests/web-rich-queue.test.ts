import assert from "node:assert/strict";
import { readdirSync, readFileSync } from "node:fs";
import { test } from "node:test";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { cancelPending, createFlusher, dropSent, enqueue, isQueueable, PENDING_FLUSH_BATCH, PENDING_FLUSH_INTERVAL, shouldQueue, takeBatch, type PendingCommand } from "../web/pending-queue.js";

/**
 * W9：断线待发队列的纯函数单测 + 源码级守卫。
 *
 * 队列语义（handoff §5.2）：只暂存 prompt/steer（锁定原 requestId），approve 严禁
 * 入队与自动重放；队列只在内存，web/ 下任何 storage 写入待发内容都是违规。
 *
 * r3：行为测试直接驱动生产冲刷调度（pending-queue.js createFlusher + 导出常量）
 * + 假时钟，记录每次 send 的时刻与批次 —— 批次上限、节流间隔、发送顺序都在真实
 * 调度路径上验证，不再用测试内另写的循环。
 */

test("白名单：只收 prompt/steer，其余（含审批类）一律拒绝", () => {
	assert.equal(isQueueable({ type: "prompt" }), true);
	assert.equal(isQueueable({ type: "steer" }), true);
	assert.equal(isQueueable({ type: "abort" }), false);
	assert.equal(isQueueable({ type: "share" }), false);
	assert.equal(isQueueable(undefined), false);
	// 高风险审批类命令必须被白名单挡住
	assert.equal(isQueueable({ type: "approve", approvalId: "a", decision: "allow" } as { type?: string }), false);
});

test("入队：追加到队尾、requestId 原样锁定、不改传入数组", () => {
	const first: PendingCommand = { type: "prompt", text: "第一条", requestId: "rid-1" };
	const second: PendingCommand = { type: "steer", text: "第二条", requestId: "rid-2" };
	const original: PendingCommand[] = [];
	const once = enqueue(original, first);
	const twice = enqueue(once, second);
	assert.deepEqual(twice, [first, second], "冲刷顺序 = 入队顺序（app 按数组序冲刷）");
	assert.deepEqual(original, [], "enqueue 必须返回新数组，不改传入");
	// requestId 逐字段一致（锁定原键，不重新生成）
	assert.equal(twice[0]?.requestId, "rid-1");
	assert.equal(twice[1]?.requestId, "rid-2");
	assert.equal(twice[1]?.type, "steer");
});

test("approve 严禁入队（enqueue 抛错，不是静默拒收）", () => {
	assert.throws(() => enqueue([], { type: "approve", approvalId: "a", decision: "allow" } as unknown as PendingCommand), /prompt\/steer/);
	assert.throws(() => enqueue([], { type: "abort" } as unknown as PendingCommand), /prompt\/steer/);
});

test("取消：按 requestId 移除单条，不存在的键原样返回", () => {
	const queue: PendingCommand[] = [
		{ type: "prompt", text: "a", requestId: "rid-1" },
		{ type: "steer", text: "b", requestId: "rid-2" },
		{ type: "prompt", text: "c", requestId: "rid-3" },
	];
	assert.deepEqual(cancelPending(queue, "rid-2").map((entry) => entry.requestId), ["rid-1", "rid-3"]);
	assert.deepEqual(cancelPending(queue, "rid-2"), [
		{ type: "prompt", text: "a", requestId: "rid-1" },
		{ type: "prompt", text: "c", requestId: "rid-3" },
	]);
	assert.deepEqual(cancelPending(queue, "nope"), queue, "取消不存在的键不动队列");
});

test("takeBatch/dropSent：取队头 max 条、发出后从队头移除 sent 条且严格保序", () => {
	const queue: PendingCommand[] = [
		{ type: "prompt", text: "a", requestId: "r1" },
		{ type: "steer", text: "b", requestId: "r2" },
		{ type: "prompt", text: "c", requestId: "r3" },
		{ type: "prompt", text: "d", requestId: "r4" },
		{ type: "steer", text: "e", requestId: "r5" },
	];
	assert.deepEqual(takeBatch(queue, 4), queue.slice(0, 4), "下一批 = 队头 max 条");
	assert.deepEqual(takeBatch(queue, 99), queue, "max 大于队列长度时取全部（不抛错不截断）");
	assert.deepEqual(takeBatch([], 4), [], "空队列取空批");
	// 发出 2 条后：只移除队头 2 条，剩余保序且 requestId 原样；不改传入数组
	const rest = dropSent(queue, 2);
	assert.deepEqual(rest.map((entry) => entry.requestId), ["r3", "r4", "r5"]);
	assert.deepEqual(queue.map((entry) => entry.requestId), ["r1", "r2", "r3", "r4", "r5"], "dropSent 不改传入");
	assert.deepEqual(dropSent(queue, 0), queue, "sent=0 不出队");
});

/**
 * r3 行为级驱动：假时钟 + 抓帧直接驱动生产 createFlusher（app.js 接线的同一函数、
 * 同一常量）—— 每次 send 的时刻与内容都被记录，批次上限、节流间隔、发送顺序
 * 都在真实调度路径上验证，而不是测试内另写的循环。
 */
function makeClock() {
	let now = 0;
	let tasks: { fn: () => void; at: number; cancelled: boolean }[] = [];
	let scheduled = 0;
	return {
		get now() { return now; },
		get scheduled() { return scheduled; },
		schedule(fn: () => void, ms: number) { scheduled++; tasks.push({ fn, at: now + ms, cancelled: false }); return tasks.length - 1; },
		cancel(handle: unknown) { const task = tasks[handle as number]; if (task) task.cancelled = true; },
		advance(ms: number) {
			now += ms;
			const due = tasks.filter((task) => !task.cancelled && task.at <= now);
			for (const task of due) { if (task.cancelled) continue; task.cancelled = true; task.fn(); }
		},
	};
}

function wireFlusher(initialQueue: PendingCommand[], opts: { failAt?: number }, sentLog: { at: number; entry: PendingCommand }[], clock: ReturnType<typeof makeClock>) {
	let queue = initialQueue;
	const flusher = createFlusher({
		getQueue: () => queue,
		setQueue: (next) => { queue = next; },
		isOpen: () => true,
		send: (entry) => {
			if (opts.failAt !== undefined && sentLog.length === opts.failAt) throw new Error("连接断开");
			sentLog.push({ at: clock.now, entry });
		},
		schedule: clock.schedule,
		cancel: clock.cancel,
	});
	return { flusher, getQueue: () => queue, setQueue: (next: PendingCommand[]) => { queue = next; } };
}

test("行为级（生产调度 + 假时钟）：25 条按每批 4 条、每 250ms 一批冲完，顺序与 requestId 不变", () => {
	const queue: PendingCommand[] = Array.from({ length: 25 }, (_, i) =>
		({ type: i % 2 ? "steer" : "prompt", text: `第${i}条`, requestId: `rid-${i}` }) as PendingCommand);
	const clock = makeClock();
	const sentLog: { at: number; entry: PendingCommand }[] = [];
	const { flusher, getQueue } = wireFlusher(queue, {}, sentLog, clock);
	// 节流后速率必须低于服务端默认限速（transport.ts:26 maxCommandsPerSecond = 20）
	assert.ok(PENDING_FLUSH_BATCH * 1000 / PENDING_FLUSH_INTERVAL < 20,
		`${PENDING_FLUSH_BATCH}*1000/${PENDING_FLUSH_INTERVAL} = ${PENDING_FLUSH_BATCH * 1000 / PENDING_FLUSH_INTERVAL} 条/秒，必须 < 20 条/秒`);
	flusher.flush();
	for (let i = 0; getQueue().length > 0 && i < 100; i++) clock.advance(PENDING_FLUSH_INTERVAL);
	assert.equal(getQueue().length, 0, "无失败时队列应全部冲完");
	assert.equal(sentLog.length, 25);
	assert.deepEqual(sentLog.map((s) => s.entry), queue, "发送顺序 = 入队顺序，条目与 requestId 逐字段原样（不重新生成不逆序）");
	// 第 i 条在第 floor(i/4) 批发出 —— 时刻钉死生产常量：批次放大/间隔归零都在此变红
	sentLog.forEach((s, i) => assert.equal(s.at, Math.floor(i / PENDING_FLUSH_BATCH) * PENDING_FLUSH_INTERVAL,
		`第 ${i} 条应在第 ${Math.floor(i / PENDING_FLUSH_BATCH)} 批（t=${Math.floor(i / PENDING_FLUSH_BATCH) * PENDING_FLUSH_INTERVAL}ms）发出，实际 t=${s.at}ms`));
	// 关键时刻不随常量自适应：首冲全发（>20 条撞限速）或批间零等待都会在这两条变红
	assert.equal(sentLog[4]?.at, 250, "第 5 条必须等下一批（250ms 后）—— 首冲至多 4 条");
	assert.equal(sentLog[24]?.at, 1500, "25 条需 7 批，末条在 t=1500ms");
});

test("行为级（生产调度）：冲刷中途断线 —— 只有已 send 的出队，剩余保留且保序，续冲从断点继续", () => {
	const queue: PendingCommand[] = Array.from({ length: 25 }, (_, i) =>
		({ type: "prompt", text: `第${i}条`, requestId: `rid-${i}` }) as PendingCommand);
	const clock = makeClock();
	const sentLog: { at: number; entry: PendingCommand }[] = [];
	// 第 7 次发送尝试时 send 抛错（断线/管道断）—— 已成功发出的 6 条出队
	const first = wireFlusher(queue, { failAt: 6 }, sentLog, clock);
	first.flusher.flush();
	// 驱动循环设上限：驱动 bug 只会让断言变红，不会同步空转（下同）
	for (let i = 0; sentLog.length < 6 && i < 100; i++) clock.advance(PENDING_FLUSH_INTERVAL);
	assert.equal(sentLog.length, 6, "只有真正 send 出去的条目才出队");
	assert.deepEqual(sentLog.map((s) => s.entry.requestId), ["rid-0", "rid-1", "rid-2", "rid-3", "rid-4", "rid-5"]);
	assert.deepEqual(first.getQueue().map((entry) => entry.requestId), queue.slice(6).map((entry) => entry.requestId), "剩余 19 条保留在队列");
	assert.deepEqual(first.getQueue(), queue.slice(6), "剩余条目内容保序且 requestId 不变（灰卡可取消、下次继续）");
	// 重连后（同步完成）用同一生产调度续冲：从断点继续，顺序不变，最终全部发出
	const secondLog: { at: number; entry: PendingCommand }[] = [];
	// 续冲必须用同一假时钟：另起时钟则排程任务永不到期，驱动循环只会空转
	const second = wireFlusher(first.getQueue(), {}, secondLog, clock);
	second.flusher.flush();
	for (let i = 0; second.getQueue().length > 0 && i < 100; i++) clock.advance(PENDING_FLUSH_INTERVAL);
	assert.equal(second.getQueue().length, 0);
	assert.deepEqual(secondLog.map((s) => s.entry), queue.slice(6), "断线后下次冲刷按原序继续，requestId 不变");
	assert.deepEqual([...sentLog.map((s) => s.entry), ...secondLog.map((s) => s.entry)], queue, "两轮拼接 = 原队列全序");
});

test("行为级：两批之间提交的新命令排在队尾 —— 后提交不插队到旧待发之前", () => {
	const queue: PendingCommand[] = Array.from({ length: 8 }, (_, i) =>
		({ type: "prompt", text: `A${i}`, requestId: `rid-a${i}` }) as PendingCommand);
	const clock = makeClock();
	const sentLog: { at: number; entry: PendingCommand }[] = [];
	const { flusher, getQueue, setQueue } = wireFlusher(queue, {}, sentLog, clock);
	flusher.flush(); // 第一批 A0..A3，续批已排程（队列剩 4 条）
	assert.equal(sentLog.length, 4);
	// app.js 提交判定（shouldQueue）：队列非空 → 入队尾（即使 connected && synced）
	assert.equal(shouldQueue({ connected: true, synced: true, queueLength: getQueue().length }), true);
	const b: PendingCommand = { type: "prompt", text: "后提交的 B", requestId: "rid-b" };
	setQueue(enqueue(getQueue(), b));
	for (let i = 0; getQueue().length > 0 && i < 100; i++) clock.advance(PENDING_FLUSH_INTERVAL);
	assert.deepEqual(sentLog.map((s) => s.entry.requestId),
		["rid-a0", "rid-a1", "rid-a2", "rid-a3", "rid-a4", "rid-a5", "rid-a6", "rid-a7", "rid-b"],
		"两批之间提交的 B 排在全部旧待发之后（不再绕过队列直发抢序）");
});

test("行为级：onopen 后快照前提交入队，同步完成后才经同一节流路径发出", () => {
	// onopen：connected=true 但 synced=false —— 提交不直发，入队等 completeSync
	assert.equal(shouldQueue({ connected: true, synced: false, queueLength: 0 }), true);
	const clock = makeClock();
	const sentLog: { at: number; entry: PendingCommand }[] = [];
	const { flusher, getQueue, setQueue } = wireFlusher([], {}, sentLog, clock);
	// 快照到达前用户提交 C：入队（生产里由 shouldQueue 判定），此刻严禁直发
	const c: PendingCommand = { type: "steer", text: "快照前提交的 C", requestId: "rid-c" };
	setQueue(enqueue(getQueue(), c));
	assert.equal(sentLog.length, 0, "同步完成前没有任何 send");
	assert.deepEqual(getQueue(), [c]);
	// completeSync（收到快照/追平帧）后：冲刷走同一 createFlusher，原 requestId 原序
	flusher.flush();
	assert.deepEqual(sentLog.map((s) => s.entry), [c]);
	assert.equal(getQueue().length, 0);
	// 队列清空后 connected && synced && 空 → 直发（不入队）
	assert.equal(shouldQueue({ connected: true, synced: true, queueLength: 0 }), false);
});

test("行为级：正好一批边界（1/4 条）不误判，发完不排空转续批", () => {
	const one: PendingCommand[] = [{ type: "prompt", text: "a", requestId: "r1" }];
	const clock1 = makeClock();
	const log1: { at: number; entry: PendingCommand }[] = [];
	const flushed1 = wireFlusher(one, {}, log1, clock1);
	flushed1.flusher.flush();
	assert.deepEqual(log1.map((s) => s.entry), one);
	assert.deepEqual(flushed1.getQueue(), []);
	assert.equal(clock1.scheduled, 0, "一批发完严禁再排程续批（空转定时器）");
	const four: PendingCommand[] = [
		{ type: "prompt", text: "a", requestId: "r1" },
		{ type: "steer", text: "b", requestId: "r2" },
		{ type: "prompt", text: "c", requestId: "r3" },
		{ type: "steer", text: "d", requestId: "r4" },
	];
	const clock2 = makeClock();
	const log2: { at: number; entry: PendingCommand }[] = [];
	const flushed2 = wireFlusher(four, {}, log2, clock2);
	flushed2.flusher.flush();
	assert.deepEqual(log2.map((s) => s.entry), four);
	assert.deepEqual(flushed2.getQueue(), []);
	assert.equal(clock2.scheduled, 0);
});

test("冲刷接线（源码级）：调度在生产模块（createFlusher + 导出常量），app.js 只做接线，同步门后才冲刷", () => {
	const REPO = fileURLToPath(new URL("..", import.meta.url));
	const js = readFileSync(join(REPO, "web/app.js"), "utf8");
	const pq = readFileSync(join(REPO, "web/pending-queue.js"), "utf8");
	// r3：生产模块导出可注入冲刷调度、批次/间隔常量与入队判定；app.js 导入接线，
	// 严禁自带冲刷循环或重定义常量（否则行为测试驱动的就不是生产路径）
	assert.match(pq, /export function createFlusher\(/, "冲刷调度必须是 pending-queue.js 的生产函数");
	assert.match(pq, /export const PENDING_FLUSH_BATCH = \d+;/);
	assert.match(pq, /export const PENDING_FLUSH_INTERVAL = \d+;/);
	assert.match(pq, /export function shouldQueue\(/);
	assert.match(js, /createFlusher, enqueue, PENDING_FLUSH_BATCH, PENDING_FLUSH_INTERVAL, shouldQueue \} from "\.\/pending-queue\.js"/, "app.js 必须从生产模块导入冲刷调度与常量");
	assert.ok(!/const PENDING_FLUSH_(BATCH|INTERVAL)\s*=/.test(js), "app.js 严禁重定义批次/间隔常量（以生产导出为准）");
	assert.ok(!/function flushPending/.test(js), "app.js 严禁另写冲刷循环（调度只在生产模块）");
	const wiring = js.match(/const flusher = createFlusher\(\{[\s\S]*?\n\}\);/);
	assert.ok(wiring, "找不到 createFlusher 接线块");
	assert.match(wiring[0], /getQueue: \(\) => pending/, "队列本体留在 app.js（getQueue）");
	assert.match(wiring[0], /isOpen: \(\) => ws\?\.readyState === WebSocket\.OPEN/, "逐条核对连接仍 OPEN");
	assert.match(wiring[0], /schedule: \(fn, ms\) => setTimeout\(fn, ms\)/, "节流续批走 setTimeout");
	assert.match(wiring[0], /batch: PENDING_FLUSH_BATCH/, "批次上限用生产导出常量");
	assert.match(wiring[0], /interval: PENDING_FLUSH_INTERVAL/, "批间隔用生产导出常量");
	// P1-2：onopen 只标记状态不冲刷；冲刷触发点在快照/增量同步完成（completeSync）
	const onopen = js.match(/ws\.onopen = \(\) => \{[\s\S]*?\n\t\};/);
	assert.ok(onopen, "找不到 onopen 块");
	assert.ok(!onopen[0].includes("ws.send"), "onopen 在同步完成前严禁直接冲刷（重启恢复回流会落在首份快照之后）");
	assert.match(js, /function completeSync\(\)/, "必须有同步完成信号函数");
	assert.match(js, /if \(pending\.length\) flusher\.flush\(\);/, "同步完成后才触发生产冲刷");
	assert.match(js, /flusher\.cancel\(\);/, "断线必须撤销已排程的续批");
	const message = js.match(/ws\.onmessage = \(\{ data \}\) => \{[\s\S]*?\n\t\};/);
	assert.ok(message, "找不到 onmessage 块");
	assert.match(message[0], /session\.snapshot"\) completeSync\(\)/, "全量快照帧必须触发冲刷（attached 之后的本连接同步完成）");
	assert.match(message[0], /frame\.seq >= attachTargetSeq\) completeSync\(\)/, "resume 增量补发追平（seq ≥ attached.lastSeq）必须触发冲刷");
	// r3 P1：在线提交也走同一同步门 —— 仅 connected && synced && 队列为空才直发
	const promptFn = js.match(/function prompt\(type\) \{[\s\S]*?\n\}/);
	assert.ok(promptFn, "找不到 prompt 提交函数");
	assert.match(promptFn[0], /if \(!shouldQueue\(\{ connected, synced, queueLength: pending\.length \}\)\) send\(command\);/, "直发必须且只能经过 shouldQueue 同步门");
	// requestId 只在提交时生成一次（prompt() 里），别处出现即变异
	const generated = js.match(/randomUUID/g) ?? [];
	assert.equal(generated.length, 1, `requestId 生成点应只有 1 处（prompt），实际 ${generated.length}`);
});

test("容量上限（源码级）：队列满时 prompt 拒绝入队（提前 return，输入保留），提示文案进 labels", () => {
	const REPO = fileURLToPath(new URL("..", import.meta.url));
	const js = readFileSync(join(REPO, "web/app.js"), "utf8");
	const promptFn = js.match(/function prompt\(type\) \{[\s\S]*?\n\}/);
	assert.ok(promptFn, "找不到 prompt 提交函数");
	assert.match(promptFn[0], /pending\.length >= PENDING_MAX\) return/, "队列满必须拒绝入队（提前 return，输入保留可重试）");
	assert.match(js, /PENDING_MAX = \d+/, "必须定义容量上限常量");
	assert.match(js, /labels\.pendingFull/, "满队提示必须走 labels 文案");
	assert.match(readFileSync(join(REPO, "web/labels.js"), "utf8"), /pendingFull: "/, "labels 必须提供 pendingFull 文案");
	const max = Number(js.match(/PENDING_MAX = (\d+)/)?.[1]);
	assert.ok(Number.isInteger(max) && max > 0, `PENDING_MAX 必须是正整数，实际 ${max}`);
});

test("源码级守卫：web/ 下不得出现 storage 写入（待发队列只在内存，刷新即丢）", () => {
	const REPO = fileURLToPath(new URL("..", import.meta.url));
	const sources = readdirSync(join(REPO, "web"), { recursive: true, encoding: "utf8" })
		.filter((f) => f.endsWith(".js") || f.endsWith(".html"))
		.map((f) => ({ file: f, text: readFileSync(join(REPO, "web", f), "utf8") }));
	assert.ok(sources.length >= 2, `web/ 下只扫到 ${sources.length} 个文件，解析假设失效`);
	for (const { file, text } of sources) {
		assert.ok(!/\b(localStorage|sessionStorage|indexedDB)\b/.test(text), `${file} 出现 storage API —— 待发队列等内容只能存内存`);
	}
});

test("源码级守卫：队列模块不得引用审批命令（剥离注释后匹配）", () => {
	const REPO = fileURLToPath(new URL("..", import.meta.url));
	const source = readFileSync(join(REPO, "web/pending-queue.js"), "utf8");
	const code = source.replace(/\/\*[\s\S]*?\*\//g, "").replace(/\/\/.*$/gm, "");
	assert.ok(!/approve/i.test(code), "队列模块代码不得引用审批命令 —— 高风险审批严禁离线自动重放");
	// 托盘审批按钮断线即禁用的既有语义不被本包松动（approve 只能连接时人工点按）
	const appJs = readFileSync(join(REPO, "web/app.js"), "utf8");
	assert.match(appJs, /button\.disabled = !connected \|\| expired/, "审批按钮必须保持断线禁用");
});
