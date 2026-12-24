/**
 * 替人定下的事：agent 做完之后，请求里没说、它自己拿了主意的行为。每件配一个能跑的例子。
 * 模型只负责指出该看哪儿；例子的结果由程序在副本里跑出来，改动前、改动后各一次，不听模型说。
 * 人点过头的记在 .tna/decisions.jsonl，跟着仓库走：以后不再问，也不能悄悄变回去。
 */
import { existsSync } from "node:fs";
import { join } from "node:path";
import { REACHES } from "../agents/gate.ts";
import { type DiffFile } from "../review/diff.ts";
import type { Fork } from "./counter.ts";
import { appendLine, readLines } from "./local.ts";

export const DECISIONS = ".tna/decisions.jsonl";
export const MAX_DECISIONS = 6;
const RUN_MS = 20_000;
const MAX_CODE = 4000;
const SHOWN = 600;

export type Lang = "js" | "ts" | "python" | "ruby" | "php" | "sh";
/** 一个例子：放在仓库根目录跑的一小段程序 */
export interface Example { lang: Lang; code: string }
/** before 只有改动前也跑得成才有。failed：例子自己写错了，没跑成，不能当证据 */
export interface Outcome { before?: string; after?: string; failed?: string }
export interface Decision extends Example, Outcome {
	decision: string;
	alternative: string;
	/** 模型照代码的意思算出来该打印什么；和实跑对不上，不是它读错了，就是代码算错了 */
	claimed?: string;
	/** 以前定过、现在变了的（settled），或者上次要改、还没变的（wanted）：before 是当时的结果 */
	again?: "settled" | "wanted";
}
/** 定过的事。out 是点头时跑出来的结果，以后照它核对 */
export interface Settled extends Example { v: 1; decision: string; out: string; by: string; at: string }

const EXT: Record<Lang, string> = { js: "mjs", ts: "mts", python: "py", ruby: "rb", php: "php", sh: "sh" };
export const isLang = (x: unknown): x is Lang => typeof x === "string" && Object.hasOwn(EXT, x);

/** 例子是模型写的，只许读和算：会联网、起进程、删改文件的一律不跑 */
const WRITES = /\b(writeFile|writeFileSync|appendFile|appendFileSync|createWriteStream|rename|renameSync|copyFile|chmod|mkdir|shutil|write_text|write_bytes|File\.(write|open|delete)|file_put_contents|fopen)\b|\bopen\s*\([^)]*(?:,|=)\s*["'][rbt]*[wax+]/;
export function tooFar(code: string): boolean {
	const text = code.replace(/https?:\/\/[^\s"'`]*/g, "");
	return REACHES.test(text) || WRITES.test(text) || code.length > MAX_CODE;
}

function commandFor(lang: Lang, file: string, root: string): string | undefined {
	const has = (path: string) => existsSync(join(root, path));
	switch (lang) {
		case "js": return `node ${file}`;
		case "ts": return has("node_modules/.bin/tsx") ? `node_modules/.bin/tsx ${file}` : `node ${file}`;
		case "python": return `PYTHONDONTWRITEBYTECODE=1 PYTHONPATH=.:src ${[".venv", "venv"].map((d) => `${d}/bin/python`).find(has) ?? "python3"} ${file}`;
		case "ruby": return `ruby -Ilib ${file}`;
		case "php": return `php ${file}`;
		// 命令行工具的例子用 shell 写最省事，但认不全它会做什么
		case "sh": return undefined;
	}
}

/** 加载不起来、语法不对、名字写错：是例子的错，不是被测代码的行为 */
const BROKEN = /SyntaxError|ReferenceError|IndentationError|NameError|ModuleNotFoundError|ImportError|ERR_MODULE_NOT_FOUND|ERR_UNSUPPORTED|ERR_UNKNOWN_FILE|does not provide an export|is not a function|AttributeError|LoadError|NoMethodError|Cannot find (?:module|package)|command not found/m;
const tidy = (text: string, file: string): string => text.replaceAll(new RegExp(`\\S*${file.replaceAll(".", "\\.")}`, "g"), "example").trim();

/** 抛出来的错也是行为，取说明原因的那一行 */
function thrown(stderr: string): string {
	const lines = stderr.trim().split("\n").map((l) => l.trim()).filter(Boolean);
	return lines.find((l) => /^(?:\w+\.)*\w*(?:Error|Exception|Exit)\b/.test(l)) ?? lines.at(-1) ?? "";
}

export async function runExample(fork: Fork, root: string, example: Example, n = 0): Promise<{ out: string; threw?: true } | { failed: string }> {
	if (tooFar(example.code)) return { failed: "例子会碰到仓库以外的东西，没有跑" };
	const file = `tna-example-${n}.${EXT[example.lang]}`;
	const command = commandFor(example.lang, file, root);
	if (!command) return { failed: "这种例子跑不了" };
	await fork.write(file, example.code);
	try {
		const r = await fork.exec(command, RUN_MS);
		if (r.timedOut) return { failed: "例子跑得太久，停掉了" };
		const err = tidy(r.stderr, file);
		if (r.code !== 0 && BROKEN.test(err)) return { failed: thrown(err).slice(0, 200) };
		const out = [tidy(r.stdout, file), ...(r.code === 0 ? [] : [thrown(err)])].filter(Boolean).join("\n");
		return out ? { out: out.length > SHOWN ? `${out.slice(0, SHOWN)}…` : out, ...(r.code === 0 ? {} : { threw: true as const }) } : { failed: "例子什么都没打印" };
	} finally {
		await fork.write(file, null);
	}
}

/** 把副本退回改动之前 */
export async function rewind(fork: Fork, files: readonly DiffFile[], read: (path: string) => string | undefined): Promise<void> {
	for (const f of files) if (f.newPath !== null && f.newPath !== f.oldPath && f.status !== "copied") await fork.write(f.newPath, null);
	for (const f of files) if (f.oldPath !== null && !f.binary) await fork.write(f.oldPath, read(f.oldPath) ?? null);
}

const valid = (x: Settled): boolean => x.v === 1 && isLang(x.lang) && [x.decision, x.code, x.out, x.by, x.at].every((v) => typeof v === "string");
/** 同一件事后来又定过，以后一次为准 */
export function settled(root: string): Settled[] {
	const last = new Map<string, Settled>();
	for (const x of readLines<Settled>(join(root, DECISIONS)).filter(valid)) last.set(x.code, x);
	return [...last.values()];
}
export const settle = (root: string, d: Example & { decision: string; out: string }, by: string): void =>
	appendLine(join(root, DECISIONS), { v: 1, decision: d.decision, lang: d.lang, code: d.code, out: d.out, by, at: new Date().toISOString() } satisfies Settled, 0o644);

/** 定过的事现在还是不是那样；变了的才给出来 */
export async function drift(fork: Fork, root: string, list = settled(root)): Promise<Decision[]> {
	const out: Decision[] = [];
	for (const [n, x] of list.entries()) {
		const r = await runExample(fork, root, x, n);
		if (!("out" in r)) out.push({ decision: x.decision, alternative: "", lang: x.lang, code: x.code, before: x.out, failed: r.failed, again: "settled" });
		else if (r.out !== x.out) out.push({ decision: x.decision, alternative: "", lang: x.lang, code: x.code, before: x.out, after: r.out, again: "settled" });
	}
	return out;
}
