import assert from "node:assert/strict";
import { test } from "node:test";
import { parseRich, parseSpans } from "../web/rich.js";

/**
 * W9：消息富渲染纯解析器的单测。被测对象是 web/rich.js —— 无 DOM、无协议依赖。
 * 解析器只输出结构化 token 树（纯文本字符串），不存在任何 HTML 解释：
 * 断言按树形 deepEqual 钉住，多一个字段/少一个字段都会红。
 */

test("纯文本单段，行内无标记时只有 text span", () => {
	assert.deepEqual(parseRich("你好，世界"), [
		{ kind: "p", lines: [[{ kind: "text", text: "你好，世界" }]] },
	]);
});

test("段落换行：连续行同段（br 语义），空行分段", () => {
	const blocks = parseRich("第一行\n第二行\n\n第三行");
	assert.equal(blocks.length, 2);
	assert.deepEqual(blocks[0], { kind: "p", lines: [[{ kind: "text", text: "第一行" }], [{ kind: "text", text: "第二行" }]] });
	assert.deepEqual(blocks[1], { kind: "p", lines: [[{ kind: "text", text: "第三行" }]] });
});

test("行内代码与粗体：按出现顺序切分 span", () => {
	assert.deepEqual(parseSpans("前 **粗** 中 `代` 后"), [
		{ kind: "text", text: "前 " },
		{ kind: "bold", text: "粗" },
		{ kind: "text", text: " 中 " },
		{ kind: "code", text: "代" },
		{ kind: "text", text: " 后" },
	]);
});

test("嵌套边界：粗体里的反引号、代码里的 ** 都保持字面", () => {
	assert.deepEqual(parseSpans("**内含 ` 反引号**"), [{ kind: "bold", text: "内含 ` 反引号" }]);
	assert.deepEqual(parseSpans("`内含 ** 星号`"), [{ kind: "code", text: "内含 ** 星号" }]);
});

test("未闭合的粗体/行内代码原样保留为文本，不吞字", () => {
	assert.deepEqual(parseSpans("a **未闭合"), [
		{ kind: "text", text: "a " },
		{ kind: "text", text: "**未闭合" },
	]);
	assert.deepEqual(parseSpans("b `未闭合"), [
		{ kind: "text", text: "b " },
		{ kind: "text", text: "`未闭合" },
	]);
});

test("围栏代码块：语言标签取 info string 首词，内容逐字保留", () => {
	assert.deepEqual(parseRich("```ts\nconst a = 1;\n```"), [
		{ kind: "code", lang: "ts", text: "const a = 1;" },
	]);
	// 代码内容里的标记与尖括号都是纯文本
	assert.deepEqual(parseRich("```\n**不是粗体** <b>不是标签</b>\n```"), [
		{ kind: "code", lang: "", text: "**不是粗体** <b>不是标签</b>" },
	]);
});

test("未闭合围栏：到文本末尾都算代码", () => {
	assert.deepEqual(parseRich("```js\nconst a = 1;\nconst b = 2;"), [
		{ kind: "code", lang: "js", text: "const a = 1;\nconst b = 2;" },
	]);
});

test("列表：无序/有序/标记类型变化即另起列表；项内行内标记生效", () => {
	const blocks = parseRich("- a `x`\n- b\n1. c\n2) d");
	assert.deepEqual(blocks, [
		{ kind: "list", ordered: false, items: [{ spans: [{ kind: "text", text: "a " }, { kind: "code", text: "x" }] }, { spans: [{ kind: "text", text: "b" }] }] },
		{ kind: "list", ordered: true, items: [{ spans: [{ kind: "text", text: "c" }] }, { spans: [{ kind: "text", text: "d" }] }] },
	]);
});

test("组合：段落、列表、代码块共存且顺序稳定", () => {
	const [para, list, code, tail] = parseRich("段\n- 项\n```\ncode\n```\n尾段");
	assert.equal(para?.kind, "p");
	assert.equal(list?.kind, "list");
	assert.equal(code?.kind, "code");
	assert.equal(tail?.kind, "p");
	assert.equal(parseRich("段\n- 项\n```\ncode\n```\n尾段").length, 4);
});

test("恶意输入：HTML/事件属性/伪链接全部原样当文本，token 树里无任何标记语义", () => {
	const hostile = '<script>alert(1)</script>\n\n<img src=x onerror=alert(1)>\n\n[点我](javascript:location="#")';
	const blocks = parseRich(hostile);
	// deepEqual 钉死整棵树：只允许 text/code/bold 三种 span，text 之外没有任何字段
	// 能携带 href/src/事件 —— 恶意串只能作为 text 的字面内容出现
	assert.deepEqual(blocks, [
		{ kind: "p", lines: [[{ kind: "text", text: "<script>alert(1)</script>" }]] },
		{ kind: "p", lines: [[{ kind: "text", text: "<img src=x onerror=alert(1)>" }]] },
		{ kind: "p", lines: [[{ kind: "text", text: "[点我](javascript:location=\"#\")" }]] },
	]);
	// token 树 JSON 序列化后不存在 HTML 解释所需的结构（标签/属性键）
	const json = JSON.stringify(blocks);
	assert.ok(!/"(tag|attrs?|href|src|html)"\s*:/.test(json), "token 树不得携带可解释为 HTML 的结构字段");
});

test("空输入与空标记", () => {
	assert.deepEqual(parseRich(""), []);
	assert.deepEqual(parseRich("****"), [{ kind: "p", lines: [[]] }], "空粗体不产出 span");
});
