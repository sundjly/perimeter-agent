/** 上下文被纠正后的重跑（技术方案 §5.3）。 */
import type { Actor, Task } from "../types.ts";
import { type Core, humanExecuted, isParent } from "./context.ts";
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

/**
 * 这条记忆影响过该任务当前的结果吗：条目在当前清单里，并且运行还在进行（它正拿着这条），
 * 或者本任务某次运行的报告引用过它。
 */
function influenced(core: Core, task: Task, ids: ReadonlySet<string>): boolean {
	const items = (manifestId: string) => core.memory.store.getManifest(task.tenantId, manifestId)?.manifest.items ?? [];
	const latest = task.manifests.at(-1);
	if (!latest || !items(latest).some((i) => ids.has(i.memoryId))) return false;
	const { activeRun, repair } = core.state(task.tenantId, task.id);
	if (activeRun || repair) return true;
	return task.manifests.some((m) => items(m).some((i) => ids.has(i.memoryId) && i.usage?.cited));
}

/** 返回是否有任务因此重做。须在事务内调用 */
export function rerunAffected(core: Core, actor: Actor, tenantId: string, memoryIds: string[], only?: Task): boolean {
	const ids = new Set(memoryIds);
	const ctx = core.sys(tenantId);
	const tasks = only ? [only] : core.store.list(ctx, { states: ["running", "waiting", "verifying", "in_review", "changes_requested"] });
	let rerun = false;
	for (const listed of tasks) {
		// 前面的任务可能已经把它（父任务）改了状态
		const task = core.store.get(ctx, listed.id);
		if (isParent(task) || humanExecuted(task) || !influenced(core, task, ids)) continue;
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
				reopenParent(core, actor, task, memoryIds);
				break;
			default: continue;
		}
		rerun = true;
	}
	return rerun;
}
