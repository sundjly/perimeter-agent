/** 成员、令牌、基线、规模复核、账单、审计、导出、出站 webhook、个人打断设置（docs/tna/http-api.md §12） */
import type { ServerResponse } from "node:http";
import { type TnaDb, TnaError } from "../db.ts";
import { calibratePoints, parseBaseline } from "../enterprise/baseline.ts";
import { billCsv } from "../enterprise/billing.ts";
import { exportTenant } from "../enterprise/export.ts";
import type { Enterprise } from "../enterprise/index.ts";
import { OUTBOUND_EVENTS } from "../enterprise/outbound.ts";
import { monthOf } from "../enterprise/sizing.ts";
import { type AccessToken, MAX_TOKEN_DAYS, SCOPES } from "../enterprise/tokens.ts";
import type { ProjectConfig, TenantConfig } from "../orchestrator/commands.ts";
import type { Ctx, Task } from "../types.ts";
import type { TnaAppPort } from "./app-port.ts";
import { notFound, Reply } from "./http.ts";
import { openApi } from "./openapi.ts";
import { route, type Idempotent, type Route } from "./router.ts";
import { ID, intText } from "./routes-common.ts";
import { arr, bool, int, invalid, obj, oneOf, opt, str } from "./schema.ts";
import { HIDDEN_ID } from "./views.ts";

const MONTH = str(7, 7);
const CLOCK = str(5, 5);
const NDJSON = "application/x-ndjson; charset=utf-8";
/** 一次最多导入 5000 条，CSV 约 1 MiB；留足余量 */
const IMPORT_BYTES = 4 * 1024 * 1024;

const attachment = (type: string, name: string) => ({ "content-type": type, "content-disposition": `attachment; filename="${name}"` });

/** 边生成边写，客户端慢就等，走了就停：整租户的数据不进内存 */
async function pump(res: ServerResponse, lines: Iterable<string>): Promise<void> {
	let gone = false;
	res.on("close", () => { gone = true; });
	res.on("error", () => { gone = true; });
	let batch = "";
	const flush = async () => {
		const ok = res.write(batch);
		batch = "";
		if (!ok && !gone) await new Promise<void>((resolve) => {
			const done = () => { res.off("drain", done); res.off("close", done); resolve(); };
			res.on("drain", done);
			res.on("close", done);
		});
		// 给别的请求让路
		else await new Promise((resolve) => setImmediate(resolve));
	};
	for (const line of lines) {
		if (gone) return;
		batch += line;
		if (batch.length > 64 * 1024) await flush();
	}
	if (!gone) res.end(batch);
}

export function enterpriseRoutes(app: TnaAppPort, db: TnaDb, ent: Enterprise, tenants: readonly TenantConfig[], now: () => number, log: (line: string) => void, allRoutes: () => readonly Route[], prefix: string): Route[] {
	const projectsOf = (ctx: Ctx): readonly ProjectConfig[] => tenants.find((t) => t.id === ctx.tenantId)?.projects ?? [];
	const requireAdmin = (ctx: Ctx): void => {
		if (!app.isAdmin(ctx)) throw new TnaError("forbidden", "只有管理员可以做这件事");
	};
	const governs = (ctx: Ctx, project: string): boolean => app.isAdmin(ctx) || app.isProjectOwner(ctx, project);
	const governed = (ctx: Ctx): readonly ProjectConfig[] => {
		const list = projectsOf(ctx).filter((p) => governs(ctx, p.id));
		if (list.length === 0 && !app.isAdmin(ctx)) throw new TnaError("forbidden", "只有项目负责人或管理员可以查看");
		return list;
	};
	/** 不归自己管的项目与不存在的项目回答一样 */
	const requireProject = (ctx: Ctx, project: string): string => {
		if (!governed(ctx).some((p) => p.id === project)) throw notFound();
		return project;
	};
	const known = (ctx: Ctx, projects: readonly string[] | undefined): string[] => {
		for (const id of projects ?? []) if (!projectsOf(ctx).some((p) => p.id === id)) invalid("projects", "含有不存在的项目");
		return [...new Set(projects ?? [])];
	};
	const ownToken = (ctx: Ctx, id: string): AccessToken => {
		const token = ent.tokens.get(ctx.tenantId, id);
		if (!token || (token.owner !== ctx.actor.id && !app.isAdmin(ctx))) throw notFound();
		return token;
	};
	/** 抽样范围：我负责的项目里已验收的需求 */
	const pool = (ctx: Ctx): Task[] => {
		const mine = new Set(projectsOf(ctx).filter((p) => app.isProjectOwner(ctx, p.id)).map((p) => p.id));
		return app.store.list(ctx, { states: ["accepted"] }).filter((t) => t.kind === "requirement" && mine.has(t.project));
	};
	const tally = (tokens: AccessToken[]) => tokens.map((t) => ({ ...t, active: t.revokedAt === undefined && t.expiresAt > now() }));

	const routes: Route[] = [
		route("GET", "/admin/members", {}, (r) => ({
			admins: tenants.find((t) => t.id === r.ctx.tenantId)?.admins ?? [],
			projects: governed(r.ctx).map((p) => ({ id: p.id, name: p.name, owners: p.owners, members: p.members, repos: p.repos.map((x) => x.id), maxAutonomy: p.maxAutonomy })),
			outbound: { enabled: ent.outbound.enabled, hosts: app.isAdmin(r.ctx) ? ent.outbound.hosts : [], events: OUTBOUND_EVENTS },
		})),

		// ───────── 访问令牌 ─────────
		route("GET", "/tokens", { query: { all: opt(oneOf(["1"])) } }, (r) => {
			if (r.query.all) requireAdmin(r.ctx);
			return { tokens: tally(ent.tokens.list(r.ctx.tenantId, r.query.all ? undefined : r.ctx.actor.id)), scopes: SCOPES };
		}),
		route("POST", "/tokens", { body: obj({ kind: oneOf(["personal", "service"]), name: str(60), scopes: arr(oneOf(SCOPES), 3), projects: opt(arr(ID, 100)), days: int(1, MAX_TOKEN_DAYS) }) }, (r) => {
			const { projects = [], ...input } = r.body;
			if (input.kind === "service") {
				requireAdmin(r.ctx);
				if (projects.length === 0) invalid("projects", "服务令牌必须限定项目");
			}
			if (projects.some((id) => !r.view.projectIds.has(id))) invalid("projects", "只能选你所在的项目");
			return ent.tokens.create(r.ctx, { ...input, projects: [...new Set(projects)] });
		}),
		route("POST", "/tokens/:id/revoke", {}, (r) => ({ token: ent.tokens.revoke(r.ctx, ownToken(r.ctx, r.params.id!).id) })),

		// ───────── 基线与规模 ─────────
		route("GET", "/baselines", { query: { project: opt(ID) } }, (r) => {
			const projects = r.query.project === undefined ? governed(r.ctx).map((p) => p.id) : [requireProject(r.ctx, r.query.project)];
			return {
				projects: projects.map((project) => {
					const versions = ent.baselines.list(r.ctx.tenantId, project);
					const current = ent.baselines.current(r.ctx.tenantId, project);
					const shown = current ?? versions[0];
					return {
						project, versions, current: current?.version ?? null,
						calibration: shown ? { version: shown.version, sizes: calibratePoints(ent.baselines.records(r.ctx.tenantId, project, shown.version)) } : null,
					};
				}),
			};
		}),
		route("POST", "/baselines", { body: obj({ project: ID, format: oneOf(["csv", "json"]), content: str(IMPORT_BYTES), note: opt(str(1000, 0)) }), maxBytes: IMPORT_BYTES }, (r) => {
			const project = requireProject(r.ctx, r.body.project);
			return { baseline: ent.baselines.import(r.ctx, project, parseBaseline(r.body.format, r.body.content), r.body.note) };
		}),
		route("POST", "/baselines/:project/:version/lock", {}, (r) => {
			const version = Number(r.params.version);
			if (!Number.isSafeInteger(version)) throw notFound();
			return { baseline: ent.baselines.lock(r.ctx, requireProject(r.ctx, r.params.project!), version) };
		}),
		route("GET", "/size-reviews", {}, (r) => ({
			items: ent.sizes.queue(r.ctx.tenantId, pool(r.ctx), now()).map(({ task, month, review }) => ({ task: r.view.summary(task), month, ...(review ? { review } : {}) })),
		})),
		route("POST", "/size-reviews/:taskId", { body: obj({ size: oneOf(["S", "M", "L"]), note: opt(str(1000, 0)) }) }, (r) => {
			const item = ent.sizes.queue(r.ctx.tenantId, pool(r.ctx), now()).find((i) => i.task.id === r.params.taskId);
			if (!item) throw notFound();
			return { review: ent.sizes.review(r.ctx, item.task, item.month, r.body.size, r.body.note) };
		}),

		// ───────── 账单 ─────────
		route("GET", "/billing", { query: { month: opt(MONTH), format: opt(oneOf(["csv", "json"])) } }, (r) => {
			requireAdmin(r.ctx);
			const month = r.query.month ?? monthOf(now());
			const bill = ent.bill(r.ctx.tenantId, month);
			// 管理员不一定是每个项目的成员：看不见的任务只留 id 和点数
			for (const line of [...bill.points.lines, ...bill.credits.lines]) if (!r.view.canRead(line.taskId)) line.title = HIDDEN_ID;
			if (r.query.format === undefined) return { bill, alerts: ent.alerts.list(r.ctx.tenantId, month), payment: "none" };
			const csv = r.query.format === "csv";
			const body = csv ? billCsv(bill) : `${JSON.stringify(bill, null, "\t")}\n`;
			return new Reply((res) => res.writeHead(200, attachment(csv ? "text/csv; charset=utf-8" : "application/json; charset=utf-8", `tna-bill-${month}.${r.query.format}`)).end(body));
		}),

		// ───────── 审计与导出 ─────────
		route("GET", "/admin/audit", { query: { before: opt(intText(1, Number.MAX_SAFE_INTEGER)), limit: opt(intText(1, 200)), action: opt(str(64)) } }, (r) => {
			requireAdmin(r.ctx);
			const { limit = 50, ...rest } = r.query;
			const entries = ent.audit.list(r.ctx.tenantId, { ...rest, limit: limit + 1 });
			return { entries: entries.slice(0, limit), more: entries.length > limit };
		}),
		route("GET", "/admin/audit/verify", {}, (r) => {
			requireAdmin(r.ctx);
			return ent.audit.verify(r.ctx.tenantId);
		}),
		// 用 POST：导出要留痕，也就要过来源与 CSRF 检查
		route("POST", "/admin/export", { body: obj({ blobs: opt(bool) }) }, (r) => {
			requireAdmin(r.ctx);
			const blobs = r.body.blobs ?? false;
			// 先留痕再开始传：传到一半断开也算导出过
			ent.audit.record(r.ctx, "tenant.exported", r.ctx.tenantId, { blobs });
			const lines = exportTenant({ db, tenants, audit: ent.audit, baselines: ent.baselines, sizes: ent.sizes, tokens: ent.tokens, outbound: ent.outbound }, r.ctx.tenantId, { blobs, by: r.ctx.actor });
			return new Reply((res) => {
				res.writeHead(200, attachment(NDJSON, `tna-export-${r.ctx.tenantId}-${new Date(now()).toISOString().slice(0, 10)}.ndjson`));
				void pump(res, lines).catch((err: unknown) => {
					// 少了末行，校验脚本会判为不完整
					log(`[tna-api] 导出中断 ${err instanceof Error ? err.name : typeof err}`);
					res.destroy();
				});
			});
		}),

		// ───────── 出站 webhook ─────────
		route("GET", "/admin/webhooks", {}, (r) => {
			requireAdmin(r.ctx);
			return { enabled: ent.outbound.enabled, hosts: ent.outbound.hosts, events: OUTBOUND_EVENTS, subscriptions: ent.outbound.list(r.ctx.tenantId) };
		}),
		route("POST", "/admin/webhooks", { body: obj({ url: str(2000), events: arr(oneOf(OUTBOUND_EVENTS), OUTBOUND_EVENTS.length), projects: opt(arr(ID, 100)) }) }, (r) => {
			requireAdmin(r.ctx);
			return ent.outbound.subscribe(r.ctx, { ...r.body, projects: known(r.ctx, r.body.projects) });
		}),
		route("POST", "/admin/webhooks/:id/disable", {}, (r) => {
			requireAdmin(r.ctx);
			return { subscription: ent.outbound.disable(r.ctx, r.params.id!) };
		}),
		route("GET", "/admin/deliveries", { query: { subscription: opt(ID), status: opt(oneOf(["pending", "delivered", "dead"])) } }, (r) => {
			requireAdmin(r.ctx);
			const { subscription, status } = r.query;
			return { deliveries: ent.outbound.deliveries(r.ctx.tenantId, { ...(subscription === undefined ? {} : { subscriptionId: subscription }), ...(status === undefined ? {} : { status }) }) };
		}),
		route("POST", "/admin/deliveries/:id/redeliver", {}, (r) => {
			requireAdmin(r.ctx);
			return { delivery: ent.outbound.redeliver(r.ctx, r.params.id!) };
		}),

		// ───────── 个人打断设置 ─────────
		route("GET", "/me/focus", {}, (r) => ({ focus: app.focus.get(r.ctx.tenantId, r.ctx.actor.id), adminLimit: app.interruptLimit })),
		route("POST", "/me/focus", { body: obj({ dailyLimit: opt(int(0, 1000)), quiet: opt(obj({ from: CLOCK, to: CLOCK })), digestAt: arr(CLOCK, 6), timeZone: str(64) }) }, (r) => ({
			focus: app.focus.set(r.ctx.tenantId, r.ctx.actor.id, r.body, app.interruptLimit), adminLimit: app.interruptLimit,
		})),

		route("GET", "/openapi.json", {}, () => openApi(allRoutes(), prefix)),
	];
	// 重试不能重复导入、重复建订阅；明文密钥不进幂等账本，重放时只给回没有密钥的那部分
	const keep: Idempotent = { keep: (out) => { const { secret: _secret, ...rest } = out as Record<string, unknown>; return rest; }, restore: (_, kept) => kept };
	for (const r of routes) if (r.method === "POST" && r.path !== "/admin/export") r.idem = keep;
	return routes;
}
