/** 批量审阅（PRD R-7）：同类任务合成一张卡。共性改动看一次，差异逐个列；有没看过的必看项就单独审。 */
import { h } from "../dom.js";
import { labels, tr, ts } from "../i18n.js";
import { batchBlocker, cardFacts, splitCommon, stoppers } from "../review-model.js";
import { button, checkbox, lazyBlock, riskChip, tag } from "../ui.js";
import { fileView, loadDiffs } from "./diffview.js";
import { shotsView } from "./shots.js";
import { copyText } from "./proof.js";

export const batchId = (ids) => ids.join(",");
const DONE = labels({ accepted: "已验收", changes_requested: "返工中", cancelled: "已取消" });
/** 提交后的逐条结果；任务会从收件箱消失，结果得留着看 */
const outcomes = new Map();

const sum = (files) => [files.reduce((n, f) => n + f.additions, 0), files.reduce((n, f) => n + f.deletions, 0)];

function commonSection(ctx, id, cards, common) {
	const having = (g) => cards.filter((c) => c.card.changeGroups.some((x) => x.intent === g.intent)).length;
	const intents = cards.flatMap((c) => c.card.changeGroups).filter((g, i, all) => all.findIndex((x) => x.intent === g.intent) === i && having(g) * 2 > cards.length);
	const [plus, minus] = sum(common);
	return h("section", { className: "block" },
		h("div", { className: "block-head still" }, h("span", { className: "block-title" }, tr`共性改动`), h("span", { className: "hint" }, common.every((f) => f.taskIds.length === cards.length) ? tr`${cards.length} 件都这么改，看一次` : tr`多数都这么改，看一次`),
			common.length > 0 && h("span", { className: "counts" }, h("span", { className: "plus" }, `+${plus}`), " ", h("span", { className: "minus" }, `-${minus}`))),
		h("div", { className: "block-body" },
			intents.map((g) => h("p", null, h("strong", null, ts(g.intent)), " ", h("span", { className: "hint" }, ts(g.summary)), having(g) < cards.length && [" ", tag(tr`${cards.length} 件里 ${having(g)} 件`, "quiet")])),
			common.length === 0 ? h("p", { className: "hint" }, tr`没有一模一样的改动，请逐件看下面的差异。`)
				: common.map((f, i) => {
					const key = `common:${id}:${i}`;
					return h("div", null, fileView(ctx, cards[0].card, f, key, ctx.isOpen(key, f.size <= 120)),
						f.taskIds.length < cards.length && h("p", { className: "hint" }, tr`只有这几件是这样：`, cards.filter((c) => f.taskIds.includes(c.card.taskId)).map((c) => c.card.title).join(tr`、`)),
						f.paths.length > 1 && h("p", { className: "hint also-paths" }, tr`各处的路径：`, f.paths.map((p) => h("code", null, p))));
				})));
}

function taskSection(ctx, { card }, files, why, result) {
	const attention = cardFacts(card).filter((f) => f.tone !== "ok");
	const wrong = stoppers(card);
	const pick = `batch:pick:${card.taskId}`;
	return h("section", { className: "block batch-task", data: { task: card.taskId } },
		h("div", { className: "block-head still" },
			result ? null : why ? tag(DONE[card.state] ?? tr`要单独审`, "strong") : checkbox(ctx, pick, tr`一起接受`, true),
			button(ctx, card.title, () => ctx.go({ view: "review", id: card.taskId }), { kind: "link" }), riskChip(card.risk),
			result && h("strong", { className: result.ok ? "ok-text" : "error-text" }, result.ok ? tr`已接受` : tr`未接受：${ts(result.error?.message) ?? tr`未知原因`}`)),
		h("div", { className: "block-body" },
			why && !result && h("p", { className: "hint" }, tr`不在本批：${why}`),
			h("ul", { className: "facts-strip" }, attention.length > 0 ? attention.map((f) => h("li", { className: `fact fact-${f.tone}` }, f.text)) : h("li", { className: "fact fact-ok" }, tr`检查都通过了`)),
			wrong.length > 0 && h("ul", { className: "plain" }, wrong.map((t) => h("li", null, t))),
			card.unverified.length > 0 && h("ul", { className: "unverified" }, card.unverified.map((u) => h("li", null, ts(u)))),
			shotsView(ctx, card),
			files.length === 0 ? h("p", { className: "hint" }, tr`除了共性改动，没有别的。`)
				: [h("h4", null, tr`只有这件有的改动`), files.map((f) => {
					const key = `only:${card.taskId}:${f.path}`;
					return fileView(ctx, card, f, key, ctx.isOpen(key, f.size <= 60));
				})]));
}

export const batchView = {
	async load(ctx, route) {
		const ids = [...new Set(route.id.split(",").filter(Boolean))].slice(0, 50);
		const cards = await Promise.all(ids.map((id) => ctx.api.get(`/tasks/${encodeURIComponent(id)}/card`).catch((err) => {
			// 一件看不了不该挡住其余的
			if (err.status === 404) return undefined;
			throw err;
		})));
		return { cards: cards.filter(Boolean), gone: cards.filter((c) => !c).length };
	},
	render(ctx, { cards, gone }, route) {
		if (cards.length === 0) return h("p", { className: "empty" }, tr`这些任务都看不到了。`);
		const results = outcomes.get(route.id);
		const loaded = cards.map(({ card }) => ({ card, diffs: loadDiffs(ctx, card) }));
		const waiting = loaded.flatMap((l) => l.diffs.parts).find((p) => p.res.state !== "ok");
		const { common, rest } = splitCommon(loaded.map(({ card, diffs }) => ({ taskId: card.taskId, files: diffs.parts.flatMap((p) => p.res.value?.files ?? []) })));
		const why = (card) => batchBlocker(card, ctx.inspection.list(card));
		const eligible = cards.filter(({ card }) => !why(card));
		const picked = eligible.filter(({ card }) => ctx.draft(`batch:pick:${card.taskId}`, true));
		const busyKey = `batch:${route.id}`;
		const accept = () => ctx.act(busyKey, async () => {
			const sent = await ctx.api.write("/batch/accept", { items: picked.map(({ card, version }) => ({ taskId: card.taskId, expectedVersion: version, inspected: ctx.inspection.list(card) })) });
			outcomes.set(route.id, sent.results);
			const ok = sent.results.filter((r) => r.ok).length;
			ctx.say(tr`接受了 ${ok} 件，${sent.results.length - ok} 件没成。`, ok < sent.results.length ? "bad" : "");
			await ctx.reload();
		});
		const bad = eligible.length < cards.length;
		return h("article", { className: "review batch-review" },
			h("div", { className: "review-head" }, h("span", { className: "crumb" }, tr`批量审阅`), h("h1", null, tr`${cards.length} 件同类任务，一张卡看完`), button(ctx, tr`复制链接`, () => copyText(ctx, location.href), { kind: "link" })),
			!results && h("div", { className: `verdict ${bad ? "" : "ok"}` }, h("span", { className: "verdict-answer" }, bad ? tr`${eligible.length} 件能一起接受，${cards.length - eligible.length} 件要单独审` : tr`${cards.length} 件能一起接受`)),
			gone > 0 && h("p", { className: "notice warn" }, tr`${gone} 件已经看不到了。`),
			waiting ? lazyBlock(waiting.res, () => null) : [
				commonSection(ctx, route.id, cards, common),
				h("h2", { className: "batch-title" }, tr`逐件的差异`),
				h("div", { className: "batch-tasks" }, cards.map((c) => taskSection(ctx, c, rest.get(c.card.taskId), why(c.card), results?.find((r) => r.taskId === c.card.taskId)))),
			],
			h("div", { className: "action-bar" }, h("span", { className: "hint" }, tr`每件都会单独记一次验收，各走各的交付。`),
				h("div", { className: "actions" }, button(ctx, tr`回收件箱`, () => ctx.go({ view: "inbox" }), { kind: results ? "primary" : "" }),
					!results && button(ctx, tr`接受选中的 ${picked.length} 件`, accept, { kind: "primary accept", busyKey, key: "accept", disabled: Boolean(waiting) || picked.length === 0 }))));
	},
};
