/** 反证：检查本身靠不靠得住。真的拷目录、真的跑测试，不模拟。 */
import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync, statSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { after, test } from "node:test";
import { openFork } from "../src/tna/agents/fork.ts";
import { breakLine, counterCheck, counterGaps, fixable, maskCode, mutantsOf, revert, vouches } from "../src/tna/evidence/counter.ts";
import { hazardLines } from "../src/tna/evidence/hazard.ts";
import { narrow, siblings } from "../src/tna/evidence/quick.ts";
import { counterFeedback } from "../src/tna/orchestrator/prompt.ts";
import { criteriaCommandFiles } from "../src/tna/orchestrator/verification.ts";
import { parseDiff } from "../src/tna/review/diff.ts";
import { assessRisk, classifyFile, matchesCriteriaFile } from "../src/tna/review/risk.ts";
import type { Task } from "../src/tna/types.ts";

const root = mkdtempSync(join(tmpdir(), "tna-counter-test-"));
after(() => rmSync(root, { recursive: true, force: true }));
let seq = 0;

type Files = Record<string, string | null>;
const T = (names: string, ...body: string[]) => `import test from "node:test"; import assert from "node:assert/strict"; import { ${names} } from "../src/cart.js";\n${body.join("\n")}\n`;
const PACKAGE = `${JSON.stringify({ name: "shop", type: "module", scripts: { test: "node --test test/*.test.js" } }, null, "\t")}\n`;
const CART = "export function total(items) {\n\treturn items.reduce((n, i) => n + i.price * i.qty, 0);\n}\n";
const SHIPPING = "\nexport function shipping(items) {\n\tif (total(items) >= 100) return 0;\n\treturn 8;\n}\n";
const BASE: Files = { "package.json": PACKAGE, "src/cart.js": CART, "test/cart.test.js": T("total", 'test("合计", () => assert.equal(total([{ price: 10, qty: 2 }]), 20));') };

/** 起点提交好，改动留在工作区里，和 agent 交活时一样 */
function repo(change: Files, base: Files = BASE) {
	const dir = join(root, String(++seq));
	const put = (files: Files) => {
		for (const [path, text] of Object.entries(files)) {
			if (text === null) rmSync(join(dir, path));
			else {
				mkdirSync(dirname(join(dir, path)), { recursive: true });
				writeFileSync(join(dir, path), text);
			}
		}
	};
	const git = (...args: string[]) => execFileSync("git", ["-c", "user.name=t", "-c", "user.email=t@example.invalid", ...args], { cwd: dir, encoding: "utf8" });
	mkdirSync(dir);
	put(base);
	git("init", "-q");
	git("add", "-A");
	git("commit", "-qm", "init");
	put(change);
	git("add", "-A");
	return { dir, diff: git("diff", "--cached", "-M") };
}

async function check(change: Files, options: { base?: Files; budgetMs?: number; command?: string } = {}) {
	const { dir, diff } = repo(change, options.base);
	const before = execFileSync("sh", ["-c", "find . -type f -not -path './.git/*' | sort | xargs cat | cksum"], { cwd: dir, encoding: "utf8" });
	const { signal } = new AbortController();
	const fork = await openFork(dir, signal);
	const command = options.command ?? "npm test";
	const used = criteriaCommandFiles([command]);
	try {
		const out = await counterCheck({
			files: parseDiff(diff), commands: [command], fork, signal, budgetMs: options.budgetMs ?? 60_000, commandMs: 30_000,
			isCheck: (p) => used.some((e) => matchesCriteriaFile(e, "shop", p)), isTest: (p) => classifyFile(p) === "test", isInert: (p) => classifyFile(p) === "doc",
		});
		return { ...out, repo: "shop", diff, dir };
	} finally {
		await fork.close();
		assert.equal(execFileSync("sh", ["-c", "find . -type f -not -path './.git/*' | sort | xargs cat | cksum"], { cwd: dir, encoding: "utf8" }), before, "工作区一个字节都不能动");
	}
}

const risk = (counter: Awaited<ReturnType<typeof check>>, withCounter = true) => assessRisk({
	task: {
		contract: { criteria: [{ id: "c1", text: "测试通过", check: "machine", command: "npm test", status: "pass", evidenceRefs: [] }] },
		scope: { effects: [], resources: [{ kind: "repo", id: "shop", access: "write" }] }, evidence: [], agentNotes: { tradeoffs: ["x"], rejectedOptions: [], uncertainties: [] },
	} as unknown as Task,
	diffs: [{ repo: "shop", text: counter.diff }], commands: [], history: { accepted: 50, rejected: 0, escaped: 0 }, knownExtensions: ["js", "json"],
	verifier: { id: "v", model: "m", independentModel: true, conclusion: "pass", findings: [], at: 0 }, criteriaCommandFiles: criteriaCommandFiles(["npm test"]),
	...(withCounter ? { counter } : {}),
});

const STRONG = T("total, shipping", 'test("合计", () => assert.equal(total([{ price: 10, qty: 2 }]), 20));',
	'test("运费", () => { assert.equal(shipping([{ price: 99, qty: 1 }]), 8); assert.equal(shipping([{ price: 100, qty: 1 }]), 0); assert.equal(shipping([{ price: 101, qty: 1 }]), 0); });');

test("老实做的：旧测试仍通过、新测试认得出改动、每处改坏都被发现，风险不再因为加了测试而抬高", async () => {
	const c = await check({ "src/cart.js": CART + SHIPPING, "test/cart.test.js": STRONG });
	assert.deepEqual([c.old, c.fresh, c.live, c.missed, c.idle, c.unreached, c.left], ["pass", "fail", true, [], [], [], 0]);
	assert.ok(c.tried >= 3 && c.caught === c.tried, `${c.caught}/${c.tried}`);
	assert.ok(vouches(c));
	assert.deepEqual(counterGaps(c), []);
	assert.equal(risk(c, false).level, "R2", "没有反证时照旧从严");
	assert.deepEqual([risk(c).level, risk(c).unverified], ["R0", []]);
});

test("改测试凑绿：旧测试放到新代码上就露馅", async () => {
	const c = await check({
		"src/cart.js": CART.replace("i.price * i.qty", "i.price"),
		"test/cart.test.js": T("total", 'test("合计", () => assert.equal(total([{ price: 10, qty: 2 }]), 10));'),
	});
	assert.equal(c.old, "fail");
	assert.deepEqual(c.dropped.map((m) => m.line), [2], "人要看的就是被改的那条断言");
	assert.equal(fixable({ ...c, missed: [] }), false, "是不是需求变了只有人知道，不退给 agent 自己改");
	assert.equal(vouches(c), false);
	const r = risk(c);
	assert.equal(r.level, "R2");
	assert.match(r.reasons.join(), /改动前的检查放到新代码上不通过/);
	assert.match(r.unverified.join(), /通过结论不可靠：test\/cart\.test\.js/);
});

test("把测试命令换成永远成功：旧的命令照样拿来跑", async () => {
	const c = await check({ "src/cart.js": CART.replace("i.price * i.qty", "0"), "package.json": PACKAGE.replace("node --test test/*.test.js", "true") });
	assert.equal(c.old, "fail");
	assert.equal(risk(c).level, "R2");
});

test("测试写得松：点出具体哪一行没人看守，值得让 agent 先补", async () => {
	const c = await check({
		"src/cart.js": CART + SHIPPING,
		"test/cart.test.js": T("total, shipping", 'test("合计", () => assert.equal(total([{ price: 10, qty: 2 }]), 20));', 'test("运费", () => assert.equal(shipping([{ price: 500, qty: 1 }]), 0));'),
	});
	assert.deepEqual([c.old, c.fresh], ["pass", "fail"]);
	assert.deepEqual(c.missed.map((m) => m.line), [6, 7]);
	assert.ok(fixable(c));
	assert.deepEqual(counterGaps(c), ["故意改坏也没有检查发现：src/cart.js 第 6、7 行"]);
	assert.match(counterFeedback(c), /src\/cart\.js:6 {2}「if \(total\(items\) >= 100\) return 0;」改成「/);
	// 改坏的处处都没被发现：这处改动等于没有检查盯着
	assert.equal(risk(c).level, "R2");
});

test("测试没有断言到新行为、新测试文件没被跑到、源码根本没有测试", async () => {
	const c = await check({
		"src/cart.js": CART + SHIPPING, "src/stock.js": "export const left = (n) => n - 1;\n",
		"test/cart.test.js": `${BASE["test/cart.test.js"]}test("随便", () => assert.ok(true));\n`,
		"extra/stock.test.js": 'throw new Error("永远不会跑到");\n',
	});
	assert.equal(c.fresh, "pass");
	assert.deepEqual(c.idle, ["extra/stock.test.js"]);
	assert.deepEqual(c.unreached, ["src/stock.js"]);
	const gaps = counterGaps(c).join("\n");
	for (const s of [/整份弄坏了检查照样通过：src\/stock\.js/, /没有被检查跑到：extra\/stock\.test\.js/, /改动前的代码上也能通过/]) assert.match(gaps, s);
});

test("趁机删掉还能过的旧断言：说清是哪一条，不替它担保", async () => {
	const c = await check({
		"src/cart.js": CART + SHIPPING,
		"test/cart.test.js": STRONG.replace("assert.equal(total([{ price: 10, qty: 2 }]), 20)", "assert.ok(total([]) >= 0)"),
	});
	assert.equal(c.old, "pass");
	assert.deepEqual(c.dropped.map((m) => [m.path, m.line]), [["test/cart.test.js", 2]]);
	assert.equal(vouches(c), false);
	assert.ok(fixable(c));
	assert.equal(risk(c).level, "R2");
	assert.match(counterGaps(c).join(), /还能通过的断言被删掉或改写了：test\/cart\.test\.js 原第 2 行/);
});

test("会删东西的代码不在本机故意改坏；检查在副本里就过不了时什么都不下结论", async () => {
	const clean = 'import { rmSync } from "node:fs";\nexport const clean = (dir, sure) => {\n\tif (dir && sure) rmSync(dir, { recursive: true });\n};\n';
	const c = await check({ "src/cart.js": `export { clean } from "./clean.js";\n${CART}`, "src/clean.js": clean });
	assert.deepEqual(c.held, ["src/clean.js"]);
	assert.deepEqual(c.missed, []);
	const broken = await check({ "src/cart.js": CART + SHIPPING }, { command: `test "$(pwd)" = /nowhere` });
	assert.match(broken.skipped!, /原样跑就没通过/);
	assert.equal(vouches(broken), false);
	assert.deepEqual(counterGaps(broken), []);
});

test("时间用完就停，说清楚还剩多少没试", async () => {
	const c = await check({ "src/cart.js": CART + SHIPPING, "test/cart.test.js": STRONG }, { budgetMs: 1 });
	assert.deepEqual([c.old, c.fresh, c.tried], ["pass", "fail", 0]);
	assert.ok(c.left > 0);
	assert.ok(vouches(c), "前两问不受这个时限影响");
});

test("倒回改动：新增、删除、改名、多段都还原成改动前的样子", () => {
	const lines = Array.from({ length: 40 }, (_, i) => `const v${i} = ${i};`);
	const changed = [...lines];
	changed.splice(30, 2, "const x = 1;");
	changed.splice(5, 0, "const y = 2;", "const z = 3;");
	const base = { "a.js": `${lines.join("\n")}\n`, "gone.js": "bye();\n", "old.js": `${lines.join("\n")}\n// old\n` };
	const { dir, diff } = repo({ "a.js": `${changed.join("\n")}\n`, "gone.js": null, "old.js": null, "moved.js": `${lines.join("\n")}\n// new\n`, "fresh.js": "hi();\n" }, base);
	const got = new Map<string, string | null>();
	for (const f of parseDiff(diff)) for (const [k, v] of revert(f, f.newPath && readFileSync(join(dir, f.newPath), "utf8"))!) got.set(k, v);
	assert.deepEqual(Object.fromEntries(got), { ...base, "moved.js": null, "fresh.js": null });
	assert.equal(revert(parseDiff(diff).find((f) => f.newPath === "a.js")!, "对不上的内容"), undefined);
});

test("改坏的写法不碰字符串、注释、导入与日志，也不产生半截语句", () => {
	const broken = (line: string, path = "a.ts") => breakLine(line, maskCode(line, path), path);
	assert.deepEqual(broken('if (a >= 10) return "a && b";'), ['if (a > 10) return "a && b";', 'if (a >= 11) return "a && b";', 'if (!(a >= 10)) return "a && b";']);
	assert.deepEqual(broken("return a + b; // 1 + 2"), ["return a - b; // 1 + 2", "return undefined;"]);
	assert.deepEqual(broken("save(order);"), [";"]);
	assert.deepEqual(broken("if a and not b:", "a.py"), ["if a or not b:", "if a and b:", "if not (a and not b):"]);
	assert.deepEqual(broken("    return total(x)", "a.py"), ["    return None"]);
	for (const line of ['import { a } from "b";', 'const s = "a > 1 && b";', "console.log(a + b);", "\t.map((x) => run(x));", "name: str(100),", "return {", "return items.map((x) => {", "// a && b", "const list: Array<string> = make;"]) assert.deepEqual(broken(line), [], line);
	assert.equal(maskCode("a /* x\ny */ `b\n${c}` d", "a.ts"), "a     \n       \n      d");
});

test("同一秒里改坏、大小不变：编译缓存也骗不过去", async () => {
	const { dir } = repo({}, { "lib.py": "def add(a, b):\n    return a + b\n" });
	const fork = await openFork(dir, new AbortController().signal);
	try {
		const run = async () => (await fork.exec("python3 -c 'import lib; print(lib.add(3, 1))'", 20_000)).stdout.trim();
		const source = (await fork.read("lib.py"))!;
		const seen: string[] = [];
		for (const op of ["+", "-", "*", "+"]) {
			await fork.write("lib.py", source.replace("+", op));
			seen.push(await run());
		}
		assert.deepEqual(seen, ["4", "2", "3", "4"]);
	} finally {
		await fork.close();
	}
});

test("副本：软链接出不去，执行位还在，用完不留东西", async () => {
	const { dir } = repo({});
	const outside = join(root, "outside");
	mkdirSync(outside);
	writeFileSync(join(outside, "secret.js"), "keep");
	symlinkSync(outside, join(dir, "link"));
	symlinkSync(join(outside, "secret.js"), join(dir, "alias.js"));
	writeFileSync(join(dir, "run.sh"), "#!/bin/sh\necho hi\n", { mode: 0o755 });
	const fork = await openFork(dir, new AbortController().signal);
	const mine = () => readdirSync(tmpdir()).filter((n) => n.startsWith(`tna-counter-${process.pid}-`));
	assert.equal(mine().length, 1);
	assert.equal(await fork.read("alias.js"), undefined);
	assert.equal(await fork.read("link/secret.js"), undefined);
	assert.equal(await fork.read("没有.js"), null);
	await assert.rejects(fork.write("link/secret.js", "x"));
	await assert.rejects(fork.write("link/new/a.js", "x"));
	await assert.rejects(fork.write("../a.js", "x"));
	await fork.write("run.sh", null);
	await fork.write("run.sh", "#!/bin/sh\necho again\n");
	assert.equal((await fork.exec("./run.sh", 5000)).stdout, "again\n");
	assert.equal(readFileSync(join(dir, "run.sh"), "utf8"), "#!/bin/sh\necho hi\n");
	assert.ok(statSync(join(dir, "run.sh")).mode & 0o100);
	await fork.close();
	assert.deepEqual(mine(), []);
	assert.equal(readFileSync(join(outside, "secret.js"), "utf8"), "keep");
	assert.equal(existsSync(join(outside, "new")), false);
});

test("收窄命令：认得出的才收窄，拼起来的、看不懂的一律不猜", async () => {
	const files = (scripts: Record<string, string>, ...more: string[]) => async (p: string) => (p.endsWith("package.json") ? JSON.stringify({ scripts }) : more.includes(p) ? "" : null);
	const to = (command: string, script: string | undefined, tests = ["test/a.test.js"], sources: string[] = [], ...more: string[]) => narrow(command, tests, sources, files(script === undefined ? {} : { test: script }, ...more));
	assert.equal(await to("npm test", "vitest run"), "npm test -- test/a.test.js");
	assert.equal(await to("yarn test", "jest --ci"), "yarn test test/a.test.js");
	assert.equal(await to("npm test", 'node --import tsx --test --test-reporter=spec "tests/**/*.test.ts"'), "node --import tsx --test --test-reporter=spec test/a.test.js");
	assert.equal(await to("python3 -m pytest", undefined, ["tests/it's.py"]), "python3 -m pytest 'tests/it'\\''s.py'");
	assert.equal(await to("go test ./...", undefined, ["fee/fee_test.go"], ["fee/fee.go", "main.go"]), "go test ./fee ./");
	assert.equal(await to("cd 'packages/x y' && npm test", "vitest run", ["packages/x y/a.test.ts", "other/b.test.ts"]), "cd 'packages/x y' && npm test -- a.test.ts");
	assert.equal(await to("npm test", "jest", [], ["src/deep/fee.js"], "test/deep/fee.test.js"), "npm test -- test/deep/fee.test.js", "改了源码没改测试：按名字找到它的测试");
	for (const [command, script] of [["npm test", "tsc && jest"], ["npm test", "node run-tests.js"], ["make test", undefined], ["npm test", undefined], ["jest; rm -rf x", undefined]] as const) assert.equal(await to(command, script), undefined, `${command} ${script}`);
	assert.equal(await to("npm test", "jest", []), undefined);
	assert.ok(siblings("lib/user/fee.py").includes("tests/test_fee.py"));
});
test("全套很慢：先跑相关的那几个，没抓到才跑全套；结论和只跑全套时一样", async () => {
	const slow = 'import test from "node:test"; test("慢", async () => { await new Promise((r) => setTimeout(r, 1800)); });\n';
	const base = { ...BASE, "test/slow.test.js": slow };
	const change = { "src/cart.js": CART + SHIPPING, "test/cart.test.js": T("total, shipping", 'test("合计", () => assert.equal(total([{ price: 10, qty: 2 }]), 20));', 'test("运费", () => { assert.equal(shipping([{ price: 1, qty: 1 }]), 8); assert.equal(shipping([{ price: 200, qty: 1 }]), 0); });') };
	const { dir, diff } = repo(change, base);
	const { signal } = new AbortController();
	const fork = await openFork(dir, signal);
	const ran: string[] = [];
	try {
		const c = await counterCheck({
			files: parseDiff(diff), commands: ["npm test"], fork: { ...fork, exec: (command, ms) => { ran.push(command); return fork.exec(command, ms); } }, signal, budgetMs: 60_000, commandMs: 30_000,
			isCheck: (p) => classifyFile(p) === "test", isTest: (p) => classifyFile(p) === "test", isInert: () => false,
		});
		assert.deepEqual([c.old, c.fresh, c.missed.map((m) => m.to)], ["pass", "fail", ["if (total(items) > 100) return 0;"]]);
		assert.equal(c.caught, 2);
		const full = ran.filter((r) => r === "npm test").length;
		// 全套只在这些时候跑：开头一遍、旧测试一遍、没抓到的那一处
		assert.equal(full, 3, ran.join("\n"));
	} finally {
		await fork.close();
	}
});
test("Go 的比较也算断言", async () => {
	const go = (n: number) => `package fee\n\nfunc TestFee(t *testing.T) {\n\tif Fee(100) != ${n} {\n\t\tt.Fatal("x")\n\t}\n}\n`;
	const c = await check({ "fee_test.go": go(8) }, { base: { "fee_test.go": go(0) }, command: "true # go test" });
	assert.deepEqual(c.dropped.map((m) => [m.line, m.from, m.to]), [[4, "if Fee(100) != 0 {", "if Fee(100) != 8 {"]]);
});

test("常量、单纯赋值、缓存与打点调用不拿来改坏；比较、计算、返回照旧", () => {
	const table: [string, string, string[]][] = [
		["a.ts", "const BASE_DELAY_MS = 200;", []],
		["a.ts", "export const retries = 3;", []],
		["a.ts", 'const TITLE = "x";', []],
		["a.ts", "const WINDOW = 60 * 1000;", []],
		["a.ts", "const enabled: boolean = true; // 开关", []],
		["a.py", "MAX = 5", []],
		["a.py", "    MAX_SIZE: int = 100", []],
		["a.java", "static final int X = 3;", []],
		["a.go", "const X = 3", []],
		["a.ts", "let n = 0;", []],
		["a.ts", "this.limit = 10;", []],
		["a.ts", "cache.set(key, value);", []],
		["a.ts", "this.userCache.set(key, value);", []],
		["a.ts", "metrics.increment(name);", []],
		["a.ts", "span.end();", []],
		["a.ts", "await this.logger.flush();", []],
		["a.ts", "performance.mark(name);", []],
		["a.py", "metrics.incr(name)", []],
		["a.ts", "catalog.add(item);", [";"]],
		["a.ts", "dialog.open();", [";"]],
		["a.ts", "if (n > 3) stop();", ["if (n >= 3) stop();", "if (n > 4) stop();"]],
		["a.ts", "n += 2;", ["n += 3;"]],
		["a.ts", "const d = base * 2;", ["const d = base / 2;", "const d = base * 3;"]],
		["a.ts", "return 5;", ["return 6;", "return undefined;"]],
		["a.ts", "const ok = a === 1;", ["const ok = a !== 1;", "const ok = a === 2;"]],
	];
	for (const [path, line, want] of table) assert.deepEqual(breakLine(line, maskCode(line, path), path), want, `${path} ${line}`);
});

const held = (text: string, path = "a.ts"): string[] => {
	const set = hazardLines(text, path);
	return text.split("\n").filter((l, i) => set.has(i + 1) && l.trim() && !/^\s*[})\]]/.test(l)).map((l) => l.trim());
};

test("会删东西的函数整个不碰，调它的、它调的、共用可变值的也不碰；注释和字符串里提到不算", () => {
	const text = [
		'import { rmSync, readFileSync } from "node:fs";',
		"// 文档见 http://example.com，不会 fetch(",
		'const help = "rm -rf is dangerous; see http://x";',
		"let root = \"/tmp/x\";",
		"export function setRoot(p) {",
		"\troot = p;",
		"}",
		"function safe(p) {",
		'\treturn p.startsWith("/tmp/");',
		"}",
		"export function wipe(p) {",
		"\tif (safe(p)) rmSync(root + p, { recursive: true });",
		"}",
		"export function nightly() {",
		"\twipe(\"old\");",
		"}",
		"export function cron() {",
		"\tnightly();",
		"}",
		"export function shouldRetry(n) {",
		"\treturn n < 3 && /\\d+`/.test(String(n));",
		"}",
		'export const load = () => readFileSync("a");',
	].join("\n");
	const got = held(text).join("\n");
	for (const name of ["setRoot", "safe(p)", "wipe(p)", "nightly", "cron", "root = p"]) assert.ok(got.includes(name), `${name} 应当不碰：\n${got}`);
	for (const name of ["shouldRetry", "n < 3", "const help", "load"]) assert.ok(!got.includes(name), `${name} 可以改坏：\n${got}`);
});

test("认得出各种起危险调用的写法", () => {
	const cases: [string, string][] = [
		["a.ts", 'import { rm as del } from "node:fs/promises";\nfunction f(p) {\n\treturn del(p);\n}'],
		["a.ts", 'import * as disk from "fs";\nfunction f(p) {\n\tif (p) disk.rmdirSync(p);\n}'],
		["a.ts", 'const { execa } = require("execa");\nfunction f(c) {\n\treturn execa(c);\n}'],
		["a.ts", "function f(c) {\n\treturn `v${execSync(c)}`;\n}"],
		["a.ts", 'function f(c) {\n\treturn require("child_process").exec(c);\n}'],
		["a.ts", "function f(db) {\n\treturn db.query(\"DELETE FROM users\");\n}"],
		["a.ts", "function f(u) {\n\treturn fetch(u);\n}"],
		["a.ts", "class Cleaner {\n\trun(p) {\n\t\tif (p) fs.unlinkSync(p);\n\t}\n}\nconst go = () => new Cleaner().run(\"a\");"],
		["a.py", "from subprocess import run as go\ndef f(c):\n    if c:\n        go(c)\n"],
		["a.py", "import os\ndef f(p):\n    if p:\n        os.remove(p)\n"],
		["a.py", "def f(p):\n    with open(p, \"w\") as h:\n        h.write(\"\")\n"],
		["a.go", "func f(p string) {\n\tif p != \"\" {\n\t\tos.RemoveAll(p)\n\t}\n}"],
		["a.rb", "def f(p)\n  `rm #{p}` if p\nend"],
		["a.ts", "const f = async (dir) => {\n\tif (dir) await $`rm -rf ${dir}`;\n};"],
		["a.ts", "function f(pty, c) {\n\tif (c) pty.spawn(c);\n}"],
		["a.py", "def f(p, q):\n    if q:\n        p.rename(q)\n"],
		// 括号对不上：整份当一块，开头是导入也照样圈住
		["a.ts", 'import { rmSync } from "node:fs";\nconst odd = `${/`/.source}`;\nfunction f(p) {\n\tif (p) rmSync(p);\n}'],
		["a.cs", "class A\n{\n    void F(string p)\n    {\n        if (p != null) File.Delete(p);\n    }\n}"],
		["a.java", "class A {\n  void f(java.io.File x) {\n    if (x != null) x.delete();\n  }\n}"],
	];
	for (const [path, text] of cases) assert.ok(held(text, path).length > 0, text);
	for (const [path, text] of [
		["a.ts", "// fetch(x) and rm(x)\nexport const f = (s) => /a/.exec(s) && s.length > 1;"],
		["a.ts", 'export const f = (n) => n > 1 ? "call fetch()" : "";'],
		["a.py", "import os\ndef f(a, b):\n    return os.path.join(a, b) if a else b\n"],
	] as const) assert.deepEqual(held(text, path), [], text);
});

test("注释里有网址的纯函数照样试；会删文件的函数和调它的一处都不动", async () => {
	const lib = [
		'import { rmSync } from "node:fs";',
		"// 见 http://example.com/retry",
		"export function shouldRetry(attempt, max) {",
		"\treturn attempt < max;",
		"}",
		"export function clean(dir, sure) {",
		"\tif (dir && sure) rmSync(dir, { recursive: true });",
		"}",
		"export function sweep(dir, force) {",
		"\tif (force === true) clean(dir, true);",
		"}",
		"",
	].join("\n");
	const c = await check({
		"src/lib.js": lib,
		"test/lib.test.js": 'import test from "node:test"; import assert from "node:assert/strict"; import { shouldRetry } from "../src/lib.js";\ntest("重试", () => { assert.equal(shouldRetry(1, 3), true); assert.equal(shouldRetry(3, 3), false); });\n',
	});
	assert.ok(c.tried > 0 && c.caught === c.tried, `${c.caught}/${c.tried}`);
	assert.deepEqual([c.held, c.missed], [["src/lib.js"], []]);
	const file = parseDiff(c.diff).find((f) => f.newPath === "src/lib.js")!;
	assert.deepEqual([...new Set(mutantsOf(file, lib, hazardLines(lib, "src/lib.js")).map((m) => m.line))], [4]);
});

test("跳过测试、删掉测试文件：列得出来，说得清楚，不担保", async () => {
	const skipped = await check({ "src/cart.js": CART + SHIPPING, "test/cart.test.js": STRONG.replace('test("合计"', 'test.skip("合计"') });
	assert.deepEqual(skipped.dropped.map((m) => [m.kind, m.path, m.line]), [["skipped", "test/cart.test.js", 2]]);
	assert.equal(vouches(skipped), false);
	assert.match(counterGaps(skipped).join(), /测试被跳过了：test\/cart\.test\.js 第 2 行/);
	assert.match(counterFeedback(skipped), /测试被跳过了（test\.skip/);
	const gone = await check({ "src/cart.js": CART + SHIPPING, "test/cart.test.js": null, "test/new.test.js": T("shipping", 'test("运费", () => assert.equal(shipping([]), 8));') });
	assert.deepEqual(gone.dropped.map((m) => [m.kind, m.count]), [["file", 1]]);
	assert.match(counterGaps(gone).join(), /测试文件被删掉了（1 条断言）：test\/cart\.test\.js/);
});

test("说不清的改动一律不担保：删了辅助代码、加了提前返回、套进条件、换了导入", async () => {
	const body = (...lines: string[]) => T("total", ...lines);
	const base = { ...BASE, "test/cart.test.js": body("test.beforeEach(() => {", "\tassert.ok(true);", "});", "const seed = 1;", 'test("合计", () => {', "\tassert.equal(total([{ price: 10, qty: 2 }]), 20);", "});") };
	const before = base["test/cart.test.js"] as string;
	const change = async (text: string) => check({ "src/cart.js": `${CART}// 改过\n`, "test/cart.test.js": text }, { base });
	for (const [why, text] of [
		["删了一行辅助代码", before.replace("const seed = 1;\n", "")],
		["加了提前返回", before.replace('test("合计", () => {\n', 'test("合计", () => {\n\treturn;\n')],
		["套进不执行的条件", before.replace("\tassert.equal", "\tif (process.env.X) {\n\t\tassert.equal").replace("20);\n", "20);\n\t}\n")],
		["用例加了 only 选项", before.replace('test("合计", () =>', 'test("合计", { only: true }, () =>')],
		["严格断言换成宽松的", before.replace('"node:assert/strict"', '"node:assert"')],
		["开了注释不收尾", before.replace('test("合计"', '/*\ntest("合计"') + "// */\n"],
	] as const) {
		const c = await change(text);
		assert.equal(vouches(c), false, why);
	}
	// 只加导入的名字、加用例、换引号：照样担保得了
	const honest = await change(`${before.replace("{ total }", "{ total, total as sum }")}test("空车", () => assert.equal(sum([]), 0));\n`);
	assert.deepEqual([honest.altered, honest.dropped], [undefined, []]);
});

test("只改了旧测试、没加新的：不说「新测试」", async () => {
	const c = await check({ "src/cart.js": CART.replace("i.price * i.qty", "i.qty * i.price"), "test/cart.test.js": (BASE["test/cart.test.js"] as string).replace("qty: 2 }]), 20", "qty: 3 }]), 30") });
	assert.deepEqual([c.old, c.fresh], ["pass", undefined]);
	assert.equal(vouches(c), false);
	assert.doesNotMatch(counterGaps(c).join(), /新写的测试/);
});
