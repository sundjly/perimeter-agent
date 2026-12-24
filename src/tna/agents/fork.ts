/** 工作区的一次性副本：连装好的依赖一起拷，反证才和刚才的检查在同一个环境里 */
import { execFile } from "node:child_process";
import { constants, lstatSync, mkdirSync, mkdtempSync, readdirSync, realpathSync, rmSync } from "node:fs";
import { lstat, open, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join, sep } from "node:path";
import type { Fork } from "../evidence/counter.ts";
import type { ExecResult } from "../orchestrator/ports.ts";
import { runShell, TIMEOUT_CODE } from "./proc.ts";
import type { Box } from "./sandbox.ts";

const PREFIX = "tna-counter-";
const COPY_MS = 2 * 60_000;
const MAX_FILE = 2 * 1024 * 1024;

const alive = (pid: number): boolean => {
	try {
		process.kill(pid, 0);
		return true;
	} catch (err) {
		return (err as NodeJS.ErrnoException).code !== "ESRCH";
	}
};

/** 被强杀的进程会留下副本；名字带进程号，只删进程已经不在的。返回删掉的目录名 */
export function sweepForks(root = tmpdir()): string[] {
	return readdirSync(root).filter((name) => {
		const pid = Number(new RegExp(`^${PREFIX}(\\d+)-`).exec(name)?.[1]);
		if (!pid || alive(pid)) return false;
		try {
			rmSync(join(root, name), { recursive: true, force: true });
			return true;
		} catch {
			return false;
		}
	});
}

/** 有写时复制就用，几个 GB 的依赖也是瞬间的事 */
function copy(from: string, to: string, signal: AbortSignal): Promise<void> {
	const attempt = (args: string[]) => new Promise<void>((done, fail) => {
		execFile("cp", [...args, from, to], { timeout: COPY_MS, signal }, (err, _out, stderr) => (err ? fail(new Error(`拷贝工作区失败：${stderr.trim().slice(-200) || err.message}`)) : done()));
	});
	if (process.platform === "linux") return attempt(["-a", "--reflink=auto"]);
	return attempt(["-cRp"]).catch(() => {
		signal.throwIfAborted();
		rmSync(to, { recursive: true, force: true });
		return attempt(["-Rp"]);
	});
}

export async function openFork(workspace: string, signal: AbortSignal, openBox?: (dir: string, name: string) => Promise<Box | undefined>, env?: NodeJS.ProcessEnv): Promise<Fork> {
	if (!lstatSync(workspace).isDirectory()) throw new Error("工作区目录不存在");
	const parent = mkdtempSync(join(realpathSync(tmpdir()), `${PREFIX}${process.pid}-`));
	const remove = () => rmSync(parent, { recursive: true, force: true, maxRetries: 3 });
	const root = join(parent, "work");
	let box: Box | undefined;
	try {
		await copy(workspace, root, signal);
		box = await openBox?.(root, parent.slice(parent.lastIndexOf(sep) + 1));
	} catch (err) {
		remove();
		throw err;
	}
	/** agent 可以把目录换成软链接：只认真的落在副本里的路径 */
	const place = async (path: string, create: boolean): Promise<string | undefined> => {
		if (path.includes("\0") || path.startsWith("/") || path.split("/").some((s) => s === "" || s === "." || s === ".." || s === ".git")) throw new Error(`路径不合法：${path}`);
		let folder = root;
		for (const part of path.split("/").slice(0, -1)) {
			folder = join(folder, part);
			const info = await lstat(folder).catch(() => undefined);
			if (!info) {
				if (!create) return undefined;
				mkdirSync(folder);
			} else if (!info.isDirectory()) throw new Error(`路径经过软链接：${path}`);
		}
		return join(root, path);
	};
	/** 删掉再放回来，执行位不能丢 */
	const modes = new Map<string, number>();
	/** Python 之类的编译缓存只看「秒级修改时间 + 大小」：同一秒里改坏又放回，会拿旧的来跑。每次写都换一个更晚的时间 */
	let tick = Math.floor(Date.now() / 1000);
	return {
		sandboxed: box !== undefined,
		read: async (path) => {
			try {
				const file = await place(path, false);
				const info = file && await lstat(file).catch(() => undefined);
				if (!file || !info) return null;
				if (!info.isFile()) return undefined;
				const handle = await open(file, constants.O_RDONLY | constants.O_NOFOLLOW);
				try {
					if ((await handle.stat()).size > MAX_FILE) return undefined;
					const bytes = await handle.readFile();
					const text = bytes.toString("utf8");
					return Buffer.from(text, "utf8").equals(bytes) ? text : undefined;
				} finally {
					await handle.close();
				}
			} catch {
				return undefined;
			}
		},
		write: async (path, text) => {
			const file = await place(path, text !== null);
			if (!file) return;
			const now = await lstat(file).catch(() => undefined);
			if (now) modes.set(path, now.mode & 0o777);
			// 先删再建：硬链接、软链接的另一头不能跟着变
			await rm(file, { force: true });
			if (text === null) return;
			const handle = await open(file, constants.O_WRONLY | constants.O_CREAT | constants.O_EXCL, modes.get(path) ?? 0o644);
			try {
				await handle.writeFile(text);
				tick = Math.max(tick + 1, Math.floor(Date.now() / 1000));
				await handle.utimes(tick, tick);
			} finally {
				await handle.close();
			}
		},
		exec: async (command, timeoutMs): Promise<ExecResult> => {
			const r = await runShell(command, root, timeoutMs, { box, signal, ...(env ? { env } : {}) });
			return { ...r, timedOut: r.code === TIMEOUT_CODE };
		},
		close: async () => {
			try {
				await box?.remove();
			} finally {
				remove();
			}
		},
	};
}
