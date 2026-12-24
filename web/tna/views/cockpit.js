import { h } from "../dom.js";
import { labels, tr, ts } from "../i18n.js";
import { AUTONOMY_LABELS, doneCount, formatMetric, formatSample, formatTime, formatUsd, progressText, STATE_LABELS, stateLabel } from "../model.js";
import { button, empty, field, input, section, tag } from "../ui.js";

const GRANT = labels({ active: "生效", revoked: "已撤销", downgraded: "已降级" });
const PROPOSAL = labels({ auto_accept: "自动验收", default_criterion: "默认验收标准", memory: "记忆" });

function stat(name, value, extra) {
	return h("div", { className: "stat" }, h("span", { className: "stat-name" }, name), h("strong", null, value), extra);
}

function rollback(ctx, key, title, body) {
	const open = ctx.isOpen(key);
	const reasonKey = `${key}:reason`;
	return h("span", { className: "rollback" },
		button(ctx, title, () => ctx.setOpen(key, !open), { ariaExpanded: String(open), key }),
		open && h("span", { className: "panel inline" },
			field(tr`回滚原因`, input(ctx, reasonKey)),
			button(ctx, tr`确定回滚`, () => {
				const reason = ctx.draft(reasonKey, "").trim();
				if (!reason) return ctx.say(tr`写一下原因`, "bad");
				return ctx.act("rollback", async () => {
					await ctx.api.write("/grants/rollback", { ...body, reason });
					ctx.clearDraft(reasonKey);
					ctx.setOpen(key, false);
					ctx.say(tr`已回滚`);
					await ctx.reload();
				});
			}, { kind: "danger", busyKey: "rollback" })));
}

function proposal(ctx, p) {
	const key = `proposal:${p.id}`;
	const textKey = `${key}:text`;
	const memory = p.kind === "memory" && typeof p.payload.content === "string";
	const editable = memory && p.status === "open";
	const resolve = (action) => ctx.act(key, async () => {
		await ctx.api.write(`/proposals/${encodeURIComponent(p.id)}/${action}`, action === "confirm" && editable ? { content: ctx.draft(textKey, p.payload.content) } : undefined);
		ctx.say(action === "confirm" ? tr`已确认生效` : tr`已忽略`);
		await ctx.reload();
	});
	return h("li", { className: "proposal", data: { id: p.id } },
		h("p", null, tag(PROPOSAL[p.kind] ?? p.kind), " ", h("strong", null, ts(p.summary))),
		h("p", { className: "hint" }, tr`${p.taskType} · ${p.repo} · 依据 ${p.evidenceTaskIds.length} 个任务：`,
			p.evidenceTaskIds.map((id) => button(ctx, id, () => ctx.go({ view: "task", id }), { kind: "link" }))),
		// 确认的就是这份内容（可能含要执行的命令），必须原样完整给人看
		memory ? [
			editable ? field(tr`记成什么`, input(ctx, textKey, { tagName: "textarea", rows: 2, maxLength: 8192, initial: p.payload.content }), tr`可以改成以后都适用的说法，确认后进入项目记忆。`) : h("p", { className: "memory-content" }, p.payload.content),
			h("p", { className: "hint" }, tr`${p.payload.author} 的原话：${p.payload.quote ?? p.payload.content}`),
		] : h("pre", { className: "payload" }, JSON.stringify(p.payload, null, 2)),
		p.status === "open" ? h("div", { className: "row" },
			button(ctx, tr`确认生效`, () => resolve("confirm"), { kind: "primary", busyKey: key, key: `${key}:confirm` }),
			button(ctx, tr`忽略`, () => resolve("dismiss"), { busyKey: key }))
			: h("p", { className: "hint" }, p.status === "confirmed" ? tr`已由 ${p.resolvedBy} 确认` : tr`已由 ${p.resolvedBy} 忽略`));
}

const proposalSection = (ctx, proposals) => section(tr`待确认的提议（${proposals.filter((p) => p.status === "open").length}）`,
	proposals.length === 0 ? empty(tr`暂时没有提议。`) : h("ul", { className: "plain proposals" }, proposals.map((p) => proposal(ctx, p))));

function grantSection(ctx, grants) {
	const confirmers = [...new Set(grants.filter((g) => g.status === "active").map((g) => g.confirmedBy))];
	return section(tr`自主授权`,
		grants.length === 0 ? empty(tr`还没有授权，所有结果都由人审。`) : h("ul", { className: "plain" }, grants.map((g) => h("li", { className: "grant" },
			h("span", null, tag(GRANT[g.status] ?? g.status, g.status === "active" ? "accent" : ""), ` ${g.taskType} · ${g.repo} · ${AUTONOMY_LABELS[g.level] ?? g.level}`,
				h("span", { className: "hint" }, tr` 抽检 ${Math.round(g.sampleRate * 100)}% · ${g.confirmedBy} 于 ${formatTime(g.confirmedAt)} 确认${g.statusReason ? ` · ${ts(g.statusReason)}` : ""}`)),
			g.status === "active" && rollback(ctx, `rb:${g.id}`, tr`回滚`, { by: "unit", taskType: g.taskType, repo: g.repo })))),
		confirmers.length > 0 && h("div", { className: "row" },
			confirmers.map((c) => rollback(ctx, `rb:by:${c}`, tr`回滚 ${c} 确认的全部`, { by: "confirmer", confirmer: c })),
			rollback(ctx, "rb:all", tr`全部回滚`, { by: "all" })));
}

/** 驾驶舱只放最要紧的几个；全部指标、走势和口径在度量页 */
const HEADLINES = ["voah", "cycle_ms", "first_pass_rate", "r3_missed", "escaped_defect_rate", "interrupts_per_day"];

export const cockpitView = {
	async load(ctx) {
		// 授权与提议只给项目负责人和管理员；403 表示本人没有这一块，不是页面出错
		const governed = (path) => ctx.api.get(path).catch((err) => {
			if (err.status !== 403) throw err;
		});
		const [cockpit, metrics, grants, proposals] = await Promise.all([ctx.api.get("/cockpit"), ctx.api.get("/metrics"), governed("/grants"), governed("/proposals")]);
		return { cockpit, metrics, grants: grants?.grants, proposals: proposals?.proposals };
	},
	render(ctx, { cockpit, metrics, grants, proposals }) {
		const task = (t) => button(ctx, t.title, () => ctx.go({ view: "task", id: t.id }), { kind: "link" });
		return h("div", { className: "cockpit" },
			h("div", { className: "page-head" }, h("h1", null, tr`驾驶舱`)),
			h("div", { className: "stats" },
				stat(tr`进行中`, cockpit.active),
				stat(tr`等人处理`, cockpit.waitingOnHuman),
				stat(tr`执行槽`, `${cockpit.slots.used}/${cockpit.slots.total}`, h("progress", { max: cockpit.slots.total || 1, value: cockpit.slots.used, ariaLabel: tr`执行槽占用` })),
				stat(tr`今日花费`, formatUsd(cockpit.spend.todayUsd), h("span", { className: "hint" }, tr`累计 ${formatUsd(cockpit.spend.totalUsd)}`))),
			h("p", { className: "states" }, Object.keys(STATE_LABELS).filter((s) => cockpit.byState[s]).map((s) => tag(`${stateLabel(s)} ${cockpit.byState[s]}`))),
			section(tr`需求进度`, cockpit.requirements.length === 0 ? empty(tr`没有进行中的需求。`) : h("ul", { className: "plain" }, cockpit.requirements.map((r) => h("li", { className: "requirement" },
				task(r.task),
				h("progress", { max: r.progress.total || 1, value: doneCount(r.progress), ariaLabel: tr`子任务完成进度` }),
				h("span", { className: "hint" }, progressText(r.progress)))))),
			section(tr`阻塞中`, cockpit.blocked.length === 0 ? empty(tr`没有阻塞。`) : h("ul", { className: "plain" }, cockpit.blocked.map((b) => h("li", null, task(b.task), h("span", { className: "hint" }, ` ${ts(b.reason)}`))))),
			section(tr`指标`, h("div", { className: "table-wrap" }, h("table", null,
				h("thead", null, h("tr", null, [tr`指标`, tr`当前`, tr`目标`, tr`样本`].map((t) => h("th", null, t)))),
				h("tbody", null, metrics.items.filter((m) => HEADLINES.includes(m.id)).map((m) => h("tr", null,
					h("th", { scope: "row" }, ts(m.label), m.pending && h("span", { className: "hint block-hint" }, tr`尚未校准：${ts(m.pending)}`), m.note && h("span", { className: "hint block-hint" }, ts(m.note))),
					h("td", { className: m.value === null ? "nodata" : "num" }, formatMetric(m)),
					h("td", null, ts(m.target) ?? "—"),
					h("td", { className: "num" }, formatSample(m))))))), h("p", null, button(ctx, tr`看全部指标与走势`, () => ctx.go({ view: "metrics" }), { kind: "link" }))),
			proposals && proposalSection(ctx, proposals),
			grants && grantSection(ctx, grants));
	},
};
