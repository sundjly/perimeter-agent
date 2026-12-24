/**
 * agent 报告块解析（技术方案 §6.2）。整段都是不可信输入：限长、只取认识的字段、
 * 不认识的一律丢掉，任何情况下不抛异常。
 */

export interface AgentReport {
	status: "done" | "decision" | "blocked";
	/** 练习剧本做不了这件事；只有练习里的编排器认它 */
	practiceOnly?: true;
	summary: string;
	plan?: string[];
	changeGroups?: { intent: string; summary: string; files: string[] }[];
	tradeoffs?: string[];
	rejectedOptions?: string[];
	uncertainties?: string[];
	cited?: { cite: string; step?: string }[];
	learned?: { content: string; subject?: string }[];
	decision?: { question: string; options: ReportOption[]; recommended: number };
	/** status=blocked 时：在等外部的事，不用打扰人 */
	wait?: { at: number } | { task: string } | { pr: { repo: string; number: number; event: "merged" | "checks" } };
}

/** file 是工作区内的相对路径，此时还没读过，只校验了写法 */
export interface ReportOption { label: string; consequence: string; preview?: { markdown: string } | { file: string } }

export type ReportResult = { ok: true; report: AgentReport } | { ok: false; reason: string };

export const REPORT_MAX_CHARS = 64 * 1024;
const MAX_OPTIONS = 6;

// 控制字符、零宽与双向控制符：它们能让审阅界面上看到的与实际内容不一致
const HIDDEN = /[\u0000-\u0008\u000b-\u001f\u007f-\u009f\u061c\u200b-\u200f\u2028-\u202e\u2060-\u2069\ufeff]/g;

/** 去掉隐藏字符并按字符数截断（不切开代理对） */
export function cleanText(value: unknown, max: number): string | undefined {
	if (typeof value !== "string") return undefined;
	let text = value.replace(HIDDEN, "").trim();
	if (text.length > max) {
		text = text.slice(0, max);
		const last = text.charCodeAt(text.length - 1);
		if (last >= 0xd800 && last <= 0xdbff) text = text.slice(0, -1);
	}
	return text || undefined;
}

type Obj = Record<string, unknown>;
export const asObject = (v: unknown): Obj | undefined => (v !== null && typeof v === "object" && !Array.isArray(v) ? v as Obj : undefined);
/** 只读自有属性：原型链上的同名键不算数 */
export const own = (o: Obj, key: string): unknown => (Object.hasOwn(o, key) ? o[key] : undefined);

export function cleanList<T>(value: unknown, maxItems: number, map: (item: unknown) => T | undefined): T[] | undefined {
	if (!Array.isArray(value)) return undefined;
	const out: T[] = [];
	for (const item of value.slice(0, maxItems)) {
		const mapped = map(item);
		if (mapped !== undefined) out.push(mapped);
	}
	return out.length ? out : undefined;
}

const PREVIEW_FILE = /\.(png|jpe?g|webp|html?|md)$/i;

/** 预览是锦上添花：写错了就当没有，不为它退回整份报告 */
function parsePreview(value: unknown): ReportOption["preview"] {
	const p = asObject(value);
	if (!p) return undefined;
	const markdown = cleanText(own(p, "markdown"), 8000);
	if (markdown) return { markdown };
	const file = cleanText(own(p, "file"), 300)?.replace(/^\.\//, "");
	if (!file || !PREVIEW_FILE.test(file) || /^[/\\~]|\\|:/.test(file) || file.split("/").some((s) => s === "" || s === "." || s === ".." || s === ".git")) return undefined;
	return { file };
}

const textList = (v: unknown) => cleanList(v, 20, (s) => cleanText(s, 500));

/** 取最后一个 ```tna-report 围栏，且它之后只允许空白 */
function trailingFence(text: string): { ok: true; body: string } | { ok: false; reason: string } {
	const lines = text.split(/\r?\n/);
	let open = -1;
	for (let i = lines.length - 1; i >= 0; i--) {
		if (/^```tna-report[ \t]*$/.test(lines[i]!)) { open = i; break; }
	}
	if (open < 0) return { ok: false, reason: "缺少 tna-report 报告块" };
	const close = lines.findIndex((line, i) => i > open && /^```[ \t]*$/.test(line));
	if (close < 0) return { ok: false, reason: "报告块没有结束围栏" };
	if (lines.slice(close + 1).some((line) => line.trim())) return { ok: false, reason: "报告块必须是消息的最后内容" };
	return { ok: true, body: lines.slice(open + 1, close).join("\n") };
}

function parseDecision(value: unknown): NonNullable<AgentReport["decision"]> | string {
	const d = asObject(value);
	if (!d) return "决策必须是对象";
	const question = cleanText(own(d, "question"), 500);
	if (!question) return "决策缺少问题";
	const raw = own(d, "options");
	if (!Array.isArray(raw) || raw.length < 2) return "决策至少要两个选项";
	if (raw.length > MAX_OPTIONS) return `决策选项最多 ${MAX_OPTIONS} 个`;
	const options: ReportOption[] = [];
	for (const item of raw) {
		const o = asObject(item);
		const label = o && cleanText(own(o, "label"), 200);
		const consequence = o && cleanText(own(o, "consequence"), 500);
		if (!label || !consequence) return "每个选项都要有 label 与 consequence";
		const preview = parsePreview(own(o!, "preview"));
		options.push({ label, consequence, ...(preview ? { preview } : {}) });
	}
	const recommended = own(d, "recommended");
	if (typeof recommended !== "number" || !Number.isInteger(recommended) || recommended < 0 || recommended >= options.length) {
		return "recommended 必须是合法的选项下标";
	}
	return { question, options, recommended };
}

function parseWait(value: unknown): AgentReport["wait"] {
	const w = asObject(value);
	if (!w) return undefined;
	const time = cleanText(own(w, "time"), 40);
	if (time) {
		// 不带时区的时间说不清是哪一刻
		const at = /T.*(Z|[+-]\d\d:?\d\d)$/.test(time) ? Date.parse(time) : NaN;
		return Number.isFinite(at) ? { at } : undefined;
	}
	const task = cleanText(own(w, "task"), 64);
	if (task) return { task };
	const pr = asObject(own(w, "pr"));
	const repo = pr && cleanText(own(pr, "repo"), 100);
	const number = pr && own(pr, "number");
	const event = pr && own(pr, "event");
	return repo && typeof number === "number" && Number.isInteger(number) && number > 0 && (event === "merged" || event === "checks") ? { pr: { repo, number, event } } : undefined;
}

export function parseReport(finalText: string): ReportResult {
	try {
		const fence = trailingFence(String(finalText));
		if (!fence.ok) return fence;
		if (fence.body.length > REPORT_MAX_CHARS) return { ok: false, reason: "报告块过大" };
		let json: unknown;
		try {
			json = JSON.parse(fence.body);
		} catch {
			return { ok: false, reason: "报告块不是合法 JSON" };
		}
		const o = asObject(json);
		if (!o) return { ok: false, reason: "报告块必须是 JSON 对象" };
		const status = own(o, "status");
		if (status !== "done" && status !== "decision" && status !== "blocked") return { ok: false, reason: "status 必须是 done、decision 或 blocked" };
		const summary = cleanText(own(o, "summary"), 2000);
		if (!summary) return { ok: false, reason: "缺少 summary" };
		const report: AgentReport = { status, summary };

		const lists = {
			plan: textList(own(o, "plan")),
			tradeoffs: textList(own(o, "tradeoffs")),
			rejectedOptions: textList(own(o, "rejectedOptions")),
			uncertainties: textList(own(o, "uncertainties")),
		};
		for (const [key, value] of Object.entries(lists)) if (value) report[key as keyof typeof lists] = value;

		const changeGroups = cleanList(own(o, "changeGroups"), 20, (item) => {
			const g = asObject(item);
			const intent = g && cleanText(own(g, "intent"), 200);
			if (!g || !intent) return undefined;
			return {
				intent,
				summary: cleanText(own(g, "summary"), 1000) ?? "",
				files: cleanList(own(g, "files"), 100, (f) => cleanText(f, 300)) ?? [],
			};
		});
		if (changeGroups) report.changeGroups = changeGroups;

		const cited = cleanList(own(o, "cited"), 50, (item) => {
			const c = asObject(item);
			const cite = c && cleanText(own(c, "cite"), 16);
			if (!c || !cite || !/^M\d{1,4}$/.test(cite)) return undefined;
			const step = cleanText(own(c, "step"), 300);
			return step ? { cite, step } : { cite };
		});
		if (cited) report.cited = cited;

		const learned = cleanList(own(o, "learned"), 10, (item) => {
			const l = asObject(item);
			const content = l && cleanText(own(l, "content"), 1000);
			if (!l || !content) return undefined;
			const subject = cleanText(own(l, "subject"), 100);
			return subject ? { content, subject } : { content };
		});
		if (learned) report.learned = learned;

		if (status === "blocked" && own(o, "practiceOnly") === true) report.practiceOnly = true;

		const wait = status === "blocked" ? parseWait(own(o, "wait")) : undefined;
		if (wait) report.wait = wait;

		// 格式错误的决策不能送到人面前：只要带了 decision 字段就按严格规则校验
		const rawDecision = own(o, "decision");
		if (status === "decision" || (rawDecision !== undefined && rawDecision !== null)) {
			const decision = parseDecision(rawDecision);
			if (typeof decision === "string") return { ok: false, reason: decision };
			if (status === "decision") report.decision = decision;
		}
		return { ok: true, report };
	} catch {
		return { ok: false, reason: "报告块解析失败" };
	}
}
