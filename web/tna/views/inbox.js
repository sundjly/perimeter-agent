import { writeClipboard } from "../browser.js";
import { h, icon } from "../dom.js";
import { labels, tr, ts } from "../i18n.js";
import { batchEligibility, categoryLabel, CATEGORY_LABELS, formatDuration, formatTime, inboxRoute, toneOf, verdictView } from "../model.js";
import { button, empty, field, input, riskChip } from "../ui.js";
import { batchId } from "./batch.js";
import { decisionPanel } from "./decision.js";
import { dismissKey, practiceCard } from "./practice.js";

const batches = new Map();

const RETRY_FAILED = labels({ conflict: "远端内容有冲突", failed: "分支还没推上去", manual: "无法确认有没有推上去，请到远端看一下" });

/** 卡住的交付：再推一次，或声明自己已经处理掉了 */
function deliveryActions(ctx, item) {
	const key = `delivery:${item.id}`;
	const reasonKey = `${key}:reason`;
	const path = (action) => `/tasks/${encodeURIComponent(item.taskId)}/delivery/${action}`;
	const { repo } = item.delivery;
	const retry = () => ctx.act(key, async () => {
		const { pending } = await ctx.api.write(path("retry"), { repo });
		// 尝试结束后还挂在收件箱里，就是没成
		const left = pending ? undefined : (await ctx.api.get("/inbox")).items.find((i) => i.id === item.id);
		if (pending) ctx.say(tr`还在推送，结果稍后出现在收件箱。`);
		else if (left) ctx.say(tr`重试没有成功：${RETRY_FAILED[left.delivery?.status] ?? tr`请看任务详情`}。`, "bad");
		else ctx.say(tr`已推送成功。`);
		await ctx.reload();
	});
	const abandon = () => {
		const reason = ctx.draft(reasonKey, "").trim();
		if (!reason) return ctx.say(tr`写一下是怎么处理的`, "bad");
		return ctx.act(key, async () => {
			await ctx.api.write(path("abandon"), { repo, reason });
			ctx.clearDraft(reasonKey);
			ctx.say(tr`已记下，不再自动推送。`);
			await ctx.reload();
		});
	};
	const open = ctx.isOpen(key);
	return h("div", { className: "item-actions" },
		h("div", { className: "row" },
			button(ctx, tr`重试`, retry, { busyKey: key, key: `${key}:retry` }),
			button(ctx, tr`已人工处理`, () => ctx.setOpen(key, !open), { ariaExpanded: String(open), key: `${key}:abandon` })),
		open && h("div", { className: "panel" },
			field(tr`怎么处理的`, input(ctx, reasonKey)),
			button(ctx, tr`确定`, abandon, { kind: "primary", busyKey: key })));
}

/** 契约套了模板又没有疑问：要确认的内容就地摊开，看过再一键确认 */
function quickConfirm(ctx, item) {
	const key = `quick:${item.id}`;
	const q = item.quickConfirm;
	const open = ctx.isOpen(key);
	const confirm = () => ctx.act(key, async () => {
		await ctx.api.write(`/tasks/${encodeURIComponent(item.taskId)}/confirm`, { expectedVersion: q.expectedVersion });
		ctx.say(tr`契约已确认，开始执行。`);
		await ctx.reload();
	});
	return h("div", { className: "item-actions" },
		h("div", { className: "row" },
			h("span", { className: "hint" }, tr`按模板「${q.template}」起草，${q.criteria.length} 条验收标准`),
			button(ctx, tr`看内容并确认`, () => ctx.setOpen(key, !open), { ariaExpanded: String(open), key })),
		open && h("div", { className: "panel" },
			h("ul", null, q.criteria.map((c) => h("li", null, ts(c)))),
			q.constraints.length > 0 && h("p", { className: "hint" }, tr`约束：${q.constraints.join(tr`；`)}`),
			h("div", { className: "row" },
				button(ctx, tr`确认并开始`, confirm, { kind: "primary", busyKey: key, key: `${key}:go` }),
				button(ctx, tr`打开契约修改`, () => ctx.go(inboxRoute(item)), { kind: "quiet" }))));
}

function row(ctx, item) {
	const project = ctx.project(item.project)?.name ?? item.project;
	// 审阅和契约的请求语是固定的，认任务靠标题
	const titleFirst = item.category === "review" || item.id.startsWith("contract:");
	const [lead, sub] = titleFirst ? [item.title, ts(item.ask)] : [ts(item.ask), item.title];
	return h("li", { className: "item", data: { id: item.id } },
		h("button", { type: "button", className: "item-row", data: { row: "1", key: `row:${item.id}` }, on: { click: () => ctx.go(inboxRoute(item)) } },
			h("span", { className: "item-ask" }, lead),
			h("span", { className: "item-title" }, sub),
			h("span", { className: "item-meta" },
				h("span", { className: `ask ask-${toneOf(item.category, ["decision", "review", "exception", "notice"])}` }, categoryLabel(item.category)),
				item.risk && riskChip(item.risk),
				h("span", null, project),
				item.blocking > 0 && h("strong", null, tr`阻塞 ${item.blocking} 个任务`),
				h("span", null, tr`已等 ${formatDuration(Date.now() - item.since)}`),
				item.category === "review" && ["R2", "R3"].includes(item.risk) && h("span", { className: "phone-only" }, tr`建议到电脑上审`))),
		item.decision && decisionPanel(ctx, item.taskId, item.decision),
		item.quickConfirm && quickConfirm(ctx, item),
		item.delivery && deliveryActions(ctx, item));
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
		h("span", null, tr`${ctx.project(group.project)?.name ?? group.project} · ${group.taskIds.length} 个同类任务（${group.taskType}）`),
		h("span", { className: "row" }, group.taskIds.length > 1 && !batch?.results && button(ctx, tr`合成一张卡审`, () => ctx.go({ view: "batch", id: batchId(group.taskIds) }), { kind: "primary" }), !batch?.cards && button(ctx, batch?.loading ? tr`读取中` : tr`一起看结论`, () => loadBatch(ctx, key, group), { disabled: batch?.loading })));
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
			result ? h("strong", { className: result.ok && !result.calibration ? "ok-text" : "error-text" }, result.calibration ? tr`这是校准：里面埋了一处缺陷，你接受了它。${ts(result.calibration.explanation)}` : result.ok ? tr`已接受` : tr`未接受：${ts(result.error?.message) ?? tr`未知原因`}`)
				: why && h("span", { className: "hint" }, tr`不在本批：${why}`));
	}));
	return h("li", { className: "batch" }, head, list,
		!batch.results && h("div", { className: "row" },
			button(ctx, tr`接受这 ${eligible.length} 个`, accept, { kind: "primary", busyKey: `batch:${key}`, disabled: eligible.length === 0 })));
}

/** 按类别看；只有一类时不出现 */
function categoryChips(ctx, items, picked) {
	const counts = Object.keys(CATEGORY_LABELS).map((c) => [c, items.filter((i) => i.category === c).length]).filter(([, n]) => n > 0);
	if (counts.length < 2) return null;
	const chip = (value, text, n) => h("button", {
		type: "button", className: "chip", ariaPressed: String(picked === value), data: { key: `inbox:only:${value}` },
		on: {
			click: () => {
				ctx.setDraft("inbox:only", value);
				ctx.render();
			},
		},
	}, text, h("span", { className: "chip-count" }, n));
	return h("div", { className: "chips", role: "group", ariaLabel: tr`按类别看` }, chip("", tr`全部`, items.length), counts.map(([c, n]) => chip(c, categoryLabel(c), n)));
}

/** `tna try` 的练习：哪些是演的、哪些是真的，都写明白。窄屏默认只占一行，点开看全文 */
const practiceNote = (ctx) => {
	const open = ctx.isOpen("practice");
	const copy = () => writeClipboard("npx tna-cli").then(() => ctx.say(tr`已复制`), () => {
		// 手动复制要看得见那行命令
		ctx.setOpen("practice", true);
		ctx.say(tr`无法自动复制，请选中文字后手动复制。`, "bad");
	});
	return h("div", { className: open ? "notice practice open" : "notice practice" },
		h("strong", null, tr`这是练习`),
		h("button", { type: "button", className: "practice-toggle", ariaExpanded: String(open), data: { key: "practice:toggle" }, on: { click: () => ctx.setOpen("practice", !open) } },
			tr`这是练习`, icon("down")),
		button(ctx, [tr`复制`, h("code", null, "npx tna-cli")], copy, { kind: "practice-copy", key: "practice:copy-compact" }),
		h("span", null, tr`示例仓库里三件事同时在进行。agent 照剧本走，会犯错；策略、测试、改动和审阅都是真的。关掉就什么都不留。`),
		h("span", { className: "row" }, tr`用在自己的仓库里：`, h("code", null, "npx tna-cli"),
			button(ctx, tr`复制`, copy, { kind: "quiet", key: "practice:copy" })));
};

export const inboxView = {
	async load(ctx) {
		const data = await ctx.api.get("/inbox");
		if (ctx.route.view === "inbox") {
			ctx.shareInbox(data.items, data.digest);
			// 地址里的类别只在刚进来时用一次，之后以人点的为准
			const from = ctx.route.id ?? "";
			if (from && ctx.draft("inbox:from", "") !== from) ctx.setDraft("inbox:only", from);
			ctx.setDraft("inbox:from", from);
		}
		return data;
	},
	render(ctx, data) {
		const only = ctx.draft("inbox:only", "");
		// 选中的那一类处理完了就回到全部
		const picked = data.items.some((i) => i.category === only) ? only : "";
		const items = data.items.filter((i) => !picked || i.category === picked);
		const done = [...batches].filter(([key, b]) => b.results && !data.groups.some((g) => JSON.stringify(g.taskIds) === key));
		const groups = [
			...data.groups.map((g) => batchPanel(ctx, g)),
			// 提交后分组会从服务端消失，结果仍要能逐条看到
			...done.map(([key]) => batchPanel(ctx, { taskIds: JSON.parse(key), project: batches.get(key).cards[0].card.project ?? "", taskType: tr`批量结果` })),
		];
		const beyond = (data.practiceOnly ?? []).filter((p) => !ctx.draft(dismissKey(p.taskId), ""));
		return h("div", { className: "inbox" },
			// 下面已经有带命令的卡片时，顶上那条练习说明就不重复了
			ctx.me.practice && beyond.length === 0 && practiceNote(ctx),
			h("div", { className: "page-head" },
				h("h1", null, tr`收件箱`),
				h("span", { className: "hint" }, tr`${data.items.length} 件等你 · 今日打断 ${data.interruptsToday}/${data.interruptLimit}`)),
			data.budget && h("div", { className: "notice warn" }, h("strong", null, tr`本月账单已到预算的 ${Math.round(data.budget.ratio * 100)}%`), button(ctx, tr`看账单`, () => ctx.go({ view: "admin", id: "billing" }), { kind: "link" })),
			data.quietUntil && h("p", { className: "hint" }, tr`免打扰到 ${formatTime(data.quietUntil)}：可以等的都放在下面的摘要里。`),
			beyond.length > 0 && h("ul", { className: "items practice-rows" }, beyond.map((p) => h("li", null, practiceCard(ctx, p.taskId, p.goal, () => ctx.go({ view: "task", id: p.taskId }))))),
			categoryChips(ctx, data.items, picked),
			data.items.length === 0
				? empty(tr`没有要你处理的事。在下面写一句话可以交办新任务。`)
				: h("ul", { className: "items" }, items.map((i) => row(ctx, i))),
			groups.length > 0 && h("section", { className: "section" }, h("h2", null, tr`可以一起处理`), h("ul", { className: "batches" }, groups)),
			data.digest.length > 0 && h("details", {
				className: "digest", open: ctx.isOpen("digest"),
				on: { toggle: (e) => e.target.open !== ctx.isOpen("digest") && ctx.setOpen("digest", e.target.open) },
			},
				h("summary", null, tr`定时摘要（${data.digest.length}）`, data.nextDigestAt && h("span", { className: "hint" }, tr`${formatTime(data.nextDigestAt)} 一起放出`)),
				h("ul", { className: "items" }, data.digest.map((i) => row(ctx, i)))));
	},
};
