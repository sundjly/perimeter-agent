import assert from "node:assert/strict";
import { connect } from "node:net";
import { after, before, describe, test } from "node:test";
import { TnaError } from "../src/tna/db.ts";
import { createTnaServer } from "../src/tna/api/server.ts";
import { createSseParser } from "../web/tna/sse.js";
import { createTask, DEMO, harness, type Harness, HUMAN, PRODUCTION, rawRequest, TENANTS, toReview } from "./tna-api-fixture.test.ts";

interface Frame { id: string; event: string; data: any }

/** 打开事件流；next() 依次取帧，ended 在服务端结束时 resolve */
async function subscribe(h: Harness, actor: string, since?: number, ttlMs?: number) {
	const abort = new AbortController();
	const res = await fetch(`${h.base}/api/v1/stream${since === undefined ? "" : `?since=${since}`}`, {
		headers: { authorization: `Bearer ${actor}:t1${ttlMs === undefined ? "" : `:${ttlMs}`}` }, signal: abort.signal,
	});
	const frames: Frame[] = [];
	let raw = "";
	let wake: (() => void) | undefined;
	let done = false;
	const feed = createSseParser((m: { id: string; event: string; data: string }) => {
		frames.push({ ...m, data: JSON.parse(m.data) });
		wake?.();
	});
	const ended = (async () => {
		try {
			const decoder = new TextDecoder();
			for await (const chunk of res.body!) {
				const text = decoder.decode(chunk, { stream: true });
				raw += text;
				feed(text);
				wake?.();
			}
		} catch {
			/* 服务端直接断开 */
		}
		done = true;
		wake?.();
	})();
	const until = async (ok: () => boolean) => {
		while (!ok() && !done) await new Promise<void>((resolve) => { wake = resolve; });
	};
	return {
		status: res.status, type: res.headers.get("content-type"), frames, ended, raw: () => raw, until,
		async take(n: number) { await until(() => frames.length >= n); return frames.slice(0, n); },
		close: () => abort.abort(),
	};
}

describe("SSE", () => {
	let h: Harness;
	before(async () => { h = await harness({ stream: { heartbeatMs: 25, perActor: 2, replayLimit: 20 } }); });
	after(async () => { await h?.close(); });

	test("实时推送只含看得见的任务，且只有元数据", async () => {
		const sub = await subscribe(h, "alice");
		assert.equal(sub.status, 200);
		assert.match(sub.type!, /^text\/event-stream/);
		createTask(h.app, "carol", "vaultproj", "SECRET-LIVE");
		const mine = createTask(h.app, "alice", "alpha", "可见任务标题");
		const [frame] = await sub.take(1);
		assert.equal(frame!.event, "task");
		assert.deepEqual(Object.keys(frame!.data).sort(), ["at", "gseq", "state", "taskId", "type", "version"]);
		assert.deepEqual([frame!.data.taskId, frame!.data.type, frame!.data.state, frame!.data.version], [mine.id, "task.created", "draft", 1]);
		assert.equal(frame!.id, String(frame!.data.gseq));
		await sub.until(() => sub.raw().includes(": ping"));
		assert.ok(!sub.raw().includes("SECRET") && !sub.raw().includes("可见任务标题"));
		sub.close();
	});

	test("凭 gseq 续传；缺口过大或游标超前则 reset 并给出新游标", async () => {
		const since = h.app.store.headSeq("t1");
		const a = createTask(h.app, "alice", "alpha", "甲");
		createTask(h.app, "carol", "vaultproj", "SECRET-GAP");
		const b = createTask(h.app, "alice", "alpha", "乙");
		createTask(h.app, "mallory", "other", "他租户", { tenantId: "t2" });
		const sub = await subscribe(h, "alice", since);
		assert.deepEqual((await sub.take(2)).map((f) => f.data.taskId), [a.id, b.id]);
		const c = createTask(h.app, "alice", "alpha", "丙");
		assert.equal((await sub.take(3))[2]!.data.taskId, c.id);
		sub.close();

		for (let i = 0; i < 21; i++) createTask(h.app, "alice", "alpha", `批量 ${i}`);
		for (const cursor of [since, 10_000_000]) {
			const stale = await subscribe(h, "alice", cursor);
			const [frame] = await stale.take(1);
			assert.equal(frame!.event, "reset");
			assert.equal(frame!.id, String(h.app.store.headSeq("t1")));
			stale.close();
		}
	});

	test("每人连接数有上限，断开后名额归还", async () => {
		await new Promise((r) => setTimeout(r, 50));
		const one = await subscribe(h, "bob");
		const two = await subscribe(h, "bob");
		const three = await h.call("bob", "GET", "/stream");
		assert.equal(three.status, 429);
		assert.equal((await h.call("alice", "GET", "/stream?since=x")).status, 400);
		one.close();
		await new Promise((r) => setTimeout(r, 50));
		const again = await subscribe(h, "bob");
		assert.equal(again.status, 200);
		two.close();
		again.close();
	});

	test("凭证到期即结束连接", async () => {
		const sub = await subscribe(h, "alice", undefined, 80);
		await sub.ended;
		assert.equal(sub.status, 200);
	});

	test("读得慢的连接被断开而不是无限缓冲，其他订阅者不受影响", async () => {
		const slow = await harness({ stream: { maxBufferedBytes: 2000 } });
		try {
			const sub = await subscribe(slow, "alice");
			const bystander = await subscribe(slow, "bob");
			const task = createTask(slow.app, "alice", "alpha", "风暴");
			await bystander.take(1);
			// 同一拍里涌入的事件只能积在应用层缓冲里
			for (let i = 0; i < 100; i++) slow.app.store.append(HUMAN("alice"), task.id, [{ type: "attention.recorded", actor: "alice", surface: "other", ms: 1 }]);
			await sub.ended;
			assert.ok(sub.frames.length < 101);
		} finally {
			await slow.close();
		}
	});

	test("close() 结束所有订阅并退订", async () => {
		const other = await harness();
		const sub = await subscribe(other, "alice");
		await other.server.close();
		await sub.ended;
		createTask(other.app, "alice", "alpha", "关闭之后");
		await assert.rejects(fetch(`${other.base}/healthz`));
		await other.close();
	});
});

describe("请求解析与错误映射", () => {
	let h: Harness;
	let task: string;
	before(async () => {
		h = await harness({ timeouts: { headersMs: 200, requestMs: 400, handlerMs: 100 } });
		task = createTask(h.app, "alice", "alpha", "任务").id;
	});
	after(async () => { await h?.close(); });

	test("非法、超限、过深、类型错误的请求体", async () => {
		const send = (raw: string, headers?: Record<string, string>) => h.call("alice", "POST", `/tasks/${task}/cancel`, undefined, { raw, ...(headers ? { headers } : {}) });
		for (const raw of ["{", "[]", "null", '"r"', "{}", '{"reason":""}', '{"reason":1}', '{"reason":"r","extra":1}', `{"reason":"${"a".repeat(4001)}"}`, `{"reason":${"[".repeat(40)}${"]".repeat(40)}}`]) {
			const res = await send(raw);
			assert.equal(res.status, 400, raw.slice(0, 40));
			assert.equal(res.body.error.code, "invalid_input");
		}
		assert.equal((await send(`{"reason":"${"a".repeat(300 * 1024)}"}`)).status, 413);
		assert.equal((await send('{"reason":"r"}', { "content-type": "text/plain" })).status, 415);
		assert.equal((await send('{"reason":"r"}', { "content-type": "application/json; charset=gbk" })).status, 415);
		const attention = (ms: unknown) => h.call("alice", "POST", "/attention", { taskId: task, surface: "other", ms });
		for (const ms of [1.5, -1, "1", 1e15, null]) assert.equal((await attention(ms)).status, 400, String(ms));
		assert.equal((await h.call("alice", "POST", `/tasks/${task}/takeover`, { x: 1 })).status, 400, "无请求体的接口拒收字段");
		assert.equal((await h.call("alice", "POST", "/messages/m/reassign", { taskId: task, newTask: true })).status, 400);
		for (const q of ["limit=0", "limit=201", "limit=1e2", "state=bogus", "unknown=1", "project=a&project=b"]) {
			assert.equal((await h.call("alice", "GET", `/tasks?${q}`)).status, 400, q);
		}
	});

	test("分块上传在超过上限时即被拒绝", async () => {
		const chunk = new Uint8Array(64 * 1024).fill(97);
		let sent = 0;
		const body = new ReadableStream<Uint8Array>({
			pull(c) {
				if (++sent > 16) return c.close();
				c.enqueue(chunk);
			},
		});
		const res = await fetch(`${h.base}/api/v1/messages`, {
			method: "POST", body, duplex: "half", headers: { authorization: "Bearer alice:t1", "content-type": "application/json" },
		} as RequestInit);
		assert.equal(res.status, 413);
	});

	test("404 / 405 在鉴权之后判断", async () => {
		assert.equal((await h.call(undefined, "GET", "/nope")).status, 401);
		assert.equal((await h.call("alice", "GET", "/nope")).status, 404);
		const res = await h.call("alice", "DELETE", "/tasks");
		assert.equal(res.status, 405);
		assert.equal(res.headers.get("allow"), "GET");
		assert.equal((await h.call("alice", "DELETE", "/memories/export")).status, 405);
		assert.equal((await h.call("alice", "GET", "/tasks/%E0%A4%A")).status, 404);
	});

	test("领域错误按契约映射；意外错误不外泄也不进日志", async () => {
		const original = h.app.cancel;
		const cases = [["forbidden", 403], ["conflict", 409], ["invalid_transition", 409], ["idempotency_mismatch", 409], ["gate_rejected", 400], ["unavailable", 503], ["not_found", 404]] as const;
		try {
			for (const [code, status] of cases) {
				h.app.cancel = () => { throw new TnaError(code, `原因 ${code}`); };
				const res = await h.call("alice", "POST", `/tasks/${task}/cancel`, { reason: "r" });
				assert.deepEqual([res.status, res.body.error.code], [status, code]);
				assert.equal(res.body.error.message, code === "not_found" ? "对象不存在或无权查看" : `原因 ${code}`);
			}
			h.app.cancel = () => { throw new Error("内部 SECRET-DETAIL 密钥 sk-123"); };
			h.logs.length = 0;
			const res = await h.call("alice", "POST", `/tasks/${task}/cancel`, { reason: "BODY-TEXT" });
			assert.equal(res.status, 500);
			assert.deepEqual(res.body, { error: { code: "unavailable", message: "服务器内部错误" } });
			assert.equal(h.logs.length, 1);
			assert.match(h.logs[0]!, /500 POST \/tasks\/:id\/cancel Error/);
			assert.ok(!/SECRET-DETAIL|sk-123|BODY-TEXT|alice:t1/.test(h.logs[0]!), h.logs[0]);
		} finally {
			h.app.cancel = original;
		}
	});

	test("处理器超时返回 503", async () => {
		const original = h.app.postMessage;
		h.app.postMessage = () => new Promise(() => {});
		try {
			assert.equal((await h.call("alice", "POST", "/messages", { text: "慢" })).status, 503);
		} finally {
			h.app.postMessage = original;
		}
	});

	test("慢速请求头与慢速请求体会被掐断", async () => {
		for (const partial of ["GET /healthz HTTP/1.1\r\nHost: x\r\n", "POST /api/v1/messages HTTP/1.1\r\nHost: x\r\nAuthorization: Bearer alice:t1\r\nContent-Type: application/json\r\nContent-Length: 100\r\n\r\n{"]) {
			const started = Date.now();
			const reply = await new Promise<string>((resolve) => {
				const socket = connect(h.server.port, "127.0.0.1", () => socket.write(partial));
				let out = "";
				socket.on("data", (d) => (out += d));
				socket.on("error", () => {});
				socket.on("close", () => resolve(out));
			});
			assert.match(reply, /^HTTP\/1\.1 408/);
			assert.ok(Date.now() - started < 3000);
		}
	});

	test("静态页面：安全头、ETag、类型、路径穿越", async () => {
		const get = (path: string, headers?: Record<string, string>) => rawRequest(h.server.port, { path, ...(headers ? { headers } : {}) });
		const index = await fetch(`${h.base}/`);
		assert.equal(index.status, 200);
		assert.equal(index.headers.get("content-type"), "text/html; charset=utf-8");
		assert.match(index.headers.get("content-security-policy")!, /^default-src 'self';.*frame-ancestors 'none'$/);
		assert.ok(!index.headers.get("content-security-policy")!.includes("unsafe"));
		assert.ok(!index.headers.get("content-security-policy")!.includes("blob:"));
		assert.equal(index.headers.get("x-content-type-options"), "nosniff");
		assert.equal(index.headers.get("referrer-policy"), "no-referrer");
		assert.equal(index.headers.get("cache-control"), "no-cache");
		const etag = index.headers.get("etag")!;
		assert.equal((await get("/tna/index.html", { "if-none-match": etag })).status, 304);
		assert.equal((await fetch(`${h.base}/tna/views/inbox.js`)).headers.get("content-type"), "text/javascript; charset=utf-8");
		for (const path of [
			"/tna/../package.json", "/tna/%2e%2e%2fpackage.json", "/tna/..%2f..%2fetc%2fpasswd", "/tna/.env", "/tna/views", "/tna/views/", "/tna/api.d.ts",
			"/tna/%00", "/tna/%zz", "/tna//app.js", "/app.js", "/tna/..%5c..%5cx", "//etc/passwd",
		]) assert.equal((await get(path)).status, 404, path);
		assert.equal((await rawRequest(h.server.port, { method: "POST", path: "/tna/app.js" })).status, 405);
		assert.equal((await get("/healthz")).body, "ok");
	});
});

describe("demo 模式", () => {
	let h: Harness;
	before(async () => { h = await harness({ auth: DEMO }); });
	after(async () => { await h?.close(); });

	const me = (headers: Record<string, string>) => rawRequest(h.server.port, { path: "/api/v1/me", headers });
	const good = { authorization: "Bearer demo-shared-token", "x-actor": "alice" };

	test("共享 token + X-Actor；租户来自配置", async () => {
		assert.deepEqual(JSON.parse((await me(good)).body), { actor: "alice", tenantId: "t1", mode: "demo", admin: false });
		assert.equal(JSON.parse((await me({ ...good, "x-actor": encodeURIComponent("王小明") })).body).actor, "王小明");
		for (const headers of [
			{ "x-actor": "alice" }, { authorization: "Bearer demo-shared-token" }, { ...good, authorization: "Bearer demo-shared-tokeX" },
			{ ...good, authorization: "Bearer d" }, { ...good, "x-actor": "%E0%A4%A" }, { ...good, "x-actor": "a%0Ab" }, { ...good, "x-actor": "%20alice" },
		] as Record<string, string>[]) assert.equal((await me(headers)).status, 401, JSON.stringify(headers));
		assert.equal((await rawRequest(h.server.port, { path: "/api/v1/me", headers: { cookie: "__Host-perimeter_session=x" } })).status, 401);
		assert.equal((await rawRequest(h.server.port, { method: "POST", path: "/api/v1/session", headers: good })).status, 403, "登录要带本站 Origin");
	});

	test("共享 token 换本机 cookie：写要 CSRF 与本站 Origin，重启后仍有效，换令牌就作废", async () => {
		const session = (over = {}) => rawRequest(h.server.port, { method: "POST", path: "/api/v1/session", headers: { ...good, "x-actor": encodeURIComponent("王.小明"), origin: h.base, ...over } });
		assert.equal((await session({ origin: "https://evil.example" })).status, 403);
		const set = String((await session()).headers["set-cookie"]);
		assert.match(set, /^tna_local_[0-9a-f]{12}=[^;]+; Path=\/api\/; Max-Age=2592000; HttpOnly; SameSite=Strict$/);
		assert.doesNotMatch(set, /demo-shared-token/);
		const cookie = set.split(";")[0]!;
		const body = JSON.parse((await me({ cookie })).body);
		assert.deepEqual([body.actor, body.mode], ["王.小明", "demo"]);

		const write = (headers: Record<string, string>) => rawRequest(h.server.port, {
			method: "POST", path: "/api/v1/memories", body: JSON.stringify({ layer: "user", namespace: "user:王.小明", content: "x" }), headers: { cookie, "content-type": "application/json", ...headers },
		});
		const csrf = { "x-csrf-token": body.csrfToken };
		assert.equal((await write({ origin: h.base })).status, 403, "缺 CSRF");
		assert.equal((await write(csrf)).status, 403, "缺 Origin");
		assert.equal((await write({ ...csrf, origin: "https://evil.example" })).status, 403);
		assert.equal((await write({ ...csrf, origin: h.base })).status, 200);
		assert.equal((await session({ cookie, authorization: "Bearer x" })).status, 401, "带了 Authorization 就只认它");

		const [name, value] = cookie.split("=") as [string, string];
		const [exp, actor, mac] = [value.slice(0, 13), value.slice(14, value.lastIndexOf(".")), value.slice(value.lastIndexOf(".") + 1)];
		for (const forged of [`${exp}.alice.${mac}`, `${Number(exp) + 1}.${actor}.${mac}`, `1000000000000.${actor}.${mac}`, `${exp}.${actor}.${mac.slice(1)}x`, `${exp}.%E0%A4%A.${mac}`, value.slice(0, -44), ""]) {
			assert.equal((await me({ cookie: `${name}=${forged}` })).status, 401, forged);
		}

		const again = await harness({ auth: DEMO });
		assert.equal((await rawRequest(again.server.port, { path: "/api/v1/me", headers: { cookie } })).status, 200, "重启不用重新登录");
		await again.close();
		const rotated = await harness({ auth: { ...DEMO, token: "another-token" } as never });
		assert.equal((await rawRequest(rotated.server.port, { path: "/api/v1/me", headers: { cookie } })).status, 401);
		await rotated.close();

		const out = await rawRequest(h.server.port, { method: "DELETE", path: "/api/v1/session", headers: { cookie, ...csrf, origin: h.base } });
		assert.match(String(out.headers["set-cookie"]), /Path=\/api\/; Max-Age=0/);
	});

	test("Host 必须是回环（防 DNS 重绑定），写请求的外站 Origin 被拒", async () => {
		for (const host of ["evil.example", `evil.example:${h.server.port}`, "127.0.0.1.evil.example", "localhost.evil.example"]) {
			assert.equal((await me({ ...good, host })).status, 421, host);
			assert.equal((await rawRequest(h.server.port, { path: "/", headers: { host } })).status, 421, host);
		}
		assert.equal((await me({ ...good, host: "localhost:1" })).status, 200);
		assert.equal((await me({ ...good, host: "[::1]:80" })).status, 200);
		const write = (origin: string) => rawRequest(h.server.port, {
			method: "POST", path: "/api/v1/memories", body: JSON.stringify({ layer: "user", namespace: "user:alice", content: origin }),
			headers: { ...good, origin, "content-type": "application/json" },
		});
		assert.equal((await write("https://evil.example")).status, 403);
		assert.equal((await write(h.base)).status, 200);
	});

	test("拒绝监听非回环地址；配置缺失拒绝启动", async () => {
		const server = createTnaServer({ app: h.app, db: h.db, auth: DEMO, tenants: TENANTS, webRoot: h.webRoot });
		await assert.rejects(server.listen(0, "0.0.0.0"), /回环/);
		await assert.rejects(server.listen(0, "::"), /回环/);
		await server.close();
		const make = (auth: Parameters<typeof createTnaServer>[0]["auth"], allowedOrigins?: string[]) => () =>
			createTnaServer({ app: h.app, db: h.db, auth, tenants: TENANTS, webRoot: h.webRoot, ...(allowedOrigins ? { allowedOrigins } : {}) });
		assert.throws(make({ mode: "demo", token: "", tenantId: "t1" }));
		assert.throws(make(PRODUCTION));
		for (const origin of ["http://a.example", "https://a.example/", "*", "https://*.example"]) assert.throws(make(PRODUCTION, [origin]), origin);
	});

	test("production 可限定 Host", async () => {
		const strict = await harness({ auth: { ...PRODUCTION, mode: "production", allowedHosts: ["tna.example"] } as never });
		try {
			assert.equal((await rawRequest(strict.server.port, { path: "/healthz" })).status, 421);
			assert.equal((await rawRequest(strict.server.port, { path: "/healthz", headers: { host: "tna.example" } })).status, 200);
		} finally {
			await strict.close();
		}
	});
});
