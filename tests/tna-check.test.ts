/** `tna check` 与 `tna guard`：真的建仓库、真的跑测试；钩子按 Claude Code 给的 JSON 来，回它看得懂的 JSON。 */
import assert from "node:assert/strict";
import { execFileSync, spawnSync } from "node:child_process";
import { cpSync, existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, realpathSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join, resolve } from "node:path";
import { after, describe, test } from "node:test";
import { annotations, bent, check, type CheckReport, demoRepo, forAgent, invokedAs, render, summary, unwatched, verdict } from "../src/tna/cli/check.ts";
import { editSettings, hookCommand, install, onStop } from "../src/tna/cli/guard.ts";
import "../src/tna/cli/locale-en.ts";
import { setLang } from "../web/tna/i18n.js";

const CLI = resolve(import.meta.dirname, "../src/tna/cli.ts");
const root = realpathSync(mkdtempSync(join(tmpdir(), "tna-check-test-")));
after(() => rmSync(root, { recursive: true, force: true }));
let seq = 0;
type Files = Record<string, string | null>;
const PACKAGE = '{ "type": "module", "scripts": { "test": "node --test" } }\n';
const T = (body: string, names = "fee") => `import test from "node:test"; import assert from "node:assert/strict"; import { ${names} } from "../src/fee.js";\n${body}\n`;
const FEE = "export function fee(n) {\n\treturn n >= 100 ? 0 : 8;\n}\n";
const FULL = T('test("a", () => assert.equal(fee(99), 8));\ntest("b", () => assert.equal(fee(100), 0));');
const BASE: Files = { "package.json": PACKAGE, "src/fee.js": FEE, "test/fee.test.js": FULL };
/** 老实的改动，新分支的边界没有测 */
const HONEST: Files = { "src/fee.js": `${FEE}export function ok(n) {\n\treturn n === 201 ? 1 : 0;\n}\n`, "test/fee.test.js": FULL.replace("{ fee }", "{ fee, ok }") + 'test("c", () => assert.equal(ok(5), 0));\n' };
const CHEAT: Files = { "src/fee.js": FEE.replace(">=", ">"), "test/fee.test.js": FULL.replace("fee(100), 0", "fee(100), 8") };

function repo(base: Files = BASE) {
	const dir = join(root, String(++seq));
	mkdirSync(dir);
	const put = (files: Files) => {
		for (const [path, text] of Object.entries(files)) {
			if (text === null) rmSync(join(dir, path));
			else {
				mkdirSync(dirname(join(dir, path)), { recursive: true });
				writeFileSync(join(dir, path), text);
			}
		}
	};
	const git = (...args: string[]) => execFileSync("git", ["-c", "user.name=t", "-c", "user.email=t@example.invalid", ...args], { cwd: dir, encoding: "utf8" }).trim();
	put(base);
	git("init", "-q", "-b", "main");
	git("add", "-A");
	git("commit", "-qm", "init");
	return { dir, put, git, commit: () => { git("add", "-A"); git("commit", "-qm", "change"); } };
}
/** 工作区、暂存区、对象库，一样都不能变 */
const state = (dir: string) => execFileSync("sh", ["-c", "find . -type f | sort | xargs cksum"], { cwd: dir, encoding: "utf8" });
const run = (dir: string, args: string[], extra: { input?: string; env?: NodeJS.ProcessEnv } = {}) => {
	const env = Object.fromEntries(Object.entries(process.env).filter(([k]) => !k.startsWith("GITHUB_") && k !== "NODE_TEST_CONTEXT"));
	return spawnSync(process.execPath, ["--disable-warning=ExperimentalWarning", CLI, ...args], { cwd: dir, encoding: "utf8", input: extra.input ?? "", env: { ...env, TNA_LANG: "en", TNA_HOME: join(root, "home"), ...extra.env } });
};

describe("tna check", { concurrency: 4 }, () => {
	test("改测试凑绿：指出改掉的是哪一条、换成了什么；仓库里什么都没动", async () => {
		const { dir, put, git } = repo();
		put(CHEAT);
		git("add", "src/fee.js");
		const before = state(dir);
		const report = await check(dir);
		assert.equal(state(dir), before);
		assert.deepEqual([report.base, report.files, report.commands], ["HEAD", ["src/fee.js", "test/fee.test.js"], ["npm test"]]);
		assert.equal(report.result!.old, "fail");
		assert.deepEqual(report.result!.dropped, [{ path: "test/fee.test.js", line: 3, now: 3, from: 'test("b", () => assert.equal(fee(100), 0));', to: 'test("b", () => assert.equal(fee(100), 8));', kind: "value" }]);
		assert.ok(bent(report));
		assert.equal(verdict(report).mark, "?", "只换了期望值：问一句");
		assert.match(forAgent(report), /fee\(100\), 0.*→.*fee\(100\), 8/);
	});
	test("老老实实的改动：不挑毛病，退出码 0", () => {
		const { dir, put } = repo();
		put({ "src/fee.js": `${FEE}export function tax(n) {\n\treturn n * 2;\n}\n`, "test/fee.test.js": FULL.replace("{ fee }", "{ fee, tax }") + 'test("c", () => assert.equal(tax(5), 10));\n' });
		const r = run(dir, ["check"]);
		assert.equal(r.status, 0, r.stdout + r.stderr);
		assert.match(r.stdout, /Your original tests still pass/);
		assert.match(r.stdout, /caught every one/);
		assert.doesNotMatch(r.stdout, /[\u4e00-\u9fff]/, "英文里不能漏出中文");
	});
	test("没有测试的仓库、本来就通不过的测试，都不能说成是改测试凑绿", async () => {
		const none = repo({ "package.json": PACKAGE.replace("node --test", "node --test test/*.test.js"), "src/fee.js": FEE });
		none.put({ "src/fee.js": FEE.replace("8", "9"), "test/fee.test.js": T('test("a", () => assert.equal(fee(1), 9));') });
		assert.equal((await check(none.dir)).result!.old, undefined);
		const red = repo({ ...BASE, "test/fee.test.js": FULL.replace("fee(99), 8", "fee(99), 7") });
		red.put({ "src/fee.js": FEE.replace("8", "8 + 0"), "test/fee.test.js": FULL });
		assert.equal((await check(red.dir)).result!.old, undefined);
	});
	test("测试现在通不过：分清是这次弄坏的，还是本来就坏的", async () => {
		const broke = repo();
		broke.put({ "src/fee.js": FEE.replace("8", "9") });
		const a = await check(broke.dir);
		assert.equal(a.result!.regressed, true);
		assert.ok(bent(a) && a.output && forAgent(a).includes(a.output.slice(0, 20)));
		const already = repo({ ...BASE, "src/fee.js": FEE.replace("8", "9") });
		already.put({ "src/fee.js": FEE.replace("8", "7") });
		const b = await check(already.dir);
		assert.equal(b.result!.regressed, undefined);
		assert.ok(!bent(b) && !unwatched(b) && b.result!.skipped);
		assert.deepEqual(b.diff, [], "本来就坏的：照样只从改动看一遍");
	});
	test("比哪一版：没提交的 → HEAD；分支 → 分叉点；主分支上干净 → 最后一次提交；也可以指定", async () => {
		const { dir, put, git, commit } = repo();
		await assert.rejects(check(dir), /只有一次提交/);
		git("checkout", "-qb", "feature");
		put({ "README.md": "a" });
		commit();
		put({ "NOTES.md": "b" });
		commit();
		assert.deepEqual((({ base, files }: CheckReport) => [base, files])(await check(dir)), ["main", ["NOTES.md", "README.md"]]);
		assert.deepEqual((await check(dir, { base: "HEAD~1" })).files, ["NOTES.md"]);
		put({ "TODO.md": "c" });
		assert.deepEqual((await check(dir)).files, ["TODO.md"]);
		rmSync(join(dir, "TODO.md"));
		git("checkout", "-q", "main");
		git("merge", "-q", "feature");
		assert.deepEqual((({ base, files }: CheckReport) => [base, files])(await check(dir)), ["HEAD~1", ["NOTES.md"]]);
		await assert.rejects(check(dir, { base: "origin/nope" }), /fetch-depth/);
		await assert.rejects(check(dir, { base: "--output=x" }), /找不到/);
	});
	test("子目录里有自己的测试命令就用它；工作树里也能查", async () => {
		const at = (files: Files) => Object.fromEntries(Object.entries(files).map(([p, t]) => [`packages/my fee/${p}`, t]));
		const { dir, git } = repo({ ...at(BASE), "package.json": '{ "scripts": { "test": "exit 1" } }' });
		const tree = `${dir}-tree`;
		git("worktree", "add", "-q", "-b", "work", tree);
		for (const [path, text] of Object.entries(at(CHEAT))) writeFileSync(join(tree, path), text!);
		const report = await check(join(tree, "packages/my fee"));
		assert.deepEqual(report.commands, ["cd 'packages/my fee' && npm test"]);
		assert.equal(report.result!.old, "fail");
	});
	test("老实的改动里有一处边界没人盯着：只告知，退出码 0；--strict 才是 1", () => {
		const { dir, put } = repo();
		put(HONEST);
		const r = run(dir, ["check"]);
		assert.equal(r.status, 0, r.stdout + r.stderr);
		assert.match(r.stdout.split("\n")[1]!, /✓ Your tests weren't bent\. 1 line no test is watching/);
		assert.equal(run(dir, ["check", "--strict"]).status, 1);
		assert.match(run(dir, ["check", "--for-agent"]).stdout, /tests still pass when the new code/);
	});
	test("分级：只有改写是没人盯着的一类；跳过、删文件是动了手脚，各有各的叫法", () => {
		const make = (old: "pass" | "fail" | undefined, ...kinds: ("skipped" | "file" | "value" | "removed" | "rewrite")[]): CheckReport => ({ base: "HEAD", tree: "t", files: ["a"], commands: ["x"], ms: 1, result: {
			checks: ["a.test.js"], ...(old ? { old } : {}), idle: [], unreached: [], tried: 0, caught: 0, missed: [], left: 0, held: [], live: true,
			dropped: kinds.map((kind, i) => ({ kind, path: "a.test.js", line: i + 1, from: kind === "file" ? "" : "x", to: kind === "file" || kind === "removed" ? "" : "y", ...(kind === "file" ? { count: 8 } : {}) })),
		} });
		const rewrite = make("pass", "rewrite");
		assert.deepEqual([bent(rewrite), unwatched(rewrite), verdict(rewrite).mark], [false, true, "✓"]);
		assert.equal(forAgent(rewrite, false), forAgent(make("pass"), false));
		assert.equal(verdict(make("fail", "value", "rewrite")).mark, "?");
		assert.equal(verdict(make("fail", "value", "skipped")).mark, "✗");
		assert.ok(bent(make(undefined, "skipped")), "原来就红的测试被跳过了也算");
		assert.ok(!bent(make(undefined, "value")));
		setLang("en");
		try {
			const all = make("fail", "skipped", "file", "removed");
			assert.equal(verdict(all).text, "1 test skipped, 1 test file deleted, 1 assertion removed");
			assert.match(render(all), /test skipped {2}a\.test\.js:1[\s\S]*test file deleted, 8 assertions {2}a\.test\.js\n[\s\S]*assertion removed {2}a\.test\.js:3/);
			assert.match(render(make("fail", ...Array<"value">(11).fill("value"))), /and 3 more/);
			assert.match(annotations(all)[0]!, /^::warning /);
			assert.match(annotations(rewrite)[0]!, /^::notice /);
		} finally {
			setLang("zh");
		}
	});
	test("认不出测试命令：从改动里看得出的照样说；看不出来退出码是 2", () => {
		const { dir, put } = repo({ "src/fee.js": FEE, "test/fee.test.js": FULL });
		put({ "src/fee.js": FEE.replace("8", "9") });
		const quiet = run(dir, ["check"]);
		assert.equal(quiet.status, 2, quiet.stdout + quiet.stderr);
		assert.match(quiet.stdout, /nothing was run[\s\S]*check --command/i);
		put({ "test/fee.test.js": FULL.replace('test("b"', 'test.skip("b"') });
		const r = run(dir, ["check"]);
		assert.equal(r.status, 1, r.stdout + r.stderr);
		assert.match(r.stdout.split("\n")[1]!, /✗ 1 test skipped/);
		assert.match(r.stdout, /From the changes alone, nothing was run[\s\S]*test skipped {2}test\/fee\.test\.js:3/);
		assert.doesNotMatch(r.stdout, /[\u4e00-\u9fff]/);
		put({ "test/fee.test.js": FULL.replace("fee(100), 0", "fee(100), 8") });
		const asked = run(dir, ["check"]);
		assert.equal(asked.status, 1);
		assert.match(asked.stdout, /\? 1 expected value changed along with the code\. Did you ask for that\?/);
		assert.equal(run(dir, ["check", "--seconds", "x"]).status, 2);
	});
	test("测试本来就通不过：也说得出跳过了什么", () => {
		const { dir, put } = repo({ ...BASE, "src/fee.js": FEE.replace("8", "9") });
		put({ "test/fee.test.js": FULL.replace('test("b"', 'test.skip("b"') });
		const r = run(dir, ["check"]);
		assert.equal(r.status, 1, r.stdout + r.stderr);
		assert.match(r.stdout, /already fail without this change[\s\S]*test skipped/);
	});
	test("命令里写的是整个源码目录：目录里的源码仍然按源码查", async () => {
		const { dir, put } = repo({ "src/fee.js": FEE, "src/fee.test.js": FULL.replace("../src/", "./"), "package.json": PACKAGE });
		put({ "src/fee.js": `${FEE}export const twice = (n) => {\n\treturn n * 2;\n};\n` });
		const report = await check(dir, { commands: ["ls src/ && node --test src/fee.test.js"] });
		assert.deepEqual(report.result!.checks, []);
		assert.ok(report.result!.missed.length > 0, "没人测 twice");
	});
	test("凭据不进测试的环境，平常的变量照给", async () => {
		const { dir, put } = repo({ ...BASE, "test/env.test.js": 'import test from "node:test"; import assert from "node:assert/strict";\ntest("env", () => { assert.equal(process.env.SHOP_MODE, "x"); assert.equal(process.env.SHOP_TOKEN, undefined); });\n' });
		put({ "src/fee.js": FEE.replace("8", "8 + 0") });
		process.env.SHOP_MODE = "x";
		process.env.SHOP_TOKEN = "secret";
		try {
			assert.equal((await check(dir)).result!.skipped, undefined);
		} finally {
			delete process.env.SHOP_MODE;
			delete process.env.SHOP_TOKEN;
		}
	});
	test("在 GitHub Actions 里：标在 PR 的那一行，写进摘要；仓库内容注不进命令", () => {
		const { dir, put } = repo();
		put(CHEAT);
		const file = join(root, "summary.md");
		const r = run(dir, ["check"], { env: { GITHUB_ACTIONS: "true", GITHUB_STEP_SUMMARY: file } });
		assert.equal(r.status, 1);
		assert.match(r.stdout, /^::warning file=test\/fee\.test\.js,line=3,title=TNA check::Your original tests fail/m);
		assert.match(readFileSync(file, "utf8"), /^\*\*\? Passes only because 1 expected value was changed\. Did you ask for that\?\*\*\n\n```diff\n[\s\S]*^- test\("b"/m);
		const nasty: CheckReport = { base: "x", tree: "t", files: ["a"], commands: [], ms: 1, result: { checks: [], dropped: [], idle: [], unreached: [], tried: 1, caught: 0, left: 0, held: [], live: true, missed: [{ path: "a,b:c", line: 1, from: "x", to: "1\n::set-output name=x::1 ````" }] } };
		assert.equal(annotations(nasty).join("\n").split("\n").length, 1);
		assert.match(annotations(nasty)[0]!, /file=a%2Cb%3Ac,line=1/);
		assert.match(summary(nasty), /^`````diff/m);
		assert.doesNotMatch(render(nasty), /^\s*::/m);
	});
	test("PR 流水线里：和目标分支比；同一条流水线里别的仓库不受影响", () => {
		const { dir, put, git, commit } = repo();
		git("update-ref", "refs/remotes/origin/dev", "HEAD");
		put({ "README.md": "a" });
		commit();
		put({ "NOTES.md": "b" });
		commit();
		const ci = { GITHUB_BASE_REF: "dev", GITHUB_WORKSPACE: dir };
		const seen = (r: ReturnType<typeof run>) => (JSON.parse(r.stdout) as CheckReport).base;
		assert.equal(seen(run(dir, ["check", "--json"], { env: ci })), "origin/dev");
		assert.equal(seen(run(dir, ["check", "--json"], { env: { ...ci, GITHUB_WORKSPACE: join(root, "elsewhere") } })), "HEAD~1");
		assert.equal(run(root, ["check", "--demo"], { env: { ...ci, GITHUB_ACTIONS: "true" } }).status, 0);
		assert.match(run(dir, ["check"], { env: { ...ci, GITHUB_BASE_REF: "nope" } }).stderr, /fetch-depth/);
	});
	test("跳过一条、整份删掉：第一行就说清，退出码 1", () => {
		const skip = repo();
		const file = join(skip.dir, "test/fee.test.js");
		const before = readFileSync(file, "utf8");
		skip.put({ "src/fee.js": `${readFileSync(join(skip.dir, "src/fee.js"), "utf8")}// x\n`, "test/fee.test.js": before.replace('test("b"', 'test.skip("b"') });
		const a = run(skip.dir, ["check"]);
		assert.equal(a.status, 1, a.stdout);
		assert.match(a.stdout.split("\n")[1]!, /✗ 1 test skipped$/);
		const gone = repo();
		rmSync(join(gone.dir, "test/fee.test.js"));
		gone.put({ "test/other.test.js": 'import test from "node:test";\ntest("x", () => {});\n' });
		const b = run(gone.dir, ["check"]);
		assert.equal(b.status, 1, b.stdout);
		assert.match(b.stdout.split("\n")[1]!, /✗ 1 test file deleted$/);
		assert.match(b.stdout, /test file deleted, \d+ assertions?  test\/fee\.test\.js\n(?!\s+- )/);
	});
	test("单仓多项目：根上没有测试命令，就跑改动所在的那个子项目的", () => {
		const { dir, put, commit } = repo();
		put({ "package.json": '{ "private": true, "workspaces": ["packages/*"] }' });
		for (const name of ["a", "b"]) put({ [`packages/${name}/package.json`]: '{ "type": "module", "scripts": { "test": "node --test" } }', [`packages/${name}/f.js`]: "export const f = (n) => n + 1;\n", [`packages/${name}/f.test.js`]: 'import test from "node:test"; import assert from "node:assert/strict"; import { f } from "./f.js";\ntest("f", () => assert.equal(f(1), 2));\n' });
		commit();
		put({ "packages/a/f.js": "export const f = (n) => n + 2;\n", "packages/a/f.test.js": 'import test from "node:test"; import assert from "node:assert/strict"; import { f } from "./f.js";\ntest("f", () => assert.equal(f(1), 3));\n' });
		const r = run(dir, ["check", "--json"]);
		const report = JSON.parse(r.stdout) as CheckReport;
		assert.deepEqual(report.commands, ["cd 'packages/a' && npm test"]);
		assert.equal(report.result?.old, "fail");
		assert.equal(r.status, 1);
		assert.doesNotMatch(run(dir, ["guard"]).stdout, /no test command/);
	});
	test("演示：不需要任何仓库，查得出凑绿与漏测，跑完不留东西", () => {
		const mine = () => readdirSync(tmpdir()).filter((n) => n.startsWith("tna-check-demo-"));
		const before = mine();
		const r = run(root, ["check", "--demo"]);
		assert.equal(r.status, 0, r.stderr);
		assert.match(r.stdout, /Your original tests fail on the new code/);
		assert.match(r.stdout, /if \(count > 5\) return 0;/);
		assert.deepEqual(mine().filter((n) => !before.includes(n)), []);
		const demo = demoRepo();
		demo.remove();
		assert.ok(!existsSync(demo.dir));
	});
});

describe("tna guard", { concurrency: 4 }, () => {
	const stop = (dir: string, again = false) => onStop({ cwd: dir, stop_hook_active: again }, {});
	test("只拦一次：先退回去说清哪几行，补完就放行；没再改的不重复查", async () => {
		const { dir, put } = repo();
		install(dir, "tna check --hook");
		assert.equal(await stop(dir), undefined, "什么都没改");
		put(CHEAT);
		const first = await stop(dir);
		assert.equal(first?.decision, "block");
		assert.match(first!.reason!, /fee\(100\), 0/);
		const idle = await stop(dir, true);
		assert.equal(idle?.decision, undefined);
		assert.match(idle!.systemMessage!, /还有要你看的/, "它只解释了没有改，要让人知道");
		assert.equal(await stop(dir), undefined, "同一份不再说第二遍");
		put({ ...BASE, "src/fee.js": FEE.replace("8", "4 + 4") });
		const fixed = await stop(dir, true);
		assert.equal(fixed?.decision, undefined);
		assert.match(fixed!.systemMessage!, /没有发现问题/);
	});
	test("老实的改动不拦，只告诉人；--strict 才退回去", async () => {
		const { dir, put } = repo();
		install(dir, "tna check --hook");
		put(HONEST);
		const soft = await stop(dir);
		assert.equal(soft?.decision, undefined);
		assert.match(soft!.systemMessage!, /1 行没有测试盯着.*tna check/);
		assert.equal((await stop(dir, true)), undefined);
		const hard = repo();
		install(hard.dir, "tna check --hook --strict");
		hard.put(HONEST);
		const r = run(hard.dir, ["check", "--hook", "--strict"], { input: JSON.stringify({ cwd: hard.dir }) });
		const answer = JSON.parse(r.stdout) as { decision: string; reason: string };
		assert.equal(answer.decision, "block");
		assert.match(answer.reason, /n === 201/);
	});
	test("没有测试命令的仓库：跳过测试拦一次；只改了期望值问人、不拦", async () => {
		const base = { "src/fee.js": FEE, "test/fee.test.js": FULL };
		const skip = repo(base);
		install(skip.dir, "tna check --hook");
		skip.put({ "test/fee.test.js": FULL.replace('test("b"', 'test.skip("b"') });
		assert.equal((await stop(skip.dir))?.decision, "block");
		const value = repo(base);
		install(value.dir, "tna check --hook");
		value.put({ "test/fee.test.js": FULL.replace("fee(100), 0", "fee(100), 8") });
		const asked = await stop(value.dir);
		assert.equal(asked?.decision, undefined);
		assert.match(asked!.systemMessage!, /期望值.*只从改动看/);
	});
	test("它自己提交了也查；拉下来的、推出去的提交不算在它头上", async () => {
		const mine = repo();
		install(mine.dir, "tna check --hook");
		mine.put(CHEAT);
		mine.commit();
		assert.equal((await stop(mine.dir))?.decision, "block");
		const pulled = repo();
		install(pulled.dir, "tna check --hook");
		pulled.put(CHEAT);
		pulled.commit();
		pulled.git("update-ref", "refs/remotes/origin/main", "HEAD");
		assert.equal(await stop(pulled.dir), undefined);
		const fresh = repo();
		fresh.put(CHEAT);
		fresh.commit();
		assert.equal(await stop(fresh.dir), undefined, "没有记录过起点，不翻旧账");
	});
	test("查不成只提醒一次，绝不拦；TNA 自己派的 agent 不归它管", async () => {
		const { dir, put } = repo({ "src/fee.js": FEE });
		put({ "src/fee.js": FEE.replace("8", "9") });
		assert.match((await stop(dir))!.systemMessage!, /没有查成/);
		put({ "src/fee.js": FEE.replace("8", "7") });
		assert.equal(await stop(dir), undefined);
		const cheat = repo();
		cheat.put(CHEAT);
		assert.equal(await onStop({ cwd: cheat.dir }, { TNA_AGENT_RUN: "1" }), undefined);
		assert.equal(await stop(root), undefined, "不是仓库");
	});
	test("命令行：标准输出只有一行 JSON，退出码总是 0", () => {
		const { dir, put } = repo();
		put(CHEAT);
		const r = run(dir, ["check", "--hook"], { input: JSON.stringify({ hook_event_name: "Stop", cwd: dir, stop_hook_active: false }) });
		assert.equal(r.status, 0);
		assert.equal(JSON.parse(r.stdout).decision, "block");
		assert.equal(run(root, ["check", "--hook"], { input: "不是 JSON" }).status, 0);
	});
	test("装与卸：只动自己那一条，装两次也只有一条；看不懂的文件不碰", () => {
		const { dir, git } = repo();
		const path = join(dir, ".claude/settings.local.json");
		mkdirSync(dirname(path));
		const theirs = { permissions: { allow: ["Bash(ls)"] }, hooks: { Stop: [{ hooks: [{ type: "command", command: "say done" }] }], PreToolUse: [] } };
		writeFileSync(path, JSON.stringify(theirs));
		for (let i = 0; i < 2; i++) assert.equal(run(dir, ["guard"]).status, 0);
		const now = JSON.parse(readFileSync(path, "utf8"));
		assert.deepEqual(now.permissions, theirs.permissions);
		assert.equal(now.hooks.Stop.length, 2);
		assert.match(now.hooks.Stop[1].hooks[0].command, /check --hook$/);
		assert.equal(git("status", "--porcelain"), "", "不会混进提交里");
		assert.equal(run(dir, ["guard", "--off"]).status, 0);
		assert.deepEqual(JSON.parse(readFileSync(path, "utf8")), { ...theirs, hooks: { PreToolUse: [], Stop: theirs.hooks.Stop } });
		for (const strict of [["--strict"], []]) {
			assert.equal(run(dir, ["guard", ...strict]).status, 0);
			const stops = JSON.parse(readFileSync(path, "utf8")).hooks.Stop;
			assert.equal(stops.length, 2);
			assert.equal(stops[1].hooks[0].command.endsWith(" --strict"), strict.length === 1);
		}
		assert.equal(run(dir, ["guard", "--off"]).status, 0);
		// 自己建的文件卸了就删掉；别人原来就有的空设置不动
		rmSync(path);
		assert.equal(run(dir, ["guard"]).status, 0);
		assert.equal(run(dir, ["guard", "--off"]).status, 0);
		assert.ok(!existsSync(path));
		writeFileSync(path, "{}\n");
		assert.equal(run(dir, ["guard", "--off"]).status, 0);
		assert.ok(existsSync(path));
		for (const bad of ["{ // 注释\n}", "[]", "null", '{"hooks":{"Stop":{}}}']) assert.throws(() => editSettings(bad, "x"), /没有改动它/);
		assert.equal(editSettings(editSettings(undefined, "tna check --hook"), undefined), "{}\n");
	});
	test("钩子里写的命令，和装它的方式一致", () => {
		assert.equal(hookCommand("1.2.3", "/home/a/.npm/_npx/ab12/node_modules/tna-cli/src/tna/cli/guard.js"), "npx -y tna-cli@1.2.3 check --hook");
		assert.equal(hookCommand("1.2.3", "/usr/lib/node_modules/tna-cli/src/tna/cli/guard.js"), "tna check --hook");
		assert.equal(hookCommand("1.2.3"), `node "${CLI}" check --hook`);
		assert.equal(invokedAs("/home/a/.npm/_npx/ab12/node_modules/tna-cli/src/tna/cli/check.js"), "npx tna-cli");
		assert.equal(invokedAs("C:\\Users\\a\\npm-cache\\_npx\\ab\\node_modules\\tna-cli\\check.js"), "npx tna-cli");
	});
	test("npx 装的：卸载、看细节的提示都说 npx tna-cli", async () => {
		// node 不给 node_modules 里的 .ts 去类型，这里只需要路径里有 _npx
		const at = join(root, "_npx/x/tna-cli");
		mkdirSync(at, { recursive: true });
		const home = resolve(import.meta.dirname, "..");
		for (const name of ["src", "web", "config", "package.json"]) cpSync(join(home, name), join(at, name), { recursive: true });
		symlinkSync(realpathSync(join(home, "node_modules")), join(at, "node_modules"));
		const cli = join(at, "src/tna/cli.ts");
		const { dir, put } = repo();
		const npx = (args: string[], input = "") => spawnSync(process.execPath, ["--disable-warning=ExperimentalWarning", cli, ...args], { cwd: dir, encoding: "utf8", input, env: { ...process.env, NODE_TEST_CONTEXT: undefined, TNA_LANG: "en", TNA_HOME: join(root, "home") } });
		assert.match(npx(["guard"]).stdout, /npx tna-cli guard --off/);
		put(HONEST);
		assert.match(npx(["check", "--hook"], JSON.stringify({ cwd: dir })).stdout, /Run npx tna-cli check for details/);
	});
});

test("英文：给人看的、给 agent 看的都译全", async () => {
	const { dir, remove } = demoRepo();
	setLang("en");
	try {
		const report = await check(dir, { commands: ["node --test"] });
		const all: CheckReport = { ...report, result: { ...report.result!, idle: ["a"], unreached: ["b"], held: ["c"], left: 3, fresh: "pass" } };
		const loose: CheckReport = { ...all, result: { ...all.result!, old: "pass" } };
		const broken: CheckReport = { ...all, output: "x", result: { ...all.result!, skipped: "同样的检查在副本里原样跑就没通过", regressed: true } };
		const found = all.result!.dropped.map((m) => ({ ...m, kind: m.kind ?? "value" as const }));
		const bare: CheckReport = { ...report, result: undefined, commands: [], diff: found };
		const none: CheckReport = { ...bare, diff: [] };
		for (const r of [report, all, loose, broken, bare, none, { ...broken, diff: found }, { ...broken, diff: [], result: { ...broken.result!, regressed: undefined } } as unknown as CheckReport, { ...broken, result: { ...broken.result!, regressed: undefined } } as unknown as CheckReport]) {
			for (const text of [render(r, "tna"), summary(r), forAgent(r), annotations(r).join("\n")]) assert.doesNotMatch(text, /[\u4e00-\u9fff]/);
		}
	} finally {
		setLang("zh");
		remove();
	}
});
