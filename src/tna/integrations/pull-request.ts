/** PR 标题、正文与外部评论的文本，用任务本身的语言写。纯函数。模型写的内容和外部内容都经过转义，不会变成 @提醒、链接或标记。 */
import { toEnglish } from "../../../web/tna/i18n.js";
import type { Criterion, Task, VerifierReport } from "../types.ts";

const MAX_BODY = 60_000;

/** 单行、去掉 Markdown 与 HTML 的特殊含义；@ 与 # 后插入零宽字符，免得误提醒人或误关联 issue */
export function plain(value: string, max = 500): string {
	const line = value.replace(/\s+/g, " ").trim();
	const cut = line.length > max ? `${line.slice(0, max)}…` : line;
	return cut.replace(/[\\`*_[\]<>|~]/g, "\\$&").replace(/([@#])(?=[\w])/g, "$1\u200b").replace(/:\/\//g, ":\u200b//");
}

type Lang = "zh" | "en";
/** 任务原话里有中文就写中文，否则写英文；原话不会变，重试得到同一份 */
const langOf = (task: Task): Lang => (/[\u4e00-\u9fff]/.test(`${task.title}${task.intent.goal}`) ? "zh" : "en");

const STATUS: Record<Lang, Record<Criterion["status"], string>> = {
	zh: { pass: "通过", fail: "未通过", pending: "未检查", needs_judgment: "由人判断" },
	en: { pass: "Passed", fail: "Failed", pending: "Not checked", needs_judgment: "Judged by a person" },
};
const VERIFIER: Record<Lang, Record<VerifierReport["conclusion"], string>> = {
	zh: { pass: "通过", fail: "不通过", mixed: "有异议", unavailable: "没有得出结论" },
	en: { pass: "Passed", fail: "Failed", mixed: "Mixed", unavailable: "No conclusion" },
};
const WORDS = {
	zh: {
		task: "任务：", byPolicy: "验收：按自动验收策略", acceptedBy: "验收人：", source: "来源：", criteria: "验收标准", header: "| 结论 | 标准 | 检查方式 |", machine: "自动检查", human: "人工判断",
		noCriteria: "没有登记。", risk: "风险：", notRated: "未评估", verification: "独立验证", differentModel: "（验证用的模型与执行的不同）", notRun: "没有运行。", unverified: "未验证的部分", none: "无",
		subtasks: (done: number, all: number) => `子任务 ${done}/${all} 已完成`, pulls: "PR：", comma: "、", status: "TNA：",
		stacked: (url: string) => `接在 ${url} 之后：请先合并那个，这个会自动改到目标分支。合并时用 merge commit，squash 会让这个 PR 起冲突。`,
	},
	en: {
		task: "Task: ", byPolicy: "Accepted by auto-acceptance policy", acceptedBy: "Accepted by: ", source: "Source: ", criteria: "Acceptance criteria", header: "| Result | Criterion | How it was checked |", machine: "Automatic", human: "By a person",
		noCriteria: "None recorded.", risk: "Risk: ", notRated: "not rated", verification: "Independent verification", differentModel: " (by a different model than the one that did the work)", notRun: "Not run.", unverified: "Not verified", none: "None",
		subtasks: (done: number, all: number) => `Subtasks: ${done}/${all} done`, pulls: "PR: ", comma: ", ", status: "TNA: ",
		stacked: (url: string) => `Stacked on ${url}. Merge that one first and this one moves to the target branch by itself. Use a merge commit: squashing makes this pull request conflict.`,
	},
};

export const taskUrl = (publicUrl: string | undefined, taskId: string): string | undefined => publicUrl && `${publicUrl.replace(/\/$/, "")}/#/task/${encodeURIComponent(taskId)}`;
/** 系统写的句子在库里是中文，英文正文里要译；人和模型写的认不出来，原样保留 */
const list = (lang: Lang, items: string[]): string[] => (items.length ? items.map((x) => `- ${plain(lang === "en" ? toEnglish(x) : x)}`) : [`- ${WORDS[lang].none}`]);

export const pullTitle = (task: Task): string => {
	const title = task.title.replace(/\s+/g, " ").trim();
	return title.length > 200 ? `${title.slice(0, 200)}…` : title;
};

/** 只写验收时已经定下来的事实：重试要得到同一份正文 */
export function pullBody(task: Task, opts: { publicUrl?: string | undefined; parent?: Task | undefined; under?: string | undefined }): string {
	const { contract, risk, verifier } = task;
	const lang = langOf(opts.parent ?? task);
	const t = WORDS[lang];
	const url = taskUrl(opts.publicUrl, opts.parent?.id ?? task.id);
	const criteria = contract?.criteria ?? [];
	const accepted = task.acceptedBy ?? opts.parent?.acceptedBy;
	const lines = [
		plain(task.intent.goal, 1000), "",
		`${t.task}${url ? `[${task.id}](${url})` : `\`${task.id}\``}`,
		...(accepted ? [accepted.policyId ? t.byPolicy : `${t.acceptedBy}${plain(accepted.actor.id)}`] : []),
		...(task.origin?.url ? [`${t.source}${task.origin.url}`] : []),
		...(opts.under ? ["", t.stacked(opts.under)] : []),
		"", `### ${t.criteria}`, "",
		...(criteria.length ? [t.header, "| --- | --- | --- |", ...criteria.map((c) => `| ${STATUS[lang][c.status]} | ${plain(c.text)} | ${c.check === "machine" ? t.machine : t.human} |`)] : [t.noCriteria]),
		"", `### ${t.risk}${risk?.level ?? t.notRated}`, "",
		...list(lang, risk?.reasons ?? []),
		"", `### ${t.verification}`, "",
		verifier ? `${VERIFIER[lang][verifier.conclusion]}${verifier.independentModel ? t.differentModel : ""}` : t.notRun,
		...(verifier?.findings.length ? list(lang, verifier.findings.slice(0, 20).map((f) => f.text)) : []),
		"", `### ${t.unverified}`, "",
		...list(lang, risk?.unverified ?? []),
	];
	const body = lines.join("\n");
	return body.length > MAX_BODY ? `${body.slice(0, MAX_BODY)}\n…` : body;
}

// ───────────────────────────── 需求工具里的状态 ─────────────────────────────

export type SyncStage = "confirm" | "working" | "waiting" | "review" | "blocked" | "accepted" | "released" | "cancelled";
const STAGE_TEXT: Record<Lang, Record<SyncStage, string>> = {
	zh: { confirm: "等人确认验收标准", working: "执行中", waiting: "等人决定", review: "等人审阅", blocked: "停住了，等人处理", accepted: "已验收", released: "已上线", cancelled: "已取消" },
	en: { confirm: "Waiting for someone to confirm the acceptance criteria", working: "In progress", waiting: "Waiting for a decision", review: "Waiting for review", blocked: "Stopped, needs someone", accepted: "Accepted", released: "Released", cancelled: "Cancelled" },
};

export function stageOf(task: Task): SyncStage {
	switch (task.state) {
		case "draft": case "clarifying": return "confirm";
		case "waiting": return task.ball === "human" ? "waiting" : "working";
		case "in_review": return "review";
		case "failed": return "blocked";
		case "accepted": return task.releasedAt === undefined ? "accepted" : "released";
		case "cancelled": return "cancelled";
		default: return "working";
	}
}

/** 找回自己那条评论用的记号，也说明这条是谁写的 */
export const commentMarker = (taskId: string): string => `TNA · ${taskId}`;

export function statusComment(task: Task, children: Task[], publicUrl: string | undefined): string {
	const live = children.filter((c) => c.state !== "cancelled");
	const url = taskUrl(publicUrl, task.id);
	const lang = langOf(task);
	const t = WORDS[lang];
	const pulls = [task, ...live].flatMap((t) => t.pullRequests ?? []);
	return [
		`**${t.status}${STAGE_TEXT[lang][stageOf(task)]}**`,
		...(live.length ? [t.subtasks(live.filter((c) => c.state === "in_review" || c.state === "accepted").length, live.length)] : []),
		...(pulls.length ? [`${t.pulls}${pulls.map((p) => p.url).join(t.comma)}`] : []),
		...(url ? [`${t.task}${url}`] : []),
		"", `_${commentMarker(task.id)}_`,
	].join("\n");
}
