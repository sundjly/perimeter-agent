/** 审阅沉淀（PRD §8.6）：人的修改意见变成项目记忆。人可以一键记下；归因到上下文的意见由系统提议，负责人确认 */
import { TnaError } from "../db.ts";
import type { MemoryInput } from "../memory/gate.ts";
import { scanSecrets } from "../../modelgw/secrets.ts";
import type { Ctx, PolicyProposal, ReviewComment, Task, TaskEvent } from "../types.ts";
import { unitsOf } from "./acceptance.ts";
import { clip, type Core } from "./context.ts";

export interface MemoryProposalPayload { content: string; author: string; quote: string; ref: string }

const MAX_PER_EVENT = 3;
const MIN_CHARS = 6;

/** 卡片上带着子任务的评论，所以父任务路径下也要找得到 */
function findComment(core: Core, task: Task, commentId: string): ReviewComment {
	const all = [task, ...task.relations.children.map((id) => core.store.get(core.sys(task.tenantId), id))];
	const comment = all.flatMap((t) => t.comments).find((c) => c.id === commentId);
	if (!comment || comment.status === "withdrawn") throw new TnaError("not_found", "评论不存在");
	return comment;
}

/** 评论 → 一条写入请求。改过措辞的以改后的为准，原话留在来源里 */
export function fromComment(core: Core, ctx: Ctx, taskId: string, commentId: string, content?: string): MemoryInput {
	const task = core.actable(ctx, taskId);
	const comment = findComment(core, task, commentId);
	return {
		namespace: `project:${task.project}`, layer: "project", content: content?.trim() || comment.text,
		source: { kind: "human_stated", ref: `review:${taskId}#${commentId}`, author: comment.by, quote: comment.text },
	};
}

/** 归因为「缺上下文 / 上下文错误」的返工：不记下来下次还会犯，所以主动提议 */
export function proposeFromReview(core: Core, e: TaskEvent): void {
	const { body } = e;
	if (body.type !== "changes.requested" || e.actor.kind !== "human" || (body.cause !== "context_missing" && body.cause !== "context_wrong")) return;
	const ctx = core.sys(e.tenantId);
	const task = core.store.find(ctx, e.taskId);
	const unit = task && !task.relations.parent ? unitsOf(core, task)[0] : undefined;
	if (!task || !unit) return;
	const picked = task.comments.filter((c) => body.commentIds.includes(c.id) && c.status !== "withdrawn");
	const sources = picked.length ? picked.map((c) => ({ text: c.text, by: c.by, ref: `review:${task.id}#${c.id}` })) : [{ text: body.summary, by: e.actor.id, ref: `review:${task.id}#${e.seq}` }];
	const norm = (s: string): string => s.normalize("NFKC").toLowerCase().replace(/\s+/g, "");
	const known = new Set([
		...core.memory.store.list(ctx, { namespace: `project:${task.project}` }).filter((m) => m.status === "active" || m.status === "proposed").map((m) => norm(m.content)),
		...core.autonomy.listProposals(ctx, "open").filter((p) => p.kind === "memory").map((p) => norm(String(p.payload.content ?? ""))),
	]);
	for (const s of sources.slice(0, MAX_PER_EVENT)) {
		const content = s.text.trim();
		// 带凭据的话不能再抄一份；太短的（「不对」「重做」）记下来也没用
		if ([...content].length < MIN_CHARS || known.has(norm(content)) || scanSecrets(content, 1).length > 0) continue;
		known.add(norm(content));
		const payload: MemoryProposalPayload = { content, author: s.by, quote: content, ref: s.ref };
		core.autonomy.propose(ctx, {
			kind: "memory", taskType: unit.taskType, repo: unit.repo, evidenceTaskIds: [task.id],
			summary: `审阅时指出缺了上下文，建议记成项目约定：${clip(content, 200)}`, payload: { ...payload },
		});
	}
}

/** 确认提议时写成谁的话：由确认的负责人拍板，来源里留着提意见的人与原话 */
export function fromProposal(core: Core, p: PolicyProposal, content?: string): MemoryInput {
	const project = core.projectOfRepo(p.tenantId, p.repo);
	const { content: suggested, author, quote, ref } = p.payload as Partial<MemoryProposalPayload>;
	if (!project || !suggested || !author || !ref) throw new TnaError("invalid_transition", "提议的内容不完整");
	return {
		namespace: `project:${project.id}`, layer: "project", content: content?.trim() || suggested,
		source: { kind: "human_stated", ref, author, quote: quote ?? suggested },
	};
}
