/** 集成：和外部系统的连接通不通、最近一次同步、哪里出了错。 */
import { h } from "../dom.js";
import { labels, tr, ts } from "../i18n.js";
import { formatTime } from "../model.js";
import { button, empty, section, tag } from "../ui.js";
import { PROVIDERS } from "./release.js";

const GROUPS = labels({ delivery: "代码托管", requirement: "需求来源", hook: "触发器" });
const STATUS = labels({ ok: "正常", error: "有问题", waiting: "还没有动静" });
const LINKED = labels({ delivery: "个没合并的 PR", requirement: "个需求" });

function card(ctx, c) {
	const busyKey = `integration:${c.id}`;
	const mayRetry = ctx.me.admin || Boolean(ctx.project(c.project)?.isOwner);
	const retry = () => ctx.act(busyKey, async () => {
		const { connection } = await ctx.api.write(`/integrations/${encodeURIComponent(c.id)}/retry`, {});
		ctx.say(connection.status === "error" ? tr`还是没有成功，原因见下方。` : tr`已重试。`, connection.status === "error" ? "bad" : undefined);
		await ctx.reload();
	});
	return h("li", { className: "panel-card connection", data: { id: c.id } },
		h("div", { className: "row" }, h("strong", null, c.name), tag(STATUS[c.status] ?? c.status, c.status === "error" ? "bad" : c.status === "ok" ? "ok" : ""),
			// 没出错也能点：配置刚改好时不想等下一轮。触发器是对方推过来的，没有积压就没什么可重试
			mayRetry && (c.kind !== "hook" || c.status === "error") && button(ctx, c.kind === "requirement" ? tr`立即同步` : tr`重试`, retry, { busyKey, key: busyKey })),
		h("p", { className: "hint" }, [PROVIDERS[c.provider] ?? c.provider, ctx.project(c.project)?.name ?? c.project, c.linked !== undefined && `${c.linked} ${LINKED[c.kind] ?? ""}`,
			c.lastAt ? tr`最近一次 ${formatTime(c.lastAt)}` : ""].filter(Boolean).join(" · ")),
		c.error && h("p", { className: "error-text" }, tr`${ts(c.error)}（${formatTime(c.errorAt)}）`),
		c.problems.length > 0 && h("ul", { className: "plain" }, c.problems.map((p) => h("li", null,
			p.taskId ? button(ctx, p.label, () => ctx.go({ view: "task", id: p.taskId }), { kind: "link" }) : h("span", null, ts(p.label)),
			h("span", { className: "error-text" }, ` ${ts(p.error)}`)))));
}

export const integrationsView = {
	load: (ctx) => ctx.api.get("/integrations"),
	refresh: () => 15_000,
	render(ctx, { connections }) {
		return h("div", { className: "integrations" },
			h("div", { className: "page-head" }, h("h1", null, tr`集成`)),
			connections.length === 0 ? empty(tr`还没有连接外部系统。在配置文件里给仓库加 github、给项目加 requirements，或加一个 webhook。`)
				: Object.entries(GROUPS).map(([kind, name]) => {
					// 比界面新的服务端可能有不认识的类别：归到最后一组，不能让一条出错的连接看不见
					const list = connections.filter((c) => (Object.hasOwn(GROUPS, c.kind) ? c.kind : "hook") === kind);
					return list.length > 0 && section(name, h("ul", { className: "connections" }, list.map((c) => card(ctx, c))));
				}));
	},
};
