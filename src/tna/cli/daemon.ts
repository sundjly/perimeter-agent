/** 后台的本机 TNA：起、停、看日志。谁在运行以 run.json 为准，发信号前核对进程身份，不会误伤后来复用同一个号的程序。 */
import { spawn } from "node:child_process";
import { closeSync, existsSync, openSync, readFileSync, renameSync, rmSync, statSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { processIdentity } from "../agents/proc.ts";
import type { Home } from "./home.ts";

export interface Running { pid: number; identity: string; url: string; version: string }
/** 由 `tna up` 拉起的那个进程带着它：不登记仓库、不开浏览器、日志里不写登录链接 */
export const BACKGROUND = "TNA_BACKGROUND";
const MAX_LOG = 10 * 1024 * 1024;

const runFile = (home: Home): string => join(home.dir, "run.json");
export const logFile = (home: Home): string => join(home.dir, "tna.log");

export function running(home: Home): Running | undefined {
	try {
		const run = JSON.parse(readFileSync(runFile(home), "utf8")) as Running;
		// 没有 ps 的系统核对不了身份，只看进程在不在；停的时候会拒绝动手
		if (!run.identity) return process.kill(run.pid, 0) ? run : undefined;
		return processIdentity(run.pid) === run.identity ? run : undefined;
	} catch {
		return undefined;
	}
}

/** 服务起来后登记；返回的函数在退出时收尾 */
export function announce(home: Home, url: string, version: string): () => void {
	const run: Running = { pid: process.pid, identity: processIdentity(process.pid) ?? "", url, version };
	const temp = `${runFile(home)}.${process.pid}`;
	writeFileSync(temp, JSON.stringify(run), { mode: 0o600 });
	renameSync(temp, runFile(home));
	return () => {
		if (running(home)?.pid === process.pid) rmSync(runFile(home), { force: true });
	};
}

export const logTail = (home: Home, lines: number): string => (existsSync(logFile(home)) ? readFileSync(logFile(home), "utf8").trimEnd().split("\n").slice(-lines).join("\n") : "");

const sleep = (ms: number) => new Promise((done) => setTimeout(done, ms));

/** 起不来就抛出日志末尾 */
export async function launch(home: Home, cli: string): Promise<Running> {
	// 只留最近一份，免得越长越大
	if (existsSync(logFile(home)) && statSync(logFile(home)).size > MAX_LOG) renameSync(logFile(home), `${logFile(home)}.1`);
	const log = openSync(logFile(home), "a", 0o600);
	const child = spawn(process.execPath, ["--disable-warning=ExperimentalWarning", cli, "start", "--no-open"], { cwd: home.dir, detached: true, stdio: ["ignore", log, log], env: { ...process.env, [BACKGROUND]: "1" } });
	closeSync(log);
	let exited = false;
	child.on("error", () => { exited = true; }).on("exit", () => { exited = true; });
	child.unref();
	for (let i = 0; i < 600; i++) {
		const run = running(home);
		if (run) return run;
		if (exited) break;
		await sleep(100);
	}
	if (!exited && child.pid) process.kill(child.pid);
	throw new Error(logTail(home, 5) || "没有输出");
}

export async function halt(home: Home): Promise<boolean> {
	const run = running(home);
	if (!run) return false;
	if (!run.identity) throw new Error(`这个系统上核对不了进程身份，请自己结束进程 ${run.pid}`);
	process.kill(run.pid, "SIGTERM");
	for (let i = 0; i < 200; i++) {
		if (processIdentity(run.pid) !== run.identity) return true;
		await sleep(100);
	}
	throw new Error(`进程 ${run.pid} 在 20 秒内没有停下`);
}
