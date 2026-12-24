/**
 * 规模复核（PRD §13.2）：每月从已验收需求里抽 5% 请项目负责人重估规模。
 * 抽哪些由任务 id 与月份的哈希决定：谁也挑不了，重启后也还是那几个。
 */
import { sha256, type TnaDb, TnaError } from "../db.ts";
import type { Ctx, RequirementSize, Task } from "../types.ts";
import type { AdminAudit } from "./audit.ts";

export const SAMPLE_RATE = 0.05;

/** UTC 月份，如 2026-12 */
export const monthOf = (at: number): string => new Date(at).toISOString().slice(0, 7);
export function monthRange(month: string): { from: number; to: number } {
	const m = /^(\d{4})-(0[1-9]|1[0-2])$/.exec(month);
	if (!m) throw new TnaError("invalid_input", "月份要写成 2026-01 这样");
	return { from: Date.UTC(Number(m[1]), Number(m[2]) - 1, 1), to: Date.UTC(Number(m[1]), Number(m[2]), 1) };
}

/** 一个项目一个月的样本：至少 1 个；人数再少也要有人看 */
export function sampleOf(tasks: readonly Task[], month: string): Task[] {
	const { from, to } = monthRange(month);
	const pool = tasks.filter((t) => t.kind === "requirement" && t.size && t.state === "accepted" && t.enteredAt.accepted! >= from && t.enteredAt.accepted! < to);
	const rank = (t: Task) => sha256(`size-review\0${month}\0${t.tenantId}\0${t.id}`);
	return pool.sort((a, b) => (rank(a) < rank(b) ? -1 : 1)).slice(0, Math.ceil(pool.length * SAMPLE_RATE));
}

export interface SizeReview { taskId: string; month: string; chosen: RequirementSize; reviewed: RequirementSize; by: string; at: number; note: string }

interface Row { task_id: string; month: string; chosen: RequirementSize; reviewed: RequirementSize; actor: string; at: number; note: string }

export class SizeReviews {
	readonly #db: TnaDb;
	readonly #audit: AdminAudit;

	constructor(db: TnaDb, audit: AdminAudit) {
		this.#db = db;
		this.#audit = audit;
		db.migrate([{
			id: "enterprise-sizes-1",
			sql: `CREATE TABLE IF NOT EXISTS tna_size_reviews (tenant_id TEXT NOT NULL, task_id TEXT NOT NULL, project TEXT NOT NULL, month TEXT NOT NULL, chosen TEXT NOT NULL, reviewed TEXT NOT NULL,
	actor TEXT NOT NULL, at INTEGER NOT NULL, note TEXT NOT NULL, PRIMARY KEY (tenant_id, task_id)) STRICT;`,
		}]);
	}

	#row(tenantId: string, taskId: string): SizeReview | undefined {
		const r = this.#db.get<Row>("SELECT * FROM tna_size_reviews WHERE tenant_id=? AND task_id=?", tenantId, taskId);
		return r && { taskId: r.task_id, month: r.month, chosen: r.chosen, reviewed: r.reviewed, by: r.actor, at: r.at, note: r.note };
	}

	/** 只抽已经过完的月份：当月还在进新需求，样本会变 */
	queue(tenantId: string, tasks: readonly Task[], now: number, months = 3): { task: Task; month: string; review?: SizeReview }[] {
		const out: { task: Task; month: string; review?: SizeReview }[] = [];
		const at = new Date(now);
		for (let back = 1; back <= months; back++) {
			const month = monthOf(Date.UTC(at.getUTCFullYear(), at.getUTCMonth() - back, 1));
			for (const project of new Set(tasks.map((t) => t.project))) {
				for (const task of sampleOf(tasks.filter((t) => t.project === project), month)) {
					const review = this.#row(tenantId, task.id);
					out.push({ task, month, ...(review ? { review } : {}) });
				}
			}
		}
		return out;
	}

	/** 复核不改原来的点数，只记差异：改了会让已经出的账单和指标跟着变 */
	review(ctx: Ctx, task: Task, month: string, reviewed: RequirementSize, note = ""): SizeReview {
		return this.#db.tx(() => {
			if (this.#row(ctx.tenantId, task.id)) throw new TnaError("conflict", "这个需求已经复核过");
			this.#db.run("INSERT INTO tna_size_reviews (tenant_id, task_id, project, month, chosen, reviewed, actor, at, note) VALUES (?,?,?,?,?,?,?,?,?)",
				ctx.tenantId, task.id, task.project, month, task.size!, reviewed, ctx.actor.id, this.#db.clock.now(), note);
			this.#audit.record(ctx, "size.reviewed", task.id, { month, chosen: task.size, reviewed });
			return this.#row(ctx.tenantId, task.id)!;
		});
	}

	outcome(tenantId: string, visible: ReadonlySet<string>, from: number, to: number): { reviewed: number; changed: number } {
		const rows = this.#db.all<Row>("SELECT * FROM tna_size_reviews WHERE tenant_id=? AND at BETWEEN ? AND ?", tenantId, from, to).filter((r) => visible.has(r.task_id));
		return { reviewed: rows.length, changed: rows.filter((r) => r.reviewed !== r.chosen).length };
	}

	all(tenantId: string): SizeReview[] {
		return this.#db.all<{ task_id: string }>("SELECT task_id FROM tna_size_reviews WHERE tenant_id=? ORDER BY at, task_id", tenantId).map((r) => this.#row(tenantId, r.task_id)!);
	}
}
