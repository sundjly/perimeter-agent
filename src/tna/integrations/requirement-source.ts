/** 需求来源的统一接口与两家实现。接新的需求工具：实现 RequirementSource，在 createSource 里登记。 */
import type { RequirementConfig } from "./config.ts";
import type { IssueSnapshot } from "./events.ts";
import { GitHub } from "./github.ts";
import { Linear } from "./linear.ts";
import type { SyncStage } from "./pull-request.ts";

export interface RequirementSource {
	readonly config: RequirementConfig;
	/** since 之后变过的（含已关闭的）；不给 since = 首次导入，只要还开着的 */
	changed(since?: string): Promise<IssueSnapshot[]>;
	/** 按记号找回自己发过的那条评论：创建之后没来得及记下编号就崩溃时用 */
	findComment(ref: string, marker: string): Promise<string | undefined>;
	createComment(ref: string, body: string): Promise<string>;
	updateComment(commentId: string, body: string): Promise<void>;
	setStage(ref: string, stage: SyncStage): Promise<void>;
}

const STATUS_PREFIX = "tna:";
const text = (v: unknown, max: number): string => (typeof v === "string" ? v.slice(0, max) : "");

/** API 与 webhook 里的 issue 是同一个形状 */
export function readGitHubIssue(repo: string, raw: any, label: string, removed = false): IssueSnapshot {
	const names: string[] = (raw.labels ?? []).map((l: any) => (typeof l === "string" ? l : l?.name));
	return {
		key: `${repo}#${raw.number}`, ref: String(raw.number), label: `${repo}#${raw.number}`, url: text(raw.html_url, 500), title: text(raw.title, 400), body: text(raw.body, 12_000),
		closed: removed || raw.state === "closed", tagged: names.includes(label), updatedAt: Date.parse(raw.updated_at) || 0,
	};
}

class GitHubIssues implements RequirementSource {
	readonly config: RequirementConfig;
	readonly #api: GitHub;

	constructor(config: RequirementConfig, opts: { signal: AbortSignal; now: () => number }) {
		this.config = config;
		this.#api = new GitHub({ repo: config.scope, token: config.token, apiUrl: config.apiUrl }, opts);
	}
	async changed(since?: string): Promise<IssueSnapshot[]> {
		// issues 接口把 PR 也算在内
		return (await this.#api.issues(this.config.label, since)).filter((i) => !i.pull_request).map((i) => readGitHubIssue(this.config.scope, i, this.config.label));
	}
	findComment(ref: string, marker: string): Promise<string | undefined> {
		return this.#api.findComment(Number(ref), marker);
	}
	createComment(ref: string, body: string): Promise<string> {
		return this.#api.createComment(Number(ref), body);
	}
	updateComment(commentId: string, body: string): Promise<void> {
		return this.#api.updateComment(commentId, body);
	}
	async setStage(ref: string, stage: SyncStage): Promise<void> {
		const wanted = `${STATUS_PREFIX}${stage}`;
		const current = (await this.#api.labels(Number(ref))).filter((l) => l.startsWith(STATUS_PREFIX));
		if (!current.includes(wanted)) await this.#api.addLabel(Number(ref), wanted);
		for (const l of current) if (l !== wanted) await this.#api.removeLabel(Number(ref), l);
	}
}

class LinearIssues implements RequirementSource {
	readonly config: RequirementConfig;
	readonly #api: Linear;

	constructor(config: RequirementConfig, opts: { signal: AbortSignal; now: () => number }) {
		this.config = config;
		this.#api = new Linear({ apiUrl: config.apiUrl, token: config.token, team: config.scope }, opts);
	}
	changed(since?: string): Promise<IssueSnapshot[]> {
		return this.#api.issues(this.config.label, since);
	}
	findComment(ref: string, marker: string): Promise<string | undefined> {
		return this.#api.findComment(ref, marker);
	}
	createComment(ref: string, body: string): Promise<string> {
		return this.#api.createComment(ref, body);
	}
	updateComment(commentId: string, body: string): Promise<void> {
		return this.#api.updateComment(commentId, body);
	}
	async setStage(ref: string, stage: SyncStage): Promise<void> {
		const { states } = this.config;
		switch (stage) {
			// 还没人确认：保持对方原来的状态
			case "confirm": return;
			case "accepted": case "released": return this.#api.setState(ref, "completed", states?.accepted);
			case "cancelled": return this.#api.setState(ref, "canceled", states?.cancelled);
			case "review": return this.#api.setState(ref, "started", states?.review ?? states?.working);
			default: return this.#api.setState(ref, "started", states?.working);
		}
	}
}

export const createSource = (config: RequirementConfig, opts: { signal: AbortSignal; now: () => number }): RequirementSource =>
	(config.provider === "github" ? new GitHubIssues(config, opts) : new LinearIssues(config, opts));
