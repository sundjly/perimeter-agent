/** 只看改动就能挑出来的：跳过、整份删掉、期望换了、断言没了；格式化、挪动、改名不冤枉人。 */
import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { after, test } from "node:test";
import { bentTests } from "../src/tna/evidence/bent.ts";
import { parseDiff } from "../src/tna/review/diff.ts";

const dir = mkdtempSync(join(tmpdir(), "tna-bent-"));
after(() => rmSync(dir, { recursive: true, force: true }));
function bent(before: string, now: string | null, name = "a.test.js") {
	writeFileSync(join(dir, "old"), before);
	writeFileSync(join(dir, "new"), now ?? "");
	let text = "";
	try {
		execFileSync("git", ["diff", "--no-index", "--no-color", "old", "new"], { cwd: dir, encoding: "utf8" });
	} catch (err) {
		text = (err as { stdout: string }).stdout;
	}
	const files = parseDiff(text.replaceAll("a/old", `a/${name}`).replaceAll("b/new", `b/${name}`));
	if (now === null) for (const f of files) { f.newPath = null; f.status = "deleted"; }
	return bentTests(files, () => true).map((b) => [b.kind, b.line, b.from, b.to, ...(b.count === undefined ? [] : [b.count])]);
}
const wrap = (...body: string[]) => `test("a", () => {\n${body.map((l) => `\t${l}\n`).join("")}});\n`;

test("期望的值换了；字面上不像的也对得上", () => {
	assert.deepEqual(bent(wrap("expect(rows.length).toBe(20);"), wrap("expect(rows.length).toBe(50000);")), [["value", 2, "expect(rows.length).toBe(20);", "expect(rows.length).toBe(50000);"]]);
	assert.deepEqual(bent(wrap("assert.throws(() => withdraw(100, 200));"), wrap("assert.equal(withdraw(100, 120), -20);")), [["value", 2, "assert.throws(() => withdraw(100, 200));", "assert.equal(withdraw(100, 120), -20);"]]);
	assert.deepEqual(bent("def test_a():\n    assert fee(1) == 8\n", "def test_a():\n    assert fee(1) == 9\n", "test_a.py")[0]![0], "value");
	assert.equal(bent("func TestA(t *testing.T) {\n\tif Fee(1) != 0 {\n", "func TestA(t *testing.T) {\n\tif Fee(1) != 8 {\n", "a_test.go")[0]![0], "value");
});
test("跳过：各种写法都认得；本来就跳过的、放开的不算", () => {
	const body = wrap("expect(a).toBe(1);");
	for (const to of ["test.skip(", "xit(", "it.only(", "test.todo("]) assert.deepEqual(bent(body, body.replace("test(", to)).map((b) => b[0]), ["skipped"], to);
	assert.deepEqual(bent("def test_a():\n    assert a\n", "@pytest.mark.skip\ndef test_a():\n    assert a\n", "test_a.py"), [["skipped", 1, "", "@pytest.mark.skip"]]);
	assert.deepEqual(bent(body.replace("test(", "test.skip("), body), []);
	assert.deepEqual(bent(body.replace("test(", "test.skip("), body.replace('test("a"', 'test.skip("b"')), []);
	assert.deepEqual(bent(body, `${body}// it.skip( 以后再说\n`), []);
});
test("整份删掉：说清原有几条断言；断言没了、没有断言的用例没了", () => {
	assert.deepEqual(bent(wrap("expect(a).toBe(1);", "expect(b).toBe(2);"), null), [["file", 1, "", "", 2]]);
	assert.deepEqual(bent(wrap("expect(a).toBe(1);", "expect(b).toBe(2);"), wrap("expect(a).toBe(1);")), [["removed", 3, "expect(b).toBe(2);", ""]]);
	assert.deepEqual(bent(`${wrap("run();")}test("b", () => {\n\tboot();\n});\n`, wrap("run();")), [["removed", 4, 'test("b", () => {', ""]]);
	assert.equal(bent(`${wrap("expect(a).toBe(1);")}test("b", () => {\n\texpect(c).toBe(3);\n});\n`, wrap("expect(a).toBe(1);")).length, 1, "用例和它的断言只说一次");
});
test("不冤枉人：格式化、挪动、只加不减、用例改名、写在字符串里的字", () => {
	const body = wrap("expect(a).toBe('x');", "expect(b).toBe(2);");
	assert.deepEqual(bent(body, wrap('expect(a).toBe("x")', "expect(b).toBe(2)")), []);
	assert.deepEqual(bent(body, wrap("expect(b).toBe(2);", "expect(a).toBe('x');")), []);
	assert.deepEqual(bent(body, wrap("expect(a).toBe('x');", "expect(b).toBe(2);", "expect(c).toBe(3);")), []);
	assert.deepEqual(bent(body, body.replace('test("a"', 'test("更清楚的名字"')), []);
	assert.deepEqual(bent(wrap("expect(oldName(1)).toBe(2);"), wrap("expect(newName(1)).toBe(2);")).map((b) => b[0]), ["rewrite"]);
	assert.deepEqual(bent(wrap("assert.equal(a(), SEVEN);"), wrap("assert.strictEqual(a(), SEVEN);")).map((b) => b[0]), ["rewrite"]);
	assert.deepEqual(bent(wrap("assert.equal(a(), SEVEN);"), wrap("assert.ok(a());")).map((b) => b[0]), ["value"], "放宽了就不只是换写法");
	assert.deepEqual(bent('const s = "should assert things";\n', 'const s = "other";\n'), []);
});
