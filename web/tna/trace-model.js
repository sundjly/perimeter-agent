/** 链路页与观测页的纯逻辑：分类、时间占用、坐标换算、文案。不碰 DOM。 */
import { labels, tr, ts } from "./i18n.js";

export const KIND_LABELS = labels({
	route: "归属", draft: "起草", context: "上下文", run: "运行", model: "模型", tool: "工具",
	verify: "验证", check: "检查", diff: "改动", deliver: "交付", human: "等人", queue: "排队",
});
export const SPAN_STATUS_LABELS = labels({ running: "进行中", ok: "完成", error: "出错", denied: "被拦下", cancelled: "已取消", lost: "中断" });
/** 时间占用的分类，颜色跟着它走；顺序就是图例顺序 */
export const LANE_LABELS = labels({ human: "等人", model: "模型", tool: "工具", system: "其他处理", queue: "排队", idle: "空档" });
const LANES = { human: "human", queue: "queue", model: "model", tool: "tool" };
/** 同一时刻有几件事时，算在排前面的那件头上：有人在干活就不算等 */
const PRIORITY = ["tool", "model", "system", "human", "queue"];
const WAITS = ["human", "queue"];
const BAD = ["error", "denied", "lost"];

const own = (table, key) => (Object.hasOwn(table, key) ? table[key] : undefined);
export const laneOf = (kind) => own(LANES, kind) ?? "system";
export const spanFailed = (span) => BAD.includes(span.status);
const endOf = (span, now) => Math.max(span.startedAt, span.endedAt ?? now);

/** 从毫秒到天，保留两级单位 */
export function formatSpan(ms) {
	const v = Math.max(0, Number(ms) || 0);
	if (v < 1000) return tr`${Math.round(v)} 毫秒`;
	if (v < 59_950) return tr`${(v / 1000).toFixed(1)} 秒`;
	const steps = [[86_400_000, tr`天`, 3_600_000, tr`小时`], [3_600_000, tr`小时`, 60_000, tr`分`], [60_000, tr`分`, 1000, tr`秒`]];
	const [big, bigName, small, smallName] = steps.find(([unit]) => v >= unit) ?? steps[2];
	const total = Math.round(v / small);
	const per = big / small;
	const rest = total % per;
	return `${Math.floor(total / per)} ${bigName}${rest ? ` ${rest} ${smallName}` : ""}`;
}

export function formatTokens(n) {
	const v = Number(n) || 0;
	return v < 1000 ? String(Math.round(v)) : v < 1_000_000 ? `${(v / 1000).toFixed(v < 10_000 ? 1 : 0)}k` : `${(v / 1_000_000).toFixed(1)}M`;
}

/**
 * 从第一步到最后一步，每一刻算给谁。各段加起来等于总时长。
 * 返回 { from, to, total, lanes: { human, model, … } }
 */
export function breakdown(spans, now) {
	const lanes = Object.fromEntries(Object.keys(LANE_LABELS).map((k) => [k, 0]));
	if (spans.length === 0) return { from: now, to: now, total: 0, lanes };
	const edges = spans.flatMap((s) => [[s.startedAt, laneOf(s.kind), 1], [endOf(s, now), laneOf(s.kind), -1]]).sort((a, b) => a[0] - b[0]);
	const open = Object.fromEntries(PRIORITY.map((k) => [k, 0]));
	let last = edges[0][0];
	for (const [at, lane, delta] of edges) {
		if (at > last) {
			lanes[PRIORITY.find((k) => open[k] > 0) ?? "idle"] += at - last;
			last = at;
		}
		open[lane] += delta;
	}
	return { from: edges[0][0], to: last, total: last - edges[0][0], lanes };
}

/** 不与任何实际工作重叠的长空档压成这么宽（占全宽的比例） */
const GAP_WIDTH = 0.07;

/**
 * 时间 → 横坐标（0–1）。等人动辄几小时，工具调用几百毫秒：
 * 按真实比例画，做事的部分会缩成一条线。compress 时把没有人在干活的长段压窄，并把断口报给界面标出来。
 */
export function createScale(spans, now, { compress = true } = {}) {
	if (spans.length === 0) return { from: now, to: now, at: () => 0, breaks: [] };
	const from = Math.min(...spans.map((s) => s.startedAt));
	const to = Math.max(from + 1, ...spans.map((s) => endOf(s, now)));
	const linear = { from, to, at: (t) => clamp((t - from) / (to - from)), breaks: [] };
	const busy = [];
	for (const s of spans.filter((x) => !WAITS.includes(laneOf(x.kind))).sort((a, b) => a.startedAt - b.startedAt)) {
		const last = busy.at(-1);
		if (last && s.startedAt <= last[1]) last[1] = Math.max(last[1], endOf(s, now));
		else busy.push([s.startedAt, endOf(s, now)]);
	}
	if (!compress || busy.length === 0) return linear;
	const work = busy.reduce((n, [a, b]) => n + b - a, 0);
	const gaps = [];
	let cursor = from;
	for (const [a, b] of [...busy, [to, to]]) {
		// 比干活总时长的一成还长才值得压，短的照实画
		if (a - cursor > Math.max(work * 0.1, 1000)) gaps.push([cursor, a]);
		cursor = Math.max(cursor, b);
	}
	const kept = to - from - gaps.reduce((n, [a, b]) => n + b - a, 0);
	const gapWidth = Math.min(GAP_WIDTH, 0.5 / Math.max(1, gaps.length));
	// 压完反而更宽就不压
	if (gaps.length === 0 || kept <= 0 || gaps.every(([a, b]) => (b - a) / (to - from) <= gapWidth)) return linear;
	const unit = (1 - gapWidth * gaps.length) / kept;
	const at = (t) => {
		let x = 0;
		let c = from;
		for (const [a, b] of gaps) {
			if (t <= a) break;
			x += (a - c) * unit;
			if (t < b) return clamp(x + ((t - a) / (b - a)) * gapWidth);
			x += gapWidth;
			c = b;
		}
		return clamp(x + (t - c) * unit);
	};
	return { from, to, at, breaks: gaps.map(([a, b]) => ({ from: a, to: b, start: at(a), end: at(b) })) };
}
const clamp = (n) => Math.min(1, Math.max(0, n));

/** 一个任务的步骤按父子关系排成树；父级不在场的步骤提到最上层，不会悄悄消失 */
export function buildTree(spans) {
	const nodes = new Map(spans.map((s) => [s.id, { span: s, children: [] }]));
	const roots = [];
	for (const node of [...nodes.values()].sort((a, b) => a.span.startedAt - b.span.startedAt)) {
		const parent = node.span.parentId !== undefined && node.span.parentId !== node.span.id ? nodes.get(node.span.parentId) : undefined;
		(parent?.children ?? roots).push(node);
	}
	return roots;
}

export const FILTERS = labels({ all: "全部", human: "等人", model: "模型", tool: "工具", bad: "只看问题" });
export function filterSpans(spans, filter) {
	if (filter === "bad") return spans.filter(spanFailed);
	return filter === "all" ? spans : spans.filter((s) => laneOf(s.kind) === filter);
}

/** 用量只数最外层的运行，以及不在运行里的模型调用，避免同一笔算两遍 */
export function usageOf(spans) {
	const runs = new Set(spans.filter((s) => s.kind === "run").map((s) => s.id));
	const out = { inputTokens: 0, outputTokens: 0, cacheReadTokens: 0, costUsd: 0, modelCalls: 0, toolCalls: 0 };
	for (const s of spans) {
		if (s.kind === "model") out.modelCalls++;
		if (s.kind === "tool") out.toolCalls++;
		if (s.kind !== "run" && (s.kind !== "model" || runs.has(s.parentId))) continue;
		for (const k of ["inputTokens", "outputTokens", "cacheReadTokens", "costUsd"]) out[k] += Number(s.attrs?.[k]) || 0;
	}
	return out;
}

const PURPOSE = labels({ agent: "执行任务", work: "执行任务", plan: "先出计划" });
const RESULT = labels({ pass: "通过", fail: "未通过", mixed: "有异议", unavailable: "不可用", needs_judgment: "需人判断" });
const TOKENS = (v) => formatTokens(v);
const ATTRS = labels({
	model: ["模型"], purpose: ["用途", (v) => own(PURPOSE, v) ?? v], repo: ["仓库"], tool: ["工具"], command: ["命令"], path: ["文件"],
	error: ["错误"], reason: ["原因"], rule: ["命中规则"], by: ["处理人"], firstTokenMs: ["首字用时", formatSpan],
	inputTokens: ["输入 token", TOKENS], outputTokens: ["输出 token", TOKENS], cacheReadTokens: ["缓存命中", TOKENS],
	exitCode: ["退出码"], commit: ["提交"], branch: ["分支"], files: ["文件数"], bytes: ["大小", (v) => tr`${formatTokens(v)} 字节`], truncated: ["截断", () => tr`内容过长，只取了前面一段`],
	checks: ["检查项"], failed: ["未通过"], risk: ["风险"], verifier: ["验证结论", (v) => own(RESULT, v) ?? v],
	result: ["结果", (v) => own(RESULT, v) ?? v], timedOut: ["超时", () => tr`到时间被停止`], evidence: ["证据"], criterion: ["对应标准"],
	candidates: ["候选任务"], action: ["处理", (v) => own({ new: tr`新建任务`, created: tr`新建任务`, create: tr`新建任务`, attached: tr`归入已有任务`, attach: tr`归入已有任务`, ask: tr`请人选择`, chat: tr`只是对话` }, v) ?? v],
	origin: ["来源", (v) => own({ model: tr`模型`, template: tr`模板`, fallback: tr`通用模板` }, v) ?? v], criteria: ["标准"], subtasks: ["子任务"], submission: ["第几次提交"],
	session: ["会话"], manifest: ["上下文清单"], items: ["条目"], tokens: ["占用 token", TOKENS], tokenBudget: ["token 上限", TOKENS], resumed: ["续跑", () => tr`重启后接上的`], replayed: ["补报", () => tr`重连后补上，没有真实时长`], lost: ["中断", () => tr`执行端失去联系`],
	costUsd: ["费用", (v) => (v > 0 && v < 0.01 ? "< $0.01" : `$${Number(v).toFixed(2)}`)],
});

/** 展开一步时的明细。没登记过的字段用原名，不丢 */
export function detailRows(span) {
	const rows = [];
	const order = Object.keys(ATTRS);
	const rank = (k) => (order.includes(k) ? order.indexOf(k) : order.length);
	for (const [k, v] of Object.entries(span.attrs ?? {}).sort((a, b) => rank(a[0]) - rank(b[0]))) {
		if (v === undefined || v === null || v === "") continue;
		const [label, format] = own(ATTRS, k) ?? [k];
		rows.push([label, String(format ? format(v) : ts(v))]);
	}
	return rows;
}

/** 给浮层和读屏的一句话 */
export function describeSpan(span, now) {
	const kind = own(KIND_LABELS, span.kind) ?? String(span.kind);
	const status = own(SPAN_STATUS_LABELS, span.status) ?? String(span.status);
	const took = span.attrs?.replayed ? tr`时长未知` : formatSpan(endOf(span, now) - span.startedAt);
	return `${kind} · ${ts(span.name)} · ${status} · ${took}`;
}

/** 任务页「正在做什么」只列这几类：一次运行里的动作，外层的容器和等待不算 */
const STEPS = ["model", "tool", "check", "diff"];
/** 最近几步（旧的在前），以及这一轮是什么时候开始的：最后一次运行，没有就取列出的第一步 */
export function liveSteps(spans, limit = 5) {
	const byStart = [...spans].sort((a, b) => a.startedAt - b.startedAt);
	const steps = byStart.filter((s) => STEPS.includes(s.kind)).slice(-limit);
	return { steps, since: byStart.findLast((s) => s.kind === "run")?.startedAt ?? steps[0]?.startedAt };
}

/** 一步的短标签：有命令写命令，有文件写工具和文件名 */
export function stepLabel({ name, attrs = {} }) {
	if (attrs.command) return String(attrs.command);
	if (attrs.path) return `${attrs.tool ?? ""} ${String(attrs.path).split(/[\\/]/).filter(Boolean).at(-1) ?? attrs.path}`.trim();
	return ts(name);
}

/** 每条事件都把前一条的哈希算进来，任何一条被改过都会在这里断开 */
export function chainSummary(tasks) {
	const broken = tasks.filter((t) => !t.chain.ok);
	const events = tasks.reduce((n, t) => n + t.events, 0);
	return broken.length === 0
		? { ok: true, text: tr`事件日志完整，${events} 条都对得上` }
		: { ok: false, text: broken.map((t) => tr`「${t.title}」的事件日志从第 ${t.chain.brokenAt} 条起对不上`).join(tr`；`) };
}
