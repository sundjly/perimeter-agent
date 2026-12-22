/** 运行观测：这一段时间里跑得怎么样 —— 忙不忙、慢在哪、错在哪。 */
import { h, icon } from "../dom.js";
import { formatTime, formatWhen } from "../model.js";
import { formatSpan, KIND_LABELS, SPAN_STATUS_LABELS } from "../trace-model.js";
import { button, empty, section } from "../ui.js";

const RANGES = { 1: "1 小时", 24: "24 小时", 168: "7 天" };
const HOURS = "observe:hours";
const REFRESH = 10_000;
const dash = (ms) => (ms === null ? "—" : formatSpan(ms));

const tile = (name, value, extra) => h("div", { className: "stat" }, h("span", { className: "stat-name" }, name), h("strong", null, value), extra);

function columns(data) {
	const { series, now } = data;
	const max = Math.max(1, ...series.map((b) => b.count));
	const total = series.reduce((n, b) => n + b.count, 0);
	const failed = series.reduce((n, b) => n + b.failed, 0);
	const width = series.length > 1 ? series[1].at - series[0].at : 0;
	const span = (b) => `${formatWhen(b.at, now)} – ${formatWhen(b.at + width, now)}`;
	return h("figure", { className: "panel-card chart" },
		h("figcaption", null, h("strong", null, "每段时间跑了多少步"),
			h("span", { className: "legend" }, h("span", null, h("span", { className: "key fill-ok" }), `正常 ${total - failed}`), h("span", null, h("span", { className: "key fill-bad" }), `出错 ${failed}`))),
		total === 0 ? empty("这段时间没有任务在跑。") : [
			h("div", { className: "plot", role: "img", ariaLabel: `共 ${total} 步，其中 ${failed} 步出错；最忙的一段 ${max} 步` },
				h("span", { className: "plot-max" }, max),
				series.map((b) => h("span", { className: "column", data: { tip: `${span(b)}\n共 ${b.count} 步${b.failed ? `，${b.failed} 步出错` : ""}` } },
					b.failed > 0 && h("span", { className: "fill-bad", vars: { "--h": `${(b.failed / max) * 100}%` } }),
					b.count > b.failed && h("span", { className: "fill-ok", vars: { "--h": `${((b.count - b.failed) / max) * 100}%` } })))),
			h("div", { className: "plot-x", ariaHidden: "true" }, h("span", null, formatWhen(data.from, now) === formatWhen(now, now) ? "昨天此时" : formatWhen(data.from, now)), h("span", null, "现在")),
			h("details", null, h("summary", null, "看数字"), table(["时段", "步数", "出错"], series.filter((b) => b.count > 0).map((b) => [span(b), b.count, b.failed]))),
		]);
}

function table(head, rows) {
	return h("div", { className: "table-wrap" }, h("table", null,
		h("thead", null, h("tr", null, head.map((t) => h("th", { scope: "col" }, t)))),
		h("tbody", null, rows.map(([first, ...rest]) => h("tr", null, h("th", { scope: "row" }, first), rest.map((v) => h("td", { className: "num" }, v)))))));
}

/** 正在跑的与出问题的：点进去就是那个任务的链路 */
function steps(ctx, list, now) {
	return h("ul", { className: "items" }, list.map((s) => h("li", null, h("button", {
		type: "button", role: "link", className: "item-row", data: { row: "", key: `obs:${s.id}` }, on: { click: () => ctx.go({ view: "trace", id: s.task.id }) },
	},
	h("span", { className: "item-ask clamp" }, s.task.title),
	h("span", { className: "item-title clamp" }, `${KIND_LABELS[s.kind] ?? s.kind} · ${s.name}${s.detail ? `：${s.detail}` : ""}`),
	h("span", { className: "item-meta" }, s.status === "running" ? h("span", null, `已跑 ${formatSpan(now - s.startedAt)}`)
		: [h("span", { className: `span-status ${s.status === "denied" ? "warn" : "bad"}` }, icon("risk"), SPAN_STATUS_LABELS[s.status] ?? s.status), h("span", null, formatTime(s.startedAt))])))));
}

function integrity(ctx) {
	const result = ctx.draft("observe:integrity", undefined);
	return section("事件日志",
		h("p", { className: "hint" }, "每条事件都带着前一条的哈希。校验会从头重算一遍，任何一条被改过、删过都能发现。"),
		h("div", { className: "row" },
			button(ctx, "校验一遍", () => ctx.act("integrity", async () => {
				ctx.setDraft("observe:integrity", await ctx.api.get("/observability/integrity"));
			}), { busyKey: "integrity", key: "integrity" }),
			ctx.isBusy("integrity") ? h("span", { className: "hint" }, "校验中…") : result && h("p", { className: result.broken.length ? "chain broken" : "chain ok" },
				icon(result.broken.length ? "risk" : "review"),
				result.broken.length ? `${result.broken.length} 个任务的日志对不上` : `${result.checked} 个任务、${result.events} 条事件都对得上`,
				result.checked < result.total && h("span", { className: "hint" }, `（只查了最近 ${result.checked} 个，一共 ${result.total} 个）`))),
		result?.broken.length > 0 && h("ul", { className: "plain" }, result.broken.map((b) => h("li", null, button(ctx, b.task.title, () => ctx.go({ view: "trace", id: b.task.id }), { kind: "link" }), h("span", { className: "hint" }, ` 从第 ${b.brokenAt} 条起`)))));
}

export const observeView = {
	load: (ctx) => ctx.api.get(`/observability?hours=${encodeURIComponent(ctx.draft(HOURS, "24"))}`),
	refresh: () => REFRESH,
	render(ctx, data) {
		const { now, slots, queue, kinds, running, failures, denied, api } = data;
		const hours = String(ctx.draft(HOURS, "24"));
		const wrong = kinds.reduce((n, k) => n + k.failed, 0);
		const failing = kinds.filter((k) => k.failed > 0).map((k) => `${KIND_LABELS[k.kind] ?? k.kind} ${k.failed}`).join("，");
		return h("div", { className: "observe" },
			h("div", { className: "page-head" }, h("h1", null, "运行观测"),
				h("div", { className: "chips segmented-chips", role: "group", ariaLabel: "看多久" }, Object.entries(RANGES).map(([value, name]) => h("button", {
					type: "button", className: "chip", ariaPressed: String(hours === value), data: { key: `observe:${value}` },
					on: {
						click: () => {
							ctx.setDraft(HOURS, value);
							ctx.render();
							void ctx.reload();
						},
					},
				}, name)))),
			data.truncated && h("p", { className: "notice" }, "这段时间的步骤太多，只统计了最近的一部分。缩短时间范围可以看全。"),
			h("div", { className: "stats" },
				tile("执行槽", `${slots.used}/${slots.total}`, h("progress", { max: slots.total || 1, value: slots.used, ariaLabel: "执行槽占用" })),
				tile("排队", queue.waiting, h("span", { className: "hint" }, queue.waiting ? `最久等了 ${formatSpan(now - queue.oldestSince)}` : "没有任务在等")),
				tile("出错", wrong, h("span", { className: "hint" }, failing || "没有步骤出错")),
				tile("被拦下", denied, h("span", { className: "hint" }, denied ? "策略拦住的操作" : "没有越界操作"))),
			columns(data),
			running.length > 0 && section("正在跑", steps(ctx, running, now)),
			section("最近的问题", failures.length === 0 ? empty("这段时间一切正常。") : steps(ctx, failures, now)),
			kinds.length > 0 && section("每类步骤要多久", table(["步骤", "次数", "出错", "一半在这之内", "95% 在这之内", "最慢"],
				kinds.map((k) => [KIND_LABELS[k.kind] ?? k.kind, k.count, k.failed || "—", dash(k.p50), dash(k.p95), dash(k.max)]))),
			api && section("接口", h("p", { className: "hint" }, `从 ${formatTime(api.since)} 服务启动算起`),
				api.routes.length === 0 ? empty("还没有请求。") : table(["接口", "次数", "出错", "一半在这之内", "95% 在这之内"], api.routes.map((r) => [h("code", null, r.route), r.count, r.failed || "—", dash(r.p50), dash(r.p95)]))),
			integrity(ctx));
	},
};
