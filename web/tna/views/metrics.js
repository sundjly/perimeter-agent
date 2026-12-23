/** 度量：先看每个团队比自己的基线好了多少，再看每周走势，最后是全部指标和口径。 */
import { h, icon } from "../dom.js";
import { labels, tr, ts } from "../i18n.js";
import { formatMetric, formatSample, formatWhen, goalState, niceMax } from "../model.js";
import { button, empty, fold, section, select, tag } from "../ui.js";

const WEEKS = labels({ 4: "4 周", 12: "12 周", 26: "26 周" });
const WEEKS_KEY = "metrics:weeks";
const PROJECT_KEY = "metrics:project";
const SIZE_NAMES = labels({ S: "小（S）", M: "中（M）", L: "大（L）" });

/** 没列进来的归到「其他」：服务端先加了新指标，这里也不会漏显示 */
const GROUPS = [
	[() => tr`价值与速度`, ["voah", "observing_share", "cycle_ms", "cost_per_outcome_usd", "cost_vs_human", "active_tasks", "size_mismatch_rate"]],
	[() => tr`质量与验证`, ["r3_missed", "escaped_defect_rate", "first_pass_rate", "verifier_detection_rate", "verifier_false_alarm_rate", "human_detection_rate"]],
	[() => tr`人的注意力`, ["interrupts_per_day", "interrupts_per_task", "attention_coverage", "contract_confirm_ms", "review_ms_R0", "review_ms_R1", "review_ms_R2", "review_ms_R3", "auto_accept_share", "unattended_rate"]],
	[() => tr`归属、上下文与记忆`, ["attribution_accuracy", "context_rework_per_task", "context_rework_share", "memory_cite_rate", "repeated_explanations", "recurrence_rate"]],
	[() => tr`采用`, ["first_week_usable", "retention_12w"]],
];

const verdict = (item) => {
	const state = goalState(item);
	if (state === undefined) return null;
	return h("span", { className: `goal-state ${state}` }, icon(state === "met" ? "review" : "risk"), state === "met" ? tr`达到目标` : tr`未达目标`);
};
const times = (n) => (n === null ? null : n >= 100 ? `${Math.round(n)}×` : `${n.toFixed(1)}×`);

/** 一个指标一张小图：单一颜色，最近一周加重；目标是一条虚线，名字和数字写在线旁 */
function trendCard(ctx, series, now) {
	const { points, goal } = series;
	const as = (value) => formatMetric({ unit: series.unit, value });
	const known = points.filter((p) => p.value !== null);
	const latest = known.at(-1);
	const max = niceMax(Math.max(0, goal?.value ?? 0, ...known.map((p) => p.value)), series.unit);
	const week = (p) => tr`${formatWhen(p.from, now)} 起的一周`;
	const label = ts(series.label);
	return h("figure", { className: "panel-card chart trend", data: { id: series.id } },
		h("figcaption", null, h("span", { className: "stat-name" }, label),
			h("strong", { className: latest ? "" : "nodata" }, latest ? as(latest.value) : series.pending ? tr`尚未校准` : tr`暂无数据`),
			latest && verdict({ ...series, value: latest.value })),
		known.length === 0 ? null : [
			h("div", { className: "plot", role: "img", ariaLabel: tr`${label}，${points.length} 周里 ${known.length} 周有数据，最近一次 ${as(latest.value)}` },
				h("span", { className: "plot-max" }, as(max)),
				points.map((p) => h("span", { className: "column", data: { tip: `${week(p)}\n${as(p.value)}${p.value === null ? "" : ` · ${formatSample({ ...series, ...p })}`}` } },
					p.value !== null && h("span", { className: p === latest ? "fill-now" : "fill-ok", vars: { "--h": `${(p.value / max) * 100}%` } }))),
				goal && h("span", { className: "goal-line", vars: { "--at": `${(goal.value / max) * 100}%` } }, h("span", null, tr`目标 ${goal.op === ">=" ? "≥" : "≤"} ${as(goal.value)}`))),
			h("div", { className: "plot-x", ariaHidden: "true" }, h("span", null, formatWhen(points[0].from, now)), h("span", null, tr`现在`)),
			fold(ctx, `metrics:table:${series.id}`, tr`看数字`, () => h("div", { className: "table-wrap" }, h("table", null,
				h("thead", null, h("tr", null, [tr`时段`, tr`数值`, tr`样本`].map((t) => h("th", { scope: "col" }, t)))),
				h("tbody", null, points.map((p) => h("tr", null, h("th", { scope: "row" }, week(p)), h("td", { className: "num" }, as(p.value)), h("td", { className: "num" }, formatSample({ ...series, ...p })))))))),
		]);
}

/** 没有锁定的基线，或基线里没有这一档：写「未校准」，不拿别的数字顶替 */
function versus(row, unit) {
	const as = (value) => formatMetric({ unit, value });
	const then = row.baseline?.value ?? null;
	return h("td", null, h("strong", { className: row.multiple === null ? "nodata" : "multiple" }, times(row.multiple) ?? (then === null ? tr`未校准` : tr`暂无数据`)),
		h("span", { className: "hint block-hint" }, tr`现在 ${as(row.value)}`, then === null ? null : tr` · 基线 ${as(then)}`));
}

function baselineTable(ctx, groups) {
	const rows = groups.voah.map((voah, i) => ({ voah, cycle: groups.cycle_ms[i], escaped: groups.escaped_rate[i] }));
	const projects = [...new Set(rows.map((r) => r.voah.project))];
	return section(tr`相对各自的基线`,
		h("p", { className: "hint" }, tr`每个团队只和自己的历史比，不跨团队平均。倍数越大越好。`),
		rows.length === 0 ? empty(tr`还没有已验收的需求。`) : projects.map((project) => {
			const own = rows.filter((r) => r.voah.project === project);
			const base = own.find((r) => r.voah.baseline)?.voah.baseline;
			const total = own.find((r) => r.voah.size === null)?.voah.baseline?.samples;
			return h("div", { className: "team", data: { id: project } },
				h("h3", null, ctx.project(project)?.name ?? project, " ",
					base ? tag(tr`基线第 ${base.version} 版`, "accent") : tag(tr`未校准`),
					base && !base.sufficient && tag(tr`样本 ${total ?? 0}/200，未达标`)),
				h("div", { className: "table-wrap" }, h("table", { className: "versus" },
					h("thead", null, h("tr", null, [tr`规模`, tr`每小时注意力交付`, tr`交付周期`, tr`逃逸缺陷率`].map((t) => h("th", { scope: "col" }, t)))),
					h("tbody", null, own.map(({ voah, cycle, escaped }) => h("tr", null,
						h("th", { scope: "row" }, voah.size === null ? tr`全部` : SIZE_NAMES[voah.size], h("span", { className: "hint block-hint" }, tr`${cycle.denominator} 个需求`)),
						versus(voah, "points_per_hour"), versus(cycle, "ms"),
						h("td", null, h("strong", { className: escaped.value === null ? "nodata" : "" }, formatMetric({ unit: "ratio", value: escaped.value })),
							h("span", { className: "hint block-hint" }, escaped.baseline?.value === undefined || escaped.baseline.value === null ? tr`未校准` : tr`基线 ${formatMetric({ unit: "ratio", value: escaped.baseline.value })}`))))))));
		}));
}

function itemTable(title, items) {
	return section(title, h("div", { className: "table-wrap" }, h("table", { className: "metrics" },
		h("thead", null, h("tr", null, [tr`指标`, tr`当前`, tr`目标`, tr`样本`].map((t) => h("th", { scope: "col" }, t)))),
		h("tbody", null, items.map((m) => h("tr", { data: { id: m.id } },
			h("th", { scope: "row" }, ts(m.label), m.pending && h("span", { className: "hint block-hint" }, tr`尚未校准：${ts(m.pending)}`), m.note && h("span", { className: "hint block-hint" }, ts(m.note))),
			h("td", { className: m.value === null ? "nodata" : "num" }, formatMetric(m)),
			h("td", null, ts(m.target) ?? "—", verdict(m)),
			h("td", { className: "num" }, formatSample(m))))))));
}

export const metricsView = {
	async load(ctx) {
		const weeks = Number(ctx.draft(WEEKS_KEY, "12"));
		const project = ctx.draft(PROJECT_KEY, "");
		const scope = project ? `project=${encodeURIComponent(project)}&` : "";
		const [trend, metrics] = await Promise.all([ctx.api.get(`/metrics/trend?${scope}weeks=${weeks}`), ctx.api.get(`/metrics?${scope}from=${Date.now() - weeks * 7 * 86_400_000}`)]);
		return { trend, metrics };
	},
	render(ctx, { trend, metrics }) {
		const weeks = String(ctx.draft(WEEKS_KEY, "12"));
		const byId = new Map(metrics.items.map((m) => [m.id, m]));
		const listed = new Set(GROUPS.flatMap(([, ids]) => ids));
		const rest = metrics.items.filter((m) => !listed.has(m.id));
		const missed = metrics.items.filter((m) => goalState(m) === "missed").length;
		const judged = metrics.items.filter((m) => goalState(m) !== undefined).length;
		return h("div", { className: "metrics-page" },
			h("div", { className: "page-head" }, h("h1", null, tr`度量`),
				h("span", { className: "hint" }, judged === 0 ? tr`还没有够得上目标判断的数据` : tr`${judged} 项有目标可比，${missed} 项未达到`)),
			h("div", { className: "row filters" },
				select(ctx, PROJECT_KEY, [["", tr`全部项目`], ...ctx.projects.map((p) => [p.id, p.name])], { ariaLabel: tr`项目`, onChange: () => void ctx.reload() }),
				h("div", { className: "chips segmented-chips", role: "group", ariaLabel: tr`看多久` }, Object.entries(WEEKS).map(([value, name]) => h("button", {
					type: "button", className: "chip", ariaPressed: String(weeks === value), data: { key: `metrics:${value}` },
					on: {
						click: () => {
							ctx.setDraft(WEEKS_KEY, value);
							ctx.render();
							void ctx.reload();
						},
					},
				}, name)))),
			baselineTable(ctx, metrics.groups),
			section(tr`每周走势`, h("div", { className: "trends" }, trend.series.map((s) => trendCard(ctx, s, metrics.generatedAt)))),
			GROUPS.map(([title, ids]) => [title, ids.map((id) => byId.get(id)).filter(Boolean)]).filter(([, items]) => items.length > 0).map(([title, items]) => itemTable(title(), items)),
			rest.length > 0 && itemTable(tr`其他`, rest),
			h("p", { className: "hint" }, tr`只统计你看得见的任务。${ctx.me.admin ? tr`基线在管理页导入和锁定。` : ""}`, " ",
				ctx.me.admin && button(ctx, tr`去管理基线`, () => ctx.go({ view: "admin", id: "baselines" }), { kind: "link" })));
	},
};
