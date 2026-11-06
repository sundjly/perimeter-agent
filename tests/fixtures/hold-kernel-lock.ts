import { acquireKernelLock } from "../../src/kernel-lock.ts";

/**
 * W12-r2 锁测试用：持有一个内核锁直到被信号终止。
 *
 * - SIGTERM → 正常 release 后退出 0（模拟有序停止）。
 * - SIGKILL → 无处理即死（模拟 OOM/容器崩溃）；锁由内核释放，锁文件残留。
 *
 * stdout 首行 `HELD <nonce>` 是「已取得锁」的可观测事实。
 * SIGTERM handler 必须先于 HELD 打印注册：pipe 写入可能同步刷出，
 * 父进程看到 HELD 就立即发 SIGTERM，晚注册会漏掉信号（实测踩过）。
 */
let lock: ReturnType<typeof acquireKernelLock> | undefined;
process.on("SIGTERM", () => {
	lock?.release();
	process.exit(0);
});
lock = acquireKernelLock(process.argv[2]!, "测试目标");
console.log(`HELD ${lock.nonce}`);
setInterval(() => {}, 1e9);
