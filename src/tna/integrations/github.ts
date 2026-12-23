/** GitHub REST：交付、PR 状态、issue 同步用到的那几个接口。 */
import type { PullRequest } from "../types.ts";
import { type GitHubTarget } from "./config.ts";
import { Remote, RemoteError, type RemoteResponse } from "./http.ts";

export interface Watch { etag?: string; head?: string; etagChecks?: string; etagStatus?: string; runs?: Tally; statuses?: Tally }
interface Tally { total: number; passed: number; pending: number; failing: string[] }

const EMPTY: Tally = { total: 0, passed: 0, pending: 0, failing: [] };
const OK = new Set(["success", "neutral", "skipped"]);
const MAX_PAGES = 10;
const text = (v: unknown, max = 200): string => (typeof v === "string" ? v.slice(0, max) : "");

export type RawPull = Record<string, any>;
/** API 与 webhook 里的 pull_request 是同一个形状 */
export function readPull(repo: string, raw: RawPull): PullRequest {
	const at = Date.parse(raw.merged_at ?? "");
	const merged = raw.merged === true || Number.isFinite(at);
	const by = text(raw.merged_by?.login, 64);
	const base = text(raw.base?.ref, 255);
	return {
		repo, number: Number(raw.number), url: text(raw.html_url, 500), state: merged ? "merged" : raw.state === "closed" ? "closed" : "open", head: text(raw.head?.sha, 64),
		...(base.startsWith("tna/") ? { stackedOn: base } : {}),
		...(merged ? { ...(raw.merge_commit_sha ? { mergeCommit: text(raw.merge_commit_sha, 64) } : {}), ...(Number.isFinite(at) ? { mergedAt: at } : {}), ...(by ? { mergedBy: by } : {}) } : {}),
	};
}

function tallyRuns(runs: any[], total: number): Tally {
	const out: Tally = { total: Math.max(total, runs.length), passed: 0, pending: Math.max(0, total - runs.length), failing: [] };
	for (const r of runs) {
		if (r.status !== "completed") out.pending++;
		else if (OK.has(r.conclusion)) out.passed++;
		else out.failing.push(text(r.name, 100));
	}
	return out;
}
function tallyStatuses(statuses: any[]): Tally {
	const out: Tally = { total: statuses.length, passed: 0, pending: 0, failing: [] };
	for (const s of statuses) {
		if (s.state === "pending") out.pending++;
		else if (s.state === "success") out.passed++;
		else out.failing.push(text(s.context, 100));
	}
	return out;
}
export function checksOf(a: Tally = EMPTY, b: Tally = EMPTY): PullRequest["checks"] | undefined {
	const total = a.total + b.total;
	if (total === 0) return undefined;
	const failing = [...a.failing, ...b.failing];
	return { state: failing.length ? "failed" : a.pending + b.pending > 0 ? "pending" : "passed", total, passed: a.passed + b.passed, failing: failing.slice(0, 20) };
}

export class GitHub {
	readonly target: GitHubTarget;
	readonly #remote: Remote;
	readonly #path: string;

	constructor(target: GitHubTarget, opts: { signal: AbortSignal; now: () => number }) {
		this.target = target;
		this.#path = `/repos/${target.repo.split("/").map(encodeURIComponent).join("/")}`;
		this.#remote = new Remote({
			name: "GitHub", baseUrl: target.apiUrl.replace(/\/$/, ""), ...opts,
			headers: () => ({ authorization: `Bearer ${target.token}`, accept: "application/vnd.github+json", "x-github-api-version": "2022-11-28" }),
		});
	}

	async #get<T = any>(path: string, etag?: string): Promise<RemoteResponse<T>> {
		return this.#remote.request<T>("GET", `${this.#path}${path}`, { etag });
	}
	async #send<T = any>(method: string, path: string, body?: unknown, allow?: number[]): Promise<RemoteResponse<T>> {
		return this.#remote.request<T>(method, `${this.#path}${path}`, { body, ...(allow ? { allow } : {}) });
	}

	async defaultBranch(): Promise<string> {
		const name = text((await this.#get("")).body?.default_branch, 255);
		if (!name) throw new RemoteError(0, "GitHub 没有给出默认分支");
		return name;
	}

	// ───── PR ─────

	/** 同一分支可能有过几个 PR：先认还开着的，再认最近的 */
	async findPull(branch: string): Promise<RawPull | undefined> {
		const owner = this.target.repo.split("/")[0]!;
		const { body } = await this.#get<RawPull[]>(`/pulls?state=all&per_page=50&head=${encodeURIComponent(`${owner}:${branch}`)}`);
		// 分支名写错时 GitHub 会忽略 head 条件返回全部 PR，自己再核对一遍
		const mine = (Array.isArray(body) ? body : []).filter((p) => p.head?.ref === branch);
		return mine.find((p) => p.state === "open") ?? mine[0];
	}
	async createPull(input: { title: string; body: string; head: string; base: string }): Promise<RawPull> {
		return (await this.#send<RawPull>("POST", "/pulls", input)).body!;
	}

	async retarget(number: number, base: string): Promise<RawPull> {
		return (await this.#send<RawPull>("PATCH", `/pulls/${number}`, { base })).body!;
	}

	/** 只重取变了的部分；watch 里带着上次的 ETag，返回更新后的 watch。没变化时 pull 为空 */
	async refresh(repo: string, number: number, watch: Watch): Promise<{ pull?: PullRequest; checks: PullRequest["checks"] | undefined; watch: Watch }> {
		const next: Watch = { ...watch };
		const res = await this.#get<RawPull>(`/pulls/${number}`, watch.etag);
		let pull: PullRequest | undefined;
		if (res.body) {
			pull = readPull(repo, res.body);
			if (pull.head !== watch.head) {
				delete next.etagChecks;
				delete next.etagStatus;
				delete next.runs;
				delete next.statuses;
			}
			next.head = pull.head;
		}
		if (res.etag) next.etag = res.etag;
		const sha = encodeURIComponent(next.head ?? "");
		const [runs, status] = await Promise.all([
			this.#optional(`/commits/${sha}/check-runs?per_page=100`, next.etagChecks), this.#optional(`/commits/${sha}/status?per_page=100`, next.etagStatus),
		]);
		if (runs?.body) next.runs = tallyRuns(runs.body.check_runs ?? [], Number(runs.body.total_count) || 0);
		if (status?.body) next.statuses = tallyStatuses(status.body.statuses ?? []);
		if (runs?.etag) next.etagChecks = runs.etag;
		if (status?.etag) next.etagStatus = status.etag;
		return { ...(pull ? { pull } : {}), checks: checksOf(next.runs, next.statuses), watch: next };
	}
	/** 细粒度令牌可能没给 checks 权限：PR 状态照样要能看到 */
	async #optional(path: string, etag?: string): Promise<RemoteResponse | undefined> {
		try {
			return await this.#get(path, etag);
		} catch (err) {
			if (err instanceof RemoteError && (err.status === 403 || err.status === 404)) return undefined;
			throw err;
		}
	}

	// ───── CI ─────

	async failedJobs(runId: number): Promise<{ name: string; url: string }[]> {
		const { body } = await this.#get(`/actions/runs/${runId}/jobs?filter=latest&per_page=100`);
		return (body?.jobs ?? []).filter((j: any) => j.status === "completed" && !OK.has(j.conclusion)).map((j: any) => ({ name: text(j.name), url: text(j.html_url, 500) }));
	}
	async failedRuns(suiteId: number): Promise<{ name: string; url: string }[]> {
		const { body } = await this.#get(`/check-suites/${suiteId}/check-runs?filter=latest&per_page=100`);
		return (body?.check_runs ?? []).filter((j: any) => j.status === "completed" && !OK.has(j.conclusion)).map((j: any) => ({ name: text(j.name), url: text(j.html_url, 500) }));
	}

	// ───── issue ─────

	async issues(label: string, since?: string): Promise<any[]> {
		const out: any[] = [];
		for (let page = 1; page <= MAX_PAGES; page++) {
			const query = new URLSearchParams({ labels: label, state: since ? "all" : "open", sort: "updated", direction: "asc", per_page: "100", page: String(page), ...(since ? { since } : {}) });
			const { body } = await this.#get<any[]>(`/issues?${query}`);
			const rows = Array.isArray(body) ? body : [];
			out.push(...rows);
			if (rows.length < 100) break;
		}
		return out;
	}
	async findComment(issue: number, marker: string): Promise<string | undefined> {
		for (let page = 1; page <= MAX_PAGES; page++) {
			const { body } = await this.#get<any[]>(`/issues/${issue}/comments?per_page=100&page=${page}`);
			const rows = Array.isArray(body) ? body : [];
			const hit = rows.find((c) => typeof c.body === "string" && c.body.includes(marker));
			if (hit) return String(hit.id);
			if (rows.length < 100) break;
		}
		return undefined;
	}
	async createComment(issue: number, body: string): Promise<string> {
		return String((await this.#send("POST", `/issues/${issue}/comments`, { body })).body?.id);
	}
	async updateComment(id: string, body: string): Promise<void> {
		await this.#send("PATCH", `/issues/comments/${encodeURIComponent(id)}`, { body });
	}
	async labels(issue: number): Promise<string[]> {
		const { body } = await this.#get<any[]>(`/issues/${issue}/labels?per_page=100`);
		return (Array.isArray(body) ? body : []).map((l) => text(l.name));
	}
	async addLabel(issue: number, label: string): Promise<void> {
		await this.#send("POST", `/issues/${issue}/labels`, { labels: [label] });
	}
	async removeLabel(issue: number, label: string): Promise<void> {
		// 已经没有了也算成功
		await this.#send("DELETE", `/issues/${issue}/labels/${encodeURIComponent(label)}`, undefined, [404]);
	}
}
