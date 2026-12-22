/** 历史需求 → 常见验收标准与项目术语（PRD §5.3）。只做字面统计，出现过几次、出自哪几条都写在来源里 */
import { sha256, TnaError } from "../db.ts";
import { tokenize } from "./compiler.ts";
import { cleanText } from "./gate.ts";
import type { MemoryInput } from "./gate.ts";

export interface PastRequirement { title: string; description: string; criteria: string[] }

export const MAX_ROWS = 2000;
const MAX_CRITERIA_OUT = 40;
const MAX_TERMS_OUT = 40;

const FIELDS: Record<keyof PastRequirement, readonly string[]> = {
	title: ["title", "标题", "summary", "name", "名称", "需求", "需求名称"],
	description: ["description", "描述", "desc", "背景", "background", "body", "内容", "详情"],
	criteria: ["criteria", "acceptance criteria", "acceptance_criteria", "acceptancecriteria", "acceptance", "验收标准", "验收条件", "验收"],
};

/** RFC 4180：引号里可以有逗号、换行和成对的引号 */
export function parseCsv(text: string): string[][] {
	const rows: string[][] = [];
	let row: string[] = [];
	let cell = "";
	let quoted = false;
	const endRow = () => {
		row.push(cell);
		if (row.some((c) => c.trim())) rows.push(row);
		row = [];
		cell = "";
	};
	const s = text.replace(/^\ufeff/, "");
	for (let i = 0; i < s.length; i++) {
		const ch = s[i]!;
		if (quoted) {
			if (ch !== "\"") cell += ch;
			else if (s[i + 1] === "\"") {
				cell += "\"";
				i++;
			} else quoted = false;
		} else if (ch === "\"" && cell === "") quoted = true;
		else if (ch === ",") {
			row.push(cell);
			cell = "";
		} else if (ch === "\n" || ch === "\r") {
			if (ch === "\r" && s[i + 1] === "\n") i++;
			endRow();
		} else cell += ch;
	}
	if (quoted) throw new TnaError("invalid_input", "CSV 有没闭合的引号");
	if (cell || row.length) endRow();
	return rows;
}

const splitCriteria = (v: unknown): string[] => (Array.isArray(v) ? v.map((x) => (typeof x === "string" ? x : typeof (x as { text?: unknown } | null)?.text === "string" ? (x as { text: string }).text : "")) : typeof v === "string" ? v.split(/\r?\n|；|;(?=\s)/) : [])
	.map((c) => cleanText(c).replace(/^\s*(?:[-*+•]|\[[ x]\]|\d+[.、)）])\s*/i, "").replace(/[。.；;]+$/, "").trim()).filter((c) => [...c].length >= 4 && c.length <= 500);

export function parseRequirements(format: "csv" | "json", text: string): PastRequirement[] {
	let records: Record<string, unknown>[];
	if (format === "json") {
		let raw: unknown;
		try {
			raw = JSON.parse(text.replace(/^\ufeff/, ""));
		} catch {
			throw new TnaError("invalid_input", "文件不是合法的 JSON");
		}
		const list = Array.isArray(raw) ? raw : raw !== null && typeof raw === "object" ? Object.values(raw).find(Array.isArray) : undefined;
		if (!list) throw new TnaError("invalid_input", "JSON 里要有一个需求数组");
		records = (list as unknown[]).filter((r): r is Record<string, unknown> => r !== null && typeof r === "object" && !Array.isArray(r));
	} else {
		const [head = [], ...rows] = parseCsv(text);
		records = rows.map((r) => Object.fromEntries(head.map((h, i) => [h, r[i] ?? ""])));
	}
	if (records.length > MAX_ROWS) throw new TnaError("invalid_input", `一次最多导入 ${MAX_ROWS} 条需求`);
	const pick = (r: Record<string, unknown>, field: keyof PastRequirement): unknown =>
		Object.entries(r).find(([k]) => FIELDS[field].includes(k.trim().toLowerCase()))?.[1];
	const str = (v: unknown): string => (typeof v === "string" ? cleanText(v).slice(0, 8000) : "");
	const out = records.map((r) => ({ title: str(pick(r, "title")).slice(0, 200), description: str(pick(r, "description")), criteria: splitCriteria(pick(r, "criteria")) })).filter((r) => r.title || r.description);
	if (out.length === 0) throw new TnaError("invalid_input", "没有认出任何需求：需要有标题或描述这一列");
	return out;
}

const norm = (s: string): string => s.normalize("NFKC").toLowerCase().replace(/[\s\p{P}]+/gu, "");

interface Group { text: string; tokens: Set<string>; from: Set<number> }

/** 至少两条需求都写过的验收标准；措辞略有不同的归到一起，用出现最早的说法 */
export function commonCriteria(items: readonly PastRequirement[]): { text: string; titles: string[]; count: number }[] {
	const groups: Group[] = [];
	for (const [i, item] of items.entries()) {
		for (const text of item.criteria) {
			const tokens = tokenize(text);
			const same = groups.find((g) => {
				if (norm(g.text) === norm(text)) return true;
				if (tokens.size < 4 || g.tokens.size < 4) return false;
				// 数值不同就是不同的标准：「500 毫秒」与「2 秒」不能并成一条
				if ((g.text.match(/\d+/g) ?? []).join() !== (text.match(/\d+/g) ?? []).join()) return false;
				let shared = 0;
				for (const t of tokens) if (g.tokens.has(t)) shared++;
				return shared / (tokens.size + g.tokens.size - shared) >= 0.7;
			});
			if (same) same.from.add(i);
			else groups.push({ text, tokens, from: new Set([i]) });
		}
	}
	return groups.filter((g) => g.from.size >= 2).sort((a, b) => b.from.size - a.from.size).slice(0, MAX_CRITERIA_OUT)
		.map((g) => ({ text: g.text, count: g.from.size, titles: [...g.from].slice(0, 5).map((i) => items[i]!.title || items[i]!.description.slice(0, 40)) }));
}

/** 只收写明了意思的术语：「X」是指……、X 即……；没有解释的词提出来也没用 */
export function definedTerms(items: readonly PastRequirement[]): { term: string; meaning: string; title: string }[] {
	const found = new Map<string, { term: string; meaning: string; title: string }>();
	const patterns = [
		/[「“"《]([^」”"》\n]{2,30})[」”"》]\s*(?:是指|指的是|即|指)\s*[:：]?\s*([^。；;\n]{4,200})/g,
		/(?:^|[。；;\n，,（(])\s*([\p{L}\p{N}_-]{2,20}?)(?:是指|指的是)\s*[:：]?\s*([^。；;\n]{4,200})/gu,
		/\b([A-Z][A-Za-z0-9]{1,30})\s+(?:means|refers to|stands for)\s+([^.;\n]{4,200})/g,
	];
	for (const item of items) {
		for (const re of patterns) {
			for (const m of item.description.matchAll(re)) {
				const term = m[1]!.trim();
				if (!found.has(norm(term))) found.set(norm(term), { term, meaning: m[2]!.trim(), title: item.title });
			}
		}
	}
	return [...found.values()].slice(0, MAX_TERMS_OUT);
}

/** 转成待确认的项目记忆。subject 固定：同一批数据再导一次不会重复 */
export function requirementMemories(project: string, file: string, text: string, items: readonly PastRequirement[]): MemoryInput[] {
	const ref = `doc:history/${file.replace(/[^\p{L}\p{N}._-]+/gu, "_").slice(0, 100)}@${sha256(text).slice(0, 12)}`;
	const base = { namespace: `project:${project}`, layer: "project" as const };
	return [
		...commonCriteria(items).map((c): MemoryInput => ({
			...base, content: `常见验收标准：${c.text}`, subject: `history:criterion:${sha256(norm(c.text)).slice(0, 16)}`, tags: ["验收标准"],
			source: { kind: "document", ref, quote: `${c.count} 条历史需求写过，例如：${c.titles.join("、")}` },
		})),
		...definedTerms(items).map((t): MemoryInput => ({
			...base, content: `术语：${t.term} 指${t.meaning}`, subject: `history:term:${sha256(norm(t.term)).slice(0, 16)}`, tags: ["术语"],
			source: { kind: "document", ref, quote: `出自历史需求：${t.title}` },
		})),
	];
}
