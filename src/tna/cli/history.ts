/**
 * `tna check --history`：翻仓库自己的提交历史，找出「代码改了、测试的期望也跟着改了」的地方。什么都不运行。
 * 判断不了该不该改，只负责把最值得回头看的几个提交排在前面。
 */
import { spawnSync } from "node:child_process";
import { randomUUID } from "node:crypto";
import { posix } from "node:path";
import { ts } from "../../../web/tna/i18n.js";
import { type Bent, bentTests, loosens } from "../evidence/bent.ts";
import { parseDiff } from "../review/diff.ts";
import { classifyFile } from "../review/risk.ts";
import { CheckProblem, gitEnv, one } from "./check.ts";
import { bold, clean, cyan, dim, green, red, yellow } from "./render.ts";

const MAX_BYTES = 48 * 1024 * 1024;
const TIMEOUT_MS = 10_000;
const SHOWN = 5;

/** loosened 期望放宽了；changed 换了 */
export type Weight = "loosened" | "changed";
export type Finding = Bent & { weight?: Weight };
export interface HistoryCommit { sha: string; short: string; date: string; subject: string; agent?: string; findings: Finding[] }
export interface HistoryReport {
	/** 实际读了多少个提交 */
	commits: number;
	/** 太大或太慢，没有读到要求的数量 */
	capped: boolean;
	/** 其中动过测试的 */
	testCommits: number;
	/** 值得回头看的，最可疑的在前 */
	flagged: HistoryCommit[];
}

/** 目录里的数据、说明、快照不是测试；.gitignore、图片不是代码 */
const CODE = /\.(?:[cm]?[jt]sx?|py|go|rb|java|kt|rs|php|cs|swift|scala|c|cc|cpp|h|hpp|vue|svelte|ex|exs|dart|html|css)$/i;
const DATA_DIR = /(^|\/)(__snapshots__|fixtures|testdata)\//i;
const isTest = (path: string): boolean => CODE.test(path) && !DATA_DIR.test(path) && classifyFile(path) === "test";
const isSource = (path: string): boolean => CODE.test(path) && classifyFile(path) === "source";

/** 人也叫 Claude、Devin、Jules：只认机器人的邮箱，或者人名里不会出现的写法 */
const AGENTS: [string, string][] = [["claude", "Claude"], ["codex", "Codex"], ["cursor", "Cursor"], ["copilot", "Copilot"], ["devin", "Devin"], ["aider", "Aider"], ["opencode", "opencode"], ["gemini", "Gemini"], ["jules", "Jules"], ["amp", "Amp"]];
const BOT_MAIL = /\[bot\]|@(?:[\w-]+\.)*(?:anthropic\.com|openai\.com|cursor\.(?:com|sh)|devin\.ai|cognition\.ai|aider\.chat|opencode\.ai|ampcode\.com)>/i;
const BOT_NAME = /^(?:claude(?: code| (?:opus|sonnet|haiku|fable)\b.*)|codex|cursor(?: ?agent)?|(?:github )?copilot|devin ai|aider|opencode|gemini(?: cli| code assist)|amp)\s*(?:<|$)|\(aider\)/i;
function agentOf(author: string, body: string): string | undefined {
	const trailers = body.split("\n").flatMap((l) => /^\s*co-authored-by:\s*(.+)$/i.exec(l)?.[1] ?? []);
	const who = [...trailers, author].filter((id) => BOT_MAIL.test(id) || BOT_NAME.test(id.trim()));
	const made = body.split("\n").filter((l) => /^\W*generated (?:with|by)\b/i.test(l));
	const text = [...who, ...made].join("\n");
	return AGENTS.find(([word]) => new RegExp(`\\b${word}\\b`, "i").test(text))?.[1];
}

const CALL = /(?<![\w.])(assert(?:\.\w+)?|assert[A-Z]\w*|expect)\s*\(/;
const STRING = /(["'`])(?:\\.|(?!\1)[^\\])*\1/g;
/** 一行里的断言拆成：前面的部分、调用名、参数、后面的部分。写不全在一行的认不出 */
function call(text: string): { head: string; name: string; args: string[]; tail: string } | undefined {
	const code = text.replace(STRING, (s) => `"${"_".repeat(s.length - 2)}"`);
	const m = CALL.exec(code);
	if (!m) return undefined;
	const args: string[] = [];
	for (let i = m.index + m[0].length, from = i, depth = 0; i < code.length; i++) {
		const c = code[i]!;
		if ("([{".includes(c)) depth++;
		else if (depth > 0 && ")]}".includes(c)) depth--;
		else if (depth === 0 && (c === "," || c === ")")) {
			args.push(text.slice(from, i).trim());
			from = i + 1;
			if (c === ")") return { head: text.slice(0, m.index), name: m[1]!, args, tail: text.slice(i + 1) };
		}
	}
	return undefined;
}

/** 写死的一个值；全大写的常量名 */
const LITERAL = /^(?:-?\d[\w.]*|(["'`])[^"'`]*\1)$/;
const NAMED = /^[A-Z][A-Z0-9_]*$/;
const literals = (text: string): string[] => (text.match(/(["'`])(?:\\.|(?!\1)[^\\])*\1|\b\d[\w.]*|\b(?:true|false|null|undefined|None|True|False|nil)\b/g) ?? []).map((v) => v.replace(/["'`]/g, '"'));

/**
 * 换值的那一行到底换了什么。多半没事的不算：只改了说明文字、只升了版本号、把写死的值换成同名常量、
 * 期望没变而变的是喂进去的东西、原来的值都还在只是多了几项。
 */
function weigh(from: string, to: string): Weight | undefined {
	if (loosens(from, to)) return "loosened";
	const bumped = (text: string) => text.replace(/(?<=[-@^~]v?|\bv)\d+(?:\.\d+)+/g, "#");
	if (bumped(from) === bumped(to)) return undefined;
	const a = call(from);
	const b = call(to);
	if (a && b && a.name === b.name) {
		if (a.name === "expect") {
			if (a.tail === b.tail) return undefined;
		} else {
			// 第几个参数起是说明文字
			const said = /^assert(?:\.ok|True)?$/.test(a.name) ? 1 : 2;
			const core = (args: string[]) => args.slice(0, said).join("\0");
			// 断言没动、前面的部分变了：多半是循环喂进去的那一串换了
			if (core(a.args) === core(b.args)) return undefined;
			if (said === 2 && a.args[1] !== undefined && a.args[1] === b.args[1]) return undefined;
			if (said === 2 && a.args[0] === b.args[0] && LITERAL.test(a.args[1] ?? "") && NAMED.test(b.args[1] ?? "")) return undefined;
		}
	}
	const old = literals(from);
	const left = literals(to);
	const longer = left.length > old.length;
	const kept = old.every((v) => left.includes(v) && left.splice(left.indexOf(v), 1));
	return old.length > 0 && kept && longer ? undefined : "changed";
}

/** 越靠前越可疑 */
const suspicion = (f: Finding): number => (f.kind === "skipped" ? 0 : f.kind === "file" ? 1 : f.weight === "loosened" ? 2 : f.weight === "changed" ? 3 : 4);

/** 超过大小或时间就停下，已经读到的照样用 */
function read(root: string, maxBytes: number, args: string[], input?: string): { text: string; capped: boolean } {
	const r = spawnSync("git", ["-C", root, "-c", "core.quotepath=off", ...args], { encoding: "utf8", env: gitEnv(), maxBuffer: maxBytes, timeout: TIMEOUT_MS, ...(input === undefined ? {} : { input }) });
	const code = (r.error as NodeJS.ErrnoException | undefined)?.code;
	if (code === "ENOBUFS" || code === "ETIMEDOUT") return { text: r.stdout ?? "", capped: true };
	if (r.error || r.status !== 0) throw new CheckProblem(r.error?.message ?? clean(r.stderr).trim());
	return { text: r.stdout, capped: false };
}
const PLAIN = ["--no-show-signature", "--no-notes", "--no-color", "--no-ext-diff", "--no-textconv", "--ignore-submodules", "-M"];

interface Commit extends Omit<HistoryCommit, "findings"> { tests: string[]; source: boolean; deletesSource: boolean }

export function scanHistory(dir: string, options: { commits?: number; maxBytes?: number } = {}): HistoryReport {
	const { commits = 300, maxBytes = MAX_BYTES } = options;
	const probe = spawnSync("git", ["-C", dir, "rev-parse", "--show-toplevel"], { encoding: "utf8", env: gitEnv() });
	if (probe.status !== 0) throw new CheckProblem(`不是 git 仓库：${dir}`);
	const root = probe.stdout.trim();
	if (spawnSync("git", ["-C", root, "rev-parse", "-q", "--verify", "HEAD"], { env: gitEnv() }).status !== 0) throw new CheckProblem("这个仓库还没有任何提交，没有可以对比的「改动前」");

	// 第一遍只要文件名：多数提交到这里就能排除，补丁只取测试文件的
	const mark = `tna-${randomUUID()}`;
	const list = read(root, maxBytes, ["log", "--no-merges", "-n", String(commits), "-z", "--name-status", ...PLAIN, `--format=${mark}%x00%H%x00%h%x00%as%x00%an <%ae>%x00%s%x00%B%x00`, "HEAD", "--"]);
	const chunks = list.text.split(`${mark}\0`).slice(1);
	if (list.capped) chunks.pop();
	const all: Commit[] = chunks.map((chunk) => {
		const [sha = "", short = "", date = "", author = "", subject = "", body = "", ...names] = chunk.split("\0");
		const agent = agentOf(author, body);
		const c: Commit = { sha, short, date, subject: one(subject).length > 72 ? `${one(subject).slice(0, 71)}…` : one(subject), ...(agent ? { agent } : {}), tests: [], source: false, deletesSource: false };
		for (let i = 0; i < names.length;) {
			const status = names[i++]!.replace(/^\n/, "");
			if (!status) continue;
			const paths = names.slice(i, (i += /^[RC]/.test(status) ? 2 : 1));
			if (paths.some(isTest)) c.tests.push(...paths);
			if (paths.some(isSource)) c.source = true;
			if (status === "D" && isSource(paths[0]!)) c.deletesSource = true;
		}
		return c;
	});

	const candidates = all.filter((c) => c.source && c.tests.length > 0);
	let done = all.length;
	let capped = list.capped;
	const patches = new Map<string, string>();
	if (candidates.length) {
		// git 逐个比对路径，几千个就要好几秒：多了按目录给，再多就不限
		let paths = [...new Set(candidates.flatMap((c) => c.tests))].filter((p) => !p.includes("\n"));
		if (paths.length > 100) paths = [...new Set(paths.map((p) => posix.dirname(p)))];
		if (paths.length > 100) paths = [];
		const out = read(root, maxBytes, ["--literal-pathspecs", "log", "--no-walk=unsorted", "--stdin", "-p", "--src-prefix=a/", "--dst-prefix=b/", ...PLAIN, `--format=${mark}%x00%H%x00`], [...candidates.map((c) => c.sha), "--", ...paths, ""].join("\n"));
		const got = out.text.split(`${mark}\0`).slice(1);
		if (out.capped) got.pop();
		for (const chunk of got) {
			const end = chunk.indexOf("\0");
			patches.set(chunk.slice(0, end), chunk.slice(end + 1).replace(/^\n+/, ""));
		}
		if (out.capped) {
			capped = true;
			done = all.indexOf(candidates.find((c) => !patches.has(c.sha))!);
		}
	}

	const flagged: (HistoryCommit & { size: number })[] = [];
	for (const c of candidates) {
		const patch = patches.get(c.sha);
		if (patch === undefined) continue;
		let files;
		try {
			files = parseDiff(patch);
		} catch {
			continue;
		}
		const findings: Finding[] = bentTests(files, isTest).flatMap((f): Finding[] => {
			// 源码删了，它的测试跟着删是正常的清理
			if (f.kind === "rewrite" || (c.deletesSource && (f.kind === "file" || f.kind === "removed"))) return [];
			if (f.kind !== "value") return [f];
			const weight = weigh(f.from, f.to);
			return weight ? [{ ...f, weight }] : [];
		}).sort((a, b) => suspicion(a) - suspicion(b));
		if (!findings.length) continue;
		const size = files.reduce((n, f) => n + f.hunks.reduce((m, h) => m + h.lines.filter((l) => l.kind !== "context").length, 0), 0);
		const { tests: _, source: __, deletesSource: ___, ...rest } = c;
		flagged.push({ ...rest, findings, size });
	}
	// 排序是稳定的：同分时保持从新到旧
	flagged.sort((a, b) => Number(!a.agent) - Number(!b.agent) || suspicion(a.findings[0]!) - suspicion(b.findings[0]!) || a.size - b.size);
	return { commits: done, capped, testCommits: all.slice(0, done).filter((c) => c.tests.length > 0).length, flagged: flagged.map(({ size: _, ...c }) => c) };
}

const WIDTH = 100;
/** 长行从两边开始不一样的地方附近截起，不然截图里看不出改了什么 */
function crop(text: string, other: string): string {
	const flat = (s: string) => clean(s).replace(/\s+/g, " ").trim();
	const line = flat(text);
	const against = flat(other);
	let same = 0;
	while (same < line.length && line[same] === against[same]) same++;
	const from = line.length > WIDTH && same > WIDTH / 2 ? same - 30 : 0;
	return `${from ? "…" : ""}${line.slice(from, from + WIDTH)}${line.length > from + WIDTH ? "…" : ""}`;
}

function show(f: Finding): string[] {
	const at = `        ${cyan(f.kind === "file" ? one(f.path) : `${one(f.path)}:${f.now ?? f.line}`)}`;
	if (f.kind === "file") return [`${at}  ${ts(`测试文件删掉了，原有 ${f.count} 条断言`)}`];
	return [f.kind === "skipped" ? `${at}  ${yellow(ts("测试被跳过"))}` : at, ...(f.from ? [`          ${red(`- ${crop(f.from, f.to)}`)}`] : []), ...(f.to ? [`          ${green(`+ ${crop(f.to, f.from)}`)}`] : [])];
}

export function renderHistory(report: HistoryReport, again: string): string {
	const { commits, testCommits, flagged } = report;
	const out = [`  ${bold("TNA check --history")}  ${dim(ts(`读了 ${commits} 个提交，${testCommits} 个动过测试`))}`, ""];
	if (report.capped) out.push(`  ${dim(ts(`历史太大，只读到最近 ${commits} 个提交`))}`, "");
	if (!flagged.length) {
		out.push(`  ${green("✓")} ${ts(testCommits ? `读过的 ${commits} 个提交里，没有值得回头看的测试改动` : `读过的 ${commits} 个提交都没动过测试`)}`, "");
		out.push(`  ${ts("查现在的改动：")}${bold(`${again} check`)}`);
		return out.join("\n");
	}
	const top = flagged.slice(0, SHOWN);
	const title = flagged.length > top.length ? `${flagged.length} 个提交里挑出 ${top.length} 个值得再看一眼。每个都改了代码，也改了测试的期望` : `${flagged.length} 个提交值得再看一眼。每个都改了代码，也改了测试的期望`;
	out.push(`  ${yellow("!")} ${ts(title)}`, "");
	for (const c of top) {
		out.push(`      ${bold(clean(c.short))}  ${dim(clean(c.date))}  ${c.agent ? `${yellow(c.agent)}  ` : ""}${c.subject}`);
		out.push(...c.findings.slice(0, 2).flatMap(show), "");
	}
	out.push(`  ${ts("改测试常常是对的。这几个值得确认一下：")}git show ${clean(top[0]!.short)}`);
	out.push(`  ${ts("下一次在发生时就抓住：")}${bold(`${again} guard`)}`);
	return out.join("\n");
}
