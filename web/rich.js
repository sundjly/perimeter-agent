/** W9：消息富渲染的纯解析器（无 DOM、无协议依赖，node --test 可直接单测）。
 * 只支持一个安全子集：``` 围栏代码块（带语言标签）、`行内代码`、**粗体**、
 * 无序/有序列表、段落换行。刻意不支持链接与图片 —— 外链/跟踪像素是注入面，
 * CSP 也不允许。输出是结构化 token 树，token 里只有纯文本字符串，不存在任何
 * HTML 解释：<script>、<img onerror>、javascript: 一律原样当文本；DOM 组装
 * 由 app.js 用 createElement + textContent 完成。 */

/** 行内解析：`行内代码` 与 **粗体**，二者不嵌套（标记内部不再解析其余标记）。
 * 未闭合的标记原样保留为文本 —— 宁可显示原文也不吞字 */
export function parseSpans(text) {
	const spans = [];
	let rest = text;
	while (rest) {
		const codeAt = rest.indexOf("`");
		const boldAt = rest.indexOf("**");
		// 取更早出现的标记；两者都不存在 → 剩余全是纯文本
		if (codeAt === -1 && boldAt === -1) {
			spans.push({ kind: "text", text: rest });
			break;
		}
		const useBold = boldAt !== -1 && (codeAt === -1 || boldAt < codeAt);
		if (useBold) {
			if (boldAt > 0) spans.push({ kind: "text", text: rest.slice(0, boldAt) });
			const end = rest.indexOf("**", boldAt + 2);
			if (end === -1) {
				spans.push({ kind: "text", text: rest.slice(boldAt) });
				break;
			}
			const inner = rest.slice(boldAt + 2, end);
			if (inner) spans.push({ kind: "bold", text: inner });
			rest = rest.slice(end + 2);
		} else {
			if (codeAt > 0) spans.push({ kind: "text", text: rest.slice(0, codeAt) });
			const end = rest.indexOf("`", codeAt + 1);
			if (end === -1) {
				spans.push({ kind: "text", text: rest.slice(codeAt) });
				break;
			}
			const inner = rest.slice(codeAt + 1, end);
			if (inner) spans.push({ kind: "code", text: inner });
			rest = rest.slice(end + 1);
		}
	}
	return spans;
}

const FENCE_OPEN = /^```(.*)$/;
const FENCE_CLOSE = /^```\s*$/;
const UNORDERED = /^\s*[-*+]\s+/;
const ORDERED = /^\s*\d+[.)]\s+/;

/** 块级解析：围栏代码块优先，其次列表（同类标记连续行为一项，标记类型变化即
 * 另起列表），其余连续非空行归入段落（段落内换行保留）。未闭合围栏到文本
 * 末尾都算代码。语言标签取 info string 的首个词 */
export function parseRich(text) {
	const blocks = [];
	const lines = String(text).split("\n");
	let paragraph = [];
	const flushParagraph = () => {
		if (paragraph.length) {
			blocks.push({ kind: "p", lines: paragraph.map(parseSpans) });
			paragraph = [];
		}
	};
	let i = 0;
	while (i < lines.length) {
		const fence = lines[i].match(FENCE_OPEN);
		if (fence) {
			flushParagraph();
			const body = [];
			i++;
			while (i < lines.length && !FENCE_CLOSE.test(lines[i])) {
				body.push(lines[i]);
				i++;
			}
			blocks.push({ kind: "code", lang: fence[1].trim().split(/\s+/)[0] ?? "", text: body.join("\n") });
			i++; // 闭合 ```（未闭合时越界，无害）
			continue;
		}
		if (UNORDERED.test(lines[i]) || ORDERED.test(lines[i])) {
			flushParagraph();
			const ordered = ORDERED.test(lines[i]);
			const items = [];
			while (i < lines.length) {
				const marker = ordered ? lines[i].match(ORDERED) : lines[i].match(UNORDERED);
				if (!marker) break;
				items.push({ spans: parseSpans(lines[i].slice(marker[0].length)) });
				i++;
			}
			blocks.push({ kind: "list", ordered, items });
			continue;
		}
		if (lines[i].trim() === "") {
			flushParagraph();
			i++;
			continue;
		}
		paragraph.push(lines[i]);
		i++;
	}
	flushParagraph();
	return blocks;
}
