/**
 * 同一个仓库里的接力：后一个子任务从前一个已送审的成果起步，自己的改动单独审、单独交付。
 * planSubtasks 保证一个子任务在同仓库里的上游排成一条线，所以起点总是唯一的。
 */
import type { Task, TaskEventBody } from "../types.ts";
import { liveChildren } from "./acceptance.ts";
import { clip, type Core, humanExecuted } from "./context.ts";
import type { WorkBase } from "./ports.ts";
import { restartRun } from "./rerun.ts";
import { repoOf } from "./run-loop.ts";

/** 同仓库里紧挨着排在它前面的那个兄弟子任务 */
export function upstreamOf(core: Core, task: Task): Task | undefined {
	const { parent, dependsOn } = task.relations;
	if (parent === undefined || dependsOn.length === 0) return undefined;
	const ctx = core.sys(task.tenantId);
	const repo = repoOf(core, task);
	// 子任务按依赖顺序建出来：排在最后的那个就是离它最近的
	return core.store.get(ctx, parent).relations.children.filter((id) => dependsOn.includes(id)).map((id) => core.store.get(ctx, id))
		.findLast((t) => t.state !== "cancelled" && repoOf(core, t) === repo);
}

/** 接力里的一步取消了：它本来就只是后面的起点，让后面的改为接着它前面那步。没法接力的不动，依赖取消就是等不到了 */
function unlink(core: Core, gone: Task, siblings: Task[]): void {
	const { tenantId } = gone;
	const repo = repoOf(core, gone);
	if (!core.settings.executor.relays?.(repo)) return;
	for (const task of siblings) {
		const { dependsOn } = task.relations;
		if (!dependsOn.includes(gone.id) || repoOf(core, task) !== repo) continue;
		core.append(tenantId, core.sys(tenantId).actor, task.id, { type: "relation.removed", relation: "dependsOn", taskId: gone.id },
			...gone.relations.dependsOn.filter((id) => !dependsOn.includes(id)).map((taskId) => ({ type: "relation.added" as const, relation: "dependsOn" as const, taskId })));
	}
}

function above(core: Core, task: Task, id: string): boolean {
	for (let up = upstreamOf(core, task); up; up = upstreamOf(core, up)) if (up.id === id) return true;
	return false;
}

export interface Base { task: Task; repo: string; tree: string }

/** 它该从谁的成果起步：往前找到第一个真改了东西的 */
export function baseFor(core: Core, task: Task): Base | undefined {
	for (let up = upstreamOf(core, task); up; up = upstreamOf(core, up)) {
		const submission = core.state(up.tenantId, up.id).submission;
		if (submission?.tree && submission.files?.length) return { task: up, repo: submission.repo, tree: submission.tree };
	}
	return undefined;
}

export const workBase = (core: Core, base: Base | undefined): WorkBase | null => (base ? {
	sessionRef: core.sessionOf(base.task.tenantId, base.task.id, base.repo), tree: base.tree,
	message: `tna: ${base.task.title}\n\nTNA-Task: ${base.task.id}`, date: base.task.enteredAt.in_review ?? base.task.createdAt,
} : null);

/** 做的时候用的起点，和现在该用的起点还是不是同一个 */
export function outdated(core: Core, task: Task): boolean {
	const { baseTree } = core.state(task.tenantId, task.id);
	return baseTree !== undefined && baseTree !== (baseFor(core, task)?.tree ?? null);
}

/**
 * 一个子任务重新送审（或被取消）之后：排在它后面、已经在旧成果上动过手的，换到新成果上重做。
 * 已有的改动不丢，由执行端搬过去。还没轮到的不用管，开跑时自然用新的。须在事务内调用
 */
export function restack(core: Core, { id: changedId, tenantId }: Task): void {
	const ctx = core.sys(tenantId);
	const changed = core.store.get(ctx, changedId);
	if (changed.relations.parent === undefined || (changed.state !== "in_review" && changed.state !== "cancelled")) return;
	const siblings = liveChildren(core, core.store.get(ctx, changed.relations.parent)).filter((t) => t.id !== changed.id);
	const below = siblings.filter((t) => above(core, t, changed.id) || t.relations.dependsOn.includes(changed.id));
	if (changed.state === "cancelled") unlink(core, changed, siblings);
	for (const { id } of below) {
		const task = core.store.get(ctx, id);
		if (!outdated(core, task)) continue;
		const event: TaskEventBody = { type: "upstream.changed", taskId: changed.id, title: changed.title };
		if (humanExecuted(task)) {
			if (!["running", "waiting", "verifying", "in_review", "changes_requested"].includes(task.state)) continue;
			core.append(tenantId, ctx.actor, id, ...(task.state === "in_review" ? [event] : []), {
				type: "comment.added",
				comment: { id: core.newId("cmt"), at: core.now(), by: ctx.actor.id, status: "open", text: clip(`前一个子任务「${changed.title}」的内容变了。你提交时会自动把你的改动搬到它的新成果上，有冲突的文件会退回来给你处理`, 500) },
			});
			continue;
		}
		switch (task.state) {
			case "running": case "waiting":
				restartRun(core, tenantId, id, "resumed");
				break;
			case "verifying":
				core.append(tenantId, ctx.actor, id, { type: "self_check.failed", reason: "前一个子任务的内容变了，换到新成果上重新执行" });
				core.update(tenantId, id, (s) => { delete s.submission; });
				restartRun(core, tenantId, id, "resumed");
				break;
			case "in_review":
				core.append(tenantId, ctx.actor, id, event);
				break;
			// 等着重跑的，开跑时自会换起点
			default:
		}
	}
}
