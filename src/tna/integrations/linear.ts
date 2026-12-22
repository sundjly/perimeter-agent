/** Linear GraphQL：需求同步用到的查询与变更。 */
import type { IssueSnapshot } from "./events.ts";
import { Remote, RemoteError } from "./http.ts";

const FIELDS = "id identifier title description url updatedAt state { type } labels(first: 50) { nodes { name } }";
const MAX_PAGES = 10;
const text = (v: unknown, max: number): string => (typeof v === "string" ? v.slice(0, max) : "");

export function readLinearIssue(raw: any, label: string, removed = false): IssueSnapshot {
	const names: string[] = (raw.labels?.nodes ?? raw.labels ?? []).map((l: any) => l?.name);
	const url = text(raw.url, 500);
	return {
		key: text(raw.id, 64), ref: text(raw.id, 64), label: text(raw.identifier, 64), ...(url ? { url } : {}), title: text(raw.title, 400), body: text(raw.description, 12_000),
		closed: removed || raw.state?.type === "completed" || raw.state?.type === "canceled", tagged: names.some((n) => n === label), updatedAt: Date.parse(raw.updatedAt) || 0,
	};
}

export class Linear {
	readonly #remote: Remote;
	readonly #team: string;
	#states: { id: string; name: string; type: string; position: number }[] | undefined;

	constructor(cfg: { apiUrl: string; token: string; team: string }, opts: { signal: AbortSignal; now: () => number }) {
		this.#team = cfg.team;
		// 个人 API key 原样放，OAuth 令牌要带 Bearer
		const authorization = cfg.token.startsWith("lin_api_") ? cfg.token : `Bearer ${cfg.token}`;
		this.#remote = new Remote({ name: "Linear", baseUrl: cfg.apiUrl, headers: () => ({ authorization }), ...opts });
	}

	async #query(query: string, variables: Record<string, unknown>): Promise<any> {
		const { body } = await this.#remote.request("POST", "", { body: { query, variables } });
		const error = body?.errors?.[0];
		if (error) {
			const code = text(error.extensions?.code, 40);
			if (code === "RATELIMITED") throw new RemoteError(429, "Linear 限流，稍后自动再试");
			throw new RemoteError(code === "ENTITY_NOT_FOUND" || /not found/i.test(text(error.message, 200)) ? 404 : 400, `Linear：请求被拒绝${code ? `（${code}）` : ""}`, { reason: code || undefined });
		}
		return body?.data;
	}

	async issues(label: string, since?: string): Promise<IssueSnapshot[]> {
		const out: IssueSnapshot[] = [];
		let after: string | undefined;
		for (let page = 0; page < MAX_PAGES; page++) {
			const filter = {
				team: { key: { eq: this.#team } }, labels: { some: { name: { eq: label } } },
				...(since ? { updatedAt: { gte: since } } : { state: { type: { nin: ["completed", "canceled"] } } }),
			};
			const data = await this.#query(`query($filter: IssueFilter, $after: String) { issues(filter: $filter, first: 50, after: $after, orderBy: updatedAt) { nodes { ${FIELDS} } pageInfo { hasNextPage endCursor } } }`, { filter, ...(after ? { after } : {}) });
			out.push(...(data?.issues?.nodes ?? []).map((n: any) => readLinearIssue(n, label)));
			if (!data?.issues?.pageInfo?.hasNextPage) break;
			after = data.issues.pageInfo.endCursor;
		}
		return out;
	}

	async findComment(issueId: string, marker: string): Promise<string | undefined> {
		const data = await this.#query("query($id: String!) { issue(id: $id) { comments(first: 100) { nodes { id body } } } }", { id: issueId });
		return (data?.issue?.comments?.nodes ?? []).find((c: any) => typeof c.body === "string" && c.body.includes(marker))?.id;
	}
	async createComment(issueId: string, body: string): Promise<string> {
		const data = await this.#query("mutation($input: CommentCreateInput!) { commentCreate(input: $input) { success comment { id } } }", { input: { issueId, body } });
		const id = data?.commentCreate?.comment?.id;
		if (typeof id !== "string") throw new RemoteError(0, "Linear 没有返回评论编号");
		return id;
	}
	async updateComment(id: string, body: string): Promise<void> {
		await this.#query("mutation($id: String!, $input: CommentUpdateInput!) { commentUpdate(id: $id, input: $input) { success } }", { id, input: { body } });
	}

	/** name 优先按名字找；没指定就取该类型里排在最前的一个 */
	async setState(issueId: string, type: string, name?: string): Promise<void> {
		if (!this.#states) {
			const data = await this.#query("query($team: String!) { workflowStates(filter: { team: { key: { eq: $team } } }, first: 100) { nodes { id name type position } } }", { team: this.#team });
			this.#states = data?.workflowStates?.nodes ?? [];
		}
		const states = [...this.#states!].sort((a, b) => a.position - b.position);
		const target = name === undefined ? states.find((s) => s.type === type) : states.find((s) => s.name === name);
		if (!target) {
			// 可能是刚在 Linear 里改过流程，下次重新取
			this.#states = undefined;
			throw new RemoteError(404, name === undefined ? "Linear 的团队流程里没有对应的状态" : `Linear 的团队流程里没有状态「${name}」`);
		}
		await this.#query("mutation($id: String!, $input: IssueUpdateInput!) { issueUpdate(id: $id, input: $input) { success } }", { id: issueId, input: { stateId: target.id } });
	}
}
