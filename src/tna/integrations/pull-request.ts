/** PR 标题、正文与外部评论的文本。纯函数。模型写的内容和外部内容都经过转义，不会变成 @提醒、链接或标记。 */
import type { Criterion, Task, VerifierReport } from "../types.ts";

const MAX_BODY = 60_000;

/** 单行、去掉 Markdown 与 HTML 的特殊含义；@ 与 # 后插入零宽字符，免得误提醒人或误关联 issue */
export function plain(value: string, max = 500): string {
	const line = value.replace(/\s+/g, " ").trim();
	const cut = line.length > max ? `${line.slice(0, max)}…` : line;
	return cut.replace(/[\\`*_[\]<>|~]/g, "\\$&").replace(/([@#])(?=[\w])/g, "$1\u200b").replace(/:\/\//g, ":\u200b//");
}

const STATUS: Record<Criterion["status"], string> = { pass: "通过", fail: "未通过", pending: "未检查", needs_judgment: "由人判断" };
const VERIFIER: Record<VerifierReport["conclusion"], string> = { pass: "通过", fail: "不通过", mixed: "有异议", unavailable: "没有得出结论" };

export const taskUrl = (publicUrl: string | undefined, taskId: string): string | undefined => publicUrl && `${publicUrl.replace(/\/$/, "")}/#/task/${encodeURIComponent(taskId)}`;
const list = (items: string[]): string[] => (items.length ? items.map((x) => `- ${plain(x)}`) : ["- 无"]);

export const pullTitle = (task: Task): string => {
	const title = task.title.replace(/\s+/g, " ").trim();
	return title.length > 200 ? `${title.slice(0, 200)}…` : title;
};

/** 只写验收时已经定下来的事实：重试要得到同一份正文 */
export function pullBody(task: Task, opts: { publicUrl?: string | undefined; parent?: Task | undefined }): string {
	const { contract, risk, verifier } = task;
	const url = taskUrl(opts.publicUrl, opts.parent?.id ?? task.id);
	const criteria = contract?.criteria ?? [];
	const accepted = task.acceptedBy ?? opts.parent?.acceptedBy;
	const lines = [
		plain(task.intent.goal, 1000), "",
		`任务：${url ? `[${task.id}](${url})` : `\`${task.id}\``}`,
		...(accepted ? [accepted.policyId ? "验收：按自动验收策略" : `验收人：${plain(accepted.actor.id)}`] : []),
		...(task.origin?.url ? [`来源：${task.origin.url}`] : []),
		"", "### 验收标准", "",
		...(criteria.length ? ["| 结论 | 标准 | 检查方式 |", "| --- | --- | --- |", ...criteria.map((c) => `| ${STATUS[c.status]} | ${plain(c.text)} | ${c.check === "machine" ? "自动检查" : "人工判断"} |`)] : ["没有登记。"]),
		"", `### 风险：${risk?.level ?? "未评估"}`, "",
		...list(risk?.reasons ?? []),
		"", "### 独立验证", "",
		verifier ? `${VERIFIER[verifier.conclusion]}${verifier.independentModel ? "（验证用的模型与执行的不同）" : ""}` : "没有运行。",
		...(verifier?.findings ?? []).slice(0, 20).map((f) => `- ${plain(f.text)}`),
		"", "### 未验证的部分", "",
		...list(risk?.unverified ?? []),
	];
	const body = lines.join("\n");
	return body.length > MAX_BODY ? `${body.slice(0, MAX_BODY)}\n…` : body;
}

// ───────────────────────────── 需求工具里的状态 ─────────────────────────────

export type SyncStage = "confirm" | "working" | "waiting" | "review" | "blocked" | "accepted" | "released" | "cancelled";
export const STAGE_TEXT: Record<SyncStage, string> = {
	confirm: "等人确认验收标准", working: "执行中", waiting: "等人决定", review: "等人审阅", blocked: "停住了，等人处理", accepted: "已验收", released: "已上线", cancelled: "已取消",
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
export const commentMarker = (taskId: string): string => `TNA 自动更新 · ${taskId}`;

export function statusComment(task: Task, children: Task[], publicUrl: string | undefined): string {
	const live = children.filter((c) => c.state !== "cancelled");
	const url = taskUrl(publicUrl, task.id);
	const pulls = [task, ...live].flatMap((t) => t.pullRequests ?? []);
	return [
		`**TNA：${STAGE_TEXT[stageOf(task)]}**`,
		...(live.length ? [`子任务 ${live.filter((c) => c.state === "in_review" || c.state === "accepted").length}/${live.length} 已完成`] : []),
		...(pulls.length ? [`PR：${pulls.map((p) => p.url).join("、")}`] : []),
		...(url ? [`任务：${url}`] : []),
		"", `_${commentMarker(task.id)}_`,
	].join("\n");
}
