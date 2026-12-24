/**
 * 本机的两本小账：人交代过什么（asked.jsonl）、每次收工查出了什么（turns.jsonl）。
 * 只写在 .git/tna/ 里，不提交、不上传。记不下来就算了，绝不耽误收工或提问。
 */
import { appendFileSync, existsSync, mkdirSync, readFileSync, renameSync, rmSync, writeFileSync } from "node:fs";
import { join, resolve } from "node:path";
import { ts } from "../../../web/tna/i18n.js";
import { AGENT_MARK } from "../agents/proc.ts";
import { git } from "../evidence/local.ts";
import { gitRoot } from "./project.ts";
import { clean } from "./render.ts";

const KEPT = 200;
const PROMPT_BYTES = 4096;
/** 子任务汇报、别的会话发来的话也走 UserPromptSubmit，那不是人交代的 */
const NOT_A_PERSON = /^\s*<(?:task-notification|cross-session-message|teammate-message|agent-message|system-reminder)\b/;

export type Outcome = "clean" | "sent_back" | "fixed" | "needs_you" | "unwatched" | "not_checked";
export interface Asked { v: 1; at: string; session: string; prompt: string }
/** followup：是上一条 sent_back 的下文，两条算一轮 */
export interface Turn { v: 1; at: string; session: string; tree: string; outcome: Outcome; reason?: string; followup?: true }

const fileIn = (root: string, name: string): string => resolve(root, git(root, "rev-parse", "--git-path", "tna")!, name);

function read<T extends { v: 1; at: string }>(path: string): T[] {
	let text: string;
	try {
		text = readFileSync(path, "utf8");
	} catch {
		return [];
	}
	return text.split("\n").flatMap((line) => {
		try {
			const value = JSON.parse(line) as T;
			return value?.v === 1 && typeof value.at === "string" ? [value] : [];
		} catch {
			return [];
		}
	});
}

function append(root: string, name: string, record: Asked | Turn, keep = Infinity): void {
	try {
		const path = fileIn(root, name);
		mkdirSync(resolve(path, ".."), { recursive: true, mode: 0o700 });
		const text = existsSync(path) ? readFileSync(path, "utf8") : "";
		const lines = text.split("\n").filter(Boolean);
		const line = JSON.stringify(record);
		if (lines.length < keep) {
			// 上次写了一半的行，不能把这一条也连累了
			appendFileSync(path, `${text && !text.endsWith("\n") ? "\n" : ""}${line}\n`, { mode: 0o600 });
			return;
		}
		const temp = `${path}.${process.pid}`;
		writeFileSync(temp, [...lines, line].slice(-keep).map((l) => `${l}\n`).join(""), { mode: 0o600 });
		renameSync(temp, path);
	} catch {
		// .git 只读之类：少记一条而已
	}
}

/** UserPromptSubmit 钩子。它的标准输出会进 agent 的上下文，所以什么都不打印 */
export function onPrompt(input: { cwd?: unknown; session_id?: unknown; prompt?: unknown }, env: NodeJS.ProcessEnv = process.env): void {
	const { cwd, session_id: session, prompt } = input;
	if (env[AGENT_MARK] || typeof prompt !== "string" || !prompt.trim() || NOT_A_PERSON.test(prompt)) return;
	const root = gitRoot(typeof cwd === "string" && existsSync(cwd) ? cwd : process.cwd());
	if (!root) return;
	const bytes = Buffer.from(prompt);
	const kept = bytes.length <= PROMPT_BYTES ? prompt : bytes.subarray(0, PROMPT_BYTES).toString("utf8").replace(/\uFFFD+$/, "");
	append(root, "asked.jsonl", { v: 1, at: new Date().toISOString(), session: typeof session === "string" ? session : "", prompt: kept }, KEPT);
}

export function forgetPrompts(root: string): boolean {
	try {
		const path = fileIn(root, "asked.jsonl");
		if (!existsSync(path)) return false;
		rmSync(path);
		return true;
	} catch {
		return false;
	}
}

/** 这一会话最近交代的那句，引号括起来当数据看；total 是这一会话一共说了几句 */
export function lastAsked(root: string, session: string): { quoted: string; total: number } | undefined {
	if (!session) return undefined;
	const mine = read<Asked>(fileIn(root, "asked.jsonl")).filter((a) => a.session === session && typeof a.prompt === "string");
	const last = mine.at(-1);
	if (!last) return undefined;
	const text = clean(last.prompt.replace(/^<\/?pasted_content\b[^>]*>$/gm, "")).replace(/\s+/g, " ").trim();
	return { quoted: JSON.stringify(text.length > 160 ? `${text.slice(0, 160)}…` : text), total: mine.length };
}

/** 最近那个会话（或指定的）里人交代过的话，新的在后；太长时丢旧的 */
export function askedLately(root: string, session?: string): string | undefined {
	const all = read<Asked>(fileIn(root, "asked.jsonl")).filter((a) => typeof a.prompt === "string");
	const id = session ?? all.at(-1)?.session;
	const mine = all.filter((a) => a.session === id).map((a) => clean(a.prompt).trim()).filter((t) => t && !t.startsWith("/"));
	while (mine.length > 1 && mine.join("\n").length > 4000) mine.shift();
	return mine.length ? mine.join("\n") : undefined;
}

/** 这一会话上一轮是不是被退回去、还没有下文 */
export const sentBack = (root: string, session: string): boolean => read<Turn>(fileIn(root, "turns.jsonl")).findLast((t) => t.session === session)?.outcome === "sent_back";

/** 同一份内容只记一次；下文例外，没查成的那次不算查过 */
export function logTurn(root: string, turn: Omit<Turn, "v" | "at">): void {
	const counted = !turn.followup && turn.tree !== "" && read<Turn>(fileIn(root, "turns.jsonl")).some((t) => t.tree === turn.tree && (t.outcome !== "not_checked" || turn.outcome === "not_checked"));
	if (!counted) append(root, "turns.jsonl", { v: 1, at: new Date().toISOString(), ...turn });
}

// ───────────────────────────── 统计 ─────────────────────────────

const MIN_FOR_SHARE = 10;

export interface Stats {
	days: number;
	/** 查成了的轮数；没查成的另算 */
	checked: number;
	clean: number;
	fixed: number;
	needs_you: number;
	unwatched: number;
	/** 退回去了，之后没再收工，不知道结果 */
	sent_back: number;
	not_checked: { total: number; reasons: Record<string, number> };
	/** 什么都不用人做的百分比（往下取整）；轮数太少时是 null */
	share: number | null;
}

/** 这个仓库的每个工作树各记各的，合起来看 */
function allTurns(root: string): Turn[] {
	const trees = (git(root, "worktree", "list", "--porcelain") ?? "").split("\n").filter((l) => l.startsWith("worktree ")).map((l) => l.slice(9));
	const files = new Set((trees.length ? trees : [root]).filter((t) => existsSync(t) && git(t, "rev-parse", "--git-dir") !== undefined).map((t) => fileIn(t, "turns.jsonl")));
	return [...files].flatMap((f) => read<Turn>(f)).sort((a, b) => a.at.localeCompare(b.at));
}

export function stats(root: string, days: number, now = Date.now()): Stats {
	const since = new Date(now - days * 86_400_000).toISOString();
	const turns: (Turn | undefined)[] = allTurns(root).filter((t) => t.at >= since);
	const open = new Map<string, number>();
	turns.forEach((t, i) => {
		const before = open.get(t!.session);
		if (t!.followup && before !== undefined) turns[before] = undefined;
		if (t!.outcome === "sent_back") open.set(t!.session, i);
		else open.delete(t!.session);
	});
	const out: Stats = { days, checked: 0, clean: 0, fixed: 0, needs_you: 0, unwatched: 0, sent_back: 0, not_checked: { total: 0, reasons: {} }, share: null };
	for (const t of turns) {
		if (!t) continue;
		if (t.outcome === "not_checked") {
			const reason = t.reason ?? "";
			out.not_checked.total++;
			out.not_checked.reasons[reason] = (out.not_checked.reasons[reason] ?? 0) + 1;
		} else if (t.outcome in out) {
			out[t.outcome]++;
			out.checked++;
		}
	}
	if (out.checked >= MIN_FOR_SHARE) out.share = Math.floor(((out.clean + out.fixed) / out.checked) * 100);
	return out;
}

export function renderStats(s: Stats, run: string): string {
	if (!s.checked && !s.not_checked.total) return `  ${ts(`最近 ${s.days} 天没有记录。运行 ${run} guard，之后 Claude Code 每次改完代码收工都会记一笔`)}`;
	const rows: [number, string][] = [
		[s.clean, ts("没有发现问题")],
		[s.fixed, ts("被退回去后自己改好了，没用你管")],
		[s.needs_you, ts("要你来看")],
		[s.unwatched, ts("有没人盯着的地方，只告诉了你")],
		[s.sent_back, ts("退回去了，还没有下文")],
	];
	const width = String(s.checked).length;
	const out = [
		`  ${ts(`最近 ${s.days} 天查了 agent 的 ${s.checked} 轮改动`)}`,
		...rows.filter(([n]) => n > 0).map(([n, text]) => `    ${String(n).padStart(width)} ${text}`),
	];
	if (s.checked) out.push(`  ${s.share === null ? ts("轮数太少，还说不出比例") : ts(`${s.share}% 不用你做任何事`)}`);
	if (s.not_checked.total) {
		out.push(`  ${ts(`另有 ${s.not_checked.total} 轮没有查成，不算在上面`)}`);
		for (const [reason, n] of Object.entries(s.not_checked.reasons).sort((a, b) => b[1] - a[1]).slice(0, 3)) out.push(`    ${String(n).padStart(width)} ${clean(ts(reason)).replace(/\s+/g, " ").slice(0, 120)}`);
	}
	return out.join("\n");
}
