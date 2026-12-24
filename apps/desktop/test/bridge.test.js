/** 本机转发：对着真的服务与中转。直连优先、断了走中转、别的网站借不走、断线时不装作有内容。 */
import assert from "node:assert/strict";
import { request } from "node:http";
import { after, before, test } from "node:test";
import { DEMO, harness } from "../../../tests/tna-api-fixture.test.ts";
import { createRelay } from "../../../src/tna/relay/server.ts";
import { createTunnelFetch, webSuite } from "../../../web/tna/tunnel.js";
import { Bridge } from "../src/bridge.js";

const admin = { authorization: `Bearer ${DEMO.token}`, "x-actor": "root", "content-type": "application/json" };
let h;
let relay;
let bridge;
let direct;
let viaRelay;
const main = async (path, body) => (await fetch(`${h.base}/api/v1${path}`, { method: "POST", headers: admin, body: JSON.stringify(body) })).json();
const call = (path, { method = "GET", headers = {}, body } = {}) => new Promise((done, fail) => {
	const req = request({ host: "127.0.0.1", port: bridge.port, path, method, headers: { ...headers, ...(body ? { "content-type": "application/json" } : {}) } }, (res) => {
		let text = "";
		res.on("data", (c) => { text += c; }).on("end", () => done({ status: res.statusCode, headers: res.headers, text }));
	});
	req.on("error", fail);
	req.end(body && JSON.stringify(body));
});
before(async () => {
	h = await harness({ auth: DEMO, allowedOrigins: [] });
	const { port } = await main("/remote", { mode: "network" });
	relay = createRelay({ webRoot: "." });
	const listen = () => new Promise((done) => relay.listen(0, "127.0.0.1", done));
	await listen();
	// Windows 允许 127.0.0.1 和 0.0.0.0 同时占一个端口，碰巧撞上就换一个
	while (relay.address().port === port) {
		await new Promise((done) => relay.close(done));
		await listen();
	}
	const { addresses } = await main("/remote/relay", { url: `http://127.0.0.1:${relay.address().port}` });
	viaRelay = addresses.find((a) => a.startsWith("relay:"));
	direct = `e2e:http://127.0.0.1:${port}#${viaRelay.split("#")[1]}`;
	bridge = new Bridge([viaRelay, direct], createTunnelFetch({ suite: webSuite(), WebSocket }));
	await bridge.listen();
});
after(async () => {
	bridge.close();
	relay.closeAllConnections();
	relay.close();
	await h.close();
});

test("配对、登录、读写都从隧道过；直连优先，断了自己换中转，回来再换回去", async () => {
	const origin = `http://127.0.0.1:${bridge.port}`;
	const { code } = await main("/devices/pairings", {});
	const paired = await call("/auth/device", { method: "POST", headers: { origin }, body: { code, name: "笔记本", platform: "web" } });
	assert.equal(paired.status, 200, paired.text);
	assert.equal(bridge.path, direct);
	const cookie = paired.headers["set-cookie"][0].split(";")[0];
	const me = JSON.parse((await call("/api/v1/me", { headers: { cookie } })).text);
	assert.equal(me.actor, "root");
	const write = () => call("/api/v1/me/preferences", { method: "POST", headers: { cookie, origin, "x-csrf-token": me.csrfToken, "idempotency-key": crypto.randomUUID() }, body: { theme: "ocean", mode: "auto", glass: true, lang: "zh", notify: true } });
	assert.equal((await write()).status, 200);

	await main("/remote", { mode: "relay" });
	assert.equal((await write()).status, 200, "带幂等键的写请求换条路重发");
	assert.equal(bridge.path, viaRelay);
	await main("/remote", { mode: "network" });
	bridge.reset();
	assert.equal((await call("/api/v1/me", { headers: { cookie } })).status, 200);
	assert.equal(bridge.path, direct);
});

test("别的网站、别的域名借不走；电脑不在时直接断开", async () => {
	assert.equal((await call("/auth/config", { headers: { host: "evil.example" } })).status, 403);
	assert.equal((await call("/auth/config", { headers: { origin: "https://evil.example" } })).status, 403);
	assert.equal((await call("/tna/", { headers: { "sec-fetch-site": "cross-site" } })).status, 403);
	assert.equal((await call("/auth/config")).status, 200);
	await main("/remote", { mode: "off" });
	await assert.rejects(call("/auth/config"));
	await main("/remote", { mode: "network" });
	assert.equal((await call("/auth/config")).status, 200);
});

test("端口被占时换一个", async () => {
	const other = new Bridge([direct], createTunnelFetch({ suite: webSuite(), WebSocket }));
	assert.notEqual(await other.listen(bridge.port), bridge.port);
	other.close();
});
