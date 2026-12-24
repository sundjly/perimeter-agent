import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import { join } from "node:path";
import { createInterface } from "node:readline";
import { after, before, describe, test } from "node:test";
import { handleRpc, PROTOCOL_VERSION, ToolError, TOOLS } from "../src/tna/mcp/server.ts";
import { createTask, type Harness, harness, HUMAN, toReview } from "./tna-api-fixture.test.ts";

const SCRIPT = join(import.meta.dirname, "../src/tna/cli.ts");
const NAMES = ["delegate_task", "list_tasks", "get_task", "get_brief", "list_inbox", "get_review_card", "resolve_decision", "comment", "search_memory", "propose_memory"];

describe("MCP 协议", () => {
	const quiet = { call: () => Promise.reject(new Error("不该被调用")) };
	const rpc = (message: unknown, backend = quiet as Parameters<typeof handleRpc>[1]) => handleRpc(message, backend) as Promise<any>;

	test("initialize / ping / tools/list；通知不回；未知方法与坏消息按规范报错", async () => {
		const init = await rpc({ jsonrpc: "2.0", id: 1, method: "initialize", params: { protocolVersion: PROTOCOL_VERSION, capabilities: {}, clientInfo: { name: "x", version: "1" } } });
		assert.deepEqual([init.id, init.result.protocolVersion, init.result.capabilities], [1, "2025-06-18", { tools: {} }]);
		assert.equal((await rpc({ jsonrpc: "2.0", id: 1, method: "initialize", params: { protocolVersion: "1999-01-01" } })).result.protocolVersion, PROTOCOL_VERSION);
		assert.equal(await rpc({ jsonrpc: "2.0", method: "notifications/initialized" }), undefined);
		assert.deepEqual((await rpc({ jsonrpc: "2.0", id: "a", method: "ping" })), { jsonrpc: "2.0", id: "a", result: {} });
		const { tools } = (await rpc({ jsonrpc: "2.0", id: 2, method: "tools/list" })).result;
		assert.deepEqual(tools.map((t: { name: string }) => t.name), NAMES);
		assert.ok(tools.every((t: { inputSchema: { type: string }; run?: unknown }) => t.inputSchema.type === "object" && t.run === undefined));
		assert.equal((await rpc({ jsonrpc: "2.0", id: 3, method: "resources/list" })).error.code, -32601);
		assert.equal((await rpc({ jsonrpc: "2.0", id: 3, method: "tools/call", params: { name: "accept_task" } })).error.code, -32602);
		for (const bad of [null, [], "x", { id: 1, method: "ping" }, { jsonrpc: "2.0", id: {}, method: "ping" }]) assert.equal((await rpc(bad)).error.code, -32600);
	});

	test("参数不对说清是哪个；意外错误不带细节；路径参数被转义", async () => {
		const call = (name: string, args: unknown, backend?: Parameters<typeof handleRpc>[1]) => rpc({ jsonrpc: "2.0", id: 1, method: "tools/call", params: { name, arguments: args } }, backend).then((r) => r.result);
		for (const [name, args, why] of [["get_task", {}, /task_id/], ["get_task", { task_id: 5 }, /task_id/], ["get_task", { task_id: "a", x: 1 }, /不认识的参数 x/], ["delegate_task", { text: "a", kind: "bug" }, /requirement/], ["resolve_decision", { task_id: "a", request_id: "b", option: 99 }, /option/]] as const) {
			const r = await call(name, args);
			assert.equal(r.isError, true);
			assert.match(r.content[0].text, why);
		}
		const leaked = await call("get_task", { task_id: "a" }, { call: () => Promise.reject(new Error("/var/lib/secret")) });
		assert.deepEqual([leaked.isError, leaked.content[0].text.includes("secret")], [true, false]);
		assert.equal((await call("get_task", { task_id: "a" }, { call: () => Promise.reject(new ToolError("对象不存在")) })).content[0].text, "对象不存在");
		const seen: string[] = [];
		await call("get_task", { task_id: "../admin/audit?x=1" }, { call: async (_m, p) => { seen.push(p); return {}; } });
		assert.deepEqual(seen, ["/tasks/..%2Fadmin%2Faudit%3Fx%3D1"]);
	});
	test("没有能替人验收、确认或授权的工具", () => {
		assert.ok(TOOLS.every((t) => !/accept|confirm|grant|release|approve/.test(t.name)));
	});
});

describe("MCP 两种接法对着真服务", () => {
	let h: Harness;
	let secret: string;
	let readOnly: string;
	before(async () => {
		h = await harness();
		const mint = (scopes: ("read" | "delegate" | "review")[]) => h.server.enterprise.tokens.create(HUMAN("alice"), { kind: "personal", name: "claude", scopes, days: 1 }).secret;
		secret = mint(["read", "delegate", "review"]);
		readOnly = mint(["read"]);
	});
	after(async () => { await h?.close(); });

	const post = async (message: unknown, headers: Record<string, string> = {}, token: string | undefined = secret) => {
		const res = await fetch(`${h.base}/mcp`, { method: "POST", headers: { "content-type": "application/json", accept: "application/json, text/event-stream", ...(token ? { authorization: `Bearer ${token}` } : {}), ...headers }, body: JSON.stringify(message) });
		const text = await res.text();
		return { status: res.status, body: text ? JSON.parse(text) : undefined };
	};
	const tool = (name: string, args: object) => ({ jsonrpc: "2.0", id: 7, method: "tools/call", params: { name, arguments: args } });

	test("HTTP：工具走同一套权限；看不见的任务与不存在的一样", async () => {
		const mine = createTask(h.app, "alice", "alpha", "我的任务");
		const hidden = createTask(h.app, "carol", "vaultproj", "SECRET");
		toReview(h.app, mine.id);
		const got = await post(tool("get_task", { task_id: mine.id }));
		assert.equal(JSON.parse(got.body.result.content[0].text).task.title, "我的任务");
		const [a, b] = [await post(tool("get_task", { task_id: hidden.id })), await post(tool("get_task", { task_id: "nope" }))];
		assert.deepEqual([a.body.result.isError, a.body.result.content], [true, b.body.result.content]);
		await post(tool("comment", { task_id: mine.id, text: "收到" }));
		assert.match(h.calls.find((c) => c.name === "comment")!.ctx!.actor.via!, /^agent:claude\/tok_/);
		const denied = await post(tool("comment", { task_id: mine.id, text: "x" }), {}, readOnly);
		assert.match(denied.body.result.content[0].text, /delegate/);
		for (const [name, args] of [["list_tasks", { state: "in_review", limit: 5 }], ["list_inbox", {}], ["get_brief", { task_id: mine.id }], ["get_review_card", { task_id: mine.id }], ["search_memory", { q: "pnpm" }], ["propose_memory", { namespace: "project:alpha", content: "用 pnpm" }], ["delegate_task", { text: "修登录", project: "alpha", kind: "task" }]] as const) {
			const r = await post(tool(name, args));
			assert.equal(r.body.result.isError, false, `${name}: ${r.body.result.content[0].text}`);
		}
	});

	test("HTTP：只认访问令牌；来源、方法、版本、通知", async () => {
		const ping = { jsonrpc: "2.0", id: 1, method: "ping" };
		assert.equal((await post(ping, {}, "")).status, 401);
		assert.equal((await post(ping, {}, "alice:t1")).status, 401, "人的登录凭证不能交给 agent 用");
		assert.equal((await post(ping, {}, `${secret}x`)).status, 401);
		assert.equal((await post(ping, { origin: "https://evil.example" })).status, 403);
		assert.equal((await post(ping, { "mcp-protocol-version": "1999-01-01" })).status, 400);
		assert.equal((await post(ping, { "mcp-protocol-version": PROTOCOL_VERSION })).status, 200);
		assert.deepEqual(await post({ jsonrpc: "2.0", method: "notifications/initialized" }), { status: 202, body: undefined });
		assert.equal((await fetch(`${h.base}/mcp`, { headers: { authorization: `Bearer ${secret}` } })).status, 405);
	});

	test("stdio：stdout 只有协议消息，stdin 关掉就退出", async () => {
		const child = spawn(process.execPath, [SCRIPT, "mcp"], { env: { ...process.env, TNA_URL: h.base, TNA_ACCESS_TOKEN: secret }, stdio: ["pipe", "pipe", "pipe"] });
		const replies = new Map<unknown, any>();
		const done = (async () => { for await (const line of createInterface({ input: child.stdout })) { const m = JSON.parse(line); replies.set(m.id, m); } })();
		const say = (m: unknown) => child.stdin.write(`${typeof m === "string" ? m : JSON.stringify(m)}\n`);
		say({ jsonrpc: "2.0", id: 1, method: "initialize", params: { protocolVersion: PROTOCOL_VERSION } });
		say({ jsonrpc: "2.0", method: "notifications/initialized" });
		say({ ...tool("list_tasks", {}), id: 2 });
		say("{坏的");
		child.stdin.end();
		const code = await new Promise((r) => child.on("exit", r));
		await done;
		assert.equal(code, 0);
		assert.deepEqual([...replies.keys()].sort(), [1, 2, null].sort());
		assert.equal(replies.get(2).result.isError, false);
		assert.equal(replies.get(null).error.code, -32700);
	});

	test("stdio：没有令牌、明文外网地址都拒绝启动", async () => {
		const run = (env: Record<string, string>) => new Promise<number | null>((resolve) => {
			const { TNA_ACCESS_TOKEN: _drop, ...rest } = process.env;
			spawn(process.execPath, [SCRIPT, "mcp"], { env: { ...rest, ...env }, stdio: "ignore" }).on("exit", resolve);
		});
		assert.deepEqual(await Promise.all([run({ TNA_URL: h.base }), run({ TNA_URL: "http://tna.example", TNA_ACCESS_TOKEN: secret })]), [2, 2]);
	});
});
