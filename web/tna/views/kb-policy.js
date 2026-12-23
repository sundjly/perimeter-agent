/** 装载策略：记忆怎么打分、一次装多少。改之前拿历史任务重新编译一遍，看差别再决定。 */
import { h } from "../dom.js";
import { labels, tr, ts } from "../i18n.js";
import { formatTime } from "../model.js";
import { button, empty, field, input, section, tag } from "../ui.js";

const FROM = labels({ project: "这个项目单独设置的", tenant: "跟随租户的设置", default: "系统缺省" });
/** 数字框的键 → 策略里的位置 */
const FIELDS = labels([
	["tokenBudget", "一次最多装多少 token"], ["fullFormMaxTokens", "单条超过多少 token 就只装摘要"], ["minScore", "低于几分不装"], ["recencyHalfLifeDays", "时效半衰期（天）"], ["usagePenalty", "常装却不用的降多少分（只对旧版策略）"], ["indexBudget", "放不下的条目每条一行标题，目录最多多少 token"],
	["weights.structure", "权重：结构关系"], ["weights.keyword", "权重：关键词"], ["weights.vector", "权重：语义相近"], ["weights.recency", "权重：时效"], ["weights.pinned", "权重：人置顶"],
]);
const read = (policy, name) => name.split(".").reduce((o, k) => o?.[k], policy);
const percent = (x) => `${Math.round(x * 1000) / 10}%`;

/** 只交改动过的参数；填得不对时返回说明 */
export function policyChange(policy, values) {
	const change = {};
	for (const [name, label] of FIELDS) {
		const raw = String(values[name] ?? "").trim();
		if (raw === "" || Number(raw) === read(policy, name)) continue;
		if (!Number.isFinite(Number(raw)) || Number(raw) < 0) return { problem: tr`「${label}」要填不小于 0 的数字` };
		if (name.startsWith("weights.")) (change.weights ??= {})[name.slice(8)] = Number(raw);
		else change[name] = Number(raw);
	}
	return Object.keys(change).length ? { change } : { problem: tr`参数没有变化` };
}

function comparison(ctx, c) {
	const kept = (n) => (c.cited.total ? tr`${percent(n / c.cited.total)}（${n}/${c.cited.total}）` : tr`无样本`);
	const { estimate: e, golden: g } = c;
	const delta = e.delta === null ? (e.sample < e.needed ? tr`样本不够（${e.sample}/${e.needed}），不给估计` : tr`装载没有变化，无从估计`)
		: tr`${e.delta > 0 ? "+" : ""}${(e.delta * 100).toFixed(1)} 个百分点（样本 ${e.sample} 个任务）`;
	const line = (name, a, b) => h("tr", null, h("th", { scope: "row" }, name), h("td", { className: "num" }, a), h("td", { className: "num" }, b));
	return h("div", { className: "comparison" },
		h("p", null, c.tasks === 0 ? tr`没有可以回放的历史任务。` : tr`回放了 ${c.tasks} 个历史任务，${c.changed} 个的装载有变化：多装 ${c.added} 条，少装 ${c.dropped} 条。`),
		h("div", { className: "table-wrap" }, h("table", null,
			h("thead", null, h("tr", null, [tr`比什么`, tr`现行`, tr`新的`].map((t) => h("th", null, t)))),
			h("tbody", null,
				line(tr`当时用到过的记忆还在`, kept(c.cited.keptCurrent), kept(c.cited.keptProposed)),
				line(tr`装载 token 合计`, c.tokens.current, c.tokens.proposed),
				line(tr`标注样本：该装的装上了`, percent(g.current.recall), percent(g.proposed.recall)),
				line(tr`标注样本：不该装的装上了`, g.current.violations.length, g.proposed.violations.length)))),
		h("p", null, h("strong", null, tr`一次通过率的估计变化：`), delta, e.observed !== null && h("span", { className: "hint" }, tr` 历史 ${percent(e.observed)}`)),
		h("p", { className: "hint" }, ts(e.method)),
		c.examples.length > 0 && h("details", null, h("summary", null, tr`变化最大的几个任务`), h("ul", null, c.examples.map((x) => h("li", null,
			button(ctx, x.title, () => ctx.go({ view: "task", id: x.taskId }), { kind: "link" }), h("span", { className: "hint" }, tr` 多装 ${x.added}，少装 ${x.dropped}，其中当时用到过 ${x.droppedCited}`))))));
}

export const policyTab = {
	load: (ctx, { project }) => ctx.api.get(`/routing-policy${project === "*" ? "" : `?project=${encodeURIComponent(project)}`}`),
	render(ctx, { policy, from, history }, { project }) {
		const key = `policy:${project}`;
		const fieldKey = (name) => `${key}:${policy.version}:${name}`;
		const resultKey = `${key}:${policy.version}:result`;
		const scope = project === "*" ? {} : { project };
		const values = () => Object.fromEntries(FIELDS.map(([name]) => [name, ctx.draft(fieldKey(name), read(policy, name))]));
		const result = ctx.draft(resultKey, undefined);
		const wanted = policyChange(policy, values());
		// 改过参数就要重新比，不能拿旧的对比结果切换
		const fresh = result && wanted.change && result.for === JSON.stringify(wanted.change);
		const compare = () => {
			// 刚敲完就点时还没来得及重绘，按现在框里的算
			const { problem, change } = policyChange(policy, values());
			if (problem) return ctx.say(problem, "bad");
			return ctx.act(key, async () => {
				const out = await ctx.api.write("/routing-policy/compare", { ...scope, change });
				ctx.setDraft(resultKey, { for: JSON.stringify(change), out });
			});
		};
		const withNote = (rest, body, message) => {
			const note = ctx.draft(`${key}:note`, "").trim();
			if (!note) return ctx.say(tr`写一句为什么`, "bad");
			return ctx.act(key, async () => {
				await ctx.api.write(`/routing-policy/${rest}`, { ...scope, ...body, note });
				ctx.clearDraft(`${key}:note`, resultKey);
				ctx.say(message);
				await ctx.reload();
			});
		};
			// 与服务端同一口径：只拦比现行装进更多的
		const blocked = fresh && result.out.golden.proposed.violations.length > result.out.golden.current.violations.length;
		const custom = history[0]?.policy;
		return h("div", null,
			section(tr`现行参数`, h("p", { className: "hint" }, tr`${FROM[from]} · 版本 ${policy.version}。每次运行的上下文清单都记着当时用的版本。`),
				h("div", { className: "grid-fields" }, FIELDS.map(([name, label]) => field(label, input(ctx, fieldKey(name), { initial: read(policy, name), inputMode: "decimal", maxLength: 12, onInput: () => ctx.render() })))),
				h("div", { className: "row" }, button(ctx, ctx.isBusy(key) ? tr`正在回放` : tr`拿历史任务比一比`, compare, { kind: fresh ? "" : "primary", busyKey: key, key: `${key}:compare` }))),
			result && section(tr`对比结果`,
				!fresh && h("p", { className: "notice warn" }, tr`参数又改过了，下面是改之前的结果，请重新比。`),
				comparison(ctx, result.out),
				blocked && h("p", { className: "notice bad" }, tr`新参数比现行装进更多不该装的记忆，不能切换。`),
				!blocked && result.out.golden.proposed.recall < result.out.golden.current.recall && h("p", { className: "notice warn" }, tr`标注样本里该装的，新参数漏掉得更多。`)),
			(fresh || custom) && section(tr`切换`,
				field(tr`为什么`, input(ctx, `${key}:note`, { maxLength: 500 })),
				h("div", { className: "row" },
					fresh && button(ctx, tr`切换到新参数`, () => withNote("activate", { change: wanted.change }, tr`已切换，之后的运行用新参数。`), { kind: "primary", busyKey: key, disabled: blocked, key: `${key}:activate` }),
					custom && button(ctx, tr`回滚到切换之前`, () => withNote("rollback", {}, tr`已回滚`), { busyKey: key, key: `${key}:rollback` }))),
			section(tr`切换记录`, history.length === 0 ? empty(tr`还没有切换过。`) : h("ul", { className: "plain" }, history.map((v) => h("li", null,
				tag(v.action === "rollback" ? tr`回滚` : tr`切换`), " ", v.policy?.version ?? tr`不再单独设置`, " ", v.note, h("span", { className: "hint" }, ` ${v.by} · ${formatTime(v.at)}`))))));
	},
};
