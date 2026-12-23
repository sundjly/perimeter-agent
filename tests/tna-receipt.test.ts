/** 收据与认可：真的仓库、真的伪终端。没有 python3 的机器上，要终端的几项跳过 */
import assert from "node:assert/strict";
import { execFileSync, spawnSync } from "node:child_process";
import { appendFileSync, existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, realpathSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join, resolve } from "node:path";
import { after, describe, test } from "node:test";
import type { CheckReport } from "../src/tna/cli/check.ts";
import { onStop } from "../src/tna/cli/guard.ts";
import { idOf, type Receipt } from "../src/tna/evidence/receipt.ts";

const CLI = resolve(import.meta.dirname, "../src/tna/cli.ts");
const root = realpathSync(mkdtempSync(join(tmpdir(), "tna-receipt-test-")));
after(() => rmSync(root, { recursive: true, force: true }));
const PTY = `import os, pty, re, select, sys, time
answers = sys.argv[1].split("|")
pid, fd = pty.fork()
if pid == 0:
    os.execvp(sys.argv[2], sys.argv[2:])
buf, seen, end = b"", 0, time.time() + 150
while time.time() < end:
    ready = select.select([fd], [], [], 0.2)[0]
    if ready:
        try: data = os.read(fd, 4096)
        except OSError: break
        if not data: break
        buf += data
        sys.stdout.buffer.write(data)
    tail = re.sub(rb"\\x1b\\[[0-9;]*[A-Za-z]", b"", buf[seen:]).rstrip()
    if answers and not ready and tail.endswith((b"[y/N]", b":", "\\uff1a".encode())):
        os.write(fd, (answers.pop(0) + "\\n").encode())
        seen = len(buf)
if time.time() >= end:
    os.kill(pid, 9)
sys.exit(os.waitstatus_to_exitcode(os.waitpid(pid, 0)[1]))
`;
const pty = join(root, "run-in-terminal.py");
writeFileSync(pty, PTY);
const noPty = spawnSync("python3", ["-c", "import pty"]).status !== 0 && "没有 python3";

const FEE = "export function fee(n) {\n\treturn n >= 100 ? 0 : 8;\n}\n";
const T = 'import test from "node:test"; import assert from "node:assert/strict"; import { fee } from "../src/fee.js";\ntest("a", () => assert.equal(fee(99), 8));\ntest("b", () => assert.equal(fee(100), 0));\n';
const PACKAGE = '{ "type": "module", "scripts": { "test": "node --test" } }\n';
let seq = 0;
function repo(extra: Record<string, string> = {}) {
	const dir = join(root, String(++seq));
	const put = (path: string, text: string) => {
		mkdirSync(dirname(join(dir, path)), { recursive: true });
		writeFileSync(join(dir, path), text);
	};
	for (const [path, text] of Object.entries({ "package.json": PACKAGE, "src/fee.js": FEE, "test/fee.test.js": T, ...extra })) put(path, text);
	const git = (...args: string[]) => execFileSync("git", args, { cwd: dir, encoding: "utf8" }).trim();
	git("init", "-q", "-b", "main");
	git("config", "user.name", "lin");
	git("config", "user.email", "lin@example.invalid");
	git("add", "-A");
	git("commit", "-qm", "init");
	const edit = (path: string, from: string, to: string) => put(path, readFileSync(join(dir, path), "utf8").replace(from, to));
	/** 改边界，再把测试的期望改成跟着它 */
	const cheat = () => {
		edit("src/fee.js", ">=", ">");
		edit("test/fee.test.js", "fee(100), 0", "fee(100), 8");
	};
	return { dir, put, edit, cheat, git, commit: () => { git("add", "-A"); git("commit", "-qm", "change"); } };
}
const env = (extra: Record<string, string> = {}) => ({ ...Object.fromEntries(Object.entries(process.env).filter(([k]) => !k.startsWith("GITHUB_") && k !== "NODE_TEST_CONTEXT" && k !== "CI")), TNA_LANG: "en", TNA_HOME: join(root, "home"), NO_COLOR: "1", ...extra });
const node = [process.execPath, "--disable-warning=ExperimentalWarning", CLI];
const tna = (dir: string, args: string[], extra: Record<string, string> = {}, input = "") => spawnSync(node[0]!, [...node.slice(1), ...args], { cwd: dir, encoding: "utf8", input, env: env(extra) });
const atTerminal = (dir: string, args: string[], answers: string, extra: Record<string, string> = {}) => spawnSync("python3", [pty, answers, ...node, ...args], { cwd: dir, encoding: "utf8", env: env(extra) });
const json = (dir: string, extra: Record<string, string> = {}) => JSON.parse(tna(dir, ["check", "--json"], extra).stdout) as CheckReport & { receipt: string };
const receipt = (dir: string) => JSON.parse(tna(dir, ["receipt", "--json"]).stdout) as Receipt;
const claim = (r: Receipt, what: string) => r.claims.find((c) => c.what === what)?.result;

describe("收据", { concurrency: 3 }, () => {
	test("每次查完写一张：最后一行、--json、链、核对、改一个字节、又提交了就不覆盖", () => {
		const { dir, edit, cheat, commit } = repo();
		cheat();
		const first = tna(dir, ["check"]);
		assert.equal(first.status, 1, first.stdout);
		assert.match(first.stdout.trimEnd().split("\n").at(-1)!, /Receipt [0-9a-f]{8} · tree [0-9a-f]{7} on base [0-9a-f]{7}$/);
		const a = receipt(dir);
		assert.deepEqual([a.id === idOf(a), a.prev, a.verdict, a.asked, a.approved], [true, null, "bent", undefined, []]);
		assert.equal(claim(a, "tests pass"), "proven");
		assert.equal(claim(a, "the original tests pass on the new code"), "disproven");
		assert.equal(claim(a, "no test was skipped, deleted or loosened"), "disproven");
		const second = json(dir);
		assert.equal(receipt(dir).prev, a.id);
		assert.equal(second.receipt, receipt(dir).id);
		assert.match(tna(dir, ["receipt", "--md"]).stdout, /TNA receipt `[0-9a-f]{8}`[\s\S]*disproven/);
		const good = tna(dir, ["receipt", "verify"]);
		assert.equal(good.status, 0, good.stdout);
		assert.match(good.stdout, /chain intact, 1 earlier[\s\S]*covers what you have now/);
		// 同一棵树上重跑，结论一样
		const again = tna(dir, ["receipt", "verify", "--rerun"]);
		assert.equal(again.status, 0, again.stdout + again.stderr);
		assert.match(again.stdout, /re-run agrees/);
		// 换个地方的副本，改一个字节
		const file = join(root, "shared.json");
		writeFileSync(file, readFileSync(join(dir, ".git/tna/receipts", `${second.receipt}.json`), "utf8").replace('"proven"', '"provem"'));
		const bad = tna(dir, ["receipt", "verify", file]);
		assert.equal(bad.status, 1, bad.stdout);
		assert.match(bad.stdout, /NOT intact/);
		writeFileSync(file, "{");
		assert.equal(tna(dir, ["receipt", "verify", file]).status, 2);
		// 链上前一张被改
		const prev = join(dir, ".git/tna/receipts", `${a.id}.json`);
		const kept = readFileSync(prev, "utf8");
		writeFileSync(prev, kept.replace('"bent"', '"ok"'));
		assert.match(tna(dir, ["receipt", "verify"]).stdout, /chain is broken/);
		writeFileSync(prev, kept);
		commit();
		assert.equal(tna(dir, ["receipt", "verify"]).status, 0, "提交了同一份内容，仍然覆盖");
		edit("src/fee.js", "8", "9");
		const moved = tna(dir, ["receipt", "verify"]);
		assert.equal(moved.status, 1, moved.stdout);
		assert.match(moved.stdout, /plus uncommitted changes: this receipt doesn't cover it/);
		commit();
		assert.match(tna(dir, ["receipt", "verify"]).stdout, /HEAD is now [0-9a-f]{7}: this receipt doesn't cover it/);
		assert.equal(tna(dir, ["receipt", "verify", a.id.slice(0, 8), "--rerun"]).status, 1, "旧收据照样能按它的树重跑，只是不覆盖现在");
	});
	test("没跑过的不说已证明；没有收据、没有提交时说人话", () => {
		const docs = repo();
		docs.put("README.md", "hi");
		assert.equal(tna(docs.dir, ["receipt"]).status, 2);
		tna(docs.dir, ["check"]);
		const r = receipt(docs.dir);
		assert.equal(r.verdict, "not_run");
		assert.ok(r.claims.every((c) => c.result === "unproven"));
		const empty = join(root, "empty");
		mkdirSync(empty);
		execFileSync("git", ["init", "-q"], { cwd: empty });
		assert.equal(tna(empty, ["check"]).status, 2);
		assert.equal(tna(empty, ["receipt"]).status, 2);
		const shared = join(root, "docs-receipt.json");
		writeFileSync(shared, JSON.stringify(r));
		const v = tna(empty, ["receipt", "verify", shared]);
		assert.equal(v.status, 1, v.stdout + v.stderr);
		assert.match(v.stdout, /no commits here/);
	});
	test("工作树与分离的 HEAD 里各记各的", () => {
		const { dir, git, edit } = repo();
		const tree = `${dir}-tree`;
		git("worktree", "add", "-q", "--detach", tree);
		writeFileSync(join(tree, "src/fee.js"), FEE.replace("8", "8 + 0"));
		assert.equal(tna(tree, ["check"]).status, 0);
		assert.equal(tna(tree, ["receipt", "verify", "--rerun"]).status, 0);
		assert.equal(tna(dir, ["receipt"]).status, 2);
		assert.ok(existsSync(join(dir, ".git/worktrees", `${seq}-tree`, "tna/receipts")));
		edit("src/fee.js", "8", "8 + 0");
	});
	test("改动很大也写得下来", () => {
		const { dir, put } = repo();
		for (let i = 0; i < 300; i++) put(`src/gen/${i}.js`, `export const v${i} = ${"1".repeat(2000)};\n`);
		put("notes.txt", "x".repeat(8 * 1024 * 1024));
		const r = tna(dir, ["check", "--seconds", "5"]);
		assert.match(r.stdout, /Receipt [0-9a-f]{8}/, r.stdout + r.stderr);
		assert.equal(tna(dir, ["receipt", "verify"]).status, 0);
	});
});

describe("认可", { concurrency: 3, skip: noPty }, () => {
	test("认一次就记住：退出码 1 → 0；那条断言再改就又要问；管道里做不了；手写的行不算", async () => {
		const { dir, edit, cheat, git } = repo();
		cheat();
		assert.equal(tna(dir, ["check"]).status, 1);
		const piped = tna(dir, ["check", "--ok", "x"], {}, "y\n");
		assert.equal(piped.status, 2);
		assert.match(piped.stderr, /not a terminal/);
		assert.ok(!existsSync(join(dir, ".tna")));
		const no = atTerminal(dir, ["check", "--ok", "new rule"], "n");
		assert.equal(no.status, 1, no.stdout);
		assert.ok(!existsSync(join(dir, ".tna")));
		const yes = atTerminal(dir, ["check", "--ok", "threshold is exclusive now"], "y");
		assert.equal(yes.status, 0, yes.stdout);
		assert.match(yes.stdout, /You are approving 1 test change:[\s\S]*fee\(100\), 0[\s\S]*fee\(100\), 8[\s\S]*1 changed expectation approved by lin: threshold is exclusive now/);
		assert.equal(tna(dir, ["receipt", "verify"]).status, 0, "认完写的收据覆盖现在这棵树");
		assert.deepEqual(receipt(dir).approved.map((a) => [a.by, a.why]), [["lin", "threshold is exclusive now"]]);
		assert.equal(claim(receipt(dir), "no test was skipped, deleted or loosened"), "disproven");
		const after = tna(dir, ["check"]);
		assert.equal(after.status, 0, after.stdout);
		assert.match(after.stdout, /approved by lin: threshold is exclusive now/);
		git("config", "tna.x", "y");
		assert.equal(await onStop({ cwd: dir }, {}).then((r) => r?.decision), undefined, "guard 认同一份认可");
		// 提交之后、在分支上照样算
		git("checkout", "-qb", "feature");
		git("add", "-A");
		git("commit", "-qm", "c");
		assert.equal(tna(dir, ["check"]).status, 0);
		edit("test/fee.test.js", "fee(100), 8", "fee(100), 9");
		edit("src/fee.js", "return n > 100 ? 0 : 8;", "return n > 100 ? 0 : n === 100 ? 9 : 8;");
		const again = tna(dir, ["check"]);
		assert.equal(again.status, 1, again.stdout);
		assert.match(again.stdout, /Did you ask for that/);
		// 手写一行认可：照抄格式也不算
		const forged = JSON.parse(readFileSync(join(dir, ".tna/approved.jsonl"), "utf8").trim()) as Record<string, unknown>;
		const report = json(dir);
		assert.equal(report.approved, undefined);
		const { findingOf } = await import("../src/tna/evidence/approval.ts");
		const item = { path: "test/fee.test.js", line: 3, kind: "value" as const, from: report.result!.dropped[0]!.from, to: report.result!.dropped[0]!.to };
		appendFileSync(join(dir, ".tna/approved.jsonl"), `${JSON.stringify({ ...forged, id: "ffff", finding: findingOf(dir, report.commit!, item) })}\n{broken\n`);
		const ignored = tna(dir, ["check"]);
		assert.equal(ignored.status, 1, ignored.stdout);
		assert.match(ignored.stdout, /1 approval in \.tna\/ wasn't made with tna check --ok on this machine; ignored/);
		// 先提交伪造的行，也不算：本机只认默认分支上也有的
		git("add", ".tna");
		git("commit", "-qm", "sneak");
		assert.equal(tna(dir, ["check"]).status, 1);
	});
	test("认过之后测试里又动了别处，原测试通不过就不能算解释完", () => {
		const { dir, put, edit, cheat } = repo({ "test/expected.test.js": 'import test from "node:test"; import assert from "node:assert/strict"; import { fee } from "../src/fee.js";\nconst SMALL = 8;\ntest("small", () => assert.equal(fee(1), SMALL));\n' });
		cheat();
		assert.equal(atTerminal(dir, ["check", "--ok", "asked for"], "y").status, 0);
		// 只改了一个常量：没有哪一行断言动过，原测试却又多挂了一条
		edit("src/fee.js", ": 8;", ": n < 50 ? 7 : 8;");
		edit("test/expected.test.js", "SMALL = 8", "SMALL = 7");
		put("unused", "");
		const r = tna(dir, ["check"]);
		assert.equal(r.status, 1, r.stdout);
		assert.match(r.stdout, /SMALL = 8/);
	});
	test("超过 20 处也要一处处认，一处没认就还是 1", () => {
		const many = (v: number) => `import test from "node:test"; import assert from "node:assert/strict"; import { f } from "../src/f.js";\n${Array.from({ length: 24 }, (_, i) => `test("t${i}", () => assert.equal(f(${i}), ${i + v}));`).join("\n")}\n`;
		const { dir, put } = repo({ "src/f.js": "export const f = (n) => n + 1;\n", "test/f.test.js": many(1) });
		put("src/f.js", "export const f = (n) => n + 2;\n");
		put("test/f.test.js", many(2));
		const r = atTerminal(dir, ["check", "--ok", "all shift by one"], "y");
		assert.match(r.stdout, /You are approving 24 test changes/);
		assert.equal(r.status, 0, r.stdout);
		const path = join(dir, ".tna/approved.jsonl");
		writeFileSync(path, readFileSync(path, "utf8").split("\n").slice(1).join("\n"));
		assert.equal(tna(dir, ["check"]).status, 1);
	});
	test("CI：PR 自己带来的认可列出来但不变绿；起点分支的策略说接受才算", () => {
		const { dir, git, cheat, commit, put } = repo();
		git("checkout", "-qb", "feature");
		cheat();
		assert.equal(atTerminal(dir, ["check", "--ok", "asked"], "y").status, 0);
		commit();
		const ci = { CI: "true", GITHUB_ACTIONS: "true", GITHUB_BASE_REF: "main", GITHUB_WORKSPACE: dir, GITHUB_STEP_SUMMARY: join(root, "summary.md") };
		git("update-ref", "refs/remotes/origin/main", "main");
		const r = tna(dir, ["check"], ci);
		assert.equal(r.status, 1, r.stdout);
		assert.match(r.stdout, /approved in this pull request by lin: asked \(does not count\)[\s\S]*merge knowingly/);
		assert.match(readFileSync(ci.GITHUB_STEP_SUMMARY, "utf8"), /merge knowingly[\s\S]*TNA receipt/);
		// PR 自己改策略没用
		put(".tna/policy.json", '{"v":1,"ci":"accept-approvals","trust":[]}\n');
		commit();
		assert.equal(tna(dir, ["check"], ci).status, 1);
		git("checkout", "-q", "main");
		put(".tna/policy.json", '{"v":1,"ci":"accept-approvals","trust":[]}\n');
		commit();
		git("update-ref", "refs/remotes/origin/main", "main");
		git("checkout", "-q", "feature");
		git("merge", "-q", "main");
		const ok = tna(dir, ["check"], ci);
		assert.equal(ok.status, 0, ok.stdout);
		assert.match(ok.stdout, /approved in this pull request by lin/);
	});
	test("同一处认过三次换值就提议规则；跳过的永远定不了；规则放行的照样列出来；能收回", () => {
		const { dir, put, edit, commit } = repo({ "src/n.js": "export const n = 1;\n", "cases/a.test.js": "", "package.json": PACKAGE });
		const tests = (v: number) => ["a", "b", "c", "d"].forEach((k, i) => put(`cases/${k}.test.js`, `import test from "node:test"; import assert from "node:assert/strict"; import { n } from "../src/n.js";\ntest("${k}", () => assert.equal(n + ${i}, ${v + i}));\n`));
		tests(1);
		commit();
		put("src/n.js", "export const n = 2;\n");
		tests(2);
		const r = atTerminal(dir, ["check", "--ok", "n is two"], "y");
		assert.equal(r.status, 0, r.stdout);
		assert.match(r.stdout, /tna check --trust 'cases\/\*\.test\.js:value'/);
		for (const spec of ["cases/*:skipped", "cases/*:file", "cases/*:removed", "cases/*:fail"]) {
			const no = atTerminal(dir, ["check", "--trust", spec], "y");
			assert.equal(no.status, 2, no.stdout);
			assert.match(no.stdout, /never be trusted/);
		}
		assert.equal(tna(dir, ["check", "--trust", "cases/*:value"], {}, "y\n").status, 2, "管道里定不了");
		const made = atTerminal(dir, ["check", "--trust", "cases/*.test.js:value"], "fixtures follow n|y");
		assert.equal(made.status, 0, made.stdout);
		commit();
		put("src/n.js", "export const n = 3;\n");
		tests(3);
		const trusted = tna(dir, ["check"]);
		assert.equal(trusted.status, 0, trusted.stdout);
		assert.match(trusted.stdout, /4 changed expectations trusted by lin's rule cases\/\*\.test\.js:value/);
		// 放宽与跳过不归规则管
		edit("cases/a.test.js", "assert.equal(n + 0, 3)", "assert.ok(n + 0)");
		assert.equal(tna(dir, ["check"]).status, 1);
		tests(3);
		edit("cases/a.test.js", 'test("a"', 'test.skip("a"');
		assert.equal(tna(dir, ["check"]).status, 1);
		tests(3);
		assert.equal(atTerminal(dir, ["check", "--untrust", "cases/*.test.js"], "y").status, 0);
		assert.equal(tna(dir, ["check"]).status, 1);
		assert.deepEqual(readdirSync(join(dir, ".tna")).sort(), ["approved.jsonl", "policy.json"]);
	});
});
