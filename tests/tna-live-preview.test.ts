/** 活预览：真实的检出、真实的进程，经代理访问。 */
import assert from "node:assert/strict";
import { createServer, request } from "node:http";
import { connect } from "node:net";
import { type TestContext, test } from "node:test";
import { TnaError } from "../src/tna/db.ts";
import { apartFrom, type LiveOptions, LivePreviews, type LiveStatus, type LiveTarget } from "../src/tna/evidence/live.ts";
import { EvidenceService } from "../src/tna/evidence/service.ts";
import { evidenceRepo, page, SITE_SERVER } from "./fixtures/tna-evidence-repo.ts";

function setup(t: TestContext, options: LiveOptions = {}, server = SITE_SERVER, allow = true) {
	const repo = evidenceRepo({ "server.mjs": server, "index.html": page("旧") }, { "index.html": page("新版") });
	const service = new EvidenceService({ workspaceRoot: repo.workspaceRoot, repos: { site: { source: repo.source } }, policy: { evaluate: () => (allow ? { decision: "allow" } : { decision: "deny", rule: "r", reason: "r" }) } });
	const live = new LivePreviews(service, options);
	t.after(async () => {
		await live.close();
		repo.close();
	});
	const { baseCommit, tree } = repo.snapshot();
	const target = (taskId: string): LiveTarget => ({ tenantId: "t1", taskId, repo: "site", sessionRef: "s1", baseCommit, tree, config: { preview: { command: "node server.mjs", url: "http://localhost:{port}", paths: ["/", "/x"] } } });
	const running = async (taskId: string) => {
		for (let i = 0; i < 500; i++) {
			const s = live.status("t1", taskId);
			if (s.state === "running") return s;
			if (s.state === "failed") assert.fail(s.reason);
			await new Promise((r) => setTimeout(r, 20));
		}
		assert.fail("没有起来");
	};
	return { repo, live, target, running };
}
const dead = async (origin: string) => {
	for (let i = 0; i < 200; i++) {
		try {
			await fetch(origin);
		} catch {
			return;
		}
		await new Promise((r) => setTimeout(r, 20));
	}
	assert.fail("还开着");
};
const raw = (origin: string, path: string, headers: Record<string, string>) => new Promise<{ status: number; headers: NodeJS.Dict<string | string[]>; body: string }>((resolve, reject) => {
	const { hostname, port } = new URL(origin);
	request({ hostname, port, path, headers }, (res) => {
		let body = "";
		res.on("data", (d) => { body += d; }).on("end", () => resolve({ status: res.statusCode!, headers: res.headers, body }));
	}).on("error", reject).end();
});

test("起的是送审的那一版；重复点只有一份；停掉后地址失效", async (t) => {
	const { live, target, running, repo } = setup(t);
	assert.equal(live.start(target("a")).state, "starting");
	const s = await running("a");
	assert.deepEqual(live.start(target("a")), s);
	assert.match(s.origin, /^http:\/\/127\.0\.0\.1:\d+$/);
	assert.deepEqual(s.urls, [`${s.origin}/`, `${s.origin}/x`]);
	repo.edit({ "index.html": page("送审之后又改的") });
	assert.match(await (await fetch(s.origin)).text(), /新版/);
	await live.stop("t1", "a");
	assert.deepEqual(live.status("t1", "a"), { state: "off" });
	await dead(s.origin);
});

test("闲置到点自动停，有人在用就续上；数量有上限", async (t) => {
	let now = 0;
	const { live, target, running } = setup(t, { max: 1, idleMs: 60_000, now: () => now });
	live.start(target("a"));
	const s = await running("a");
	assert.throws(() => live.start(target("b")), (e: unknown) => e instanceof TnaError && e.code === "conflict");
	now = 50_000;
	await (await fetch(s.origin)).text();
	now = 100_000;
	live.sweep();
	assert.equal(live.status("t1", "a").state, "running");
	now = 111_000;
	live.sweep();
	await dead(s.origin);
	live.start(target("b"));
	await running("b");
});

test("预览拿不到 TNA 的会话 cookie，也种不进去；非回环 Host 不认", async (t) => {
	const echo = `import { createServer } from "node:http";createServer((q,s)=>{s.setHeader("set-cookie",["__Host-perimeter_session=evil; Path=/","tna_local_0a1b2c=evil; Path=/api/","ok=1"]);s.end(JSON.stringify(q.headers))}).listen(process.env.PORT,"127.0.0.1")`;
	const { live, target, running } = setup(t, {}, echo);
	live.start(target("a"));
	const { origin } = await running("a");
	const r = await raw(origin, "/", { cookie: "__Host-perimeter_session=s3cret; tna_local_0a1b2c=s3cret; theme=dark", authorization: "Bearer s3cret" });
	assert.ok(!r.body.includes("s3cret"));
	assert.equal(JSON.parse(r.body).cookie, "theme=dark");
	assert.deepEqual(r.headers["set-cookie"], ["ok=1"]);
	assert.equal((await raw(origin, "/", { host: "evil.example" })).status, 421);
});

test("给人的预览地址与 TNA 不同站点：页面绕过代理直连也带不出会话 cookie", () => {
	const status = { state: "running", origin: "http://127.0.0.1:4100", urls: ["http://127.0.0.1:4100/login?next=http://127.0.0.1:1/"], since: 0, idleStopMs: 1 } satisfies LiveStatus;
	for (const [tna, preview] of [["127.0.0.1:8788", "localhost"], ["localhost:8788", "127.0.0.1"], ["LOCALHOST", "127.0.0.1"], [undefined, "localhost"]] as const) {
		const out = apartFrom(status, tna);
		assert.ok(out.state === "running");
		assert.deepEqual([out.origin, ...out.urls], [`http://${preview}:4100`, `http://${preview}:4100/login?next=http://127.0.0.1:1/`]);
	}
	assert.deepEqual(apartFrom({ state: "off" }, "x"), { state: "off" });
});

test("热更新用的 WebSocket 能穿过去", async (t) => {
	const upgrade = `import { createServer } from "node:http";createServer((q,s)=>s.end("ok")).on("upgrade",(q,k)=>{k.write("HTTP/1.1 101 Switching Protocols\\r\\nupgrade: x\\r\\nconnection: upgrade\\r\\n\\r\\n");k.pipe(k)}).listen(process.env.PORT,"127.0.0.1")`;
	const { live, target, running } = setup(t, {}, upgrade);
	live.start(target("a"));
	const { port } = new URL((await running("a")).origin);
	const got = await new Promise<string>((resolve, reject) => {
		const socket = connect(Number(port), "127.0.0.1", () => socket.write(`GET /hmr HTTP/1.1\r\nhost: 127.0.0.1:${port}\r\nconnection: upgrade\r\nupgrade: x\r\n\r\n`));
		let text = "";
		socket.on("data", (d) => {
			text += d;
			if (text.endsWith("\r\n\r\n")) socket.write("ping");
			if (text.endsWith("ping")) {
				socket.destroy();
				resolve(text);
			}
		}).on("error", reject);
	});
	assert.match(got, /^HTTP\/1\.1 101/);
});

test("起不来说明原因且可以再试；起来之后崩掉也会说；策略不放行就不起", async (t) => {
	const { live, target } = setup(t, {}, "console.error('缺少配置');process.exit(1)");
	const state = async (want: string) => {
		for (let i = 0; i < 300 && live.status("t1", "a").state !== want; i++) await new Promise((r) => setTimeout(r, 20));
		return live.status("t1", "a") as { state: string; reason: string };
	};
	live.start(target("a"));
	assert.match((await state("failed")).reason, /预览命令退出了：缺少配置/);
	assert.equal(live.start(target("a")).state, "starting");
	const crash = setup(t, {}, `${SITE_SERVER}\nsetTimeout(()=>{console.error("内存不够");process.exit(1)},700)`);
	crash.live.start(crash.target("a"));
	await crash.running("a");
	for (let i = 0; i < 200 && crash.live.status("t1", "a").state !== "failed"; i++) await new Promise((r) => setTimeout(r, 20));
	assert.match((crash.live.status("t1", "a") as { reason: string }).reason, /自己退出了：内存不够/);
	const denied = setup(t, {}, SITE_SERVER, false);
	assert.throws(() => denied.live.start(denied.target("a")), (e: unknown) => e instanceof TnaError && e.code === "forbidden");
});

test("固定端口被别人占着时不起：否则看到的是别人的页面", async (t) => {
	const other = createServer((_q, s) => s.end("别人的"));
	await new Promise<void>((r) => other.listen(0, "127.0.0.1", r));
	t.after(() => other.close());
	const { live, target } = setup(t);
	const { port } = other.address() as { port: number };
	live.start({ ...target("a"), config: { preview: { command: "node server.mjs", url: `http://127.0.0.1:${port}`, paths: ["/"] } } });
	for (let i = 0; i < 200 && live.status("t1", "a").state === "starting"; i++) await new Promise((r) => setTimeout(r, 20));
	assert.match((live.status("t1", "a") as { reason: string }).reason, /已被占用/);
});
