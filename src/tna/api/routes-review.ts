/** 审阅体验用到的接口：活预览、接管时的工作区、方案稿、手机推送（docs/tna/http-api.md §5） */
import { randomBytes } from "node:crypto";
import type { IncomingMessage, ServerResponse } from "node:http";
import { type TnaDb, TnaError } from "../db.ts";
import { apartFrom, type LivePreviews } from "../evidence/live.ts";
import type { WorkspaceRef } from "../orchestrator/commands.ts";
import type { PushService } from "../push/service.ts";
import type { Ctx, OptionPreview, TaskEvent } from "../types.ts";
import type { TnaAppPort } from "./app-port.ts";
import { notFound, Reply } from "./http.ts";
import { type ApiRequest, route, type Route } from "./router.ts";
import { oneOf, obj, str } from "./schema.ts";

/** 装配时按部署情况给出；没给的能力在接口上如实说「没有」 */
export interface ReviewServices {
	workspace(ctx: Ctx, taskId: string): WorkspaceRef;
	workspacePath?(sessionRef: string): string | undefined;
	previews?: LivePreviews;
	push?: PushService;
}

export const SANDBOX_PREFIX = "/tna-sandbox/";
const TICKET_MS = 10 * 60_000;
const MAX_TICKETS = 500;
const MAX_IMAGE = 1024 * 1024;

/**
 * agent 写的 HTML 方案稿。iframe 带不了 Authorization 头，所以凭一次发放、限时、猜不到的地址取；
 * 响应自带 sandbox 与禁网络的 CSP：直接打开这个地址也跑不了脚本。
 */
export class SandboxPages {
	#pages = new Map<string, { tenantId: string; blob: string; until: number }>();
	#db: TnaDb;

	constructor(db: TnaDb) {
		this.#db = db;
	}

	issue(tenantId: string, blob: string): string {
		const now = Date.now();
		for (const [key, page] of this.#pages) if (page.until < now || this.#pages.size >= MAX_TICKETS) this.#pages.delete(key);
		const ticket = randomBytes(32).toString("base64url");
		this.#pages.set(ticket, { tenantId, blob, until: now + TICKET_MS });
		return SANDBOX_PREFIX + ticket;
	}

	serve(res: ServerResponse, path: string): void {
		const page = this.#pages.get(path.slice(SANDBOX_PREFIX.length));
		const blob = page && page.until > Date.now() ? this.#db.getBlob(page.tenantId, page.blob) : undefined;
		if (!blob) {
			res.writeHead(404, { "content-type": "text/plain; charset=utf-8" }).end("not found");
			return;
		}
		res.removeHeader("x-frame-options");
		res.writeHead(200, {
			"content-type": "text/html; charset=utf-8", "content-length": blob.bytes.length,
			"content-security-policy": "sandbox; default-src 'none'; style-src 'unsafe-inline'; img-src data:; font-src data:; form-action 'none'; base-uri 'none'; frame-ancestors 'self'",
		});
		res.end(blob.bytes);
	}
}

const FORWARDED = ["x-forwarded-for", "x-real-ip", "forwarded", "via"];
/** 浏览器和服务端在同一台机器上：路径才有意义，也才不算泄露 */
export function sameMachine(req: IncomingMessage): boolean {
	const from = req.socket.remoteAddress ?? "";
	return (from === "::1" || /^(::ffff:)?127\./.test(from)) && FORWARDED.every((h) => req.headers[h] === undefined);
}

const LEAVES_REVIEW = new Set<TaskEvent["body"]["type"]>(["task.accepted", "task.cancelled", "task.failed", "task.taken_over", "changes.requested", "rerun.requested", "upstream.changed"]);

export function reviewRoutes(app: TnaAppPort, db: TnaDb, services: ReviewServices | undefined, pages: SandboxPages): Route[] {
	const { previews, push } = services ?? {};
	// 离开待审阅，那份预览就不再代表任何东西
	if (previews) app.store.subscribe((e) => { if (LEAVES_REVIEW.has(e.body.type)) void previews.stop(e.tenantId, e.taskId); });

	const live = (r: ApiRequest<unknown, unknown>, id: string) => {
		const { state } = r.view.task(id);
		const available = state === "in_review" && !!previews && !!services && configured(r.ctx, id);
		return { available, sameMachine: r.caller.via !== "device" && sameMachine(r.req), ...(previews ? apartFrom(previews.status(r.ctx.tenantId, id), r.req.headers.host) : { state: "off" as const }) };
	};
	const configured = (ctx: Ctx, id: string): boolean => {
		try {
			return services!.workspace(ctx, id).config.preview !== undefined;
		} catch (err) {
			if (err instanceof TnaError) return false;
			throw err;
		}
	};
	const option = (r: ApiRequest<unknown, unknown>): OptionPreview => {
		const task = r.view.task(r.params.id!);
		const index = /^\d{1,2}$/.test(r.params.option!) ? Number(r.params.option) : -1;
		const preview = task.decisionRequests.find((d) => d.id === r.params.requestId)?.options[index]?.preview;
		if (!preview) throw notFound();
		return preview;
	};
	const pushing = (): PushService => push ?? (() => { throw new TnaError("not_found", "没有开启推送"); })();

	return [
		route("GET", "/tasks/:id/preview", {}, (r) => live(r, r.params.id!)),
		route("POST", "/tasks/:id/preview", {}, (r) => {
			const id = r.params.id!;
			const task = r.view.task(id);
			if (!previews || !services) throw new TnaError("unavailable", "这个部署没有开启活预览");
			const { submitted, repo, sessionRef, config } = services.workspace(r.ctx, id);
			if (task.state !== "in_review" || !submitted) throw new TnaError("invalid_transition", "只有待审阅的任务能开活预览");
			previews.start({ tenantId: r.ctx.tenantId, taskId: id, repo, sessionRef, config, ...submitted });
			return live(r, id);
		}),
		route("POST", "/tasks/:id/preview/stop", {}, async (r) => {
			const id = r.params.id!;
			r.view.task(id);
			services?.workspace(r.ctx, id);
			await previews?.stop(r.ctx.tenantId, id);
			return live(r, id);
		}),

		route("GET", "/tasks/:id/workspace", {}, (r) => {
			const task = r.view.task(r.params.id!);
			// demo 之外不给：生产部署里它是服务器上的路径，浏览器那头打不开
			if (r.caller.via !== "token" || !services?.workspacePath || !sameMachine(r.req)) return { available: false, reason: "remote" };
			if (task.ownership.executor !== `human:${r.ctx.actor.id}`) return { available: false, reason: "not_yours" };
			const path = services.workspacePath(services.workspace(r.ctx, task.id).sessionRef);
			return path ? { available: true, path } : { available: false, reason: "missing" };
		}),

		route("GET", "/tasks/:id/decisions/:requestId/options/:option", {}, (r) => {
			const preview = option(r);
			const blob = db.getBlob(r.ctx.tenantId, preview.blob);
			if (!blob) throw notFound();
			const type = preview.kind === "image" ? blob.mediaType : "text/plain; charset=utf-8";
			const body = blob.bytes.subarray(0, MAX_IMAGE);
			return new Reply((res) => {
				res.writeHead(200, { "content-type": type, "content-disposition": "attachment", "content-length": body.length });
				res.end(body);
			});
		}),
		route("POST", "/tasks/:id/decisions/:requestId/options/:option/open", {}, (r) => {
			const preview = option(r);
			if (preview.kind !== "html") throw new TnaError("invalid_input", "只有 HTML 方案稿需要打开");
			return { url: pages.issue(r.ctx.tenantId, preview.blob) };
		}),

		route("GET", "/push", {}, () => ({ enabled: push?.publicKey !== undefined, ...(push?.publicKey === undefined ? {} : { publicKey: push.publicKey }), native: push?.native ?? false })),
		route("POST", "/push/subscriptions", { body: obj({ endpoint: str(1024), keys: obj({ p256dh: str(200), auth: str(100) }), lang: oneOf(["zh", "en"]) }) }, (r) => {
			pushing().subscribe(r.ctx, r.body);
			return {};
		}),
		route("POST", "/push/unsubscribe", { body: obj({ endpoint: str(1024) }) }, (r) => {
			pushing().unsubscribe(r.ctx, r.body.endpoint);
			return {};
		}),
		route("POST", "/push/test", {}, async (r) => ({ devices: await pushing().test(r.ctx) })),
	];
}
