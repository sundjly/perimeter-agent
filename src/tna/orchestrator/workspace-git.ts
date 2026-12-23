/**
 * 任务工作区：clone、会话记录、快照、提交与推送。执行端（网关或本机编码 agent）共用，
 * 不认识任何 agent 协议，也不依赖网关运行时。
 */
import { execFile } from "node:child_process";
import { closeSync, existsSync, fstatSync, lstatSync, mkdirSync, mkdtempSync, openSync, readdirSync, readFileSync, readSync, renameSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { basename, dirname, join, resolve } from "node:path";
import { TnaError } from "../db.ts";
import type { RunSpec, WorkBase, WorkspaceDiff } from "./ports.ts";

export interface WorkspaceConfig {
	workspaceRoot: string;
	repos: Record<string, { source?: string }>;
	/** 没有本地 source 的仓库，git 要在执行环境里跑 */
	backend: { kind: string; exec?(ref: string, workspace: string, command: string, timeoutMs?: number): Promise<GitResult> };
	maxDiffBytes?: number;
}

export const ID = /^[A-Za-z0-9_-]{1,64}$/;
export const GIT_TIMEOUT_MS = 120_000;
const DEFAULT_DIFF_BYTES = 1024 * 1024;
const MAX_FILES = 5000;
const NO_RELAY = "没有本地路径的仓库不能让子任务接力";

/** 工作区或会话没了：同一个 sessionRef 怎么重试都不行 */
export class SessionGone extends TnaError {
	constructor(message: string) {
		super("unavailable", message);
	}
}

// ───────────────────────────── 本地记录 ─────────────────────────

export interface SessionRecord {
	tenantId: string;
	taskId: string;
	repo: string;
	/** undefined = 还没记录；null = 起点是空仓库 */
	base?: string | null;
	/** 起点是前一个子任务的成果：它内容的树 id。起点提交放在自己的对象库里，不碰用户的仓库 */
	stack?: string;
	/** 正在换起点：新内容已经备好在这个目录，崩溃后接着换 */
	moving?: { dir: string; tree: string; base: string | null; stack?: string };
	originUrl?: string;
	/** 网关里已经建过这个会话 */
	opened?: boolean;
	released?: boolean;
}

export class Store {
	#dir: string;
	constructor(dir: string) {
		this.#dir = dir;
	}
	read<T>(kind: string, id: string): T | undefined {
		const file = join(this.#dir, kind, `${id}.json`);
		return existsSync(file) ? JSON.parse(readFileSync(file, "utf8")) as T : undefined;
	}
	write(kind: string, id: string, value: unknown): void {
		const dir = join(this.#dir, kind);
		mkdirSync(dir, { recursive: true, mode: 0o700 });
		const file = join(dir, `${id}.json`);
		writeFileSync(`${file}.tmp`, JSON.stringify(value), { mode: 0o600 });
		renameSync(`${file}.tmp`, file);
	}
}

// ───────────────────────────── git ─────────────────────────────

/** 所有 git 调用都压掉宿主上常见的配置陷阱（签名、协商、钩子、fsmonitor） */
const GIT_GUARDS = [
	"-c", "commit.gpgsign=false", "-c", "push.gpgsign=false", "-c", "push.negotiate=false",
	"-c", "core.hooksPath=/dev/null", "-c", "core.fsmonitor=false", "-c", "core.autocrlf=false", "-c", "core.quotepath=false",
];

export interface GitResult { code: number; stdout: string; stderr: string }

/** 在某处跑 git：宿主机（有本地 source）或执行环境内（网关自己 clone 的工作区） */
interface GitShell {
	/** 本次操作专用的临时目录 */
	dir: string;
	worktree: string;
	run(args: string[], env?: Record<string, string>, credentials?: boolean): Promise<GitResult>;
	writeAlternates(file: string, objects: string): Promise<void>;
	readCapped(file: string, maxBytes: number): Promise<{ text: string; truncated: boolean }>;
	dispose(): Promise<void>;
}

export function hostGit(args: string[], cwd: string, home: string, env: Record<string, string> = {}): Promise<GitResult> {
	return new Promise((done) => {
		execFile("git", [...GIT_GUARDS, ...args], {
			cwd,
			timeout: GIT_TIMEOUT_MS,
			maxBuffer: 4 * 1024 * 1024,
			env: {
				PATH: process.env.PATH ?? "/usr/local/bin:/usr/bin:/bin",
				HOME: home, LC_ALL: "C", GIT_CONFIG_NOSYSTEM: "1", GIT_CONFIG_GLOBAL: "/dev/null", GIT_TERMINAL_PROMPT: "0",
				...env,
			},
		}, (err, stdout, stderr) => done({ code: err ? (typeof err.code === "number" ? err.code : 1) : 0, stdout, stderr }));
	});
}

function readHead(file: string, maxBytes: number): { text: string; truncated: boolean } {
	const fd = openSync(file, "r");
	try {
		const size = fstatSync(fd).size;
		const buf = Buffer.alloc(Math.min(size, maxBytes));
		readSync(fd, buf, 0, buf.length, 0);
		return { text: buf.toString("utf8"), truncated: size > maxBytes };
	} finally {
		closeSync(fd);
	}
}

const GIT_TEMP = "tna-git-";
let swept = false;

export function alive(pid: number): boolean {
	try {
		process.kill(pid, 0);
		return true;
	} catch (err) {
		return (err as NodeJS.ErrnoException).code !== "ESRCH";
	}
}

/** 进程被杀会留下临时目录。名字带进程号：只删进程已经不在的，同机的其他实例不受影响 */
export function sweepGitTemps(root = tmpdir()): void {
	for (const name of readdirSync(root)) {
		const pid = Number(/^tna-git-(\d+)-/.exec(name)?.[1]);
		if (!pid || alive(pid)) continue;
		try {
			rmSync(join(root, name), { recursive: true, force: true });
		} catch {
			// 别的用户的目录删不掉就算了
		}
	}
}

export function sweepOnce(): void {
	if (swept) return;
	swept = true;
	sweepGitTemps();
}

export function gitTemp(): string {
	sweepOnce();
	return mkdtempSync(join(tmpdir(), `${GIT_TEMP}${process.pid}-`));
}

function hostShell(worktree: string): GitShell {
	const dir = gitTemp();
	return {
		dir,
		worktree,
		run: (args, env) => hostGit(args, dir, dir, env),
		writeAlternates: async (file, objects) => writeFileSync(file, `${objects}\n`),
		readCapped: async (file, max) => readHead(file, max),
		dispose: async () => rmSync(dir, { recursive: true, force: true }),
	};
}

const quote = (s: string): string => `'${s.replaceAll("'", `'\\''`)}'`;

async function sandboxShell(backend: WorkspaceConfig["backend"], ref: string, workspace: string, homeConfig: string): Promise<GitShell> {
	if (!backend.exec) throw new TnaError("unavailable", `执行后端 ${backend.kind} 不支持 exec`);
	const sh = async (script: string): Promise<GitResult> => backend.exec!(ref, workspace, script, GIT_TIMEOUT_MS);
	const setup = await sh("mktemp -d && pwd -P");
	const [dir, worktree] = setup.stdout.trim().split("\n");
	if (setup.code !== 0 || !dir || !worktree) throw new TnaError("unavailable", "执行环境里建不出临时目录");
	const q = (args: string[]) => args.map(quote).join(" ");
	return {
		dir,
		worktree,
		run: (args, env = {}, credentials = false) => {
			const vars = Object.entries({ GIT_TERMINAL_PROMPT: "0", LC_ALL: "C", ...env }).map(([k, v]) => `${k}=${quote(v)}`).join(" ");
			const git = `git ${q([...GIT_GUARDS, ...args])}`;
			// 推送与 ls-remote 要用沙箱里的凭据配置；其余操作不读任何用户配置
			return sh(credentials
				? `c=${quote(homeConfig)}; if [ -f "$c" ]; then export GIT_CONFIG_GLOBAL="$c"; fi; ${vars} ${git}`
				: `env -i PATH="$PATH" HOME=${quote(dir)} GIT_CONFIG_NOSYSTEM=1 GIT_CONFIG_GLOBAL=/dev/null ${vars} ${git}`);
		},
		writeAlternates: async (file, objects) => {
			if ((await sh(`printf '%s\\n' ${quote(objects)} > ${quote(file)}`)).code !== 0) throw new TnaError("unavailable", "写 alternates 失败");
		},
		readCapped: async (file, maxBytes) => {
			// 执行后端对输出有 8 MiB 的静默上限，必须在它之前自己截并打标记
			const max = Math.min(maxBytes, 4 * 1024 * 1024);
			const r = await sh(`head -c ${max + 1} ${quote(file)}`);
			if (r.code !== 0) throw new TnaError("unavailable", "读取 diff 失败");
			const buf = Buffer.from(r.stdout, "utf8");
			return buf.length > max ? { text: buf.subarray(0, max).toString("utf8"), truncated: true } : { text: r.stdout, truncated: false };
		},
		dispose: async () => void await sh(`rm -rf ${quote(dir)}`),
	};
}

export interface Snapshot {
	diff: WorkspaceDiff;
	/** 把快照内容做成起点之上的单个提交（agent 的中间提交不外发：没审过）。onto = 换成这个父提交，内容必须与起点相同 */
	commit(message: string, date: number, onto?: string): Promise<string>;
	/** 把一个提交连同它需要的对象放进 dir 这个新的裸仓库（refs/tna/base） */
	export(commit: string, dir: string): Promise<void>;
	push(commit: string, branch: string): Promise<void>;
	/** 远端分支当前内容的树 id */
	remoteTree(branch: string): Promise<string>;
	/** 把这些文件恢复成起点的样子（起点没有的就删掉）；只改工作区，不影响已经算好的 diff */
	restore(files: readonly string[]): Promise<void>;
}

/**
 * 工作区的快照、提交与推送。关键做法：另建一个一次性 git 目录，只借用对象库，
 * 工作区里的 .git/config、钩子、textconv、filter、fsmonitor 一概读不到。
 */
export class WorkspaceGit {
	#config: WorkspaceConfig;
	#store: Store;
	#stateDir: string;

	constructor(config: WorkspaceConfig, stateDir: string) {
		this.#config = config;
		this.#store = new Store(stateDir);
		this.#stateDir = stateDir;
	}

	/** 起点是前一个子任务的成果时，起点提交所在的对象库 */
	relayObjects(ref: string): string | undefined {
		const record = ID.test(ref) ? this.#store.read<SessionRecord>("sessions", ref) : undefined;
		return record?.stack ? join(this.#relay(ref, record.stack), "objects") : undefined;
	}

	#relay(ref: string, stack: string): string {
		return resolve(this.#stateDir, "relay", ref, `${stack}.git`);
	}

	/** 只有本机有 source 的仓库才能接力：起点对象要取自 agent 碰不到的地方 */
	relays(repo: string): boolean {
		return this.#source(repo) !== undefined;
	}

	/** 工作区释放之后，起点也用不着了 */
	forget(ref: string): void {
		if (ID.test(ref)) rmSync(resolve(this.#stateDir, "relay", ref), { recursive: true, force: true });
	}

	session(ref: string): SessionRecord {
		const record = ID.test(ref) ? this.#store.read<SessionRecord>("sessions", ref) : undefined;
		if (!record) throw new TnaError("not_found", "没有这个工作区");
		if (record.released) throw new TnaError("conflict", "工作区已释放");
		return record;
	}

	#source(repo: string): string | undefined {
		const source = this.#config.repos[repo]?.source;
		return source === undefined ? undefined : resolve(source);
	}

	async #shell(ref: string, repo: string): Promise<GitShell> {
		const workspace = join(this.#config.workspaceRoot, ref);
		if (!this.#source(repo)) return sandboxShell(this.#config.backend, ref, workspace, join(this.#config.workspaceRoot, ".homes", ref, ".gitconfig"));
		// 工作区本身被换成软链接时，快照会读到别处的文件
		if (!existsSync(workspace) || !lstatSync(workspace).isDirectory()) throw new TnaError("not_found", "工作区目录不存在");
		return hostShell(resolve(workspace));
	}

	/** 交付尝试记录：推送之前落盘，工作区之后没了也能对账 */
	delivery(taskId: string): { key: string; commit: string } | undefined {
		return this.#store.read("deliveries", taskId);
	}

	saveDelivery(taskId: string, value: { key: string; commit: string }): void {
		this.#store.write("deliveries", taskId, value);
	}

	/** 远端分支当前指向；不依赖工作区（有本地 source 时） */
	async remoteHead(ref: string, branch: string): Promise<string | undefined> {
		const record = this.session(ref);
		const source = this.#source(record.repo);
		const dest = source ?? record.originUrl;
		if (!dest) throw new TnaError("unavailable", "仓库没有可推送的远端");
		const shell = source ? hostShell(source) : await this.#shell(ref, record.repo);
		try {
			const r = await shell.run(["ls-remote", "--", dest, branch], {}, true);
			if (r.code !== 0) throw new TnaError("unavailable", "查询远端分支失败");
			return r.stdout.split("\n").map((line) => line.split("\t")).find(([, name]) => name === branch)?.[0];
		} finally {
			await shell.dispose();
		}
	}

	async withSnapshot<T>(ref: string, use: (snapshot: Snapshot) => Promise<T>): Promise<T> {
		const record = this.session(ref);
		const base = record.base;
		if (base === undefined) throw new TnaError("unavailable", "这个工作区没有记录起点提交");
		const source = this.#source(record.repo);
		const shell = await this.#shell(ref, record.repo);
		try {
			const gitDir = `${shell.dir}/repo.git`;
			const bare = { GIT_DIR: gitDir };
			const work = { GIT_DIR: gitDir, GIT_WORK_TREE: shell.worktree, GIT_INDEX_FILE: `${shell.dir}/index` };
			const git = async (args: string[], env: Record<string, string>): Promise<string> => {
				const r = await shell.run(args, env);
				if (r.code !== 0) throw new TnaError("unavailable", `git ${args[0]} 失败：${r.stderr.trim().slice(-300)}`);
				return r.stdout.trim();
			};
			const init = (dir: string) => git(["init", "--bare", "--quiet", "--template=", "-b", "main", dir], {});
			await init(gitDir);
			let objects = "";
			// 有 source 时起点对象取自 source 而不是工作区：工作区的对象库 agent 改得动
			if (source) {
				const found = await hostGit(["rev-parse", "--path-format=absolute", "--git-path", "objects"], source, shell.dir);
				if (found.code !== 0) throw new TnaError("unavailable", "读不到 source 仓库的对象库");
				objects = found.stdout.trim();
				const relay = this.relayObjects(ref);
				await shell.writeAlternates(`${gitDir}/objects/info/alternates`, [objects, ...(relay ? [relay] : [])].join("\n"));
			} else if (base) {
				// 没有 source 只能取自工作区：经一次 fetch 让接收方按内容重算每个对象的 id，
				// 被掉包的对象会让起点缺对象而失败。之后只用这份拷贝，不再借用工作区对象库
				const seed = `${shell.dir}/seed.git`;
				await init(seed);
				await shell.writeAlternates(`${seed}/objects/info/alternates`, `${shell.worktree}/.git/objects`);
				await git(["update-ref", "refs/heads/base", base], { GIT_DIR: seed });
				await git(["fetch", "--quiet", "--no-tags", "--depth=1", "--", seed, "refs/heads/base"], bare);
				if (await git(["rev-parse", "FETCH_HEAD"], bare) !== base) throw new TnaError("unavailable", "起点提交校验失败");
			}
			// 先装入起点：被 .gitignore 匹配的已跟踪文件才不会表现为删除
			if (base) await git(["read-tree", base], work);
			await git(["add", "-A"], work);
			const tree = await git(["write-tree"], work);
			const from = base ?? await git(["hash-object", "-t", "tree", "/dev/null"], bare);
			const max = this.#config.maxDiffBytes ?? DEFAULT_DIFF_BYTES;
			const output = async (name: string, flags: string[]) => {
				await git(["diff-tree", "-r", "--no-renames", "--no-ext-diff", "--no-textconv", "--no-color", ...flags, `--output=${shell.dir}/${name}`, from, tree], bare);
				return shell.readCapped(`${shell.dir}/${name}`, max);
			};
			const patch = await output("diff", ["-p"]);
			const names = await output("names", ["--name-only", "-z"]);
			const files = names.text.split("\0").filter(Boolean);
			if (names.truncated) files.pop();
			const head = await shell.run(["--git-dir", `${shell.worktree}/.git`, "rev-parse", "-q", "--verify", "HEAD"]);
			return await use({
				diff: {
					text: patch.text,
					files: files.slice(0, MAX_FILES),
					baseCommit: base ?? "",
					headCommit: head.code === 0 ? head.stdout.trim() : "",
					tree,
					truncated: patch.truncated || names.truncated || files.length > MAX_FILES,
				},
				commit: async (message, date, onto) => {
					const when = `${Math.floor(date / 1000)} +0000`;
					if (onto !== undefined && await git(["rev-parse", "--verify", "--quiet", `${onto}^{tree}`], bare) !== await git(["rev-parse", `${base}^{tree}`], bare)) {
						throw new TnaError("conflict", "前一个子任务交付的内容与本任务的起点不一致，拒绝交付");
					}
					const parent = onto ?? base;
					return git(["commit-tree", tree, ...(parent ? ["-p", parent] : []), "-m", message], {
						...bare,
						GIT_AUTHOR_NAME: "TNA", GIT_AUTHOR_EMAIL: "tna@localhost", GIT_AUTHOR_DATE: when,
						GIT_COMMITTER_NAME: "TNA", GIT_COMMITTER_EMAIL: "tna@localhost", GIT_COMMITTER_DATE: when,
					});
				},
				export: async (commit, dir) => {
					if (!objects) throw new TnaError("unavailable", NO_RELAY);
					rmSync(dir, { recursive: true, force: true });
					mkdirSync(dirname(dir), { recursive: true, mode: 0o700 });
					await init(dir);
					await shell.writeAlternates(join(dir, "objects/info/alternates"), objects);
					await git(["update-ref", "refs/tna/base", commit], bare);
					await git(["-c", "gc.auto=0", "fetch", "--quiet", "--no-tags", "--", gitDir, "+refs/tna/base:refs/tna/base"], { GIT_DIR: dir });
				},
				push: async (commit, branch) => {
					const dest = source ?? record.originUrl;
					if (!dest) throw new TnaError("unavailable", "仓库没有可推送的远端");
					// 不带 --force：分支被别人动过就让它失败
					const r = await shell.run(["push", "--no-verify", "--porcelain", "--", dest, `${commit}:${branch}`], bare, true);
					if (r.code !== 0) throw new TnaError("unavailable", "推送被拒绝或失败");
				},
				restore: async (files) => {
					const index = { ...work, GIT_INDEX_FILE: `${shell.dir}/restore-index` };
					const known = new Set<string>();
					if (base) {
						await git(["read-tree", base], index);
						const listed = await git(["ls-files", "-z", "--", ...files.map((f) => `:(literal)${f}`)], index);
						for (const name of listed.split("\0")) if (name) known.add(name);
						// checkout-index 自己会拆掉路径中间的软链接，不会写到工作区外
						if (known.size) await git(["checkout-index", "--force", "--quiet", "--", ...known], index);
					}
					const added = files.filter((f) => !known.has(f));
					if (added.length) await git(["clean", "--force", "--quiet", "-d", "-x", "--", ...added.map((f) => `:(literal)${f}`)], index);
				},
				remoteTree: async (branch) => {
					const dest = source ?? record.originUrl;
					if (!dest) throw new TnaError("unavailable", "仓库没有可推送的远端");
					// 取进一个不借用任何对象库的空仓库：工作区里伪造的同名对象骗不到它
					const probe = { GIT_DIR: `${shell.dir}/probe.git` };
					await git(["init", "--bare", "--quiet", "--template=", "-b", "main", probe.GIT_DIR], {});
					const r = await shell.run(["fetch", "--quiet", "--no-tags", "--depth=1", "--", dest, branch], probe, true);
					if (r.code !== 0) throw new TnaError("unavailable", "读取远端分支失败");
					return git(["rev-parse", "FETCH_HEAD^{tree}"], probe);
				},
			});
		} finally {
			await shell.dispose();
		}
	}

	/** 建立（或核对）会话记录；有本地 source 时在首次连接前把工作区 clone 好 */
	async prepare(spec: RunSpec): Promise<SessionRecord> {
		const repo = this.#config.repos[spec.repo];
		if (!repo) throw new TnaError("invalid_input", `未配置的仓库：${spec.repo}`);
		const existing = this.#store.read<SessionRecord>("sessions", spec.sessionRef);
		if (existing) {
			if (existing.released) throw new SessionGone("工作区已释放，sessionRef 不可再用");
			if (existing.tenantId !== spec.tenantId || existing.taskId !== spec.taskId || existing.repo !== spec.repo) {
				throw new TnaError("forbidden", "sessionRef 属于另一个任务");
			}
		}
		const record: SessionRecord = existing ?? { tenantId: spec.tenantId, taskId: spec.taskId, repo: spec.repo };
		const workspace = join(this.#config.workspaceRoot, spec.sessionRef);
		if (!repo.source) {
			if (!existing) this.#store.write("sessions", spec.sessionRef, record);
			return record;
		}
		// 换到一半就崩了：.git 可能正好缺着，先换完
		if (existing?.moving) await this.#swap(spec.sessionRef, existing);
		if (existing && existsSync(join(workspace, ".git"))) {
			if (spec.base === undefined) return existing;
			await this.rebase(spec.sessionRef, spec.base);
			return this.session(spec.sessionRef);
		}
		if (existing?.opened) throw new SessionGone("工作区丢失");
		await this.#clone(spec, resolve(repo.source), workspace, record);
		return record;
	}

	/** clone 到临时目录再改名：半途中断不会留下看起来可用的工作区 */
	async #clone(spec: RunSpec, source: string, workspace: string, record: SessionRecord): Promise<void> {
		const root = this.#config.workspaceRoot;
		const prefix = `.tna-clone-${spec.sessionRef}.`;
		for (const name of readdirSync(root)) if (name.startsWith(prefix)) rmSync(join(root, name), { recursive: true, force: true });
		const temp = mkdtempSync(join(root, prefix));
		const home = gitTemp();
		try {
			const git = async (args: string[], cwd: string): Promise<GitResult> => hostGit(args, cwd, home);
			await this.#seed(spec.sessionRef, source, temp, home, spec.base ?? null);
			if (spec.base) record.stack = spec.base.tree;
			if (spec.baseRef !== undefined) {
				const found = await git(["rev-parse", "--verify", "--quiet", "--end-of-options", `${spec.baseRef}^{commit}`], temp);
				const remote = found.code === 0 ? found : await git(["rev-parse", "--verify", "--quiet", "--end-of-options", `origin/${spec.baseRef}^{commit}`], temp);
				if (remote.code !== 0 || (await git(["checkout", "--quiet", "--detach", remote.stdout.trim()], temp)).code !== 0) {
					throw new TnaError("invalid_input", "baseRef 在仓库里不存在");
				}
			}
			const head = await git(["rev-parse", "-q", "--verify", "HEAD"], temp);
			record.base = head.code === 0 ? head.stdout.trim() : null;
			record.originUrl = source;
			// 起点先落盘再改名：有工作区就一定有起点
			this.#store.write("sessions", spec.sessionRef, record);
			renameSync(temp, workspace);
		} finally {
			rmSync(temp, { recursive: true, force: true });
			rmSync(home, { recursive: true, force: true });
		}
	}

	/** 在 temp 里备好一份停在起点上的 clone，返回起点提交（空仓库返回 null） */
	async #seed(ref: string, source: string, temp: string, home: string, base: WorkBase | null): Promise<string | null> {
		const must = async (args: string[], what: (stderr: string) => string): Promise<void> => {
			const r = await hostGit(args, temp, home);
			if (r.code !== 0) throw new TnaError("unavailable", what(r.stderr.trim().slice(-300)));
		};
		await must(["clone", "--quiet", "--no-hardlinks", "--template=", "--", source, temp], (e) => `clone 失败：${e}`);
		if (base) {
			const relay = this.#relay(ref, base.tree);
			await this.withSnapshot(base.sessionRef, async (before) => {
				if (before.diff.tree !== base.tree) throw new TnaError("conflict", "前一个子任务的内容在送审之后又变了，等它重新送审");
				await before.export(await before.commit(base.message, base.date), relay);
			});
			await must(["fetch", "--quiet", "--no-tags", "--", relay, "+refs/tna/base:refs/tna/base"], (e) => `取前一个子任务的成果失败：${e}`);
			await must(["reset", "--quiet", "--hard", "refs/tna/base"], (e) => `换到前一个子任务的成果失败：${e}`);
		}
		const head = await hostGit(["rev-parse", "-q", "--verify", "HEAD"], temp, home);
		return head.code === 0 ? head.stdout.trim() : null;
	}

	/**
	 * 前一个子任务返工之后，把工作区里已有的改动搬到它的新成果上，返回有冲突的文件。
	 * 新内容先在别处备好，再就地换进来：没变的文件、被忽略的文件（装好的依赖等）都不动，
	 * 目录也还是那一个，开着它的编辑器和容器不受影响。
	 */
	async rebase(ref: string, base: WorkBase | null): Promise<string[]> {
		let record = this.session(ref);
		if (record.moving) record = await this.#swap(ref, record);
		if (record.stack === base?.tree) return [];
		const source = this.#source(record.repo);
		if (!source) throw new TnaError("unavailable", NO_RELAY);
		const root = this.#config.workspaceRoot;
		const prefix = `.tna-move-${ref}.`;
		for (const name of readdirSync(root)) if (name.startsWith(prefix)) rmSync(join(root, name), { recursive: true, force: true });
		const temp = mkdtempSync(join(root, prefix));
		const home = gitTemp();
		try {
			const git = async (args: string[], env: Record<string, string> = {}): Promise<string> => {
				const r = await hostGit(args, temp, home, env);
				if (r.code !== 0) throw new TnaError("unavailable", `git ${args[0]} 失败：${r.stderr.trim().slice(-300)}`);
				return r.stdout;
			};
			const head = await this.#seed(ref, source, temp, home, base);
			const mine = join(home, "mine.git");
			const changed = await this.withSnapshot(ref, async (now) => {
				if (now.diff.files.length === 0) return false;
				await now.export(await now.commit("tna: before the move", Date.now()), mine);
				return true;
			});
			let conflicts: string[] = [];
			if (changed) {
				await git(["fetch", "--quiet", "--no-tags", "--", mine, "+refs/tna/base:refs/tna/before"]);
				const picked = await hostGit(["cherry-pick", "--no-commit", "refs/tna/before"], temp, home);
				conflicts = [...new Set((await git(["ls-files", "--unmerged", "-z"])).split("\0").filter(Boolean).map((line) => line.slice(line.indexOf("\t") + 1)))];
				if (picked.code !== 0 && conflicts.length === 0) throw new TnaError("unavailable", `把改动搬到新起点失败：${picked.stderr.trim().slice(-300)}`);
				await git(["reset", "--quiet"]);
			}
			const index = { GIT_INDEX_FILE: join(home, "index") };
			if (head) await git(["read-tree", head], index);
			await git(["add", "-A"], index);
			const tree = (await git(["write-tree"], index)).trim();
			record = { ...record, moving: { dir: basename(temp), tree, base: head, ...(base ? { stack: base.tree } : {}) } };
			this.#store.write("sessions", ref, record);
			await this.#swap(ref, record);
			return conflicts;
		} finally {
			// 已经记下要换、却没换完的，留给下次接着换
			if (!this.#store.read<SessionRecord>("sessions", ref)?.moving) rmSync(temp, { recursive: true, force: true });
			rmSync(home, { recursive: true, force: true });
		}
	}

	/** 把备好的内容换进工作区。每一步都可以重做 */
	async #swap(ref: string, record: SessionRecord): Promise<SessionRecord> {
		const root = resolve(this.#config.workspaceRoot);
		const { dir, tree, base, stack } = record.moving!;
		const workspace = join(root, ref);
		const fresh = join(root, dir, ".git");
		if (!existsSync(workspace) || !lstatSync(workspace).isDirectory()) throw new SessionGone("工作区丢失");
		if (existsSync(fresh)) {
			const home = gitTemp();
			try {
				const env = { GIT_DIR: fresh, GIT_WORK_TREE: workspace, GIT_INDEX_FILE: join(home, "index") };
				// 由 git 来写文件：它自己会拆掉路径中间的软链接，不会写到工作区外
				for (const args of [["add", "-A"], ["read-tree", "--reset", "-u", tree]]) {
					const r = await hostGit(args, workspace, home, env);
					if (r.code !== 0) throw new TnaError("unavailable", `换到新起点失败：${r.stderr.trim().slice(-300)}`);
				}
			} finally {
				rmSync(home, { recursive: true, force: true });
			}
			rmSync(join(workspace, ".git"), { recursive: true, force: true });
			renameSync(fresh, join(workspace, ".git"));
		}
		const { moving: _, stack: old, ...rest } = record;
		const next: SessionRecord = { ...rest, base, ...(stack ? { stack } : {}) };
		this.#store.write("sessions", ref, next);
		rmSync(join(root, dir), { recursive: true, force: true });
		if (old) rmSync(this.#relay(ref, old), { recursive: true, force: true });
		return next;
	}
}
