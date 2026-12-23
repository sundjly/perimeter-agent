/** 命令行：每条接口都有命令；参数怎么变成请求；对着真的 HTTP 服务跑日常流程与团队登录。 */
import assert from "node:assert/strict";
import { execFile } from "node:child_process";
import { mkdirSync, mkdtempSync, readFileSync, rmSync, statSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { after, before, describe, test } from "node:test";
import { setLang } from "../web/tna/i18n.js";
import { apiRoutes } from "../src/tna/cli/api-spec.ts";
import { fieldsOf, parseCall, requireAll, UsageError } from "../src/tna/cli/args.ts";
import { checkUrl, Client, targetOf } from "../src/tna/cli/client.ts";
import { BROWSER_ONLY, commands, findCommand } from "../src/tna/cli/commands.ts";
import { EXTRA, HANDLERS } from "../src/tna/cli/daily.ts";
import { openHome } from "../src/tna/cli/home.ts";
import { browserLogin } from "../src/tna/cli/login.ts";
import { clean, generic, table } from "../src/tna/cli/render.ts";
import { createTask, type Harness, harness, ORIGIN, toReview } from "./tna-api-fixture.test.ts";

const CLI = resolve(import.meta.dirname, "../src/tna/cli.ts");
const root = mkdtempSync(join(tmpdir(), "tna-commands-"));
after(() => rmSync(root, { recursive: true, force: true }));
let h: Harness;
before(async () => { h = await harness(); });
after(() => h.close());

describe("命令表", () => {
	test("每条接口都有命令，每条命令都对得上接口", () => {
		const table = apiRoutes();
		for (const r of h.server.routes) assert.ok(table.has(`${r.method} ${r.path}`), `命令行不知道这条接口：${r.method} ${r.path}`);
		const covered = new Set(commands.map((c) => c.route));
		assert.deepEqual([...table.keys()].filter((key) => !covered.has(key) && !BROWSER_ONLY.has(key)), [], "这些接口还没有命令：在 src/tna/cli/commands.ts 里加上");
		assert.deepEqual(commands.filter((c) => c.route && !table.has(c.route)).map((c) => c.name), []);
		assert.equal(new Set(commands.map((c) => c.name)).size, commands.length, "命令重名");
		for (const c of commands) {
			const fields = new Set(fieldsOf(c).map((f) => f.name));
			// watch 的编号只在本地过滤
			if (c.route && c.name !== "watch") for (const a of c.args) assert.ok(fields.has(a.field), `${c.name} 的 <${a.field}> 不是接口的字段`);
			assert.equal(findCommand([...c.name.split(" "), "x"])?.command.name, c.name);
		}
	});
	test("每个字段都给得出来：没有两个字段抢同一个旗标，也不和通用旗标撞名", () => {
		for (const c of commands) {
			const flags = fieldsOf(c).map((f) => f.flag);
			assert.equal(new Set(flags).size, flags.length, c.name);
			for (const f of flags) assert.ok(!["json", "out", "yes", "data", "help"].includes(f) && !f.startsWith("no-") && !f.endsWith("-file"), `${c.name} --${f}`);
		}
	});
});

describe("参数", () => {
	const call = (line: string[]) => {
		const { command, rest } = findCommand(line)!;
		const out = parseCall(command, rest);
		requireAll(command, out);
		return out;
	};
	const file = join(root, "note.txt");
	before(() => writeFileSync(file, "第一行\n第二行"));
	test("按接口的结构转换：数字、开关、重复、逗号、JSON、文件", () => {
		assert.deepEqual(call(["memory", "add", "project:shop", "金额用", "整数分", "--layer", "project", "--tags", "钱", "--tags", "约定"]).body, { namespace: "project:shop", content: "金额用 整数分", layer: "project", tags: ["钱", "约定"] });
		assert.deepEqual(call(["token", "create", "ci", "--kind", "service", "--scopes", "read,delegate", "--days", "30"]).body, { name: "ci", kind: "service", scopes: ["read", "delegate"], days: 30 });
		assert.equal(call(["task", "spot-check", "t1", "--no-pass"]).body.pass, false);
		assert.deepEqual(call(["task", "executor", "t1", "换", "--executor", '{"agent":"codex"}']).body, { reason: "换", executor: { agent: "codex" } });
		assert.equal(call(["changes", "t1", "--summary-file", file]).body.summary, "第一行\n第二行");
		assert.deepEqual(call(["grant", "set", "--data", '{"repo":"a","taskType":"docs","level":"L4","sampleRate":0.1}']).body, { repo: "a", taskType: "docs", level: "L4", sampleRate: 0.1 });
		assert.deepEqual(call(["tasks", "--state", "failed,running", "--limit", "5"]).query, { state: "failed,running", limit: "5" });
		assert.equal(call(["comment", "t1", "--", "--json 这个旗标不对"]).body.text, "--json 这个旗标不对");
	});
	test("不对就说清楚哪里不对，绝不带着猜测发出去", () => {
		const bad = (line: string[], re: RegExp) => assert.throws(() => call(line), (e: unknown) => e instanceof UsageError && re.test(e.message), line.join(" "));
		bad(["token", "create", "ci"], /还缺 --kind <personal\|service>/);
		bad(["grant", "set", "a", "docs", "L9"], /只能是 L0/);
		bad(["token", "create", "ci", "--days", "abc"], /要的是数字/);
		bad(["token", "create", "ci", "--days"], /后面要跟一个值/);
		bad(["token", "create", "ci", "--dayz", "3"], /不认识 --dayz.*--days/);
		bad(["memory", "confirm", "m1", "m2"], /多出来的参数：m2/);
		bad(["task", "executor", "t1", "换", "--executor", "codex"], /要的是 JSON/);
		bad(["changes", "t1", "--summary-file", "/不存在"], /读不到文件/);
	});
});

test("确认契约：--step 拆成一步接一步，--assign 改谁来做；写错了当场说，不发请求", async (t) => {
	const lines: string[] = [];
	t.mock.method(console, "log", (line: unknown) => { lines.push(String(line)); });
	const contract = { criteria: [{ id: "c1", text: "测试通过", check: "human", status: "pending", evidenceRefs: [] }], constraints: [], budget: { timeMin: 10, costUsd: 1, interrupts: 1 }, autonomy: "L2" };
	const confirm = async (line: string[], subtasks: object[] = [], repos = ["web"]) => {
		const task = { id: "task_1", title: "导出", kind: "task", state: "clarifying", version: 2, draft: { contract, subtasks, openQuestions: [], scope: { resources: repos.map((id) => ({ kind: "repo", id, access: "write" })) } } };
		let sent: any;
		const client = { json: async (method: string, _path: string, init?: { body: unknown }) => (method === "GET" ? { task, children: [] } : (sent = init!.body, { task })) };
		const command = commands.find((c) => c.name === "confirm")!;
		await HANDLERS.confirm!({ client, call: parseCall(command, ["task_1", ...line], EXTRA.confirm), project: () => undefined } as never);
		return sent;
	};
	const sent = await confirm(["--step", "codex=写接口，返回 a=b", "--step", "claude/opus=做页面", "--step", "补测试"]);
	assert.deepEqual(sent.subtasks.map((s: any) => [s.goal, s.executor, s.dependsOn]), [["写接口，返回 a=b", { agent: "codex" }, []], ["做页面", { agent: "claude", model: "opus" }, ["s1"]], ["补测试", undefined, ["s2"]]]);
	assert.match(lines.join("\n"), /做页面.*claude\/opus · 排在 s1 后面/);
	const drafted = [{ key: "api", goal: "接口", repo: "web", criteriaIds: ["c1"], dependsOn: [] }, { key: "ui", goal: "界面", repo: "web", criteriaIds: [], dependsOn: ["api"] }];
	assert.deepEqual((await confirm(["--assign", "api=codex,ui=claude"], drafted)).subtasks.map((s: any) => s.executor.agent), ["codex", "claude"]);
	assert.equal((await confirm([], drafted)).subtasks, undefined);
	await assert.rejects(confirm(["--assign", "nope=codex"], drafted), /子任务有 api、ui/);
	await assert.rejects(confirm(["--step", "x"], drafted), /已经拆好了/);
	await assert.rejects(confirm(["--step", "x", "--step", "y"], [], ["a", "b"]), /--subtasks/);
	await assert.rejects(confirm(["--step", "只有一步"]), /只有一个子任务就不用拆/);
});

test("输出：控制符进不了终端；中英文混排对得齐", () => {
	assert.equal(clean("正常\x1b[2K\x1b[1A已通过\u202e\x07\n下一行"), "正常[2K[1A已通过\n下一行");
	assert.equal(table([["中文", "b"], ["abcdef", "d"]]), "中文    b\nabcdef  d");
	assert.doesNotMatch(generic({ title: "\x1b[31m红", items: [{ a: "\x1b]0;x\x07" }] }), /[\x1b\x07]/);
});

describe("对着真的服务", () => {
	const homes = new Map<string, string>();
	const run = (actor: string, args: string[], env: NodeJS.ProcessEnv = {}): Promise<{ code: number; out: string; err: string }> => {
		let home = homes.get(actor);
		if (!home) {
			homes.set(actor, home = join(root, actor));
			mkdirSync(home);
			writeFileSync(join(home, "remote.json"), JSON.stringify({ url: h.base, kind: "bearer", credential: `${actor}:t1` }));
		}
		const { TNA_AGENT_RUN: _, ...own } = process.env;
		return new Promise((done) => execFile(process.execPath, ["--disable-warning=ExperimentalWarning", CLI, ...args], { cwd: root, env: { ...own, TNA_HOME: home, TNA_LANG: "zh", ...env } }, (err, out, stderr) =>
			done({ code: err ? Number(err.code) : 0, out, err: stderr })));
	};
	const short = (id: string) => id.slice(5, 13);

	test("看拆开的任务：每个子任务写明由谁做", async () => {
		const parent = createTask(h.app, "alice", "alpha", "拆开的需求", { kind: "requirement" });
		createTask(h.app, "alice", "alpha", "写接口", { parent: parent.id });
		const { code, out, err } = await run("alice", ["show", parent.id]);
		assert.equal(code, 0, err);
		assert.match(out, /写接口 +m$/m);
	});

	test("看任务、留言、返工：短编号认得，版本号自己补", async () => {
		const task = createTask(h.app, "alice", "alpha", "登录\x1b[8m藏起来的字");
		toReview(h.app, task.id);
		const [list, shown, json, commented] = await Promise.all([run("alice", ["tasks"]), run("alice", ["show", short(task.id)]), run("alice", ["show", task.id, "--json"]), run("alice", ["comment", short(task.id), "这里", "缺测试"])]);
		assert.match(list.out, new RegExp(`${short(task.id)} +待审阅`));
		assert.doesNotMatch(list.out + shown.out, /\x1b\[8m/);
		assert.match(shown.out, new RegExp(`tna review ${short(task.id)}`));
		assert.equal(JSON.parse(json.out).task.id, task.id);
		assert.equal(commented.code, 0, commented.err);
		assert.equal((await run("alice", ["changes", short(task.id), "补上测试"])).code, 0);
		assert.deepEqual(h.calls.filter((c) => c.name === "requestChanges").map((c) => (c.args[1] as { summary: string }).summary), ["补上测试"]);
		const none = await run("alice", ["show", "deadbeef"]);
		assert.deepEqual([none.code, none.err.trim()], [1, "对象不存在或无权查看"]);
	});

	test("show --at：给出当时的样子并标明只读，不带任何下一步命令", async () => {
		const task = createTask(h.app, "alice", "alpha", "回放");
		toReview(h.app, task.id);
		const { code, out, err } = await run("alice", ["show", task.id, "--at", "1"]);
		assert.equal(code, 0, err);
		assert.match(out, /历史快照（只读）：第 1 \/ \d+ 条事件/);
		assert.match(out, /草稿 · alpha/);
		assert.doesNotMatch(out, /tna (review|confirm|decide)/);
	});

	test("验收：没点名看过必看的区块就不放行；不可逆的要两次", async () => {
		const task = createTask(h.app, "alice", "alpha", "删库");
		toReview(h.app, task.id, { risk: "R3" });
		const card = JSON.parse((await run("alice", ["review", task.id, "--json"])).out).card as { mustInspect: string[] };
		assert.ok(card.mustInspect.length > 0, "R3 必须有要看的区块");
		const blocked = await run("alice", ["accept", task.id, "--yes"]);
		assert.equal(blocked.code, 2);
		assert.match(blocked.err, /这些区块要先看：/);
		const first = await run("alice", ["accept", task.id, "--inspected", card.mustInspect.join(",")]);
		assert.match(first.out, /已确认 1\/2 次/, first.err);
	});

	test("结果写进文件只有自己能读；服务端的拒绝照样返回非零", async () => {
		const out = join(root, "openapi.json");
		assert.equal((await run("alice", ["openapi", "--out", out])).code, 0);
		assert.equal(JSON.parse(readFileSync(out, "utf8")).openapi, "3.1.0");
		assert.equal(statSync(out).mode & 0o777, 0o600);
		assert.equal((await run("alice", ["audit", "list"])).code, 1);
	});

	test("TNA 正在运行的 agent 用不了；没有的命令给出相近的", async () => {
		const refused = await run("alice", ["tasks"], { TNA_AGENT_RUN: "1" });
		assert.deepEqual([refused.code, refused.out], [1, ""]);
		assert.match(refused.err, /不能反过来操作 TNA/);
		const typo = await run("alice", ["tokens"]);
		assert.equal(typo.code, 2);
		assert.match(typo.err, /tna token list/);
	});

	test("watch：别的任务的变化不混进来，一行一条 JSON", async (t) => {
		const mine = createTask(h.app, "alice", "alpha", "盯着的");
		const other = createTask(h.app, "alice", "alpha", "别的");
		const head = h.app.store.headSeq("t1");
		await run("alice", ["me"]);
		const child = execFile(process.execPath, ["--disable-warning=ExperimentalWarning", CLI, "watch", mine.id, "--json", "--since", String(head)], { env: { ...process.env, TNA_AGENT_RUN: undefined, TNA_HOME: homes.get("alice"), TNA_LANG: "zh" } });
		t.after(() => child.kill());
		const line = new Promise<string>((done) => child.stdout!.once("data", done));
		toReview(h.app, other.id);
		toReview(h.app, mine.id);
		assert.equal(JSON.parse(String(await line).split("\n")[0]!).taskId, mine.id);
	});
});

describe("团队登录", () => {
	const cookieOf = async () => (await h.call("alice", "POST", "/session", undefined, { headers: { origin: ORIGIN } })).headers.get("set-cookie")!.split(";")[0]!;
	const browser = async (cookie: string) => {
		const csrf = (await h.call(undefined, "GET", "/me", undefined, { headers: { cookie } })).body.csrfToken as string;
		return (challenge: string) => h.call(undefined, "POST", "/session/cli", { challenge }, { headers: { cookie, origin: ORIGIN, "x-csrf-token": csrf } });
	};
	/** 命令行只认 https 的团队地址，测试里把它接到本机的服务上 */
	const viaTeam = (t: { after(fn: () => void): void }) => {
		const real = globalThis.fetch;
		globalThis.fetch = ((input: string | URL, init?: RequestInit) => real(String(input).replace(ORIGIN, h.base), init)) as typeof fetch;
		t.after(() => { globalThis.fetch = real; });
	};

	test("浏览器确认后拿到同一份会话，读写都能用；浏览器退出，命令行跟着失效", async (t) => {
		viaTeam(t);
		const cookie = await cookieOf();
		const approve = await browser(cookie);
		const remote = await browserLogin(ORIGIN, (link) => void (async () => {
			const [, challenge, target] = /#\/cli\/([\w-]+)\/(\d+\.[\w-]+)$/.exec(link)!;
			const [port, state] = target!.split(".");
			const { code } = (await approve(challenge!)).body;
			assert.equal((await fetch(`http://127.0.0.1:${port}/?code=x&state=wrong`)).status, 404, "state 不对的不理");
			await fetch(`http://127.0.0.1:${port}/?${new URLSearchParams({ code, state: state! })}`);
		})());
		const home = openHome({ TNA_HOME: join(root, "team") });
		const client = new Client({ url: ORIGIN, where: "team", remote }, home);
		assert.equal((await client.json("GET", "/me")).actor, "alice");
		const task = createTask(h.app, "alice", "alpha", "远程");
		assert.deepEqual(await client.json("POST", "/attention", { body: { taskId: task.id, surface: "other", ms: 5 } }), {});
		const csrf = (await h.call(undefined, "GET", "/me", undefined, { headers: { cookie } })).body.csrfToken as string;
		await h.call(undefined, "DELETE", "/session", undefined, { headers: { cookie, origin: ORIGIN, "x-csrf-token": csrf } });
		await assert.rejects(client.json("GET", "/me"), /tna login/);
	});

	test("code 只能用一次、要配对的 verifier、网页不能兑换；没用浏览器登录的发不出 code", async () => {
		const approve = await browser(await cookieOf());
		const verifier = "v".repeat(43);
		const challenge = (await crypto.subtle.digest("SHA-256", Buffer.from(verifier)).then((d) => Buffer.from(d).toString("base64url")));
		const redeem = (body: object, headers: Record<string, string> = {}) => fetch(`${h.base}/auth/cli`, { method: "POST", headers: { "content-type": "application/json", ...headers }, body: JSON.stringify(body) }).then((r) => r.status);
		const code = async () => (await approve(challenge)).body.code as string;
		const wrong = await code();
		assert.equal(await redeem({ code: wrong, verifier: "x".repeat(43) }), 401);
		assert.equal(await redeem({ code: wrong, verifier }), 401, "试错过的 code 作废");
		const good = await code();
		assert.equal(await redeem({ code: good, verifier }, { origin: ORIGIN }), 403);
		assert.equal(await redeem({ code: good, verifier }), 200);
		assert.equal(await redeem({ code: good, verifier }), 401);
		assert.equal((await h.call("alice", "POST", "/session/cli", { challenge })).status, 403, "Bearer 换不了会话");
	});

	test("凭证不走明文；环境变量里的令牌优先", () => {
		setLang("zh");
		assert.throws(() => checkUrl("http://tna.example"), /必须是 https/);
		assert.equal(checkUrl("http://127.0.0.1:8788/x"), "http://127.0.0.1:8788");
		const target = targetOf(openHome({ TNA_HOME: join(root, "team") }), { TNA_ACCESS_TOKEN: "tna_tok_x", TNA_URL: "https://tna.example/" }, () => "local");
		assert.deepEqual([target.where, target.url], ["env", "https://tna.example"]);
	});
});
