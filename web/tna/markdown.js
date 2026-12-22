/**
 * 够看产物用的 markdown：标题、段落、列表、代码、表格、引用。解析成数据，由视图建节点，永远不拼标记。
 * 链接只显示文字和地址，不可点——文档是 agent 写的。每块记着原文和行号，留言按块定位。
 */

const FENCE = /^(`{3,}|~{3,})\s*(\S*)/;
const LIST = /^(\s*)([-*+]|\d{1,9}[.)])\s+(.*)$/;
const RULE = /^\s*([-*_])(\s*\1){2,}\s*$/;
const TABLE_RULE = /^\s*\|?\s*:?-+:?\s*(\|\s*:?-+:?\s*)*\|?\s*$/;

const cells = (line) => line.trim().replace(/^\|/, "").replace(/\|$/, "").split("|").map((c) => c.trim());

export function parseBlocks(text, { plain = false } = {}) {
	const lines = text.replace(/\r\n?/g, "\n").split("\n");
	const out = [];
	const push = (block, from, to) => out.push({ ...block, from: from + 1, to: Math.min(to, lines.length), raw: lines.slice(from, to).join("\n") });
	for (let i = 0; i < lines.length;) {
		const line = lines[i];
		if (!line.trim()) {
			i++;
			continue;
		}
		const from = i;
		const more = (stop) => {
			i++;
			while (i < lines.length && lines[i].trim() && !stop?.(lines[i])) i++;
		};
		if (plain) {
			more();
			push({ kind: "text", text: lines.slice(from, i).join("\n") }, from, i);
			continue;
		}
		const fence = FENCE.exec(line);
		const heading = /^(#{1,6})\s+(.*?)\s*#*$/.exec(line);
		if (fence) {
			i++;
			while (i < lines.length && !lines[i].trimStart().startsWith(fence[1])) i++;
			push({ kind: "code", text: lines.slice(from + 1, i).join("\n") }, from, ++i);
		} else if (heading) push({ kind: "heading", level: heading[1].length, text: heading[2] }, from, ++i);
		else if (RULE.test(line)) push({ kind: "rule" }, from, ++i);
		else if (line.trimStart().startsWith(">")) {
			more((l) => !l.trimStart().startsWith(">"));
			push({ kind: "quote", text: lines.slice(from, i).map((l) => l.replace(/^\s*>\s?/, "")).join("\n") }, from, i);
		} else if (LIST.test(line)) {
			const items = [];
			while (i < lines.length && lines[i].trim()) {
				const m = LIST.exec(lines[i]);
				if (m) items.push({ depth: Math.min(4, Math.floor(m[1].replaceAll("\t", "  ").length / 2)), ordered: /\d/.test(m[2]), mark: m[2], text: m[3] });
				else items.at(-1).text += `\n${lines[i].trim()}`;
				i++;
			}
			push({ kind: "list", items }, from, i);
		} else if (line.includes("|") && TABLE_RULE.test(lines[i + 1] ?? "") && (lines[i + 1] ?? "").includes("-")) {
			more((l) => !l.includes("|"));
			push({ kind: "table", head: cells(line), rows: lines.slice(from + 2, i).map(cells) }, from, i);
		} else {
			more((l) => FENCE.test(l) || /^#{1,6}\s/.test(l) || LIST.test(l) || l.trimStart().startsWith(">"));
			push({ kind: "paragraph", text: lines.slice(from, i).join("\n") }, from, i);
		}
	}
	return out;
}

const INLINE = /(`+)([\s\S]+?)\1|\*\*([\s\S]+?)\*\*|!?\[([^\]\n]*)\]\(([^()\s]+)(?:\s+"[^"\n]*")?\)/g;

/** 行内只认代码、粗体、链接 */
export function parseInline(text) {
	const out = [];
	let at = 0;
	for (const m of text.matchAll(INLINE)) {
		if (m.index > at) out.push({ kind: "text", text: text.slice(at, m.index) });
		if (m[2] !== undefined) out.push({ kind: "code", text: m[2] });
		else if (m[3] !== undefined) out.push({ kind: "strong", text: m[3] });
		else out.push({ kind: "link", text: m[4], url: m[5] });
		at = m.index + m[0].length;
	}
	if (at < text.length) out.push({ kind: "text", text: text.slice(at) });
	return out;
}

export const isMarkdown = (path) => /\.(md|mdx|markdown)$/i.test(path);
