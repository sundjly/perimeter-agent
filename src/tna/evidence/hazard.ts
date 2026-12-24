/**
 * 没有沙箱时，哪些行不能故意改坏：条件一反，删掉的可能就是人的文件。
 * 不做语法解析，按顶层语句分块。会删、写、起进程、连网的块整块不碰；调它的、它调的、和它共用可变顶层值的块也不碰。
 * 拿不准就多圈：多圈只是少试几处，少圈会出事。
 */
import { maskCode } from "./mask.ts";

const CALLS = new RegExp([
	/\b(rmSync|rmdirSync|unlinkSync|rimraf|removeSync|rmtree|remove_all|RemoveAll|deleteFile|deleteMany|deleteAll|writeFile(Sync)?|appendFile(Sync)?|createWriteStream|truncateSync|renameSync|copyFileSync|execSync|execFile(Sync)?|spawnSync|Popen|ProcessBuilder|sendMail|emptyDir(Sync)?|write_text|write_bytes|remove_file|remove_dir_all|FileUtils)\b/,
	/\b(rm|rmdir|unlink|fetch|axios|urlopen|popen)\s*\(/,
	// regex.exec(…) 不算
	/(?<![\w.$])(exec|spawn|fork|system|eval)\s*\(/,
	/\b(fsp?)(\.promises)?\.(?!(read|exists|stat|lstat|access|realpath|createReadStream|promises|constants)\w*)\w+/,
	/\b(shutil|subprocess|requests|urllib|httpx|https?|net|socket|smtplib|smtp|axios)(\.\w+)+\s*\(/,
	/\bos\.(remove\w*|unlink|rmdir|rename|replace|system|popen|truncate|kill|exec\w*|spawn\w*|Remove\w*|Rename|Create|WriteFile|OpenFile|Truncate)\b/,
	/\b(process\.kill|Runtime\.getRuntime|exec\.Command|Command::new|new WebSocket)\b|\bfs::(remove|write|rename|copy)\w*|\b(File|Files|Directory)\.([Dd]elete|[Uu]nlink|[Ww]rite|[Oo]pen|[Mm]ove|[Cc]opy|Replace)\w*|\b(Process\.Start|deleteRecursively|removeItem|trashItem)\b|\.Delete\s*\(/,
	/\.(spawn|fork|rename|truncate)\s*\(|\b(FileWriter|FileOutputStream|writeText|writeBytes)\b/,
	/\.(destroy|destroyAll|drop|dropTable|dropDatabase|dropCollection)\s*\(|\.delete\(\s*\)/,
].map((r) => r.source).join("|"));
/** 这几样写在字符串里，要连字符串一起看；$`…` 是 zx、Bun、execa 的写法 */
const IN_STRINGS = /(?<![\w$])\$(?:\([^)\n]*\))?`|\b(DROP|TRUNCATE)\s+(TABLE|DATABASE|SCHEMA)\b|\bDELETE\s+FROM\b|\b(require|import)\s*\(\s*["'](node:)?child_process["']|\bopen\s*\([^\n]*["']([rbt]*[wax][rbt+]*|r[bt]*\+)["']/i;

const MODULES = /^(node:)?(fs|fs\/promises|child_process|http2?|https|net|dgram|tls|rimraf|fs-extra|execa|del|axios|node-fetch|got|nodemailer|shelljs|cross-spawn|undici|zx|bun|os|shutil|subprocess|socket|requests|urllib(\.\w+)?|httpx|smtplib)$/;
const FS_READS = /^(read|exists|stat|lstat|access|realpath|createReadStream|constants)/;
const OS_WRITES = "(remove\\w*|unlink|rmdir|rename|replace|system|popen|truncate|kill|exec\\w*|spawn\\w*)";

const word = (name: string): string => `(?<![\\w$])${name.replace(/\$/g, "\\$")}(?![\\w$])`;

/** 从这些模块引进来的名字，不管怎么用都算 */
function imported(code: string, python: boolean): RegExp[] {
	const out: RegExp[] = [];
	const bind = (module: string, name: string, original: string | undefined) => {
		if (!MODULES.test(module) || !/^[\w$]+$/.test(name)) return;
		const fs = /^(node:)?(fs|fs\/promises|fs-extra)$/.test(module);
		const os = module === "os" || module === "node:os";
		if (original !== undefined && original !== "promises") {
			if (fs && FS_READS.test(original)) return;
			if (os && !new RegExp(`^${OS_WRITES}$`).test(original)) return;
			out.push(new RegExp(word(name)));
		} else if (os) out.push(new RegExp(`${word(name)}\\.${OS_WRITES}(?!\\w)`));
		else if (fs) out.push(new RegExp(`${word(name)}(?!\\.(promises\\.)?(read|exists|stat|lstat|access|realpath|createReadStream|constants))`));
		else out.push(new RegExp(word(name)));
	};
	const names = (module: string, clause: string) => {
		for (const [, braces] of clause.matchAll(/\{([^}]*)\}/g)) {
			for (const part of braces!.split(",")) {
				const [original, name] = part.trim().split(/\s+as\s+|\s*:\s*/);
				if (original) bind(module, name ?? original, original);
			}
		}
		for (const part of clause.replace(/\{[^}]*\}/g, "").split(",")) if (part.trim()) bind(module, part.trim().replace(/^(type\s+)?(\*\s+as\s+)?/, ""), undefined);
	};
	if (python) {
		for (const [, module, list] of code.matchAll(/^\s*from\s+([\w.]+)\s+import\s+(\([^)]*\)|[^\n]+)/gm)) names(module!, `{${list!.replace(/[()]/g, "")}}`);
		for (const [, list] of code.matchAll(/^\s*import\s+([\w. ,]+)/gm)) {
			for (const part of list!.split(",")) {
				const [module, name] = part.trim().split(/\s+as\s+/);
				if (module) bind(module, name ?? module.split(".")[0]!, undefined);
			}
		}
		return out;
	}
	for (const [, clause, module] of code.matchAll(/\bimport\s+([\w$\s{},*]+?)\s+from\s*["']([^"']+)["']/g)) names(module!, clause!);
	for (const [, clause, module] of code.matchAll(/\b(?:const|let|var|import)\s+(\{[^}]*\}|[\w$]+)\s*=\s*(?:await\s+)?(?:require|import)\s*\(\s*["']([^"']+)["']\s*\)/g)) names(module!, clause!);
	return out;
}

/** 整块只是一条导入语句。后面还跟着别的就不算：括号对不上时整份文件是一块，开头往往就是导入 */
const IMPORT = new RegExp(`^(?:${[
	/import\s+[\w$\s{},*]+?\s+from\s*["'][^"'\n]*["']/,
	/import\s*["'][^"'\n]*["']/,
	/from\s+[\w.]+\s+import\s+(?:\([^)]*\)|[\w ,*]+)/,
	/import[ \t]+[\w.]+(?:[ \t]+as[ \t]+\w+)?(?:[ \t]*,[ \t]*[\w.]+(?:[ \t]+as[ \t]+\w+)?)*/,
	/import\s*\([^)]*\)/,
	/(?:const|let|var)\s+(?:\{[^}]*\}|[\w$]+)\s*=\s*require\s*\(\s*["'][^"'\n]*["']\s*\)/,
	/(?:use|using|package)[ \t][^;\n]*/,
	/#include[^\n]*/,
].map((r) => r.source).join("|")})\\s*;?$`);
const CONTINUES = /^(else|elif|except|finally|catch)\b|^[)\]}{.?:&|+]/;

/** 顶层语句的起始行号（从 0 数）。括号对不上说明没看懂，整份算一块 */
function blockStarts(lines: string[], masked: string[]): number[] {
	const starts = [0];
	let depth = 0;
	let open = false;
	for (let i = 0; i < masked.length; i++) {
		const code = masked[i]!;
		if (i > 0 && depth === 0 && !open && code.trim() && !/^\s/.test(code) && !CONTINUES.test(code)) starts.push(i);
		for (const c of code) {
			if ("([{".includes(c)) depth++;
			else if (")]}".includes(c) && --depth < 0) return [0];
		}
		// 看原文的结尾：字符串抹掉以后，`x = "a"` 会像是没写完
		if (code.trim()) open = /[=+\-*/&|?,.(\\]$|=>$/.test(lines[i]!.trimEnd()) && !/\*\/$/.test(lines[i]!.trimEnd());
	}
	return depth === 0 ? starts : [0];
}

const DECLARED = /^\s*(?:export\s+)?(?:default\s+)?(?:(?:pub(?:\(\w+\))?|public|private|protected|static|final|async|abstract)\s+)*(?:function\b\s*\*?|class\b|def\b|func\b|fn\b)\s*(?:\([^)]*\)\s*)?([\w$]+)/;
const METHOD = /^\s+(?:(?:public|private|protected|static|async|override|get|set)\s+)*\*?([\w$]+)\s*(?:\([^;]*\)\s*(?::[^={]+)?\{|[:=]\s*(?:async\s*)?(?:function\b|\([^)]*\)\s*(?::[^=]+)?=>|[\w$]+\s*=>))/;
const BOUND = /^(?:export\s+)?(?:(const|let|var)\s+)?(?:(?:module\.)?exports\.|[\w$]+\.prototype\.)?([\w$]+|\{[^}=]*\}|\[[^\]=]*\])\s*(?::[^=]+)?:?=(?!=)\s*(.*)/;
const KEYWORD = new Set(["if", "for", "while", "switch", "catch", "return", "function", "constructor"]);

interface Block { from: number; to: number; code: string; defines: Set<string>; shared: Set<string>; words: Set<string> }

/** 不能改坏的行号（从 1 数） */
export function hazardLines(text: string, path: string): Set<number> {
	const lines = text.split("\n");
	const masked = maskCode(text, path).split("\n");
	const strict = maskCode(text, path, "holes").split("\n");
	const bare = maskCode(text, path, "strings");
	const uncommented = bare.split("\n");
	const python = /\.py$/i.test(path);
	const names = imported(bare, python);
	const starts = blockStarts(lines, masked);
	const blocks: Block[] = starts.map((from, i) => {
		const to = starts[i + 1] ?? lines.length;
		const importing = IMPORT.test(uncommented.slice(from, to).join("\n").trim());
		const code = importing ? "" : strict.slice(from, to).join("\n");
		const defines = new Set<string>();
		const shared = new Set<string>();
		if (!importing) {
			for (let n = from; n < to; n++) {
				const named = DECLARED.exec(masked[n]!)?.[1] ?? METHOD.exec(masked[n]!)?.[1];
				if (named && !KEYWORD.has(named)) defines.add(named);
				const bound = BOUND.exec(masked[n]!);
				if (!bound) continue;
				const [, kind, what, value] = bound;
				// 能被别处改掉的值：let、var、没有关键字的赋值，以及装东西的对象和数组
				const mutable = kind !== "const" || /^([{[]|new\s)/.test(value!);
				for (const name of what!.match(/[\w$]+/g) ?? []) {
					defines.add(name);
					if (mutable && !/=>|\bfunction\b/.test(value!)) shared.add(name);
				}
			}
		}
		return { from, to, code, defines, shared, words: new Set(code.match(/[A-Za-z_$][\w$]*/g)) };
	});
	const shells = /\.(rb|php)$/i.test(path);
	const dangerous = (b: Block): boolean => b.code !== "" && (CALLS.test(b.code) || names.some((r) => r.test(b.code))
		|| IN_STRINGS.test(uncommented.slice(b.from, b.to).join("\n")) || (shells && /`|%x/.test(uncommented.slice(b.from, b.to).join("\n"))));

	const held = new Set(blocks.filter(dangerous));
	const grow = (more: (b: Block) => boolean) => {
		for (let before = -1; before !== held.size;) {
			before = held.size;
			for (const b of blocks) if (!held.has(b) && more(b)) held.add(b);
		}
	};
	const uses = (b: Block, name: string) => b.words.has(name) && !b.defines.has(name);
	// 先往上：调它的；再往下：它们调的。条件反在哪一头，删错的都可能是同样的东西
	grow((b) => [...held].some((h) => [...h.defines].some((n) => uses(b, n))));
	grow((b) => [...held].some((h) => [...b.defines].some((n) => uses(h, n)))
		|| blocks.some((d) => [...d.shared].some((n) => b.words.has(n) && [...held].some((h) => h.words.has(n)))));

	const out = new Set<number>();
	for (const b of held) for (let n = b.from; n < b.to; n++) out.add(n + 1);
	return out;
}
