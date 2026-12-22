/** 外部系统的来稿归一之后的形状。webhook 与轮询产出同一种，后面只有一套处理。 */
import type { PullRequest, TaskOrigin } from "../types.ts";

export interface IssueSnapshot {
	/** 在来源里唯一且不变 */
	key: string;
	/** 回写时用的句柄：GitHub 是编号，Linear 是 id */
	ref: string;
	label: string;
	url?: string;
	title: string;
	body: string;
	closed: boolean;
	/** 带着约定的标签 */
	tagged: boolean;
	updatedAt: number;
}

export interface Incident {
	type: "incident";
	provider: TaskOrigin["provider"];
	kind: "ci" | "alert";
	/** 同一个问题的稳定标识：没解决之前都归到同一个任务 */
	key: string;
	/** 这一次发生：同一次重复通知不再记 */
	occurrence: string;
	status: "open" | "resolved";
	label: string;
	title: string;
	body: string;
	url?: string;
	/** 还能回 GitHub 查失败的 job 名 */
	ci?: { repo: string; run?: number; suite?: number };
}

export type HookEvent =
	| Incident
	| { type: "issue"; provider: "github" | "linear"; scope: string; issue: Omit<IssueSnapshot, "tagged">; labels: string[] }
	| { type: "pull"; githubRepo: string; pull: Omit<PullRequest, "repo"> }
	/** 检查有了新结果：以接口查到的为准 */
	| { type: "checks"; githubRepo: string; sha: string };
