/** W9：断线待发队列的纯逻辑（handoff §5.2）。数据本体存在 app.js 的模块变量里
 * （仅内存，刷新即丢，UI 有提示）；本模块不触碰任何存储。只允许暂存 prompt/steer，
 * 且锁定创建时的原 requestId：服务端 prompt 幂等账本（S3b，receipt 语义）对
 * 「同 actor+requestId 同内容」的重复提交固定拒绝且不重复生成，因此按原键重发
 * 最坏也只是多一条固定类别错误，绝不会双生成；approve 等其余命令一律拒收 ——
 * 高风险审批严禁离线队列自动重放，重连后必须由 approver 重新人工确认 */

export function isQueueable(command) {
	return command?.type === "prompt" || command?.type === "steer";
}

/** 入队（追加到队尾，返回新数组不改传入）。非 prompt/steer 抛错 —— 静默拒收
 * 会让高风险命令误入队变成不可见 */
export function enqueue(queue, command) {
	if (!isQueueable(command)) throw new Error(`只允许暂存 prompt/steer，收到 ${command?.type}`);
	return [...queue, { type: command.type, text: command.text, requestId: command.requestId }];
}

/** 按 requestId 取消单条（不存在时原样返回新数组） */
export function cancelPending(queue, requestId) {
	return queue.filter((entry) => entry.requestId !== requestId);
}

/** W9-r2：节流冲刷的纯逻辑（行为测试见 tests/web-rich-queue.test.ts）。服务端
 * 默认每连接 20 条/秒限速（transport.ts DEFAULT_LIMITS，超限 1008 断连且不执行），
 * 冲刷按小批节流：takeBatch 取队头至多 max 条作为下一批；send 成功后 dropSent 从
 * 队头移除已发出的 sent 条 —— 发送顺序 = 队列顺序，按数量出队天然兼容重复
 * requestId 且严格保序 */
export function takeBatch(queue, max) {
	return queue.slice(0, max);
}

export function dropSent(queue, sent) {
	return queue.slice(sent);
}

/** r3：批次/间隔常量由本模块导出（app.js 接线使用，测试直接断言）。节流后
 * 4*1000/250 = 16 条/秒 < 20（transport.ts:26 maxCommandsPerSecond） */
export const PENDING_FLUSH_BATCH = 4;
export const PENDING_FLUSH_INTERVAL = 250;

/** r3：在线提交的入队判定（纯函数）。断线、本连接同步未完成（synced=false，快照/
 * 增量补发尚未追平）、或队列仍有未冲完条目 —— 任一成立都追加队尾，经同一同步门
 * （completeSync）与节流路径发送，保证发送顺序 = 提交顺序（后提交不插队到旧待发
 * 之前，onopen 后快照前提交同样入队）；仅 connected && synced && 队列为空才直发 */
export function shouldQueue({ connected, synced, queueLength }) {
	return !connected || !synced || queueLength > 0;
}

/** r3：生产冲刷调度（依赖可注入，app.js 只做接线，行为测试用假时钟直接驱动本
 * 函数）。每轮取队头 batch 条逐条 send（isOpen 逐条核对连接仍 OPEN，send 抛错即
 * 停），只有真正 send 出去的条目按数量出队；批次不足/断线即停，余量保留；发完
 * 不再排程，否则经 schedule 按 interval 节流续批。flush 由同步门（completeSync）
 * 触发，cancel 供断线时撤销已排程的续批。队列本体留在调用方（getQueue/setQueue），
 * 本模块不持状态 */
export function createFlusher({ getQueue, setQueue, isOpen, send, schedule, cancel, batch = PENDING_FLUSH_BATCH, interval = PENDING_FLUSH_INTERVAL }) {
	let timer = null;
	function flush() {
		timer = null;
		const queue = getQueue();
		if (!queue.length || !isOpen()) return;
		const taken = takeBatch(queue, batch);
		let sent = 0;
		for (const entry of taken) {
			if (!isOpen()) break;
			try { send(entry); sent++; } catch { break; }
		}
		if (sent) setQueue(dropSent(queue, sent));
		if (getQueue().length && sent === taken.length && isOpen()) timer = schedule(flush, interval);
	}
	return {
		flush,
		cancel() { if (timer !== null) { cancel(timer); timer = null; } },
	};
}
