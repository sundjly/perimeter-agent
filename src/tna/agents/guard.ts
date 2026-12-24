/**
 * 一次运行里每个工具调用的裁决：同一套策略引擎，套在任何第三方 agent 上。
 *
 * 能做到什么要说准确：命令里的路径是按 shell 词法猜的，挡得住正常 agent 与被诱导的 agent，
 * 挡不住存心绕过的人（解释器一行流、base64）。兜底有两层：运行结束后按实际改动复查，
 * 命中禁改路径的一律还原；交付只由 TNA 做，agent 手里没有任何凭据。
 */
import { lstatSync, readlinkSync, realpathSync } from "node:fs";
import { homedir } from "node:os";
import { basename, dirname, isAbsolute, join, relative, resolve, sep } from "node:path";
import type { Verdict } from "../../policy/engine.ts";
import { pathGlobToRegex } from "../../policy/glob.ts";
import type { CommandPolicy } from "../orchestrator/settings.ts";
import { cloudReadOnly, gateCommand, WorkspaceScripts } from "./gate.ts";
import type { ToolAction } from "./types.ts";

/**
 * 裁决结果。带 review 的可以先给过滤 agent 看：它说放行就放行，说拿不准就问人。
 * 没有过滤 agent 时只看 decision：allow 的照旧放行，require_approval 的照旧问人。
 * 不带 review 的 require_approval 一定要人点头
 */
export type Judged = Verdict & {
	review?: { why: string; scripts?: { path: string; text: string }[]; missing?: string[]; change?: string };
};

export interface GuardOptions {
	policy: CommandPolicy;
	repo: string;
	team: string;
	workspace: string;
	/** 工作区之外允许读的目录：agent 存放自己长输出的地方 */
	readRoots?: string[];
	/** 工作区之外允许写的目录：agent 自己的临时目录 */
	writeRoots?: string[];
	/** 不许碰的文件：部署把密钥放在别处时用 */
	secretFiles?: string[];
	/** 只出计划：任何会改东西的动作都拒绝 */
	readOnly?: boolean;
	/** 每个会改东西的动作都要人批（L1） */
	stepApproval?: boolean;
	/** 允许联网查资料 */
	web?: boolean;
}

/** 各 agent 在工作区根上放配置的位置 */
export const AGENT_CONFIG_ROOTS = [".claude", ".mcp.json", ".codex", ".opencode", "opencode.json", "opencode.jsonc", ".cursor", ".gemini", ".pi"];
/** 这些文件会改变 agent 自己下次启动时的行为：改了等于给自己放权 */
const AGENT_CONFIG = ["**/.claude/settings*.json", "**/.claude/hooks/**", "**/.mcp.json", "**/.codex/**", "**/.opencode/**", "**/opencode.json", "**/opencode.jsonc", "**/.cursor/**", "**/.gemini/**", "**/.pi/**"]
	.map((glob) => ({ glob, re: pathGlobToRegex(glob) }));

/** 模型的登录与 TNA 自己的令牌：agent 干活用不到，读了只会外泄 */
const LOGINS = [/(^|\/)\.tna\/(keys\.json|token)$/, /(^|\/)\.claude\/\.credentials\.json$/, /(^|\/)\.codex\/auth\.json$/, /(^|\/)opencode\/auth\.json$/];

const allow: Verdict = { decision: "allow" };
const deny = (rule: string, reason: string): Verdict => ({ decision: "deny", rule, reason });

// ───────────────────────────── 命令词法 ─────────────────────────────

export interface ShellPart {
	words: string[];
	/** 输出重定向的目标 */
	writes: string[];
	/** 输入重定向的来源 */
	reads: string[];
}

export interface LexedCommand {
	parts: ShellPart[];
	/** 含命令替换，光看词法说不清会跑什么 */
	opaque: boolean;
	/** 去掉 heredoc 正文后的命令：正文是数据，不该拿去匹配命令规则 */
	code: string;
	heredocs: string[];
}

/** 按 shell 的引号与操作符规则切开 */
export function lexCommand(command: string): LexedCommand {
	const parts: ShellPart[] = [];
	const waiting: { end: string; quoted: boolean; tabs: boolean }[] = [];
	const heredocs: string[] = [];
	let code = "";
	let copied = 0;
	let part: ShellPart = { words: [], writes: [], reads: [] };
	let word: string | undefined;
	let redirect: "write" | "read" | "skip" | "heredoc" | undefined;
	let wordQuoted = false;
	let tabs = false;
	let opaque = false;
	let quote = "";
	const endWord = () => {
		if (word === undefined) return;
		if (redirect === "write") part.writes.push(word);
		else if (redirect === "read") part.reads.push(word);
		else if (redirect === "heredoc") waiting.push({ end: word, quoted: wordQuoted, tabs });
		else if (!redirect) part.words.push(word);
		redirect = undefined;
		word = undefined;
		wordQuoted = false;
	};
	/** at 指向换行符；返回正文结束处（结束标记那一行的末尾） */
	const skipBodies = (at: number): number => {
		for (const doc of waiting.splice(0)) {
			const start = at + 1;
			let from = start;
			for (;;) {
				const end = command.indexOf("\n", from);
				const line = command.slice(from, end < 0 ? command.length : end);
				if ((doc.tabs ? line.replace(/^\t+/, "") : line) === doc.end) {
					const body = command.slice(start, from);
					heredocs.push(body);
					if (!doc.quoted && /`|\$\(/.test(body)) opaque = true;
					code += command.slice(copied, start);
					copied = from;
					at = from + line.length;
					break;
				}
				// 没有结束标记：整段照常当命令看
				if (end < 0) return at;
				from = end + 1;
			}
		}
		return at;
	};
	const endPart = () => {
		endWord();
		if (part.words.length || part.writes.length || part.reads.length) parts.push(part);
		part = { words: [], writes: [], reads: [] };
	};
	for (let i = 0; i < command.length; i++) {
		const c = command[i]!;
		if (quote) {
			if (c === quote) quote = "";
			else if (c === "\\" && quote === '"' && i + 1 < command.length) word += command[++i]!;
			else {
				if (quote === '"' && (c === "`" || (c === "$" && command[i + 1] === "("))) opaque = true;
				word += c;
			}
			continue;
		}
		if (c === "'" || c === '"') { quote = c; word ??= ""; wordQuoted = true; continue; }
		if (c === "\\" && i + 1 < command.length) { const next = command[++i]!; if (next !== "\n") word = (word ?? "") + next; continue; }
		if (c === "`" || (c === "$" && command[i + 1] === "(") || ((c === "<" || c === ">") && command[i + 1] === "(")) { opaque = true; endPart(); if (c !== "`") i++; continue; }
		if (c === "#" && word === undefined) { while (i + 1 < command.length && command[i + 1] !== "\n") i++; continue; }
		if (c === ">" || c === "<") {
			// 2>&1 这类只是复制描述符；前面的数字不是参数
			if (word !== undefined && /^(\d+|&)$/.test(word)) word = undefined;
			endWord();
			let op = c;
			while (/[<>|&]/.test(command[i + 1] ?? "")) op += command[++i]!;
			tabs = op === "<<" && command[i + 1] === "-";
			if (tabs) i++;
			redirect = op.endsWith("&") ? (/[\d-]/.test(command[i + 1] ?? "") ? "skip" : "write") : op === "<<" ? "heredoc" : op.startsWith("<<") ? "skip" : c === ">" ? "write" : "read";
			continue;
		}
		if (/[;|&(){}\n]/.test(c)) {
			// foo{a,b} 与 ${x} 里的花括号不是分隔符
			if ((c === "{" || c === "}") && word !== undefined) { word += c; continue; }
			if (c === "&" && command[i + 1] === ">") { word = "&"; continue; }
			endPart();
			if (c === "\n" && waiting.length) i = skipBodies(i);
			continue;
		}
		if (/\s/.test(c)) { endWord(); continue; }
		word = (word ?? "") + c;
	}
	endPart();
	return { parts, opaque, code: code + command.slice(copied), heredocs };
}

const PREFIX = new Set(["sudo", "env", "time", "nohup", "command", "exec", "nice", "stdbuf", "xargs", "then", "do", "else", "if", "while", "!"]);

function strip(words: string[]): string[] {
	let i = 0;
	while (i < words.length && (PREFIX.has(words[i]!) || /^[A-Za-z_]\w*=/.test(words[i]!))) {
		// env -i、env -u 名字
		if (basename(words[i++]!) === "env") while (words[i]?.startsWith("-")) i += words[i] === "-u" || words[i] === "--unset" ? 2 : 1;
	}
	return words.slice(i);
}

/** 参数就是要改的文件；cp / mv 的来源也一并算上，宁可多拒 */
const WRITERS = new Set(["rm", "rmdir", "mv", "cp", "touch", "tee", "truncate", "ln", "install", "chmod", "chown", "patch", "unlink", "shred", "mkdir", "rsync"]);
/** 只看不改，且参数不会引出别的程序 */
const READERS = new Set(["ls", "cat", "head", "tail", "wc", "grep", "egrep", "fgrep", "rg", "pwd", "echo", "printf", "stat", "du", "df", "diff", "cmp", "which", "type", "true", "false", "test", "[", "cd", "basename", "dirname", "realpath", "readlink", "cut", "tr", "nl", "jq", "sha256sum", "md5sum", "uname", "whoami", "id", "column", "comm", "tac", "rev", "strings"]);
const GIT_READERS = new Set(["status", "log", "diff", "show", "ls-files", "ls-tree", "rev-parse", "blame", "grep", "describe", "shortlog", "cat-file", "merge-base", "rev-list", "name-rev"]);

/** 只认「打印哪几行」；sed 的 e、w 以及 s///e、s///w 都能执行命令或写文件 */
const SED_ADDRESS = String.raw`(?:\d+|\$|/(?:[^/\\\n]|\\[^\n])*/)`;
const SED_PRINT = new RegExp(`^\\s*${SED_ADDRESS}(?:,${SED_ADDRESS})?p\\s*(?:;\\s*${SED_ADDRESS}(?:,${SED_ADDRESS})?p\\s*)*$`);
function sedPrints(args: string[]): boolean {
	const scripts: string[] = [];
	const files: string[] = [];
	for (let i = 0; i < args.length; i++) {
		const a = args[i]!;
		if (/^-[nErsuz]*e$/.test(a)) scripts.push(args[++i] ?? "");
		else if (a.startsWith("-") && a !== "-") { if (!/^(-[nErsuz]+|--quiet|--silent|--regexp-extended)$/.test(a)) return false; }
		else files.push(a);
	}
	if (!scripts.length) scripts.push(files.shift() ?? "");
	return scripts.every((s) => SED_PRINT.test(s));
}

function readsOnly(words: string[]): boolean {
	const [name, ...args] = strip(words);
	const prefix = words.slice(0, words.length - args.length - (name === undefined ? 0 : 1));
	// PATH、LD_PRELOAD、GIT_EXTERNAL_DIFF 之类能让后面的命令变成别的程序
	if (prefix.some((w) => w.includes("="))) return false;
	if (name === undefined) return true;
	// xargs 接上来的参数看不见，只有怎么传都不写的命令才行
	if (prefix.includes("xargs") && (name === "rg" || !READERS.has(name))) return false;
	if (name === "git") {
		// -c / --output / --ext-diff 能带出别的程序或写文件
		const at = args.findIndex((a) => !a.startsWith("-"));
		return at === 0 && GIT_READERS.has(args[0]!) && !args.some((a) => /^(--ou|--ext|--textc|--op|-O)/.test(a));
	}
	if (name === "find") return !args.some((a) => /^-(exec|execdir|ok|okdir|delete|fprint|fprint0|fprintf|fls)$/.test(a));
	if (name === "sed") return sedPrints(args);
	// 第二个文件参数是输出
	if (name === "uniq") return args.filter((a) => !a.startsWith("-")).length <= 1;
	if (name === "tree") return !args.some((a) => /^-[a-zA-Z]*o|^--output/.test(a));
	if (name === "date") return args.every((a) => a.startsWith("+") || a === "-u");
	if (name === "rg") return !args.some((a) => /^--(pre|hostname-bin)/.test(a));
	if (name === "sort") return !args.some((a) => /^(-[a-zA-Z]*o|--o|--co)/.test(a));
	return READERS.has(name);
}

/** 确定只读的命令：拿不准就当会改东西 */
export function isReadOnlyCommand(command: string): boolean {
	const { parts, opaque } = lexCommand(command);
	return !opaque && parts.length > 0 && parts.every((p) => p.writes.every((w) => w === "/dev/null") && readsOnly(p.words));
}

const LOCAL_GIT = new Set(["add", "commit", "checkout", "restore", "reset", "rm", "mv", "apply", "stash", "switch", "branch", "merge", "tag"]);
const LOCAL_CHECK = /^((npm|pnpm|yarn)( run)? (test|lint|typecheck|check)|node --test|tsc|pytest|go (test|vet)|cargo (test|check))( |$)/;

/** 效果只落在工作区里的命令：中断后可以直接接着做。认不出来的一律当有外部效果 */
export function confinedToWorkspace(command: string, checks: readonly string[] = []): boolean {
	if (checks.includes(command)) return true;
	const { parts, opaque } = lexCommand(command);
	return !opaque && parts.length > 0 && parts.every((p) => {
		// /dev/tcp 之类是网络连接
		if (p.writes.some((w) => w.startsWith("/dev/") && w !== "/dev/null")) return false;
		if (readsOnly(p.words)) return true;
		const [name, sub] = p.words;
		if (name === "git") return LOCAL_GIT.has(sub ?? "");
		if (name === "sed") return !p.words.some((w) => /(^|;)\s*e(\s|$)|\/[a-z]*e[a-z]*$/.test(w));
		return (name !== undefined && (WRITERS.has(name) && name !== "rsync" || name === "sleep")) || LOCAL_CHECK.test(p.words.join(" "));
	});
}

/** Codex 有时把补丁塞进 shell：从补丁头里取出要改的文件 */
export function patchTargets(text: string): string[] {
	return [...text.matchAll(/^\*\*\* (?:Add File|Update File|Delete File|Move to): (.+)$/gm)].map((m) => m[1]!.trim());
}

const SHELL = /^(ba|z|da|k)?sh$/;

/** 真正会当命令执行的文字：喂给 shell 的 heredoc 与 sh -c 的参数也算 */
function executed(command: string): string[] {
	const { parts, code, heredocs } = lexCommand(command);
	const programs = parts.map((p) => strip(p.words));
	const nested = programs.flatMap(([name, ...args]) => {
		const at = name !== undefined && SHELL.test(basename(name)) ? args.findIndex((a) => /^-[a-z]*c$/.test(a)) : -1;
		return at >= 0 && args[at + 1] ? executed(args[at + 1]!) : [];
	});
	const piped = programs.some(([name]) => name !== undefined && SHELL.test(basename(name))) ? heredocs.flatMap(executed) : [];
	return [code, ...nested, ...piped];
}

const RUNNERS = new Set(["npx", "bunx", "npm", "pnpm", "yarn", "bun"]);
/** agent 不能反过来用命令行操作 TNA：替人验收、给自己放权 */
const callsTna = (command: string): boolean => lexCommand(command).parts.some((p) => {
	const [name, ...args] = strip(p.words).map((w) => basename(w));
	return name !== undefined && (/^tna(-cli)?$/.test(name) || (RUNNERS.has(name) && args.some((a) => /^tna(-cli)?(@|$)/.test(a))));
});

function commandPaths(command: string): { reads: string[]; writes: string[] } {
	const reads: string[] = [];
	const writes: string[] = [];
	for (const part of lexCommand(command).parts) {
		writes.push(...part.writes.filter((w) => !w.startsWith("/dev/")));
		reads.push(...part.reads);
		const [name, ...args] = strip(part.words);
		if (name === undefined) continue;
		const values = args.flatMap((a) => (a.startsWith("-") ? (a.includes("=") ? [a.slice(a.indexOf("=") + 1)] : []) : [a.replace(/^@/, "")])).filter(Boolean);
		reads.push(...values);
		const program = basename(name);
		if (WRITERS.has(program) || (program === "sed" && args.some((a) => /^(-[a-zA-Z]*i|--in-place)/.test(a)))) writes.push(...values);
		if (program === "dd") writes.push(...args.filter((a) => a.startsWith("of=")).map((a) => a.slice(3)));
		if (program === "git" && ["checkout", "restore", "rm", "mv"].includes(args.find((a) => !a.startsWith("-")) ?? "")) writes.push(...values.slice(1));
	}
	return { reads, writes };
}

/** `bash -lc '…'` 的外壳：agent 自己加的，策略要看里面那条 */
export function unwrapShell(command: string): string {
	const { parts, opaque } = lexCommand(command);
	const words = parts.length === 1 && !opaque ? parts[0]!.words : [];
	return words.length === 3 && /(^|\/)(ba|z|da)?sh$/.test(words[0]!) && /^-[a-z]*c$/.test(words[1]!) ? words[2]! : command;
}

// ───────────────────────────── 裁决 ─────────────────────────────

/** 真实目标：不存在的部分按最近的已存在祖先解析；断掉的软链接按它指向的地方算 */
function canonical(path: string, depth = 0): string {
	try {
		return realpathSync(path);
	} catch {
		if (depth > 40) throw new Error("软链接层数过多");
		try {
			if (lstatSync(path).isSymbolicLink()) return canonical(resolve(dirname(path), readlinkSync(path)), depth + 1);
		} catch (err) {
			if ((err as NodeJS.ErrnoException).code !== "ENOENT" && (err as NodeJS.ErrnoException).code !== "ENOTDIR") throw err;
		}
		const parent = dirname(path);
		return parent === path ? path : join(canonical(parent, depth + 1), basename(path));
	}
}

const inside = (root: string, path: string): boolean => path === root || path.startsWith(root + sep);

export class RunGuard {
	readonly #options: GuardOptions;
	readonly #root: string;
	readonly #readRoots: string[];
	readonly #writeRoots: string[];

	constructor(options: GuardOptions) {
		this.#options = options;
		this.#root = realpathSync(options.workspace);
		this.#writeRoots = (options.writeRoots ?? []).map((r) => canonical(r));
		this.#readRoots = [...(options.readRoots ?? []).map((r) => canonical(r)), ...this.#writeRoots];
	}

	/** 工作区相对路径，用于展示与留痕 */
	display(path: string, cwd?: string): string {
		const full = this.#absolute(path, cwd);
		return inside(this.#root, full) ? relative(this.#root, full) || "." : full;
	}

	#absolute(path: string, cwd?: string): string {
		const home = path === "~" || path.startsWith("~/") ? join(homedir(), path.slice(1)) : path.replace(/^\$\{?HOME\}?(?=\/|$)/, homedir());
		return isAbsolute(home) ? resolve(home) : resolve(cwd ?? this.#root, home);
	}

	#evaluate(tool: string, path: string): Verdict {
		const { policy, repo, team } = this.#options;
		return policy.evaluate({ tool, path }, { repo, team });
	}

	/** 字面路径与真实目标都要过：软链接骗不过去 */
	#path(access: "read" | "write", path: string, cwd?: string, strictRoot = true): Verdict {
		const literal = this.#absolute(path, cwd);
		let real: string;
		try {
			real = canonical(literal);
		} catch (err) {
			return deny("path-unresolved", `解析不了路径：${err instanceof Error ? err.message : String(err)}`);
		}
		let approval: Verdict | undefined;
		for (const target of new Set([literal, real])) {
			const rel = inside(this.#root, target) ? relative(this.#root, target) : target;
			const verdict = this.#evaluate(access === "read" ? "read" : "write", rel);
			if (verdict.decision === "deny") return verdict;
			if (verdict.decision === "require_approval") approval ??= verdict;
			if (LOGINS.some((p) => p.test(target)) || this.#options.secretFiles?.includes(target)) return deny("logins-off-limits", "这是模型的登录信息，agent 不能读写");
			if (access === "write") {
				const hit = AGENT_CONFIG.find((p) => p.re.test(rel));
				if (hit) return deny("agent-config-off-limits", `agent 不能改自己的配置：${hit.glob}`);
				if (/(^|\/)\.git(\/|$)/i.test(rel)) return deny("git-internals-off-limits", "不能直接改 .git 内部文件");
			}
		}
		if (strictRoot && !inside(this.#root, real)) {
			const roots = access === "read" ? this.#readRoots : this.#writeRoots;
			if (!roots.some((r) => inside(r, real))) return deny("outside-workspace", `${access === "read" ? "读取" : "写入"}工作区之外的路径：${real}`);
		}
		return approval ?? allow;
	}

	#bash(command: string, cwd?: string): Judged {
		const { policy, repo, team } = this.#options;
		const verdicts: Verdict[] = [];
		for (const path of patchTargets(command)) verdicts.push(this.#path("write", path, cwd));
		for (const text of executed(command)) {
			if (callsTna(text)) return deny("tna-off-limits", "agent 不能操作 TNA 自己：验收、授权只能由人来做");
			const named = policy.evaluate({ tool: "bash", command: text }, { repo, team });
			// 名单按程序名拦，只读的查询也会中：看一眼集群状态不值得打断人
			verdicts.push(named.decision === "require_approval" && named.rule === "irreversible-operations" && cloudReadOnly(text) ? allow : named);
			const { reads, writes } = commandPaths(text);
			// 命令读系统目录很正常，只查凭据；写到工作区外一律拒绝
			for (const path of reads) verdicts.push(this.#path("read", path, cwd, false));
			for (const path of writes) verdicts.push(this.#path("write", path, cwd));
		}
		const denied = verdicts.find((v) => v.decision === "deny");
		if (denied) return denied;
		const at = canonical(this.#absolute(cwd ?? "."));
		const gate = gateCommand(command, new WorkspaceScripts(this.#root), inside(this.#root, at) ? relative(this.#root, at) : "");
		if (gate.to === "human") return { decision: "require_approval", rule: "irreversible-effect", reason: gate.why };
		const asked = verdicts.find((v) => v.decision === "require_approval");
		// 名单点名要问的命令都会碰到这台电脑以外的东西（推送、集群、云、凭据），过滤 agent 无权放行
		if (asked) return asked;
		return gate.to === "filter" ? { ...allow, review: { why: `程序看不出这几段做什么：${gate.parts.slice(0, 3).join("；")}`, scripts: gate.scripts, missing: gate.missing } } : allow;
	}

	/** 运行结束后复查实际改动的文件 */
	changed(path: string): Verdict {
		const verdict = this.#path("write", path);
		return verdict.decision === "deny" ? verdict : allow;
	}

	judge(action: ToolAction): Judged {
		try {
			return this.#judge(action);
		} catch (err) {
			return deny("guard-failure", `裁决失败，按拒绝处理：${err instanceof Error ? err.message : String(err)}`);
		}
	}

	#judge(action: ToolAction): Judged {
		const { readOnly, stepApproval, web } = this.#options;
		const step = (verdict: Judged, mutates: boolean): Judged => {
			if (verdict.decision === "deny" || !mutates) return verdict;
			if (readOnly) return deny("plan-read-only", "现在只出计划，不能改动任何东西");
			if (stepApproval && verdict.decision === "allow") return { decision: "require_approval", rule: "step-by-step", reason: "自主等级 L1：每一步改动都要人批准" };
			if (!stepApproval || verdict.decision !== "require_approval") return verdict;
			// 人选了逐步审批：过滤 agent 不插手
			const { review: _skip, ...plain } = verdict;
			return plain;
		};
		switch (action.kind) {
			case "tna": case "meta": return allow;
			case "web": return web === false ? deny("web-disabled", "这个部署不允许 agent 联网") : allow;
			case "read": {
				if (!action.paths?.length) return deny("unknown-target", "没有说明要读哪个文件");
				for (const path of action.paths) {
					const verdict = this.#path("read", path, action.cwd);
					if (verdict.decision !== "allow") return verdict;
				}
				return allow;
			}
			case "write": {
				if (!action.paths?.length) return deny("unknown-target", "没有说明要改哪个文件");
				const verdicts = action.paths.map((path) => this.#path("write", path, action.cwd));
				const worst = verdicts.find((v) => v.decision === "deny") ?? verdicts.find((v) => v.decision !== "allow") ?? allow;
				// 只动工作区里的文件，改动会进 diff；看得到要写什么的，可以先让过滤 agent 看
				return step(worst.decision === "require_approval" && action.content !== undefined ? { ...worst, review: { why: worst.reason, change: action.content } } : worst, true);
			}
			case "bash": {
				if (!action.command?.trim()) return deny("unknown-command", "没有说明要执行什么命令");
				if (action.cwd && !inside(this.#root, canonical(this.#absolute(action.cwd)))) return deny("outside-workspace", `在工作区之外执行命令：${action.cwd}`);
				return step(this.#bash(action.command, action.cwd), !isReadOnlyCommand(action.command));
			}
			case "other": return deny("unknown-tool", `没有放行的工具：${action.tool}`);
		}
	}
}
