/**
 * `tna guard`：装成 Claude Code 的收工钩子。它说「做完了」的时候先查一遍，有漏洞就让它自己补一轮，再叫人。
 * 同一轮只拦一次，绝不会来回拉扯；查不成、没改代码、改动不是它的，都不拦。
 */
import { execFileSync } from "node:child_process";
import { appendFileSync, existsSync, mkdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { dirname, join, resolve } from "node:path";
import { ts } from "../../../web/tna/i18n.js";
import { AGENT_MARK } from "../agents/proc.ts";
import { bent, check, CheckProblem, type CheckReport, dirty, forAgent, invokedAs, unwatched, verdict } from "./check.ts";
import { gitRoot, hasCommits } from "./project.ts";

const SECONDS = 30;
/** 自己写进去的那条，认这个 */
const OURS = /\bcheck --hook\b/;
const TIMEOUT_S = 600;

const git = (root: string, ...args: string[]): string | undefined => {
	try {
		return execFileSync("git", ["-C", root, ...args], { encoding: "utf8", stdio: ["ignore", "pipe", "ignore"] }).trim();
	} catch {
		return undefined;
	}
};

/** 上次查到哪了；放在 .git 里，每个工作树各一份 */
interface Seen { head?: string; tree?: string; report?: CheckReport; problem?: string }
const seenFile = (root: string): string => resolve(root, git(root, "rev-parse", "--git-path", "tna-check.json")!);
export function readSeen(root: string): Seen {
	try {
		const value = JSON.parse(readFileSync(seenFile(root), "utf8")) as Seen;
		return value !== null && typeof value === "object" ? value : {};
	} catch {
		return {};
	}
}
export function remember(root: string, seen: Seen): void {
	try {
		writeFileSync(seenFile(root), JSON.stringify(seen), { mode: 0o600 });
	} catch {
		// 记不下来，下次多查一遍而已
	}
}

/** 这一轮提交了、还没推出去的改动从哪算起；拉下来的、早就有的提交不算在 agent 头上 */
function since(root: string, seen: Seen, head: string): string | undefined {
	if (dirty(root)) return "HEAD";
	if (!seen.head || seen.head === head || git(root, "merge-base", "--is-ancestor", seen.head, head) === undefined) return undefined;
	return git(root, "branch", "-r", "--contains", head) ? undefined : seen.head;
}

/** 该不该退给它。只从改动看时，期望值换了可能正是人要的，只问人、不拦 */
const sendBack = (report: CheckReport, strict: boolean): boolean => report.diff ? report.diff.some((b) => b.kind === "skipped" || b.kind === "file" || b.kind === "removed") : bent(report) || (strict && unwatched(report));

export interface HookInput { cwd?: unknown; stop_hook_active?: unknown }
/** 返回要写到标准输出的 JSON；undefined = 什么都不说，放行 */
export async function onStop(input: HookInput, env: NodeJS.ProcessEnv = process.env, strict = false): Promise<{ decision?: "block"; reason?: string; systemMessage?: string } | undefined> {
	// TNA 自己派出去的 agent 另有一套完整的验证
	if (env[AGENT_MARK]) return undefined;
	const dir = typeof input.cwd === "string" && existsSync(input.cwd) ? input.cwd : process.cwd();
	const root = gitRoot(dir);
	if (!root || !hasCommits(root)) return undefined;
	const seen = readSeen(root);
	const head = git(root, "rev-parse", "HEAD")!;
	const base = since(root, seen, head);
	if (!base) return remember(root, { ...seen, head }), undefined;
	try {
		const report = await check(dir, { base, seconds: SECONDS, ...(seen.tree ? { seen: seen.tree } : {}) });
		const details = () => ts(`运行 ${invokedAs()} check 看细节`);
		const tell = (text: string) => ({ systemMessage: `TNA: ${text}` });
		const left = tell(ts(`它补过一轮，还有要你看的地方。运行 ${invokedAs()} check 看细节`));
		const stuck = input.stop_hook_active === true;
		if (report.tree === seen.tree) {
			remember(root, { ...seen, head });
			// 被拦下之后只作了解释、没有改：人得知道还剩什么
			return stuck && seen.report && sendBack(seen.report, strict) ? left : undefined;
		}
		const r = report.result;
		const noCommand = !r && report.diff?.length === 0 ? "没有认出测试命令。写进 package.json 的 scripts.test 或 Makefile 的 test，收工检查才跑得起来" : undefined;
		remember(root, { head, tree: report.tree, report, ...(noCommand ? { problem: noCommand } : {}) });
		// 同一个毛病不必每一轮都说
		if (noCommand) return seen.problem === noCommand ? undefined : tell(ts(`没有查成：${noCommand}`));
		if (!r && !report.diff) return undefined;
		if (sendBack(report, strict)) return stuck ? left : { decision: "block", reason: forAgent(report, strict) };
		if (report.diff?.length) return tell(`${verdict(report).text}${ts("（只从改动看）")} · ${details()}`);
		if (r!.skipped !== undefined) return tell(ts(report.output ? "测试没有通过，这次没有查" : `没有查成：${r!.skipped}`));
		if (unwatched(report)) return tell(`${verdict(report).text} · ${details()}`);
		return tell(ts(r!.tried > 0 ? `查过测试了，没有发现问题；故意改坏 ${r!.tried} 处，全都被发现` : "查过测试了，没有发现问题"));
	} catch (err) {
		const problem = err instanceof Error ? err.message : String(err);
		// 同一个毛病不必每一轮都说
		remember(root, { ...seen, head, problem });
		return seen.problem === problem ? undefined : { systemMessage: `TNA: ${ts(`没有查成：${problem}`)}` };
	}
}

/** 从哪里装的就怎么调：全局装了用 tna；npx 临时跑的固定版本，不必每次联网查新 */
export function hookCommand(version: string, script = import.meta.filename): string {
	const at = script.replaceAll("\\", "/");
	if (!at.includes("/node_modules/tna-cli/")) return `node "${resolve(dirname(script), `../cli.${script.endsWith(".ts") ? "ts" : "js"}`)}" check --hook`;
	const run = invokedAs(at);
	return run.startsWith("npx") ? `npx -y tna-cli@${version} check --hook` : `${run} check --hook`;
}

interface Hook { type?: string; command?: string }
interface Settings { hooks?: Record<string, { matcher?: string; hooks?: Hook[] }[]>; [key: string]: unknown }

/** 只加、只删自己那一条，别的设置原样留着 */
export function editSettings(text: string | undefined, command: string | undefined): string {
	let settings: Settings;
	try {
		settings = text?.trim() ? JSON.parse(text) as Settings : {};
	} catch {
		throw new CheckProblem("设置文件不是合法的 JSON，没有改动它");
	}
	const stop = settings?.hooks?.Stop ?? [];
	if (settings === null || typeof settings !== "object" || Array.isArray(settings) || !Array.isArray(stop)) throw new CheckProblem("看不懂设置文件的结构，没有改动它");
	const rest = stop.map((group) => ({ ...group, hooks: (group.hooks ?? []).filter((h) => !OURS.test(h.command ?? "")) })).filter((group) => group.hooks.length > 0);
	const next = command ? [...rest, { hooks: [{ type: "command", command, timeout: TIMEOUT_S }] }] : rest;
	const { Stop: _, ...others } = settings.hooks ?? {};
	const hooks = next.length ? { ...others, Stop: next } : others;
	const { hooks: __, ...plain } = settings;
	return `${JSON.stringify(Object.keys(hooks).length ? { ...plain, hooks } : plain, null, 2)}\n`;
}

/** 写进只属于这台电脑的那份设置，不替整个团队做主 */
export function install(root: string, command: string | undefined): string {
	const path = join(root, ".claude/settings.local.json");
	const now = existsSync(path) ? readFileSync(path, "utf8") : undefined;
	if (now === undefined && command === undefined) return path;
	const next = editSettings(now, command);
	mkdirSync(dirname(path), { recursive: true });
	// 去掉自己那条之后什么都不剩、又没进 git 的文件，是装的时候建出来的
	if (!command && next === "{}\n" && now !== next && git(root, "ls-files", "--error-unmatch", path) === undefined) rmSync(path);
	else writeFileSync(path, next);
	if (command) {
		// Claude Code 只在自己写这个文件时才让 git 忽略它
		if (git(root, "check-ignore", "-q", path) === undefined && git(root, "ls-files", "--error-unmatch", path) === undefined) {
			const exclude = resolve(root, git(root, "rev-parse", "--git-path", "info/exclude")!);
			mkdirSync(dirname(exclude), { recursive: true });
			appendFileSync(exclude, "\n.claude/settings.local.json\n");
		}
		const head = git(root, "rev-parse", "HEAD");
		remember(root, { ...readSeen(root), ...(head ? { head } : {}) });
	}
	return path;
}
