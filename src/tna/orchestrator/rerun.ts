/** 上下文被纠正后的重跑（技术方案 §5.3）与撤销归属后的撤回。 */
import { ERASED } from "../memory/store.ts";
import { HIDDEN } from "../memory/service.ts";
import type { Actor, Ctx, ManifestItem, Task, TaskEventBody } from "../types.ts";
import { clip, type Core, type Correction, humanExecuted, isParent } from "./context.ts";
import { liveChildren } from "./acceptance.ts";
import { reopenParent } from "./subtasks.ts";

/** 丢弃正在进行的运行（如有），下一次调度用新的 runId 与上下文重开 */
export function restartRun(core: Core, tenantId: string, taskId: string, reason: "context_corrected" | "resumed"): void {
	core.withdrawApprovals(tenantId, taskId);
	core.update(tenantId, taskId, (s) => {
		delete s.activeRun;
		delete s.heldQuestion;
		s.nextReason = reason;
		// 重写报告块的提示词不带记忆，留着它等于没纠正
		if (reason === "context_corrected") delete s.repair;
	});
	core.settings.db.afterCommit(() => core.abort(tenantId, taskId));
}

/** 装过这些条目中任一条的最后一份清单 */
function holding(core: Core, task: Task, ids: ReadonlySet<string>) {
	const items = (manifestId: string) => core.memory.store.getManifest(task.tenantId, manifestId)?.manifest.items ?? [];
	const id = task.manifests.findLast((m) => items(m).some((i) => ids.has(i.memoryId)));
	return id === undefined ? undefined : { id, items: items(id).filter((i) => ids.has(i.memoryId)) };
}

/** 展开读过，或报告里说用过 */
export const used = (i: ManifestItem): boolean => i.opened === true || i.usage?.cited === true;

/**
 * 这条记忆影响过该任务当前的结果吗。rerun = 用过，或人就是指着这个任务动手的（forced，装过就算，不看 agent 自述）；
 * watch = 正在跑、装着它，但看不出和手上的事有关：放得下时清单里什么都有，不能改一条就把所有任务打断，
 * 等这次运行结束看它到底用没用；no = 没装，或做完了也没用过。
 */
function influenced(core: Core, task: Task, ids: ReadonlySet<string>, forced: boolean): "no" | "watch" | "rerun" {
	const found = holding(core, task, ids);
	if (!found) return "no";
	if (forced) return "rerun";
	if (found.id !== task.manifests.at(-1)) return "no";
	if (task.manifests.some((m) => core.memory.store.getManifest(task.tenantId, m)?.manifest.items.some((i) => ids.has(i.memoryId) && used(i)))) return "rerun";
	const { activeRun, repair } = core.state(task.tenantId, task.id);
	if (!activeRun && !repair) return "no";
	// 没有分数的清单是旧策略按相关度挑出来的，装着就算有关
	return found.items.some((i) => i.pinned || !i.scores || i.scores.keyword > 0) ? "rerun" : "watch";
}

/** 记下错在哪一条，下一次运行的提示词要说清。只存编号，正文彻底删除时不会在这里留一份 */
export function noteCorrections(core: Core, task: Task, ids: ReadonlySet<string>, source = task, late = false): void {
	const found = holding(core, source, ids);
	if (!found) return;
	core.update(task.tenantId, task.id, (s) => {
		const kept = (s.corrections ?? []).filter((c) => !ids.has(c.memoryId));
		s.corrections = [...kept, ...found.items.map((i) => ({ memoryId: i.memoryId, manifestId: found.id, ...(late ? { late: true as const } : {}) }))];
	});
}

/** 运行期间改掉的条目，这次运行到底用了没有：用了就要带着更正再跑一轮 */
export function usedLate(core: Core, tenantId: string, corrections: readonly Correction[] = []): boolean {
	return corrections.some((c) => c.late && core.memory.store.getManifest(tenantId, c.manifestId)?.manifest.items.some((i) => i.memoryId === c.memoryId && used(i)));
}

/** 在途的更正写成给 agent 看的话。读不到原文（收紧了可见范围、已删除）就不写 */
export function correctionNotes(core: Core, task: Task, corrections: readonly Correction[]): string[] {
	const reader: Ctx = { tenantId: task.tenantId, actor: { kind: "human", id: task.ownership.delegator } };
	return corrections.flatMap((c) => {
		const old = core.memory.manifest(reader, c.manifestId).items.find((i) => i.memoryId === c.memoryId)?.content;
		if (old === undefined || old === HIDDEN || old === ERASED) return [];
		let next = core.memory.store.get(reader, c.memoryId);
		const seen = new Set<string>();
		while (next?.supersededBy && !seen.has(next.id)) {
			seen.add(next.id);
			next = core.memory.store.get(reader, next.supersededBy);
		}
		const right = next && next.id !== c.memoryId && next.status === "active" ? core.memory.list(reader).find((e) => e.id === next.id)?.content : undefined;
		const fix = right === undefined ? "不要再照它做（人指出它不适用）" : `不对了，现在以「${clip(right, 500)}」为准`;
		return [`上下文更正：原来用的「${clip(old, 500)}」${fix}。只改依赖旧说法的地方，其余已经做好的保留，不要从头重做。`];
	});
}

/** 返回是否有任务因此重做。from = 人是在这个任务的清单上动手的；only = 只动它。须在事务内调用 */
export function rerunAffected(core: Core, actor: Actor, tenantId: string, memoryIds: string[], { from, only = false }: { from?: Task; only?: boolean } = {}): boolean {
	const ids = new Set(memoryIds);
	const ctx = core.sys(tenantId);
	// 需求自己不执行：在它的清单上动手，算在装过这一条的子任务头上
	const forced = new Set((from ? (isParent(from) ? liveChildren(core, from) : [from]) : []).map((t) => t.id));
	const tasks = only ? [...forced].map((id) => core.store.get(ctx, id)) : core.store.list(ctx, { states: ["running", "waiting", "verifying", "in_review", "changes_requested"] });
	let rerun = false;
	for (const listed of tasks) {
		// 前面的任务可能已经把它（父任务）改了状态
		const task = core.store.get(ctx, listed.id);
		if (isParent(task) || humanExecuted(task) || !["running", "waiting", "verifying", "in_review", "changes_requested"].includes(task.state) ) continue;
		const hit = influenced(core, task, ids, forced.has(task.id));
		if (hit === "no") continue;
		noteCorrections(core, task, ids, task, hit === "watch");
		if (hit === "watch") continue;
		switch (task.state) {
			case "running": case "waiting": case "changes_requested":
				restartRun(core, tenantId, task.id, "context_corrected");
				break;
			case "verifying":
				core.append(tenantId, ctx.actor, task.id, { type: "self_check.failed", reason: "上下文被纠正，重新执行" });
				core.update(tenantId, task.id, (s) => { delete s.submission; });
				restartRun(core, tenantId, task.id, "context_corrected");
				break;
			case "in_review":
				core.append(tenantId, actor, task.id, { type: "rerun.requested", summary: `记忆已纠正（${memoryIds.join("、")}），按修正后的上下文自动重跑`, memoryIds });
				core.update(tenantId, task.id, (s) => {
					s.nextReason = "context_corrected";
					// 不是原样接受的：打断自动验收授权所需的连续记录
					s.reworked = true;
				});
				reopenParent(core, actor, task, { memoryIds });
				break;
		}
		rerun = true;
	}
	return rerun;
}

/** 这段话（或由它记下的评论）进过某次运行的提示词吗：进过，工作区里就可能有照它做的东西 */
export function consumed(core: Core, task: Task, ids: (string | undefined)[]): boolean {
	const s = core.state(task.tenantId, task.id);
	const used = new Set([...s.consumed ?? [], ...s.seen ?? [], ...s.activeRun?.messageIds ?? []]);
	return ids.some((id) => id !== undefined && used.has(id));
}

/** 归错的话已经被照做：任务回到执行中把那部分拿掉，在那之前旧提交不能验收。须在事务内调用 */
export function retract(core: Core, actor: Actor, task: Task, utteranceId: string, text: string): void {
	const { tenantId, id } = task;
	const ctx = core.sys(tenantId);
	core.update(tenantId, id, (s) => {
		(s.retracted ??= []).push(text);
		delete s.repair;
		delete s.held;
	});
	const summary = `撤销了归错到本任务的话，需要拿掉只因它做的改动：${clip(text, 300)}`;
	// 照着这句话提出的问题与计划不能再拿给人批
	const stale = task.decisionRequests.filter((r) => r.status === "open" && (r.kind === "choice" || r.kind === "plan_approval"));
	if (stale.length) {
		const left = task.decisionRequests.some((r) => r.status === "open" && !stale.includes(r));
		core.append(tenantId, ctx.actor, id,
			...stale.map((r): TaskEventBody => ({ type: "decision.resolved", requestId: r.id, option: r.recommended, by: ctx.actor, status: "withdrawn" })),
			...(left ? [] : [{ type: "waiting.left", to: "running", reason: summary } as const]));
	}
	const human = humanExecuted(task);
	switch (task.state) {
		case "verifying":
			if (human) return;
			core.append(tenantId, ctx.actor, id, { type: "self_check.failed", reason: summary });
			core.update(tenantId, id, (s) => { delete s.submission; });
			restartRun(core, tenantId, id, "context_corrected");
			break;
		case "in_review":
			core.append(tenantId, actor, id, { type: "rerun.requested", summary, memoryIds: [], utteranceId });
			core.update(tenantId, id, (s) => {
				s.nextReason = "context_corrected";
				s.reworked = true;
			});
			reopenParent(core, actor, task, { utteranceId });
			break;
		default:
			// 人在做：没有运行可重开，把要拿掉什么写在任务上
			if (human) core.append(tenantId, actor, id, { type: "comment.added", comment: { id: core.newId("cmt"), at: core.now(), by: actor.id, text: summary, status: "open" } });
			else restartRun(core, tenantId, id, "context_corrected");
	}
}
