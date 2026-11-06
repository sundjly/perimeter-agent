import { randomUUID } from "node:crypto";
import { existsSync, realpathSync, statSync } from "node:fs";
import { DatabaseSync } from "node:sqlite";
import { hostname } from "node:os";
import { basename, dirname, join, resolve } from "node:path";

/**
 * W12-r2：内核级单写者锁 —— 互斥原语由内核持有、进程死亡自动释放。
 *
 * 原语：node:sqlite 独占锁（`PRAGMA locking_mode = EXCLUSIVE` 后执行一次写事务）。
 * 取得后连接在进程存活期间持有底层文件锁；他者（进程或连接）的任何访问得到
 * SQLITE_BUSY → 固定类别拒绝启动。持有进程被 SIGKILL/OOM 后内核随即释放锁，
 * 下一实例（同 Pod 容器重启或 Pod 重建）直接可取，无需人工解锁。
 *
 * 为什么放弃 pid/hostname 存活推断（round-2 裁定）：容器里凭「记录的 pid 是否存活
 * + hostname」推断前任实例死活，既不能防双写（rename 接管对旧锁不是条件操作），
 * 也会在同 Pod 容器重启时把自身 PID 1 误判为活锁（永久 CrashLoop）。内核锁没有
 * 这两类问题：锁的有无由内核回答，不需要推断。
 *
 * - 同进程防御：进程内 Set（按 realpath）拒绝重复打开同一目标。实测 node:sqlite
 *   的 inode 锁对同进程第二连接同样返回 BUSY，Set 是双保险并给出更明确的错误。
 * - pid/hostname/nonce/startedAt 只写进 holder 表作诊断元数据，**不参与**可否取锁
 *   的判断；没有「陈旧锁接管」路径 —— 锁要么被持有（BUSY），要么可取。
 * - release 不删除锁文件（文件存在 ≠ 锁被持有）。删文件有双写面：A unlink 后 B
 *   在旧 inode 上持锁，C 又创建新文件取得新锁。文件留给下次打开复用。
 * - stillHeld 供 readyz 探测：锁文件被外力删除或路径换成新文件（inode 变了）时
 *   返回 false —— 本实例 fd 上的锁还活着，但新实例会在新文件上取得新锁，
 *   继续服务就是双写者，必须 fail-closed。
 *
 * 已知边界：锁依赖底层文件系统的 POSIX 锁语义 —— 本地盘/块存储（RWO 卷）可靠；
 * NFS 等网络文件系统不保证锁语义。部署存储要求见 docs/operations/deployment.md。
 */

export class KernelLockError extends Error {
	/** 固定子类别：held=他人（或本进程）持锁；corrupt=锁文件不是有效锁库；unavailable=无法打开/创建 */
	readonly reason: "held" | "corrupt" | "unavailable";
	constructor(reason: "held" | "corrupt" | "unavailable", message: string) {
		super(message);
		this.name = "KernelLockError";
		this.reason = reason;
	}
}

export interface KernelLock {
	readonly path: string;
	/** 本次持有的诊断 nonce（写入 holder 表，供人工对账；不参与锁判定） */
	readonly nonce: string;
	/** 锁是否仍由本实例持有；锁文件被外力删除/替换即 false（readyz 据此 fail-closed） */
	stillHeld(): boolean;
	/** 释放（关闭 sqlite 连接，内核释放文件锁）。幂等 */
	release(): void;
}

/** 同进程内已持有的锁目标（realpath）：POSIX fcntl 对同进程不互斥的进程内兜底 */
const heldTargets = new Set<string>();

/**
 * 取得 `<目标>.lock.sqlite` 的内核级独占锁并持有到 release()/进程死亡。
 * context 只用于错误消息前缀（如「审计日志」「stateRoot 独占锁」）。
 */
export function acquireKernelLock(lockFile: string, context: string): KernelLock {
	const target = resolve(lockFile);
	let real: string;
	try {
		real = join(realpathSync(dirname(target)), basename(target));
	} catch {
		throw new KernelLockError("unavailable", `${context}锁目录不存在，拒绝启动（固定类别）：${dirname(target)}`);
	}
	if (heldTargets.has(real)) {
		throw new KernelLockError("held", `${context}锁已由本进程持有，同一目标不允许重复打开（固定类别）`);
	}
	let db: DatabaseSync;
	try {
		db = new DatabaseSync(target);
	} catch (err) {
		throw new KernelLockError("unavailable", `${context}锁文件不可创建/打开，拒绝启动（固定类别）：${String((err as Error)?.message ?? err).slice(0, 120)}`);
	}
	const nonce = randomUUID();
	try {
		// journal_mode=DELETE 钉死回滚日志模式（WAL 的锁语义不同，这里不适用）；
		// locking_mode=EXCLUSIVE 后首次数据访问取得独占锁并持有到连接关闭。
		// 他人持锁时在 BEGIN EXCLUSIVE / 建表处即得到 SQLITE_BUSY。
		db.exec("PRAGMA journal_mode = DELETE");
		db.exec("PRAGMA locking_mode = EXCLUSIVE");
		db.exec("BEGIN EXCLUSIVE");
		db.exec(`CREATE TABLE IF NOT EXISTS lock_holder (
			id INTEGER PRIMARY KEY CHECK (id = 1),
			pid INTEGER NOT NULL,
			hostname TEXT NOT NULL,
			nonce TEXT NOT NULL,
			started_at TEXT NOT NULL
		)`);
		db.prepare("INSERT OR REPLACE INTO lock_holder VALUES (1, ?, ?, ?, ?)")
			.run(process.pid, hostname(), nonce, new Date().toISOString());
		db.exec("COMMIT");
	} catch (err) {
		try { db.close(); } catch { /* 已关闭 */ }
		const msg = String((err as Error)?.message ?? err);
		if (/locked|busy/i.test(msg)) {
			throw new KernelLockError("held", `${context}由其他活实例持有（内核级独占锁，持有进程死亡即自动释放，无需人工解锁），拒绝启动（固定类别）`);
		}
		if (/not a database|malformed|encrypted/i.test(msg)) {
			throw new KernelLockError("corrupt", `${context}锁文件不是有效的锁库（旧格式或损坏），拒绝启动（固定类别）；核对无活实例后人工删除该 .lock.sqlite 文件`);
		}
		throw new KernelLockError("unavailable", `${context}锁不可取得，拒绝启动（固定类别）：${msg.slice(0, 160)}`);
	}
	// 取锁成功：记录打开时的 inode。路径上 inode 变化 = 文件被外力删除后重建，
	// 本实例的锁还在旧 inode 上，但不再代表路径上的互斥 → stillHeld 返回 false。
	const ino = statSync(target).ino;
	const selfQuery = db.prepare("SELECT nonce FROM lock_holder WHERE id = 1");
	heldTargets.add(real);
	return {
		path: target,
		nonce,
		stillHeld(): boolean {
			try {
				if (!existsSync(target) || statSync(target).ino !== ino) return false;
				return (selfQuery.get() as { nonce?: string } | undefined)?.nonce === nonce;
			} catch {
				return false;
			}
		},
		release(): void {
			heldTargets.delete(real);
			try { db.close(); } catch { /* 幂等：已关闭 */ }
		},
	};
}
