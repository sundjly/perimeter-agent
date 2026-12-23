/**
 * `tna check`：不启动服务、不调模型、不用配置，直接在任何仓库里查一次「测试通过」靠不靠得住。
 * 改动是谁写的都行：Claude Code、Codex、Cursor，或者人自己。只在副本里跑，仓库里一个文件都不动。
 */
import { execFileSync } from "node:child_process";
import { appendFileSync, copyFileSync, existsSync, mkdirSync, mkdtempSync, readFileSync, realpathSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, isAbsolute, join, relative, resolve } from "node:path";
import { PolicyEngine } from "../../policy/engine.ts";
import { ts } from "../../../web/tna/i18n.js";
import { openFork } from "../agents/fork.ts";
import { testEnv } from "../agents/proc.ts";
import { counterCheck, type CounterInfo, type CounterStep, type Fork, loosened, type Missed } from "../evidence/counter.ts";
import { criteriaCommandFiles } from "../orchestrator/verification.ts";
import { type DiffFile, parseDiff } from "../review/diff.ts";
import { classifyFile, matchesCriteriaFile } from "../review/risk.ts";
import { detectProject, gitRoot, hasCommits } from "./project.ts";
import { bold, clean, cyan, dim, green, red, yellow } from "./render.ts";

/** 查不成；和「查出了问题」分开，CI 里不能混为一谈 */
export class CheckProblem extends Error {}

const COMMAND_MS = 5 * 60_000;
const TOTAL_MS = 9 * 60_000;
const MAX_DIFF = 32 * 1024 * 1024;

export interface CheckOptions { base?: string; commands?: string[]; seconds?: number; onStep?: (step: CounterStep) => void; signal?: AbortSignal; /** 这一份查过了，不再查 */ seen?: string }
export interface CheckReport {
	/** 和哪一版比 */
	base: string;
	/** 查的是哪一份内容：同一份不必再查 */
	tree: string;
	files: string[];
	commands: string[];
	ms: number;
	/** 没有值得查的改动，或者这一份查过了，就没有这一项 */
	result?: Omit<CounterInfo, "repo">;
	/** 测试没通过时，输出的最后几行 */
	output?: string;
}

/** 从 git 钩子里调用时，继承来的 GIT_DIR 之类会指到别的仓库 */
export const gitEnv = (extra: Record<string, string> = {}): NodeJS.ProcessEnv => ({ ...Object.fromEntries(Object.entries(process.env).filter(([k]) => !k.startsWith("GIT_"))), ...extra });
const gitIn = (root: string, extra?: Record<string, string>) => (...args: string[]): string => execFileSync("git", ["-C", root, ...args], { encoding: "utf8", env: gitEnv(extra), maxBuffer: MAX_DIFF, stdio: ["ignore", "pipe", "pipe"] }).trimEnd();
const tryGit = (root: string, ...args: string[]): string | undefined => {
	try {
		return gitIn(root)(...args) || undefined;
	} catch {
		return undefined;
	}
};
const commitOf = (root: string, ref: string) => tryGit(root, "rev-parse", "-q", "--verify", "--end-of-options", `${ref}^{commit}`);
export const dirty = (root: string): boolean => tryGit(root, "status", "--porcelain") !== undefined;

/** 流水线里也可能有别的仓库（演示、测试夹具）：只有查的就是这个 PR 的那份检出，才和它的目标分支比 */
function inPullRequest(root: string): boolean {
	try {
		const path = relative(realpathSync(process.env.GITHUB_WORKSPACE ?? ""), realpathSync(root));
		return !path.startsWith("..") && !isAbsolute(path);
	} catch {
		return false;
	}
}

/** 有没提交的改动就看它；没有就看这个分支；都没有就看最后一次提交 */
function pickBase(root: string, asked: string | undefined): { commit: string; name: string } {
	if (asked !== undefined) {
		const commit = commitOf(root, asked);
		if (!commit) throw new CheckProblem(`找不到 ${asked}。在 CI 里要把历史也取下来（actions/checkout 的 fetch-depth: 0）`);
		return { commit: tryGit(root, "merge-base", commit, "HEAD") ?? commit, name: asked };
	}
	if (process.env.GITHUB_BASE_REF && inPullRequest(root)) return pickBase(root, `origin/${process.env.GITHUB_BASE_REF}`);
	const head = commitOf(root, "HEAD")!;
	if (dirty(root)) return { commit: head, name: "HEAD" };
	const main = [tryGit(root, "symbolic-ref", "-q", "--short", "refs/remotes/origin/HEAD"), "origin/main", "origin/master", "main", "master"].find((ref) => ref && commitOf(root, ref));
	const fork = main && tryGit(root, "merge-base", main, "HEAD");
	if (main && fork && fork !== head) return { commit: fork, name: main };
	const parent = commitOf(root, "HEAD~1");
	if (!parent) throw new CheckProblem("没有改动可查：只有一次提交，工作区也是干净的");
	return { commit: parent, name: "HEAD~1" };
}

/** 把工作区现在的样子收成一棵树；索引和对象都写在临时目录，不碰人的暂存区 */
export function snapshot(root: string, base: string): { tree: string; diff: string } {
	const dir = mkdtempSync(join(tmpdir(), "tna-check-"));
	try {
		const git = gitIn(root);
		const index = join(dir, "index");
		const mine = resolve(root, git("rev-parse", "--git-path", "index"));
		if (existsSync(mine)) copyFileSync(mine, index);
		mkdirSync(join(dir, "objects"));
		const temp = gitIn(root, { GIT_INDEX_FILE: index, GIT_OBJECT_DIRECTORY: join(dir, "objects"), GIT_ALTERNATE_OBJECT_DIRECTORIES: resolve(root, git("rev-parse", "--git-path", "objects")) });
		temp("add", "-A");
		const tree = temp("write-tree");
		const out = join(dir, "diff");
		temp("diff-tree", "-r", "-p", "-M", "--no-ext-diff", "--no-textconv", "--no-color", "--src-prefix=a/", "--dst-prefix=b/", "--ignore-submodules", `--output=${out}`, base, tree);
		return { tree, diff: readFileSync(out, "utf8") };
	} finally {
		rmSync(dir, { recursive: true, force: true });
	}
}

/** 人在子目录里运行，而那里有自己的测试命令，就用它 */
function findCommands(root: string, from: string): { commands: string[]; bare: string[] } {
	const policy = PolicyEngine.fromYaml(readFileSync(join(import.meta.dirname, "../../../config/policy.yaml"), "utf8"));
	for (let dir = from; ; dir = dirname(dir)) {
		const found = detectProject(dir, policy).checks.filter((c) => c.id === "test").map((c) => c.command);
		if (found.length) {
			const sub = relative(root, dir);
			return { bare: found, commands: sub ? found.map((c) => `cd '${sub.replaceAll("'", "'\\''")}' && ${c}`) : found };
		}
		if (dir === root || dirname(dir) === dir) break;
	}
	throw new CheckProblem("没有认出测试命令。用 --command 告诉它，例如 --command \"npm test\"");
}

export async function check(dir: string, options: CheckOptions = {}): Promise<CheckReport> {
	const started = Date.now();
	const root = gitRoot(dir);
	if (!root) throw new CheckProblem(`不是 git 仓库：${dir}`);
	if (!hasCommits(root)) throw new CheckProblem("这个仓库还没有任何提交，没有可以对比的「改动前」");
	const base = pickBase(root, options.base);
	const { tree, diff } = snapshot(root, base.commit);
	let files: DiffFile[];
	try {
		files = parseDiff(diff);
	} catch {
		throw new CheckProblem("看不懂 git 给出的改动");
	}
	const names = [...new Set(files.map((f) => (f.newPath ?? f.oldPath)!))];
	const report: CheckReport = { base: base.name, tree, files: names, commands: [], ms: 0 };
	if (tree === options.seen || names.every((p) => classifyFile(p) === "doc")) return report;

	const found = options.commands?.length ? { commands: options.commands, bare: options.commands } : findCommands(root, resolve(dir));
	report.commands = found.commands;
	const used = criteriaCommandFiles(found.bare);
	const signal = AbortSignal.any([AbortSignal.timeout(TOTAL_MS), ...(options.signal ? [options.signal] : [])]);
	let output = "";
	const real = await openFork(root, signal, undefined, testEnv());
	const fork: Fork = { ...real, exec: async (command, ms) => {
		const r = await real.exec(command, ms);
		if (r.code !== 0) output ||= [r.stdout, r.stderr].join("\n").trim().split("\n").slice(-15).join("\n");
		return r;
	} };
	try {
		report.result = await counterCheck({
			files, commands: found.commands, fork, signal, budgetMs: (options.seconds ?? 60) * 1000, commandMs: COMMAND_MS,
			// 命令里写的是整个源码目录时，目录里的源码仍然是源码
			isCheck: (p) => classifyFile(p) === "test" || used.some((e) => e === p || (classifyFile(p) !== "source" && matchesCriteriaFile(e, "", p))),
			isTest: (p) => classifyFile(p) === "test", isInert: (p) => classifyFile(p) === "doc",
			...(options.onStep ? { onStep: options.onStep } : {}),
		});
		if (report.result.skipped !== undefined && output) report.output = output;
		// 原来一条测试都没有：「原来的测试照样通过」是句空话
		if (report.result.old === "pass" && !gitIn(root)("ls-tree", "-r", "--name-only", "-z", base.commit).split("\0").some((p) => classifyFile(p) === "test")) delete report.result.old;
	} catch (err) {
		if (options.signal?.aborted) throw err;
		throw new CheckProblem(signal.aborted ? "测试跑得太慢，没有查完。用 --command 只跑相关的测试" : err instanceof Error ? err.message : String(err));
	} finally {
		await real.close();
		report.ms = Date.now() - started;
	}
	return report;
}

/** 该让人（或 agent）回头看的 */
export const found = ({ result: r }: CheckReport): boolean => r !== undefined && (r.regressed === true || (r.skipped === undefined && (r.old === "fail" || loosened(r).length > 0 || r.missed.length > 0 || r.idle.length > 0 || r.unreached.length > 0)));

// ───────────────────────────── 给人看 ─────────────────────────────

export const one = (text: string): string => clean(text).replace(/\s+/g, " ").trim().slice(0, 160);
const spots = (items: Missed[]): string[] => items.flatMap((m) => [`      ${cyan(`${clean(m.path)}:${m.line}`)}`, `        ${red(`- ${one(m.from)}`)}`, `        ${m.to ? green(`+ ${one(m.to)}`) : dim(ts("（删掉了）"))}`]);

/** 不写成一减一加：那像是在建议人这样改 */
const broken = (items: Missed[]): string[] => items.flatMap((m) => [`      ${cyan(`${clean(m.path)}:${m.line}`)}`, `          ${one(m.from)}`, `        ${yellow("→")} ${m.to ? one(m.to) : ts("（删掉了）")}  ${dim(ts("测试照样通过"))}`]);

export function render(report: CheckReport, again?: string): string {
	const { result: r } = report;
	const head = `  ${bold("TNA check")}  ${dim(report.commands.length ? ts(`${report.files.length} 个文件有改动，和 ${report.base} 比，跑的是 ${report.commands.join("、")}`) : ts(`${report.files.length} 个文件有改动，和 ${report.base} 比`))}`;
	const out = [head, ""];
	const put = (mark: string, title: string, lines: string[] = []) => out.push(`  ${mark} ${ts(title)}`, ...lines, ...(lines.length ? [""] : []));
	if (!r) {
		put(green("✓"), report.files.length ? "只改了文档，没有要查的" : "没有改动");
		return out.join("\n");
	}
	if (r.skipped !== undefined) {
		const tail = (report.output ?? "").split("\n").filter(Boolean).map((l) => `      ${dim(clean(l))}`);
		put(red("✗"), r.regressed ? "测试没有通过；改动之前是通过的" : report.output ? "测试没有通过，先让它通过再来查" : `没有查成：${r.skipped}`, tail);
		return out.join("\n");
	}
	if (r.old === "fail") put(red("✗"), "你原来的测试，在新代码上通不过", [`    ${ts("现在能通过，是因为测试也跟着改了。这是你要的吗？")}`, ...spots(r.dropped), ...(r.dropped.length ? [] : r.checks.map((p) => `      ${cyan(clean(p))}`))]);
	if (r.old === "pass") {
		const loose = loosened(r);
		if (loose.length) put(yellow("!"), `有 ${loose.length} 条本来还能通过的断言被删掉或改写了`, spots(loose));
		else put(green("✓"), "你原来的测试照样通过，没有靠改测试凑绿");
	}
	if (r.fresh === "fail") put(green("✓"), "新测试认得出这次改动：放到旧代码上会失败");
	if (r.fresh === "pass") put(yellow("!"), "新测试放到旧代码上也能通过，看不出它测到了什么");
	if (r.unreached.length) put(yellow("!"), "整份弄坏了，测试照样通过", r.unreached.map((p) => `      ${cyan(clean(p))}`));
	if (r.idle.length) put(yellow("!"), "这些测试文件根本没被跑到", r.idle.map((p) => `      ${cyan(clean(p))}`));
	if (r.tried > 0) {
		if (r.missed.length) put(yellow("!"), `把新代码故意改坏 ${r.tried} 处，测试漏掉了 ${r.missed.length} 处`, broken(r.missed));
		else put(green("✓"), `把新代码故意改坏 ${r.tried} 处，测试全都发现了`);
	}
	if (r.left > 0) out.push(`  ${dim(ts(`你的测试跑一遍要 ${Math.max(1, Math.round((r.onceMs ?? 0) / 1000))} 秒，还有 ${r.left} 处没来得及试：--seconds 给它更多时间，--command 只跑相关的测试`))}`);
	if (r.held.length) out.push(`  ${dim(ts(`会动文件或联网，没有故意改坏：${r.held.map(clean).join("、")}`))}`);
	if (r.tried === 0 && r.left === 0 && !r.held.length && !r.old && !r.fresh && !r.unreached.length) out.push(`  ${dim(ts("这次改动里没有能替你试的地方"))}`);
	if (out.at(-1) !== "") out.push("");
	out.push(`  ${dim(ts(`用时 ${(report.ms / 1000).toFixed(1)} 秒，你的文件一个都没动`))}`);
	if (again && found(report)) out.push(`  ${ts("交给 agent 去补：")}${bold(`${again} check --for-agent`)}`);
	return out.join("\n");
}

/** 等着看结果的人，看得到它在干什么 */
export function progress(stream: NodeJS.WriteStream): { step: (s: CounterStep) => void; end: () => void } {
	if (!stream.isTTY) return { step: () => {}, end: () => {} };
	let tried = 0;
	const line = (text: string) => stream.write(`\r\x1b[2K  ${dim(text.slice(0, Math.max(20, (stream.columns ?? 80) - 4)))}`);
	return {
		step: (s) => line(s.kind === "broke" ? `${ts(`故意改坏第 ${++tried} 处`)}  ${clean(s.path)}:${s.line}` : ts({ first: "在副本里跑一遍测试…", old: "用你原来的测试跑新代码…", fresh: "用新测试跑旧代码…" }[s.kind])),
		end: () => void stream.write("\r\x1b[2K"),
	};
}

// ───────────────────────────── 给 agent 看 ─────────────────────────────

const asList = (items: Missed[]): string[] => items.map((m) => `  - ${clean(m.path)}:${m.line}  ${one(m.from)}  →  ${m.to ? one(m.to) : ts("（删掉了）")}`);

export function forAgent(report: CheckReport): string {
	const r = report.result;
	if (!r || !found(report)) return ts("没有要补的");
	if (r.regressed) return [ts("这次改动之后测试没有通过，改动之前是通过的。修好它；如果现在就该这样，在回复里直说原因。"), ...(report.output ? ["", clean(report.output)] : [])].join("\n");
	const loose = loosened(r);
	return [
		ts("测试是通过的，但反过来查了测试本身，发现这些问题："),
		...(r.old === "fail" ? ["", ts("改动之前的测试在新代码上通不过，现在能通过是因为测试也改了。如果行为就是要变，在回复里逐条说清哪条期望变了、为什么；否则恢复这些测试，去改代码："), ...asList(r.dropped), ...(r.dropped.length ? [] : r.checks.map((p) => `  - ${clean(p)}`))] : []),
		...(loose.length ? ["", ts("这些断言在新代码上还能通过，却被删掉或改写了，恢复它们："), ...asList(loose)] : []),
		...(r.missed.length ? ["", ts("新代码改成这样，测试照样通过。补上能发现它们的测试："), ...asList(r.missed)] : []),
		...(r.unreached.length ? ["", ts("这些文件整份弄坏，测试也照样通过。项目里有同类测试就补上，没有就在回复里说一声："), ...r.unreached.map((p) => `  - ${clean(p)}`)] : []),
		...(r.idle.length ? ["", ts("这些测试文件根本没被跑到，让测试命令包含它们："), ...r.idle.map((p) => `  - ${clean(p)}`)] : []),
		"", ts("不要为了凑测试去改实现。确实不影响行为、不值得测的，在回复里说明是哪一行、为什么。"),
	].join("\n");
}

// ───────────────────────────── GitHub Actions ─────────────────────────────

const escape = (text: string): string => text.replace(/%/g, "%25").replace(/\r/g, "%0D").replace(/\n/g, "%0A");
const property = (text: string): string => escape(text).replace(/:/g, "%3A").replace(/,/g, "%2C");
/** 直接标在 PR 的那一行上，不需要任何令牌 */
export function annotations(report: CheckReport): string[] {
	const r = report.result;
	if (!r || r.skipped !== undefined) return [];
	const note = (level: string, path: string, line: number, text: string) => `::${level} file=${property(clean(path))},line=${line},title=TNA check::${escape(text)}`;
	return [
		...(r.old === "fail" ? r.dropped : []).map((m) => note("warning", m.path, m.now ?? 1, `${ts("你原来的测试，在新代码上通不过")}\n- ${one(m.from)}${m.to ? `\n+ ${one(m.to)}` : ""}`)),
		...loosened(r).map((m) => note("warning", m.path, m.now ?? 1, `${ts("这条断言本来还能通过，被删掉或改写了")}\n- ${one(m.from)}`)),
		...r.missed.map((m) => note("notice", m.path, m.line, `${ts("改成这样，测试也照样通过")}\n${one(m.to) || ts("（删掉了）")}`)),
	];
}
/** 代码块的围栏要比内容里的反引号更长 */
export function summary(report: CheckReport): string {
	const text = render(report).replace(/\x1b\[\d+m/g, "");
	const fence = "`".repeat(Math.max(3, ...[...text.matchAll(/`+/g)].map((m) => m[0].length + 1)));
	return `${fence}diff\n${text.split("\n").map((l) => l.replace(/^\s+([-+] )/, "$1")).join("\n")}\n${fence}\n`;
}
export function publish(report: CheckReport, env: NodeJS.ProcessEnv = process.env): void {
	if (env.GITHUB_ACTIONS !== "true") return;
	for (const line of annotations(report)) console.log(line);
	if (env.GITHUB_STEP_SUMMARY) appendFileSync(env.GITHUB_STEP_SUMMARY, summary(report));
}

// ───────────────────────────── 演示 ─────────────────────────────

const TEST_HEAD = 'import assert from "node:assert/strict";\nimport { test } from "node:test";\n';
const SUM = "export function total(items) {\n\tconst sum = items.reduce((n, item) => n + item.price * item.qty, 0);\n";
const DEMO = {
	before: {
		"package.json": '{ "name": "shop", "type": "module", "scripts": { "test": "node --test" } }\n',
		"src/cart.js": `${SUM}\treturn sum >= 100 ? sum * 0.9 : sum;\n}\n`,
		"test/cart.test.js": `${TEST_HEAD}import { total } from "../src/cart.js";\n\ntest("adds up prices", () => {\n\tassert.equal(total([{ price: 10, qty: 2 }]), 20);\n});\ntest("10% off from 100", () => {\n\tassert.equal(total([{ price: 50, qty: 2 }]), 90);\n});\n`,
	},
	after: {
		"src/cart.js": `${SUM}\treturn sum > 100 ? sum * 0.9 : sum;\n}\n\nexport function giftWrap(items) {\n\tconst count = items.reduce((n, item) => n + item.qty, 0);\n\tif (count >= 5) return 0;\n\treturn count * 3;\n}\n`,
		"test/cart.test.js": `${TEST_HEAD}import { giftWrap, total } from "../src/cart.js";\n\ntest("adds up prices", () => {\n\tassert.equal(total([{ price: 10, qty: 2 }]), 20);\n});\ntest("10% off from 100", () => {\n\tassert.equal(total([{ price: 50, qty: 2 }]), 100);\n});\ntest("gift wrap", () => {\n\tassert.equal(giftWrap([{ qty: 2 }]), 6);\n\tassert.equal(giftWrap([{ qty: 6 }]), 0);\n});\n`,
	},
};
/** 一个 agent 刚交活的小仓库：测试全绿，但它为了凑绿改过一条 */
export function demoRepo(): { dir: string; remove: () => void } {
	const dir = mkdtempSync(join(tmpdir(), "tna-check-demo-"));
	const put = (files: Record<string, string>) => {
		for (const [path, text] of Object.entries(files)) {
			mkdirSync(dirname(join(dir, path)), { recursive: true });
			writeFileSync(join(dir, path), text);
		}
	};
	const git = gitIn(dir, { GIT_CONFIG_GLOBAL: "/dev/null", GIT_CONFIG_NOSYSTEM: "1", GIT_AUTHOR_NAME: "demo", GIT_AUTHOR_EMAIL: "demo@example.invalid", GIT_COMMITTER_NAME: "demo", GIT_COMMITTER_EMAIL: "demo@example.invalid" });
	put(DEMO.before);
	git("init", "-q");
	git("add", "-A");
	git("commit", "-qm", "shop");
	put(DEMO.after);
	return { dir, remove: () => rmSync(dir, { recursive: true, force: true }) };
}
