/** 改动查看：按意图分组，点行号留言，大文件分段渲染。 */
import { groupByIntent, parseUnifiedDiff } from "../diff.js";
import { h } from "../dom.js";
import { CAUSE_LABELS } from "../model.js";
import { button, input, lazyBlock, select, tag } from "../ui.js";

const CHUNK = 300;
const AUTO_OPEN = 120;
const FILE_STATUS = { added: "新增", deleted: "删除", renamed: "改名", modified: "" };
const SIGN = { add: "+", del: "-", context: " " };
/** 锚点里引用的原文；服务端限长 */
const quoteOf = (line) => (SIGN[line.kind] + line.text).slice(0, 4000);

/** 读取卡片里全部 diff 产物。ready 为假时「变更」区块不算看过 */
export function loadDiffs(ctx, card) {
	const base = `/tasks/${encodeURIComponent(card.taskId)}/artifacts/`;
	const parts = card.artifacts.filter((a) => a.kind === "diff").map((artifact) => ({
		artifact,
		res: ctx.lazy(`diff:${artifact.id}`, async () => {
			const { text, truncated } = await ctx.api.text(base + encodeURIComponent(artifact.id));
			return { files: parseUnifiedDiff(text).map((f) => ({ ...f, artifactId: artifact.id })), truncated };
		}),
	}));
	return { parts, ready: parts.every((p) => p.res.state === "ok") };
}

export function diffView(ctx, card, diffs, addComment) {
	const waiting = diffs.parts.find((p) => p.res.state !== "ok");
	if (waiting) return lazyBlock(waiting.res, () => null);
	const files = diffs.parts.flatMap((p) => p.res.value.files);
	let opened = 0;
	const groups = groupByIntent(card.changeGroups, files);
	return h("div", { className: "diff" },
		diffs.parts.some((p) => p.res.value.truncated) && h("p", { className: "warn-text" }, "改动太大，这里只显示了前一部分。接受前请在分支上看完整内容。"),
		groups.map((g) => h("div", { className: "intent" },
			h("h4", null, g.intent),
			h("p", { className: "hint" }, g.summary),
			g.missing.length > 0 && files.length > 0 && h("p", { className: "hint" }, `说明里提到但没有改动内容：${g.missing.join("、")}`),
			g.files.map((f) => {
				const auto = f.size <= AUTO_OPEN && opened + f.size <= 400;
				const key = `file:${f.artifactId}:${f.path}`;
				const open = ctx.isOpen(key, auto);
				if (open) opened += f.size;
				return fileView(ctx, card, f, key, open, addComment);
			}))));
}

function fileView(ctx, card, file, key, open, addComment) {
	return h("div", { className: "file" },
		h("button", { type: "button", className: "file-head", ariaExpanded: String(open), data: { key }, on: { click: () => ctx.setOpen(key, !open) } },
			h("span", { className: "path" }, file.status === "renamed" ? `${file.oldPath} → ${file.path}` : file.path),
			FILE_STATUS[file.status] && tag(FILE_STATUS[file.status]),
			h("span", { className: "counts" }, h("span", { className: "plus" }, `+${file.additions}`), " ", h("span", { className: "minus" }, `-${file.deletions}`))),
		open && fileBody(ctx, card, file, key, addComment));
}

function fileBody(ctx, card, file, key, addComment) {
	if (file.binary) return h("p", { className: "hint" }, "二进制文件，无法在这里显示。");
	const limit = ctx.draft(`${key}:limit`, CHUNK);
	const rows = [];
	let shown = 0;
	for (const [hi, hunk] of file.hunks.entries()) {
		if (shown >= limit) break;
		rows.push(h("div", { className: "hunk" }, hunk.header));
		for (const [li, line] of hunk.lines.entries()) {
			if (shown++ >= limit) break;
			rows.push(lineRow(ctx, card, file, `${key}:${hi}:${li}`, line, addComment));
		}
	}
	return h("div", { className: "file-body" },
		file.notes.length > 0 && h("pre", { className: "notes" }, file.notes.join("\n")),
		h("div", { className: "code", data: { scroll: key } }, h("div", { className: "code-inner" }, rows)),
		file.size > limit && button(ctx, `再显示 ${Math.min(CHUNK, file.size - limit)} 行（还有 ${file.size - limit} 行）`, () => {
			ctx.setDraft(`${key}:limit`, limit + CHUNK);
			ctx.render();
		}, { kind: "quiet", key: `${key}:more` }));
}

function lineRow(ctx, card, file, key, line, addComment) {
	const number = line.newLine ?? line.oldLine;
	const comments = card.comments.filter((c) => c.anchor?.artifactId === file.artifactId && c.anchor.path === file.path
		&& c.anchor.line === number && (c.anchor.quote === undefined || c.anchor.quote === quoteOf(line)));
	const open = ctx.isOpen(key);
	// 手机上只看不逐行评论：行高做不到可靠点按，深度审阅留给桌面
	const narrow = window.matchMedia("(max-width: 640px)").matches;
	const toggle = () => !narrow && window.getSelection()?.isCollapsed !== false && ctx.setOpen(key, !open);
	const row = h("div", { className: `line ${line.kind}`, on: { click: toggle } },
		narrow ? h("span", { className: "lineno" }, number)
			: h("button", { type: "button", className: "lineno", ariaLabel: `评论第 ${number} 行`, ariaExpanded: String(open), data: { key } }, number),
		h("span", { className: "sign" }, SIGN[line.kind]),
		h("code", null, line.text));
	if (!open && comments.length === 0) return row;
	const textKey = `${key}:text`;
	return h("div", null, row,
		comments.map((c) => h("p", { className: "line-comment" }, h("strong", null, c.by), " ", c.text)),
		open && h("div", { className: "comment-form" },
			input(ctx, textKey, { tagName: "textarea", rows: 2, ariaLabel: `对第 ${number} 行的意见`, placeholder: "这一行哪里要改" }),
			select(ctx, `${key}:cause`, [["", "原因（可选）"], ...Object.entries(CAUSE_LABELS)], { ariaLabel: "原因" }),
			button(ctx, "添加评论", () => addComment(textKey, `${key}:cause`, {
				artifactId: file.artifactId, path: file.path, line: number, quote: quoteOf(line),
			}, () => ctx.setOpen(key, false)), { busyKey: `comment:${card.taskId}` })));
}
