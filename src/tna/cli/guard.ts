/**
 * `tna guard`：装成 Claude Code 的收工钩子。它说「做完了」的时候先查一遍，有漏洞就让它自己补一轮，再叫人。
 * 同一轮只拦一次，绝不会来回拉扯；查不成、没改代码、改动不是它的，都不拦。
 * 另装一个提问钩子记下人交代过什么（ledger.ts），退回去时先把那句话摆出来。
 * 再装一个会话开始钩子：本机 TNA 在运行就把这个项目记下的记忆带进去。
 */
import { appendFileSync, existsSync, mkdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { dirname, join, resolve } from "node:path";
import { ts } from "../../../web/tna/i18n.js";
import { AGENT_MARK } from "../agents/proc.ts";
import { bent, check, CheckProblem, type CheckReport, dirty, forAgent, invokedAs, snapshot, tampered, unwatched, verdict } from "./check.ts";
import { git } from "../evidence/local.ts";
import { lastAsked, logTurn, type Outcome, sentBack } from "./ledger.ts";
import { gitRoot, hasCommits } from "./project.ts";

const SECONDS = 30;
/** 自己写进去的那条，认这个 */
const OURS = /\bcheck --hook\b/;
const TIMEOUT_S = 600;
const PROMPT_TIMEOUT_S = 10;
const SESSION_TIMEOUT_S = 10;
const NO_COMMAND = "没有认出测试命令。写进 package.json 的 scripts.test 或 Makefile 的 test，收工检查才跑得起来";

/** 上次查到哪了；放在 .git 里，每个工作树各一份 */
/** manual：这一份是人（或 agent）自己运行 check 查的，收工钩子还没下过结论 */
interface Seen { head?: string; tree?: string; report?: CheckReport; problem?: string; manual?: boolean }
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

/** 该不该退给它。只从改动看、或者另有人看期望值（soft）时，换了期望值可能正是人要的，不拦 */
const sendBack = (report: CheckReport, strict: boolean, soft = false): boolean => report.drifted !== undefined || (soft && (report.result?.regressed === true || (report.result?.skipped === undefined && (report.result?.idle.length ?? 0) > 0))) || (report.diff || soft ? tampered(report).some((b) => b.kind === "skipped" || b.kind === "file" || b.kind === "removed") : bent(report) || (strict && unwatched(report)));

/** 这一次算什么结果；没有值得查的改动就没有结果 */
function judge(report: CheckReport, strict: boolean, soft: boolean): { outcome: Outcome; reason?: string } | undefined {
	const r = report.result;
	if (!r && !report.diff) return undefined;
	if (sendBack(report, strict, soft)) return { outcome: "sent_back" };
	if (soft && bent(report)) return { outcome: "needs_you" };
	// 只从改动看出来的换值：问的是人
	if (report.diff && tampered(report).length) return { outcome: bent(report) ? "needs_you" : "unwatched" };
	if (!r) return { outcome: "not_checked", reason: NO_COMMAND };
	if (r.skipped !== undefined) return { outcome: "not_checked", reason: report.output ? "测试没有通过" : r.skipped };
	return { outcome: unwatched(report) ? "unwatched" : "clean" };
}

/** 退给它时先摆出人交代的那句：改了的期望是不是要的，照着它判断 */
function request(root: string, session: string, report: CheckReport): string[] {
	const asked = lastAsked(root, session);
	if (!asked) return [];
	const changed = report.result?.old === "fail" || report.diff?.some((b) => b.kind === "value") === true;
	return [`${ts("你这次要的是：")}${asked.quoted}${changed && asked.total > 1 ? ts(`（这一会话的第 ${asked.total} 句，也是最近一句；前面的话里可能还有要求）`) : ""}`, ""];
}

export interface HookInput { cwd?: unknown; stop_hook_active?: unknown; session_id?: unknown; /** 它收工时说的那段话 */ last_assistant_message?: unknown }
/** 要写到标准输出的 JSON；undefined = 什么都不说，放行 */
type Said = { decision?: "block"; reason?: string; systemMessage?: string } | undefined;
export interface AskInput { root: string; session: string; /** 它收工时说的话 */ said: string; /** 它动过的期望值，一行一处 */ expectations: string[] }
/**
 * ask：测试那一关过了，再看它替人定了什么；有就让它去问人。问过的同一份不再问，它自己补的那一轮也不问。
 * 这时换过的期望值不单独拦：该不该换要对着人的原话看，交给 ask 一起判断。返回空串 = 看过了，没有要问的。
 */
export async function onStop(input: HookInput, env: NodeJS.ProcessEnv = process.env, strict = false, ask?: (input: AskInput) => Promise<string | undefined>): Promise<Said> {
	const root = env[AGENT_MARK] ? undefined : gitRoot(typeof input.cwd === "string" && existsSync(input.cwd) ? input.cwd : process.cwd());
	const changed = root !== undefined && hasCommits(root) && since(root, readSeen(root), git(root, "rev-parse", "HEAD")!) !== undefined;
	const said = await onTests(input, env, strict, ask !== undefined);
	if (!ask || !changed || said?.decision || input.stop_hook_active === true) return said;
	try {
		const word = (x: unknown) => (typeof x === "string" ? x : "");
		const report = readSeen(root).report;
		const expectations = report ? tampered(report).map((b) => `${b.path}: ${b.from || "(new)"}  ->  ${b.to || "(removed)"}`).slice(0, 20) : [];
		const reason = await ask({ root, session: word(input.session_id), said: word(input.last_assistant_message), expectations });
		if (reason) return { decision: "block", reason };
		// 期望值换得有理：不必再问人「是你要的吗」
		return reason === "" ? { systemMessage: `TNA: ${ts("看过了，没有它漏说的事")}` } : said;
	} catch {
		// 问不成不能把人的会话卡住
		return said;
	}
}

async function onTests(input: HookInput, env: NodeJS.ProcessEnv, strict: boolean, soft: boolean): Promise<Said> {
	// TNA 自己派出去的 agent 另有一套完整的验证
	if (env[AGENT_MARK]) return undefined;
	const dir = typeof input.cwd === "string" && existsSync(input.cwd) ? input.cwd : process.cwd();
	const root = gitRoot(dir);
	if (!root || !hasCommits(root)) return undefined;
	const session = typeof input.session_id === "string" ? input.session_id : "";
	const stuck = input.stop_hook_active === true;
	const followup = stuck && sentBack(root, session);
	const log = (tree: string, found: ReturnType<typeof judge>) => {
		if (!found && !followup) return;
		let { outcome, reason } = found ?? { outcome: "not_checked" as const, reason: "没有可查的改动" };
		if (stuck && outcome === "sent_back") outcome = "needs_you";
		if (followup && outcome === "clean") outcome = "fixed";
		logTurn(root, { session, tree, outcome, ...(reason ? { reason } : {}), ...(followup ? { followup: true as const } : {}) });
	};
	const seen = readSeen(root);
	const head = git(root, "rev-parse", "HEAD")!;
	const base = since(root, seen, head);
	if (!base) {
		if (followup) log("", undefined);
		return remember(root, { ...seen, head }), undefined;
	}
	try {
		let report = await check(dir, { base, seconds: SECONDS, ...(seen.tree ? { seen: seen.tree } : {}) });
		const details = () => ts(`运行 ${invokedAs()} check 看细节`);
		const tell = (text: string) => ({ systemMessage: `TNA: ${text}` });
		const left = tell(ts(`它补过一轮，还有要你看的地方。运行 ${invokedAs()} check 看细节`));
		if (report.tree === seen.tree) {
			// 有人自己查过、钩子还没下过结论：用那份结果接着判，不然 agent 自己跑一次 check 就绕过去了
			if (!stuck && seen.manual && seen.report?.base === base) report = seen.report;
			else {
				remember(root, { ...seen, head });
				if (followup && seen.report) log(report.tree, judge(seen.report, strict, soft));
				// 被拦下之后只作了解释、没有改：人得知道还剩什么
				return stuck && seen.report && sendBack(seen.report, strict, soft) ? left : undefined;
			}
		}
		const r = report.result;
		const noCommand = !r && report.diff?.length === 0 ? NO_COMMAND : undefined;
		remember(root, { head, tree: report.tree, report, ...(noCommand ? { problem: noCommand } : {}) });
		log(report.tree, judge(report, strict, soft));
		// 同一个毛病不必每一轮都说
		if (noCommand) return seen.problem === noCommand ? undefined : tell(ts(`没有查成：${noCommand}`));
		if (!r && !report.diff) return undefined;
		if (sendBack(report, strict, soft)) return stuck ? left : { decision: "block", reason: [...request(root, session, report), forAgent(report, strict)].join("\n") };
		if (report.diff?.length) return tell(`${verdict(report).text}${ts("（只从改动看）")} · ${details()}`);
		if (r!.skipped !== undefined) return tell(ts(report.output ? "测试没有通过，这次没有查" : `没有查成：${r!.skipped}`));
		if (unwatched(report)) return tell(`${verdict(report).text} · ${details()}`);
		return tell(ts(r!.tried > 0 ? `查过测试了，没有发现问题；故意改坏 ${r!.tried} 处，全都被发现` : "查过测试了，没有发现问题"));
	} catch (err) {
		const problem = err instanceof Error ? err.message : String(err);
		let tree = "";
		try {
			tree = snapshot(root, base).tree;
		} catch {
			// 连改动都收不起来，照记一轮
		}
		log(tree, { outcome: "not_checked", reason: problem });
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

interface Hook { type?: string; command?: string; timeout?: number; async?: boolean }
interface Settings { hooks?: Record<string, { matcher?: string; hooks?: Hook[] }[]>; [key: string]: unknown }

/** 只加、只删自己那几条，别的设置原样留着 */
export function editSettings(text: string | undefined, command: string | undefined, prompts = true, memory = true): string {
	let settings: Settings;
	try {
		settings = text?.trim() ? JSON.parse(text) as Settings : {};
	} catch {
		throw new CheckProblem("设置文件不是合法的 JSON，没有改动它");
	}
	if (settings === null || typeof settings !== "object" || Array.isArray(settings)) throw new CheckProblem("看不懂设置文件的结构，没有改动它");
	const hooks = { ...settings.hooks };
	const ours = (h: Hook) => OURS.test(h.command ?? "");
	const put = (event: string, entry: Hook | undefined) => {
		const now = hooks[event] ?? [];
		if (!Array.isArray(now)) throw new CheckProblem("看不懂设置文件的结构，没有改动它");
		const rest = now.flatMap((group) => {
			if (!group.hooks?.some(ours)) return [group];
			const others = group.hooks.filter((h) => !ours(h));
			return others.length ? [{ ...group, hooks: others }] : [];
		});
		const next = entry ? [...rest, { hooks: [entry] }] : rest;
		if (next.length) hooks[event] = next;
		else if (now.length) delete hooks[event];
	};
	// 提问钩子放后台跑：人按下回车不用等它
	put("UserPromptSubmit", command && prompts ? { type: "command", command: command.replace(/ --(?:strict|ask)\b/g, ""), timeout: PROMPT_TIMEOUT_S, async: true } : undefined);
	// 不分来源：新开、续接、清空、压缩之后都要带上
	put("SessionStart", command && memory ? { type: "command", command: command.replace(/ --(?:strict|ask)\b/g, ""), timeout: SESSION_TIMEOUT_S } : undefined);
	put("Stop", command ? { type: "command", command, timeout: TIMEOUT_S } : undefined);
	const { hooks: _, ...plain } = settings;
	return `${JSON.stringify(Object.keys(hooks).length ? { ...plain, hooks } : plain, null, 2)}\n`;
}

/** 写进只属于这台电脑的那份设置，不替整个团队做主 */
export function install(root: string, command: string | undefined, prompts = true, memory = true): string {
	const path = join(root, ".claude/settings.local.json");
	const now = existsSync(path) ? readFileSync(path, "utf8") : undefined;
	if (now === undefined && command === undefined) return path;
	const next = editSettings(now, command, prompts, memory);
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
