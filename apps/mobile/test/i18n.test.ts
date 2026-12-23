/** 漏译在这里拦下；和网页共用的词典里已经有的不用再写。 */
import assert from "node:assert/strict";
import { globSync, readFileSync } from "node:fs";
import { join } from "node:path";
import { test } from "node:test";
import ts from "typescript";
import { UI_EN } from "../../../web/tna/locale-en.js";
import { APP_EN } from "../src/locale-en.ts";

const ROOT = join(import.meta.dirname, "..");
const CJK = /[\u3000-\u303f\u4e00-\u9fff\uff00-\uffef]/;
const keyOf = (n: ts.TemplateLiteral): string => (ts.isNoSubstitutionTemplateLiteral(n) ? n.text : n.head.text + n.templateSpans.map((s, i) => `{${i}}${s.literal.text}`).join(""));
/** 拿来比对服务端原文的、只起分隔作用的，不给人看 */
const OTHER = new Set(["项目"]);
const files = ["App.tsx", ...globSync("src/**/*.{ts,tsx}", { cwd: ROOT })].filter((f) => !f.endsWith("locale-en.ts"));

test("界面文案都有英文，都经过 tr；词典没有废键，占位符对得上", () => {
	const used = new Set<string>();
	const raw: string[] = [];
	for (const file of files) {
		const source = ts.createSourceFile(file, readFileSync(join(ROOT, file), "utf8"), ts.ScriptTarget.Latest, true, ts.ScriptKind.TSX);
		const visit = (n: ts.Node, labelled: boolean): void => {
			if (ts.isTaggedTemplateExpression(n) && n.tag.getText() === "tr") {
				used.add(keyOf(n.template));
				if (ts.isTemplateExpression(n.template)) for (const span of n.template.templateSpans) visit(span.expression, labelled);
				return;
			}
			const text = ts.isStringLiteral(n) || ts.isNoSubstitutionTemplateLiteral(n) ? n.text : ts.isTemplateExpression(n) ? keyOf(n) : ts.isJsxText(n) ? n.text : "";
			if (CJK.test(text)) {
				if (labelled) used.add(text);
				else if (!OTHER.has(text)) raw.push(`${file} ${text}`);
			}
			const inside = labelled || (ts.isCallExpression(n) && n.expression.getText() === "labels");
			ts.forEachChild(n, (c) => visit(c, inside));
		};
		visit(source, false);
	}
	assert.deepEqual(raw, []);
	assert.deepEqual([...used].filter((k) => !Object.hasOwn(UI_EN, k) && !Object.hasOwn(APP_EN, k)), []);
	assert.deepEqual(Object.keys(APP_EN).filter((k) => !used.has(k) || Object.hasOwn(UI_EN, k)), []);
	for (const [zh, en] of Object.entries(APP_EN)) for (const slot of en.match(/\{\d+/g) ?? []) assert.ok(zh.includes(slot), `${zh} → ${en}`);
});
