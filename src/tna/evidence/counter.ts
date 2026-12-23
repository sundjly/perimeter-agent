/**
 * 反证：检查通过了，不等于检查管用。在工作区的副本里反过来问三件事——
 *
 *   1. 改动前的检查，跑改动后的代码，还过不过？过，说明没有靠改测试凑绿。
 *   2. 改动后的检查，跑改动前的代码，会不会挂？会，说明新测试真的认得出这次改动。
 *   3. 把新代码故意改坏一处，有没有检查发现？没有的那几行，才是人真正要看的。
 *
 * 只动副本，任务工作区一个字节都不碰。所有命令都是人在契约里确认过的那几条。
 */
import type { ExecResult } from "../orchestrator/ports.ts";
import type { DiffFile } from "../review/diff.ts";

/** 工作区的一份副本 */
export interface Fork {
	/** 副本在沙箱里：改坏的代码伤不到这台电脑 */
	sandboxed: boolean;
	/** null = 没有这个文件；不是普通的文本文件、出了副本、太大的返回 undefined */
	read(path: string): Promise<string | null | undefined>;
	/** null = 删掉 */
	write(path: string, text: string | null): Promise<void>;
	exec(command: string, timeoutMs: number): Promise<ExecResult>;
	close(): Promise<void>;
}

export interface Missed { path: string; line: number; from: string; to: string }

export interface CounterInfo {
	repo: string;
	/** 这次动过的检查文件：测试、测试配置、写着检查命令的清单 */
	checks: string[];
	/** 改动前的检查跑改动后的代码 */
	old?: "pass" | "fail";
	/** 改动后的检查跑改动前的代码；pass 说明新测试认不出这次改动 */
	fresh?: "pass" | "fail";
	/** 被删掉或改写的旧断言。old 为 pass：它们还能过，动它们只会让检查变松；为 fail：人要看的就是这几条 */
	dropped: Missed[];
	/** 弄坏了检查照样过的测试文件：根本没被跑到 */
	idle: string[];
	/** 整份弄坏了检查照样过的源码文件 */
	unreached: string[];
	/** 故意改坏了几处、被发现几处 */
	tried: number;
	caught: number;
	missed: Missed[];
	/** 时间用完、没来得及试的处数 */
	left: number;
	/** 会删东西、起进程、连外网的源码，没有沙箱时不故意改坏 */
	held: string[];
	/** 副本里的检查确实在跑副本里的代码 */
	live: boolean;
	/** 没做成的原因；有它时其余结论都不作数 */
	skipped?: string;
}

const C_LIKE = /\.(ts|tsx|js|jsx|mjs|cjs|mts|cts|java|kt|go|rs|c|cc|cpp|h|hpp|cs|swift|scala|php|dart)$/i;
const PYTHON = /\.py$/i;
const RUBY = /\.rb$/i;
const isCode = (path: string): boolean => C_LIKE.test(path) || PYTHON.test(path) || RUBY.test(path);

/** 命中就不在没有沙箱的电脑上故意改坏它：条件一反，删的可能就是别的东西 */
const HAZARD = /\b(rm|rmdir|rmSync|unlink|unlinkSync|rimraf|removeSync|rmtree|shutil|remove_all|RemoveAll|deleteFile|writeFile(Sync)?|writeFileSync|createWriteStream|truncate(Sync)?|rename(Sync)?|child_process|node:fs|fs\/promises|execSync|execFile(Sync)?|spawn(Sync)?|fork|subprocess|os\.system|os\.remove|Runtime\.getRuntime|ProcessBuilder|os\/exec|fetch|axios|requests|urllib|httpx?|net\/http|node:net|socket|smtp|sendMail|process\.kill)\b|\brequire\(["']fs["']\)|\bfrom ["']fs["']|\b(DROP|TRUNCATE)\s+(TABLE|DATABASE)\b|\bDELETE\s+FROM\b/i;

/** 把字符串与注释抹成空格，长度不变：只在真正的代码上动手 */
export function maskCode(text: string, path: string): string {
	const hash = !C_LIKE.test(path);
	const out = text.split("");
	const blank = (from: number, to: number) => { for (let i = from; i < to; i++) if (out[i] !== "\n") out[i] = " "; };
	let i = 0;
	while (i < text.length) {
		const rest = text.slice(i, i + 3);
		let end = -1;
		if (hash && (rest === '"""' || rest === "'''")) {
			const close = text.indexOf(rest, i + 3);
			end = close < 0 ? text.length : close + 3;
		} else if (hash ? text[i] === "#" : rest.startsWith("//")) {
			const close = text.indexOf("\n", i);
			end = close < 0 ? text.length : close;
		} else if (!hash && rest.startsWith("/*")) {
			const close = text.indexOf("*/", i + 2);
			end = close < 0 ? text.length : close + 2;
		} else if (text[i] === '"' || text[i] === "'" || text[i] === "`") {
			const quote = text[i]!;
			let j = i + 1;
			while (j < text.length && text[j] !== quote && (quote === "`" || text[j] !== "\n")) j += text[j] === "\\" ? 2 : 1;
			end = Math.min(text.length, j + (text[j] === quote ? 1 : 0));
		}
		if (end < 0) i++;
		else {
			blank(i, end);
			i = end;
		}
	}
	return out.join("");
}

const SWAPS: [RegExp, string][] = [
	[/===/, "!=="], [/!==/, "==="], [/(?<![=!<>])==(?!=)/, "!="], [/!=(?!=)/, "=="],
	[/(?<!<)<=(?!=)/, "<"], [/(?<![>=])>=(?!=)/, ">"], [/(?<=\s)<(?=\s)/, "<="], [/(?<=\s)>(?=\s)/, ">="],
	[/&&/, "||"], [/\|\|/, "&&"],
	[/(?<=\s)\+(?=\s)/, "-"], [/(?<=\s)-(?=\s)/, "+"], [/(?<=\s)\*(?=\s)/, "/"], [/(?<=\s)\/(?=\s)/, "*"],
	[/\btrue\b/, "false"], [/\bfalse\b/, "true"], [/\bTrue\b/, "False"], [/\bFalse\b/, "True"],
	// 只动参与比较、计算、赋值的数：参数里的长度上限之类，改一改没人在乎
	[/(?<=(?:[<>*\/+%-]|[=!<>]==?|[^=!<>]=|\breturn)\s)\d+(?![\w.])/, "+1"],
];
const PYTHON_SWAPS: [RegExp, string][] = [[/(?<=\s)and(?=\s)/, "or"], [/(?<=\s)or(?=\s)/, "and"], [/\bnot\s+(?=\w)/, ""]];

/** 改了也不影响行为，或者改了只会编译不过的行 */
const INERT = /^\s*(import|from|export\s+(\*|\{)|package|use|using|#include|require|interface|type|declare|@\w+|\/\/|\*)\b|\b(console|logger?|log|logging|debug|print|println|printf)\b\s*[.(]/i;

const balanced = (s: string): boolean => {
	let depth = 0;
	for (const c of s) {
		if (c === "(") depth++;
		else if (c === ")" && --depth < 0) return false;
	}
	return depth === 0;
};

/** 一行能怎么改坏，最可能露馅的排前面；不改动格式，不产生语法错误 */
export function breakLine(line: string, masked: string, path: string): string[] {
	if (!masked.trim() || INERT.test(masked)) return [];
	const out: string[] = [];
	for (const [pattern, to] of PYTHON.test(path) ? [...SWAPS, ...PYTHON_SWAPS] : SWAPS) {
		const m = pattern.exec(masked);
		if (!m) continue;
		out.push(line.slice(0, m.index) + (to === "+1" ? String(Number(m[0]) + 1) : to) + line.slice(m.index + m[0].length));
	}
	const js = /\.[mc]?[jt]sx?$/i.test(path);
	const ret = js ? /^(\s*(?:.*\s)?return\s+)(?!undefined\b|null\b|;)(\S.*?)(;?\s*)$/.exec(masked) : PYTHON.test(path) ? /^(\s*return\s+)(?!None\b)(\S.*?)(\s*)$/.exec(masked) : null;
	// 跨行的返回值只看得到开头，换掉它会剩半截
	if (ret && balanced(ret[2]!) && !/[[{(,=&|?:+-]$|=>/.test(ret[2]!.trim()) && balanced(ret[1]!)) out.push(line.slice(0, ret[1]!.length) + (js ? "undefined" : "None") + ret[3]!.trimEnd());
	const cond = js ? /^(\s*(?:\}\s*else\s+)?if\s*\()(.*)(\)\s*(?:\{|return\b.*|continue;|break;|throw\b.*)\s*)$/.exec(masked) : PYTHON.test(path) ? /^(\s*(?:el)?if\s+)(.*)(:\s*)$/.exec(masked) : null;
	if (cond && balanced(cond[2]!)) {
		const at = cond[1]!.length;
		const inner = line.slice(at, at + cond[2]!.length);
		out.push(line.slice(0, at) + (js ? `!(${inner})` : `not (${inner})`) + line.slice(at + inner.length));
	}
	const call = js ? /^(\s*)((?:await\s+)?[\w$][\w$.]*\(.*\);)\s*$/.exec(masked) : PYTHON.test(path) ? /^(\s*)(\w[\w.]*\(.*\))\s*$/.exec(masked) : null;
	if (call && balanced(call[2]!)) out.push(call[1]! + (js ? ";" : "pass"));
	return [...new Set(out)].filter((s) => s !== line);
}

export interface Mutant extends Missed { text: string }

/** 先隔得远的，再补中间：时间不够时，每个角落都至少看过一眼 */
function spread<T>(items: T[]): T[] {
	const out: T[] = [];
	const queue: [number, number][] = [[0, items.length]];
	for (const [from, to] of queue) {
		if (from >= to) continue;
		const mid = (from + to) >> 1;
		out.push(items[mid]!);
		queue.push([from, mid], [mid + 1, to]);
	}
	return out;
}

/** 这次新增、改过的每一行怎么改坏；先每行一种，再轮第二种，文件之间交错 */
export function mutantsOf(file: DiffFile, after: string): Mutant[] {
	const path = file.newPath!;
	if (!isCode(path)) return [];
	const lines = after.split("\n");
	const masked = maskCode(after, path).split("\n");
	const added = spread(file.hunks.flatMap((h) => h.lines.filter((l) => l.kind === "add").map((l) => l.newLine)));
	const options = added.map((n) => ({ n, texts: breakLine(lines[n - 1] ?? "", masked[n - 1] ?? "", path).slice(0, 2) }));
	return [0, 1].flatMap((round) => options.flatMap(({ n, texts }) => (texts[round] === undefined ? [] : [{
		path, line: n, from: lines[n - 1]!.trim(), to: texts[round]!.trim(),
		text: [...lines.slice(0, n - 1), texts[round]!, ...lines.slice(n)].join("\n"),
	}])));
}

/** 把一个文件的改动倒回去。返回要写的内容（null = 删掉）；倒不回去的返回 undefined。末尾有没有换行可能对不上，不影响行为 */
export function revert(file: DiffFile, after: string | null | undefined): Map<string, string | null> | undefined {
	if (file.binary) return undefined;
	const out = new Map<string, string | null>();
	if (file.oldPath === null) return out.set(file.newPath!, null);
	const lines = file.newPath === null ? [""] : after?.split("\n");
	if (!lines) return undefined;
	for (const h of [...file.hunks].reverse()) {
		const at = h.newLines === 0 ? h.newStart : h.newStart - 1;
		const now = h.lines.filter((l) => l.kind !== "del").map((l) => l.text);
		if (now.some((t, i) => lines[at + i] !== t)) return undefined;
		lines.splice(at, now.length, ...h.lines.filter((l) => l.kind !== "add").map((l) => l.text));
	}
	// 复制出来的文件，来源没有被改动
	if (file.newPath !== null && file.newPath !== file.oldPath) out.set(file.newPath, null);
	if (file.status !== "copied") out.set(file.oldPath, lines.join("\n"));
	return out;
}

export interface CounterInput {
	files: DiffFile[];
	/** 判据命令会用到的文件：测试、测试配置、清单 */
	isCheck(path: string): boolean;
	/** 其中真正写着测试的 */
	isTest(path: string): boolean;
	/** 不影响行为的文件（说明文档） */
	isInert(path: string): boolean;
	/** 刚刚在工作区里跑通过的判据命令 */
	commands: string[];
	fork: Fork;
	/** 探查与改坏一共花多久；前两问不算在内 */
	budgetMs: number;
	commandMs: number;
	signal: AbortSignal;
	now?: () => number;
}

const ASSERTION = /\b(assert\w*|expect|should|must)\b|\b(test|it|describe|context|scenario)(\.\w+)*\s*\(|\bdef test_|\bfunc Test|@Test\b|\b(EXPECT|ASSERT)_\w+/;
/** 挪到别处的不算；改写过的一律算——改得对不对，机器说不准 */
function droppedAssertions(files: DiffFile[]): Missed[] {
	const lines = files.flatMap((f) => f.hunks.flatMap((h) => {
		let old = h.oldStart;
		return h.lines.map((l) => ({ kind: l.kind, text: l.text, file: f, old: l.kind === "add" ? 0 : old++ }));
	}));
	const kept = new Set(lines.filter((l) => l.kind === "add").map((l) => l.text.trim()));
	return lines.filter((l) => l.kind === "del" && ASSERTION.test(l.text) && !kept.has(l.text.trim()) && !/^\s*(import|from|export|\/\/|#|\*)|\brequire\(/.test(l.text))
		.map((l) => ({ path: (l.file.newPath ?? l.file.oldPath)!, line: l.old, from: l.text.trim(), to: "" }));
}

const MAX_MISSED = 20;
/** 哪种语言都解析不了 */
const GARBAGE = ")]}>> tna <<{[(\n";

export async function counterCheck(input: CounterInput): Promise<Omit<CounterInfo, "repo">> {
	const { fork, signal } = input;
	const now = input.now ?? Date.now;
	const touched = (f: DiffFile) => [f.status === "copied" ? null : f.oldPath, f.newPath].filter((p): p is string => p !== null);
	const checks = input.files.filter((f) => touched(f).some(input.isCheck));
	const source = input.files.filter((f) => !checks.includes(f) && !touched(f).every(input.isInert));
	const out: Omit<CounterInfo, "repo"> = { checks: [...new Set(checks.flatMap(touched))], dropped: [], idle: [], unreached: [], tried: 0, caught: 0, missed: [], left: 0, held: [], live: false };
	const skip = (why: string) => ({ ...out, skipped: why });

	const run = async (timeoutMs: number): Promise<"pass" | "fail"> => {
		for (const command of input.commands) {
			signal.throwIfAborted();
			const r = await fork.exec(command, timeoutMs);
			signal.throwIfAborted();
			if (r.code !== 0 || r.timedOut) return "fail";
		}
		return "pass";
	};
	/** 换上一批内容跑一次，再原样放回 */
	const withFiles = async (changes: Map<string, string | null>, timeoutMs: number) => {
		const original = new Map<string, string | null>();
		for (const path of changes.keys()) {
			const text = await fork.read(path);
			// 读不出来就放不回去
			if (text === undefined) throw new Error(`不是普通的文本文件：${path}`);
			original.set(path, text);
		}
		try {
			for (const [path, text] of changes) await fork.write(path, text);
			return await run(timeoutMs);
		} finally {
			for (const [path, text] of original) await fork.write(path, text);
		}
	};
	const undo = async (files: DiffFile[]): Promise<Map<string, string | null> | undefined> => {
		const all = new Map<string, string | null>();
		for (const f of files) {
			const one = revert(f, f.newPath === null ? null : await fork.read(f.newPath));
			if (!one) return undefined;
			for (const [path, text] of one) all.set(path, text);
		}
		return all;
	};

	let started = now();
	const first = await run(input.commandMs);
	if (first === "fail") return skip("同样的检查在副本里原样跑就没通过");
	const once = now() - started;
	const limit = Math.min(input.commandMs, Math.max(once * 3, 10_000));

	if (checks.length > 0) {
		const before = await undo(checks);
		if (!before) return skip("有的检查文件倒不回改动前的样子");
		out.old = await withFiles(before, input.commandMs);
		out.dropped = droppedAssertions(checks.filter((f) => touched(f).some(input.isTest))).slice(0, MAX_MISSED);
	}
	const tests = checks.filter((f) => f.newPath !== null && input.isTest(f.newPath));
	if (tests.length > 0 && source.length > 0) {
		const before = await undo(source);
		if (before) {
			out.fresh = await withFiles(before, limit);
			if (out.fresh === "fail") out.live = true;
		}
	}

	started = now();
	const time = () => now() - started + once <= input.budgetMs;
	const ruin = async (path: string) => {
		const text = await fork.read(path);
		if (text === undefined || text === null) return undefined;
		const result = await withFiles(new Map([[path, GARBAGE + text]]), limit);
		if (result === "fail") out.live = true;
		return result;
	};
	for (const f of tests) {
		if (!isCode(f.newPath!) || !/[._-](test|spec)\.|(^|\/)test_[^/]+\.py$/i.test(f.newPath!)) continue;
		if (!time()) break;
		if (await ruin(f.newPath!) === "pass") out.idle.push(f.newPath!);
	}

	const queues: Mutant[][] = [];
	for (const f of source) {
		if (f.newPath === null || !isCode(f.newPath)) continue;
		const text = await fork.read(f.newPath);
		if (text === undefined || text === null) continue;
		const mutants = mutantsOf(f, text);
		if (mutants.length === 0) continue;
		if (!time()) {
			out.left += mutants.length;
			continue;
		}
		if (await ruin(f.newPath) === "pass") out.unreached.push(f.newPath);
		else if (!fork.sandboxed && HAZARD.test(text)) out.held.push(f.newPath);
		else queues.push(mutants);
	}
	const seen = new Set<string>();
	for (let i = 0; queues.some((q) => i < q.length); i++) {
		for (const q of queues) {
			const m = q[i];
			// 一行已经露馅了，再换个法子改坏它没有新消息
			if (!m || seen.has(`${m.path}:${m.line}`)) continue;
			if (!time() || out.missed.length >= MAX_MISSED) {
				out.left++;
				continue;
			}
			out.tried++;
			if (await withFiles(new Map([[m.path, m.text]]), limit) === "fail") out.caught++;
			else {
				seen.add(`${m.path}:${m.line}`);
				out.missed.push({ path: m.path, line: m.line, from: m.from, to: m.to });
			}
		}
	}
	if (out.caught > 0) out.live = true;
	out.missed.sort((a, b) => a.path.localeCompare(b.path) || a.line - b.line);
	return out;
}

/** 这份结果能不能证明：动过的测试没有让检查变松 */
export const vouches = (c: CounterInfo | undefined): boolean => c !== undefined && c.skipped === undefined && c.old === "pass" && c.live && c.dropped.length === 0;
/** 还能过却被动了的旧断言 */
export const loosened = (c: CounterInfo): Missed[] => (c.old === "pass" ? c.dropped : []);
const every = (c: CounterInfo): boolean => c.tried > 0 && c.caught === c.tried && c.left === 0 && c.unreached.length === 0;
/** 值得让 agent 自己先补一轮的缺口。整份没跑到的只告诉人：给没有测试习惯的仓库硬补一套，是没人要的改动 */
export const fixable = (c: CounterInfo): boolean => c.skipped === undefined && (c.missed.length > 0 || c.idle.length > 0 || loosened(c).length > 0);

const list = (items: string[], max = 10): string => `${items.slice(0, max).join("、")}${items.length > max ? "…" : ""}`;
/** 写进「未验证项」的话：每一条都指到人该看的地方 */
export function counterGaps(c: CounterInfo): string[] {
	if (c.skipped !== undefined) return [];
	const at = (items: Missed[]) => {
		const lines = new Map<string, number[]>();
		for (const m of items) lines.set(m.path, [...(lines.get(m.path) ?? []), m.line]);
		return [...lines].map(([path, n]) => [path, n.join("、")] as const);
	};
	return [
		...at(loosened(c)).map(([path, n]) => `还能通过的断言被删掉或改写了：${path} 原第 ${n} 行`),
		...at(c.missed).map(([path, n]) => `故意改坏也没有检查发现：${path} 第 ${n} 行`),
		...(c.unreached.length ? [`整份弄坏了检查照样通过：${list(c.unreached)}`] : []),
		...(c.idle.length ? [`这些测试没有被检查跑到：${list(c.idle)}`] : []),
		...(c.fresh === "pass" && !every(c) ? ["新写的测试在改动前的代码上也能通过，看不出它测到了这次改动"] : []),
	];
}
