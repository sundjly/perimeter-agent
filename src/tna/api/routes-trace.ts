/** 链路追踪、运行观测与事件日志校验（docs/tna/http-api.md §10） */
import type { TnaDb } from "../db.ts";
import { type SpanRecord, traceIdOf } from "../trace/store.ts";
import { isFailure, settleLost, summarize, type TimelineSpan, toOtlp, waitsOf } from "../trace/timeline.ts";
import type { Task } from "../types.ts";
import type { TnaAppPort } from "./app-port.ts";
import { notFound } from "./http.ts";
import type { RequestStats } from "./request-stats.ts";
import { route, type ApiRequest, type Route } from "./router.ts";
import { ID, intText } from "./routes-common.ts";
import { readableChildren } from "./routes-tasks.ts";
import { bool, invalid, obj, oneOf, opt } from "./schema.ts";

const HOUR = 3_600_000;
const BUCKETS = 24;
/** 观测窗口内最多看这么多步，超出时如实告诉界面 */
const SCAN = 20_000;
const LISTED = 20;
/** 一次最多校验这么多任务：校验要重算每条事件的哈希 */
const VERIFY_LIMIT = 500;

export const THEMES = ["graphite", "ocean", "forest", "dusk", "amber", "rose"] as const;
const PREFERENCES = obj({ theme: oneOf(THEMES), mode: oneOf(["auto", "light", "dark"]), glass: bool, lang: opt(oneOf(["auto", "zh", "en"])), notify: opt(bool) });
export interface Preferences { theme: typeof THEMES[number]; mode: "auto" | "light" | "dark"; glass: boolean; lang?: "auto" | "zh" | "en"; notify?: boolean }

export function traceRoutes(app: TnaAppPort, db: TnaDb, stats: RequestStats, now: () => number): Route[] {
	db.migrate([{
		id: "api-prefs-1",
		sql: "CREATE TABLE tna_api_prefs (tenant_id TEXT NOT NULL, actor TEXT NOT NULL, data TEXT NOT NULL, PRIMARY KEY (tenant_id, actor)) STRICT;",
	}]);

	const visible = (r: ApiRequest<unknown, unknown>, project: string | undefined): Task[] => {
		if (project !== undefined && !r.view.projectIds.has(project)) throw notFound();
		return app.store.list(r.ctx, project === undefined ? {} : { project }).filter((t) => r.view.canRead(t.id));
	};

	const spansOf = (r: ApiRequest<unknown, unknown>, task: Task): { spans: TimelineSpan[]; dropped: number } => {
		const { spans, dropped } = app.trace.forTask(r.ctx.tenantId, task.id);
		const waits = waitsOf(traceIdOf(r.ctx.tenantId, task.relations.parent ?? task.id), task.id, r.view.publicEvents(app.store.events(r.ctx, task.id)), { parent: task.relations.children.length > 0 });
		// 出错信息里可能点到别的任务
		return { spans: r.view.scrubFor(task, settleLost([...waits, ...spans])), dropped };
	};

	return [
		route("GET", "/tasks/:id/trace", { query: { format: opt(oneOf(["otlp"])) } }, (r) => {
			const task = r.view.task(r.params.id!);
			const lanes = [task, ...readableChildren(r.view, task)].map((t) => ({ task: t, ...spansOf(r, t) }));
			const spans = lanes.flatMap((l) => l.spans).sort((a, b) => a.startedAt - b.startedAt);
			if (r.query.format === "otlp") return toOtlp(spans);
			return {
				now: now(), traceId: traceIdOf(r.ctx.tenantId, task.relations.parent ?? task.id),
				tasks: lanes.map((l) => ({
					id: l.task.id, title: l.task.title, state: l.task.state, events: l.task.version, dropped: l.dropped,
					chain: app.store.verifyChain(r.ctx, l.task.id),
				})),
				spans,
			};
		}),

		route("GET", "/observability", { query: { project: opt(ID), hours: opt(intText(1, 168)) } }, (r) => {
			const { project, hours = 24 } = r.query;
			const tasks = new Map(visible(r, project).map((t) => [t.id, t]));
			const at = now();
			const from = at - hours * HOUR;
			const scanned = app.trace.since(r.ctx.tenantId, from, SCAN);
			const spans = scanned.filter((s) => tasks.has(s.taskId));
			const brief = (s: SpanRecord) => {
				const task = tasks.get(s.taskId)!;
				return r.view.scrubFor(task, {
					id: s.id, kind: s.kind, name: s.name, status: s.status, startedAt: s.startedAt, task: { id: task.id, title: task.title },
					...(s.endedAt === undefined ? {} : { endedAt: s.endedAt }),
					...(typeof (s.attrs.error ?? s.attrs.reason) === "string" ? { detail: String(s.attrs.error ?? s.attrs.reason) } : {}),
				});
			};
			const states = [...tasks.values()];
			const queued = states.filter((t) => t.relations.children.length === 0 && (t.state === "ready" || t.state === "changes_requested"));
			return {
				now: at, from, truncated: scanned.length === SCAN,
				slots: app.slots(),
				queue: { waiting: queued.length, oldestSince: queued.length ? Math.min(...queued.map((t) => t.updatedAt)) : null },
				...summarize(spans, from, at, BUCKETS),
				running: spans.filter((s) => s.status === "running" && (s.kind === "run" || s.kind === "verify" || s.kind === "draft" || s.kind === "deliver")).slice(0, LISTED).map(brief),
				failures: spans.filter((s) => s.startedAt >= from && isFailure(s)).slice(0, LISTED).map(brief),
				// 接口耗时是全服务的，不分项目，也不含任何业务内容
				...(app.isAdmin(r.ctx) || r.caller.via === "token" ? { api: stats.snapshot() } : {}),
			};
		}),

		route("GET", "/observability/integrity", { query: { project: opt(ID) } }, (r) => {
			const all = visible(r, r.query.project);
			const tasks = all.slice(0, VERIFY_LIMIT);
			const broken = tasks.flatMap((t) => {
				const { ok, brokenAt } = app.store.verifyChain(r.ctx, t.id);
				return ok ? [] : [{ task: { id: t.id, title: t.title }, brokenAt }];
			});
			return { checked: tasks.length, total: all.length, events: tasks.reduce((n, t) => n + t.version, 0), broken, at: now() };
		}),

		route("GET", "/me/preferences", {}, (r) => {
			const row = db.get<{ data: string }>("SELECT data FROM tna_api_prefs WHERE tenant_id=? AND actor=?", r.ctx.tenantId, r.ctx.actor.id);
			return { preferences: row ? JSON.parse(row.data) as Preferences : null };
		}),
		route("POST", "/me/preferences", { body: PREFERENCES }, (r) => {
			if (r.ctx.actor.kind !== "human") invalid("", "只有人有界面偏好");
			db.run("INSERT INTO tna_api_prefs (tenant_id, actor, data) VALUES (?,?,?) ON CONFLICT (tenant_id, actor) DO UPDATE SET data=excluded.data",
				r.ctx.tenantId, r.ctx.actor.id, JSON.stringify(r.body));
			return { preferences: r.body };
		}),
	];
}
