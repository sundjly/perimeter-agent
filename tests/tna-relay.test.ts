/**
 * 隧道与中转（docs/tna/relay.md）：握手认人、内容加密、篡改即断、流控、直连与中转两条路、网页版取件。
 * 缺省测 Node 版中转；TNA_TEST_RELAY=<地址> 时换成别的实现（Cloudflare 版、alma-relay）跑同一套。
 */
import assert from "node:assert/strict";
import { webcrypto } from "node:crypto";
import { existsSync, mkdtempSync, readFileSync } from "node:fs";
import { createServer, type Server } from "node:http";
import type { AddressInfo } from "node:net";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { after, before, describe, test } from "node:test";
import { WebSocket } from "ws";
import { stale } from "../scripts/sync-relay.ts";
import { createDevices } from "../src/tna/api/server.ts";
import { TnaDb } from "../src/tna/db.ts";
import { proxyFor, RelayAgent } from "../src/tna/devices/relay.ts";
import { TunnelHost } from "../src/tna/devices/tunnel.ts";
import { deployedUrl, prepareRelay, RELAY_DIR } from "../src/tna/relay/cli.ts";
import { RELAY_HEADERS } from "../src/tna/relay/headers.ts";
import { createRelay } from "../src/tna/relay/server.ts";
import { linkModules } from "../web/tna/shell.js";
import { acceptTunnel, createJar, createTunnelFetch, openTunnel, parseAddress, routeOf, type Suite, toBase64url, webSuite, WINDOW } from "../web/tna/tunnel.js";

const suite: Suite = webSuite(webcrypto as unknown as Crypto);
const other = process.env.TNA_TEST_RELAY;
const own = other === undefined;
const until = async (ok: () => boolean, ms = 5_000) => {
	for (const end = Date.now() + ms; !ok();) {
		assert.ok(Date.now() < end, "等太久");
		await new Promise((r) => setTimeout(r, 20));
	}
};
const listen = (server: Server): Promise<string> => new Promise((done) => server.listen(0, "127.0.0.1", () => done(`http://127.0.0.1:${(server.address() as AddressInfo).port}`)));
const makeHost = (server: Server) => TunnelHost.open(createDevices(new TnaDb(":memory:"), { mode: "demo" }), server);

/** 隧道里面那个服务：回声、大文件、不结束的流 */
const inner = () => createServer((req, res) => {
	if (req.url === "/big") return void res.writeHead(200, { "content-type": "application/octet-stream" }).end(Buffer.alloc(5 << 20, 7));
	if (req.url === "/stream") {
		res.writeHead(200, { "content-type": "text/event-stream" }).write("data: 1\n\n");
		const timer = setInterval(() => res.write("data: 2\n\n"), 30);
		return void res.on("close", () => { clearInterval(timer); streamsClosed++; });
	}
	const parts: Buffer[] = [];
	req.on("data", (c: Buffer) => parts.push(c)).on("end", () => {
		res.writeHead(req.url === "/teapot" ? 418 : 200, { "content-type": "application/json", "set-cookie": ["a=1; Path=/api/; HttpOnly", "b=2"] });
		res.end(JSON.stringify({ method: req.method, url: req.url, headers: req.headers, size: Buffer.concat(parts).length, text: Buffer.concat(parts).toString().slice(0, 50), pad: "垫".repeat(2_000) }));
	});
});
let streamsClosed = 0;

describe("经中转", () => {
	let relay: Server | undefined;
	let url: string;
	let host: TunnelHost;
	let agent: RelayAgent;
	let address: string;
	/** 中转看得到的全部字节 */
	const seen: Buffer[] = [];

	before(async () => {
		if (own) {
			relay = createRelay({ webRoot: join(RELAY_DIR, "public"), key: "登记口令" });
			relay.on("connection", (socket) => {
				socket.on("data", (c: Buffer) => seen.push(c));
			});
		}
		url = other ?? await listen(relay!);
		host = await makeHost(inner());
		agent = new RelayAgent({ url, key: own ? "登记口令" : process.env.TNA_TEST_RELAY_KEY ?? "" }, host, () => {});
		await agent.settled(10_000);
		address = `relay:${url}#${host.key}`;
	});
	after(() => {
		agent.close();
		relay?.close();
		relay?.closeAllConnections();
	});
	const open = (at = address) => openTunnel({ address: at, suite, WebSocket });

	test("请求走得通：方法、头、正文、状态码、多条 set-cookie；Host 与 Origin 由电脑填", async () => {
		assert.equal(agent.status().state, "online");
		const tunnel = await open();
		const res = await tunnel.fetch("/echo?x=1", { method: "POST", headers: { "Content-Type": "application/json", host: "evil.example", origin: "https://evil.example", "x-csrf-token": "t" }, body: "你好" });
		const body = await res.json() as { method: string; url: string; headers: Record<string, string>; text: string };
		assert.deepEqual([res.status, body.method, body.url, body.text], [200, "POST", "/echo?x=1", "你好"]);
		assert.deepEqual([body.headers.host, body.headers.origin, body.headers["x-csrf-token"]], ["tna.tunnel", "https://tna.tunnel", "t"]);
		assert.deepEqual(res.headers.list("set-cookie"), ["a=1; Path=/api/; HttpOnly", "b=2"]);
		assert.equal((await tunnel.fetch("/teapot")).status, 418);
		const zipped = await tunnel.fetch("/echo", { headers: { "accept-encoding": "gzip" } });
		assert.equal(zipped.headers.get("content-encoding"), "gzip");
		assert.equal((await zipped.json() as { pad: string }).pad.length, 2_000);
		tunnel.close();
	});

	test("大响应和大请求完整；同时还能做别的；取消一条流，电脑那边随即停下", async () => {
		const tunnel = await open();
		const big = tunnel.fetch("/big").then((r) => r.arrayBuffer());
		assert.equal((await tunnel.fetch("/echo")).status, 200);
		assert.equal((await big).byteLength, 5 << 20);
		assert.equal((await (await tunnel.fetch("/echo", { method: "POST", body: new Uint8Array(3 << 20) })).json() as { size: number }).size, 3 << 20);
		const stop = new AbortController();
		const res = await tunnel.fetch("/stream", { signal: stop.signal });
		const reader = res.body.getReader();
		assert.match(Buffer.from((await reader.read()).value!).toString(), /data: 1/);
		const closed = streamsClosed;
		stop.abort();
		await assert.rejects(reader.read(), { name: "AbortError" });
		await until(() => streamsClosed > closed);
		tunnel.close();
	});

	test("不知道钥匙的连不进来；指纹不同的电脑冒充不了", async () => {
		const bytes = Buffer.from(host.key, "base64url");
		const wrongPsk = Buffer.from(bytes);
		wrongPsk[0]! ^= 1;
		await assert.rejects(open(`relay:${url}#${wrongPsk.toString("base64url")}`));
		// 恶意中转知道口令也没用：它没有电脑的私钥，公钥指纹对不上
		const wrongPrint = Buffer.from(bytes);
		wrongPrint[31]! ^= 1;
		const { line, socket } = await pipe(host, `relay:https://x.example#${wrongPrint.toString("base64url")}`);
		await assert.rejects(line, /identity/);
		socket.stop();
	});

	test("中转看不到内容", { skip: !own }, async () => {
		seen.length = 0;
		const tunnel = await open();
		await (await tunnel.fetch("/echo", { method: "POST", headers: { authorization: "Bearer tna_dev_secret" }, body: "绝密内容 top-secret" })).json();
		tunnel.close();
		// 手机发往中转的帧带掩码，这里只看电脑发来的和握手；再加上按 key 全局搜一遍
		const all = Buffer.concat(seen).toString("latin1");
		for (const text of ["top-secret", "tna_dev_secret", "垫垫", host.key]) assert.ok(!all.includes(Buffer.from(text).toString("latin1")), text);
	});

	test("电脑离线马上说；重连后手机不用做什么", { skip: !own }, async () => {
		const fetch = createTunnelFetch({ suite, WebSocket });
		assert.equal((await fetch(`${address}/echo`)).status, 200);
		agent.close();
		await until(() => (relay as unknown as { _connections: number })._connections === 0);
		await assert.rejects(fetch(`${address}/echo`));
		agent = new RelayAgent({ url, key: "登记口令" }, host, () => {});
		await agent.settled(5_000);
		assert.equal((await fetch(`${address}/echo`)).status, 200);
		fetch.close();
	});

	test("登记口令不对连不上中转，说得清原因；拿不着别人的编号", { skip: !own }, async () => {
		const bad = new RelayAgent({ url, key: "错的" }, await makeHost(inner()), () => {});
		await bad.settled(5_000);
		assert.deepEqual([bad.status().state, bad.status().error], ["failed", "中转的登记口令不对"]);
		bad.close();
		const none = new RelayAgent({ url: "http://127.0.0.1:9" }, host, () => {});
		await none.settled(5_000);
		assert.match(none.status().error!, /ECONNREFUSED/);
		none.close();
	});

	test("中转只给壳页面和图标，带着严格的响应头", { skip: !own }, async () => {
		for (const path of ["/", "/pair", "/tna/", "/relay.js", "/tna/tunnel.js", "/tna/sw.js", "/tna/icon-192.png"]) {
			const res = await fetch(`${url}${path}`);
			assert.equal(res.status, 200, path);
			assert.equal(res.headers.get("content-security-policy"), RELAY_HEADERS["content-security-policy"]);
		}
		for (const path of ["/tna/app.js", "/../package.json", "/%2e%2e/worker.js", "/.git/config", "/c/abcdefghijklmnopqrst/api/v1/me"]) assert.equal((await fetch(`${url}${path}`)).status, 404, path);
	});
});

/** 不经网络直接接起两头，用来在中间动手脚 */
async function pipe(host: TunnelHost, address: string, tamper: (data: Uint8Array, n: number) => Uint8Array[] = (d) => [d]) {
	let stop = () => {};
	class Fake {
		readyState = 0;
		onopen = () => {};
		onmessage = (_: { data: ArrayBuffer | string }) => {};
		onclose = () => {};
		onerror = () => {};
		#line;
		#n = 0;
		constructor() {
			this.#line = host.accept((data) => {
				if (typeof data === "string") return this.onmessage({ data });
				for (const d of tamper(data, this.#n++)) this.onmessage({ data: d.slice().buffer });
			}, () => this.close());
			stop = () => this.close();
			setTimeout(() => { this.readyState = 1; this.onopen(); });
		}
		send(data: Uint8Array | string) { this.#line.receive(typeof data === "string" ? data : data.slice()); }
		close() {
			if (this.readyState === 3) return;
			this.readyState = 3;
			this.#line.closed();
			this.onclose();
		}
	}
	return { line: openTunnel({ address, suite, WebSocket: Fake }), socket: { stop: () => stop() } };
}

describe("加密的一条线", () => {
	test("改一个字节、重放、漏掉一帧，连接都立刻断开", async () => {
		const host = await makeHost(inner());
		const address = `relay:https://x.example#${host.key}`;
		const flip = (d: Uint8Array) => { const c = d.slice(); c[c.length - 1]! ^= 1; return c; };
		for (const [name, tamper] of Object.entries({
			篡改: (d: Uint8Array, n: number) => [n === 2 ? flip(d) : d], 重放: (d: Uint8Array, n: number) => (n === 2 ? [d, d] : [d]), 漏帧: (d: Uint8Array, n: number) => (n === 2 ? [] : [d]),
		})) {
			const { line } = await pipe(host, address, tamper);
			const tunnel = await line;
			await assert.rejects(tunnel.fetch("/stream").then(async (r) => { const reader = r.body.getReader(); while (!(await reader.read()).done); }), Error, name);
			assert.ok(tunnel.closed, name);
		}
		// 改握手里的公钥：推出的钥匙不同，电脑的长期公钥解不出来
		const { line } = await pipe(host, address, (d, n) => { const c = d.slice(); if (n === 0) c[100]! ^= 1; return [c]; });
		await assert.rejects(line);
	});

	test("钥匙存在数据里，重启不变；编号推不回钥匙", async () => {
		const devices = createDevices(new TnaDb(":memory:"), { mode: "demo" });
		const [a, b] = [await TunnelHost.open(devices, inner()), await TunnelHost.open(devices, inner())];
		assert.equal(a.key, b.key);
		assert.match(a.key, /^[\w-]{43}$/);
		assert.equal(a.route, await routeOf(suite, a.key));
		assert.notEqual(a.route, a.key);
	});

	test("对方不确认就不再发：慢手机不会让电脑攒一堆内存", async () => {
		const pair = await suite.generate();
		const psk = suite.random(16);
		const key = toBase64url(new Uint8Array([...psk, ...(await suite.sha256(pair.pub)).subarray(0, 16)]));
		let more: boolean | undefined;
		let room = false;
		const host = { accept: (send: (d: Uint8Array | string) => void, close: (r: string) => void) => acceptTunnel({ suite, identity: { ...pair, psk }, send, close, onRequest: (_head, s) => {
			s.head(200, {});
			s.onroom = () => { room = true; };
			more = s.write(new Uint8Array(WINDOW));
		} }) } as unknown as TunnelHost;
		const { line, socket } = await pipe(host, `e2e:http://127.0.0.1:1#${key}`);
		const res = await (await line).fetch("/x");
		assert.equal(more, false);
		assert.equal(res.status, 200);
		await until(() => room);
		socket.stop();
	});

	test("地址写法；cookie 替页面存着，退出时删掉", () => {
		const key = "A".repeat(43);
		assert.deepEqual(parseAddress(`relay:https://r.example#${key}/api/v1/me?a=1`), { via: "relay", origin: "https://r.example", key, path: "/api/v1/me?a=1", base: `relay:https://r.example#${key}` });
		for (const bad of [`relay:ftp://r#${key}`, `relay:https://r.example/x#${key}`, `relay:https://r.example#short`, `relay:https://u@r.example#${key}`, "https://r.example"]) assert.equal(parseAddress(bad), undefined, bad);
		const kept: Record<string, string>[] = [];
		const jar = createJar({ old: "1" }, (v) => kept.push(v));
		jar.take(["sid=abc; Path=/api/; Max-Age=100; HttpOnly", "old=; Max-Age=0"]);
		assert.equal(jar.header(), "sid=abc");
		assert.deepEqual(kept, [{ sid: "abc" }]);
	});

	test("代理：认 HTTPS_PROXY，NO_PROXY 里的不走", () => {
		const env = { HTTPS_PROXY: "http://proxy.corp:3128", NO_PROXY: "localhost,.corp" };
		assert.equal(proxyFor("relay.example.com", env)?.port, "3128");
		assert.equal(proxyFor("relay.corp", env), undefined);
		assert.equal(proxyFor("relay.example.com", {}), undefined);
	});
});

describe("网页版从电脑取来", () => {
	const web = resolve(import.meta.dirname, "../web/tna");
	test("全部模块都接得上，没有循环引用", () => {
		const files: Record<string, string> = {};
		const read = (path: string): void => {
			if (files[path] !== undefined) return;
			files[path] = readFileSync(join(web, path.slice(5)), "utf8");
			for (const [, to] of files[path].matchAll(/(?:\bfrom\s*|\bimport\s*)"(\.{1,2}\/[^"]+)"/g)) read(new URL(to!, `https://x${path}`).pathname);
		};
		for (const page of ["/tna/app.js", "/tna/pair.js"]) read(page);
		const link = linkModules(files, (text) => { assert.doesNotMatch(text, /from\s*"\./); return `blob:${text.length}`; });
		assert.match(link("/tna/app.js"), /^blob:/);
		assert.match(link("/tna/pair.js"), /^blob:/);
		assert.throws(() => linkModules({ "/a.js": 'import "./b.js";', "/b.js": 'import "./a.js";' }, () => "x")("/a.js"), /circular/);
	});

	test("中转目录里的副本与原件一致，响应头两边一致", () => {
		assert.deepEqual(stale(), [], "跑一次 node scripts/sync-relay.ts");
		const worker = readFileSync(join(RELAY_DIR, "worker.js"), "utf8");
		for (const value of Object.values(RELAY_HEADERS)) assert.ok(worker.includes(JSON.stringify(value)), value);
		for (const file of ["relay.js", "relay.css", "index.html"]) assert.ok(existsSync(join(RELAY_DIR, "public", file)));
	});

	test("部署准备：口令只建一次，配置里带域名；从 wrangler 的输出认出地址", () => {
		const dir = join(mkdtempSync(join(tmpdir(), "tna-relay-")), "relay");
		const first = prepareRelay(dir);
		assert.equal(prepareRelay(dir, { domain: "relay.example.com" }).key, first.key);
		const config = JSON.parse(readFileSync(join(dir, "wrangler.json"), "utf8")) as { vars: object; routes: object[]; main: string };
		assert.deepEqual([config.vars, config.routes], [{ RELAY_KEY: first.key }, [{ pattern: "relay.example.com", custom_domain: true }]]);
		assert.ok(existsSync(join(dir, config.main)));
		assert.equal(deployedUrl('{"type":"wrangler-session"}\n{"type":"deploy","targets":["https://tna-relay.me.workers.dev"]}\n'), "https://tna-relay.me.workers.dev");
		assert.equal(deployedUrl("坏的\n"), undefined);
	});
});
