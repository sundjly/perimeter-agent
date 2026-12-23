/** 反证：检查本身靠不靠得住。真的拷目录、真的跑测试，不模拟。 */
import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync, statSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { after, test } from "node:test";
import { openFork } from "../src/tna/agents/fork.ts";
import { breakLine, counterCheck, counterGaps, fixable, maskCode, revert, vouches } from "../src/tna/evidence/counter.ts";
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
	assert.equal(risk(c).level, "R1");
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
