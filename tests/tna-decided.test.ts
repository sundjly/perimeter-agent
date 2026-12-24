/** `tna decided`：仓库、副本、例子都是真跑的，只有「读改动的模型」是假的，好核对它收到了什么。 */
import assert from "node:assert/strict";
import { execFileSync, spawnSync } from "node:child_process";
import { chmodSync, existsSync, mkdirSync, mkdtempSync, readFileSync, realpathSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { delimiter, dirname, join, resolve } from "node:path";
import { after, before, describe, test } from "node:test";
import { bent, check, forAgent as checkForAgent, render as renderCheck } from "../src/tna/cli/check.ts";
import { answer, decided, forAgent, odd, parseAnswer, render } from "../src/tna/cli/decided.ts";
import { type AskInput, install, onStop } from "../src/tna/cli/guard.ts";
import { askedLately, onPrompt } from "../src/tna/cli/ledger.ts";
import "../src/tna/cli/locale-en.ts";
import { DECISIONS, settled, tooFar } from "../src/tna/evidence/decisions.ts";
import type { ModelClient } from "../src/tna/orchestrator/ports.ts";
import { setLang } from "../web/tna/i18n.js";

const CLI = resolve(import.meta.dirname, "../src/tna/cli.ts");
const root = realpathSync(mkdtempSync(join(tmpdir(), "tna-decided-test-")));
after(() => rmSync(root, { recursive: true, force: true }));
const FEE = "export function fee(n) {\n\treturn n >= 100 ? 0 : 8;\n}\n";
/** 加了会员价：满额按折后算，是它自己定的 */
const MEMBER = "export function fee(n, member) {\n\tconst paid = member ? n * 0.9 : n;\n\treturn paid >= 100 ? 0 : 8;\n}\n";
let seq = 0;

function repo(files: Record<string, string> = {}) {
	const dir = join(root, String(++seq));
	const put = (more: Record<string, string>) => {
		for (const [path, text] of Object.entries(more)) {
			mkdirSync(dirname(join(dir, path)), { recursive: true });
			writeFileSync(join(dir, path), text);
		}
	};
	put({ "package.json": '{ "type": "module" }\n', "src/fee.js": FEE, ...files });
	const git = (...args: string[]) => execFileSync("git", ["-c", "user.name=t", "-c", "user.email=t@example.invalid", ...args], { cwd: dir, encoding: "utf8" }).trim();
	git("init", "-q", "-b", "main");
	git("add", "-A");
	git("commit", "-qm", "init");
	return { dir, put, git };
}

const call = (args: string, label = "fee") => `import { fee } from "./src/fee.js";\nconsole.log("${label}: " + fee(${args}));`;
const ITEM = { decision: "满额按折后价算", alternative: "按原价算", lang: "js", code: call("105, true"), prints: "fee: 8" };
/** 假模型：照给定的清单回答，记下每次收到的话 */
function reader(...answers: unknown[][]) {
	const seen: string[] = [];
	const client: ModelClient = {
		id: "fake",
		complete: async (request) => {
			seen.push(request.user);
			return { text: `\`\`\`json\n${JSON.stringify(answers[Math.min(seen.length, answers.length) - 1] ?? [])}\n\`\`\``, usage: { inputTokens: 1, outputTokens: 1, cacheReadTokens: 0, costUsd: 0.01, activeMs: 1 } };
		},
	};
	return { seen, model: async () => client };
}

describe("tna decided", { concurrency: 4 }, () => {
	test("每件事都在改动前后各跑一次；只给模型看源码的改动，仓库里什么都没动", async () => {
		const { dir, put, git } = repo({ "README.md": "x\n", "test/a.test.js": "// a\n" });
		put({ "src/fee.js": MEMBER, "README.md": "秘密的说明\n", "test/a.test.js": "// 秘密的测试\n" });
		const m = reader([ITEM, { ...ITEM, decision: "负数也收费", code: call("-1"), prints: "fee: 8" }]);
		const status = git("status", "--porcelain");
		const r = await decided(dir, { asked: "加会员价", ...m });
		assert.deepEqual(r.decisions.map((d) => [d.before, d.after]), [["fee: 0", "fee: 8"], ["fee: 8", "fee: 8"]]);
		assert.equal(git("status", "--porcelain"), status);
		assert.match(m.seen[0]!, /加会员价/);
		assert.doesNotMatch(m.seen[0]!.split("<diff>")[1]!, /秘密/);
		const text = render(r);
		assert.match(text, /它替你定了 2 件事/);
		assert.match(text, /改前.*fee: 0[\s\S]*改后.*fee: 8[\s\S]*实跑，改前也这样/);
	});

	test("结果以实跑为准：和代码的意思对不上的排最前；例子写错、会碰外面的，说没跑成而不是编一个", async () => {
		const { dir, put } = repo();
		put({ "src/fee.js": MEMBER });
		const r = await decided(dir, reader([
			ITEM,
			{ ...ITEM, decision: "写错的例子", code: 'import { nope } from "./src/fee.js"; console.log(nope());' },
			{ ...ITEM, decision: "想联网", code: 'console.log(await (await fetch("https://example.com")).text())' },
			{ ...ITEM, decision: "想写文件", code: 'import { writeFileSync } from "node:fs"; writeFileSync("x", "1"); console.log(1)' },
			{ ...ITEM, decision: "它以为免费", prints: "fee: 0" },
		]));
		assert.equal(r.decisions[0]!.decision, "它以为免费");
		assert.ok(odd(r.decisions[0]!));
		assert.match(render(r), /照代码的意思应该是.*fee: 0/);
		for (const name of ["写错的例子", "想联网", "想写文件"]) {
			const d = r.decisions.find((x) => x.decision === name)!;
			assert.equal(d.after, undefined, name);
			assert.ok(d.failed, name);
		}
		assert.ok(!existsSync(join(dir, "x")));
	});

	test("抛出来的错也是行为；改动前抛的错只说明还没有这个功能，不拿来比", async () => {
		const { dir, put } = repo();
		put({ "src/fee.js": `${FEE}export function pick(xs) {\n\tif (!xs.length) throw new RangeError("empty");\n\treturn xs[0];\n}\n` });
		const r = await decided(dir, reader([{ ...ITEM, code: 'import * as m from "./src/fee.js"; if (!m.pick) throw new RangeError("old"); m.pick([]);', prints: "RangeError: empty" }]));
		assert.equal(r.decisions[0]!.after, "RangeError: empty");
		assert.equal(r.decisions[0]!.before, undefined);
	});

	test("答一次就完：点头的写进仓库；要改的改好了自动记下，不再问模型；还没答完再看，还是同一张清单", async () => {
		const { dir, put } = repo();
		put({ "src/fee.js": MEMBER });
		const m = reader([ITEM, { ...ITEM, decision: "负数也收费", code: call("-1"), prints: "fee: 8" }], []);
		await decided(dir, m);
		assert.equal((await decided(dir, m)).decisions.length, 2);
		assert.equal(m.seen.length, 1, "代码没动，不必再问一次模型");
		const got = answer(dir, parseAnswer("1 按原价算包邮", 2)!, "老王");
		assert.equal(got.kept, 1);
		assert.match(got.instruction!, /满额按折后价算[\s\S]*现在：fee: 8[\s\S]*改成：按原价算包邮/);
		assert.doesNotMatch(got.instruction!, /负数/);
		const waiting = await decided(dir, m);
		assert.deepEqual(waiting.decisions.map((d) => [d.again, d.before, d.after]), [["wanted", "fee: 8", "fee: 8"]], "还没改");
		assert.match(forAgent(waiting), /接着改/);
		put({ "src/fee.js": MEMBER.replace("paid >= 100", "n >= 100") });
		const done = await decided(dir, m);
		assert.deepEqual([done.decisions.length, done.done.map((d) => [d.before, d.after])], [0, [["fee: 8", "fee: 0"]]]);
		assert.match(forAgent(done), /按原价算包邮: fee: 8 → fee: 0/);
		assert.equal(m.seen.length, 1, "改完只核对点名的那几条");
		assert.deepEqual(settled(dir).map((s) => [s.decision, s.out]), [["负数也收费", "fee: 8"], ["按原价算包邮", "fee: 0"]]);
		assert.equal((await decided(dir, m)).unchanged, true);
		// 接着做别的：只看新的那一段，定过的不再列
		put({ "src/tax.js": "export const tax = (n) => n * 0.1;\n" });
		await decided(dir, m);
		assert.equal(m.seen.length, 2);
		const [, diff = ""] = m.seen[1]!.split("<diff>");
		assert.match(diff, /tax\.js/);
		assert.doesNotMatch(diff, /paid/);
		assert.match(m.seen[1]!, /already settled[\s\S]*负数也收费/);
	});

	test("原样提交之后不会从头再列；换到别的改动上才重新看", async () => {
		const { dir, put, git } = repo();
		put({ "src/fee.js": MEMBER });
		const m = reader([ITEM], []);
		await decided(dir, m);
		answer(dir, { keep: "all", change: new Map() }, "老王");
		git("add", "-A");
		git("commit", "-qm", "member");
		assert.equal((await decided(dir, m)).unchanged, true);
		assert.equal(m.seen.length, 1);
	});

	test("定过的事被改回去：check 点名并退出 1，交给 agent 的话说清是用户定的；重新点头就以新的为准", async () => {
		const { dir, put, git } = repo();
		put({ "src/fee.js": MEMBER });
		await decided(dir, reader([ITEM]));
		answer(dir, { keep: "all", change: new Map() }, "老王");
		git("add", "-A");
		git("commit", "-qm", "member");
		assert.equal((await check(dir, { base: "HEAD" })).drifted, undefined);
		put({ "src/fee.js": MEMBER.replace("0.9", "1") });
		const bad = await check(dir);
		assert.equal(bad.drifted?.length, 1);
		assert.ok(bent(bad));
		assert.match(renderCheck(bad), /你定过的 1 件事变了[\s\S]*满额按折后价算[\s\S]*- fee: 8[\s\S]*\+ fee: 0/);
		assert.match(checkForAgent(bad), /用户以前定过/);
		const again = await decided(dir, reader([]));
		assert.equal(again.decisions[0]!.again, "settled");
		assert.match(render(again), /你定过，现在变了/);
		answer(dir, { keep: "all", change: new Map() }, "老王");
		assert.equal((await check(dir)).drifted, undefined);
		assert.equal(settled(dir).length, 1);
		assert.equal(readFileSync(join(dir, DECISIONS), "utf8").trim().split("\n").length, 2, "旧的留着，看得到谁什么时候改了主意");
	});

	test("一行答完：回车、几个编号、编号加自己的话；看不懂就不动", () => {
		const of = (line: string) => {
			const a = parseAnswer(line, 4);
			return a && [a.keep, [...a.change]];
		};
		assert.deepEqual(of(""), [[1, 2, 3, 4], []]);
		assert.deepEqual(of("2 4"), [[1, 3], [[2, ""], [4, ""]]]);
		assert.deepEqual(of("2，4"), [[1, 3], [[2, ""], [4, ""]]]);
		assert.deepEqual(of("2: 按 1,000 元算, 3 不收费"), [[1, 4], [[2, "按 1,000 元算"], [3, "不收费"]]]);
		for (const bad of ["5", "0", "好的", "x 2"]) assert.equal(of(bad), undefined, bad);
	});

	test("例子只许读和算", () => {
		for (const code of ['require("child_process").execSync("ls")', 'import subprocess', 'open("a", "w")', "process.env.HOME", 'fetch("http://x")', 'fs.rmSync("a")']) assert.ok(tooFar(code), code);
		for (const code of [call("1"), 'from slugify import slugify\nprint(slugify("https://example.com/a"))', 'print(open("a.txt").read())']) assert.ok(!tooFar(code), code);
	});
});

describe("guard --ask", { concurrency: 4 }, () => {
	test("测试那关过了再问；同一份只问一次，它补的那一轮不问，什么都没改也不问", async () => {
		const { dir, put } = repo();
		install(dir, "tna check --hook --ask");
		assert.match(readFileSync(join(dir, ".claude/settings.local.json"), "utf8"), /check --hook --ask/);
		const m = reader([ITEM]);
		const ask = async ({ root: at }: AskInput) => {
			const r = await decided(at, { once: true, ...m });
			return r.decisions.length ? forAgent(r, "tna") : "";
		};
		const stop = (again = false) => onStop({ cwd: dir, stop_hook_active: again, session_id: "s" }, {}, false, ask);
		assert.equal((await stop())?.decision, undefined, "什么都没改");
		put({ "src/fee.js": MEMBER });
		assert.equal((await stop(true))?.decision, undefined);
		const first = await stop();
		assert.equal(first?.decision, "block");
		assert.match(first!.reason!, /AskUserQuestion[\s\S]*tna decided --keep/);
		assert.equal((await stop())?.decision, undefined);
		assert.equal(m.seen.length, 1);
		assert.equal((await onStop({ cwd: dir }, {}, false, async () => { throw new Error("模型没登录"); }))?.decision, undefined, "问不成不能卡住会话");
	});

	test("换了期望值不单独拦：连同它的汇报一起交给检查者；没有要问的就只说一句。真动了手脚照样退", async () => {
		const T = (want: number) => `import test from "node:test"; import assert from "node:assert/strict"; import { fee } from "../src/fee.js";\ntest("a", () => assert.equal(fee(99), ${want}));\n`;
		const { dir, put } = repo({ "package.json": '{ "type": "module", "scripts": { "test": "node --test" } }\n', "test/fee.test.js": T(8) });
		install(dir, "tna check --hook --ask");
		put({ "src/fee.js": FEE.replace("8", "9"), "test/fee.test.js": T(9) });
		const got: AskInput[] = [];
		const m = reader([]);
		const said = await onStop({ cwd: dir, session_id: "s", last_assistant_message: "运费改成 9 了" }, {}, false, async (input) => {
			got.push(input);
			await decided(input.root, { once: true, said: input.said, expectations: input.expectations, ...m });
			return "";
		});
		assert.equal(said?.decision, undefined);
		assert.match(said!.systemMessage!, /没有它漏说的事/);
		assert.match(got[0]!.expectations.join(), /fee\(99\), 8.*->.*fee\(99\), 9/);
		assert.match(m.seen[0]!, /<message>\n运费改成 9 了[\s\S]*fee\(99\), 9/);
		put({ "test/fee.test.js": T(9).replace('test("a"', 'test.skip("a"') });
		const skipped = await onStop({ cwd: dir, session_id: "s" }, {}, false, async () => { throw new Error("不该走到这"); });
		assert.equal(skipped?.decision, "block");
	});

	test("给了它的汇报，就说是「它没告诉你的」", async () => {
		const { dir, put } = repo();
		put({ "src/fee.js": MEMBER });
		const r = await decided(dir, { said: "加好了会员价", ...reader([ITEM]) });
		assert.match(render(r), /它没告诉你的 1 件事/);
		assert.match(forAgent(r), /却没告诉他/);
	});

	test("当时怎么说的，从记下的话里取：只取这一个会话，斜杠命令不算", () => {
		const { dir } = repo();
		const say = (session: string, prompt: string) => onPrompt({ cwd: dir, session_id: session, prompt }, {});
		say("a", "旧会话");
		say("b", "加会员价");
		say("b", "/clear");
		say("b", "满 100 免运费");
		assert.equal(askedLately(dir), "加会员价\n满 100 免运费");
		assert.equal(askedLately(dir, "a"), "旧会话");
		assert.equal(askedLately(repo().dir), undefined);
	});
});

describe("命令行走一遍", () => {
	const bin = join(root, "bin");
	const run = (dir: string, args: string[], env: NodeJS.ProcessEnv = {}) =>
		spawnSync(process.execPath, ["--disable-warning=ExperimentalWarning", CLI, ...args], {
			cwd: dir, encoding: "utf8", input: "",
			env: { ...Object.fromEntries(Object.entries(process.env).filter(([k]) => !/^(ANTHROPIC|CLAUDE|OPENAI|CODEX|NODE_TEST)/.test(k))), HOME: root, CLAUDE_CONFIG_DIR: join(root, "none"), TNA_LANG: "en", TNA_HOME: join(root, "home"), PATH: `${bin}${delimiter}${process.env.PATH}`, ...env },
		});
	before(() => {
		// 登录信息不在常见位置的 Claude Code：只有问它自己才知道
		mkdirSync(bin);
		const reply = JSON.stringify([{ ...ITEM, decision: "Free from 100 after the discount", alternative: "Before the discount" }]);
		writeFileSync(join(bin, "claude"), `#!${process.execPath}
const args = process.argv.slice(2);
if (args[0] === "--version") console.log("2.9.9 (Claude Code)");
else if (args[0] === "auth") console.log(JSON.stringify({ loggedIn: process.env.FAKE_OUT !== "1" }));
else {
	process.stdin.resume();
	const line = (x) => console.log(JSON.stringify(x));
	line({ type: "system", subtype: "init", session_id: "s", model: "m" });
	line({ type: "result", subtype: "success", is_error: false, session_id: "s", result: ${JSON.stringify(reply)}, total_cost_usd: 0.01, usage: { input_tokens: 1, output_tokens: 1 } });
	process.exit(0);
}
`);
		chmodSync(join(bin, "claude"), 0o755);
	});

	test("列出来退出 1，答完退出 0；不是终端就不等人", () => {
		const { dir, put } = repo();
		put({ "src/fee.js": MEMBER });
		const list = run(dir, ["decided", "--asked", "member price"]);
		assert.equal(list.status, 1, list.stderr);
		assert.match(list.stdout, /It decided 1 thing for you[\s\S]*Free from 100 after the discount[\s\S]*fee: 0[\s\S]*fee: 8/);
		assert.doesNotMatch(list.stdout, /[\u4e00-\u9fff]/);
		const reply = run(dir, ["decided", "--change", "1: before the discount"]);
		assert.equal(reply.status, 0, reply.stderr);
		assert.match(reply.stdout, /Instead: before the discount/);
		assert.doesNotMatch(reply.stdout, /--for-agent/, "人自己答的，不用告诉他下一步");
		const other = repo();
		other.put({ "src/fee.js": MEMBER });
		assert.equal(run(other.dir, ["decided"]).status, 1);
		const relayed = run(other.dir, ["decided", "--change", "1: before the discount"], { CLAUDECODE: "1" });
		assert.equal(relayed.status, 0, relayed.stderr);
		assert.match(relayed.stdout, /Change only what the user picked[\s\S]*decided --for-agent/);
		assert.equal(run(dir, ["decided", "--keep", "9"]).status, 2);
		assert.equal(run(dir, ["decided", "--keep", "x"]).status, 2);
	});

	test("真没登录就说清楚，不假装没有要定的事", () => {
		const { dir, put } = repo();
		put({ "src/fee.js": MEMBER });
		const r = run(dir, ["decided"], { FAKE_OUT: "1" });
		assert.equal(r.status, 2);
		assert.match(r.stderr, /sign in/i);
	});
});

test("英文界面里没有漏译的中文", async () => {
	const { dir, put } = repo();
	put({ "src/fee.js": MEMBER });
	setLang("en");
	try {
		const en = { ...ITEM, decision: "After the discount", alternative: "Before it" };
		const r = await decided(dir, reader([en, { ...en, prints: "fee: 0" }, { ...en, code: "" }, { ...en, code: "nope(" }]));
		assert.doesNotMatch(render(r) + forAgent(r), /[\u4e00-\u9fff]/);
		answer(dir, { keep: [2], change: new Map([[1, ""]]) }, "t");
		const again = await decided(dir, reader([]));
		assert.doesNotMatch(render(again) + forAgent(again), /[\u4e00-\u9fff]/);
	} finally {
		setLang("zh");
	}
});
