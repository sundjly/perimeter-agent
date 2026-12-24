/** 给人看的输出。内容里有 agent 写的文字，控制字符一律去掉，免得它改写屏幕、藏住不想让人看见的东西。 */
import { formatTime, stateLabel } from "../../../web/tna/model.js";
import { ts } from "../../../web/tna/i18n.js";

/** 保留换行与制表符；连同能打乱阅读顺序的双向控制符一起去掉 */
export const clean = (text: string): string => text.replace(/[\0-\x08\x0b-\x1f\x7f-\x9f\u200b-\u200f\u202a-\u202e\u2066-\u2069\ufeff]/g, "");
const oneLine = (text: string): string => clean(text).replace(/\s+/g, " ").trim();

const color = process.stdout.isTTY && !process.env.NO_COLOR;
const paint = (code: number) => (text: string): string => (color ? `\x1b[${code}m${text}\x1b[0m` : text);
export const bold = paint(1);
export const dim = paint(2);
export const red = paint(31);
export const green = paint(32);
export const yellow = paint(33);
export const cyan = paint(36);

/** 中日韩文字占两格 */
const wide = /[\u1100-\u115f\u2e80-\ua4cf\uac00-\ud7a3\uf900-\ufaff\ufe30-\ufe6f\uff00-\uff60\uffe0-\uffe6]|[\u{1f300}-\u{1faff}]/u;
const width = (text: string): number => [...text].reduce((n, c) => n + (wide.test(c) ? 2 : 1), 0);
function fit(text: string, max: number): string {
	if (width(text) <= max) return text;
	let out = "";
	let used = 0;
	for (const c of text) {
		const w = wide.test(c) ? 2 : 1;
		if (used + w > max - 1) break;
		out += c;
		used += w;
	}
	return `${out}…`;
}

/** 最后一列不截断：窄终端会自己折行，信息不丢 */
export function table(rows: string[][]): string {
	const columns = Math.max(0, ...rows.map((r) => r.length));
	const widths = Array.from({ length: columns }, (_, i) => Math.min(48, Math.max(...rows.map((r) => width(oneLine(r[i] ?? "")) + (i === 0 ? /^ */.exec(r[0] ?? "")![0].length : 0)))));
	return rows.map((row) => row.map((cell, i) => {
		// 行首的缩进是版式，留着
		const text = (i === 0 ? /^ */.exec(cell)![0] : "") + oneLine(cell);
		if (i === columns - 1) return text;
		const short = fit(text, widths[i]!);
		return short + " ".repeat(widths[i]! - width(short));
	}).join("  ").trimEnd()).join("\n");
}

export const shortId = (id: string): string => (/^task_[0-9a-f]{20}$/.test(id) ? id.slice(5, 13) : id);

/** 内部用的字段，人用不上；--json 里都在 */
const PLUMBING = new Set(["tenantId", "version"]);
type Json = null | string | number | boolean | Json[] | { [key: string]: Json };
const scalar = (v: Json): v is null | string | number | boolean => v === null || typeof v !== "object";
const FORMS: Record<string, string> = { full: "全文", summary_with_pointer: "摘要", index: "只有标题", native: "agent 自己读" };
const isTime = (key: string, v: Json): v is number => typeof v === "number" && v > 1e12 && v < 1e13 && /(?:^|[a-z])(?:at|since|from|to|until|updated|created|expires)$|At$/i.test(key);
function show(key: string, v: Json): string {
	if (v === null) return "-";
	if (isTime(key, v)) return formatTime(v);
	if (key === "state" && typeof v === "string") return stateLabel(v);
	if (key === "form" && typeof v === "string") return ts(FORMS[v] ?? v);
	return typeof v === "string" ? ts(v) : typeof v === "object" ? JSON.stringify(v) : String(v);
}

/** 没有专门版式的结果：列表排成表，对象逐行列出，够看就行；完整内容用 --json */
export function generic(value: Json, indent = ""): string {
	if (scalar(value)) return indent + clean(show("", value));
	if (Array.isArray(value)) {
		if (!value.length) return indent + dim(ts("（没有）"));
		if (value.every(scalar)) return value.map((v) => `${indent}- ${oneLine(show("", v))}`).join("\n");
		const items = value.filter((v): v is { [key: string]: Json } => v !== null && typeof v === "object" && !Array.isArray(v));
		const cell = (v: { [key: string]: Json }, k: string): string => (Array.isArray(v[k]) ? (v[k] as Json[]).join(",") : show(k, v[k] ?? null));
		const all = [...new Set(items.flatMap((v) => Object.keys(v).filter((k) => !PLUMBING.has(k) && (scalar(v[k]!) || (Array.isArray(v[k]) && (v[k] as Json[]).every(scalar))))))];
		// 每一行都一样的列不占地方；最长的一列放最后，那里不截断
		const telling = all.filter((k) => k === "id" || items.length === 1 || new Set(items.map((v) => cell(v, k))).size > 1).slice(0, 7);
		const size = (k: string): number => Math.max(...items.map((v) => width(cell(v, k))));
		const longest = telling.reduce((a, b) => (size(b) > size(a) ? b : a), telling[0] ?? "");
		const keys = [...telling.filter((k) => k !== longest), longest];
		const rows = items.map((v) => keys.map((k) => cell(v, k)));
		return table([keys, ...rows]).split("\n").map((line, i) => indent + (i ? line : dim(line))).join("\n");
	}
	const entries = Object.entries(value).filter(([key, v]) => !PLUMBING.has(key) && v !== null && !(typeof v === "object" && Object.keys(v).length === 0));
	if (!entries.length) return indent + dim(ts("（没有）"));
	return entries.map(([key, v]) => {
		if (scalar(v)) {
			const text = clean(show(key, v));
			return text.includes("\n") ? `${indent}${dim(key)}\n${text.split("\n").map((l) => `${indent}  ${l}`).join("\n")}` : `${indent}${dim(key)}  ${text}`;
		}
		return `${indent}${dim(key)}\n${generic(v, `${indent}  `)}`;
	}).join("\n");
}
