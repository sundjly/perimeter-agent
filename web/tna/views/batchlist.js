/** 一屏里逐条过记忆：勾选、就地改措辞、一次处理。导入初稿、文档里消失的条目、清理队列都用它。 */
import { h } from "../dom.js";
import { tr, ts } from "../i18n.js";
import { formatTime, SOURCE_LABELS } from "../model.js";
import { button, checkbox, input, tag } from "../ui.js";

/** 接口一次最多收这么多 */
const CHUNK = 200;
const PAGE = 50;

/**
 * actions：[动作, 按钮文字, 按钮样式]。editable 时改过的措辞随「confirm」一起提交。
 * 逐条生效：不成的留在原处并写明原因。
 */
export function batchList(ctx, { key, entries, actions, editable = false, note }) {
	const pickKey = (id) => `${key}:pick:${id}`;
	const textKey = (id) => `${key}:text:${id}`;
	const failures = ctx.draft(`${key}:failed`, {});
	const mine = entries.filter((e) => e.canDecide);
	const picked = mine.filter((e) => ctx.draft(pickKey(e.id), false));
	const pickAll = (on) => {
		for (const e of mine) ctx.setDraft(pickKey(e.id), on);
		ctx.render();
	};
	const run = (action) => ctx.act(key, async () => {
		const items = picked.map((e) => {
			const text = editable && action === "confirm" ? ctx.draft(textKey(e.id), e.content).trim() : e.content;
			return { id: e.id, action, ...(text && text !== e.content ? { content: text } : {}) };
		});
		const failed = {};
		let done = 0;
		for (let i = 0; i < items.length; i += CHUNK) {
			const out = await ctx.api.write("/memories/batch", { items: items.slice(i, i + CHUNK) });
			done += out.done.length;
			for (const id of out.done) ctx.clearDraft(pickKey(id), textKey(id));
			for (const f of out.failed) failed[f.id] = f.message;
		}
		ctx.setDraft(`${key}:failed`, failed);
		const bad = Object.keys(failed).length;
		await ctx.reload();
		ctx.say(bad ? tr`处理了 ${done} 条，${bad} 条没成，原因写在条目下面。` : tr`处理了 ${done} 条。`, bad ? "bad" : "");
	});
	const limit = ctx.draft(`${key}:limit`, PAGE);
	return h("div", { className: "batchlist" },
		mine.length > 0 && h("div", { className: "row batch-tools" },
			button(ctx, picked.length === mine.length ? tr`全不选` : tr`全选`, () => pickAll(picked.length !== mine.length), { key: `${key}:all` }),
			actions.map(([action, text, kind]) => button(ctx, picked.length ? tr`${text}（${picked.length}）` : text, () => run(action), { kind, busyKey: key, disabled: picked.length === 0, key: `${key}:${action}` }))),
		h("ul", { className: "batch-items" }, entries.slice(0, limit).map((e) => {
			const editing = ctx.isOpen(`${key}:edit:${e.id}`);
			const text = ctx.draft(textKey(e.id), e.content);
			return h("li", { className: "batch-item", data: { item: e.id } },
				h("div", { className: "batch-line" },
					e.canDecide && checkbox(ctx, pickKey(e.id), h("span", { className: "sr-only" }, tr`选中这条`)),
					h("div", { className: "batch-body" },
						editing
							? input(ctx, textKey(e.id), { tagName: "textarea", rows: 3, maxLength: 8192, initial: e.content, ariaLabel: tr`改措辞` })
							: h("p", { className: "memory-content" }, text, text !== e.content && [" ", tag(tr`已改`, "accent")]),
						h("p", { className: "hint" }, tr`${SOURCE_LABELS[e.source.kind] ?? e.source.kind} · ${e.source.ref} · 更新于 ${formatTime(e.updatedAt)}`, note?.(e)),
						e.source.quote && e.source.quote.trim() !== e.content.trim() && h("details", null, h("summary", null, tr`看原文`), h("blockquote", null, e.source.quote)),
						failures[e.id] && h("p", { className: "error-text", role: "alert" }, tr`没有处理：${ts(failures[e.id])}`)),
					editable && e.canDecide && button(ctx, editing ? tr`改好了` : tr`改措辞`, () => ctx.setOpen(`${key}:edit:${e.id}`, !editing), { kind: "quiet", ariaExpanded: String(editing), key: `${key}:edit:${e.id}` })));
		})),
		entries.length > limit && button(ctx, tr`再看 ${Math.min(PAGE, entries.length - limit)} 条`, () => {
			ctx.setDraft(`${key}:limit`, limit + PAGE);
			ctx.render();
		}, { kind: "quiet", key: `${key}:more` }));
}
