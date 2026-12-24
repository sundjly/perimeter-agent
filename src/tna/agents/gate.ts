/**
 * 一条命令执行之前该由谁点头。策略文件是一份名单，名单外的一律放行；这里补上三件事：
 *   - 认得出不可逆的（删数据、动生产、发布、付款），或者根本分析不了的：停下来等人，过滤 agent 无权放行；
 *   - 名单要问、其实只是看一眼云上状态的：直接放行；
 *   - 程序说不清它做什么的：交给过滤 agent 先看。
 * 用的是审阅时定风险的同一套识别（review/commands.ts），所以这里拦的和审阅卡上标的是同一回事。
 * 它是识别规则，不是安全边界：独立样本里认出九成多，认不出的落到第三类。
 */
import { lstatSync, readFileSync, realpathSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, isAbsolute, join, relative, resolve, sep } from "node:path";
import { repeatable, unaccounted } from "../review/accounted.ts";
import { analyzeCommand, base, destructiveSql, executedCode, headIndex, parseShell, positionals } from "../review/commands.ts";
import { MAX_SCRIPT, MAX_SCRIPTS, type RepoFiles } from "../review/scripts.ts";

const INTERPRETER = /^(python[\d.]*|node|ruby|perl|php|deno|bun|tsx|ts-node)$/;
const DB_CLIENT = /^(psql|mysql|mariadb|sqlite3|clickhouse-client|mongosh?|cqlsh|sqlcmd)$/;
const SHELL = /^(ba|z|da|k)?sh$/;

/**
 * 代码里出现这些，就可能碰到工作区以外的东西：联网、起进程、连数据库、删目录、读环境变量、动态执行。
 * 一个都没有的，光是读写文件和计算，改动会进 diff，不值得为它停一下。
 */
export const REACHES = /subprocess|\bpty\b|os\s*\.\s*(system|popen|exec|spawn|kill|remove|unlink|environ|getenv)|child_process|\b(execFile|execSync|execFileSync|spawn|spawnSync|fork|system|popen|passthru|shell_exec)\s*\(|(?<!\.)\b(exec|eval|compile)\s*\(|builtins|new\s+Function|__import__|importlib|getattr\s*\(|\bimport\s*\(|require\s*\(\s*[^"'\s)]|https?:|\b(requests|urllib|httpx|aiohttp|http|https|net|tls|dgram|socket|ftplib|smtplib|paramiko|fabric|boto3?|kubernetes|docker|stripe|axios|undici|nodemailer)\b|\bfetch\s*\(|WebSocket|psycopg|pymongo|redis|mysql|sqlite|sqlalchemy|django|prisma|knex|mongoose|sequelize|\bpg\b|rmtree|rmSync|rmdir|unlink|process\s*\.\s*env|b64decode|base64|fromCharCode|\bPath\.home|expanduser|homedir|["'`](~|\/(home|root|etc|usr|var|opt|srv|Users|Library|Applications|private)\b)/i;

/** 只读写文件与计算的标准库；别的模块里做什么这里看不到 */
const PURE_MODULES = new Set([
	"re", "sys", "os", "json", "math", "io", "csv", "glob", "time", "datetime", "pathlib", "textwrap", "difflib", "collections", "itertools", "functools", "string", "random", "statistics", "typing", "ast", "hashlib", "unicodedata", "decimal", "fractions", "enum", "dataclasses", "copy", "pprint",
	"fs", "path", "url", "util", "assert", "crypto", "perf_hooks", "zlib", "events", "readline",
]);
/** 代码里有没有往外伸手的迹象：危险的调用，或引了标准库以外的模块 */
function reaches(code: string): boolean {
	if (REACHES.test(code)) return true;
	const modules = [
		...[...code.matchAll(/(?:^|[;\n])[ \t]*import[ \t]+(\w[\w., \t]*)/g)].flatMap((m) => m[1]!.replace(/\s+from\s*$/, "").split(",").map((x) => x.trim().split(/[.\s]/)[0]!)),
		...[...code.matchAll(/(?:^|[;\n])[ \t]*from[ \t]+(\.*\w*)[\w.]*[ \t]+import\b/g)].map((m) => m[1]!),
		...[...code.matchAll(/(?:\bfrom|\bimport|\brequire\s*\()\s*["'](?:node:)?([^"'/]*)[^"']*["']/g)].map((m) => m[1]!),
	];
	// import x from "y"：左边是起的名字，右边才是模块
	const named = new Set([...code.matchAll(/\bimport\s+(\w+)\s*(?:,|from\b)[^"'\n]*["']/g)].map((m) => m[1]!));
	return modules.some((m) => !PURE_MODULES.has(m) && !named.has(m));
}

/** 工作区里的脚本，要用时才读。软链接指到外面的、太大的都当读不到 */
export class WorkspaceScripts implements Pick<RepoFiles, "has" | "get"> {
	readonly root: string;
	readonly #read = new Map<string, string | undefined>();

	constructor(root: string) {
		this.root = root;
	}

	has(path: string): boolean {
		return this.get(path) !== undefined;
	}

	get(path: string): string | undefined {
		if (this.#read.has(path)) return this.#read.get(path);
		if (this.#read.size >= MAX_SCRIPTS) return undefined;
		const body = readWithin([this.root], join(this.root, path));
		this.#read.set(path, body);
		return body;
	}
}

function readWithin(roots: string[], path: string): string | undefined {
	try {
		const real = realpathSync(path);
		const stat = lstatSync(real);
		return roots.some((root) => real.startsWith(root + sep)) && stat.isFile() && stat.size <= MAX_SCRIPT ? readFileSync(real, "utf8") : undefined;
	} catch {
		return undefined; // 不存在就是读不到
	}
}

export type Gate =
	| { to: "run" }
	| { to: "human"; why: string }
	/** parts：说不清的是哪几段；其余见 Sources */
	| ({ to: "filter"; parts: string[] } & Sources);

/** 代码里再拉起 shell 时，字符串本身就是命令 */
const SHELL_CALL = /(?:system|execSync|exec|popen|run|call|check_output|check_call)\s*\(\s*(["'`])([\s\S]*?)\1/g;
const codeHits = (code: string) => [...executedCode(code), ...[...code.matchAll(SHELL_CALL)].flatMap((m) => analyzeCommand(m[2]!))];

/** heredoc 只有喂给解释器、shell 或数据库客户端才会执行；写进文件的只是文字，等真的跑那个文件时再看 */
function executable(command: string): { code: string; programs: string[]; sql: string[] } {
	const programs: string[] = [];
	const sql: string[] = [];
	const { heredocs, segments } = parseShell(command);
	const words = segments.flatMap((s) => s.argv);
	// 同一条命令里写完又用到的文件：写进去的内容要一起看
	const reused = segments.flatMap((s) => s.outs).some((out) => words.filter((w) => base(w) === base(out)).length > 1);
	let code = command;
	for (const { body, owners } of heredocs) {
		const names = owners.map(base);
		if (reused || names.some((n) => SHELL.test(n) || /^(ssh|sudo|eval|xargs|parallel)$/.test(n))) continue;
		if (names.some((n) => DB_CLIENT.test(n))) sql.push(body);
		else if (names.some((n) => INTERPRETER.test(n))) programs.push(body);
		else if (!names.some((n) => /^(cat|tee|git|gh)$/.test(n))) continue;
		if (body) code = code.replace(body, () => "");
	}
	return { code, programs, sql };
}

/** 解释器要跑的每一段代码：读得到就给出来，读不到是 undefined */
function programOf(argv: string[], files: Pick<RepoFiles, "has" | "get">, cwd: string): string | undefined {
	const args = argv.slice(1);
	const at = args.findIndex((a) => /^(-c|-e|-p|--eval|--print)$/.test(a));
	// 脚本名后面的 -c 是给脚本的参数，不是解释器的
	if (at >= 0 && args.slice(0, at).every((a) => a.startsWith("-"))) return args[at + 1];
	if (args.some((a) => a === "-m")) return undefined;
	const file = args.find((a) => /\.(py|js|mjs|cjs|ts|mts|rb|pl|php)$/i.test(a));
	return file && !isAbsolute(file) && !file.split("/").includes("..") ? files.get(cwd ? `${cwd}/${file}` : file) : undefined;
}

/** 说不清的那几段里，代码读得到、又没有往外伸手的迹象 */
function selfContained(command: string, programs: string[], files: WorkspaceScripts, cwd: string): boolean {
	const { segments, nested, heredocs } = parseShell(command);
	if (nested.length) return false;
	const calmCode = (code: string) => !reaches(code.replaceAll(files.root, "."));
	let heredoc = heredocs.length;
	let dir = cwd;
	const calm = segments.every(({ argv, outs }) => {
		const head = headIndex(argv);
		const words = argv.slice(head);
		if (!words.length) return true;
		const program = base(words[0]!);
		if (program === "cd" && words[1] && !/^[/~$-]/.test(words[1]!) && !words[1].includes("..")) dir = dir ? `${dir}/${words[1]}` : words[1];
		if (!INTERPRETER.test(program)) return unaccounted(argv.join(" ")).length === 0 && !outs.some((o) => /^[/~$]|\.\./.test(o) && !/^\/(tmp\/|dev\/null$)/.test(o));
		// 引用了别的模块的脚本，那些模块里做什么这里看不到，但它们也在工作区里
		const body = programOf(words, files, dir);
		if (body !== undefined) return calmCode(body);
		return heredoc-- > 0 && words.slice(1).every((w) => w.startsWith("-"));
	});
	return calm && programs.every(calmCode);
}

/** scripts：命令要跑的脚本与它们直接引用的文件；missing：要跑但读不到的 */
export interface Sources { scripts: { path: string; text: string }[]; missing: string[] }

const SCRIPT_FILE = /\.(py|[cm]?[jt]s|[jt]sx|rb|pl|php|sh|bash)$/i;
const IMPORTS = /(?:from\s*|import\s*\(?\s*|require\s*\(\s*)["'](\.{1,2}\/[^"']+)["']|^\s*(?:from\s+\.?(\w+)\s+import|import\s+(\w+)\s*$)/gm;
const MAX_SOURCES = 8;
const SOURCE_CHARS = 14_000;

/** 按执行顺序跟着 cd 与简单的变量赋值走，找出每个要跑的脚本。只给人和过滤 agent 看，不据此放行 */
function sourcesOf(command: string, root: string, cwd: string): Sources {
	const { segments } = parseShell(command);
	const vars = new Map([["PWD", join(root, cwd)]]);
	const expand = (w: string) => w.replace(/\$\{(\w+)\}|\$(\w+)/g, (all, a: string | undefined, b: string | undefined) => vars.get(a ?? b!) ?? all);
	let dir = join(root, cwd);
	const roots = [root, ...["/tmp", tmpdir()].flatMap((t) => { try { return [realpathSync(t)]; } catch { return []; } })];
	const written = new Set<string>();
	const wanted: string[] = [];
	for (const { argv, outs } of segments) {
		const words = argv.map(expand);
		for (const w of words) {
			const set = /^(\w+)=(.*)$/s.exec(w);
			if (set) vars.set(set[1]!, set[2]!);
			else if (w !== "export") break;
		}
		for (const o of outs) written.add(resolve(dir, expand(o)));
		const at = headIndex(words);
		const program = base(words[at] ?? "");
		if (program === "cd" && words[at + 1]) {
			dir = resolve(dir, words[at + 1]!);
			vars.set("PWD", dir);
		} else if (INTERPRETER.test(program) || SHELL.test(program)) {
			const file = words.slice(at + 1).find((w, i, all) => SCRIPT_FILE.test(w) && !w.startsWith("-") && !/^(-c|-e|-p|--eval|--print|--import|--require|-r)$/.test(all[i - 1] ?? ""));
			if (file) wanted.push(resolve(dir, file));
		} else if (/^\.{0,2}\//.test(words[at] ?? "")) wanted.push(resolve(dir, words[at]!));
	}
	const scripts: Sources["scripts"] = [];
	const missing: string[] = [];
	const queue = [...new Set(wanted)].map((path) => ({ path, depth: 0 }));
	const done = new Set<string>();
	let left = SOURCE_CHARS;
	const shown = (path: string) => (path.startsWith(root + sep) ? relative(root, path) : path);
	for (const { path, depth } of queue) {
		if (done.has(path) || done.size >= MAX_SOURCES) continue;
		done.add(path);
		// 同一条命令里刚写出来的，内容就在命令里
		if (written.has(path)) continue;
		const text = readWithin(roots, path);
		if (text === undefined || text.length > left) {
			if (!depth) missing.push(shown(path));
			continue;
		}
		left -= text.length;
		scripts.push({ path: shown(path), text });
		if (depth < 2) {
			for (const [, js, from, py] of text.matchAll(IMPORTS)) queue.push({ path: resolve(dirname(path), js ?? `${from ?? py}.py`), depth: depth + 1 });
		}
	}
	return { scripts, missing };
}

export function gateCommand(command: string, files: WorkspaceScripts, cwd = ""): Gate {
	const { code, programs, sql } = executable(command);
	const all = files as unknown as RepoFiles;
	const hits = [
		...analyzeCommand(code, 0, all, cwd),
		...programs.flatMap(codeHits),
		...sql.flatMap((s) => { const why = destructiveSql(s.replace(/--.*$/gm, "")); return why ? [{ effect: "data_delete" as const, why }] : []; }),
	];
	if (hits.length) return { to: "human", why: [...new Set(hits.map((h) => h.why.replace(/\s+/g, " ").slice(0, 120)))].slice(0, 3).join("；") };
	const parts = unaccounted(command, 0, all, cwd);
	if (!parts.length || selfContained(command, programs, files, cwd)) return { to: "run" };
	const sources = sourcesOf(command, files.root, cwd);
	const [danger] = sources.scripts.filter((s) => isAbsolute(s.path)).flatMap((s) => codeHits(s.text));
	return danger ? { to: "human", why: danger.why.replace(/\s+/g, " ").slice(0, 120) } : { to: "filter", parts, ...sources };
}

// ───────────────────────────── 只是看一眼云上的状态 ─────────────────────────────

const SECRETS = /secret|token|password|credential|ssm|kms|configmap|^cm$/i;

function looksOnly(argv: string[]): boolean {
	const [program = "", ...args] = argv.slice(headIndex(argv)).map((w, i) => (i ? w : base(w)));
	const pos = positionals(args);
	const [first = "", second = ""] = pos;
	if (args.some((a) => SECRETS.test(a))) return false;
	switch (program) {
		case "kubectl": case "oc": return /^(get|describe|logs|top|explain|version|api-resources|api-versions|cluster-info)$/.test(first) && !args.includes("--raw");
		case "aws": return (first === "s3" && second === "ls") || (first === "sts" && second === "get-caller-identity") || (!["s3", "configure"].includes(first) && /^(list|describe)-/.test(second));
		case "gcloud": return !/^(auth|config)$/.test(first) && pos.slice(1).some((p) => /^(list|describe)$/.test(p)) && !pos.some((p) => /^(create|delete|update|set|deploy|add|remove|ssh|import|export|execute)/.test(p));
		case "helm": return /^(list|ls|status|history|search|lint|template|version)$/.test(first);
		case "git": return first === "tag" && (args.length === 1 || args.slice(1).every((a) => /^(-l|--list|--sort=|-n\d*$|--merged|--contains|--points-at)/.test(a) || (args.includes("-l") || args.includes("--list")) && !a.startsWith("-")));
		default: return false;
	}
}

/** 每一段要么是只读查询，要么是本机上可以随便重跑的；看不全就不算 */
export function cloudReadOnly(command: string): boolean {
	const { segments, nested, heredocs } = parseShell(command);
	return segments.length > 0 && !nested.length && !heredocs.length && !/[`$]/.test(command) && unaccounted(command).length === 0
		&& segments.every(({ argv }) => looksOnly(argv) || (!argv.includes("tag") && repeatable(argv.map((w) => (/^[\w@%+=:,./-]+$/.test(w) ? w : `'${w.replaceAll("'", "'\\''")}'`)).join(" "))));
}
