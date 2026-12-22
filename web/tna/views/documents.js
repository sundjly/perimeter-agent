/** 改过的文档按成品样子显示，选一段就能留言。改动所在的段落左侧有标记。 */
import { h, icon } from "../dom.js";
import { tr } from "../i18n.js";
import { isMarkdown, parseBlocks, parseInline } from "../markdown.js";
import { button, input, lazyBlock, tag } from "../ui.js";

const inline = (text) => parseInline(text).map((x) =>
	x.kind === "code" ? h("code", null, x.text) : x.kind === "strong" ? h("strong", null, x.text)
		: x.kind === "link" ? [h("span", { className: "doc-link" }, x.text), h("span", { className: "hint" }, ` (${x.url})`)] : x.text);

function blockNode(b) {
	switch (b.kind) {
		case "heading": return h(`h${Math.min(6, b.level + 2)}`, { className: `doc-h${Math.min(3, b.level)}` }, inline(b.text));
		case "code": return h("pre", null, b.text);
		case "rule": return h("hr", null);
		case "quote": return h("blockquote", null, inline(b.text));
		case "list": return h("ul", { className: "doc-list" }, b.items.map((i) => h("li", { className: `depth-${i.depth}`, data: { mark: i.ordered ? i.mark : "•" } }, inline(i.text))));
		case "table": return h("div", { className: "table-wrap" }, h("table", null, h("thead", null, h("tr", null, b.head.map((c) => h("th", null, inline(c))))), h("tbody", null, b.rows.map((r) => h("tr", null, r.map((c) => h("td", null, inline(c))))))));
		case "text": return h("p", { className: "doc-plain" }, b.text);
		default: return h("p", null, inline(b.text));
	}
}

export const documentNodes = (text, plain = false) => parseBlocks(text, { plain }).map(blockNode);

export const loadDocument = (ctx, card, artifact) => ctx.lazy(`doc:${artifact.id}`, async () => {
	const { text } = await ctx.api.text(`/tasks/${encodeURIComponent(card.taskId)}/artifacts/${encodeURIComponent(artifact.id)}`);
	const plain = !isMarkdown(artifact.title);
	return { path: artifact.title, text, blocks: parseBlocks(text, { plain }) };
});

/** 新版里有增改的行号；没读到 diff 就不标 */
function touchedLines(files, path, repo) {
	const out = new Set();
	for (const f of files ?? []) {
		if (f.path !== path || (f.repo ?? repo) !== repo) continue;
		for (const hunk of f.hunks) for (const l of hunk.lines) if (l.kind === "add") out.add(l.newLine);
	}
	return out;
}

function documentView(ctx, card, artifact, files, addComment, auto) {
	const key = `doc:${artifact.id}`;
	const open = ctx.isOpen(key, auto);
	const res = open && loadDocument(ctx, card, artifact);
	const touched = touchedLines(files, artifact.title, artifact.repo);
	const isTouched = (b) => {
		for (let n = b.from; n <= b.to; n++) if (touched.has(n)) return true;
		return false;
	};
	const row = (b, i) => {
		const rowKey = `${key}:${i}`;
		const writing = ctx.isOpen(rowKey);
		const selector = `block:${i}`;
		const comments = card.comments.filter((c) => c.status === "open" && c.anchor?.artifactId === artifact.id && c.anchor.selector === selector);
		const toggle = () => window.getSelection()?.isCollapsed !== false && ctx.setOpen(rowKey, !writing);
		return h("div", { className: `doc-block${isTouched(b) ? " touched" : ""}${writing ? " picked" : ""}` },
			h("div", { className: "doc-content", on: addComment ? { click: toggle } : {} }, blockNode(b),
				addComment && h("button", { type: "button", className: "icon-btn doc-note", ariaLabel: tr`评论第 ${i + 1} 段`, title: tr`评论第 ${i + 1} 段`, ariaExpanded: String(writing), data: { key: rowKey } }, icon("task"))),
			comments.map((c) => h("p", { className: "line-comment" }, h("strong", null, c.by), " ", c.text)),
			writing && h("div", { className: "comment-form" },
				input(ctx, `${rowKey}:text`, { tagName: "textarea", rows: 2, ariaLabel: tr`对第 ${i + 1} 段的意见`, placeholder: tr`这一段哪里要改` }),
				button(ctx, tr`添加评论`, () => addComment(`${rowKey}:text`, undefined, {
					artifactId: artifact.id, path: artifact.title.slice(0, 1024), selector, quote: b.raw.slice(0, 4000),
				}, () => ctx.setOpen(rowKey, false)), { kind: "primary", busyKey: `comment:${card.taskId}` })));
	};
	return h("div", { className: "file doc" },
		h("button", { type: "button", className: "file-head", ariaExpanded: String(open), data: { key }, on: { click: () => ctx.setOpen(key, !open) } },
			h("span", { className: "path" }, artifact.title), tag(tr`成品`)),
		res && h("div", { className: "doc-body" },
			lazyBlock(res, (doc) => [doc.blocks.map(row), artifact.meta?.truncated && h("p", { className: "warn-text" }, tr`文档太长，这里只有前一部分。`)])));
}

export function documentsView(ctx, card, files, addComment) {
	const docs = card.artifacts.filter((a) => a.kind === "document" && a.meta?.path && a.blob !== undefined);
	if (docs.length === 0) return null;
	return h("div", { className: "docs" }, h("h4", null, tr`改过的文档`), h("p", { className: "hint" }, addComment ? tr`左侧有竖线的是改过的段落。点一段就能留言。` : tr`左侧有竖线的是改过的段落。`),
		docs.map((a, i) => documentView(ctx, card, a, files, addComment, docs.length <= 2 && i === 0)));
}
