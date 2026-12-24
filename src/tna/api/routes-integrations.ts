/** 集成状态与发布审批（docs/tna/http-api.md §8） */
import type { Connection } from "../integrations/service.ts";
import type { Ctx, Task } from "../types.ts";
import type { HookSink } from "./hooks.ts";
import { notFound } from "./http.ts";
import { route, type Route } from "./router.ts";
import { ID } from "./routes-common.ts";
import { bool, int, obj, str } from "./schema.ts";

export interface IntegrationsPort extends HookSink {
	connections(ctx: Ctx): Connection[];
	retry(ctx: Ctx, id: string): Promise<Connection>;
	confirmRelease(ctx: Ctx, taskId: string, input: { repo: string; attempt: number; commit: string; confirmed: number }): { task: Task; confirmed: number; required: number };
	recheckRelease(ctx: Ctx, taskId: string, repo: string): Task;
	resolveRelease(ctx: Ctx, taskId: string, input: { repo: string; released: boolean; note: string }): Task;
	abandonRelease(ctx: Ctx, taskId: string, repo: string, reason: string): Task;
}

const NOTE = str(1000);

export function integrationRoutes(port: IntegrationsPort | undefined): Route[] {
	const need = (): IntegrationsPort => {
		if (!port) throw notFound();
		return port;
	};
	return [
		route("GET", "/integrations", {}, (r) => ({ connections: port?.connections(r.ctx) ?? [] })),
		route("POST", "/integrations/:id/retry", {}, async (r) => ({ connection: await need().retry(r.ctx, r.params.id!) })),
		route("POST", "/tasks/:id/release/confirm", { body: obj({ repo: ID, attempt: int(1, 1_000_000), commit: str(64), confirmed: int(0, 1) }) }, (r) => {
			r.view.task(r.params.id!);
			const out = need().confirmRelease(r.ctx, r.params.id!, r.body);
			return { ...out, task: r.view.publicTask(out.task) };
		}),
		route("POST", "/tasks/:id/release/check", { body: obj({ repo: ID }) }, (r) => {
			r.view.task(r.params.id!);
			return { task: r.view.publicTask(need().recheckRelease(r.ctx, r.params.id!, r.body.repo)) };
		}),
		route("POST", "/tasks/:id/release/resolve", { body: obj({ repo: ID, released: bool, note: NOTE }) }, (r) => {
			r.view.task(r.params.id!);
			return { task: r.view.publicTask(need().resolveRelease(r.ctx, r.params.id!, r.body)) };
		}),
		route("POST", "/tasks/:id/release/abandon", { body: obj({ repo: ID, reason: NOTE }) }, (r) => {
			r.view.task(r.params.id!);
			return { task: r.view.publicTask(need().abandonRelease(r.ctx, r.params.id!, r.body.repo, r.body.reason)) };
		}),
	];
}
