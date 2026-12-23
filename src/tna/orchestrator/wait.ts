/**
 * agent 声明的外部等待（PRD S-3）：等到某个时刻、某个任务验收、某个 PR 合并或出检查结果。
 * 等待记在任务事件里，不占执行槽，重启后照样算数；超过上限交给人。
 * 引用是 agent 给的，不可信：任务只认委派人看得见的，PR 只认本项目任务交付过的。
 */
import type { Task, WaitingOn, WaitUntil } from "../types.ts";
import type { Core } from "./context.ts";
import type { AgentReport } from "./report.ts";
import { MAX_WAIT_MS, MAX_WAITS } from "./settings.ts";

const pullOf = (core: Core, task: Task, ref: { repo: string; number: number }) => core.store.list(core.sys(task.tenantId))
	.filter((t) => t.project === task.project)
	.flatMap((t) => core.store.get(core.sys(task.tenantId), t.id).pullRequests ?? [])
	.find((p) => p.repo === ref.repo && p.number === ref.number);

/** 返回字符串 = 这个等待不能接受的原因 */
export function declareWait(core: Core, task: Task, wait: NonNullable<AgentReport["wait"]>): WaitingOn | string {
	const deadline = core.now() + MAX_WAIT_MS;
	const on = (reason: string, until: Omit<WaitUntil, "deadline">, taskIds?: string[]): WaitingOn =>
		({ kind: "dependency", reason, ...(taskIds ? { taskIds } : {}), until: { ...until, deadline } });
	if ((core.state(task.tenantId, task.id).waits ?? 0) >= MAX_WAITS) return `已经等过 ${MAX_WAITS} 次`;
	if ("at" in wait) return wait.at > core.now() ? on(`等到 ${new Date(wait.at).toISOString()}`, { at: wait.at }) : "约定的时间已经过去";
	if ("task" in wait) {
		try {
			core.readable({ tenantId: task.tenantId, actor: { kind: "human", id: task.ownership.delegator } }, wait.task);
		} catch {
			return "要等的任务不存在或委派人看不见";
		}
		return wait.task === task.id ? "不能等自己" : on(`等任务 ${wait.task} 验收`, { task: wait.task }, [wait.task]);
	}
	const { pr } = wait;
	if (!core.project(task.tenantId, task.project)?.repos.some((r) => r.id === pr.repo) || !pullOf(core, task, pr)) return "要等的 PR 不是本项目任务交付的";
	return on(`等 ${pr.repo} #${pr.number} ${pr.event === "merged" ? "合并" : "检查结果"}`, { pr });
}

/** 等到了就返回发生了什么 */
export function happened(core: Core, task: Task, until: WaitUntil): string | undefined {
	if (until.at !== undefined) return core.now() >= until.at ? "约定的时间到了" : undefined;
	if (until.task !== undefined) {
		const state = core.store.find(core.sys(task.tenantId), until.task)?.state;
		return state === "accepted" ? `任务 ${until.task} 已经验收` : state === "cancelled" ? `任务 ${until.task} 已经取消，不会验收了` : undefined;
	}
	const { repo, number, event } = until.pr!;
	const pull = pullOf(core, task, until.pr!);
	if (pull?.state === "merged") return `${repo} #${number} 已经合并`;
	if (pull?.state === "closed") return `${repo} #${number} 没有合并就关闭了`;
	const checks = pull?.checks?.state;
	return event === "checks" && checks && checks !== "pending" ? `${repo} #${number} 的检查${checks === "passed" ? "通过了" : "没有通过"}` : undefined;
}
