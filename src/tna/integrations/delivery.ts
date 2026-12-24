/** 把已交付的提交推到 GitHub、开 PR，并跟着 PR 走到合并。 */
import { TnaError } from "../db.ts";
import { type Core, errorText } from "../orchestrator/context.ts";
import type { PullRequest, Task } from "../types.ts";
import type { GitHubTarget, RepoIntegration } from "./config.ts";
import { Checkout } from "./git.ts";
import { type GitHub, readPull, type Watch } from "./github.ts";
import { RemoteError } from "./http.ts";
import { pullBody, pullTitle } from "./pull-request.ts";
import { backoff, type IntegrationStore, type PullRow } from "./store.ts";

const MIN = 60_000;
/** 没有新动静时逐步放慢；关掉的 PR 可能重开，看一周 */
const MAX_POLL = 15 * MIN;
const CLOSED_POLL = 6 * 60 * MIN;
const CLOSED_LIMIT = 28;

export interface DeliveryDeps {
	core: Core;
	store: IntegrationStore;
	signal: AbortSignal;
	publicUrl: string | undefined;
	github(target: GitHubTarget): GitHub;
	repo(tenantId: string, repo: string): RepoIntegration | undefined;
	pollMs: number;
}

export const connectionOf = (repo: string): string => `repo:${repo}`;
const branchOf = (taskId: string): string => `tna/${taskId}`;

/** 交付的第二段。走账本：重试时先对账，同一分支只会有一个 PR。upstream = 它接着哪个子任务的成果做，PR 就叠在那个的分支上 */
export async function publish(d: DeliveryDeps, cfg: RepoIntegration & { github: GitHubTarget }, task: Task, commit: string, submission: number, upstream?: Task): Promise<void> {
	const { core, store } = d;
	const { github: target, repo } = cfg;
	const ctx = core.sys(task.tenantId);
	const api = d.github(target);
	const branch = branchOf(task.id);
	try {
		// 仓库写进键里：配置写错改过来之后，是另一次副作用，不会被旧记录卡住
		let tried = false;
		await core.tasks.effects.perform(ctx, task.id, {
			key: `github-push:${target.repo}:${submission}`, class: "branch_push", description: `推送 ${branch} 到 GitHub（${target.repo}）`, args: { repo: target.repo, branch, commit },
		}, {
			execute: async () => {
				tried = true;
				await Checkout.with(cfg.source, d.signal, (c) => c.push(target, commit, branch));
				return commit;
			},
			reconcile: async () => {
				try {
					const head = await Checkout.with(cfg.source, d.signal, (c) => c.head(target, branch));
					if (head !== undefined) return head === commit ? { happened: true, result: commit } : { happened: "unknown" };
					// 分支不在了：可能是 PR 合并后被清掉的，那就是推到过
					return (await api.findPull(branch))?.head?.sha === commit ? { happened: true, result: commit } : { happened: false };
				} catch (err) {
					if (tried) return { happened: "unknown" };
					throw err;
				}
			},
		});
		if (core.stopped) return;
		const under = upstream && core.store.get(ctx, upstream.id).pullRequests?.find((p) => p.repo === repo && p.state !== "merged");
		const base = under ? branchOf(upstream.id) : target.base ?? await api.defaultBranch();
		const find = async () => {
			const raw = await api.findPull(branch);
			return raw && JSON.stringify(readPull(repo, raw));
		};
		let asked = false;
		const found = JSON.parse(await core.tasks.effects.perform(ctx, task.id, {
			key: `github-pr:${target.repo}:${base}:${submission}`, class: "branch_push", description: `在 ${target.repo} 开 PR`, args: { repo: target.repo, head: branch, base, commit },
		}, {
			execute: async () => {
				const existing = await find();
				if (existing) return existing;
				asked = true;
				const parent = task.relations.parent ? core.store.get(ctx, task.relations.parent) : undefined;
				return JSON.stringify(readPull(repo, await api.createPull({ title: pullTitle(task), body: pullBody(task, { publicUrl: d.publicUrl, parent, under: under?.url }), head: branch, base })));
			},
			reconcile: async () => {
				try {
					const existing = await find();
					return existing ? { happened: true, result: existing } : { happened: false };
				} catch (err) {
					if (asked) return { happened: "unknown" };
					throw err;
				}
			},
		})) as PullRequest;
		if (core.stopped) return;
		core.tx(() => {
			if (!core.store.get(ctx, task.id).pullRequests?.some((p) => p.repo === repo)) core.append(task.tenantId, ctx.actor, task.id, { type: "pull_request.updated", pullRequest: found });
			store.watchPull(task.tenantId, task.id, repo, found.number);
			store.ok(task.tenantId, connectionOf(repo));
		});
	} catch (err) {
		if (!core.stopped) store.failed(task.tenantId, connectionOf(repo), errorText(err), 0);
		// 对方明确拒绝了内容（如两边没有差异），原因留给人看
		if (err instanceof RemoteError && err.reason) throw new TnaError("invalid_input", `${err.message}，原因 ${err.reason}`);
		throw err;
	}
}

const same = (a: PullRequest | undefined, b: PullRequest): boolean => a !== undefined && JSON.stringify(sorted(a)) === JSON.stringify(sorted(b));
const sorted = (p: PullRequest) => [p.number, p.url, p.state, p.head, p.stackedOn, p.mergeCommit, p.mergedAt, p.mergedBy, p.checks && [p.checks.state, p.checks.total, p.checks.passed, ...p.checks.failing]];

/** 事实变了才落事件；返回有没有变 */
export function recordPull(core: Core, tenantId: string, taskId: string, next: PullRequest): boolean {
	return core.tx(() => {
		const task = core.store.get(core.sys(tenantId), taskId);
		const current = task.pullRequests?.find((p) => p.repo === next.repo);
		// 合并是终点：迟到的旧消息不能把它改回去
		if (current?.state === "merged" && next.state !== "merged") return false;
		if (same(current, next)) return false;
		core.append(tenantId, core.sys(tenantId).actor, taskId, { type: "pull_request.updated", pullRequest: next });
		return true;
	});
}

/** 垫在下面的 PR 合并之后，把叠在上面的改到目标分支：留在原处，合并进去的代码到不了目标分支 */
async function retarget(d: DeliveryDeps, target: GitHubTarget, task: Task, pull: PullRequest): Promise<PullRequest> {
	const { core } = d;
	const ctx = core.sys(task.tenantId);
	if (pull.state !== "open" || !pull.stackedOn) return pull;
	const under = core.store.find(ctx, pull.stackedOn.slice("tna/".length))?.pullRequests?.find((p) => p.repo === pull.repo);
	if (under?.state !== "merged") return pull;
	const api = d.github(target);
	const base = target.base ?? await api.defaultBranch();
	const moved = JSON.parse(await core.tasks.effects.perform(ctx, task.id, {
		key: `github-retarget:${target.repo}:${pull.number}:${base}`, class: "branch_push", description: `把 PR #${pull.number} 改到 ${base}`, args: { repo: target.repo, number: pull.number, base },
	}, {
		execute: async () => JSON.stringify(readPull(pull.repo, await api.retarget(pull.number, base))),
		reconcile: async () => {
			const raw = await api.findPull(branchOf(task.id));
			return raw?.number === pull.number && raw.base?.ref === base ? { happened: true, result: JSON.stringify(readPull(pull.repo, raw)) } : { happened: false };
		},
	})) as PullRequest;
	const { stackedOn: _, ...rest } = pull;
	return { ...rest, ...(moved.stackedOn ? { stackedOn: moved.stackedOn } : {}) };
}

export async function pollPull(d: DeliveryDeps, row: PullRow): Promise<void> {
	const { core, store } = d;
	const cfg = d.repo(row.tenant_id, row.repo);
	const id = connectionOf(row.repo);
	const task = core.store.find(core.sys(row.tenant_id), row.task_id);
	const current = task?.pullRequests?.find((p) => p.repo === row.repo);
	if (!cfg?.github || !current) return store.savePull(row, {}, 0, null);
	try {
		const out = await d.github(cfg.github).refresh(row.repo, row.number, JSON.parse(row.watch) as Watch);
		if (core.stopped) return;
		// webhook 可能在请求期间先到一步，以库里最新的为底
		const latest = core.store.get(core.sys(row.tenant_id), row.task_id).pullRequests!.find((p) => p.repo === row.repo)!;
		const { checks: _, ...base } = out.pull ?? latest;
		const next = await retarget(d, cfg.github, task!, { ...base, ...(out.checks ? { checks: out.checks } : {}) });
		if (core.stopped) return;
		const changed = recordPull(core, row.tenant_id, row.task_id, next);
		const quiet = changed ? 0 : row.quiet + 1;
		const wait = next.state === "merged" ? null : next.state === "closed" ? (quiet > CLOSED_LIMIT ? null : CLOSED_POLL)
			: Math.min(MAX_POLL, d.pollMs * (next.checks?.state === "pending" ? 1 : 2 ** Math.min(Math.floor(quiet / 5), 6)));
		store.savePull(row, out.watch, quiet, wait === null ? null : core.now() + wait);
		store.ok(row.tenant_id, id);
	} catch (err) {
		if (core.stopped) return;
		const { attempts } = store.state(row.tenant_id, id);
		const next = backoff(err, attempts, core.now());
		store.savePull(row, JSON.parse(row.watch), row.quiet, next);
		store.failed(row.tenant_id, id, errorText(err), next);
	}
}
