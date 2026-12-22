/** 记忆质量的两个度量（PRD §11、M-3）：人把已入库的话又说了多少遍，纠正过的内容有没有再错 */
import type { TnaDb } from "../db.ts";
import type { MemoryEntry } from "../types.ts";
import { tokenize } from "./compiler.ts";

export interface RepeatedExplanations {
	/** 时间段内重复解释的次数 */
	count: number;
	/** 涉及多少条记忆、多少人 */
	memories: number;
	people: number;
}

/** 人又一次说出已经入库的内容。from、to 都含在内 */
export function repeatedExplanations(db: TnaDb, tenantId: string, from: number, to: number): RepeatedExplanations {
	const row = db.get<{ count: number; memories: number; people: number }>(
		"SELECT COUNT(*) AS count, COUNT(DISTINCT memory_id) AS memories, COUNT(DISTINCT actor) AS people FROM memory_restatements WHERE tenant_id=? AND at>=? AND at<=?",
		tenantId, from, to)!;
	return { count: row.count, memories: row.memories, people: row.people };
}

export interface RecurrenceRate {
	/** 时间段内被纠正过的内容（沿取代链算同一条） */
	corrected: number;
	/** 其中纠正之后又被纠正，或人不得不再说一遍的 */
	recurred: number;
	/** corrected 为 0 时是 null */
	rate: number | null;
}

/** 纠正后同类错误复发率：取时间段内第一次纠正作起点，看此后到 to 为止有没有再犯 */
export function recurrenceRate(db: TnaDb, tenantId: string, from: number, to: number): RecurrenceRate {
	const roots = db.all<{ root: string; first: number; seq: number }>(
		"SELECT root, MIN(at) AS first, MIN(seq) AS seq FROM memory_corrections WHERE tenant_id=? AND at>=? AND at<=? GROUP BY root", tenantId, from, to);
	let recurred = 0;
	for (const { root, first, seq } of roots) {
		const again = db.get("SELECT 1 AS ok FROM memory_corrections WHERE tenant_id=? AND root=? AND seq>? AND at<=? LIMIT 1", tenantId, root, seq, to)
			?? db.get(
				`SELECT 1 AS ok FROM memory_restatements WHERE tenant_id=? AND at>? AND at<=?
				 AND memory_id IN (SELECT memory_id FROM memory_corrections WHERE tenant_id=? AND root=?) LIMIT 1`, tenantId, first, to, tenantId, root);
		if (again) recurred++;
	}
	return { corrected: roots.length, recurred, rate: roots.length === 0 ? null : recurred / roots.length };
}

const COVERED = 0.8;
/** 词太少的条目几乎什么话都能「覆盖」 */
const MIN_TOKENS = 4;
const MAX_SENTENCES = 200;

/** 一段话里重说了哪些已入库的记忆：某一句（或相邻两句）覆盖了条目八成以上的词 */
export function restatedIn(text: string, entries: readonly Pick<MemoryEntry, "id" | "content">[]): string[] {
	const sentences = text.split(/[。！？!?;；\n]+/).map((s) => s.trim()).filter(Boolean).slice(0, MAX_SENTENCES).map((s) => tokenize(s));
	if (sentences.length === 0) return [];
	return entries.filter((e) => {
		const wanted = [...tokenize(e.content)];
		if (wanted.length < MIN_TOKENS) return false;
		return sentences.some((s, i) => wanted.filter((t) => s.has(t) || sentences[i + 1]?.has(t)).length / wanted.length >= COVERED
			&& wanted.some((t) => s.has(t)));
	}).map((e) => e.id);
}
