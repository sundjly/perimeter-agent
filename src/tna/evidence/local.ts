/** 只属于这一份检出、不进提交的记录：放在 git 目录下的 tna/。写坏的行跳过，绝不让检查崩掉 */
import { execFileSync } from "node:child_process";
import { appendFileSync, existsSync, lstatSync, mkdirSync, readFileSync, realpathSync, renameSync, writeFileSync } from "node:fs";
import { dirname, resolve } from "node:path";

export function git(root: string, ...args: string[]): string | undefined {
	try {
		const env = Object.fromEntries(Object.entries(process.env).filter(([k]) => !k.startsWith("GIT_")));
		return execFileSync("git", ["-C", root, ...args], { encoding: "utf8", env, maxBuffer: 16 * 1024 * 1024, stdio: ["ignore", "pipe", "ignore"] }).trim();
	} catch {
		return undefined;
	}
}

/** 认一个检出是哪个仓库：各工作树共用的 git 目录，加归一化的 origin */
export interface Identity { commonDir: string; origin?: string }
export function identify(dir: string): Identity | undefined {
	const common = (at: string): string | undefined => {
		const found = git(at, "rev-parse", "--path-format=absolute", "--git-common-dir");
		return found === undefined ? undefined : realpathSync(found);
	};
	const commonDir = common(dir);
	if (commonDir === undefined) return undefined;
	const url = git(dir, "config", "--get", "remote.origin.url");
	if (!url) return { commonDir };
	// 本机路径的 origin 认它指向的仓库；网络地址去掉协议、账号、端口和 .git
	const remote = /^(?:(?!file:)[a-z][a-z0-9+.-]*:\/\/(?:[^/@]*@)?([^/:]+)(?::\d+)?\/|(?:[^/@]+@)?([^/:]{2,}):)(.+?)(?:\.git)?\/*$/i.exec(url);
	const origin = remote ? `${(remote[1] ?? remote[2])!.toLowerCase()}/${remote[3]!.replace(/^\/+/, "")}` : common(resolve(dir, url.replace(/^file:\/\//, "")));
	return { commonDir, ...(origin ? { origin } : {}) };
}

export function tnaDir(root: string): string {
	const dir = resolve(root, git(root, "rev-parse", "--git-path", "tna")!);
	mkdirSync(dir, { recursive: true, mode: 0o700 });
	return dir;
}

export function writeAtomic(path: string, text: string, mode = 0o600): void {
	mkdirSync(dirname(path), { recursive: true, mode: 0o700 });
	const temp = `${path}.${process.pid}.tmp`;
	writeFileSync(temp, text, { mode });
	renameSync(temp, path);
}

export function parseLines<T>(text: string): T[] {
	return text.split("\n").flatMap((line) => {
		try {
			const value = JSON.parse(line) as unknown;
			return value !== null && typeof value === "object" ? [value as T] : [];
		} catch {
			return [];
		}
	});
}
export function readLines<T>(path: string): T[] {
	try {
		return parseLines<T>(readFileSync(path, "utf8"));
	} catch {
		return [];
	}
}

/** 软链接会把这一行写到仓库之外 */
export function appendLine(path: string, value: unknown, mode = 0o600): void {
	mkdirSync(dirname(path), { recursive: true });
	if (existsSync(path) && !lstatSync(path).isFile()) throw new Error(`不是普通的文本文件：${path}`);
	const torn = existsSync(path) && !/(^|\n)$/.test(readFileSync(path, "utf8"));
	appendFileSync(path, `${torn ? "\n" : ""}${JSON.stringify(value)}\n`, { mode });
}
