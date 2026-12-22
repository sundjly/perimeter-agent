/** 链路：一个任务从提问到交付，每一步什么时候开始、花了多久、卡在哪、用了多少。 */
import { h, icon } from "../dom.js";
import { labels, tr, ts } from "../i18n.js";
import { formatTime, formatUsd, stateLabel, toneOf } from "../model.js";
import { breakdown, buildTree, chainSummary, createScale, describeSpan, detailRows, FILTERS, filterSpans, formatSpan, formatTokens, KIND_LABELS, LANE_LABELS, laneOf, SPAN_STATUS_LABELS, spanFailed, usageOf } from "../trace-model.js";
import { button, copyable, empty, heading, tag } from "../ui.js";

const REFRESH = 2500;
/** 一层里先画这么多行：一次运行可能有上千步 */
const SHOWN = 200;
const LONG = labels(["命令", "错误", "原因", "文件"]);
/** 其余步骤的名字已经说清是什么 */
const LABELLED = ["human", "queue", "model", "tool", "check"];
const pct = (n) => `${(n * 100).toFixed(3)}%`;
const working = (s) => s.status === "running" && !["human", "queue"].includes(laneOf(s.kind));
const clock = (ts) => {
	const d = new Date(ts);
	return [d.getHours(), d.getMinutes(), d.getSeconds()].map((n) => String(n).padStart(2, "0")).join(":");
};

/** 名字后面那句小字：看一眼就知道这一步在干什么 */
function hintOf({ kind, attrs = {} }) {
	if (kind === "tool") return attrs.command ?? attrs.path;
	if (kind === "model" && attrs.inputTokens !== undefined) return tr`入 ${formatTokens(attrs.inputTokens)} · 出 ${formatTokens(attrs.outputTokens)}`;
	if (kind === "run") return attrs.repo;
	if (kind === "human") return attrs.by;
	return undefined;
}

function summary(ctx, data) {
	const { spans, now } = data;
	const time = breakdown(spans, now);
	const usage = usageOf(spans);
	const bad = spans.filter(spanFailed).length;
	const lanes = Object.entries(time.lanes).filter(([, ms]) => ms > 0);
	const share = (ms) => {
		const p = (ms / (time.total || 1)) * 100;
		return p > 0 && p < 1 ? tr`不到 1%` : `${Math.round(p)}%`;
	};
	const going = spans.some((s) => s.status === "running");
	const fact = (name, value) => h("div", null, h("dt", null, name), h("dd", null, value));
	return h("section", { className: "panel-card trace-sum", ariaLabel: tr`时间去哪了` },
		h("p", { className: "lead" }, h("strong", null, formatSpan(time.total)), h("span", { className: "hint" }, tr`${formatTime(time.from)} 开始${going ? tr`，还在进行` : tr`，${formatTime(time.to)} 结束`}`)),
		h("div", { className: "split", ariaHidden: "true" }, lanes.map(([lane, ms]) => h("span", { className: `lane-${lane}`, vars: { "--w": String(ms) }, data: { tip: `${LANE_LABELS[lane]}\n${formatSpan(ms)} · ${share(ms)}` } }))),
		h("ul", { className: "legend" }, lanes.map(([lane, ms]) => h("li", null, h("span", { className: `key lane-${lane}` }), LANE_LABELS[lane], h("b", null, formatSpan(ms)), h("span", { className: "hint" }, share(ms))))),
		h("dl", { className: "trace-facts" },
			fact(tr`模型调用`, tr`${usage.modelCalls} 次`), fact(tr`工具调用`, tr`${usage.toolCalls} 次`),
			fact("token", tr`入 ${formatTokens(usage.inputTokens)} · 出 ${formatTokens(usage.outputTokens)}`), fact(tr`费用`, formatUsd(usage.costUsd)),
			h("div", null, h("dt", null, tr`问题`), h("dd", null, bad === 0 ? tr`没有` : button(ctx, tr`${bad} 处`, () => {
				ctx.setDraft(filterKey(data), "bad");
				ctx.render();
			}, { kind: "link", key: "trace:bad" })))));
}

const filterKey = (data) => `trace:filter:${data.task.id}`;
const realKey = (data) => `trace:real:${data.task.id}`;

function toolbar(ctx, data, filter) {
	const otlpKey = `trace:otlp:${data.task.id}`;
	const real = ctx.draft(realKey(data), false);
	return h("div", { className: "trace-tools" },
		h("div", { className: "chips", role: "group", ariaLabel: tr`只看哪一类` }, Object.entries(FILTERS).map(([id, name]) => {
			const n = filterSpans(data.spans, id).length;
			return (n > 0 || id === "all" || id === filter) && h("button", {
				type: "button", className: "chip", ariaPressed: String(filter === id), data: { key: `trace:f:${id}` },
				on: {
					click: () => {
						ctx.setDraft(filterKey(data), id);
						ctx.render();
					},
				},
			}, name, h("span", { className: "chip-count" }, n));
		})),
		h("div", { className: "row" },
			button(ctx, tr`按真实比例`, () => {
				ctx.setDraft(realKey(data), !real);
				ctx.render();
			}, { ariaPressed: String(real), key: "trace:real", title: tr`默认把没有步骤在跑的长空档压窄，好看清每一步` }),
			button(ctx, tr`导出`, () => ctx.setOpen(otlpKey, !ctx.isOpen(otlpKey)), { ariaExpanded: String(ctx.isOpen(otlpKey)), key: otlpKey })),
		ctx.isOpen(otlpKey) && exportPanel(ctx, data));
}

function exportPanel(ctx, data) {
	const path = `/tasks/${encodeURIComponent(data.task.id)}/trace?format=otlp`;
	const res = ctx.lazy(`otlp:${data.task.id}:${data.task.version}`, async () => JSON.stringify(await ctx.api.get(path)));
	return h("div", { className: "panel export" },
		h("p", null, tr`链路编号 `, h("code", null, data.traceId), h("span", { className: "hint block-hint" }, tr`模型网关的审计日志里也是这个编号。下面是 OTLP JSON，可以导入 Jaeger、Tempo 等工具；还在进行的步骤不在里面。`)),
		res.state === "loading" ? h("p", { className: "hint" }, tr`读取中…`) : res.state === "error" ? h("p", { className: "error-text" }, res.error) : copyable(ctx, res.value, `trace:otlp:text:${data.task.id}`));
}

/** 断口在每一行的轨道上都要对齐，所以画成一张背景 */
function breakMarks(breaks) {
	const stops = breaks.flatMap((b) => [`transparent ${pct(b.start)}`, `var(--gap) ${pct(b.start)}`, `var(--gap) ${pct(b.end)}`, `transparent ${pct(b.end)}`]);
	return stops.length ? `linear-gradient(to right, ${stops.join(", ")})` : "none";
}

function bar(span, scale, now) {
	const start = scale.at(span.startedAt);
	const end = scale.at(span.endedAt ?? now);
	const status = toneOf(span.status, Object.keys(SPAN_STATUS_LABELS));
	return h("span", { className: `bar lane-${laneOf(span.kind)} is-${status}`, vars: { "--from": pct(start), "--len": pct(Math.max(0, end - start)) } });
}

function details(ctx, span) {
	const rows = detailRows(span);
	const short = rows.filter(([name]) => !LONG.includes(name));
	const long = rows.filter(([name]) => LONG.includes(name));
	return h("div", { className: "span-detail" },
		h("dl", null, [[tr`开始`, tr`${formatTime(span.startedAt)}（${clock(span.startedAt)}）`], ...short].map(([name, value]) => h("div", null, h("dt", null, name), h("dd", null, value)))),
		long.map(([name, value]) => h("div", { className: "span-long" }, h("span", { className: "hint" }, name), h("code", null, value))));
}

function row(ctx, span, { scale, now, depth = 0, children = [], open }) {
	const key = `span:${span.id}`;
	const bad = spanFailed(span);
	const took = span.attrs?.replayed ? "—" : formatSpan((span.endedAt ?? now) - span.startedAt);
	const hint = hintOf(span);
	return h("button", {
		type: "button", className: `wf-row${bad ? " bad" : ""}`, ariaExpanded: String(open), ariaLabel: describeSpan(span, now), vars: { "--depth": String(depth) },
		data: { key, row: "", tip: tr`${KIND_LABELS[span.kind] ?? span.kind} · ${ts(span.name)}\n${took}，${clock(span.startedAt)} 开始${bad || span.status === "running" ? `\n${SPAN_STATUS_LABELS[span.status]}` : ""}` },
		on: { click: () => ctx.setOpen(key, !open) },
	},
	h("span", { className: "wf-name" },
		h("span", { className: `caret${children.length ? "" : " none"}` }, icon("forward")),
		h("span", { className: `key lane-${laneOf(span.kind)}` }), LABELLED.includes(span.kind) && h("span", { className: "wf-kind" }, KIND_LABELS[span.kind]),
		h("span", { className: "wf-title" }, ts(span.name)), hint && h("span", { className: "wf-hint" }, hint)),
	h("span", { className: "track" }, bar(span, scale, now)),
	h("span", { className: "wf-took" }, bad ? h("span", { className: `span-status ${span.status === "denied" ? "warn" : "bad"}` }, icon("risk"), SPAN_STATUS_LABELS[span.status] ?? span.status) : span.status === "running" ? h("span", { className: "spinner" }) : null, took));
}

/** 默认展开正在跑的、出问题的和最后一次运行：打开页面先看到要看的 */
function openByDefault(node, siblings) {
	const { span } = node;
	if (node.children.length === 0) return false;
	return span.status === "running" || spanFailed(span) || (span.kind === "run" && span === siblings.filter((n) => n.span.kind === "run").at(-1)?.span);
}

function rows(ctx, nodes, view, depth, parentKey) {
	const moreKey = `span:more:${parentKey}`;
	const shown = ctx.isOpen(moreKey) ? nodes : nodes.slice(0, SHOWN);
	return [
		shown.map((node) => {
			const open = ctx.isOpen(`span:${node.span.id}`, openByDefault(node, nodes));
			return h("li", null, row(ctx, node.span, { ...view, depth, children: node.children, open }),
				open && details(ctx, node.span),
				open && node.children.length > 0 && h("ol", null, rows(ctx, node.children, view, depth + 1, node.span.id)));
		}),
		shown.length < nodes.length && h("li", null, button(ctx, tr`再看 ${nodes.length - shown.length} 步`, () => ctx.setOpen(moreKey, true), { kind: "quiet", key: moreKey })),
	];
}

function axis(scale) {
	return h("div", { className: "wf-axis", ariaHidden: "true" }, h("span", { className: "hint" }, tr`步骤`),
		h("span", { className: "track" },
			h("span", { className: "tick" }, clock(scale.from)), h("span", { className: "tick end" }, clock(scale.to)),
			scale.breaks.map((b) => h("span", { className: "break", vars: { "--from": pct(b.start), "--len": pct(b.end - b.start) }, data: { tip: tr`没有步骤在跑\n${formatSpan(b.to - b.from)}，${clock(b.from)} 到 ${clock(b.to)}\n这一段被压窄了` } },
				// 两头是起止时刻，别叠上去
				b.start > 0.12 && b.end < 0.88 && "⋯"))),
		h("span", { className: "hint" }, tr`用时`));
}

function waterfall(ctx, data, filter) {
	const { spans, now, tasks } = data;
	const scale = createScale(spans, now, { compress: !ctx.draft(realKey(data), false) });
	const view = { scale, now };
	const body = (list, id) => (filter === "all" ? rows(ctx, buildTree(list), view, 0, id)
		: rows(ctx, filterSpans(list, filter).map((span) => ({ span, children: [] })), view, 0, id));
	const lanes = tasks.map((t) => ({ t, list: spans.filter((s) => s.taskId === t.id) }));
	const single = lanes.length === 1;
	return h("section", { className: "panel-card wf", ariaLabel: tr`每一步`, vars: { "--breaks": breakMarks(scale.breaks) } }, axis(scale),
		single ? h("ol", { className: "wf-list" }, body(lanes[0].list, tasks[0].id)) : lanes.map(({ t, list }, i) => {
			const key = `lane:${t.id}`;
			// 筛选时每个泳道都打开，否则看不出筛到了什么
			const open = filter === "all" ? ctx.isOpen(key, i === 0) : filterSpans(list, filter).length > 0;
			return h("div", { className: "lane" },
				h("button", { type: "button", className: "wf-row lane-head", ariaExpanded: String(open), data: { key }, on: { click: () => ctx.setOpen(key, !open) } },
					h("span", { className: "wf-name" }, h("span", { className: "caret" }, icon("forward")), h("span", { className: "wf-title" }, t.title), tag(i === 0 ? tr`需求` : stateLabel(t.state))),
					h("span", { className: "track" }, buildTree(list).map((n) => bar(n.span, scale, now))),
					h("span", { className: "wf-took" }, formatSpan(breakdown(list, now).total))),
				open && h("ol", { className: "wf-list" }, body(list, t.id)));
		}));
}

export const traceView = {
	async load(ctx, route) {
		const id = encodeURIComponent(route.id);
		const [detail, trace] = await Promise.all([ctx.api.get(`/tasks/${id}`), ctx.api.get(`/tasks/${id}/trace`)]);
		return { task: detail.task, ...trace };
	},
	/** 有步骤在跑时自己刷新；等人的时候不用 */
	refresh: (data) => (data.spans.some(working) ? REFRESH : undefined),
	render(ctx, data) {
		const { task, tasks, spans } = data;
		const filter = toneOf(ctx.draft(filterKey(data), "all"), Object.keys(FILTERS));
		const dropped = tasks.reduce((n, t) => n + t.dropped, 0);
		const chain = chainSummary(tasks);
		return h("div", { className: "trace" },
			h("div", { className: "page-head" }, heading(ctx, task.project, task.title), h("span", { className: "item-meta" }, tag(stateLabel(task.state), "accent"), h("span", null, tr`链路`))),
			spans.length === 0 ? empty(tr`还没有记录。新的任务从提问那一刻开始记。`) : [summary(ctx, data), toolbar(ctx, data, filter), waterfall(ctx, data, filter)],
			dropped > 0 && h("p", { className: "hint" }, tr`步骤太多，最早之后的 ${dropped} 步没有记下来，合计可能偏小。`),
			h("p", { className: chain.ok ? "chain ok" : "chain broken" }, icon(chain.ok ? "review" : "risk"), chain.text));
	},
};
