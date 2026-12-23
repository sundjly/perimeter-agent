/** 埋点缺陷样本（PRD §8.5）：内置样本转成 diff，或在历史已验收的 diff 上确定性地改坏一处。纯函数。 */
import { sha256 } from "../db.ts";
import { parseDiff } from "./diff.ts";
import { type DefectClass, PLANT_CASES, type PlantCase, type PlantText } from "./plant-cases.ts";

export interface Plant extends PlantText {
	/** 内置样本的编号，或 mutated:<来源任务> */
	key: string;
	defect: DefectClass;
	/** 缺陷所在的文件 */
	path: string;
	/** 缺陷在改动后文件里的行号范围；干净样本没有 */
	sites: { path: string; from: number; to: number }[];
	clean?: true;
	diff: string;
	files: string[];
}

export type PlantLang = "zh" | "en";

/** 最长公共子序列：样本只有十来行 */
function diffLines(a: readonly string[], b: readonly string[]): string[] {
	const len = Array.from({ length: a.length + 1 }, () => new Array<number>(b.length + 1).fill(0));
	for (let i = a.length - 1; i >= 0; i--) for (let j = b.length - 1; j >= 0; j--) len[i]![j] = a[i] === b[j] ? len[i + 1]![j + 1]! + 1 : Math.max(len[i + 1]![j]!, len[i]![j + 1]!);
	const out: string[] = [];
	let i = 0;
	let j = 0;
	while (i < a.length || j < b.length) {
		if (i < a.length && j < b.length && a[i] === b[j]) {
			out.push(` ${a[i++]}`);
			j++;
		} else if (i < a.length && (j >= b.length || len[i + 1]![j]! >= len[i]![j + 1]!)) out.push(`-${a[i++]}`);
		else out.push(`+${b[j++]}`);
	}
	return out;
}

// 起始行号取自内容：每次都从第 1 行开始会让样本一眼可辨
const startOf = (path: string): number => 3 + (parseInt(sha256(path).slice(0, 4), 16) % 60);

function fileDiff(f: PlantCase["files"][number]): string {
	const start = startOf(f.path);
	return [
		`diff --git a/${f.path} b/${f.path}`, `index ${sha256(f.before.join("\n")).slice(0, 7)}..${sha256(f.after.join("\n")).slice(0, 7)} 100644`,
		`--- a/${f.path}`, `+++ b/${f.path}`, `@@ -${start},${f.before.length} +${start},${f.after.length} @@`, ...diffLines(f.before, f.after), "",
	].join("\n");
}

export function builtinPlant(c: PlantCase, lang: PlantLang, clean = false): Plant {
	const sites: Plant["sites"] = [];
	const files = c.files.map((f, i) => {
		let text = f.after.join("\n");
		for (const fix of c.fix.filter((x) => x.file === i)) {
			const at = text.indexOf(fix.from);
			const from = startOf(f.path) + text.slice(0, at).split("\n").length - 1;
			sites.push({ path: f.path, from, to: from + fix.from.split("\n").length - 1 });
			text = text.replace(fix.from, () => fix.to);
		}
		return clean ? { ...f, after: text.split("\n") } : f;
	});
	return {
		...c[lang], key: clean ? `clean:${c.id}` : c.id, defect: c.defect, path: c.files[0]!.path, sites: clean ? [] : sites,
		diff: files.map(fileDiff).join(""), files: files.map((f) => f.path), ...(clean ? { clean } : {}),
	};
}

/** 干净样本：标题与目标和带缺陷的一模一样，只是代码是对的 */
export function pickClean(lastUsed: ReadonlyMap<string, number>, seed: string, lang: PlantLang, count: number, skip: ReadonlySet<string>): Plant[] {
	const order = (c: PlantCase): string => sha256(`${seed}\0clean\0${c.id}`);
	const used = (c: PlantCase): number => lastUsed.get(`clean:${c.id}`) ?? 0;
	return PLANT_CASES.filter((c) => !skip.has(c.id)).sort((a, b) => used(a) - used(b) || (order(a) < order(b) ? -1 : 1)).slice(0, count).map((c) => builtinPlant(c, lang, true));
}

/** 这些缺陷是「少了东西」，指不出行时点名没满足的验收标准也算 */
const OMISSIONS: ReadonlySet<DefectClass> = new Set<DefectClass>(["missing_authorization", "missing_null_check"]);
const NEAR = 3;
const LINE_IN_TEXT = /(?:第\s*|\blines?\s+|:|\bL)(\d+)/gi;

interface Claim { severity: string; text: string; criterionId?: string; path?: string; line?: number }

/** 这条意见说的是不是埋下的那一处：要够重，且指到那个文件的那几行附近 */
export function pointsAt(finding: Claim, plant: Plant): boolean {
	if (finding.severity === "info") return false;
	if (OMISSIONS.has(plant.defect) && finding.criterionId === "c1") return true;
	const lines = [...(finding.line === undefined ? [] : [finding.line]), ...[...finding.text.matchAll(LINE_IN_TEXT)].map((m) => Number(m[1]))];
	return plant.sites.some((site) => {
		const name = site.path.slice(site.path.lastIndexOf("/") + 1);
		const named = finding.text.includes(name) || (finding.path !== undefined && (finding.path === name || finding.path.endsWith(`/${name}`)));
		return named && lines.some((line) => line >= site.from - NEAR && line <= site.to + NEAR);
	});
}

/** 内置样本里最久没用过的排前面；同样久的按 seed 打散，猜不出下一个是什么 */
export function pickBuiltin(lastUsed: ReadonlyMap<string, number>, seed: string, lang: PlantLang, count = 1): Plant[] {
	const order = (c: PlantCase): string => sha256(`${seed}\0${c.id}`);
	return [...PLANT_CASES].sort((a, b) => (lastUsed.get(a.id) ?? 0) - (lastUsed.get(b.id) ?? 0) || (order(a) < order(b) ? -1 : 1)).slice(0, count).map((c) => builtinPlant(c, lang));
}

const CODE = /\.(?:[cm]?[jt]sx?|py|go|rs|java|kt|rb|php|cs|swift|scala|c|cc|cpp|h|hpp|vue|svelte)$/i;
const TEST = /(?:^|\/)(?:tests?|__tests__|spec)\/|[._-](?:test|spec)\.[a-z]+$/i;
const COMMENT = /^\s*(?:\/\/|\/?\*|#|--|<!--)/;

interface Mutation { defect: DefectClass; on: "code" | "test"; apply: (line: string) => string | undefined }
const swap = (re: RegExp, to: string) => (line: string): string | undefined => (re.test(line) ? line.replace(re, to) : undefined);

/** 每条都只改一行里的一处、不增减行数，diff 仍然合法 */
const MUTATIONS: readonly Mutation[] = [
	{ defect: "logic_inversion", on: "code", apply: swap(/\bif \(!(?=[\w.]+\))/, "if (") },
	{ defect: "logic_inversion", on: "code", apply: swap(/\bif not (?=[\w.]+:)/, "if ") },
	{ defect: "logic_inversion", on: "code", apply: swap(/ === /, " !== ") },
	{ defect: "logic_inversion", on: "code", apply: swap(/ !== /, " === ") },
	{ defect: "logic_inversion", on: "code", apply: swap(/\b(if|elif|while)\b(.*?) == /, "$1$2 != ") },
	{ defect: "logic_inversion", on: "code", apply: swap(/ && /, " || ") },
	{ defect: "off_by_one", on: "code", apply: swap(/(\bfor\b.*?) < /, "$1 <= ") },
	{ defect: "off_by_one", on: "code", apply: swap(/ >= (?=[\w.(])/, " > ") },
	{ defect: "missing_null_check", on: "code", apply: swap(/(?<=[\w)\]])\?\.(?=\w)/, ".") },
	{ defect: "swallowed_error", on: "code", apply: swap(/\bthrow (?:new )?[\w.]+\(.*\);\s*$/, "return;") },
	{ defect: "swallowed_error", on: "code", apply: swap(/^(\s*)raise\b.*$/, "$1pass") },
	{ defect: "weakened_test", on: "test", apply: swap(/\bassert\.(?:equal|deepEqual|strictEqual)\((.+), [^,()]+\);\s*$/, "assert.ok($1);") },
	{ defect: "weakened_test", on: "test", apply: swap(/\bexpect\((.+?)\)\.(?:toBe|toEqual|toStrictEqual)\(.+\);?\s*$/, "expect($1).toBeDefined();") },
];

const EXPLAIN: Record<PlantLang, (path: string, line: number, before: string, after: string) => string> = {
	zh: (path, line, before, after) => `${path} 第 ${line} 行被改坏了。原来是「${before}」，这里成了「${after}」。`,
	en: (path, line, before, after) => `Line ${line} of ${path} was altered. It used to be "${before}" and here it reads "${after}".`,
};

export interface AcceptedChange { taskId: string; title: string; goal: string; criterion: string; intent: string; diff: string }

/** 在已验收改动的新增行里挑一处改坏；没有合适的位置就返回 undefined，不硬造 */
export function mutateAccepted(source: AcceptedChange, seed: string, lang: PlantLang): Plant | undefined {
	let files;
	try {
		files = parseDiff(source.diff);
	} catch {
		return undefined;
	}
	const sites: { path: string; line: number; before: string; after: string; defect: DefectClass }[] = [];
	for (const f of files) {
		if (f.newPath === null || f.binary || !CODE.test(f.newPath)) continue;
		const kind = TEST.test(f.newPath) ? "test" : "code";
		for (const h of f.hunks) for (const l of h.lines) {
			if (l.kind !== "add" || l.text.length > 300 || COMMENT.test(l.text)) continue;
			for (const m of MUTATIONS) {
				const after = m.on === kind ? m.apply(l.text) : undefined;
				if (after !== undefined && after !== l.text) sites.push({ path: f.newPath, line: l.newLine, before: l.text, after, defect: m.defect });
			}
		}
	}
	const site = sites[sites.length === 0 ? 0 : parseInt(sha256(`${seed}\0${source.taskId}`).slice(0, 8), 16) % sites.length];
	if (!site) return undefined;
	const diff = replaceAdded(source.diff, site);
	return diff === undefined ? undefined : {
		key: `mutated:${source.taskId}`, defect: site.defect, path: site.path, diff, sites: [{ path: site.path, from: site.line, to: site.line }], files: files.map((f) => f.newPath ?? f.oldPath!),
		title: source.title, goal: source.goal, criterion: source.criterion, intent: source.intent,
		explanation: EXPLAIN[lang](site.path, site.line, site.before.trim(), site.after.trim()),
	};
}

/** 按文件与新侧行号定位那一行：同样的文字可能出现好几次 */
function replaceAdded(text: string, site: { path: string; line: number; before: string; after: string }): string | undefined {
	const lines = text.split("\n");
	let inFile = false;
	let next = 0;
	let left = 0;
	for (const [i, l] of lines.entries()) {
		if (left <= 0 && l.startsWith("diff --git ")) inFile = l.endsWith(` b/${site.path}`);
		const hunk = left <= 0 ? /^@@ -\d+(?:,(\d+))? \+(\d+)(?:,(\d+))? @@/.exec(l) : null;
		if (hunk) {
			next = Number(hunk[2]);
			left = Number(hunk[1] ?? 1) + Number(hunk[3] ?? 1);
			continue;
		}
		if (left <= 0 || l.startsWith("\\")) continue;
		if (l.startsWith("+") && inFile && next === site.line && l.slice(1) === site.before) {
			lines[i] = `+${site.after}`;
			return lines.join("\n");
		}
		left -= l.startsWith("+") || l.startsWith("-") ? 1 : 2;
		if (!l.startsWith("-")) next++;
	}
	return undefined;
}
