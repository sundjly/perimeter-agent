/**
 * 只看改动，不跑任何东西：测试被怎么动过。
 * 判断不了「该不该」——需求变了，期望本来就要变——只负责把人该看的几行挑出来，按值得怀疑的程度排好。
 */
import type { DiffFile, DiffHunk } from "../review/diff.ts";

/**
 * skipped 跳过了；file 整份测试删掉了；value 期望的值换了；removed 断言没了；rewrite 写法变了而值没变（多半是改名、换断言库）；
 * changed 原测试在新代码上通不过时，测试里别的改动（bentTests 认不出的那些）
 */
export type BentKind = "skipped" | "file" | "value" | "removed" | "rewrite" | "changed";
export interface Bent {
	kind: BentKind;
	path: string;
	/** 旧文件里的行号；新加的跳过标记没有旧行，用新行号 */
	line: number;
	/** 现在对应新文件的哪一行；文件已经没了就没有 */
	now?: number;
	from: string;
	/** 换成了什么；没了就是空的 */
	to: string;
	/** kind 为 file 时：里面原有几条断言 */
	count?: number;
}

const SKIP = /\b(?:test|it|describe|context|suite)\.(?:skip|todo|only|fixme)\b|\b(?:xit|xtest|xdescribe|xcontext|fit|fdescribe)\s*\(|@(?:pytest\.mark\.(?:skip|skipif|xfail)|unittest\.(?:skip\w*|expectedFailure)|skip|Ignore|Disabled)\b|\bpytest\.(?:skip|xfail)\s*\(|\bt\.Skip(?:f|Now)?\s*\(|#\[ignore|\bskip:\s*true\b/;
const ASSERT = /\bassert\w*\b|\bexpect\w*\s*[.(<]|\bshould\s*[.(]|\.should\b|\brequire\.[A-Z]\w+\s*\(|\bt\.(?:Error|Fatal)f?\s*\(|\b(?:EXPECT|ASSERT)_\w+/;
const CASE = /\b(?:test|it|specify|scenario)(?:\.\w+)*\s*\(|\bdef test_|\bfunc Test|@Test\b|#\[test\]/;
const NOISE = /^\s*(?:import|from|export\s+(?:\*|\{)|package|use|using|\/\/|#(?!\[)|\*|\/\*)|\brequire\(["'`]/;

/** 字符串里的字不算代码：it("should assert …") 不是断言。长度不变 */
const bare = (text: string): string => text.replace(/(["'`])(?:\\.|(?!\1)[^\\])*\1/g, (s) => s[0] + " ".repeat(s.length - 2) + s[0]);
export const isAssert = (path: string, text: string): boolean => {
	const code = bare(text);
	return !NOISE.test(text) && (ASSERT.test(code) || (path.endsWith("_test.go") && /^\s*if\b.*[!=]=/.test(code)));
};
export const isCase = (text: string): boolean => CASE.test(bare(text)) && !NOISE.test(text);
const isSkip = (text: string): boolean => SKIP.test(bare(text)) && !/^\s*(?:\/\/|\*)/.test(text);

/** 只换了引号、分号、空格、尾逗号的不算改 */
const plain = (text: string): string => text.replace(/["'`]/g, '"').replace(/[;,\s]/g, "");
/** 一行里写死的值：数字、字符串、真假空 */
const values = (text: string): string => (text.match(/(["'`])(?:\\.|(?!\1)[^\\])*\1|\b\d[\w.]*\b|\b(?:true|false|null|undefined|None|True|False|nil)\b/g) ?? []).map((v) => v.replace(/["'`]/g, '"')).join("\0");

/** 抹掉写死的值之后的样子：两行一样，说明只换了值 */
export const shape = (text: string): string => plain(text.replace(/(["'`])(?:\\.|(?!\1)[^\\])*\1|\b\d[\w.]*\b|\b(?:true|false|null|undefined|None|True|False|nil)\b/g, "0"));

const EXACT = /\bassert\.(?:strict|deep|deepStrict)?[eE]qual\b|\bassertEqual|\.to(?:Be|Equal|StrictEqual)\s*\(/;
const VAGUE = /\bassert(?:\.ok|\.match)?\s*\(|\bassertTrue|\.toBe(?:Truthy|Falsy|Defined|GreaterThan\w*|LessThan\w*)\b|\.to(?:Contain|Match|MatchObject)\s*\(/;
/** 从「正好等于」变成「差不多就行」，或者多给了一条出路 */
export function loosens(from: string, to: string): boolean {
	const out = /\|\||\bexpect\.any|\.toBe(?:Truthy|Defined)\b/;
	return (EXACT.test(from) && !EXACT.test(to) && VAGUE.test(to)) || (out.test(to) && !out.test(from));
}

/** 开头与结尾相同的部分占多少 */
function alike(a: string, b: string): number {
	const short = Math.min(a.length, b.length);
	let head = 0;
	while (head < short && a[head] === b[head]) head++;
	let tail = 0;
	while (tail < short - head && a[a.length - 1 - tail] === b[b.length - 1 - tail]) tail++;
	return (head + tail) / Math.max(a.length, b.length, 1);
}

interface Row { text: string; old: number; now: number }
/** 连着的一片改动：删了哪些行、加了哪些行 */
function blocks(h: DiffHunk): { gone: Row[]; come: Row[] }[] {
	const out: { gone: Row[]; come: Row[] }[] = [];
	let old = h.oldStart;
	let now = h.newStart;
	let open = false;
	for (const l of h.lines) {
		if (l.kind !== "add" && l.kind !== "del") {
			open = false;
			old++;
			now++;
			continue;
		}
		if (!open) out.push({ gone: [], come: [] });
		open = true;
		const row = { text: l.text.trim(), old, now };
		if (l.kind === "add") {
			out.at(-1)!.come.push(row);
			now++;
		} else {
			out.at(-1)!.gone.push(row);
			old++;
		}
	}
	return out;
}

const RANK: Record<BentKind, number> = { skipped: 0, file: 1, value: 2, removed: 3, rewrite: 4, changed: 5 };

export function bentTests(files: readonly DiffFile[], isTest: (path: string) => boolean): Bent[] {
	const tests = files.filter((f) => !f.binary && [f.oldPath, f.newPath].some((p) => p !== null && isTest(p)));
	/** 挪到别处的不算删 */
	const kept = new Map<string, number>();
	for (const f of tests) for (const h of f.hunks) for (const l of h.lines) if (l.kind === "add") kept.set(plain(l.text), (kept.get(plain(l.text)) ?? 0) + 1);
	const moved = (text: string): boolean => (kept.get(plain(text)) ?? 0) > 0;
	const out: Bent[] = [];
	for (const f of tests) {
		const path = (f.newPath ?? f.oldPath)!;
		const removedLines = f.hunks.flatMap((h) => h.lines.filter((l) => l.kind === "del").map((l) => l.text));
		if (f.newPath === null) {
			const lost = removedLines.filter((t) => isAssert(path, t) && !moved(t)).length;
			if (lost > 0) out.push({ kind: "file", path, line: 1, from: "", to: "", count: lost });
			continue;
		}
		const skipsBefore = removedLines.filter(isSkip).length;
		const skips: Bent[] = [];
		for (const { gone, come } of f.hunks.flatMap(blocks)) {
			const left = new Set(come);
			const take = (row: Row | undefined) => { if (row) left.delete(row); return row; };
			const best = (from: string, pool: Row[], least: number) => pool.map((r) => ({ r, score: alike(from, r.text) })).filter((x) => x.score >= least).sort((a, b) => b.score - a.score)[0]?.r;
			const at = (row: Row, to?: Row) => ({ path, line: row.old, now: to?.now ?? Math.max(1, row.now), from: row.text });

			if (f.oldPath !== null) for (const row of come.filter((r) => isSkip(r.text))) {
				take(row);
				const was = best(row.text, gone.filter((g) => !isSkip(g.text) && (isCase(g.text) || isAssert(path, g.text))), 0.6);
				skips.push({ kind: "skipped", path, line: was?.old ?? row.now, now: row.now, from: was?.text ?? "", to: row.text });
			}
			const lost = gone.filter((g) => isAssert(path, g.text) && !moved(g.text) && !skips.some((s) => s.line === g.old && s.from === g.text));
			const pool = () => [...left].filter((r) => isAssert(path, r.text));
			const paired = new Map(lost.map((g) => [g, take(best(g.text, pool(), 0.6))] as const));
			// 剩下的一样多，就按顺序对：throws 改成 equal 这种，字面上并不像
			const rest = lost.filter((g) => !paired.get(g));
			if (rest.length === pool().length) for (const g of rest) paired.set(g, take(pool()[0]));
			for (const [g, to] of paired) {
				if (to && plain(to.text) === plain(g.text)) continue;
				out.push({ ...at(g, to), to: to?.text ?? "", kind: !to ? "removed" : values(to.text) === values(g.text) && alike(g.text, to.text) >= 0.6 && !loosens(g.text, to.text) ? "rewrite" : "value" });
			}
			// 没有断言的用例整个没了：冒烟测试也是测试
			if (lost.length === 0) for (const g of gone.filter((g) => isCase(g.text) && !isSkip(g.text) && !isAssert(path, g.text) && !moved(g.text) && !skips.some((s) => s.from === g.text))) {
				if (!best(g.text, [...left].filter((r) => isCase(r.text)), 0.4)) out.push({ ...at(g), to: "", kind: "removed" });
			}
		}
		out.push(...skips.slice(Math.min(skips.length, skipsBefore)));
	}
	return out.sort((a, b) => RANK[a.kind] - RANK[b.kind]);
}
