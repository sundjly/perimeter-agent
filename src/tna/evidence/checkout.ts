/**
 * 把一次提交的「改动前」「改动后」各检出到独立的临时目录，任务工作区一个字节都不动。
 * 与执行端取快照的原则一致：另建一次性 git 目录，只借用对象库，读不到工作区里的 git 配置与钩子。
 */
import { execFile } from "node:child_process";
import { existsSync, lstatSync, mkdirSync, mkdtempSync, readdirSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import type { Box } from "../agents/sandbox.ts";

const GUARDS = [
	"-c", "commit.gpgsign=false", "-c", "core.hooksPath=/dev/null", "-c", "core.fsmonitor=false",
	"-c", "core.autocrlf=false", "-c", "core.quotepath=false", "-c", "advice.detachedHead=false",
];
const PREFIX = "tna-evidence-";

function alive(pid: number): boolean {
	try {
		process.kill(pid, 0);
		return true;
	} catch (err) {
		return (err as NodeJS.ErrnoException).code !== "ESRCH";
	}
}

/** 被强杀的进程会留下检出目录；名字带进程号，只删进程已经不在的 */
export function sweepCheckouts(root = tmpdir()): string[] {
	const swept: string[] = [];
	for (const name of readdirSync(root)) {
		const pid = Number(new RegExp(`^${PREFIX}(\\d+)-`).exec(name)?.[1]);
		if (!pid || alive(pid)) continue;
		try {
			rmSync(join(root, name), { recursive: true, force: true });
			swept.push(name);
		} catch {
			// 别的用户的目录删不掉就算了
		}
	}
	return swept;
}

export interface CheckoutSpec {
	workspace: string;
	/** 本地 source；没有时起点对象只能取自工作区 */
	source?: string;
	/** 起点是前一个子任务的成果时，起点对象所在的对象库 */
	relay?: string;
	/** 空字符串 = 起点是空仓库 */
	base: string;
	/** 审阅的是哪棵树；工作区此刻的内容对不上就不采 */
	tree: string;
	signal: AbortSignal;
}

export interface Checkout {
	dir: string;
	after: string;
	/** 开了沙箱时，这份检出里的命令都在它里面跑 */
	box?: Box;
	before(): Promise<string>;
	dispose(): void;
}

export async function checkout(spec: CheckoutSpec): Promise<Checkout> {
	const dir = mkdtempSync(join(tmpdir(), `${PREFIX}${process.pid}-`));
	const dispose = () => rmSync(dir, { recursive: true, force: true, maxRetries: 3 });
	const run = (args: string[], env: Record<string, string> = {}, cwd = dir): Promise<string> => new Promise((done, fail) => {
		execFile("git", [...GUARDS, ...args], {
			cwd, timeout: 120_000, maxBuffer: 4 * 1024 * 1024, signal: spec.signal,
			env: {
				PATH: process.env.PATH ?? "/usr/local/bin:/usr/bin:/bin", HOME: dir, LC_ALL: "C",
				GIT_CONFIG_NOSYSTEM: "1", GIT_CONFIG_GLOBAL: "/dev/null", GIT_TERMINAL_PROMPT: "0", ...env,
			},
		}, (err, stdout, stderr) => (err ? fail(new Error(`git ${args[0]} 失败：${stderr.trim().slice(-300)}`)) : done(stdout.trim())));
	});
	try {
		const workspace = resolve(spec.workspace);
		// 工作区本身被换成软链接时，会检出别处的文件
		if (!existsSync(workspace) || !lstatSync(workspace).isDirectory()) throw new Error("工作区目录不存在");
		const gitDir = join(dir, "repo.git");
		const bare = { GIT_DIR: gitDir };
		const init = (path: string) => run(["init", "--bare", "--quiet", "--template=", "-b", "main", path]);
		await init(gitDir);
		if (spec.source) {
			const objects = await run(["rev-parse", "--path-format=absolute", "--git-path", "objects"], {}, resolve(spec.source));
			writeFileSync(join(gitDir, "objects/info/alternates"), `${[objects, ...(spec.relay ? [spec.relay] : [])].join("\n")}\n`);
		} else if (spec.base) {
			// 经一次 fetch 让接收方重算对象 id：工作区的对象库 agent 改得动
			const seed = join(dir, "seed.git");
			await init(seed);
			writeFileSync(join(seed, "objects/info/alternates"), `${join(workspace, ".git/objects")}\n`);
			await run(["update-ref", "refs/heads/base", spec.base], { GIT_DIR: seed });
			await run(["fetch", "--quiet", "--no-tags", "--depth=1", "--", seed, "refs/heads/base"], bare);
			if (await run(["rev-parse", "FETCH_HEAD"], bare) !== spec.base) throw new Error("起点提交校验失败");
		}
		const place = async (name: string, load: (env: Record<string, string>) => Promise<void>): Promise<string> => {
			const target = join(dir, name);
			mkdirSync(target);
			const index = { ...bare, GIT_INDEX_FILE: join(dir, `${name}.index`) };
			await load(index);
			await run(["checkout-index", "--all", "--force"], { ...index, GIT_WORK_TREE: target }, target);
			return target;
		};
		const after = await place("after", async (index) => {
			const work = { ...index, GIT_WORK_TREE: workspace };
			if (spec.base) await run(["read-tree", spec.base], work, workspace);
			await run(["add", "-A"], work, workspace);
			if (await run(["write-tree"], work, workspace) !== spec.tree) throw new Error("工作区内容已经不是送审的那一份");
		});
		let before: Promise<string> | undefined;
		return {
			dir, after, dispose,
			before: () => before ??= place("before", async (index) => { if (spec.base) await run(["read-tree", spec.base], index); }),
		};
	} catch (err) {
		dispose();
		throw err;
	}
}
