import { h } from "../dom.js";
import { batchEligibility, categoryLabel, formatDuration, verdictView } from "../model.js";
import { button, empty, riskChip, tag } from "../ui.js";
import { decisionPanel } from "./decision.js";

const batches = new Map();

const openRoute = (item) =>
	item.category === "review" ? { view: "review", id: item.taskId }
		: item.id.startsWith("contract:") ? { view: "contract", id: item.taskId }
			: { view: "task", id: item.taskId };

function row(ctx, item) {
	const project = ctx.project(item.project)?.name ?? item.project;
	// 审阅和契约的请求语是固定的，认任务靠标题
	const titleFirst = item.category === "review" || item.id.startsWith("contract:");
	const [lead, sub] = titleFirst ? [item.title, item.ask] : [item.ask, item.title];
	return h("li", { className: "item", data: { id: item.id } },
		h("button", { type: "button", className: "item-row", data: { row: "1", key: `row:${item.id}` }, on: { click: () => ctx.go(openRoute(item)) } },
			h("span", { className: "item-ask" }, lead),
			h("span", { className: "item-title" }, sub),
			h("span", { className: "item-meta" },
				tag(categoryLabel(item.category), item.category === "exception" ? "strong" : ""),
				item.risk && riskChip(item.risk),
				h("span", null, project),
				item.blocking > 0 && h("strong", null, `阻塞 ${item.blocking} 个任务`),
				h("span", null, `已等 ${formatDuration(Date.now() - item.since)}`))),
		item.decision && decisionPanel(ctx, item.taskId, item.decision));
}

async function loadBatch(ctx, key, group) {
	batches.set(key, { loading: true });
	ctx.render();
	try {
		const cards = await Promise.all(group.taskIds.map((id) => ctx.api.get(`/tasks/${encodeURIComponent(id)}/card`)));
		batches.set(key, { cards });
	} catch (err) {
		batches.delete(key);
		ctx.say(err.message, "bad");
	}
	ctx.render();
}

function batchPanel(ctx, group) {
	const key = JSON.stringify(group.taskIds);
	const batch = batches.get(key);
	const head = h("div", { className: "batch-head" },
		h("span", null, `${ctx.project(group.project)?.name ?? group.project} · ${group.taskIds.length} 个同类任务（${group.taskType}）`),
		!batch?.cards && button(ctx, batch?.loading ? "读取中" : "一起看结论", () => loadBatch(ctx, key, group), { disabled: batch?.loading }));
	if (!batch?.cards) return h("li", { className: "batch" }, head);
	const eligible = batch.cards.filter((c) => !batchEligibility(c.card));
	const accept = () => ctx.act(`batch:${key}`, async () => {
		// 能进批量的卡片没有必看区块，inspected 如实为空
		const items = eligible.map((c) => ({ taskId: c.card.taskId, expectedVersion: c.version, inspected: [] }));
		const { results } = await ctx.api.write("/batch/accept", { items });
		batches.set(key, { cards: batch.cards, results });
		await ctx.reload();
	});
	const list = h("ul", { className: "batch-list" }, batch.cards.map(({ card }) => {
		const result = batch.results?.find((r) => r.taskId === card.taskId);
		const why = batchEligibility(card);
		const verdict = verdictView(card);
		return h("li", null,
			h("button", { type: "button", className: "link", on: { click: () => ctx.go({ view: "review", id: card.taskId }) } }, card.title),
			riskChip(card.risk),
			h("span", { className: `verdict-small ${verdict.tone}` }, verdict.text),
			result ? h("strong", { className: result.ok ? "ok-text" : "error-text" }, result.ok ? "已接受" : `未接受：${result.error?.message ?? "未知原因"}`)
				: why && h("span", { className: "hint" }, `不在本批：${why}`));
	}));
	return h("li", { className: "batch" }, head, list,
		!batch.results && h("div", { className: "row" },
			button(ctx, `接受这 ${eligible.length} 个`, accept, { kind: "primary", busyKey: `batch:${key}`, disabled: eligible.length === 0 })));
}

export const inboxView = {
	load: (ctx) => ctx.api.get("/inbox"),
	render(ctx, data) {
		const done = [...batches].filter(([key, b]) => b.results && !data.groups.some((g) => JSON.stringify(g.taskIds) === key));
		const groups = [
			...data.groups.map((g) => batchPanel(ctx, g)),
			// 提交后分组会从服务端消失，结果仍要能逐条看到
			...done.map(([key]) => batchPanel(ctx, { taskIds: JSON.parse(key), project: batches.get(key).cards[0].card.project ?? "", taskType: "批量结果" })),
		];
		return h("div", { className: "inbox" },
			h("div", { className: "page-head" },
				h("h1", null, "收件箱"),
				h("span", { className: "hint" }, `${data.items.length} 件等你 · 今日打断 ${data.interruptsToday}/${data.interruptLimit}`)),
			data.items.length === 0
				? empty("没有要你处理的事。在上面写一句话可以交办新任务。")
				: h("ul", { className: "items" }, data.items.map((i) => row(ctx, i))),
			groups.length > 0 && h("section", { className: "section" }, h("h2", null, "可以一起处理"), h("ul", { className: "batches" }, groups)),
			data.digest.length > 0 && h("details", {
				className: "digest", open: ctx.isOpen("digest"),
				on: { toggle: (e) => e.target.open !== ctx.isOpen("digest") && ctx.setOpen("digest", e.target.open) },
			},
				h("summary", null, `定时摘要（${data.digest.length}）`),
				h("ul", { className: "items" }, data.digest.map((i) => row(ctx, i)))));
	},
};
