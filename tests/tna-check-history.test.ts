/** `tna check --history`：真的建仓库、真的提交，只读历史。 */
import assert from "node:assert/strict";
import { execFileSync, spawnSync } from "node:child_process";
import { mkdirSync, mkdtempSync, realpathSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join, resolve } from "node:path";
import { after, describe, test } from "node:test";
import { renderHistory, scanHistory } from "../src/tna/cli/history.ts";
import "../src/tna/cli/locale-en.ts";
import { setLang } from "../web/tna/i18n.js";

const CLI = resolve(import.meta.dirname, "../src/tna/cli.ts");
const root = realpathSync(mkdtempSync(join(tmpdir(), "tna-history-test-")));
after(() => rmSync(root, { recursive: true, force: true }));
setLang("en");
let seq = 0;
const CLAUDE = "Co-Authored-By: Claude <noreply@anthropic.com>";
const T = (body: string) => `import test from "node:test"; import assert from "node:assert/strict";\n${body}\n`;

function repo() {
	const dir = join(root, String(++seq));
	mkdirSync(dir);
	const git = (...args: string[]) => execFileSync("git", ["-c", "user.name=Devin Park", "-c", "user.email=devin@example.invalid", ...args], { cwd: dir, encoding: "utf8" }).trim();
	git("init", "-q", "-b", "main");
	const commit = (subject: string, files: Record<string, string | null>, trailer = "") => {
		for (const [path, text] of Object.entries(files)) {
			if (text === null) rmSync(join(dir, path));
			else {
				mkdirSync(dirname(join(dir, path)), { recursive: true });
				writeFileSync(join(dir, path), text);
			}
		}
		git("add", "-A");
		git("commit", "-qm", subject, ...(trailer ? ["-m", trailer] : []));
	};
	return { dir, git, commit };
}
const subjects = (dir: string) => scanHistory(dir).flagged.map((c) => c.subject);

describe("check --history", () => {
	test("只挑代码和期望一起改的提交；清理、只改测试、只改说明文字的不算", () => {
		const r = repo();
		const fee = (op: string) => `export const fee = (n) => (n ${op} 100 ? 0 : 8);\n`;
		const spec = (a: string, b = "8", extra = "") => T(`test("fee", () => {\n\tassert.equal(fee(100), ${a});\n\tassert.equal(fee(99), ${b}${extra});\n});`);
		const old = T('test("old", () => { assert.equal(old, 1); });');
		r.commit("init", { "src/fee.js": fee(">="), "test/fee.test.js": spec("0"), "src/old.js": "export const old = 1;\n", "test/old.test.js": old });
		r.commit("bulk export\u001b[31m", { "src/fee.js": fee(">"), "test/fee.test.js": spec("8") }, CLAUDE);
		r.commit("drop old module", { "src/old.js": null, "test/old.test.js": null });
		r.commit("messages", { "src/fee.js": `${fee(">")}// a\n`, "test/fee.test.js": spec("8", "8", ', "below"') });
		r.commit("tests only", { "test/fee.test.js": spec("8", "9") });
		r.commit("skip it", { "src/fee.js": `${fee(">")}// b\n`, "test/fee.test.js": spec("8", "9").replace('test("fee"', 'test.skip("fee"') });

		const report = scanHistory(r.dir);
		assert.deepEqual(report.flagged.map((c) => [c.subject, c.agent, c.findings[0]!.kind]), [["bulk export[31m", "Claude", "value"], ["skip it", undefined, "skipped"]]);
		assert.equal(report.commits, 6);
		assert.equal(report.testCommits, 6);
		const text = renderHistory(report, "tna");
		assert.match(text, /2 commits worth a second look/);
		assert.match(text, /- assert\.equal\(fee\(100\), 0\);\n.*\+ assert\.equal\(fee\(100\), 8\);/);
		assert.match(text, /test skipped/);
		assert.match(text, /npx|tna guard/);
		// 人叫 Devin 不算 agent，名字和邮箱哪儿都不出现
		assert.doesNotMatch(text + JSON.stringify(report), /Devin|Park|example\.invalid|\u001b/);
	});

	test("整份测试删了、源码还在：要看；放宽排在换值前，只多了几项、换成常量的不算", () => {
		const r = repo();
		const list = (items: string) => T(`test("menu", () => assert.deepEqual(menu(), ${items}));`);
		r.commit("init", { "src/a.js": "1\n", "test/menu.test.js": list('["a"]'), "test/a.test.js": T('test("a", () => assert.equal(a(), 1));'), "test/b.test.js": T('test("b", () => assert.equal(b(), 2));') });
		r.commit("more menu", { "src/a.js": "2\n", "test/menu.test.js": list('["a", "b"]') }, CLAUDE);
		r.commit("change", { "src/a.js": "3\n", "test/a.test.js": T('test("a", () => assert.equal(a(), 7));') });
		r.commit("name it", { "src/a.js": "3 \n", "test/a.test.js": T('test("a", () => assert.equal(a(), SEVEN));') });
		r.commit("loosen", { "src/a.js": "4\n", "test/a.test.js": T('test("a", () => assert.ok(a()));') });
		r.commit("remove b test", { "src/a.js": "5\n", "test/b.test.js": null });
		assert.deepEqual(subjects(r.dir), ["remove b test", "loosen", "change"]);
		assert.match(renderHistory(scanHistory(r.dir), "tna"), /test file deleted, 1 assertion\n/);
	});

	test("没有可疑的、没动过测试、读不全、不是仓库", () => {
		const r = repo();
		r.commit("one", { "src/a.js": "1\n" });
		assert.match(renderHistory(scanHistory(r.dir), "tna"), /Read 1 commit\. None touched a test file/);
		r.commit("two", { "src/a.js": "2\n", "test/a.test.js": T('test("a", () => assert.equal(a(), 2));') });
		assert.match(renderHistory(scanHistory(r.dir), "tna"), /No test change worth a second look/);
		r.commit("big", { "src/big.js": "x\n", [`test/${"n".repeat(200)}.test.js`]: "x\n" });
		const cut = scanHistory(r.dir, { maxBytes: 600 });
		assert.ok(cut.capped && cut.commits < 3);
		const run = (dir: string) => spawnSync(process.execPath, ["--disable-warning=ExperimentalWarning", CLI, "check", "--history", "--json"], { cwd: dir, encoding: "utf8", env: { ...process.env, TNA_LANG: "en", GIT_DIR: "/nonexistent" } });
		assert.equal(JSON.parse(run(r.dir).stdout).commits, 3);
		assert.equal(run(root).status, 2);
		const empty = repo();
		assert.equal(run(empty.dir).status, 2);
	});
});
