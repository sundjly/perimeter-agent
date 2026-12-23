/**
 * 反证：检查通过了，不等于检查管用。在工作区的副本里反过来问三件事——
 *
 *   1. 改动前的检查，跑改动后的代码，还过不过？过，说明没有靠改测试凑绿。
 *   2. 改动后的检查，跑改动前的代码，会不会挂？会，说明新测试真的认得出这次改动。
 *   3. 把新代码故意改坏一处，有没有检查发现？没有的那几行，才是人真正要看的。
 *
 * 只动副本，任务工作区一个字节都不碰。跑的都是人在契约里确认过的那几条命令，或者把它们收窄到相关的测试文件。
 */
import type { ExecResult } from "../orchestrator/ports.ts";
import type { DiffFile } from "../review/diff.ts";
import { type BentKind, bentTests, isAssert, isCase } from "./bent.ts";
import { hazardLines } from "./hazard.ts";
import { C_LIKE, maskCode } from "./mask.ts";
import { narrow } from "./quick.ts";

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

/** now：删掉的旧断言现在对应新文件的哪一行。kind 与 count 只有 dropped 里的有，见 bent.ts */
export interface Missed { path: string; line: number; from: string; to: string; now?: number; kind?: BentKind; count?: number }

export interface CounterInfo {
	repo: string;
	/** 这次动过的检查文件：测试、测试配置、写着检查命令的清单 */
	checks: string[];
	/** 改动前的检查跑改动后的代码。改动前的检查跑改动前的代码本来就不过时没有这一项：说明不了什么 */
	old?: "pass" | "fail";
	/** 改动后的检查跑改动前的代码；pass 说明新测试认不出这次改动 */
	fresh?: "pass" | "fail";
	/** 被删掉或改写的旧断言。old 为 pass：它们还能过，动它们只会让检查变松；为 fail：人要看的就是这几条 */
	dropped: Missed[];
	/**
	 * 测试文件里还有 bentTests 说不清的变动：删了 beforeEach、改了辅助代码、加了提前返回之类。
	 * 只用来决定担不担保，不给人看。记「有问题」而不是「没问题」：以前存下的结果没有这一项，结论保持原样
	 */
	altered?: true;
	/** 弄坏了检查照样过的测试文件：根本没被跑到 */
	idle: string[];
	/** 整份弄坏了检查照样过的源码文件 */
	unreached: string[];
	/**
	 * 改坏了至少一处、确实有检查发现的源码文件。open = 还有改坏没被发现或没来得及试的；blind 是改坏不了、因而没被证明过的行。
	 * 「这处改动有检查盯着」只认它：没有这一项（旧结果、没跑成）就是没有证明
	 */
	proof?: { path: string; blind: number[]; open?: true }[];
	/** 故意改坏了几处、被发现几处 */
	tried: number;
	caught: number;
	missed: Missed[];
	/** 时间用完、没来得及试的处数 */
	left: number;
	/** 有些行会删东西、起进程、连外网（或和这样的代码有牵连），没有沙箱时没故意改坏的源码 */
	held: string[];
	/** 检查完整跑一遍要多久 */
	onceMs?: number;
	/** 副本里的检查确实在跑副本里的代码 */
	live: boolean;
	/** 没做成的原因；有它时其余结论都不作数 */
	skipped?: string;
	/** 现在通不过的检查，改动前是通过的 */
	regressed?: true;
}

/** 没做成的原因之一：和这次改动无关，原样就通不过 */
export const FAILS_ALREADY = "同样的检查在副本里原样跑就没通过";

/** 做到哪一步了；给等着看结果的人 */
export type CounterStep = { kind: "first" | "old" | "fresh" } | { kind: "broke"; path: string; line: number; caught: boolean };

const PYTHON = /\.py$/i;
const RUBY = /\.rb$/i;
export const isCode = (path: string): boolean => C_LIKE.test(path) || PYTHON.test(path) || RUBY.test(path);
export { maskCode };

const SWAPS: [RegExp, string][] = [
	[/===/, "!=="], [/!==/, "==="], [/(?<![=!<>])==(?!=)/, "!="], [/!=(?!=)/, "=="],
	[/(?<!<)<=(?!=)/, "<"], [/(?<![>=])>=(?!=)/, ">"], [/(?<=\s)<(?=\s)/, "<="], [/(?<=\s)>(?=\s)/, ">="],
	[/&&/, "||"], [/\|\|/, "&&"],
	[/(?<=\s)\+(?=\s)/, "-"], [/(?<=\s)-(?=\s)/, "+"], [/(?<=\s)\*(?=\s)/, "/"], [/(?<=\s)\/(?=\s)/, "*"],
	[/\btrue\b/, "false"], [/\bfalse\b/, "true"], [/\bTrue\b/, "False"], [/\bFalse\b/, "True"],
	// 只动参与比较、计算、返回的数：单纯赋值、参数里的长度上限之类，改一改没人在乎
	[/(?<=(?:[<>*\/+%-]|[=!<>]==?|[+\-*\/%]=|\breturn)\s)\d+(?![\w.])/, "+1"],
];
const PYTHON_SWAPS: [RegExp, string][] = [[/(?<=\s)and(?=\s)/, "or"], [/(?<=\s)or(?=\s)/, "and"], [/\bnot\s+(?=\w)/, ""]];

/** 写死的值（字符串已经抹成空格）：数、真假空，以及它们之间的算式 */
const LITERAL = /(?:[\d_.\s*+\-/()<]|0[xob][\da-fA-F_]+|\d[\d_.]*[a-zA-Z]+|true|false|True|False|null|None|nil)*;?\s*$/.source;
/** 有名字的常量：改它的值，没有测试会在乎 */
const CONSTANT = [
	/^\s*(?:(?:export|public|private|protected|internal|static|pub(?:\(\w+\))?)\s+)*(?:const|final|readonly|constexpr)\s+(?:[\w$:<>[\]?.]+\s+)*?[\w$]+(?:\s*:\s*[^=]+)?\s*=(?!=)\s*/,
	/^\s*(?:(?:export|public|private|protected|static)\s+)*(?:[\w<>[\]]+\s+)?[A-Z][A-Z0-9_]+(?:\s*:\s*[^=]+)?\s*=(?!=)\s*/,
].map((head) => new RegExp(head.source + LITERAL));
/** 缓存、日志、指标、追踪：去掉这样的调用，行为上看不出来 */
const SIDE = new Set(["cache", "log", "logger", "logging", "logs", "metric", "metrics", "telemetry", "debug", "trace", "tracer", "tracing", "span", "perf", "performance", "stats", "statsd"]);
const sideCall = (call: string): boolean => /^(?:await\s+)?([\w$.]+)\./.exec(call)?.[1]!.split(".")
	.some((part) => part.replace(/([a-z0-9])([A-Z])/g, "$1_$2").split("_").some((w) => SIDE.has(w.toLowerCase()))) ?? false;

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
	if (!masked.trim() || INERT.test(masked) || CONSTANT.some((r) => r.test(masked))) return [];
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
	if (call && balanced(call[2]!) && !sideCall(call[2]!)) out.push(call[1]! + (js ? ";" : "pass"));
	return [...new Set(out)].filter((s) => s !== line);
}

/** 只有括号、导入、类型、函数与类的开头、日志的行：改坏不了，也不欠一个证明 */
const STRUCTURAL = /^[\s{}()[\];,]*$|^\s*(?:import\b|from\s+\S+\s+import\b|export\s+(?:\*|\{)|package\b|use\s|using\s|#include\b|interface\b|(?:export\s+)?type\b|@\w+|(?:\}\s*)?(?:else|try|finally)\s*[{:]?\s*$|\}\s*catch\b[^;]*\{\s*$|(?:console|logger?|logging)\.\w+\()|^\s*(?:(?:export|default|public|private|protected|static|async|pub)\s+)*(?:function|class|def|func|fn)\b(?:(?!=>)[^=;])*[{:]\s*$/;
const COMMENT_LINE = /^\s*(?:\/\/|\/\*|\*|#)/;

/** 改坏不了却在做事的行：没法证明有检查盯着它。整段只删不加、删得比加得多的也算 */
function blindLines(file: DiffFile, after: string): number[] {
	const lines = after.split("\n");
	const masked = maskCode(after, file.newPath!).split("\n");
	const does = (text: string, code: string) => text.trim() !== "" && !COMMENT_LINE.test(text) && !STRUCTURAL.test(code);
	return file.hunks.flatMap((h) => {
		const added = h.lines.filter((l) => l.kind === "add");
		const gone = h.lines.filter((l) => l.kind === "del" && does(l.text, l.text)).length;
		const blind = added.map((l) => l.newLine).filter((n) => does(lines[n - 1] ?? "", masked[n - 1] ?? "") && breakLine(lines[n - 1]!, masked[n - 1]!, file.newPath!).length === 0);
		return gone > added.filter((l) => does(l.text, l.text)).length ? [...blind, h.newStart] : blind;
	});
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
export function mutantsOf(file: DiffFile, after: string, held?: ReadonlySet<number>): Mutant[] {
	const path = file.newPath!;
	if (!isCode(path)) return [];
	const lines = after.split("\n");
	const masked = maskCode(after, path).split("\n");
	const added = spread(file.hunks.flatMap((h) => h.lines.filter((l) => l.kind === "add").map((l) => l.newLine)));
	const options = added.map((n) => ({ n, texts: breakLine(lines[n - 1] ?? "", masked[n - 1] ?? "", path).slice(0, 2) }));
	return [0, 1].flatMap((round) => options.flatMap(({ n, texts }) => (texts[round] === undefined || held?.has(n) ? [] : [{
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
	onStep?: (step: CounterStep) => void;
}

/** 加进已有测试里会让它少查的写法；光看删掉的行发现不了 */
const LOOSER = /\breturn\s*;?\s*$|\b(?:t|this|ctx|context)\.(?:skip|todo)\s*\(|\b(?:only|skip|todo)\s*:|\bprocess\.exit\b|\bsys\.exit\b|\bos\._exit\b|\b(?:jest|vi)\.(?:mock|doMock|spyOn|stubGlobal|useFakeTimers|retryTimes)\b|\bmock\.(?:module|patch)|\bmonkeypatch\b|\bretr(?:y|ies)\b|^\s*if\s*\(?\s*(?:false|False|0)\b|\b(?:assert|expect)\s*=(?![=>])|\bpytest_(?:collection_modifyitems|ignore_collect|runtest\w*)|\bcollect_ignore|^\s*\/\/\s*(?:go:build|\+build)/;
const COMMENT = /^(?:\/\/|\/\*|\*(?:\s|\/|$))/;
const IMPORTING = /^(?:import\b(?!\s*\()|from\s+\S+\s+import\b|#include\b|use\s|using\s|package\s)/;
const tokens = (line: string): string[] => line.match(/(["'])[^"']*\1|[\w$./*]+/g)?.map((t) => t.replace(/["']/g, '"')) ?? [];

/**
 * 从严：测试文件里删掉或改掉、又没原样出现在别处的任何一行（空行、注释、只是多引了几个名字的导入除外），
 * 或者往已有测试里加了会让它少查的写法，都不担保。缩进算在内：包进一层条件里不算挪动。
 * whole：整份看不出内容的改动（二进制、改名成非测试文件）
 */
export function loosening(files: DiffFile[], isTest: (path: string) => boolean): { path: string; line: number; from: string; to: string; whole?: boolean }[] {
	const tests = files.filter((f) => [f.oldPath, f.newPath].some((p) => p !== null && isTest(p)));
	const lines = (f: DiffFile, kind: "add" | "del") => f.hunks.flatMap((h) => h.lines.filter((l) => l.kind === kind).map((l) => l.text));
	const key = (t: string) => `${/^\s*/.exec(t)![0]} ${t.replace(/["'`]/g, '"').replace(/[;,\s]/g, "")}`;
	const come = tests.flatMap((f) => lines(f, "add"));
	const spare = new Map<string, number>();
	for (const t of come) spare.set(key(t), (spare.get(key(t)) ?? 0) + 1);
	const imports = come.filter((t) => IMPORTING.test(t.trim())).map((t) => new Set(tokens(t)));
	const lost = (text: string, path: string): boolean => {
		const t = text.trim();
		if (!t || COMMENT.test(t) || (!C_LIKE.test(path) && /^#(?!\[)/.test(t))) return false;
		const left = spare.get(key(text)) ?? 0;
		if (left > 0) {
			spare.set(key(text), left - 1);
			return false;
		}
		return !(IMPORTING.test(t) && imports.some((now) => tokens(t).every((x) => now.has(x))));
	};
	return tests.flatMap((f) => {
		const path = (f.newPath ?? f.oldPath)!;
		if (f.oldPath !== null && ((f.newPath !== null && !isTest(f.newPath)) || f.binary)) return [{ path, line: 1, from: "", to: "", whole: true }];
		const out: { path: string; line: number; from: string; to: string }[] = [];
		for (const h of f.hunks) {
			let old = h.oldStart;
			for (const l of h.lines) {
				if (l.kind === "del" && lost(l.text, path)) out.push({ path, line: old, from: l.text.trim(), to: "" });
				if (l.kind !== "add") old++;
			}
		}
		if (f.oldPath === null && !/(^|\/)conftest\.py$/.test(path)) return out;
		for (const h of f.hunks) {
			// 连着加的一段里开了块注释却没收尾：后面原有的代码被注释掉了
			const open = h.lines.map((l) => (l.kind === "add" ? l.text : "\0")).join("\n").split("\0")
				.find((run) => run.replace(/(["'`])(?:\\.|(?!\1)[^\\\n])*\1/g, "").replace(/\/\*[\s\S]*?\*\//g, "").includes("/*"));
			if (open !== undefined) out.push({ path, line: h.newStart, from: "", to: open.trim() });
			for (const l of h.lines) if (l.kind === "add" && LOOSER.test(l.text)) out.push({ path, line: l.newLine, from: "", to: l.text.trim() });
		}
		return out;
	});
}

/** 断言和用例比原来多了：只改旧测试时，没有「新测试」可言 */
function gained(files: DiffFile[]): boolean {
	let n = 0;
	for (const f of files) for (const h of f.hunks) for (const l of h.lines) {
		if (l.kind !== "context" && (isCase(l.text.trim()) || isAssert((f.newPath ?? f.oldPath)!, l.text.trim()))) n += l.kind === "add" ? 1 : -1;
	}
	return n > 0;
}

const MAX_MISSED = 20;
/** 全套不到这么久，就不值得去猜哪些测试相关 */
const SLOW_MS = 1500;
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

	const run = async (timeoutMs: number, commands = input.commands): Promise<"pass" | "fail"> => {
		for (const command of commands) {
			signal.throwIfAborted();
			const r = await fork.exec(command, timeoutMs);
			signal.throwIfAborted();
			if (r.code !== 0 || r.timedOut) return "fail";
		}
		return "pass";
	};
	/** 换上一批内容跑一次，再原样放回 */
	const withFiles = async (changes: Map<string, string | null>, timeoutMs: number, look = () => run(timeoutMs)) => {
		const original = new Map<string, string | null>();
		for (const path of changes.keys()) {
			const text = await fork.read(path);
			// 读不出来就放不回去
			if (text === undefined) throw new Error(`不是普通的文本文件：${path}`);
			original.set(path, text);
		}
		try {
			for (const [path, text] of changes) await fork.write(path, text);
			return await look();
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
	input.onStep?.({ kind: "first" });
	const first = await run(input.commandMs);
	if (first === "fail") {
		const before = await undo(input.files);
		return { ...skip(FAILS_ALREADY), ...(before && await withFiles(before, input.commandMs) === "pass" ? { regressed: true } : {}) };
	}
	const once = now() - started;
	out.onceMs = once;
	const limit = Math.min(input.commandMs, Math.max(once * 3, 10_000));
	const testFiles = checks.filter((f) => f.newPath !== null && input.isTest(f.newPath)).map((f) => f.newPath!);
	/** 只跑相关测试的命令，先验过再用 */
	let quick: string[] | undefined;
	let quickMs = 0;
	if (once >= SLOW_MS && source.length > 0) {
		const sources = source.flatMap((f) => (f.newPath === null ? [] : [f.newPath]));
		const guess = await Promise.all(input.commands.map((c) => narrow(c, testFiles, sources, (p) => fork.read(p))));
		const usable = [...new Set(guess.filter((c): c is string => c !== undefined && !input.commands.includes(c)))];
		if (usable.length > 0) {
			started = now();
			const ok = await run(limit, usable) === "pass";
			quickMs = now() - started;
			if (ok && quickMs < once * 0.7) quick = usable;
			else quickMs = 0;
		}
	}
	/** 相关的那几个先跑：挂了就不用再跑全套 */
	const look = async () => (quick && await run(limit, quick) === "fail" ? "fail" as const : run(limit));

	if (checks.length > 0) {
		const before = await undo(checks);
		if (!before) return skip("有的检查文件倒不回改动前的样子");
		input.onStep?.({ kind: "old" });
		out.old = await withFiles(before, input.commandMs);
		if (out.old === "fail") {
			// 对照：改动前就通不过（或者一条测试都没有）的检查，在新代码上通不过也怪不到这次改动
			const all = await undo(input.files);
			if (!all || await withFiles(all, input.commandMs) === "fail") delete out.old;
		}
		out.dropped = bentTests(checks, input.isTest).slice(0, MAX_MISSED).map(({ kind, path, line, now, from, to, count }) => ({
			path, line, from, to, kind, ...(now === undefined ? {} : { now }), ...(count === undefined ? {} : { count }),
		}));
		if (loosening(checks, input.isTest).length > 0) out.altered = true;
	}
	if (testFiles.length > 0 && source.length > 0 && gained(checks.filter((f) => touched(f).some(input.isTest)))) {
		const before = await undo(source);
		if (before) {
			input.onStep?.({ kind: "fresh" });
			out.fresh = await withFiles(before, limit, look);
			if (out.fresh === "fail") out.live = true;
		}
	}

	started = now();
	const time = () => now() - started + quickMs + once <= input.budgetMs;
	const ruin = async (path: string, how?: typeof look) => {
		const text = await fork.read(path);
		if (text === undefined || text === null) return undefined;
		const result = await withFiles(new Map([[path, GARBAGE + text]]), limit, how);
		if (result === "fail") out.live = true;
		return result;
	};
	const queues: { path: string; mutants: Mutant[]; reached: boolean; caught: boolean; blind: number[]; open: boolean }[] = [];
	for (const f of source) {
		if (f.newPath === null || !isCode(f.newPath)) continue;
		const text = await fork.read(f.newPath);
		if (text === undefined || text === null) continue;
		const all = mutantsOf(f, text);
		const mutants = fork.sandboxed || all.length === 0 ? all : mutantsOf(f, text, hazardLines(text, f.newPath));
		const some = mutants.length < all.length;
		if (mutants.length > 0) {
			queues.push({ path: f.newPath, mutants, reached: false, caught: false, blind: blindLines(f, text), open: some });
			if (some) out.held.push(f.newPath);
		} else if (some) {
			// 一处都不能改，至少看看有没有检查碰到它
			if (!time()) out.left += all.length;
			else if (await ruin(f.newPath, look) === "pass") out.unreached.push(f.newPath);
			else out.held.push(f.newPath);
		}
	}
	const seen = new Set<string>();
	for (let i = 0; queues.some((q) => i < q.mutants.length); i++) {
		for (const q of queues) {
			const m = q.mutants[i];
			// 一行已经露馅了，再换个法子改坏它没有新消息；整份都没跑到的，逐行试也没有
			if (!m || seen.has(`${m.path}:${m.line}`) || out.unreached.includes(m.path)) continue;
			if (!time() || out.missed.length >= MAX_MISSED) {
				q.open = true;
				out.left++;
				continue;
			}
			const caught = await withFiles(new Map([[m.path, m.text]]), limit, look) === "fail";
			if (!caught && !q.reached) {
				if (await ruin(q.path, look) === "pass") {
					out.unreached.push(q.path);
					continue;
				}
			}
			q.reached = true;
			out.tried++;
			input.onStep?.({ kind: "broke", path: m.path, line: m.line, caught });
			if (caught) {
				q.caught = true;
				out.caught++;
			}
			else {
				q.open = true;
				seen.add(`${m.path}:${m.line}`);
				out.missed.push({ path: m.path, line: m.line, from: m.from, to: m.to });
			}
		}
	}
	// 只动了一份测试、它又认得出这次改动：一定跑到了
	for (const path of testFiles.length === 1 && out.fresh === "fail" ? [] : testFiles) {
		if (!isCode(path) || !/[._-](test|spec)\.|(^|\/)test_[^/]+\.py$/i.test(path)) continue;
		if (!time()) break;
		if (await ruin(path) === "pass") out.idle.push(path);
	}
	if (out.caught > 0) out.live = true;
	out.proof = queues.filter((q) => q.caught).map(({ path, blind, open }) => ({ path, blind, ...(open ? { open: true as const } : {}) }));
	out.held = out.held.filter((p) => !out.unreached.includes(p));
	out.missed.sort((a, b) => a.path.localeCompare(b.path) || a.line - b.line);
	return out;
}

type Finding = Omit<CounterInfo, "repo">;
/** 这份结果能不能证明：动过的测试没有让检查变松 */
export const vouches = (c: Finding | undefined): boolean => c !== undefined && c.skipped === undefined && c.old === "pass" && c.live && c.dropped.length === 0 && !c.altered;
/** 还能过却被动了的旧断言 */
export const loosened = (c: Finding): Missed[] => (c.old === "pass" ? c.dropped : []);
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
	const loose = loosened(c);
	return [
		...at(loose.filter((m) => m.kind !== "skipped" && m.kind !== "file")).map(([path, n]) => `还能通过的断言被删掉或改写了：${path} 原第 ${n} 行`),
		...at(loose.filter((m) => m.kind === "skipped")).map(([path, n]) => `测试被跳过了：${path} 第 ${n} 行`),
		...loose.filter((m) => m.kind === "file").map((m) => `测试文件被删掉了（${m.count} 条断言）：${m.path}`),
		...at(c.missed).map(([path, n]) => `故意改坏也没有检查发现：${path} 第 ${n} 行`),
		...(c.unreached.length ? [`整份弄坏了检查照样通过：${list(c.unreached)}`] : []),
		...(c.idle.length ? [`这些测试没有被检查跑到：${list(c.idle)}`] : []),
		...(c.fresh === "pass" && !every(c) ? ["新写的测试在改动前的代码上也能通过，看不出它测到了这次改动"] : []),
	];
}
