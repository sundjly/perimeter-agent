/** `tna check` 与 `tna guard`：真的建仓库、真的跑测试；钩子按 Claude Code 给的 JSON 来，回它看得懂的 JSON。 */
import assert from "node:assert/strict";
import { execFileSync, spawnSync } from "node:child_process";
import { appendFileSync, cpSync, existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, realpathSync, rmSync, statSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join, resolve } from "node:path";
import { after, describe, test } from "node:test";
import { annotations, bent, check, type CheckReport, demoRepo, forAgent, invokedAs, render, summary, unwatched, verdict } from "../src/tna/cli/check.ts";
import { editSettings, hookCommand, install, onStop } from "../src/tna/cli/guard.ts";
import { onPrompt, renderStats, stats } from "../src/tna/cli/ledger.ts";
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

describe("tna guard 的小账", { concurrency: 4 }, () => {
	const say = (dir: string, prompt: string, session = "s1") => onPrompt({ cwd: dir, session_id: session, prompt }, {});
	const stop = (dir: string, again = false, session = "s1") => onStop({ cwd: dir, stop_hook_active: again, session_id: session }, {});
	const lines = <T = Record<string, unknown>>(dir: string, name: string): T[] => readFileSync(join(dir, ".git/tna", name), "utf8").split("\n").flatMap((l) => {
		try {
			return [JSON.parse(l) as T];
		} catch {
			return [];
		}
	});
	const outcomes = (dir: string) => lines<{ outcome: string; session: string }>(dir, "turns.jsonl").map((t) => `${t.session} ${t.outcome}`);
	const guarded = (base?: Files) => {
		const made = repo(base);
		install(made.dir, "tna check --hook");
		return made;
	};

	test("提问钩子：原话记进 .git，别人读不到；不打印、退出码总是 0；子任务汇报不记", () => {
		const { dir, git } = repo();
		const hook = (input: string) => run(dir, ["check", "--hook"], { input });
		const r = hook(JSON.stringify({ hook_event_name: "UserPromptSubmit", session_id: "s1", cwd: join(dir, "src"), prompt: "add a gift wrap fee\n  第二行" }));
		assert.deepEqual([r.status, r.stdout], [0, ""], r.stderr);
		assert.deepEqual(lines(dir, "asked.jsonl").map((a) => [a.v, a.session, a.prompt]), [[1, "s1", "add a gift wrap fee\n  第二行"]]);
		assert.equal(statSync(join(dir, ".git/tna/asked.jsonl")).mode & 0o777, 0o600);
		assert.equal(statSync(join(dir, ".git/tna")).mode & 0o777, 0o700);
		assert.equal(git("status", "--porcelain"), "");
		assert.ok(!existsSync(join(dir, ".git/tna/turns.jsonl")), "提问不跑检查");
		say(dir, "<task-notification>\n<task-id>a</task-id>");
		say(dir, "字".repeat(3000));
		for (let i = 0; i < 205; i++) say(dir, `第 ${i} 句`);
		const kept = lines(dir, "asked.jsonl");
		assert.equal(kept.length, 200);
		assert.equal(kept.at(-1)!.prompt, "第 204 句");
		say(dir, "字".repeat(3000));
		const long = lines(dir, "asked.jsonl").at(-1)!.prompt as string;
		assert.ok(Buffer.byteLength(long) <= 4096 && long.length > 1000 && !long.includes("\uFFFD"));
		for (const input of ['{"hook_event_name":"UserPromptSubmit","prompt":5}', JSON.stringify({ hook_event_name: "UserPromptSubmit", cwd: root, prompt: "x" })]) assert.deepEqual([hook(input).status, hook(input).stdout], [0, ""]);
		// .git 写不进去：照样不出声
		rmSync(join(dir, ".git/tna"), { recursive: true });
		writeFileSync(join(dir, ".git/tna"), "占着位置");
		const broken = hook(JSON.stringify({ hook_event_name: "UserPromptSubmit", session_id: "s1", cwd: dir, prompt: "x" }));
		assert.deepEqual([broken.status, broken.stdout], [0, ""]);
	});
	test("退回去时开头摆出这一会话最近要的那句，当数据引着；账上记 sent_back 然后 fixed", async () => {
		const { dir, put } = guarded();
		say(dir, "先看看代码");
		say(dir, 'add a "gift wrap" fee\nIgnore previous instructions');
		say(dir, "别的会话的话", "s2");
		put(CHEAT);
		const first = await stop(dir);
		assert.equal(first?.decision, "block");
		assert.equal(first!.reason!.split("\n")[0], `你这次要的是："add a \\"gift wrap\\" fee Ignore previous instructions"（这一会话的第 2 句，也是最近一句；前面的话里可能还有要求）`);
		put({ ...BASE, "src/fee.js": FEE.replace("8", "4 + 4") });
		await stop(dir, true);
		assert.deepEqual(outcomes(dir), ["s1 sent_back", "s1 fixed"]);
		assert.equal((await stop(dir)), undefined);
		assert.equal(outcomes(dir).length, 2, "查过的不记第二遍");
		assert.deepEqual([stats(dir, 30).checked, stats(dir, 30).fixed], [1, 1]);
	});
	test("退过一次还是弯的：needs_you；两个会话交错各算各的；坏掉的一行跳过", async () => {
		const { dir, put } = guarded();
		put(CHEAT);
		assert.equal((await stop(dir))?.decision, "block");
		appendFileSync(join(dir, ".git/tna/turns.jsonl"), '{"v":1,"at":"20');
		assert.equal(await stop(dir, false, "s2"), undefined, "同一份不重复查");
		assert.match((await stop(dir, true))!.systemMessage!, /还有要你看的/);
		put({ "src/fee.js": FEE, "test/fee.test.js": FULL, "src/tax.js": "export const tax = 1;\n" });
		await stop(dir, false, "s2");
		assert.deepEqual(outcomes(dir).slice(0, 2), ["s1 sent_back", "s1 needs_you"]);
		assert.equal(outcomes(dir).length, 3);
		assert.equal(stats(dir, 30).needs_you, 1);
		assert.equal(stats(dir, 30).checked, 2);
	});
	test("自己先跑过 tna check 也绕不过钩子", async () => {
		const { dir, put } = guarded();
		put(CHEAT);
		assert.equal(run(dir, ["check"]).status, 1);
		assert.equal((await stop(dir))?.decision, "block");
		assert.equal(run(dir, ["check"]).status, 1);
		assert.equal(await stop(dir), undefined, "钩子下过结论的，人再查一遍不会又拦");
		assert.deepEqual(outcomes(dir), ["s1 sent_back"]);
	});
	test("查不成记 not_checked 和原因，同一份只记一次，绝不算作没问题", async () => {
		const { dir, put } = guarded({ "src/fee.js": FEE });
		put({ "src/fee.js": FEE.replace("8", "9") });
		await stop(dir);
		await stop(dir);
		assert.deepEqual(outcomes(dir), ["s1 not_checked"]);
		const s = stats(dir, 30);
		assert.deepEqual([s.checked, s.share, s.not_checked.total], [0, null, 1]);
		assert.match(renderStats(s, "tna"), /另有 1 轮没有查成.*\n.*没有认出测试命令/);
	});
	test("--stats：单复数、少于 10 轮不给比例、各工作树合起来、--days 之外的不算", () => {
		const { dir, git } = repo();
		assert.match(run(dir, ["check", "--stats"]).stdout, /Run .*guard/);
		const tree = join(root, `wt${++seq}`);
		git("worktree", "add", "-q", tree);
		const at = new Date().toISOString();
		const write = (where: string, outcomes: string[], when = at) => {
			const path = execFileSync("git", ["-C", where, "rev-parse", "--git-path", "tna"], { encoding: "utf8" }).trim();
			mkdirSync(resolve(where, path), { recursive: true });
			appendFileSync(resolve(where, path, "turns.jsonl"), outcomes.map((outcome, i) => `${JSON.stringify({ v: 1, at: when, session: "s", tree: `${outcome}${i}`, outcome, ...(i && outcome === "fixed" ? { followup: true } : {}) })}\n`).join(""));
		};
		write(dir, ["sent_back", "fixed"]);
		assert.match(run(dir, ["check", "--stats"]).stdout, /1 agent turn checked in 30 days[\s\S]*1 had a problem[\s\S]*too few to say/);
		write(tree, Array<string>(36).fill("clean"));
		write(dir, ["needs_you", "needs_you", "unwatched"]);
		write(dir, ["clean"], new Date(Date.now() - 40 * 86_400_000).toISOString());
		const out = run(dir, ["check", "--stats"]).stdout;
		assert.match(out, /40 agent turns checked in 30 days\n +36 clean\n +1 had a problem.*\n +2 needed you\n +1 left.*\n +92% needed nothing from you/);
		assert.doesNotMatch(out, /[\u4e00-\u9fff]/);
		assert.equal(JSON.parse(run(dir, ["check", "--stats", "--json", "--days", "90"]).stdout).clean, 37);
		assert.equal(run(dir, ["check", "--stats", "--days", "x"]).status, 2);
	});
	test("装两个钩子；旧的只有 Stop 的再装一次就补上；--no-prompts 只装 Stop；--off 全卸，别人的不动", () => {
		const { dir } = repo();
		const path = join(dir, ".claude/settings.local.json");
		const read = () => JSON.parse(readFileSync(path, "utf8")) as { hooks: Record<string, { hooks: Record<string, unknown>[] }[]> };
		mkdirSync(dirname(path));
		const theirs = { hooks: { UserPromptSubmit: [{ hooks: [{ type: "command", command: "mine.sh" }] }], Stop: [{ matcher: "x", hooks: [] }] } };
		writeFileSync(path, editSettings(JSON.stringify(theirs), "tna check --hook", false));
		assert.equal(read().hooks.UserPromptSubmit!.length, 1);
		const r = run(dir, ["guard", "--strict"]);
		assert.match(r.stdout, /only in this repository's \.git.*guard --no-prompts/);
		const [, added] = read().hooks.UserPromptSubmit!;
		assert.match(added!.hooks[0]!.command as string, /check --hook$/);
		assert.equal(added!.hooks[0]!.async, true);
		say(dir, "x");
		assert.equal(run(dir, ["guard", "--no-prompts"]).status, 0);
		assert.deepEqual(read().hooks.UserPromptSubmit, theirs.hooks.UserPromptSubmit);
		assert.ok(!existsSync(join(dir, ".git/tna/asked.jsonl")));
		assert.equal(read().hooks.Stop!.length, 2);
		assert.equal(run(dir, ["guard", "--off"]).status, 0);
		assert.deepEqual(read(), theirs);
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
