/** 手机应用的核心，对着真的 TNA 服务跑：配对、换地址前核对、实时更新、离线排队、被移除。 */
import assert from "node:assert/strict";
import { createHash, createHmac, randomUUID } from "node:crypto";
import { createServer, type IncomingMessage, type Server as HttpServer, type ServerResponse } from "node:http";
import type { AddressInfo } from "node:net";
import { after, before, test } from "node:test";
import { createTask, DEMO, type Harness, harness } from "../../../tests/tna-api-fixture.test.ts";
import { createRelay } from "../../../src/tna/relay/server.ts";
import { createTunnelFetch, toBase64url as base64url, webSuite } from "../../../web/tna/tunnel.js";
import { isRelay, isTunnel, parseTarget } from "../../desktop/src/links.js";
import { nobleSuite } from "../src/core/suite.ts";
import { allowed, findAddress, proofOf } from "../src/core/address.ts";
import { Connection } from "../src/core/connection.ts";
import { pair } from "../src/core/pair.ts";
import { findItem, freshItems, Store, waitingCount } from "../src/core/store.ts";
import type { InboxItem, Server, Storage } from "../src/core/types.ts";
import { setLang } from "../../../web/tna/i18n.js";

const PHONE = { name: "我的手机", platform: "ios" as const };
const memory = (): Storage & { data: Map<string, string> } => {
	const data = new Map<string, string>();
	return { data, get: async (k) => data.get(k), set: async (k, v) => { data.set(k, v); }, remove: async (k) => { data.delete(k); } };
};
const until = async (what: string, check: () => unknown, ms = 5_000): Promise<void> => {
	for (const end = Date.now() + ms; !check();) {
		if (Date.now() > end) throw new Error(`等不到：${what}`);
		await new Promise((r) => setTimeout(r, 10));
	}
};
const admin = { authorization: `Bearer ${DEMO.mode === "demo" ? DEMO.token : ""}`, "x-actor": "root", "content-type": "application/json" };

let h: Harness;
let code: () => Promise<string>;
const opened: { stop(): void }[] = [];
const servers: HttpServer[] = [];
const listen = async (handler: (req: IncomingMessage, res: ServerResponse) => void): Promise<string> => {
	const server = createServer(handler);
	servers.push(server);
	await new Promise<void>((done) => server.listen(0, "127.0.0.1", done));
	return `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
};
before(async () => {
	setLang("zh");
	h = await harness({ auth: DEMO, allowedOrigins: [] });
	createTask(h.app, "alice", "alpha", "修 Safari 登录");
	await fetch(`${h.base}/api/v1/remote`, { method: "POST", headers: admin, body: JSON.stringify({ mode: "proxy", url: "https://tna.example.test" }) });
	code = async () => ((await (await fetch(`${h.base}/api/v1/devices/pairings`, { method: "POST", headers: { ...admin, "x-actor": "alice" } })).json()) as { code: string }).code;
});
after(async () => {
	for (const c of opened) c.stop();
	for (const s of servers) { s.closeAllConnections(); s.close(); }
	await h.close();
});
const connect = (server: Server, credential: string, over: Partial<ConstructorParameters<typeof Connection>[2]> = {}) => {
	const c = new Connection(server, credential, { fetch, uuid: randomUUID, storage: memory(), ...over });
	opened.push(c);
	return c;
};

test("base64url 与 HMAC 证明和服务端算法一致", () => {
	for (const text of ["", "a", "ab", "abc", "abcd"]) assert.equal(base64url(new TextEncoder().encode(text)), Buffer.from(text).toString("base64url"));
	const key = createHash("sha256").update("tna_dev_x.y").digest();
	assert.equal(proofOf("tna_dev_x.y", "dev_1", "n0nce"), createHmac("sha256", key).update("tna-hello\0dev_1\0n0nce").digest("base64url"));
});

test("公网明文地址不用", () => {
	assert.deepEqual(["https://a.com", "http://192.168.1.2:1", "http://a.com", "ftp://10.0.0.1", "x"].map(allowed), [true, true, false, false, false]);
});

test("配对：换来凭证，记下所有地址；缺码、连不上、码不对都说清楚", async () => {
	const { server, credential } = await pair({ urls: ["http://127.0.0.1:1", h.base], code: await code(), name: "书房" }, PHONE, fetch);
	assert.match(credential, /^tna_dev_/);
	assert.equal(server.name, "书房");
	assert.deepEqual([...server.urls].sort(), ["http://127.0.0.1:1", h.base, "https://tna.example.test"].sort());
	await assert.rejects(pair({ urls: [h.base] }, PHONE, fetch), /还差配对码/);
	await assert.rejects(pair({ urls: ["http://127.0.0.1:1"], code: "ABCDE-FGHJK" }, PHONE, fetch), /睡着了/);
	await assert.rejects(pair({ urls: [h.base], code: "ABCDE-FGHJK" }, PHONE, fetch), /不对或已经过期/);
});

test("换地址前先核对：冒充的服务器拿不到凭证", async () => {
	const { server, credential } = await pair({ urls: [h.base], code: await code() }, PHONE, fetch);
	const seen: string[] = [];
	const impostor = await listen((req, res) => {
		seen.push(String(req.headers.authorization));
		res.setHeader("content-type", "application/json");
		res.end(JSON.stringify({ server: server.id, proof: "A".repeat(43) }));
	});
	const both = { ...server, urls: [impostor, h.base] };
	assert.deepEqual(await findAddress(both, credential, fetch, randomUUID), { url: h.base, removed: false });
	const c = connect(both, credential);
	c.start();
	await until("连上", () => c.snapshot().status === "live");
	assert.equal(c.snapshot().url, h.base);
	assert.ok(seen.length > 0 && seen.every((a) => a === "undefined"), "冒充的只见过问候，没见过凭证");
	assert.deepEqual(await findAddress({ ...server, urls: [impostor] }, credential, fetch, randomUUID), { removed: true });
});

test("实时更新：别处有变化，收件箱跟着变；断线后读缓存", async () => {
	const { server, credential } = await pair({ urls: [h.base], code: await code() }, PHONE, fetch);
	const storage = memory();
	const c = connect({ ...server, urls: [h.base] }, credential, { storage });
	c.start();
	await until("连上", () => c.snapshot().status === "live");
	assert.equal(c.snapshot().me?.actor, "alice");
	const before = c.snapshot().inbox!.items.length;
	await new Promise((r) => setTimeout(r, 300));
	createTask(h.app, "alice", "alpha", "别处新建的");
	await until("新任务出现", () => c.snapshot().inbox!.items.length === before + 1);
	c.stop();
	await until("缓存写好", () => storage.data.size > 0);

	const offline = connect({ ...server, urls: ["http://127.0.0.1:1"] }, credential, { storage });
	await offline.restore();
	offline.start();
	await until("判定离线", () => offline.snapshot().status === "offline");
	assert.equal(offline.snapshot().inbox!.items.length, before + 1);
	assert.ok(offline.snapshot().at);
	offline.stop();
});

test("离线时存下的，发出后要选归属的不能悄悄没了", async () => {
	const { server, credential } = await pair({ urls: [h.base], code: await code() }, PHONE, fetch);
	const storage = memory();
	const down = connect({ ...server, urls: ["http://127.0.0.1:1"] }, credential, { storage });
	await down.delegate({ text: "归到哪里说不清" });
	const up = connect(server, credential, { storage });
	await up.restore();
	await up.flush();
	const [kept] = up.snapshot().queue;
	assert.equal(kept?.routed?.action, "ask");
	await up.flush();
	assert.equal(h.calls.filter((x) => x.name === "postMessage" && (x.args[0] as { text: string }).text === "归到哪里说不清").length, 1);
	up.settle(kept!.id, { ...kept!.routed!, action: "created" });
	assert.equal(up.snapshot().queue.length, 0);
});

test("没网时交办先排队，重启也不丢；连上后只发一次；被拒绝的留给人看", async () => {
	const { server, credential } = await pair({ urls: [h.base], code: await code() }, PHONE, fetch);
	const storage = memory();
	const down = connect({ ...server, urls: ["http://127.0.0.1:1"] }, credential, { storage });
	assert.equal(await down.delegate({ text: "修登录页", project: "alpha" }), undefined);
	assert.equal(await down.delegate({ text: "发到没有的项目", project: "nope" }), undefined);
	assert.equal(down.snapshot().queue.length, 2);

	// 第一次发出去后回应丢了：再发用的是同一个幂等键，服务端只做一遍
	let drop = true;
	const keys = () => h.calls.filter((x) => x.name === "postMessage" && (x.args[0] as { text: string }).text === "修登录页").map((x) => x.ctx?.idempotencyKey);
	const flaky: typeof fetch = async (url, init) => {
		const res = await fetch(url, init);
		if (drop && String(url).endsWith("/messages")) {
			await res.body?.cancel();
			throw new TypeError("network");
		}
		return res;
	};
	const up = connect({ ...server, urls: [h.base] }, credential, { storage, fetch: flaky });
	await up.restore();
	assert.equal(up.snapshot().queue.length, 2);
	await up.flush();
	assert.equal(up.snapshot().queue.length, 2);
	drop = false;
	await up.flush();
	assert.ok(keys().length > 1 && keys()[0]);
	assert.equal(new Set(keys()).size, 1);
	assert.deepEqual(up.snapshot().queue.map((q) => [q.text, Boolean(q.error)]), [["修登录页", false], ["发到没有的项目", true]]);
	assert.equal(up.snapshot().queue[0]!.routed?.action, "ask");
	for (const { id } of up.snapshot().queue) up.unqueue(id);
	assert.equal(up.snapshot().queue.length, 0);
	const routed = await up.delegate({ text: "现在就发" });
	assert.equal(routed?.action, "ask");
	assert.equal((await up.follow((await up.api.write("/messages", { text: "补一句", taskId: routed!.options![0]!.taskId }) as { messageId: string }).messageId, "undo")).action, "undone");
});

test("内嵌网页用一次性的码登录；凭证不出现在地址里", async () => {
	const { server, credential } = await pair({ urls: [h.base], code: await code() }, PHONE, fetch);
	const c = connect({ ...server, urls: [h.base] }, credential);
	const url = await c.webPage("#/inbox") as string;
	assert.ok(!url.includes("tna_dev_"));
	const res = await fetch(url, { redirect: "manual" });
	assert.equal(res.status, 303);
	assert.equal(res.headers.get("location"), "/tna/#/inbox");
	assert.match(res.headers.get("set-cookie")!, /^tna_device_/);
});

test("不在同一个网络就自动走中转：换得过去也换得回来，网页版装成一页带走", async () => {
	const relay = createRelay({ webRoot: "." });
	servers.push(relay);
	await new Promise<void>((done) => relay.listen(0, "127.0.0.1", done));
	const at = `http://127.0.0.1:${(relay.address() as AddressInfo).port}`;
	const use = async (body: object, path = "") => (await (await fetch(`${h.base}/api/v1/remote${path}`, { method: "POST", headers: admin, body: JSON.stringify(body) })).json()) as { port?: number; addresses: string[]; relay: { state: string } };
	await use({ mode: "network" });
	const status = await use({ url: at }, "/relay");
	assert.equal(status.relay.state, "online");
	const issued = await (await fetch(`${h.base}/api/v1/devices/pairings`, { method: "POST", headers: { ...admin, "x-actor": "alice" } })).json() as { link: string };
	const target = parseTarget(issued.link)!;
	const viaRelay = target.urls.find(isRelay)!;
	const direct = `e2e:http://127.0.0.1:${status.port}#${viaRelay.split("#")[1]}`;
	const tunnel = createTunnelFetch({ suite: nobleSuite((n) => crypto.getRandomValues(new Uint8Array(n))), WebSocket }) as unknown as typeof fetch & { close(): void };
	const used: string[] = [];
	const both = ((url: string, init?: RequestInit) => {
		used.push(url.split(":")[0]!);
		return (isTunnel(url.split("/", 3).join("/")) ? tunnel : fetch)(url, init);
	}) as typeof fetch;
	const { server, credential } = await pair({ ...target, urls: [viaRelay] }, PHONE, both);
	assert.ok(server.urls.includes(viaRelay));
	assert.ok(!server.urls.some((u) => u.startsWith("http:")), "有加密的走法就不留明文地址");
	const storage = memory();
	const c = connect({ ...server, urls: [direct, viaRelay] }, credential, { fetch: both, storage });
	c.start();
	await until("直连", () => c.snapshot().status === "live");
	assert.equal(c.snapshot().url, direct, "能直连就不绕路");

	// 离开家：局域网那个端口够不着了
	await use({ mode: "relay" });
	await until("改走中转", () => c.snapshot().url === viaRelay && c.snapshot().status === "live", 15_000);
	used.length = 0;
	const page = await c.webPage("#/inbox") as { html: string; baseUrl: string };
	assert.equal(page.baseUrl, `${at}/tna/`);
	assert.ok(!page.html.includes("tna_dev_") && page.html.includes("/tna/app.js"));
	assert.deepEqual([...new Set(used)], ["relay"]);
	assert.ok(await storage.get(`server.${server.id}.app`));

	// 电脑睡着：中转上没有它了，如实说连不上；醒来自己接着连
	await use({ mode: "off" });
	await until("说连不上", () => c.snapshot().status === "offline", 8_000);
	await use({ mode: "relay" });
	await until("又连上", () => c.snapshot().status === "live", 15_000);

	// 回到家：网络一变就重新找，又走直连
	const back = await use({ mode: "network" });
	assert.equal(back.port, status.port, "端口不变");
	c.networkChanged();
	// 有内网网卡的机器上会学到新的直连地址，走哪个直连都对
	await until("换回直连", () => c.snapshot().url!.startsWith("e2e:") && c.snapshot().status === "live", 15_000);
	c.stop();
	tunnel.close();
	await use({}, "/relay");
	await use({ mode: "proxy", url: "https://tna.example.test" });
});

test("找地址的时候网络变了：旧网络的结果不算数", async () => {
	const { server, credential } = await pair({ urls: [h.base], code: await code() }, PHONE, fetch);
	const far = h.base.replace("127.0.0.1", "localhost");
	let home = false;
	let release = () => {};
	const held = new Promise<void>((done) => { release = done; });
	// 在外面：近的不通，远的要等一会儿才回
	const net = (async (url: string, init?: RequestInit) => {
		if (url.startsWith(h.base) && !home) throw new TypeError("unreachable");
		if (url.startsWith(far) && !home) await held;
		return fetch(url.replace(far, h.base), init);
	}) as typeof fetch;
	const c = connect({ ...server, urls: [h.base, far] }, credential, { fetch: net });
	c.start();
	await new Promise((r) => setTimeout(r, 50));
	home = true;
	c.networkChanged();
	await until("走近的", () => c.snapshot().url === h.base && c.snapshot().status === "live");
	release();
	await new Promise((r) => setTimeout(r, 300));
	assert.equal(c.snapshot().url, h.base);
	c.stop();
});

test("noble 与 WebCrypto 算出来的一样", async () => {
	const web = webSuite();
	const noble = nobleSuite((n) => crypto.getRandomValues(new Uint8Array(n)));
	const [a, b] = [await web.generate(), await noble.generate()];
	const shared = await web.agree(a.secret, b.pub);
	assert.deepEqual(await noble.agree(b.secret, a.pub), shared);
	const [salt, info] = [new Uint8Array(16).fill(1), new Uint8Array([1, 2])];
	const key = await web.hkdf(shared, salt, info, 32);
	assert.deepEqual(await noble.hkdf(shared, salt, info, 32), key);
	const iv = new Uint8Array(12);
	const sealed = await (await noble.cipher(key)).seal(iv, info);
	assert.deepEqual(await (await web.cipher(key)).open(iv, sealed), info);
	await assert.rejects(noble.agree(b.secret, new Uint8Array(65).fill(4)));
});

test("在电脑上移除后：说明被移除，不再重连", async () => {
	const { server, credential } = await pair({ urls: [h.base], code: await code() }, PHONE, fetch);
	const c = connect({ ...server, urls: [h.base] }, credential);
	c.start();
	await until("连上", () => c.snapshot().status === "live");
	await fetch(`${h.base}/api/v1/devices/${server.device}/revoke`, { method: "POST", headers: { ...admin, "x-actor": "alice" } });
	await c.refresh();
	assert.equal(c.snapshot().status, "removed");
	assert.equal((await findAddress(server, credential, fetch, randomUUID)).removed, true);
});

test("多台服务器：配对后保存，重启后还在；移除时电脑上也没了，本机不留凭证", async () => {
	const deps = { fetch, uuid: randomUUID, storage: memory(), secure: memory(), device: PHONE };
	const store = new Store(deps);
	await store.load();
	assert.deepEqual([store.snapshot().ready, store.snapshot().servers.length], [true, 0]);
	store.setActive(true);
	const { id, device } = await store.add({ urls: [h.base], code: await code() });
	await until("连上", () => store.snapshot().servers[0]?.status === "live");
	assert.ok(waitingCount(store.snapshot().servers) > 0);
	const item = store.snapshot().servers[0]!.inbox!.items[0]!;
	assert.equal(findItem(store.snapshot().servers[0], item.id), item);
	store.setDraft("new", "写了一半");
	await store.set({ lang: "en" });
	assert.ok(![...deps.storage.data.values()].join("").includes("tna_dev_"), "凭证只进钥匙串");

	const again = new Store(deps);
	await again.load();
	assert.deepEqual([again.snapshot().servers[0]!.server.id, again.snapshot().settings.lang, again.draft("new")], [id, "en", "写了一半"]);
	store.setActive(false);
	await again.remove(id);
	assert.deepEqual([again.snapshot().servers.length, deps.secure.data.size], [0, 0]);
	const { devices } = await (await fetch(`${h.base}/api/v1/devices?all=1`, { headers: admin })).json() as { devices: { id: string }[] };
	assert.ok(!devices.some((d) => d.id === device));
});

test("后台只为新冒出来的事提醒；第一次不把旧事当新事", () => {
	const items = [{ id: "a", category: "decision" }, { id: "b", category: "notice" }, { id: "c", category: "review" }] as InboxItem[];
	assert.deepEqual(freshItems(items, undefined), []);
	assert.deepEqual(freshItems(items, ["a"]).map((i) => i.id), ["c"]);
});
