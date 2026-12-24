/**
 * 错过的结论追回来（PRD §7.6）。一条记忆被指出是错的，或一个已验收任务逃逸了缺陷：沿清单里的
 * 装载与引用记录、和从任务里学到的记忆，一路找下去，合成一条收件箱项让人逐个过。已验收的记录不改。
 */
import { TnaError } from "../db.ts";
import { hasAuthority } from "../memory/gate.ts";
import type { Ctx, InboxItem, MemoryEntry, Task, TaskState } from "../types.ts";
import { clip, type Core, isParent } from "./context.ts";
import { used } from "./rerun.ts";

/** 「学到的记忆 → 用过它的任务」最多传这么多层；没走完要说出来 */
export const RECALL_DEPTH = 4;

export type RecallCause = { kind: "memory"; memoryId: string } | { kind: "defect"; taskId: string };
export interface RecallResolution { action: "fine" | "fix" | "rerun"; by: string; at: number; fixTaskId?: string }
/** cited = 展开读过，或 agent 在报告里说用过；loaded = 内容进过上下文，没有用过的迹象 */
export interface RecallTask { taskId: string; strength: "cited" | "loaded"; depth: number; via: string[]; resolved?: RecallResolution }
export interface RecallLearned { memoryId: string; taskId: string; demoted: boolean }
export interface Recall {
	id: string;
	cause: RecallCause;
	/** false = 只是从今以后不适用：不追已验收的，也不动学到的记忆 */
	wrong: boolean;
	by: string;
	at: number;
	tasks: RecallTask[];
	learned: RecallLearned[];
	truncated: boolean;
}

export interface RecallView extends Omit<Recall, "tasks" | "learned"> {
	depthCap: number;
	/** 看得见时才有 */
	causeText?: string;
	causeStatus?: MemoryEntry["status"];
	tasks: (RecallTask & { title: string; project: string; state: TaskState; canAct: boolean; acceptedBy?: string; acceptedAt?: number })[];
	hiddenTasks: number;
	learned: (RecallLearned & { content: string; status: MemoryEntry["status"] })[];
	hiddenMemories: number;
	/** 逃逸缺陷的那个任务里人作过的决定，也值得复核 */
	decisions: { question: string; choice: string; by: string }[];
	/** 靠这些任务攒出来、仍然生效的自动验收授权。只有人能收回 */
	grants: { taskType: string; repo: string; taskIds: string[] }[];
}

export const RECALL_MIGRATION = {
	id: "orch-recall-1",
	sql: "CREATE TABLE tna_orch_recalls (tenant_id TEXT NOT NULL, id TEXT NOT NULL, cause TEXT NOT NULL, data TEXT NOT NULL, PRIMARY KEY (tenant_id, id), UNIQUE (tenant_id, cause)) STRICT;",
};

const causeKey = (c: RecallCause): string => (c.kind === "memory" ? `memory:${c.memoryId}` : `task:${c.taskId}`);

const rowsOf = (core: Core, tenantId: string): Recall[] =>
	core.settings.db.all<{ data: string }>("SELECT data FROM tna_orch_recalls WHERE tenant_id=? ORDER BY id", tenantId).map((r) => JSON.parse(r.data) as Recall);
const rowBy = (core: Core, tenantId: string, column: "id" | "cause", value: string): Recall | undefined => {
	const row = core.settings.db.get<{ data: string }>(`SELECT data FROM tna_orch_recalls WHERE tenant_id=? AND ${column}=?`, tenantId, value);
	return row && JSON.parse(row.data) as Recall;
};
const save = (core: Core, tenantId: string, r: Recall): void => {
	core.settings.db.run("INSERT INTO tna_orch_recalls (tenant_id, id, cause, data) VALUES (?,?,?,?) ON CONFLICT (tenant_id, id) DO UPDATE SET data=excluded.data",
		tenantId, r.id, causeKey(r.cause), JSON.stringify(r));
};

/** 这个任务里学到、任务之外还会用到的记忆 */
function learnedFrom(core: Core, tenantId: string, taskId: string, all: readonly MemoryEntry[]): MemoryEntry[] {
	const noted = new Set(core.settings.db.all<{ memory_id: string }>("SELECT memory_id FROM tna_orch_learned WHERE tenant_id=? AND task_id=?", tenantId, taskId).map((r) => r.memory_id));
	return all.filter((e) => e.layer !== "task" && e.layer !== "working" && (e.status === "active" || e.status === "proposed")
		&& (noted.has(e.id) || e.source.ref === `task:${taskId}` || e.source.ref.startsWith(`task:${taskId}#`) || e.source.ref.startsWith(`review:${taskId}#`)));
}

function walk(core: Core, tenantId: string, cause: RecallCause): Pick<Recall, "tasks" | "learned" | "truncated"> {
	const ctx = core.sys(tenantId);
	const all = core.memory.store.list(ctx);
	const seen = new Set<string>();
	const expanded = new Set<string>();
	const tasks = new Map<string, RecallTask>();
	const learned = new Map<string, RecallLearned>();
	let frontier: string[] = [];
	const next: string[] = [];
	/** 人亲口说的话不因为任务出错就降级，只列出来请人看一眼，也不顺着它往下追 */
	const expand = (taskId: string, into: string[]): void => {
		if (expanded.has(taskId)) return;
		expanded.add(taskId);
		for (const e of learnedFrom(core, tenantId, taskId, all)) {
			if (seen.has(e.id)) continue;
			seen.add(e.id);
			const inferred = e.source.kind !== "human_stated";
			learned.set(e.id, { memoryId: e.id, taskId, demoted: inferred && e.status === "active" });
			if (inferred) into.push(e.id);
		}
	};
	if (cause.kind === "memory") {
		seen.add(cause.memoryId);
		frontier = [cause.memoryId];
	} else {
		expand(cause.taskId, frontier);
	}
	let depth = 1;
	for (; frontier.length > 0 && depth <= RECALL_DEPTH; depth++) {
		next.length = 0;
		for (const memoryId of frontier) {
			for (const record of core.memory.store.manifestsWith(tenantId, memoryId)) {
				const taskId = record.task.id;
				if (cause.kind === "defect" && taskId === cause.taskId) continue;
				const task = core.store.find(ctx, taskId);
				if (!task || task.state === "cancelled" || isParent(task)) continue;
				const items = record.manifest.items.filter((i) => i.memoryId === memoryId);
				// 目录里只列了一行、没展开过，内容没进过上下文
				if (!items.some((i) => i.form !== "index" || used(i))) continue;
				const cited = items.some(used);
				const hit = tasks.get(taskId) ?? { taskId, strength: "loaded" as const, depth, via: [] };
				if (!hit.via.includes(memoryId)) hit.via.push(memoryId);
				if (cited) hit.strength = "cited";
				tasks.set(taskId, hit);
				if (cited) expand(taskId, next);
			}
		}
		frontier = [...next];
	}
	return { tasks: [...tasks.values()], learned: [...learned.values()], truncated: frontier.length > 0 };
}

const hasCorrection = (core: Core, tenantId: string, taskId: string, ids: readonly string[]): boolean =>
	core.state(tenantId, taskId).corrections?.some((c) => !c.late && ids.includes(c.memoryId)) === true;
/** 正在跑、看不出用过：运行结束时用过就自动重跑，不用人看 */
const watched = (core: Core, tenantId: string, taskId: string, ids: readonly string[]): boolean =>
	core.state(tenantId, taskId).corrections?.some((c) => c.late && ids.includes(c.memoryId)) === true;

/**
 * 建或并入这个起因的追回记录（同一起因只有一条）。须在事务内、重跑之后调用。
 * 没有要人看的东西时什么都不建，返回 undefined。
 */
export function openRecall(core: Core, ctx: Ctx, cause: RecallCause, wrong: boolean): Recall | undefined {
	const { tenantId } = ctx;
	const found = walk(core, tenantId, cause);
	const old = rowBy(core, tenantId, "cause", causeKey(cause));
	const now = core.now();
	const before = new Map(old?.tasks.map((t) => [t.taskId, t]));
	const deep = wrong || old?.wrong === true;
	const tasks = found.tasks.flatMap((t): RecallTask[] => {
		const task = core.store.get(core.sys(tenantId), t.taskId);
		if (!before.has(t.taskId) && watched(core, tenantId, t.taskId, t.via)) return [];
		const rerun = task.state !== "accepted" && hasCorrection(core, tenantId, t.taskId, t.via);
		const kept = before.get(t.taskId)?.resolved ?? (rerun ? { action: "rerun" as const, by: "orchestrator", at: now } : undefined);
		// 从今以后不适用：只把装过、没有自动重跑、还没验收的交给人看
		if (!deep && (task.state === "accepted" || t.depth > 1 || (rerun && !before.has(t.taskId)))) return [];
		return [{ ...t, ...(kept ? { resolved: kept } : {}) }];
	});
	for (const t of old?.tasks ?? []) if (!tasks.some((x) => x.taskId === t.taskId)) tasks.push(t);
	const learned = [...(old?.learned ?? [])];
	for (const l of deep ? found.learned : []) {
		if (learned.some((x) => x.memoryId === l.memoryId)) continue;
		if (l.demoted) core.memory.suspect(core.sys(tenantId), l.memoryId);
		learned.push(l);
	}
	if (tasks.every((t) => t.resolved) && learned.length === 0 && !old) return undefined;
	const recall: Recall = {
		id: old?.id ?? core.newId("rcl"), cause, wrong: deep, by: old?.by ?? ctx.actor.id, at: old?.at ?? now,
		tasks: tasks.sort((a, b) => (a.strength === b.strength ? a.depth - b.depth : a.strength === "cited" ? -1 : 1)), learned, truncated: found.truncated,
	};
	save(core, tenantId, recall);
	return recall;
}

const tryRead = <T>(read: () => T): T | undefined => {
	try {
		return read();
	} catch (err) {
		if (err instanceof TnaError && err.code === "not_found") return undefined;
		throw err;
	}
};

/** 记忆服务按人把关；令牌限定了项目时再按项目收一次 */
function visibleMemory(core: Core, ctx: Ctx, id: string): MemoryEntry | undefined {
	const e = tryRead(() => core.memory.get({ tenantId: ctx.tenantId, actor: ctx.actor }, id));
	if (!e) return undefined;
	const [kind, owner] = e.namespace.split(":");
	return (kind === "project" || kind === "procedural") && !core.visibleProjects(ctx).some((p) => p.id === owner) ? undefined : e;
}

function viewOf(core: Core, ctx: Ctx, r: Recall): RecallView | undefined {
	const tasks = r.tasks.flatMap((t) => {
		const task = tryRead(() => core.readable(ctx, t.taskId));
		return task ? [{
			...t, title: task.title, project: task.project, state: task.state, canAct: core.mayAct(ctx, task),
			...(task.acceptedBy ? { acceptedBy: task.acceptedBy.actor.id, ...(task.enteredAt.accepted === undefined ? {} : { acceptedAt: task.enteredAt.accepted }) } : {}),
		}] : [];
	});
	const learned = r.learned.flatMap((l) => {
		const e = visibleMemory(core, ctx, l.memoryId);
		return e ? [{ ...l, content: e.content, status: e.status }] : [];
	});
	const origin = r.cause.kind === "defect" ? tryRead(() => core.readable(ctx, (r.cause as { taskId: string }).taskId)) : undefined;
	const memory = r.cause.kind === "memory" ? visibleMemory(core, ctx, r.cause.memoryId) : undefined;
	if (ctx.actor.kind !== "human" || (tasks.length === 0 && learned.length === 0 && !origin && !memory)) return undefined;
	const suspects = new Set([...tasks.filter((t) => t.strength === "cited").map((t) => t.taskId), ...(origin ? [origin.id] : [])]);
	const sys = core.sys(ctx.tenantId);
	const active = core.autonomy.listGrants(sys).filter((g) => g.status === "active" && g.level === "L4");
	const grants = core.autonomy.listProposals(sys, "confirmed").flatMap((p) => {
		const taskIds = p.evidenceTaskIds.filter((id) => suspects.has(id));
		return p.kind === "auto_accept" && taskIds.length > 0 && active.some((g) => g.taskType === p.taskType && g.repo === p.repo) ? [{ taskType: p.taskType, repo: p.repo, taskIds }] : [];
	});
	const causeText = memory?.content ?? origin?.title;
	return {
		...r, depthCap: RECALL_DEPTH, ...(causeText === undefined ? {} : { causeText }), ...(memory ? { causeStatus: memory.status } : {}),
		tasks, hiddenTasks: r.tasks.length - tasks.length, learned, hiddenMemories: r.learned.length - learned.length, grants,
		decisions: (origin?.decisions ?? []).filter((d) => d.by.kind === "human").map((d) => ({ question: d.question, choice: d.choice, by: d.by.id })),
	};
}

export function recallView(core: Core, ctx: Ctx, id: string): RecallView {
	const r = core.tenant(ctx.tenantId) && rowBy(core, ctx.tenantId, "id", id);
	const view = r && viewOf(core, ctx, r);
	if (!view) throw new TnaError("not_found", "追回记录不存在");
	return view;
}

export const causeLabel = (c: RecallCause): string => (c.kind === "memory" ? `记忆 ${c.memoryId} 被指出是错的` : `任务 ${c.taskId} 逃逸了缺陷`);

/** 追回记录里还要这个人处理的东西；收件箱里每条记录至多一项 */
export function recallInbox(core: Core, ctx: Ctx): InboxItem[] {
	return rowsOf(core, ctx.tenantId).flatMap((r): InboxItem[] => {
		if (r.tasks.every((t) => t.resolved) && r.learned.length === 0) return [];
		const view = viewOf(core, ctx, r);
		if (!view) return [];
		const open = view.tasks.filter((t) => !t.resolved && (t.canAct || r.by === ctx.actor.id));
		const pending = view.learned.filter((l) => {
			const e = l.status === "proposed" && core.memory.store.get(ctx, l.memoryId);
			return e && hasAuthority(core.memory.authority, ctx.tenantId, ctx.actor, e.layer, e.namespace);
		});
		const first = open[0] ?? (pending.length > 0 ? view.tasks[0] : undefined);
		if (!first) return [];
		const cited = open.filter((t) => t.strength === "cited").length;
		const why = r.cause.kind === "defect" ? "一个任务逃逸了缺陷" : r.wrong ? "一条记忆被指出是错的" : "一条记忆不再适用";
		const ask = cited > 0 ? `${why}：${cited} 个任务的 agent 读过或说用过相关记忆，逐个过一下`
			: open.length > 0 ? `${why}：${open.length} 个任务装过相关记忆，看看要不要紧`
			: `${why}：${pending.length} 条从受影响任务里学到的记忆待复核`;
		return [{
			id: `recall:${r.id}`, category: cited > 0 ? "exception" : "notice", taskId: first.taskId, title: first.title, project: first.project,
			blocking: 0, score: cited > 0 ? 8 : 2, ask: clip(ask, 500), since: r.at, digestible: cited === 0, recall: r.id,
		}];
	});
}

/** 人对追回记录里一个任务的结论；记在那个任务自己的事件里，已验收的结果本身不动 */
export function resolveRecall(core: Core, ctx: Ctx, id: string, taskId: string, resolution: RecallResolution): void {
	const r = rowBy(core, ctx.tenantId, "id", id)!;
	const entry = r.tasks.find((t) => t.taskId === taskId)!;
	entry.resolved = resolution;
	save(core, ctx.tenantId, r);
	const choice = resolution.action === "fine" ? "仍然没问题" : resolution.action === "fix" ? `开修复任务 ${resolution.fixTaskId}` : "带着更正重跑";
	core.append(ctx.tenantId, ctx.actor, taskId, {
		type: "decision.recorded",
		decision: { id: core.newId("dec"), at: resolution.at, by: ctx.actor, question: `追回复核：${causeLabel(r.cause)}`, choice, rationale: "", alternatives: ["仍然没问题", "开修复任务"] },
	});
}
