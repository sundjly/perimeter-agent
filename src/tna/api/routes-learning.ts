/** 冷启动导入、契约模板、技能、路由策略、审阅沉淀与校准（docs/tna/http-api.md §11） */
import { TnaError } from "../db.ts";
import type { Learning } from "../orchestrator/learning.ts";
import type { TemplateBody } from "../orchestrator/templates.ts";
import type { MemoryEntry } from "../types.ts";
import type { TnaAppPort } from "./app-port.ts";
import { notFound } from "./http.ts";
import { type ApiRequest, type Idempotent, route, type Route } from "./router.ts";
import { AUTONOMY, EXECUTOR, ID } from "./routes-common.ts";
import { MEMORY_IDEM } from "./routes-memory.ts";
import { arr, bool, int, num, obj, oneOf, opt, type Schema, str } from "./schema.ts";

const CONTENT = str(8 * 1024);
const TEXT = str(4000);
const NAME = str(200);

const TEMPLATE: Schema<TemplateBody> = obj({
	name: NAME,
	criteria: arr(obj({ text: str(500), check: oneOf(["machine", "human"]), checkId: opt(ID), repo: opt(ID) }), 50),
	constraints: arr(str(500), 50),
	budget: opt(obj({ timeMin: num(0, 1e6), costUsd: num(0, 1e6), interrupts: int(0, 1000) })),
	autonomy: opt(oneOf(AUTONOMY)),
	subtasks: arr(obj({ key: str(64), goal: str(500), repo: ID, criteria: arr(int(0, 49), 50), dependsOn: arr(str(64), 50), executor: opt(EXECUTOR) }), 20),
	autoConfirm: opt(obj({ sources: arr(str(80), 20), dailyLimit: int(1, 100) })),
});

/** 约定文档与历史需求一次能传这么多 */
const IMPORT_BODY = 2 * 1024 * 1024;
const WEIGHT = opt(num(0, 5));
const CHANGE = obj({
	tokenBudget: opt(int(1, 1_000_000)), minScore: opt(num(0, 100)), recencyHalfLifeDays: opt(num(0, 100_000)), fullFormMaxTokens: opt(int(1, 1_000_000)), usagePenalty: opt(num(0, 100)),
	weights: opt(obj({ structure: WEIGHT, keyword: WEIGHT, vector: WEIGHT, recency: WEIGHT, pinned: WEIGHT })),
});
const expiry: Schema<number | null | undefined> = (v, p) => (v === undefined || v === null ? v : int(0, Number.MAX_SAFE_INTEGER)(v, p));

/** 结果里没有记忆正文的写接口：整份记下 */
const PLAIN_IDEM: Idempotent = { keep: (out) => out, restore: (_, kept) => kept };

export function learningRoutes(app: TnaAppPort, learning: Learning): Route[] {
	const { templates, skills, policies, calibration } = learning;
	const pid = (r: ApiRequest<unknown, unknown>): string => {
		const id = r.params.id!;
		if (!r.view.projectIds.has(id)) throw notFound();
		return id;
	};
	const views = (r: ApiRequest<unknown, unknown>, entries: MemoryEntry[]) => entries.filter((e) => r.view.memoryVisible(e)).map((e) => r.view.memoryView(e));
	/** 技能里带正文：账本只记编号，重放时按编号重取 */
	const SKILL_IDEM: Idempotent = {
		keep: (out) => {
			const { skill, ...rest } = out as { skill?: { id: string; project: string } };
			return { ...rest, ...(skill ? { skill: { id: skill.id, project: skill.project } } : {}) };
		},
		restore: (r, kept) => {
			const { skill, ...rest } = kept as { skill?: { id: string; project: string } };
			if (!skill) return rest;
			const found = skills.list(r.ctx, skill.project).find((s) => s.id === skill.id);
			if (!found) throw notFound();
			return { ...rest, skill: found };
		},
	};
	const scope = (project: string | undefined): string => project ?? "*";
	const PROJECT = opt(ID);

	const routes = [
		// ── 冷启动导入 ──
		route("GET", "/projects/:id/import", {}, (r) => {
			const out = learning.imports(r.ctx, pid(r));
			return { imports: out.imports, pending: views(r, out.pending), vanished: views(r, out.vanished) };
		}),
		route("POST", "/projects/:id/import/repos", { body: obj({ repos: opt(arr(ID, 100)) }) }, async (r) => ({ imports: await learning.importRepos(r.ctx, pid(r), r.body.repos) })),
		route("POST", "/projects/:id/import/documents", { body: obj({ files: arr(obj({ path: str(512), text: str(256 * 1024) }), 50) }) }, (r) => ({ imports: [learning.importDocuments(r.ctx, pid(r), r.body.files)] })),
		route("POST", "/projects/:id/import/requirements", { body: obj({ file: str(200), format: oneOf(["csv", "json"]), text: str(1024 * 1024) }) }, (r) => ({ imports: [learning.importRequirements(r.ctx, pid(r), r.body)] })),

		// ── 记忆的批量处理与治理 ──
		route("POST", "/memories/batch", { body: obj({ items: arr(obj({ id: ID, action: oneOf(["confirm", "reject", "stale", "keep"]), content: opt(CONTENT) }), 200) }) }, (r) => {
			const visible = r.body.items.filter((i) => {
				try {
					return r.view.memory(i.id) !== undefined;
				} catch (err) {
					if (err instanceof TnaError && err.code === "not_found") return false;
					throw err;
				}
			});
			const { done, failed } = learning.batch(r.ctx, visible);
			const seen = new Set(visible.map((i) => i.id));
			return { done, failed: [...failed, ...r.body.items.filter((i) => !seen.has(i.id)).map((i) => ({ id: i.id, code: "not_found", message: "记忆不存在" }))] };
		}),
		route("POST", "/memories/:id/amend", { body: obj({ visibleTo: opt(arr(str(256), 32)), tags: opt(arr(str(256), 32)), expiresAt: expiry }) }, (r) => ({
			memory: r.view.memoryView(app.memory.amend(r.ctx, r.view.memory(r.params.id!).id, r.body)),
		})),
		route("POST", "/memories/notices/:id/resolve", { body: obj({ keep: opt(oneOf(["new", "old", "both"])), scope: opt(str(500)) }) }, (r) => {
			if (r.body.keep !== undefined) return learning.resolveConflict(r.ctx, r.params.id!, r.body.keep, r.body.scope);
			app.memory.closeNotice(r.ctx, r.params.id!);
			return { rerun: false };
		}),
		route("POST", "/tasks/:id/comments/:commentId/remember", { body: obj({ content: opt(CONTENT) }) }, (r) => {
			r.view.task(r.params.id!);
			const out = learning.rememberComment(r.ctx, r.params.id!, r.params.commentId!, r.body.content);
			return { memory: r.view.memoryView(r.view.memory(out.memory.id)), rerun: out.rerun };
		}),

		// ── 契约模板 ──
		route("GET", "/projects/:id/templates", {}, (r) => {
			const out = templates.list(r.ctx, pid(r));
			return { ...out, proposals: out.proposals.map((p) => ({ ...p, evidenceTaskIds: p.evidenceTaskIds.filter((id) => r.view.canRead(id)) })) };
		}),
		route("POST", "/projects/:id/templates/:taskType", { body: TEMPLATE }, (r) => ({ template: templates.save(r.ctx, pid(r), r.params.taskType!, r.body) })),
		route("POST", "/projects/:id/templates/:taskType/status", { body: obj({ active: bool }) }, (r) => ({ template: templates.setStatus(r.ctx, pid(r), r.params.taskType!, r.body.active) })),
		route("DELETE", "/projects/:id/templates/:taskType", {}, (r) => templates.remove(r.ctx, pid(r), r.params.taskType!)),
		route("POST", "/tasks/:id/template", { body: obj({ name: opt(NAME) }) }, (r) => {
			r.view.task(r.params.id!);
			return templates.saveFromTask(r.ctx, r.params.id!, r.body.name);
		}),
		route("POST", "/template-proposals/:id/confirm", { body: obj({ body: opt(TEMPLATE) }) }, (r) => ({ template: templates.resolveProposal(r.ctx, r.params.id!, true, r.body.body) })),
		route("POST", "/template-proposals/:id/dismiss", {}, (r) => {
			templates.resolveProposal(r.ctx, r.params.id!, false);
			return {};
		}),

		// ── 技能 ──
		route("GET", "/projects/:id/skills", {}, (r) => ({
			skills: skills.list(r.ctx, pid(r)).map((s) => ({ ...s, versions: s.versions.map((v) => ({ ...v, evidenceTaskIds: v.evidenceTaskIds.filter((id) => r.view.canRead(id)) })) })),
		})),
		route("POST", "/skills/:id/revise", { body: obj({ content: CONTENT }) }, (r) => ({ skill: skills.revise(r.ctx, r.params.id!, r.body.content) })),
		route("POST", "/skills/:id/evaluate", {}, (r) => ({ evaluation: skills.evaluate(r.ctx, r.params.id!) })),
		route("POST", "/skills/:id/publish", { body: obj({ acknowledged: opt(bool) }) }, (r) => skills.publish(r.ctx, r.params.id!, r.body.acknowledged ?? false)),
		route("POST", "/skills/:id/rollback", { body: obj({ version: opt(int(1, 1_000_000)) }) }, (r) => skills.rollback(r.ctx, r.params.id!, r.body.version)),
		route("POST", "/skills/:id/retire", {}, (r) => skills.retire(r.ctx, r.params.id!)),

		// ── 路由策略 ──
		route("GET", "/routing-policy", { query: { project: PROJECT } }, (r) => policies.get(r.ctx, scope(r.query.project))),
		route("POST", "/routing-policy/compare", { body: obj({ project: PROJECT, change: CHANGE }) }, (r) => {
			const out = policies.compare(r.ctx, scope(r.body.project), r.body.change);
			return { ...out, examples: out.examples.filter((e) => r.view.canRead(e.taskId)) };
		}),
		route("POST", "/routing-policy/activate", { body: obj({ project: PROJECT, change: CHANGE, note: TEXT }) }, (r) => ({ version: policies.activate(r.ctx, scope(r.body.project), r.body.change, r.body.note) })),
		route("POST", "/routing-policy/rollback", { body: obj({ project: PROJECT, note: TEXT }) }, (r) => ({ version: policies.rollback(r.ctx, scope(r.body.project), r.body.note) })),

		// ── 校准 ──
		route("GET", "/calibration", {}, (r) => calibration.mine(r.ctx)),
		route("GET", "/projects/:id/calibration", {}, (r) => ({ settings: calibration.settings(r.ctx, pid(r)), verifier: calibration.verifierRuns(r.ctx, pid(r)) })),
		route("POST", "/projects/:id/calibration", { body: obj({ everyDays: int(0, 365), verifier: bool, humans: bool }) }, (r) => ({ settings: calibration.configure(r.ctx, pid(r), r.body) })),
		route("POST", "/projects/:id/calibration/start", { body: obj({ verifier: bool, humans: bool }) }, (r) => ({ started: calibration.start(r.ctx, pid(r), r.body) })),
	];
	for (const r of routes) {
		if (r.method === "GET") continue;
		if (r.path.includes("/import/")) r.maxBytes = IMPORT_BODY;
		if (r.path.startsWith("/skills/")) r.idem = SKILL_IDEM;
		else if (r.path === "/memories/batch") r.idem = PLAIN_IDEM;
		else if (r.path.endsWith("/amend") || r.path.endsWith("/remember")) r.idem = MEMORY_IDEM;
	}
	return routes;
}
