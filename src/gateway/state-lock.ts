import { acquireKernelLock, KernelLockError, type KernelLock } from "../kernel-lock.ts";
import { join } from "node:path";

/**
 * S3a：stateRoot 单实例独占锁（handoff §3.3）。
 *
 * W12-r2 起：互斥原语 = 内核持有、进程死亡自动释放的文件锁（见 src/kernel-lock.ts）。
 * 判定唯一依据是「能否取得锁」：取得 → 本实例持有；取不到（SQLITE_BUSY）→ 有活实例，
 * 拒绝启动（固定类别）。持有进程被 SIGKILL/OOM 后内核随即释放锁，同 Pod 容器重启或
 * Pod 重建都直接可取，无需人工解锁；没有「陈旧锁接管」路径，也不再依赖 pid/hostname
 * 存活推断（容器里 PID 恒为 1、跨容器 pid 无意义，两类误判都源于推断本身）。
 *
 * 锁内容（holder 表里的 pid/hostname/nonce/startedAt）只作诊断元数据，不参与判定。
 * release 不删除锁文件（文件存在 ≠ 锁被持有）；锁文件被外力删除/替换时 stillHeld
 * 返回 false，readyz 据此 fail-closed。
 *
 * 已知边界：依赖文件系统的 POSIX 锁语义 —— 本地盘/块存储（RWO 卷）可靠；NFS 等
 * 网络文件系统不保证（docs/operations/deployment.md 存储要求）。
 */

export const LOCK_FILE_NAME = "gateway.lock.sqlite";

export interface HeldLock {
	path: string;
	nonce: string;
	/** 内部：内核锁句柄（release/stillHeld 委托） */
	kernel: KernelLock;
}

/** 固定类别错误：锁获取失败一律是它，调用方按类别处理，不透传底层 errno 原文 */
export class GatewayLockError extends KernelLockError {}

export function acquireGatewayLock(stateRoot: string): HeldLock {
	const path = join(stateRoot, LOCK_FILE_NAME);
	let kernel: KernelLock;
	try {
		kernel = acquireKernelLock(path, "stateRoot 独占锁");
	} catch (err) {
		if (err instanceof KernelLockError) throw new GatewayLockError(err.reason, err.message);
		throw err;
	}
	return { path, nonce: kernel.nonce, kernel };
}

/** 释放（内核锁随连接关闭释放）；幂等 */
export function releaseGatewayLock(lock: HeldLock): void {
	lock.kernel.release();
}

/** 就绪探测：锁是否仍由本实例持有（锁文件被外力删除/替换 → false，防谎报 ready） */
export function lockStillHeld(lock: HeldLock): boolean {
	return lock.kernel.stillHeld();
}
