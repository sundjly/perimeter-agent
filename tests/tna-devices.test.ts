/** 手机与桌面设备：配对、凭证、认服务器、独立端口的边界、内嵌网页登录、原生推送。 */
import assert from "node:assert/strict";
import { createHash, createHmac } from "node:crypto";
import { networkInterfaces } from "node:os";
import { after, before, describe, test } from "node:test";
import { isPrivate, localRoutes, remoteHostOk } from "../src/tna/devices/network.ts";
import { createDevices } from "../src/tna/api/server.ts";
import { TnaDb } from "../src/tna/db.ts";
import { PushService } from "../src/tna/push/service.ts";
import { qrMatrix, qrText } from "../web/tna/qr.js";
import { alice, harness as coreHarness } from "./fixtures/tna-fakes.ts";
import { DEMO, type Harness, harness, HUMAN, ORIGIN, rawRequest } from "./tna-api-fixture.test.ts";

const TOKEN = "ExponentPushToken[abcdefghijklmnopqrst12]";
const DAY = 86_400_000;

describe("设备凭证", () => {
	const clock = { at: 1_800_000_000_000, now() { return this.at; } };
	const make = (mode: "demo" | "production" = "demo") => {
		const db = new TnaDb(":memory:", { clock });
		return { db, devices: createDevices(db, { mode }) };
	};
	const pair = (devices: ReturnType<typeof make>["devices"], name = "手机") => devices.redeem({ code: devices.offer(HUMAN("alice")).code, name, platform: "ios" });

	test("配对码只能用一次、10 分钟过期；大小写与横线不影响", () => {
		const { devices } = make();
		const { code } = devices.offer(HUMAN("alice"));
		assert.match(code, /^[2-9A-HJKMNP-Z]{5}-[2-9A-HJKMNP-Z]{5}$/);
		const { device, credential, tenantId } = devices.redeem({ code: code.toLowerCase().replace("-", " "), name: " 我的手机 ", platform: "ios" });
		assert.deepEqual([device.owner, device.name, tenantId], ["alice", "我的手机", "t1"]);
		assert.equal(devices.verify(credential)?.device.id, device.id);
		assert.throws(() => devices.redeem({ code, name: "又一台", platform: "ios" }), /已经过期/);
		const late = devices.offer(HUMAN("alice")).code;
		clock.at += 10 * 60_000;
		assert.throws(() => devices.redeem({ code: late, name: "x", platform: "ios" }), /已经过期/);
	});

	test("名字不合法不消耗配对码；连续猜错要等一分钟", () => {
		const { devices } = make();
		const { code } = devices.offer(HUMAN("alice"));
		assert.throws(() => devices.redeem({ code, name: "坏\u202e名字", platform: "ios" }), /名称/);
		devices.redeem({ code, name: "好名字", platform: "ios" });
		const good = devices.offer(HUMAN("alice")).code;
		for (let i = 0; i < 20; i++) assert.throws(() => devices.redeem({ code: `AAAAA-AAA${i}`, name: "x", platform: "ios" }), /不对或已经过期/);
		assert.throws(() => devices.redeem({ code: good, name: "x", platform: "ios" }), /试错太多/);
		clock.at += 60_001;
		devices.redeem({ code: good, name: "x", platform: "ios" });
	});

	test("30 天不用作废；生产部署再常用 90 天也要重配；移除立即失效；库里没有明文", () => {
		const { db, devices } = make();
		const { credential, device } = pair(devices);
		assert.ok(!JSON.stringify(db.all("SELECT * FROM tna_devices")).includes(credential.split(".")[1]!));
		for (let i = 0; i < 5; i++) {
			clock.at += 29 * DAY;
			assert.ok(devices.verify(credential), "一直在用就一直有效");
		}
		clock.at += 30 * DAY;
		assert.equal(devices.verify(credential), undefined);
		assert.deepEqual(devices.list("t1"), []);

		const strict = make("production").devices;
		const other = pair(strict);
		for (let i = 0; i < 4; i++) {
			assert.ok(strict.verify(other.credential));
			clock.at += 22 * DAY;
		}
		clock.at += 2 * DAY;
		assert.equal(strict.verify(other.credential), undefined);

		const gone = pair(devices);
		const session = devices.session(gone.device.id);
		assert.ok(devices.openSession(session));
		devices.revoke(HUMAN("alice"), gone.device.id);
		assert.equal(devices.verify(gone.credential), undefined);
		assert.equal(devices.openSession(session), undefined);
		assert.throws(() => devices.revoke(HUMAN("alice"), gone.device.id), /已经移除过/);
		assert.equal(devices.verify(`tna_${device.id}.${"A".repeat(43)}`), undefined);
		assert.equal(devices.verify("tna_dev_x.y"), undefined);
	});

	test("设备能认出服务器：只有保存着它的那台答得对", () => {
		const { devices } = make();
		const { credential, device } = pair(devices);
		const nonce = "n".repeat(32);
		const key = createHash("sha256").update(credential).digest();
		assert.equal(devices.prove(device.id, nonce), createHmac("sha256", key).update(`tna-hello\0${device.id}\0${nonce}`).digest("base64url"));
		assert.notEqual(make().devices.prove(device.id, nonce), devices.prove(device.id, nonce));
		assert.equal(devices.prove("dev_unknown", nonce).length, 43);
	});

	test("网页会话改一个字就不认；一次性 code 一分钟", () => {
		const { devices } = make();
		const { device } = pair(devices);
		const session = devices.session(device.id);
		const [id, exp, mac] = session.split(".");
		assert.equal(devices.openSession(`${id}.${Number(exp) + 1}.${mac}`), undefined);
		assert.equal(devices.openSession("x"), undefined);
		const code = devices.webCode(device.id);
		assert.equal(devices.redeemWeb(code), device.id);
		assert.equal(devices.redeemWeb(code), undefined);
		const late = devices.webCode(device.id);
		clock.at += 60_000;
		assert.equal(devices.redeemWeb(late), undefined);
	});
});

test("哪些地址算自己网络里的；Host 只认 IP、.local、单段名、Tailscale 域名和写明的地址", () => {
	for (const ip of ["10.0.0.1", "172.16.3.4", "172.31.255.1", "192.168.1.9", "169.254.1.1", "100.64.0.1", "100.127.9.9", "127.0.0.1", "::1", "::ffff:192.168.1.2", "fd12::1", "fe80::1", "fd7a:115c:a1e0::5"]) assert.ok(isPrivate(ip), ip);
	for (const ip of ["8.8.8.8", "172.32.0.1", "172.15.0.1", "100.63.0.1", "100.128.0.1", "192.169.0.1", "::ffff:1.2.3.4", "2001:db8::1", "", "10.0.0", "999.0.0.1"]) assert.ok(!isPrivate(ip), ip);
	const extra = new Set(["tna.example.com"]);
	for (const host of ["192.168.1.5:8789", "[fd12::1]:8789", "macbook.local:8789", "macbook:8789", "pc.tail1234.ts.net", "tna.example.com"]) assert.ok(remoteHostOk(host, extra), host);
	for (const host of [undefined, "", "evil.example", "8.8.8.8:8789", "evil.local.example", "ts.net.evil.com", "a.b.local", "x@macbook.local"]) assert.ok(!remoteHostOk(host, extra), String(host));
	const v4 = (address: string, internal = false) => ({ address, internal, family: "IPv4", netmask: "", mac: "", cidr: null }) as const;
	assert.deepEqual(localRoutes(8789, { en0: [v4("192.168.1.5")], utun4: [v4("100.101.1.2")], docker0: [v4("172.17.0.1")], lo: [v4("127.0.0.1", true)], en9: [v4("169.254.9.9"), v4("8.8.4.4")] } as unknown as ReturnType<typeof networkInterfaces>),
		[{ url: "http://192.168.1.5:8789", kind: "lan" }, { url: "http://100.101.1.2:8789", kind: "tailscale" }]);
});

test("二维码：版本、定位图形与静区正确；终端版每行等宽", () => {
	const m = qrMatrix("http://192.168.1.5:8789/pair#c=ABCDE23456&n=mac", "M");
	assert.equal(m.length, 4 * 4 + 17);
	for (const [r, c] of [[0, 0], [0, m.length - 7], [m.length - 7, 0]] as const) {
		assert.equal(m[r]!.slice(c, c + 7).every(Boolean), true);
		assert.deepEqual(m[r + 1]!.slice(c, c + 7), [true, false, false, false, false, false, true]);
	}
	// 一份已用独立解码器核对过的指纹：改动编码器时先重新核对
	assert.equal(createHash("sha256").update(m.map((row) => row.map(Number).join("")).join("\n")).digest("hex").slice(0, 16), FINGERPRINT);
	const lines = qrText("tna").split("\n");
	assert.equal(new Set(lines.map((l) => l.length)).size, 1);
	assert.throws(() => qrMatrix("x".repeat(2000)), RangeError);
});
const FINGERPRINT = "1569e37d62bb2082";

describe("本机模式的手机访问", () => {
	let h: Harness;
	let port = 0;
	const bearer = { authorization: `Bearer ${DEMO.mode === "demo" ? DEMO.token : ""}`, "x-actor": "root" };
	const main = async (method: string, path: string, body?: unknown, headers: Record<string, string> = bearer) => {
		const res = await fetch(`${h.base}${path}`, { method, headers: { ...headers, ...(body === undefined ? {} : { "content-type": "application/json" }) }, ...(body === undefined ? {} : { body: JSON.stringify(body) }) });
		return { status: res.status, body: await res.json() as any };
	};
	const remote = (path: string, init: { method?: string; headers?: Record<string, string>; body?: unknown } = {}) => rawRequest(port, {
		path, ...(init.method ? { method: init.method } : {}), headers: { host: `192.168.1.5:${port}`, ...(init.body === undefined ? {} : { "content-type": "application/json" }), ...init.headers },
		...(init.body === undefined ? {} : { body: JSON.stringify(init.body) }),
	});
	const pair = async (platform = "ios") => {
		const { body } = await main("POST", "/api/v1/devices/pairings");
		const res = await remote("/auth/device", { method: "POST", body: { code: body.code, name: "手机", platform } });
		return { ...res, json: JSON.parse(res.body), pairing: body };
	};
	before(async () => { h = await harness({ auth: DEMO, allowedOrigins: [] }); });
	after(() => h.close());

	test("缺省不开；没开时不发配对码；只有管理员能开", async () => {
		assert.deepEqual((await main("GET", "/api/v1/remote")).body, { configurable: true, mode: "off", listening: false, routes: [], addresses: [] });
		assert.match((await main("POST", "/api/v1/devices/pairings")).body.error.message, /先打开/);
		assert.equal((await main("POST", "/api/v1/remote", { mode: "network" }, { ...bearer, "x-actor": "alice" })).status, 403);
		assert.match((await main("POST", "/api/v1/remote", { mode: "proxy" })).body.error.message, /https/);
		assert.equal((await main("POST", "/api/v1/remote", { mode: "proxy", url: "http://tna.example.com" })).status, 400);
		const on = await main("POST", "/api/v1/remote", { mode: "network", url: "https://tna.example.com" });
		assert.equal(on.body.listening, true);
		assert.deepEqual(on.body.routes[0], { url: "https://tna.example.com", kind: "url" });
		port = on.body.port;
	});

	test("这个端口上共享令牌、自报身份、webhook、MCP 都不管用；陌生 Host 与来源挡在外面", async () => {
		assert.equal((await remote("/api/v1/me", { headers: bearer })).status, 401);
		assert.equal((await remote("/api/v1/me")).status, 401);
		for (const path of ["/hooks/x", "/mcp", "/auth/cli", "/auth/oidc/login"]) assert.equal((await remote(path, { method: "POST", body: {} })).status, 404, path);
		assert.equal((await remote("/api/v1/me", { headers: { host: "evil.example" } })).status, 421);
		assert.equal((await remote("/tna/")).status, 200);
		assert.deepEqual(JSON.parse((await remote("/auth/config")).body), { oidc: false, pairing: true });
		assert.equal((await remote("/auth/device", { method: "POST", headers: { origin: "https://evil.example" }, body: { code: "x", name: "x", platform: "ios" } })).status, 403);
	});

	test("配对后以本人身份读写；不能再配对别的设备或改开关；移除后马上 401", async () => {
		const { json, status, pairing } = await pair();
		assert.equal(status, 200);
		assert.match(pairing.link, /^https:\/\/tna\.example\.com\/pair#c=[2-9A-Z]{10}&/);
		assert.match(json.server.id, /^[\w-]{12}$/);
		const auth = { authorization: `Bearer ${json.credential}` };
		const me = JSON.parse((await remote("/api/v1/me", { headers: auth })).body);
		assert.deepEqual([me.actor, me.admin, me.device.name], ["root", true, "手机"]);
		assert.equal((await remote("/api/v1/me/preferences", { method: "POST", headers: auth, body: { theme: "ocean", mode: "auto", glass: true, lang: "zh", notify: true } })).status, 200);
		assert.equal((await remote("/api/v1/me/preferences", { method: "POST", headers: { ...auth, origin: "https://evil.example" }, body: { theme: "ocean", mode: "auto", glass: true, lang: "zh", notify: true } })).status, 403);
		assert.equal((await remote("/api/v1/devices/pairings", { method: "POST", headers: auth, body: {} })).status, 403);
		assert.equal((await remote("/api/v1/remote", { method: "POST", headers: auth, body: { mode: "off" } })).status, 403);
		const list = (await main("GET", "/api/v1/devices")).body.devices;
		assert.deepEqual(list.map((d: any) => [d.name, d.platform, d.current]), [["手机", "ios", false]]);
		assert.equal((await main("POST", `/api/v1/devices/${json.device.id}/revoke`, undefined, { ...bearer, "x-actor": "alice" })).status, 404, "别人的设备当作不存在");
		assert.equal((await main("POST", `/api/v1/devices/${json.device.id}/revoke`)).status, 200);
		assert.equal((await remote("/api/v1/me", { headers: auth })).status, 401);
	});

	test("手机浏览器：凭证不进页面，cookie 配 CSRF；退出就移除", async () => {
		const { json, headers } = await pair("web");
		assert.equal(json.credential, undefined);
		const set = String(headers["set-cookie"]);
		assert.match(set, /^tna_device_[\w-]{12}=.*; Path=\/api\/; Max-Age=2592000; HttpOnly; SameSite=Strict$/);
		const cookie = set.split(";")[0]!;
		const { csrfToken } = JSON.parse((await remote("/api/v1/me", { headers: { cookie } })).body);
		const origin = `http://192.168.1.5:${port}`;
		const write = (extra: Record<string, string>) => remote("/api/v1/me/preferences", { method: "POST", headers: { cookie, ...extra }, body: { theme: "rose", mode: "auto", glass: true, lang: "zh", notify: true } });
		assert.equal((await write({ origin })).status, 403);
		assert.equal((await write({ "x-csrf-token": csrfToken })).status, 403, "没有来源");
		assert.equal((await write({ origin: "http://192.168.1.6", "x-csrf-token": csrfToken })).status, 403);
		assert.equal((await write({ origin, "x-csrf-token": csrfToken })).status, 200);
		assert.equal((await remote("/api/v1/session", { method: "DELETE", headers: { cookie, origin, "x-csrf-token": csrfToken } })).status, 200);
		assert.equal((await remote("/api/v1/me", { headers: { cookie } })).status, 401);
	});

	test("应用里嵌的网页：一次性 code 换 cookie 并直达那一页；别的网站带不进来", async () => {
		const { json } = await pair("android");
		const auth = { authorization: `Bearer ${json.credential}` };
		const issue = async () => JSON.parse((await remote("/api/v1/session/web", { method: "POST", headers: auth, body: {} })).body).code as string;
		const open = await remote(`/auth/web?code=${await issue()}&to=${encodeURIComponent("#/review/tk_1")}`);
		assert.deepEqual([open.status, open.headers.location], [303, "/tna/#/review/tk_1"]);
		const cookie = String(open.headers["set-cookie"]).split(";")[0]!;
		assert.equal(JSON.parse((await remote("/api/v1/me", { headers: { cookie } })).body).device.id, json.device.id);
		const away = await remote(`/auth/web?code=${await issue()}&to=${encodeURIComponent("https://evil.example")}`);
		assert.equal(away.headers.location, "/tna/");
		assert.equal((await remote(`/auth/web?code=${await issue()}`, { headers: { "sec-fetch-site": "cross-site" } })).status, 403);
		assert.equal((await remote("/auth/web?code=bad")).headers["set-cookie"], undefined);
		// 应用里嵌的网页退出，不影响应用自己的配对
		const { csrfToken } = JSON.parse((await remote("/api/v1/me", { headers: { cookie } })).body);
		await remote("/api/v1/session", { method: "DELETE", headers: { cookie, origin: `http://192.168.1.5:${port}`, "x-csrf-token": csrfToken } });
		assert.equal((await remote("/api/v1/me", { headers: auth })).status, 200);
	});

	test("先认服务器再交凭证", async () => {
		const { json } = await pair();
		const nonce = "a".repeat(32);
		const out = JSON.parse((await remote(`/auth/hello?device=${json.device.id}&nonce=${nonce}`)).body);
		const key = createHash("sha256").update(json.credential).digest();
		assert.deepEqual(out, { server: json.server.id, proof: createHmac("sha256", key).update(`tna-hello\0${json.device.id}\0${nonce}`).digest("base64url") });
		assert.equal((await remote("/auth/hello?device=x&nonce=short")).status, 400);
	});

	test("只走反向代理时只听回环，cookie 带 Secure；关掉后端口不再接受连接，再开还是同一个端口", async () => {
		const proxy = await main("POST", "/api/v1/remote", { mode: "proxy", url: "https://tna.example.com" });
		assert.deepEqual([proxy.body.port, proxy.body.routes], [port, [{ url: "https://tna.example.com", kind: "url" }]]);
		assert.match(String((await pair("web")).headers["set-cookie"]), /; Secure$/);
		assert.equal((await main("POST", "/api/v1/remote", { mode: "off" })).body.listening, false);
		await assert.rejects(remote("/healthz"), /ECONNREFUSED/);
		assert.equal((await main("POST", "/api/v1/remote", { mode: "network" })).body.port, port);
	});
});

test("生产部署：没有开关，用公开地址配对；设备凭证在主端口上可用，组织外的人看不到", async (t) => {
	const h = await harness();
	t.after(() => h.close());
	assert.deepEqual((await h.call("alice", "GET", "/remote")).body, { configurable: false, mode: "network", listening: true, routes: [{ url: ORIGIN, kind: "url" }], addresses: [ORIGIN] });
	assert.equal((await h.call("root", "POST", "/remote", { mode: "off" })).status, 409);
	const { body } = await h.call("alice", "POST", "/devices/pairings");
	const res = await fetch(`${h.base}/auth/device`, { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify({ code: body.code, name: "手机", platform: "android" }) });
	const { credential, device } = await res.json() as any;
	const as = async (path: string) => (await fetch(`${h.base}/api/v1${path}`, { headers: { authorization: `Bearer ${credential}` } })).json() as any;
	assert.equal((await as("/me")).actor, "alice");
	assert.deepEqual((await h.call("root", "GET", "/devices?all=1")).body.devices.map((d: any) => d.owner), ["alice"]);
	assert.equal((await h.call("alice", "GET", "/devices?all=1")).status, 403);
	assert.equal((await h.call("root", "POST", `/devices/${device.id}/revoke`)).status, 200, "管理员能移除任何人的设备");
	assert.equal((await as("/me")).error.code, "unauthenticated");
	assert.deepEqual(h.server.enterprise.audit.list("t1", { limit: 5 }).map((e) => e.action), ["device.revoked", "device.paired"]);
});

test("原生推送：只有类别、任务编号与待办数；卸载了的设备不再发；可以整个关掉", async (t) => {
	const h = coreHarness();
	await h.app.start();
	const devices = createDevices(h.db, { mode: "demo" });
	const { device } = devices.redeem({ code: devices.offer(alice).code, name: "手机", platform: "ios" });
	assert.throws(() => devices.setPush(alice.tenantId, device.id, "https://evil.example", "zh"), /格式/);
	devices.setPush(alice.tenantId, device.id, TOKEN, "zh");
	const sent: { url: string; body: any }[] = [];
	let reply: unknown = { data: [{ status: "ok", id: "r1" }] };
	const fetcher = (async (url: string, init: RequestInit) => {
		sent.push({ url, body: JSON.parse(String(init.body)) });
		return Response.json(url.endsWith("getReceipts") ? { data: { r1: { status: "error", details: { error: "DeviceNotRegistered" } } } } : reply);
	}) as unknown as typeof fetch;
	const push = new PushService(h.db, h.app, {}, { fetch: fetcher, devices });
	t.after(async () => { await push.close(); await h.close(); });
	assert.equal(push.publicKey, undefined);
	const id = await h.run("修复登录超时");
	await h.until(() => sent.length === 2, "两条推送");
	assert.deepEqual(sent.map((s) => [s.url, s.body[0].to, s.body[0].data.category, s.body[0].data.taskId, s.body[0].badge, s.body[0].body]), [
		["https://exp.host/--/api/v2/push/send", TOKEN, "decision", id, 1, "有一项决策等你"], ["https://exp.host/--/api/v2/push/send", TOKEN, "review", id, 1, "有一件结果等你审阅"],
	]);
	assert.ok(!JSON.stringify(sent).includes("登录超时"));
	assert.equal(await push.test(alice), 1);
	reply = { data: [{ status: "error", details: { error: "DeviceNotRegistered" } }] };
	assert.equal(await push.test(alice), 0);
	assert.equal(devices.get(alice.tenantId, device.id)!.push, false);

	const off = new PushService(h.db, h.app, { expo: false }, { fetch: fetcher, devices });
	assert.equal(off.native, false);
	await off.close();
});
