/** 追回记录：哪些任务可能建立在一个错的结论上，逐个给结论。 */
import { h } from "../dom.js";
import { tr, ts } from "../i18n.js";
import { formatTime, stateLabel } from "../model.js";
import { button, empty, section, tag } from "../ui.js";

const RESOLVED = { fine: () => tr`仍然没问题`, fix: () => tr`已开修复任务`, rerun: () => tr`带着更正重跑` };

function taskRow(ctx, recall, t) {
	const key = `recall:${recall.id}:${t.taskId}`;
	const act = (action) => ctx.act(key, async () => {
		await ctx.api.write(`/recalls/${encodeURIComponent(recall.id)}`, { taskId: t.taskId, action });
		await ctx.reload();
	});
	const accepted = t.state === "accepted";
	return h("li", { className: "memory-item", data: { task: t.taskId } },
		h("div", { className: "memory-head" },
			tag(t.strength === "cited" ? tr`agent 读过或说用过` : tr`装过，没有用过的迹象`, t.strength === "cited" ? "strong" : ""),
			tag(stateLabel(t.state)),
			t.depth > 1 && tag(tr`经由学到的记忆传过来`),
			button(ctx, t.title, () => ctx.go({ view: "task", id: t.taskId }), { kind: "link", key: `${key}:open` })),
		t.acceptedBy && h("p", { className: "hint" }, tr`${t.acceptedBy} 验收于 ${formatTime(t.acceptedAt)}`),
		t.resolved ? h("p", { className: "hint" }, tr`${RESOLVED[t.resolved.action]()} · ${t.resolved.by} · ${formatTime(t.resolved.at)}`,
			t.resolved.fixTaskId && button(ctx, tr`看修复任务`, () => ctx.go({ view: "task", id: t.resolved.fixTaskId }), { kind: "link", key: `${key}:fixed` }))
			: t.canAct && h("div", { className: "row" },
				button(ctx, tr`仍然没问题`, () => act("fine"), { busyKey: key, key: `${key}:fine` }),
				button(ctx, accepted ? tr`开修复任务` : tr`带着更正重跑`, () => act("fix"), { kind: "primary", busyKey: key, key: `${key}:fix` })));
}

export const recallView = {
	async load(ctx, route) {
		return ctx.api.get(`/recalls/${encodeURIComponent(route.id)}`);
	},
	render(ctx, r) {
		return h("div", { className: "context" },
			h("div", { className: "page-head" }, h("h1", null, tr`追回`),
				h("span", { className: "hint" }, r.cause.kind === "defect" ? tr`一个任务逃逸了缺陷` : r.wrong ? tr`一条记忆被指出是错的` : tr`一条记忆不再适用`)),
			r.causeText && h("blockquote", null, r.causeText),
			r.truncated && h("div", { className: "notice warn" }, tr`只追了 ${r.depthCap} 层，再往后的没有查。`),
			r.tasks.length === 0 ? empty(tr`没有你能看到的受影响任务。`) : h("ul", { className: "memory-list" }, r.tasks.map((t) => taskRow(ctx, r, t))),
			r.hiddenTasks > 0 && h("p", { className: "hint" }, tr`另有 ${r.hiddenTasks} 个任务你看不到。`),
			(r.learned.length > 0 || r.hiddenMemories > 0) && section(tr`从这些任务里学到的记忆`,
				h("ul", { className: "plain" }, r.learned.map((l) => h("li", null, tag(l.demoted ? tr`已退回待确认` : tr`请看一眼`), " ", l.content))),
				r.hiddenMemories > 0 && h("p", { className: "hint" }, tr`另有 ${r.hiddenMemories} 条你看不到。`),
				button(ctx, tr`去记忆库处理`, () => ctx.go({ view: "memory" }), { kind: "link", key: "recall:memory" })),
			r.decisions.length > 0 && section(tr`那个任务里作过的决定`, h("ul", { className: "plain" }, r.decisions.map((d) => h("li", null, `${ts(d.question)} → ${ts(d.choice)} · ${d.by}`)))),
			r.grants.length > 0 && section(tr`靠这些任务攒出来的自动验收授权`,
				h("ul", { className: "plain" }, r.grants.map((g) => h("li", null, `${g.taskType} · ${g.repo}`))),
				button(ctx, tr`去驾驶舱决定要不要收回`, () => ctx.go({ view: "cockpit" }), { kind: "link", key: "recall:grants" })));
	},
};
