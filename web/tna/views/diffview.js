/** 改动查看：按意图分组，点行号留言，大文件分段渲染。 */
import { changedParts, groupByIntent, mergeIdentical, parseUnifiedDiff } from "../diff.js";
import { h } from "../dom.js";
import { labels, tr } from "../i18n.js";
import { CAUSE_LABELS } from "../model.js";
import { unguarded } from "../review-model.js";
import { button, input, lazyBlock, select, tag } from "../ui.js";

const CHUNK = 300;
const AUTO_OPEN = 120;
const FILE_STATUS = labels({ added: "新增", deleted: "删除", renamed: "改名", modified: "" });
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
			const origin = { artifactId: artifact.id, taskId: artifact.taskId, repo: artifact.repo, title: artifact.title };
			return { files: parseUnifiedDiff(text).map((f) => ({ ...f, ...origin })), truncated };
		}),
	}));
	return { parts, ready: parts.every((p) => p.res.state === "ok") };
}

export function diffView(ctx, card, children, diffs, addComment) {
	const waiting = diffs.parts.find((p) => p.res.state !== "ok");
	if (waiting) return lazyBlock(waiting.res, () => null);
	const files = mergeIdentical(diffs.parts.flatMap((p) => p.res.value.files));
	const name = (s) => [children.find((t) => t.id === s.taskId)?.title, s.repo].filter(Boolean).join(" · ") || s.title;
	// 只来自一处时文件头不用写出处
	const several = new Set(files.flatMap((f) => f.sources.map(name))).size > 1;
	let opened = 0;
	const groups = groupByIntent(card.changeGroups, files);
	// 各处一模一样的部分单独放最前面：看一次就够，后面只剩各自不同的地方
	const common = files.filter((f) => f.sources.length > 1);
	if (common.length > 0) {
		for (const g of groups) g.files = g.files.filter((f) => !common.includes(f));
		groups.splice(0, groups.length, { intent: tr`相同的改动`, summary: tr`几个子任务改得一模一样，看一次即可。`, files: common, missing: [] },
			...groups.filter((g) => g.files.length > 0 || g.missing.length > 0));
	}
	return h("div", { className: "diff" },
		diffs.parts.some((p) => p.res.value.truncated) && h("p", { className: "warn-text" }, tr`改动太大，这里只显示了前一部分。接受前请在分支上看完整内容。`),
		groups.map((g) => h("div", { className: "intent" },
			h("h4", null, g.intent),
			h("p", { className: "hint" }, g.summary),
			g.missing.length > 0 && files.length > 0 && h("p", { className: "hint" }, tr`说明里提到但没有改动内容：${g.missing.join(tr`、`)}`),
			g.files.map((f) => {
				const auto = f.size <= AUTO_OPEN && opened + f.size <= 400;
				const key = `file:${f.artifactId}:${f.path}`;
				const open = ctx.isOpen(key, auto);
				if (open) opened += f.size;
				const [from, ...also] = several ? [...new Set(f.sources.map(name))] : [];
				return fileView(ctx, card, f, key, open, addComment, from, also);
			}))));
}

export function fileView(ctx, card, file, key, open, addComment, from, also) {
	return h("div", { className: "file" },
		h("button", { type: "button", className: "file-head", ariaExpanded: String(open), data: { key }, on: { click: () => ctx.setOpen(key, !open) } },
			h("span", { className: "path" }, file.status === "renamed" ? `${file.oldPath} → ${file.path}` : file.path),
			from && h("span", { className: "origin" }, from),
			FILE_STATUS[file.status] && tag(FILE_STATUS[file.status]),
			h("span", { className: "counts" }, h("span", { className: "plus" }, `+${file.additions}`), " ", h("span", { className: "minus" }, `-${file.deletions}`))),
		also?.length > 0 && h("p", { className: "also" }, tr`同样的改动也在：${also.join(tr`、`)}`),
		open && fileBody(ctx, card, file, key, addComment));
}

function fileBody(ctx, card, file, key, addComment) {
	if (file.binary) return h("p", { className: "hint" }, tr`二进制文件，无法在这里显示。`);
	const limit = ctx.draft(`${key}:limit`, CHUNK);
	const rows = [];
	const loose = unguarded(card, file.repo);
	let shown = 0;
	for (const [hi, hunk] of file.hunks.entries()) {
		if (shown >= limit) break;
		rows.push(h("div", { className: "hunk" }, hunk.header));
		const changed = changedParts(hunk.lines);
		for (const [li, line] of hunk.lines.entries()) {
			if (shown++ >= limit) break;
			rows.push(lineRow(ctx, card, file, `${key}:${hi}:${li}`, line, addComment, line.kind === "add" && loose.get(`${file.path}:${line.newLine}`), changed.get(line)));
		}
	}
	return h("div", { className: "file-body" },
		file.notes.length > 0 && h("pre", { className: "notes" }, file.notes.join("\n")),
		h("div", { className: "code", data: { scroll: key } }, h("div", { className: "code-inner" }, rows)),
		file.size > limit && button(ctx, tr`再显示 ${Math.min(CHUNK, file.size - limit)} 行（还有 ${file.size - limit} 行）`, () => {
			ctx.setDraft(`${key}:limit`, limit + CHUNK);
			ctx.render();
		}, { kind: "quiet", key: `${key}:more` }));
}

/** 续行比本行缩进再多两格。行首空白单独成块，制表符宽度才不受悬挂缩进影响；文字内容原样不变 */
function codeCell(text, changed) {
	const indent = /^[ \t]*/.exec(text)[0];
	const piece = (from, to) => {
		const [a, b] = (changed ?? [0, 0]).map((i) => Math.min(Math.max(i, from), to));
		return b > a ? [text.slice(from, a), h("span", { className: "changed" }, text.slice(a, b)), text.slice(b, to)] : [text.slice(from, to)];
	};
	const columns = [...indent].reduce((n, c) => (c === "\t" ? n + 4 - (n % 4) : n + 1), 0);
	// 缩进很深时封顶，窄屏上续行还得有地方写
	return h("code", { vars: { "--hang": `${Math.min(columns, 16) + 2}ch` } },
		indent && h("span", { className: "indent" }, piece(0, indent.length)), piece(indent.length, text.length));
}

function lineRow(ctx, card, file, key, line, addComment, loose, changed) {
	const number = line.newLine ?? line.oldLine;
	const comments = card.comments.filter((c) => file.artifactIds.includes(c.anchor?.artifactId) && c.anchor.path === file.path
		&& c.anchor.line === number && (c.anchor.quote === undefined || c.anchor.quote === quoteOf(line)));
	const open = ctx.isOpen(key);
	// 手机上行号太小点不准，整行都能点
	const narrow = window.matchMedia("(max-width: 640px)").matches;
	const toggle = () => addComment && window.getSelection()?.isCollapsed !== false && ctx.setOpen(key, !open);
	const row = h("div", { className: `line ${line.kind}${loose ? " loose" : ""}`, on: { click: toggle } },
		narrow || !addComment ? h("span", { className: "lineno" }, number)
			: h("button", { type: "button", className: "lineno", ariaLabel: tr`评论第 ${number} 行`, ariaExpanded: String(open), data: { key } }, number),
		h("span", { className: "sign" }, SIGN[line.kind]),
		codeCell(line.text, changed),
		loose && h("span", { className: "loose-note", title: loose.to ? tr`改成「${loose.to}」，检查照样通过` : tr`删掉它，检查照样通过` }, tr`改坏了没人发现`));
	if (!open && comments.length === 0) return row;
	const textKey = `${key}:text`;
	return h("div", null, row,
		comments.map((c) => h("p", { className: c.status === "withdrawn" ? "line-comment withdrawn" : "line-comment" },
			c.status === "withdrawn" && tr`已撤回 · `, h("strong", null, c.by), " ", c.text)),
		open && h("div", { className: "comment-form" },
			input(ctx, textKey, { tagName: "textarea", rows: 2, ariaLabel: tr`对第 ${number} 行的意见`, placeholder: tr`这一行哪里要改` }),
			select(ctx, `${key}:cause`, [["", tr`原因（可选）`], ...Object.entries(CAUSE_LABELS)], { ariaLabel: tr`原因` }),
			button(ctx, tr`添加评论`, () => addComment(textKey, `${key}:cause`, {
				artifactId: file.artifactId, path: file.path, line: number, quote: quoteOf(line),
			}, () => ctx.setOpen(key, false)), { busyKey: `comment:${card.taskId}` })));
}
