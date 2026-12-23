/**
 * 起一条 shell 命令并保证能收干净。跑的是任务分支上的代码：没开沙箱时与判据命令同样没有隔离，
 * 而它会常驻（开发服务器），所以要连它 setsid 出去的后代也一起收掉。
 */
import { type ChildProcess, spawn } from "node:child_process";
import { randomBytes } from "node:crypto";
import { readdirSync, readFileSync } from "node:fs";
import { AGENT_MARK } from "../agents/proc.ts";
import type { Box } from "../agents/sandbox.ts";

const KEEP = ["PATH", "HOME", "LANG", "LC_ALL", "TMPDIR", "TZ"];
const MARK = "TNA_EVIDENCE_PROC";
const TAIL = 64 * 1024;
const GRACE_MS = 1500;

export interface Proc {
	readonly exited: Promise<number>;
	running(): boolean;
	tail(): string;
	/** 返回时整组进程都已经收到 SIGKILL */
	stop(): Promise<void>;
}

function signal(pid: number, sig: NodeJS.Signals): void {
	try {
		process.kill(pid, sig);
	} catch {
		// 已经不在了
	}
}

/** 脱离了进程组的后代只能靠继承下来的环境变量认；没有 /proc 的系统上做不到 */
function strays(mark: string): number[] {
	let names: string[];
	try {
		names = readdirSync("/proc");
	} catch {
		return [];
	}
	return names.filter((n) => /^\d+$/.test(n)).map(Number).filter((pid) => {
		if (pid === process.pid) return false;
		try {
			return readFileSync(`/proc/${pid}/environ`, "latin1").includes(`${MARK}=${mark}\0`);
		} catch {
			return false;
		}
	});
}

const live = new Set<ChildProcess>();
let hooked = false;
/** 本进程正常退出时不留下孤儿；被 SIGKILL 就只能靠下次启动清目录 */
function reapOnExit(): void {
	if (hooked) return;
	hooked = true;
	process.on("exit", () => {
		for (const child of live) if (child.pid) signal(-child.pid, "SIGKILL");
	});
}

export function startProcess(command: string, cwd: string, env: Record<string, string> = {}, box?: Box): Proc {
	reapOnExit();
	const mark = randomBytes(12).toString("hex");
	const base = Object.fromEntries(KEEP.flatMap((k) => (process.env[k] === undefined ? [] : [[k, process.env[k]!]])));
	const start = box ? box.launch("sh", ["-c", command], { cwd, env: { ...env, [AGENT_MARK]: "1" } }) : { command: "/bin/sh", args: ["-c", command], env: { ...base, ...env, [AGENT_MARK]: "1" } };
	const child = spawn(start.command, start.args, { cwd, env: { ...start.env, [MARK]: mark }, detached: true, stdio: ["ignore", "pipe", "pipe"] });
	live.add(child);
	let output = "";
	const keep = (d: Buffer) => { output = (output + d.toString("utf8")).slice(-TAIL); };
	child.stdout.on("data", keep);
	child.stderr.on("data", keep);
	let done = false;
	const exited = new Promise<number>((resolve) => {
		const finish = (code: number) => {
			done = true;
			resolve(code);
		};
		child.on("error", (err) => {
			keep(Buffer.from(String(err)));
			finish(1);
		});
		// 后代占着管道时 close 不会来：以 shell 自己退出为准
		child.on("exit", (code) => finish(code ?? 1));
	});
	let stopping: Promise<void> | undefined;
	return {
		exited,
		running: () => !done,
		tail: () => output,
		stop: () => stopping ??= (async () => {
			const { pid } = child;
			if (pid) {
				signal(-pid, "SIGTERM");
				let timer: NodeJS.Timeout | undefined;
				await Promise.race([exited, new Promise<void>((r) => { timer = setTimeout(r, GRACE_MS); })]);
				clearTimeout(timer);
				signal(-pid, "SIGKILL");
				// 扫描的空档里还可能再生出新的，扫到没有为止
				for (let round = 0, left = strays(mark); left.length > 0 && round < 10; round++, left = strays(mark)) for (const stray of left) signal(stray, "SIGKILL");
			}
			await box?.stop();
			child.stdout.destroy();
			child.stderr.destroy();
			live.delete(child);
		})(),
	};
}

export interface CommandResult { code: number; output: string; timedOut: boolean }

export async function runCommand(command: string, cwd: string, options: { timeoutMs: number; signal: AbortSignal; env?: Record<string, string>; box?: Box | undefined }): Promise<CommandResult> {
	options.signal.throwIfAborted();
	const proc = startProcess(command, cwd, options.env, options.box);
	let timedOut = false;
	let timer: NodeJS.Timeout | undefined;
	const abort = () => void proc.stop();
	options.signal.addEventListener("abort", abort, { once: true });
	timer = setTimeout(() => {
		timedOut = true;
		void proc.stop();
	}, options.timeoutMs);
	try {
		const code = await proc.exited;
		// 命令结束后管道里可能还有没读完的输出
		await new Promise((r) => setTimeout(r, 20));
		return { code: timedOut ? 124 : code, output: proc.tail(), timedOut };
	} finally {
		clearTimeout(timer);
		options.signal.removeEventListener("abort", abort);
		await proc.stop();
		options.signal.throwIfAborted();
	}
}
