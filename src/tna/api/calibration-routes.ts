/**
 * 人的校准：被投放的本人看到的埋点要和真任务走同一套接口（PRD §8.5），所以包在任务接口外面。
 * 其他人访问同一个编号，仍由原来的处理器回答「不存在」。
 */
import { TnaError } from "../db.ts";
import type { Calibration } from "../orchestrator/calibration.ts";
import type { InboxItem, Task } from "../types.ts";
import { traceIdOf } from "../trace/store.ts";
import { notFound, Reply } from "./http.ts";
import type { ApiRequest, Route } from "./router.ts";
import { sameMachine } from "./routes-review.ts";

type Decision = { expectedVersion: number; inspected?: string[] };

const summaryOf = (t: Task) => ({
	id: t.id, kind: t.kind, taskType: t.taskType, project: t.project, title: t.title, state: t.state, ball: t.ball, createdAt: t.createdAt, updatedAt: t.updatedAt, version: t.version,
	risk: t.risk!.level, children: 0, blocking: 0, autonomy: t.contract!.autonomy, costUsd: t.usage.costUsd, delegator: t.ownership.delegator,
});

function download(name: string, text: string): Reply {
	const body = Buffer.from(text);
	return new Reply((res) => {
		res.writeHead(200, { "content-type": "text/plain; charset=utf-8", "content-disposition": `attachment; filename="${name}.txt"`, "content-length": body.length });
		res.end(body);
	});
}

export function withCalibration(routes: Route[], calibration: Calibration, now: () => number): Route[] {
	const decide = (r: ApiRequest, id: string, action: "accept" | "request_changes" | "reject") => {
		const { task, reveal } = calibration.decide(r.ctx, id, action, r.body as Decision);
		return { task, ...(action === "accept" ? { confirmed: 1, required: 1 } : {}), calibration: reveal };
	};
	const answer = (path: string, r: ApiRequest, id: string): unknown => {
		const task = calibration.task(r.ctx, id);
		switch (path) {
			case "GET /tasks/:id": return { task, summary: summaryOf(task), children: [] };
			case "GET /tasks/:id/events": return { events: [] };
			case "GET /tasks/:id/card": return calibration.card(r.ctx, id);
			case "GET /tasks/:id/trace": return { now: now(), traceId: traceIdOf(task.tenantId, id), tasks: [], spans: [] };
			case "GET /tasks/:id/artifacts/:artifactId": return download(r.params.artifactId!.replace(/[^A-Za-z0-9._-]/g, "_"), calibration.diff(r.ctx, id, r.params.artifactId!));
			case "POST /tasks/:id/accept": return decide(r, id, "accept");
			case "POST /tasks/:id/request-changes": return decide(r, id, "request_changes");
			case "POST /tasks/:id/reject": return decide(r, id, "reject");
			case "POST /tasks/:id/comments": return calibration.comment(r.ctx, id, r.body as Parameters<Calibration["comment"]>[2]);
			case "POST /attention": return {};
			// 与没配活预览的真任务答得一样，否则一看就露馅
			case "GET /tasks/:id/preview": return { available: false, sameMachine: r.caller.via !== "device" && sameMachine(r.req), state: "off" };
		}
		// 经 MCP 来的请求，外层总是 POST：看被调用的是哪个接口
		if (path.startsWith("GET ")) throw notFound();
		calibration.abandon(r.ctx, id);
		throw new TnaError("invalid_transition", "这是校准用的埋点任务，已经作废，不用处理");
	};

	return routes.map((route): Route => {
		const { path, method, handler } = route;
		if (path === "/inbox") {
			return { ...route, handler: (r) => {
				const plants = calibration.inboxItems(r.ctx);
				const inbox = handler(r) as { items: InboxItem[] };
				return plants.length ? { ...inbox, items: [...inbox.items, ...plants].sort((a, b) => b.score - a.score || a.since - b.since) } : inbox;
			} };
		}
		if (path === "/batch/accept") {
			return { ...route, handler: (r) => {
				const { items } = r.body as { items: (Decision & { taskId: string })[] };
				const mine = new Set(items.map((i) => i.taskId).filter((id) => calibration.owns(r.ctx, id)));
				if (mine.size === 0) return handler(r);
				const { results } = handler({ ...r, body: { items: items.filter((i) => !mine.has(i.taskId)) } }) as { results: unknown[] };
				return { results: [...results, ...items.filter((i) => mine.has(i.taskId)).map(({ taskId, ...input }) => {
					try {
						return { taskId, ok: true, calibration: calibration.decide(r.ctx, taskId, "accept", input).reveal };
					} catch (err) {
						if (!(err instanceof TnaError)) throw err;
						return { taskId, ok: false, error: { code: err.code, message: err.message } };
					}
				})] };
			} };
		}
		const inBody = path === "/attention" || path === "/messages";
		if (!inBody && !path.startsWith("/tasks/:id")) return route;
		return { ...route, handler: (r) => {
			const id = inBody ? (r.body as { taskId?: string }).taskId : r.params.id;
			return id !== undefined && calibration.owns(r.ctx, id) ? answer(`${method} ${path}`, r, id) : handler(r);
		} };
	});
}
