/**
 * 任务记忆的自动写入（PRD §7.3 写回、M-6）：把事件日志里的决定、失败过的尝试、进展提炼成 task 层条目。
 * 新会话、长任务续跑靠它接上，而不是靠重放整段历史，所以总量必须有上限。
 */
import { hashOf, TnaError } from "../db.ts";
import { estimateTokens } from "../memory/compiler.ts";
import type { MemoryInput } from "../memory/gate.ts";
import type { MemoryEntry, Task, TaskEvent } from "../types.ts";
import { clip, type Core } from "./context.ts";

/** 最近这么多条决定逐条保留，更早的并成汇总 */
export const RECENT_DECISIONS = 12;
const DIGEST_TOKENS = 380;
/** 汇总里总是带上的块数；再早的仍在库里，按相关度装载 */
const DIGEST_PINNED = 4;
const MAX_FAILURES = 8;
const MAX_NOTES = 12;
const PROGRESS_CHECKPOINTS = 6;

export interface DerivedMemory {
	/** 任务内唯一，同一件事更新时不变 */
	key: string;
	content: string;
	pinned: boolean;
	/** 人的决定注明是谁；其余是系统整理的资料 */
	human?: { author: string; quote: string };
	ref: string;
}

interface Decided { key: string; line: string; short: string; author: string; quote: string }

const flat = (s: string): string => s.replace(/\s+/g, " ").trim();
const failureKey = (s: string): string => flat(s).toLowerCase().replace(/\d+/g, "#").slice(0, 200);

/** 人作过的决定与修改意见，按时间先后；同一个问题只留最后一次的答复。delegated = 连代人作的决定也算 */
function decisionsOf(task: Task, events: readonly TaskEvent[], delegated = false): Decided[] {
	const skip = new Set(task.decisionRequests.filter((r) => r.kind === "step_approval" || r.kind === "budget").map((r) => r.id));
	const out = new Map<string, Decided & { at: number }>();
	for (const d of task.decisions) {
		if ((d.by.kind !== "human" && !(delegated && d.by.onBehalfOf !== undefined)) || skip.has(d.requestId ?? "")) continue;
		const question = flat(d.question);
		const why = d.rationale ? `（${clip(flat(d.rationale), 160)}）` : "";
		out.delete(question);
		out.set(question, {
			key: `decision:${d.id}`, at: d.at, author: d.by.id, quote: clip(flat(d.rationale || d.choice), 500),
			line: `决定：${clip(question, 200)} → ${clip(flat(d.choice), 160)}${why}`,
			short: `${clip(question, 48)} → ${clip(flat(d.choice), 48)}`,
		});
	}
	for (const e of events) {
		if (e.body.type !== "changes.requested" || e.actor.kind !== "human") continue;
		const text = flat(e.body.summary);
		const comments = e.body.commentIds.flatMap((id) => task.comments.find((c) => c.id === id && c.status !== "withdrawn")?.text ?? []).map(flat);
		out.set(`changes:${e.seq}`, { key: `changes:${e.seq}`, at: e.at, author: e.actor.id, quote: clip(text, 500), line: `审阅意见：${[clip(text, 400), ...comments.map((c) => clip(c, 400))].join("；")}`, short: `审阅意见：${clip(text, 80)}` });
	}
	return [...out.values()].sort((a, b) => a.at - b.at || (a.key < b.key ? -1 : 1));
}

function failuresOf(events: readonly TaskEvent[]): { key: string; text: string; times: number }[] {
	const seen = new Map<string, { key: string; text: string; times: number }>();
	for (const e of events) {
		const reason = e.body.type === "self_check.failed" || e.body.type === "task.failed" ? e.body.reason : undefined;
		if (!reason) continue;
		const key = failureKey(reason);
		const times = (seen.get(key)?.times ?? 0) + 1;
		seen.delete(key);
		seen.set(key, { key, text: clip(flat(reason), 300), times });
	}
	return [...seen.values()].slice(-MAX_FAILURES);
}

/** 仍然有效的人的指示，最后说的在后。人从任务记忆里删掉或改过的不算 */
export function standingInstructions(core: Core, task: Task): { line: string; quote: string; changes: boolean }[] {
	const ctx = core.sys(task.tenantId);
	const dropped = new Set(core.settings.db.all<{ key: string; memory_id: string }>("SELECT key, memory_id FROM tna_task_memory WHERE tenant_id=? AND task_id=? AND memory_id IS NOT NULL AND folded=0", task.tenantId, task.id)
		.filter((r) => core.memory.store.get(ctx, r.memory_id)?.status !== "active").map((r) => r.key));
	return decisionsOf(task, core.store.events(ctx, task.id), true).filter((d) => !dropped.has(d.key)).map((d) => ({ line: d.line, quote: d.quote, changes: d.key.startsWith("changes:") }));
}

/** 汇总按先后切块：块一旦写满就不再变，之后只有最后一块会更新 */
function digest(older: readonly Decided[]): string[] {
	const chunks: string[][] = [[]];
	let used = 0;
	for (const d of older) {
		const cost = estimateTokens(d.short) + 2;
		if (used + cost > DIGEST_TOKENS && chunks.at(-1)!.length > 0) {
			chunks.push([]);
			used = 0;
		}
		chunks.at(-1)!.push(d.short);
		used += cost;
	}
	return chunks.filter((c) => c.length > 0).map((c) => `较早的决定：${c.join("；")}`);
}

/** 纯函数：同一份任务与事件恒得同一组条目。dropped 是人已经删掉或改过的，不再生成 */
export function deriveTaskMemory(task: Task, events: readonly TaskEvent[], notes: readonly Pick<MemoryEntry, "id" | "content">[] = [], dropped: ReadonlySet<string> = new Set()): DerivedMemory[] {
	const ref = `task:${task.id}`;
	const decisions = decisionsOf(task, events).filter((d) => !dropped.has(d.key));
	const recent = decisions.slice(-RECENT_DECISIONS);
	const chunks = digest(decisions.slice(0, -RECENT_DECISIONS));
	const out: DerivedMemory[] = chunks.map((content, i) => ({ key: `digest:${i + 1}`, content, pinned: i >= chunks.length - DIGEST_PINNED, ref: `${ref}#digest` }));
	for (const d of recent) out.push({ key: d.key, content: d.line, pinned: true, human: { author: d.author, quote: d.quote }, ref: `${ref}#${d.key}` });

	const failures = failuresOf(events);
	if (failures.length) {
		out.push({
			key: "failures", pinned: true, ref: `${ref}#failures`,
			content: `已经试过、没有通过的做法（不要原样再来一次）：${failures.map((f) => `${f.text}${f.times > 1 ? `（${f.times} 次）` : ""}`).join("；")}`,
		});
	}
	// 最近一次的总结提示词里另有一段，这里只补更早的
	const steps = task.checkpoints.slice(-PROGRESS_CHECKPOINTS - 1, -1);
	if (steps.length) out.push({ key: "progress", pinned: false, ref: `${ref}#progress`, content: `此前各轮的进展：${steps.map((c) => clip(flat(c.summary), 160)).join("；")}` });
	for (const n of notes.slice(-MAX_NOTES)) out.push({ key: `note:${n.id}`, content: clip(n.content, 600), pinned: false, ref: `${ref}#note` });
	return out;
}

const SCHEMA = `
CREATE TABLE tna_task_memory (tenant_id TEXT NOT NULL, task_id TEXT NOT NULL, key TEXT NOT NULL, hash TEXT NOT NULL, memory_id TEXT, folded INTEGER NOT NULL DEFAULT 0, PRIMARY KEY (tenant_id, task_id, key)) STRICT;
`;
export const TASK_MEMORY_MIGRATION = { id: "orch-task-memory-1", sql: SCHEMA };

interface Row extends Record<string, unknown> { key: string; hash: string; memory_id: string | null; folded: number }

/** 编译上下文之前调用：把该任务的记忆补到最新。重复调用不产生新版本 */
export function syncTaskMemory(core: Core, task: Task, runId: string): void {
	const { tenantId, id } = task;
	const ctx = core.sys(tenantId);
	const { db } = core.settings;
	const rows = new Map(db.all<Row>("SELECT key, hash, memory_id, folded FROM tna_task_memory WHERE tenant_id=? AND task_id=?", tenantId, id).map((r) => [r.key, r]));
	// 人删掉、作废或改写过的条目不能从事件里又长出来
	const dropped = new Set([...rows.values()].filter((r) => r.memory_id !== null && !r.folded && core.memory.store.get(ctx, r.memory_id)?.status !== "active").map((r) => r.key));

	const events = core.store.events(ctx, id);
	const runs = [...new Set(events.flatMap((e) => (e.body.type === "run.started" ? [e.body.runId] : [])))].filter((r) => r !== runId).slice(-20);
	const notes = runs.flatMap((r) => core.memory.store.list(ctx, { namespace: `working:${r}`, status: "active" }))
		.filter((e) => e.source.kind === "agent_inferred").sort((a, b) => a.createdAt - b.createdAt);
	const derived = deriveTaskMemory(task, events, notes, dropped);
	const keep = new Set(derived.map((d) => d.key));

	core.tx(() => {
		for (const d of derived) {
			const hash = hashOf({ content: d.content, pinned: d.pinned });
			const row = rows.get(d.key);
			if (dropped.has(d.key) || row?.hash === hash) continue;
			const memoryId = record(core, task, d);
			db.run("INSERT INTO tna_task_memory (tenant_id, task_id, key, hash, memory_id, folded) VALUES (?,?,?,?,?,0) ON CONFLICT (tenant_id, task_id, key) DO UPDATE SET hash=excluded.hash, memory_id=excluded.memory_id, folded=0",
				tenantId, id, d.key, hash, memoryId ?? null);
		}
		for (const row of rows.values()) {
			if (keep.has(row.key) || row.folded || dropped.has(row.key)) continue;
			if (row.memory_id) core.memory.retire(ctx, row.memory_id);
			db.run("UPDATE tna_task_memory SET folded=1, hash='' WHERE tenant_id=? AND task_id=? AND key=?", tenantId, id, row.key);
		}
		recordPlan(core, task, runId);
	});
}

const put = (core: Core, task: Task, input: Omit<MemoryInput, "onBehalfOf"> & { pinnedFor?: string[] }): string | undefined => {
	try {
		return core.memory.record(core.sys(task.tenantId), { ...input, onBehalfOf: task.ownership.delegator }).id;
	} catch (err) {
		// 失败原因里可能带着凭据：门控拒绝的就不记，不能连累运行
		if (err instanceof TnaError && err.code === "gate_rejected") return undefined;
		throw err;
	}
};

const record = (core: Core, task: Task, d: DerivedMemory): string | undefined => put(core, task, {
	namespace: `task:${task.id}`, layer: "task", content: d.content, subject: d.key,
	source: d.human ? { kind: "human_stated", ref: d.ref, author: d.human.author, quote: d.human.quote } : { kind: "agent_inferred", ref: d.ref, author: "orchestrator" },
	...(d.pinned ? { pinnedFor: [task.taskType] } : {}),
});

/** 工作记忆：本次运行开始时手里的计划，只对这次运行有意义 */
function recordPlan(core: Core, task: Task, runId: string): void {
	if (task.plan.length === 0 || task.runs === 0) return;
	const steps = task.plan.map((p) => `${p.status === "done" ? "[x]" : "[ ]"} ${clip(flat(p.text), 120)}`).join("；");
	put(core, task, {
		namespace: `working:${runId}`, layer: "working", subject: "plan", content: `开始本轮时的计划：${clip(steps, 1500)}`,
		source: { kind: "agent_inferred", ref: `task:${task.id}#plan`, author: "orchestrator" },
	});
}
