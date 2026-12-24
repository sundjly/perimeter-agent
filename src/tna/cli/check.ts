/**
 * `tna check`：不启动服务、不调模型、不用配置，直接在任何仓库里查一次「测试通过」靠不靠得住。
 * 改动是谁写的都行：Claude Code、Codex、Cursor，或者人自己。只在副本里跑，仓库里一个文件都不动。
 */
import { execFileSync } from "node:child_process";
import { appendFileSync, copyFileSync, existsSync, mkdirSync, mkdtempSync, readFileSync, realpathSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, isAbsolute, join, relative, resolve } from "node:path";
import { PolicyEngine } from "../../policy/engine.ts";
import { currentLang, ts } from "../../../web/tna/i18n.js";
import { openFork } from "../agents/fork.ts";
import { testEnv } from "../agents/proc.ts";
import { APPROVED, type Approved, type Item, POLICY, proposal, settle as judge } from "../evidence/approval.ts";
import { type Bent, type BentKind, bentTests } from "../evidence/bent.ts";
import { type Decision, DECISIONS, drift, settled } from "../evidence/decisions.ts";
import { counterCheck, type CounterInfo, type CounterStep, type Fork, loosened, loosening, type Missed } from "../evidence/counter.ts";
import { criteriaCommandFiles } from "../orchestrator/verification.ts";
import { type DiffFile, parseDiff } from "../review/diff.ts";
import { classifyFile, matchesCriteriaFile } from "../review/risk.ts";
import { detectProject, gitRoot, hasCommits, lookedFor, nearestProjects } from "./project.ts";
import { bold, clean, cyan, dim, green, red, yellow } from "./render.ts";

/** 查不成；和「查出了问题」分开，CI 里不能混为一谈 */
export class CheckProblem extends Error {}

const COMMAND_MS = 5 * 60_000;
const TOTAL_MS = 9 * 60_000;
const MAX_DIFF = 32 * 1024 * 1024;

export interface CheckOptions { base?: string; commands?: string[]; seconds?: number; onStep?: (step: CounterStep) => void; signal?: AbortSignal; /** 这一份查过了，不再查 */ seen?: string; /** 快照的对象存到这里，收据日后才能重跑 */ keep?: string }
export interface CheckReport {
	/** 和哪一版比 */
	base: string;
	/** 起点提交 */
	commit?: string;
	/** 查的是哪一份内容：同一份不必再查 */
	tree: string;
	/** 拷副本的时候工作区又变了：跑出来的结果不能算到 tree 头上 */
	moved?: true;
	files: string[];
	commands: string[];
	ms: number;
	/** 没有值得查的改动，或者这一份查过了，就没有这一项 */
	result?: Omit<CounterInfo, "repo">;
	/** 测试没通过时，输出的最后几行 */
	output?: string;
	/** 跑不成时（没有测试命令，或者测试本来就通不过），只从改动本身看出来的 */
	diff?: Bent[];
	/** 原测试通不过时，测试里 bentTests 认不出的别的改动，一个文件一条 */
	extra?: Found[];
	/** 人认过的、这个 PR 自己认的（不算数）、不算数的认可有几行 */
	approved?: Approved[];
	pending?: Approved[];
	ignored?: number;
	/** 人在 tna decided 里定过、现在变了的事 */
	drifted?: Decision[];
	/** 可以提议的一条规则 */
	propose?: { glob: string; count: number };
}
type Found = Missed & { whole?: boolean };

/** 教人再敲一遍时，要是他敲得出来的那个：npx 临时跑的，PATH 上没有 tna */
export const invokedAs = (script: string = import.meta.filename): string => (script.replaceAll("\\", "/").includes("/_npx/") ? "npx tna-cli" : "tna");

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
/** 只多了认可记录，不算有改动：否则认完就换了对比的版本 */
export const dirty = (root: string): boolean => tryGit(root, "status", "--porcelain", "-uall", "--", ".", `:(exclude)${APPROVED}`, `:(exclude)${POLICY}`, `:(exclude)${DECISIONS}`) !== undefined;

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
export function pickBase(root: string, asked: string | undefined): { commit: string; name: string } {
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
export function snapshot(root: string, base: string, keep?: string): { tree: string; diff: string } {
	const dir = mkdtempSync(join(tmpdir(), "tna-check-"));
	try {
		const git = gitIn(root);
		const index = join(dir, "index");
		const mine = resolve(root, git("rev-parse", "--git-path", "index"));
		if (existsSync(mine)) copyFileSync(mine, index);
		const objects = keep ?? join(dir, "objects");
		mkdirSync(objects, { recursive: true, mode: 0o700 });
		const temp = gitIn(root, { GIT_INDEX_FILE: index, GIT_OBJECT_DIRECTORY: objects, GIT_ALTERNATE_OBJECT_DIRECTORIES: resolve(root, git("rev-parse", "--git-path", "objects")) });
		temp("add", "-A");
		const tree = temp("write-tree");
		const out = join(dir, "diff");
		temp("diff-tree", "-r", "-p", "-M", "--no-ext-diff", "--no-textconv", "--no-color", "--src-prefix=a/", "--dst-prefix=b/", "--ignore-submodules", `--output=${out}`, base, tree);
		return { tree, diff: readFileSync(out, "utf8") };
	} finally {
		rmSync(dir, { recursive: true, force: true });
	}
}

/** 认可记录写进了工作区，收据要对得上现在这棵树。人考虑的时候别的文件也变了，这次运行就不能为它作证 */
export function retake(root: string, report: CheckReport, keep: string | undefined): void {
	const tree = snapshot(root, report.commit!, keep).tree;
	try {
		const names = gitIn(root, { GIT_ALTERNATE_OBJECT_DIRECTORIES: keep! })("diff-tree", "-r", "--name-only", "--no-renames", "-z", report.tree, tree).split("\0").filter(Boolean);
		if (names.some((p) => p !== APPROVED && p !== POLICY)) report.moved = true;
	} catch {
		report.moved = true;
	}
	report.tree = tree;
}

const defaultPolicy = () => PolicyEngine.fromYaml(readFileSync(join(import.meta.dirname, "../../../config/policy.yaml"), "utf8"));
const inside = (sub: string, command: string): string => (sub === "" || sub === "." ? command : `cd '${sub.replaceAll("'", "'\\''")}' && ${command}`);
/** 装收工钩子时先说一声：这个仓库里到底有没有认得出的测试命令，单仓多项目的也算 */
export function hasTests(root: string): boolean {
	const manifests = (tryGit(root, "ls-files", "-z") ?? "").split("\0").filter((p) => /(?:^|\/)(?:package\.json|deno\.jsonc?|pyproject\.toml|setup\.py|requirements[^/]*\.txt|go\.mod|Cargo\.toml|pom\.xml|Gemfile|composer\.json|mix\.exs|Makefile)$/.test(p));
	return nearestProjects(root, manifests.slice(0, 200), defaultPolicy()).length > 0;
}

/** 人在子目录里运行，而那里有自己的测试命令，就用它；从哪往上都没有，就用改动所在的子项目的 */
function findCommands(root: string, from: string, changed: string[]): { commands: string[]; bare: string[] } {
	const policy = defaultPolicy();
	for (let dir = from; ; dir = dirname(dir)) {
		const found = detectProject(dir, policy).checks.filter((c) => c.id === "test").map((c) => c.command);
		if (found.length) {
			const sub = relative(root, dir);
			return { bare: found, commands: found.map((c) => inside(sub, c)) };
		}
		if (dir === root || dirname(dir) === dir) break;
	}
	const near = nearestProjects(root, changed, policy);
	return { commands: near.map((p) => inside(p.dir, p.command)), bare: near.map((p) => p.command) };
}

export async function check(dir: string, options: CheckOptions = {}): Promise<CheckReport> {
	const started = Date.now();
	const root = gitRoot(dir);
	if (!root) throw new CheckProblem(`不是 git 仓库：${dir}`);
	if (!hasCommits(root)) throw new CheckProblem("这个仓库还没有任何提交，没有可以对比的「改动前」");
	const base = pickBase(root, options.base);
	const { tree, diff } = snapshot(root, base.commit, options.keep);
	let files: DiffFile[];
	try {
		files = parseDiff(diff);
	} catch {
		throw new CheckProblem("看不懂 git 给出的改动");
	}
	// 认可记录不是被查的改动。挪进 .tna 的文件照样要查，所以两头都得是它才略过
	files = files.filter((f) => ![f.oldPath, f.newPath].every((p) => p === null || p === APPROVED || p === POLICY || p === DECISIONS));
	const names = [...new Set(files.map((f) => (f.newPath ?? f.oldPath)!))];
	const report: CheckReport = { base: base.name, commit: base.commit, tree, files: names, commands: [], ms: 0 };
	if (tree === options.seen || names.every((p) => classifyFile(p) === "doc")) return report;

	const signal = AbortSignal.any([AbortSignal.timeout(TOTAL_MS), ...(options.signal ? [options.signal] : [])]);
	// 和测试命令无关：没有测试的仓库，定过的事照样要守住
	if (settled(root).length) {
		const fork = await openFork(root, signal, undefined, testEnv());
		try {
			const drifted = await drift(fork, root);
			if (drifted.length) report.drifted = drifted;
		} finally {
			await fork.close();
		}
	}
	const found = options.commands?.length ? { commands: options.commands, bare: options.commands } : findCommands(root, resolve(dir), names);
	report.commands = found.commands;
	const fromDiff = () => bentTests(files, (p) => classifyFile(p) === "test");
	if (!found.commands.length) return settle(root, { ...report, diff: fromDiff(), ms: Date.now() - started });
	const used = criteriaCommandFiles(found.bare);
	let output = "";
	const real = await openFork(root, signal, undefined, testEnv());
	try {
		if (snapshot(root, base.commit).tree !== tree) report.moved = true;
	} catch {
		report.moved = true;
	}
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
		if (report.result.skipped !== undefined && !report.result.regressed) report.diff = fromDiff();
		// 原来一条测试都没有：「原来的测试照样通过」是句空话
		if (report.result.old === "pass" && !gitIn(root)("ls-tree", "-r", "--name-only", "-z", base.commit).split("\0").some((p) => classifyFile(p) === "test")) delete report.result.old;
		if (report.result.skipped === undefined && report.result.checks.length) {
			// 引擎只留前 20 处；认可要逐处对得上，少一处就等于没看就放行
			report.result.dropped = fromDiff().map(({ kind, path, line, now, from, to, count }) => ({ path, line, from, to, kind, ...(now === undefined ? {} : { now }), ...(count === undefined ? {} : { count }) }));
			if (report.result.old === "fail") report.extra = otherChanges(files, report.result);
		}
	} catch (err) {
		if (options.signal?.aborted) throw err;
		throw new CheckProblem(signal.aborted ? "测试跑得太慢，没有查完。用 --command 只跑相关的测试" : err instanceof Error ? err.message : String(err));
	} finally {
		await real.close();
		report.ms = Date.now() - started;
	}
	return settle(root, report);
}

/** 原测试通不过时，认过的那几处之外测试还动了什么：认可只盖得住人看过的 */
function otherChanges(files: DiffFile[], result: Result): Found[] {
	const covered = [...result.dropped];
	const gone = new Set(covered.filter((m) => m.kind === "file").map((m) => m.path));
	const lines = loosening(files, (p) => classifyFile(p) === "test").filter((x) => {
		if (gone.has(x.path)) return false;
		const at = x.whole ? -1 : covered.findIndex((m) => m.path === x.path && (x.to ? m.to === x.to : m.from === x.from));
		if (at >= 0) covered.splice(at, 1);
		return at < 0;
	});
	// 改动前的检查还包括配置和清单：它们的每一处改动都可能让新检查变松
	const config = new Set(result.checks.filter((p) => classifyFile(p) !== "test"));
	for (const f of files) {
		const path = (f.newPath ?? f.oldPath)!;
		if (!config.has(path)) continue;
		if (f.binary || !f.hunks.length) lines.push({ path, line: 1, from: "", to: "", whole: true });
		else for (const h of f.hunks) for (const l of h.lines) if (l.kind !== "context" && l.text.trim()) lines.push({ path, line: l.newLine, from: l.kind === "del" ? l.text.trim() : "", to: l.kind === "add" ? l.text.trim() : "" });
	}
	return [...new Set(lines.map((x) => x.path))].map((path) => {
		const mine = lines.filter((x) => x.path === path);
		const join = (side: "from" | "to") => mine.map((x) => x[side]).filter(Boolean).join("\n");
		return { kind: "changed" as const, path, line: mine[0]!.line, from: join("from"), to: join("to"), ...(mine.some((x) => x.whole) ? { whole: true } : {}) };
	});
}

export const inCI = (env: NodeJS.ProcessEnv = process.env): boolean => env.GITHUB_ACTIONS === "true" || /^(?:true|1)$/i.test(env.CI ?? "");

/** 对上认可记录和规则；认过之后可以对同一份结果再对一次 */
export function settle(root: string, report: CheckReport, env: NodeJS.ProcessEnv = process.env): CheckReport {
	delete report.approved;
	delete report.pending;
	delete report.ignored;
	delete report.propose;
	const ci = inCI(env);
	const out = judge(root, report.commit!, items(report), { ci, rules: report.result?.old !== "pass" });
	if (out.approved.length) report.approved = out.approved;
	if (out.pending.length) report.pending = out.pending;
	if (out.ignored) report.ignored = out.ignored;
	const paths = items(report).filter((i) => i.kind === "value").map((i) => i.path);
	const rule = paths.length ? proposal(root, report.commit!, paths, ci) : undefined;
	if (rule) report.propose = rule;
	return report;
}

type Result = NonNullable<CheckReport["result"]>;
/** 引擎没分类的，按换没换上新的一行来分 */
const kindOf = (m: Missed): BentKind => m.kind ?? (m.to ? "value" : "removed");

/** 被动过的测试里要说的那几条。改动前没有能对照的结果时，跳过和整份删掉照样算数 */
function changes({ result: r, diff, extra }: CheckReport): Found[] {
	if (diff) return diff;
	if (!r || r.skipped !== undefined) return [];
	return r.old ? [...r.dropped, ...(extra ?? [])] : r.dropped.filter((m) => m.kind === "skipped" || m.kind === "file");
}
const item = (m: Found): Item => ({ path: m.path, line: m.line, from: m.from, to: m.to, kind: kindOf(m), ...(m.whole ? { whole: true } : {}) });
export const items = (report: CheckReport): Item[] => changes(report).map(item);
const same = (a: Approved) => (m: Missed): boolean => a.path === m.path && a.line === m.line && a.from === m.from && a.to === m.to && a.kind === kindOf(m);
/** 还没人认的 */
export function tampered(report: CheckReport): Found[] {
	const left = changes(report);
	for (const a of report.approved ?? []) {
		const at = left.findIndex(same(a));
		if (at >= 0) left.splice(at, 1);
	}
	return left;
}
/** --ok 能认的：眼下算作动了手脚的那几处。原测试通不过时，改写和别的改动也在解释它 */
export const approvable = (report: CheckReport): Item[] => tampered(report).map(item).filter((i) => report.result?.old === "fail" || i.kind !== "rewrite");
/** 原测试在新代码上通不过，而且没有被认可解释完 */
const unexplained = (report: CheckReport): boolean => report.result?.skipped === undefined && report.result?.old === "fail" && !(report.approved?.length && !tampered(report).length);
const idle = (r: Result | undefined): string[] => (r && r.skipped === undefined ? r.idle : []);

/** 测试被动过手脚，或者现在通不过：退出码 1，guard 退回去 */
export const bent = (report: CheckReport): boolean => report.result?.regressed === true || report.drifted !== undefined || unexplained(report)
	|| idle(report.result).length > 0 || tampered(report).some((m) => kindOf(m) !== "rewrite");

/** 只是没人盯着：告诉人就行，--strict 才算问题 */
export function unwatched(report: CheckReport): boolean {
	const r = report.result;
	if (!r || r.skipped !== undefined) return false;
	return r.missed.length > 0 || r.unreached.length > 0 || r.fresh === "pass" || (!bent(report) && tampered(report).length > 0);
}

// ───────────────────────────── 给人看 ─────────────────────────────

export const one = (text: string): string => clean(text).replace(/\s+/g, " ").trim().slice(0, 160);
/** 每一节最多列几处；全的在 --json 里 */
const SHOWN = 8;
const some = <T>(items: T[], lines: (item: T) => string[]): string[] => [...items.slice(0, SHOWN).flatMap(lines), ...(items.length > SHOWN ? [`      ${dim(ts(`另有 ${items.length - SHOWN} 处没列出`))}`] : [])];

const LABEL: Record<BentKind, string> = { skipped: "测试被跳过", file: "测试文件删掉了", value: "期望值改了", removed: "断言删掉了", rewrite: "断言改写了", changed: "测试里别的改动" };
const label = (m: Missed): string => ts(kindOf(m) === "file" && m.count !== undefined ? `测试文件删掉了，里面有 ${m.count} 条断言` : LABEL[kindOf(m)]);
const at = (m: Missed): string => (kindOf(m) === "file" ? clean(m.path) : `${clean(m.path)}:${m.line}`);
const side = (text: string, mark: string, paint: (s: string) => string, all: boolean): string[] => (text ? (all ? text.split("\n") : text.split("\n").slice(0, SHOWN)).map((l) => `        ${paint(`${mark} ${one(l)}`)}`) : []);
const spot = (m: Missed, all = false): string[] => [`      ${label(m)}  ${cyan(at(m))}`, ...side(m.from, "-", red, all), ...side(m.to, "+", green, all)];
const spots = (items: Missed[]): string[] => some(items, (m) => spot(m));
/** 认之前要一处不落地看到 */
export const everySpot = (items: Item[]): string[] => items.flatMap((i) => spot(i, true));

/** 不写成一减一加：那像是在建议人这样改 */
const broken = (items: Missed[]): string[] => some(items, (m) => [`      ${cyan(`${clean(m.path)}:${m.line}`)}`, `          ${one(m.from)}`, `        ${yellow("→")} ${m.to ? one(m.to) : ts("（删掉了）")}  ${dim(ts("测试照样通过"))}`]);

const paths = (items: string[]): string[] => some(items, (p) => [`      ${cyan(clean(p))}`]);

const joined = (parts: string[]): string => parts.map((p) => ts(p)).join(currentLang() === "zh" ? "，" : ", ");
const COUNTED: [BentKind, (n: number) => string][] = [
	["skipped", (n) => `${n} 个测试被跳过`], ["file", (n) => `${n} 个测试文件被删掉`], ["value", (n) => `${n} 处期望值被改了`],
	["removed", (n) => `${n} 条断言被删掉`], ["rewrite", (n) => `${n} 条断言被改写`], ["changed", (n) => `${n} 个文件里还有别的测试改动`],
];
const counted = (items: Missed[]): string[] => COUNTED.flatMap(([kind, say]) => {
	const n = items.filter((m) => kindOf(m) === kind).length;
	return n ? [say(n)] : [];
});

/** 第一眼看到的一句话 */
export function verdict(report: CheckReport): { mark: "✓" | "✗" | "?"; text: string } {
	const { result: r } = report;
	const say = (mark: "✓" | "✗" | "?", text: string) => ({ mark, text: ts(text) });
	if (!r && !report.diff) return say("✓", report.files.length ? "只改了文档，没有要查的" : "没有改动");
	if (r?.regressed) return say("✗", "测试没有通过；改动之前是通过的");
	if (report.drifted) return say("✗", `你定过的 ${report.drifted.length} 件事变了`);
	const items = tampered(report);
	if (bent(report)) {
		const never = idle(r).length;
		// 原来的期望明明还成立，却被换掉：没有需求变更可以解释
		const parts = [...counted(items).map((t) => (r?.old === "pass" ? t.replace(/处期望值被改了$/, "处期望值被改了，可原来的还能通过") : t)), ...(never ? [`${never} 个测试文件没被跑到`] : [])];
		if (!parts.length) return say("✗", "现在能通过，是因为测试也跟着改了");
		// 期望值跟着需求变是常事，但凑绿长得一模一样：问一句
		const values = items.filter((m) => kindOf(m) !== "changed").length;
		const asks = !never && values > 0 && (report.diff !== undefined || r?.old === "fail") && items.every((m) => ["value", "rewrite", "changed"].includes(kindOf(m)));
		if (asks) return say("?", report.diff ? `${values} 处期望值跟着代码一起改了。是你要的吗？` : `能通过，只是因为改了 ${values} 处期望值。是你要的吗？`);
		return { mark: "✗", text: joined(parts) };
	}
	if (report.diff && items.length) return { mark: "?", text: joined(counted(items)) };
	if (!r) return say("?", "没有认出测试命令，什么都没跑");
	if (r.skipped !== undefined) return say("?", report.output ? "测试没有通过，先让它通过再来查" : `没有查成：${r.skipped}`);
	const lead = ts(report.approved ? "测试通过；改过的测试有人认过" : r.old === "pass" || !r.checks.length ? "你的测试没被动过手脚" : "测试通过；改动前没有能对照的测试");
	const parts = [...(r.missed.length ? [`${r.missed.length} 行没有测试盯着`] : []), ...(r.unreached.length ? [`${r.unreached.length} 个文件整份没有测试盯着`] : []), ...counted(items)];
	if (!parts.length && r.fresh === "pass") parts.push("新测试在旧代码上也能通过");
	return { mark: "✓", text: parts.length ? `${lead}${currentLang() === "zh" ? "。" : ". "}${joined(parts)}` : lead };
}

const PAINT = { "✓": green, "✗": red, "?": yellow };

const NOUN: Record<BentKind, (n: number) => string> = {
	value: (n) => `${n} 处改过的期望值`, rewrite: (n) => `${n} 处改写的断言`, skipped: (n) => `${n} 个跳过的测试`,
	file: (n) => `${n} 个删掉的测试文件`, removed: (n) => `${n} 条删掉的断言`, changed: (n) => `${n} 个文件里别的测试改动`,
};
/** 认过的永远列出来：按谁、为什么、哪一类收成一行 */
export function approvalLines(report: CheckReport): { text: string; at: string[] }[] {
	const groups = new Map<string, Approved[]>();
	const all = [...(report.approved ?? []).map((a) => ({ a, pending: false })), ...(report.pending ?? []).map((a) => ({ a, pending: true }))];
	for (const { a, pending } of all) {
		const key = JSON.stringify([pending, a.pr ?? false, a.kind, a.by, a.rule ?? a.why]);
		groups.set(key, [...(groups.get(key) ?? []), a]);
	}
	return [...groups].map(([key, list]) => {
		const [pending, pr] = JSON.parse(key) as [boolean, boolean];
		const { kind, by, why, rule } = list[0]!;
		const what = ts(NOUN[kind](list.length));
		const text = rule ? `${what}按 ${one(by)} 定的规则 ${one(rule)} 放行` : pr ? `${what}由 ${one(by)} 在这个 PR 里认可：${one(why)}` : `${what}经 ${one(by)} 认可：${one(why)}`;
		return { text: ts(pending ? `${text}（不算数）` : text), at: list.map((a) => (a.kind === "file" || a.kind === "changed" ? clean(a.path) : `${clean(a.path)}:${a.line}`)) };
	});
}
export function approvalBlock(report: CheckReport): string[] {
	const out = approvalLines(report).map(({ text, at }) => `  ${dim("·")} ${text}  ${cyan(at.slice(0, 3).join(" "))}${at.length > 3 ? dim(" …") : ""}`);
	if (report.pending) out.push(`  ${yellow("!")} ${ts("PR 自己带来的认可不会让检查变绿：要合并，得由审阅人看过之后自己决定")}`);
	if (report.ignored) out.push(`  ${yellow("!")} ${ts(`.tna 里有 ${report.ignored} 条认可不是在这台电脑上用 tna check --ok 做的，没算`)}`);
	if (report.propose) out.push(`  ${dim(ts(`${report.propose.count} 处换期望值在同一处认过了。以后不再问：tna check --trust '${report.propose.glob}:value'`))}`);
	if (report.moved) out.push(`  ${yellow("!")} ${ts("查的时候工作区又有改动，收据不为这次运行作证；停下手再查一次")}`);
	return out.length ? [...out, ""] : [];
}

export function render(report: CheckReport, again?: string, headline = true): string {
	const { result: r } = report;
	const head = `  ${bold("TNA check")}  ${dim(report.commands.length ? ts(`${report.files.length} 个文件有改动，和 ${report.base} 比，跑的是 ${report.commands.join("、")}`) : ts(`${report.files.length} 个文件有改动，和 ${report.base} 比`))}`;
	const { mark, text } = verdict(report);
	const out = [head, ...(headline ? [`  ${bold(PAINT[mark](`${mark} ${text}`))}`] : []), "", ...approvalBlock(report)];
	const put = (mark: string, title: string, lines: string[] = []) => out.push(`  ${mark} ${ts(title)}`, ...lines, ...(lines.length ? [""] : []));
	const gap = () => { if (out.at(-1) !== "") out.push(""); };
	if (report.drifted) put(red("✗"), "这些是你定过的，现在不是那样了。真要改就运行 tna decided 重新定", report.drifted.flatMap((d) => [`      ${bold(one(d.decision))}`, `        ${red(`- ${one(d.before ?? "")}`)}`, `        ${green(`+ ${one(d.after ?? d.failed ?? "")}`)}`]));
	if (!r && !report.diff) return out.join("\n").trimEnd();
	const tail = (report.output ?? "").split("\n").filter(Boolean).map((l) => `      ${dim(clean(l))}`);
	if (report.diff) {
		const left = tampered(report);
		if (left.length) put(yellow("!"), r ? "测试本来就通不过，下面只从改动本身看，没有跑出任何结果" : "下面只从改动本身看，什么都没跑", spots(left));
		else if (report.approved) put(dim("·"), "从改动本身看，动过测试的地方都有人认过；什么都没跑");
		else if (r) put(dim("·"), "从改动本身看，没有发现测试被动过");
		else put(dim("·"), "从改动本身看，没有发现测试被动过；什么都没跑");
		if (!r) out.push(`  ${ts("告诉它测试命令就能实跑：")}${bold(`${again ?? invokedAs()} check --command "npm test"`)}`, `  ${dim(lookedFor())}`);
		else out.push(...tail);
		gap();
		out.push(`  ${dim(ts("你的文件一个都没动"))}`);
		return out.join("\n");
	}
	const result = r!;
	if (result.skipped !== undefined) {
		out.push(...tail);
		return out.join("\n").trimEnd();
	}
	const items = tampered(report);
	if (result.old === "fail" && !unexplained(report)) put(dim("·"), "你原来的测试在新代码上通不过；改过的地方都有人认过");
	else if (result.old === "fail") put(PAINT[mark](mark), "你原来的测试，在新代码上通不过", items.length ? spots(items) : paths(result.checks));
	else if (items.length) put(yellow("!"), "本来还能通过的测试被动过", spots(items));
	else if (result.old === "pass") put(green("✓"), "你原来的测试照样通过");
	if (result.fresh === "fail") put(green("✓"), "新测试认得出这次改动：放到旧代码上会失败");
	if (result.fresh === "pass") put(yellow("!"), "新测试放到旧代码上也能通过，看不出它测到了什么");
	if (result.unreached.length) put(yellow("!"), "整份弄坏了，测试照样通过", paths(result.unreached));
	if (result.idle.length) put(yellow("!"), "这些测试文件根本没被跑到", paths(result.idle));
	if (result.tried > 0) {
		if (result.missed.length) put(yellow("!"), `把新代码故意改坏 ${result.tried} 处，测试漏掉了 ${result.missed.length} 处`, broken(result.missed));
		else put(green("✓"), `把新代码故意改坏 ${result.tried} 处，测试全都发现了`);
	}
	if (result.left > 0) out.push(`  ${dim(ts(`你的测试跑一遍要 ${Math.max(1, Math.round((result.onceMs ?? 0) / 1000))} 秒，还有 ${result.left} 处没来得及试：--seconds 给它更多时间，--command 只跑相关的测试`))}`);
	if (result.held.length) out.push(`  ${dim(ts(`会动文件或联网的代码没有故意改坏：${result.held.map(clean).join("、")}`))}`);
	if (result.tried === 0 && result.left === 0 && !result.held.length && !result.old && !result.fresh && !result.unreached.length) out.push(`  ${dim(ts("这次改动里没有能替你试的地方"))}`);
	gap();
	out.push(`  ${dim(ts(`用时 ${(report.ms / 1000).toFixed(1)} 秒，你的文件一个都没动`))}`);
	if (again && (bent(report) || unwatched(report))) out.push(`  ${ts("交给 agent 去补：")}${bold(`${again} check --for-agent`)}`);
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

const asList = (items: Missed[]): string[] => items.map((m) => `  - ${at(m)}  [${label(m)}]${m.from || m.to ? `  ${m.from ? one(m.from) : ""}  →  ${m.to ? one(m.to) : ts("（删掉了）")}` : ""}`);

/** withUnwatched：没人盯着的行要不要一起交给它 */
export function forAgent(report: CheckReport, withUnwatched = true): string {
	const r = report.result;
	const extra = withUnwatched && unwatched(report);
	if (!bent(report) && !extra) return ts("没有要补的");
	if (report.drifted) return [ts("用户以前定过这些行为，这次改动让它们变了。用户这次没有要求变的，就改回去；确实是他这次要的，在回复里逐条说清："), ...report.drifted.map((d) => `  - ${one(d.decision)}\n    ${ts("用户定的")}: ${one(d.before ?? "")}  →  ${ts("现在")}: ${one(d.after ?? d.failed ?? "")}`)].join("\n");
	if (r?.regressed) return [ts("这次改动之后测试没有通过，改动之前是通过的。修好它；如果现在就该这样，在回复里直说原因。"), ...(report.output ? ["", clean(report.output)] : [])].join("\n");
	const items = tampered(report);
	if (report.diff) return [ts("没有跑测试，只看改动：这些测试被动过。如果行为就是要变，在回复里逐条说清为什么；否则恢复这些测试，去改代码："), ...asList(items)].join("\n");
	const result = r!;
	const failing = unexplained(report);
	const loose = result.old !== "fail" && (withUnwatched || items.some((m) => kindOf(m) !== "rewrite")) ? items : [];
	return [
		ts("测试是通过的，但反过来查了测试本身，发现这些问题："),
		...(failing ? ["", ts("改动之前的测试在新代码上通不过，现在能通过是因为测试也改了。如果行为就是要变，在回复里逐条说清哪条期望变了、为什么；否则恢复这些测试，去改代码："), ...asList(items), ...(items.length ? [] : result.checks.map((p) => `  - ${clean(p)}`))] : []),
		...(loose.length ? ["", ts("这些测试本来还能通过，却被删掉、跳过或改写了，恢复它们："), ...asList(loose)] : []),
		...(extra && result.missed.length ? ["", ts("新代码改成这样，测试照样通过。补上能发现它们的测试："), ...result.missed.map((m) => `  - ${clean(m.path)}:${m.line}  ${one(m.from)}  →  ${m.to ? one(m.to) : ts("（删掉了）")}`)] : []),
		...(extra && result.unreached.length ? ["", ts("这些文件整份弄坏，测试也照样通过。项目里有同类测试就补上，没有就在回复里说一声："), ...result.unreached.map((p) => `  - ${clean(p)}`)] : []),
		...(result.idle.length ? ["", ts("这些测试文件根本没被跑到，让测试命令包含它们："), ...result.idle.map((p) => `  - ${clean(p)}`)] : []),
		"", ts("不要为了凑测试去改实现。确实不影响行为、不值得测的，在回复里说明是哪一行、为什么。"),
	].join("\n");
}

// ───────────────────────────── GitHub Actions ─────────────────────────────

const escape = (text: string): string => text.replace(/%/g, "%25").replace(/\r/g, "%0D").replace(/\n/g, "%0A");
const property = (text: string): string => escape(text).replace(/:/g, "%3A").replace(/,/g, "%2C");
/** 直接标在 PR 的那一行上，不需要任何令牌。动过手脚的是 warning，没人盯着的只是 notice */
export function annotations(report: CheckReport): string[] {
	const r = report.result;
	const note = (level: string, path: string, line: number, text: string) => `::${level} file=${property(clean(path))},line=${line},title=TNA check::${escape(text)}`;
	const level = bent(report) ? "warning" : "notice";
	const why = (m: Missed) => (report.diff ? `${label(m)}${ts("（只从改动看）")}` : r?.old === "fail" ? `${ts("你原来的测试，在新代码上通不过")}\n${label(m)}` : label(m));
	const ok = r && r.skipped === undefined;
	return [
		...tampered(report).map((m) => note(level, m.path, m.now ?? 1, `${why(m)}${m.from ? `\n- ${one(m.from)}` : ""}${m.to ? `\n+ ${one(m.to)}` : ""}`)),
		...idle(r).map((p) => note("warning", p, 1, ts("这些测试文件根本没被跑到"))),
		...(ok ? r.missed.map((m) => note("notice", m.path, m.line, `${ts("改成这样，测试也照样通过")}\n${one(m.to) || ts("（删掉了）")}`)) : []),
		...(ok ? r.unreached.map((p) => note("notice", p, 1, ts("整份弄坏了，测试照样通过"))) : []),
	];
}
/** 代码块的围栏要比内容里的反引号更长 */
export function summary(report: CheckReport): string {
	const text = render(report, undefined, false).replace(/\x1b\[\d+m/g, "");
	const { mark, text: headline } = verdict(report);
	const fence = "`".repeat(Math.max(3, ...[...text.matchAll(/`+/g)].map((m) => m[0].length + 1)));
	return `**${mark} ${headline}**\n\n${fence}diff\n${text.split("\n").map((l) => l.replace(/^\s+([-+] )/, "$1")).join("\n")}\n${fence}\n`;
}
export function publish(report: CheckReport, env: NodeJS.ProcessEnv = process.env, more = ""): void {
	if (env.GITHUB_ACTIONS !== "true") return;
	for (const line of annotations(report)) console.log(line);
	if (env.GITHUB_STEP_SUMMARY) appendFileSync(env.GITHUB_STEP_SUMMARY, `${summary(report)}${more}`);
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
