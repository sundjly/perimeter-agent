/** 记忆与上下文清单（docs/tna/http-api.md §6）。读写一律经 MemoryService，外加按任务 / 项目可读性过滤 */
import { TnaError } from "../db.ts";
import { rankByWords } from "../memory/compiler.ts";
import { HIDDEN, isOwnSession } from "../memory/service.ts";
import { MEMORY_LAYERS, recordedActor, type ContextManifest, type MemoryEntry } from "../types.ts";
import type { TnaAppPort } from "./app-port.ts";
import { notFound } from "./http.ts";
import { route, type ApiRequest, type Idempotent, type Route } from "./router.ts";
import { ID } from "./routes-common.ts";
import { readableChildren } from "./routes-tasks.ts";
import { arr, bool, int, invalid, obj, oneOf, opt, str } from "./schema.ts";
import type { View } from "./views.ts";

const CONTENT = str(8 * 1024);
const STATUS = oneOf(["proposed", "active", "stale", "rejected"]);
const NAMES = arr(str(256), 32);
const WAS = oneOf(["wrong", "outdated"]);

function orHidden<T>(read: () => T): T | undefined {
	try {
		return read();
	} catch (err) {
		if (err instanceof TnaError && err.code === "not_found") return undefined;
		throw err;
	}
}

/** 父任务自己不执行：它清单里的记忆是哪些子任务引用的（记忆 id → 子任务标题） */
function citedByChildren(app: TnaAppPort, view: View, manifest: ContextManifest): Record<string, string[]> {
	const visible = new Set(manifest.items.filter((i) => i.content !== HIDDEN).map((i) => i.memoryId));
	const out: Record<string, string[]> = {};
	for (const child of readableChildren(view, view.task(manifest.taskId))) {
		const cited = new Set(child.manifests.flatMap((id) => app.memory.manifest(view.ctx, id).items.filter((i) => i.usage?.cited).map((i) => i.memoryId)));
		for (const id of cited) if (visible.has(id)) (out[id] ??= []).push(child.title);
	}
	return out;
}

/** 清单只能经由一个看得见的任务读取 */
function manifestOf(app: TnaAppPort, view: View, id: string): ContextManifest {
	const m = app.memory.manifest(view.ctx, id);
	if (!isOwnSession(m.taskId)) view.task(m.taskId);
	return {
		...m,
		items: m.items.map((item) => {
			// 运行期工作记忆属于本任务自己的这次运行，任务可读即可读
			if (item.namespace.startsWith("working:") || view.memoryVisible({ namespace: item.namespace } as MemoryEntry)) return item;
			const { usage: _usage, ...rest } = item;
			return { ...rest, content: HIDDEN, source: { kind: item.source.kind, ref: HIDDEN }, reason: HIDDEN };
		}),
		...(m.conflicts ? { conflicts: m.conflicts.filter((pair) => pair.every((id) => view.memoryVisible({ namespace: m.items.find((i) => i.memoryId === id)!.namespace } as MemoryEntry))) } : {}),
		// 看不见的条目连 id 都不给；总数仍在 excludedCounts 里
		excludedSample: m.excludedSample.filter((e) => orHidden(() => view.memory(e.memoryId)) !== undefined),
	};
}

/** 写入口的作用域检查：门控只决定「生效还是提议」，这里决定能不能往那里写 */
function requireNamespace(r: ApiRequest<unknown, unknown>, namespace: string): void {
	const colon = namespace.indexOf(":");
	const kind = namespace.slice(0, colon);
	const owner = namespace.slice(colon + 1);
	if ((kind === "project" || kind === "procedural") && !r.view.projectIds.has(owner)) throw notFound();
	if (kind === "task") r.view.task(owner);
	if (kind === "user" && (owner !== r.ctx.actor.id || r.ctx.actor.only !== undefined)) throw new TnaError("forbidden", "不能写入他人的个人记忆");
	if (kind === "working") invalid("namespace", "运行期记忆只由执行端写入");
}

/** 记忆写接口只记 id 与标志位：正文一旦进了账本，合规删除就删不干净 */
export const MEMORY_IDEM: Idempotent = {
	keep: (out) => Object.fromEntries(Object.entries(out as Record<string, unknown>).flatMap(([k, v]) =>
		k === "memory" ? [["memoryId", (v as MemoryEntry).id]] : typeof v === "string" || typeof v === "boolean" ? [[k, v]] : [])),
	restore: (r, kept) => {
		const { memoryId, ...rest } = kept as { memoryId?: string };
		return memoryId === undefined ? rest : { ...rest, memory: r.view.memoryView(r.view.memory(memoryId)) };
	},
};

export function memoryRoutes(app: TnaAppPort): Route[] {
	const views = (r: { view: View }, entries: MemoryEntry[]) => entries.filter((e) => r.view.memoryVisible(e)).map((e) => r.view.memoryView(e));

	const routes = [
		route("GET", "/memories", { query: { layer: opt(oneOf(MEMORY_LAYERS)), namespace: opt(str(256)), status: opt(STATUS), q: opt(str(200)) } }, (r) => {
			const { q, ...filter } = r.query;
			const all = app.memory.list(r.ctx, filter).filter((e) => r.view.memoryVisible(e));
			// 先按权限过滤再排：看不见的条目连词的稀有度都不该影响结果
			return { memories: views(r, q === undefined ? all : rankByWords(q, all).map((x) => x.entry)) };
		}),
		route("POST", "/memories", {
			body: obj({
				layer: oneOf(MEMORY_LAYERS), namespace: str(256), content: CONTENT, subject: opt(str(256)),
				tags: opt(NAMES), visibleTo: opt(NAMES), summary: opt(str(1024)), expiresAt: opt(int(0, Number.MAX_SAFE_INTEGER)),
			}),
		}, (r) => {
			requireNamespace(r, r.body.namespace);
			const actor = r.ctx.actor.id;
			const out = app.writeMemory(r.ctx, { ...r.body, source: { kind: "human_stated", ref: `api:${actor}`, author: actor, quote: r.body.content } });
			// 去重可能命中一条本人看不见的既有条目
			const entry = r.view.memory(out.memory.id);
			return { memory: r.view.memoryView(entry), ...(out.superseded === undefined ? {} : { superseded: out.superseded }) };
		}),
		// 给令牌背后的 agent 用：无论是谁的令牌都只能提议，确认前不当指令
		route("POST", "/memories/propose", { body: obj({ namespace: str(256), content: CONTENT, subject: opt(str(256)), reason: opt(str(1000, 0)) }) }, (r) => {
			const { namespace, reason, ...rest } = r.body;
			requireNamespace(r, namespace);
			const layer = MEMORY_LAYERS.find((l) => l === namespace.split(":")[0]) ?? invalid("namespace", "不合法");
			const actor = recordedActor(r.ctx.actor);
			const { entry } = app.memory.propose({ ...r.ctx, actor }, {
				...rest, namespace, layer, source: { kind: actor.onBehalfOf === undefined ? "human_stated" : "agent_inferred", ref: `api:${actor.id}`, author: r.ctx.actor.id, ...(reason ? { quote: reason } : {}) },
				...(actor.onBehalfOf === undefined ? {} : { onBehalfOf: actor.onBehalfOf }),
			});
			return { memory: r.view.memoryView(r.view.memory(entry.id)) };
		}),
		route("GET", "/memories/export", {}, (r) => {
			const out = app.memory.exportAll(r.ctx, { owner: r.ctx.actor.id });
			const entries = out.entries.filter((e) => r.view.memoryVisible(e));
			return { owner: out.owner, entries, history: Object.fromEntries(entries.map((e) => [e.id, out.history[e.id]!.filter((v) => r.view.memoryVisible(v))])) };
		}),
		route("GET", "/memories/notices", {}, (r) => ({ notices: app.memory.notices(r.ctx).filter((n) => orHidden(() => r.view.memory(n.memoryId)) !== undefined) })),
		route("GET", "/memories/review-queue", { query: { project: opt(ID) } }, (r) => {
			const { project } = r.query;
			if (project !== undefined && !r.view.projectIds.has(project)) throw notFound();
			// 不指定项目 = 本人负责的全部项目；一个都不负责就是空队列，而不是报错
			const projects = project === undefined ? [...r.view.projectIds].filter((id) => app.isProjectOwner(r.ctx, id)) : [project];
			return { items: projects.flatMap((id) => app.memory.reviewQueue(r.ctx, id)).filter((i) => r.view.memoryVisible(i.entry)).map((i) => ({ ...i, entry: r.view.memoryView(i.entry) })) };
		}),
		// 只给会话开始的钩子用；访问令牌用不了（不在 TOKEN_ROUTES 里）
		route("POST", "/memories/session", { body: obj({ commonDir: str(1024), origin: opt(str(1024)), session: str(128), run: str(600) }) }, (r) => app.sessionMemory(r.ctx, r.body)),
		route("GET", "/memories/:id/history", {}, (r) => {
			const { id } = r.view.memory(r.params.id!);
			return { versions: app.memory.history(r.ctx, id).filter((v) => r.view.memoryVisible(v)) };
		}),
		route("POST", "/memories/:id/confirm", {}, (r) => ({ memory: r.view.memoryView(app.confirmMemory(r.ctx, r.view.memory(r.params.id!).id).memory) })),
		route("POST", "/memories/:id/reject", {}, (r) => ({ memory: r.view.memoryView(app.memory.reject(r.ctx, r.view.memory(r.params.id!).id)) })),
		route("POST", "/memories/:id/correct", { body: obj({ content: CONTENT, manifestId: opt(ID), was: opt(WAS) }) }, (r) => {
			const { content, ...at } = r.body;
			const out = app.correctMemory(r.ctx, r.view.memory(r.params.id!).id, content, at);
			return { ...out, memory: r.view.memoryView(out.memory) };
		}),
		route("POST", "/memories/:id/stale", { body: obj({ replacementId: opt(ID), manifestId: opt(ID), was: opt(WAS) }) }, (r) => {
			const { id } = r.view.memory(r.params.id!);
			if (r.body.replacementId !== undefined) r.view.memory(r.body.replacementId);
			const { replacementId, ...at } = r.body;
			const out = app.staleMemory(r.ctx, id, replacementId, at);
			return { ...out, memory: r.view.memoryView(out.memory) };
		}),
		route("POST", "/memories/:id/recall", {}, (r) => app.recallMemory(r.ctx, r.view.memory(r.params.id!).id)),
		route("GET", "/recalls/:id", {}, (r) => app.recall(r.ctx, r.params.id!)),
		route("POST", "/recalls/:id", { body: obj({ taskId: ID, action: oneOf(["fine", "fix"]) }) }, (r) => app.actRecall(r.ctx, r.params.id!, r.body)),
		route("DELETE", "/memories/:id", {}, (r) => {
			// 合规删除：管理员可以删自己看不见的条目，由记忆服务把关
			if (!app.isAdmin(r.ctx)) r.view.memory(r.params.id!);
			app.memory.erase(r.ctx, r.params.id!);
			return {};
		}),

		route("GET", "/manifests/:id", {}, (r) => {
			const manifest = manifestOf(app, r.view, r.params.id!);
			const removed = app.memory.store.removals(r.ctx.tenantId, manifest.taskId).filter((id) => orHidden(() => r.view.memory(id)) !== undefined);
			return { manifest, removed, citedBy: isOwnSession(manifest.taskId) ? {} : citedByChildren(app, r.view, manifest) };
		}),
		route("POST", "/manifests/:id/remove", { body: obj({ memoryId: ID }) }, (r) => {
			manifestOf(app, r.view, r.params.id!);
			r.view.memory(r.body.memoryId);
			return app.removeFromManifest(r.ctx, r.params.id!, r.body.memoryId);
		}),
		route("POST", "/manifests/:id/pin", { body: obj({ memoryId: ID, on: bool }) }, (r) => {
			const manifest = manifestOf(app, r.view, r.params.id!);
			if (!manifest.items.some((i) => i.memoryId === r.body.memoryId)) throw notFound();
			const { id } = r.view.memory(r.body.memoryId);
			const taskType = isOwnSession(manifest.taskId) ? "session" : r.view.task(manifest.taskId).taskType;
			const entry = r.body.on ? app.memory.pin(r.ctx, id, taskType) : app.memory.unpin(r.ctx, id, taskType);
			return { memory: r.view.memoryView(entry) };
		}),
		route("GET", "/manifests/:id/open/:cite", {}, (r) => {
			manifestOf(app, r.view, r.params.id!);
			return { rendered: app.memory.expand(r.ctx, r.params.id!, r.params.cite!).rendered };
		}),
		route("GET", "/manifests/:id/why/:memoryId", {}, (r) => {
			manifestOf(app, r.view, r.params.id!);
			const memoryId = r.params.memoryId!;
			// 看不见与不存在必须得到同一个回答，由记忆服务给出那句话
			const visible = orHidden(() => r.view.memory(memoryId)) !== undefined;
			return app.memory.explain(r.ctx, r.params.id!, visible ? memoryId : "");
		}),
	];
	// 会话记忆返回的是正文，不进请求账本
	for (const r of routes) if (r.method !== "GET" && r.path !== "/memories/session") r.idem = MEMORY_IDEM;
	return routes;
}
