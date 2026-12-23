/** 本机假 GitHub（REST + 真的 git smart HTTP）与假 Linear。独立于应用实例存活，扮演「外部世界」。 */
import { execFileSync, spawn } from "node:child_process";
import { createServer, type IncomingMessage, type ServerResponse } from "node:http";
import type { AddressInfo } from "node:net";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { TnaError } from "../../src/tna/db.ts";
import type { Deliverer, DeliverInput, ReconcileResult } from "../../src/tna/orchestrator/ports.ts";

export const TOKEN = "ghp_secret-token-0123456789";
const env = { ...process.env, GIT_CONFIG_GLOBAL: "/dev/null", GIT_CONFIG_NOSYSTEM: "1", GIT_AUTHOR_NAME: "t", GIT_AUTHOR_EMAIL: "t@t", GIT_COMMITTER_NAME: "t", GIT_COMMITTER_EMAIL: "t@t" };
export const git = (dir: string, ...args: string[]): string => execFileSync("git", ["-C", dir, ...args], { encoding: "utf8", env, stdio: ["ignore", "pipe", "pipe"] }).trim();

export interface Seen { method: string; path: string; body: any; auth: string }
type Reply = { status: number; body?: unknown; headers?: Record<string, string> };

abstract class FakeHost {
	readonly seen: Seen[] = [];
	/** 返回值非空就用它代替正常应答 */
	intercept: ((s: Seen) => Reply | "drop" | undefined) | undefined;
	#server = createServer((req, res) => void this.#serve(req, res));
	url = "";

	async start(): Promise<this> {
		await new Promise<void>((r) => this.#server.listen(0, "127.0.0.1", r));
		this.url = `http://127.0.0.1:${(this.#server.address() as AddressInfo).port}`;
		return this;
	}
	async stop(): Promise<void> {
		this.#server.closeAllConnections();
		await new Promise<void>((r) => this.#server.close(() => r()));
	}
	count(method: string, path: RegExp): number {
		return this.seen.filter((s) => s.method === method && path.test(s.path)).length;
	}
	protected raw(_req: IncomingMessage, _res: ServerResponse): boolean {
		return false;
	}
	protected abstract handle(s: Seen, req: IncomingMessage): Reply;

	async #serve(req: IncomingMessage, res: ServerResponse): Promise<void> {
		if (this.raw(req, res)) return;
		const chunks: Buffer[] = [];
		for await (const c of req) chunks.push(c as Buffer);
		const text = Buffer.concat(chunks).toString();
		const s: Seen = { method: req.method!, path: req.url!, body: text ? JSON.parse(text) : undefined, auth: req.headers.authorization ?? "" };
		this.seen.push(s);
		const early = this.intercept?.(s);
		if (early === "drop") return void req.socket.destroy();
		let out = early ?? this.handle(s, req);
		// "after:" 用不上单独的机制：intercept 里自己调用 perform 再 drop
		const etag = out.status === 200 && s.method === "GET" ? `"${Buffer.from(JSON.stringify(out.body)).toString("base64url").slice(-40)}${JSON.stringify(out.body).length}"` : undefined;
		if (etag && req.headers["if-none-match"] === etag) out = { status: 304 };
		res.writeHead(out.status, { "content-type": "application/json", ...(etag ? { etag } : {}), ...out.headers });
		res.end(out.body === undefined ? "" : JSON.stringify(out.body));
	}
	perform(s: Seen): Reply {
		return this.handle(s, { headers: {} } as IncomingMessage);
	}
}

export class FakeGitHub extends FakeHost {
	readonly dir = mkdtempSync(join(tmpdir(), "tna-fake-gh-"));
	readonly bare = join(this.dir, "acme/web.git");
	pulls: any[] = [];
	issues = new Map<number, any>();
	comments = new Map<number, { issue: number; body: string }>();
	checks: { total_count: number; check_runs: any[] } = { total_count: 0, check_runs: [] };
	jobs: any[] = [];
	#ids = 100;
	/** 每次变动都往前走，issue 的 updated_at 用 */
	tickAt = Date.UTC(2026, 0, 1);

	constructor() {
		super();
		mkdirSync(join(this.dir, "acme"), { recursive: true });
	}
	/** 远端仓库从本机 source 克隆而来：有共同历史 */
	seed(source: string): void {
		execFileSync("git", ["clone", "--quiet", "--bare", source, this.bare], { env, stdio: "ignore" });
		git(this.bare, "config", "http.receivepack", "true");
		git(this.bare, "config", "uploadpack.allowAnySHA1InWant", "true");
	}
	override async stop(): Promise<void> {
		await super.stop();
		rmSync(this.dir, { recursive: true, force: true });
	}
	stamp(): string {
		return new Date(this.tickAt += 1000).toISOString();
	}
	head(branch: string): string | undefined {
		try {
			return git(this.bare, "rev-parse", "--verify", `refs/heads/${branch}`);
		} catch {
			return undefined;
		}
	}
	/** 在网页上点「合并」 */
	merge(number: number, by = "octocat"): any {
		const p = this.pulls.find((x) => x.number === number)!;
		const base = git(this.bare, "rev-parse", `refs/heads/${p.base.ref}`);
		const tree = git(this.bare, "merge-tree", "--write-tree", base, p.head.sha).split("\n")[0]!;
		const merged = git(this.bare, "commit-tree", tree, "-p", base, "-p", p.head.sha, "-m", `merge #${number}`);
		git(this.bare, "update-ref", `refs/heads/${p.base.ref}`, merged);
		return Object.assign(p, { state: "closed", merged: true, merged_at: this.stamp(), merged_by: { login: by }, merge_commit_sha: merged });
	}
	addIssue(over: Record<string, unknown> = {}): any {
		const number = ++this.#ids;
		const issue = { number, title: `需求 ${number}`, body: "正文", state: "open", labels: [{ name: "tna" }], html_url: `${this.url}/acme/web/issues/${number}`, updated_at: this.stamp(), ...over };
		this.issues.set(number, issue);
		return issue;
	}

	protected override raw(req: IncomingMessage, res: ServerResponse): boolean {
		if (!/^\/acme\/web\.git\//.test(req.url!)) return false;
		const auth = req.headers.authorization ?? "";
		this.seen.push({ method: req.method!, path: req.url!, body: undefined, auth });
		const early = this.intercept?.(this.seen.at(-1)!);
		if (early === "drop") return req.socket.destroy(), true;
		if (early || auth !== `Basic ${Buffer.from(`x-access-token:${TOKEN}`).toString("base64")}`) {
			res.writeHead(early ? early.status : 401, { "www-authenticate": "Basic" }).end();
			return true;
		}
		const url = new URL(req.url!, "http://x");
		const cgi = spawn("git", ["http-backend"], {
			env: {
				...env, GIT_PROJECT_ROOT: this.dir, GIT_HTTP_EXPORT_ALL: "1", REMOTE_USER: "x", PATH_INFO: url.pathname, QUERY_STRING: url.search.slice(1), REQUEST_METHOD: req.method!,
				CONTENT_TYPE: req.headers["content-type"] ?? "", ...(req.headers["content-encoding"] ? { HTTP_CONTENT_ENCODING: String(req.headers["content-encoding"]) } : {}), ...(req.headers["git-protocol"] ? { GIT_PROTOCOL: String(req.headers["git-protocol"]) } : {}),
			},
		});
		req.pipe(cgi.stdin);
		const out: Buffer[] = [];
		cgi.stdout.on("data", (c) => out.push(c));
		cgi.on("close", () => {
			const all = Buffer.concat(out);
			const at = all.indexOf("\r\n\r\n");
			const headers: Record<string, string> = {};
			for (const line of all.subarray(0, at).toString().split("\r\n")) headers[line.slice(0, line.indexOf(":"))] = line.slice(line.indexOf(":") + 1).trim();
			const status = Number(headers.Status?.split(" ")[0] ?? 200);
			delete headers.Status;
			res.writeHead(status, headers).end(all.subarray(at + 4));
		});
		return true;
	}

	protected handle(s: Seen): Reply {
		if (s.auth !== `Bearer ${TOKEN}`) return { status: 401, body: { message: "Bad credentials" } };
		const url = new URL(s.path, "http://x");
		const q = url.searchParams;
		const path = url.pathname.replace("/repos/acme/web", "");
		if (path === url.pathname) return { status: 404, body: {} };
		let m: RegExpExecArray | null;
		if (path === "") return { status: 200, body: { default_branch: "main" } };
		if (path === "/pulls" && s.method === "GET") return { status: 200, body: this.pulls.filter((p) => `acme:${p.head.ref}` === q.get("head")) };
		if (path === "/pulls") {
			const sha = this.head(s.body.head);
			if (!sha) return { status: 422, body: { errors: [{ code: "invalid", field: "head" }] } };
			if (this.pulls.some((p) => p.head.ref === s.body.head && p.state === "open")) return { status: 422, body: { errors: [{ code: "custom", message: "A pull request already exists" }] } };
			const number = ++this.#ids;
			const pull = { number, html_url: `https://github.test/acme/web/pull/${number}`, state: "open", merged: false, merged_at: null, title: s.body.title, body: s.body.body, head: { ref: s.body.head, sha }, base: { ref: s.body.base } };
			this.pulls.push(pull);
			return { status: 201, body: pull };
		}
		if (s.method === "PATCH" && (m = /^\/pulls\/(\d+)$/.exec(path))) {
			const pull = this.pulls.find((p) => p.number === Number(m![1]));
			return { status: 200, body: Object.assign(pull, { base: { ref: s.body.base } }) };
		}
		if ((m = /^\/pulls\/(\d+)$/.exec(path))) return { status: 200, body: this.pulls.find((p) => p.number === Number(m![1])) };
		if (/^\/commits\/\w+\/check-runs$/.test(path)) return { status: 200, body: this.checks };
		if (/^\/commits\/\w+\/status$/.test(path)) return { status: 200, body: { statuses: [] } };
		if (/^\/actions\/runs\/\d+\/jobs$/.test(path)) return { status: 200, body: { jobs: this.jobs } };
		if (path === "/issues") {
			const label = q.get("labels");
			const since = q.get("since");
			return { status: 200, body: [...this.issues.values()].filter((i) => i.labels.some((l: any) => l.name === label) && (q.get("state") === "all" || i.state === "open") && (!since || i.updated_at >= since)).sort((a, b) => (a.updated_at < b.updated_at ? -1 : 1)) };
		}
		if ((m = /^\/issues\/(\d+)\/comments$/.exec(path))) {
			const issue = Number(m[1]);
			if (s.method === "GET") return { status: 200, body: [...this.comments].filter(([, c]) => c.issue === issue).map(([id, c]) => ({ id, body: c.body })) };
			const id = ++this.#ids;
			this.comments.set(id, { issue, body: s.body.body });
			this.#bump(issue);
			return { status: 201, body: { id } };
		}
		if ((m = /^\/issues\/comments\/(\d+)$/.exec(path))) {
			const c = this.comments.get(Number(m[1]));
			if (!c) return { status: 404, body: {} };
			c.body = s.body.body;
			this.#bump(c.issue);
			return { status: 200, body: {} };
		}
		if ((m = /^\/issues\/(\d+)\/labels(?:\/(.+))?$/.exec(path))) {
			const issue = this.issues.get(Number(m[1]))!;
			if (s.method === "POST") issue.labels.push(...s.body.labels.map((name: string) => ({ name })));
			if (s.method === "DELETE") issue.labels = issue.labels.filter((l: any) => l.name !== decodeURIComponent(m![2]!));
			if (s.method !== "GET") this.#bump(issue.number);
			return { status: 200, body: issue.labels };
		}
		return { status: 404, body: {} };
	}
	#bump(issue: number): void {
		const i = this.issues.get(issue);
		if (i) i.updated_at = this.stamp();
	}
}

export class FakeLinear extends FakeHost {
	issues = new Map<string, any>();
	comments = new Map<string, { issueId: string; body: string }>();
	states = [{ id: "s1", name: "Todo", type: "unstarted", position: 1 }, { id: "s2", name: "In Progress", type: "started", position: 2 }, { id: "s3", name: "In Review", type: "started", position: 3 }, { id: "s4", name: "Done", type: "completed", position: 4 }, { id: "s5", name: "Canceled", type: "canceled", position: 5 }];
	#ids = 0;
	#at = Date.UTC(2026, 0, 1);

	add(over: Record<string, unknown> = {}): any {
		const n = ++this.#ids;
		const issue = { id: `lin-${n}`, identifier: `ENG-${n}`, title: `Linear 需求 ${n}`, description: "正文", url: `https://linear.test/ENG-${n}`, state: this.states[0], labels: { nodes: [{ name: "tna" }] }, updatedAt: this.stamp(), ...over };
		this.issues.set(issue.id, issue);
		return issue;
	}
	stamp(): string {
		return new Date(this.#at += 1000).toISOString();
	}
	protected handle(s: Seen): Reply {
		const { query, variables: v } = s.body;
		const ok = (data: unknown): Reply => ({ status: 200, body: { data } });
		if (s.auth !== "lin_api_0123456789") return { status: 401, body: { errors: [{ message: "auth" }] } };
		if (query.includes("issues(filter")) {
			const since = v.filter.updatedAt?.gte;
			return ok({ issues: { nodes: [...this.issues.values()].filter((i) => (since ? i.updatedAt >= since : !["completed", "canceled"].includes(i.state.type))), pageInfo: { hasNextPage: false } } });
		}
		if (query.includes("workflowStates")) return ok({ workflowStates: { nodes: this.states } });
		if (query.includes("comments(first")) return ok({ issue: { comments: { nodes: [...this.comments].filter(([, c]) => c.issueId === v.id).map(([id, c]) => ({ id, body: c.body })) } } });
		if (query.includes("commentCreate")) {
			const id = `c-${++this.#ids}`;
			this.comments.set(id, v.input);
			return ok({ commentCreate: { success: true, comment: { id } } });
		}
		if (query.includes("commentUpdate")) {
			this.comments.get(v.id)!.body = v.input.body;
			return ok({ commentUpdate: { success: true } });
		}
		if (query.includes("issueUpdate")) {
			Object.assign(this.issues.get(v.id), { state: this.states.find((x) => x.id === v.input.stateId), updatedAt: this.stamp() });
			return ok({ issueUpdate: { success: true } });
		}
		return { status: 400, body: { errors: [{ message: "unknown" }] } };
	}
}

/** 在真仓库里造提交的交付端：每个任务加一个文件，父提交是 main */
export class SourceDeliverer implements Deliverer {
	readonly dir = mkdtempSync(join(tmpdir(), "tna-source-"));

	constructor() {
		git(this.dir, "init", "--quiet", "-b", "main");
		writeFileSync(join(this.dir, "README"), "hi\n");
		git(this.dir, "add", "-A");
		git(this.dir, "commit", "--quiet", "-m", "init");
	}
	remove(): void {
		rmSync(this.dir, { recursive: true, force: true });
	}
	async deliver({ taskId, onto = "main" }: DeliverInput): Promise<string> {
		const branch = `refs/heads/tna/${taskId}`;
		const have = await this.#head(branch);
		if (have) return have;
		const tmp = join(this.dir, ".git", `index-${taskId}`);
		const run = (...args: string[]) => execFileSync("git", ["-C", this.dir, ...args], { encoding: "utf8", env: { ...env, GIT_INDEX_FILE: tmp } }).trim();
		const file = join(this.dir, ".git", `blob-${taskId}`);
		writeFileSync(file, taskId);
		run("read-tree", onto);
		run("update-index", "--add", "--cacheinfo", `100644,${run("hash-object", "-w", file)},${taskId}.txt`);
		const commit = run("commit-tree", run("write-tree"), "-p", onto, "-m", taskId);
		git(this.dir, "update-ref", branch, commit);
		return commit;
	}
	async #head(ref: string): Promise<string | undefined> {
		try {
			return git(this.dir, "rev-parse", "--verify", ref);
		} catch {
			return undefined;
		}
	}
	async reconcile({ taskId }: DeliverInput): Promise<ReconcileResult> {
		const head = await this.#head(`refs/heads/tna/${taskId}`);
		if (!head) throw new TnaError("unavailable", "没有分支");
		return { happened: true, result: head };
	}
}
