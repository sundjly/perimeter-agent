/** 推送：协议部分按 RFC 8291 的测试向量与浏览器一侧的解密核对，服务部分不出网。 */
import assert from "node:assert/strict";
import { createDecipheriv, createECDH, createPublicKey, hkdfSync, verify } from "node:crypto";
import { test, type TestContext } from "node:test";
import { TnaError } from "../src/tna/db.ts";
import { type PushConfig, PushService } from "../src/tna/push/service.ts";
import { allowedEndpoint, encryptPush, generateVapidKey, validKeys, vapidFrom, vapidHeader } from "../src/tna/push/webpush.ts";
import { alice, as, harness, type Harness } from "./fixtures/tna-fakes.ts";

const b64 = (s: string) => Buffer.from(s, "base64url");

function device() {
	const ecdh = createECDH("prime256v1");
	const p256dh = ecdh.generateKeys().toString("base64url");
	const auth = Buffer.from("0123456789abcdef").toString("base64url");
	const open = (body: Uint8Array): string => {
		const buf = Buffer.from(body);
		const [salt, theirs, sealed] = [buf.subarray(0, 16), buf.subarray(21, 86), buf.subarray(86)];
		const derive = (secret: Uint8Array, s: Uint8Array, info: Uint8Array, n: number) => Buffer.from(hkdfSync("sha256", secret, s, info, n));
		const ikm = derive(ecdh.computeSecret(theirs), b64(auth), Buffer.concat([Buffer.from("WebPush: info\0"), b64(p256dh), theirs]), 32);
		const d = createDecipheriv("aes-128-gcm", derive(ikm, salt, Buffer.from("Content-Encoding: aes128gcm\0"), 16), derive(ikm, salt, Buffer.from("Content-Encoding: nonce\0"), 12));
		d.setAuthTag(sealed.subarray(-16));
		const plain = Buffer.concat([d.update(sealed.subarray(0, -16)), d.final()]);
		assert.equal(plain.at(-1), 2);
		return plain.subarray(0, -1).toString();
	};
	return { keys: { p256dh, auth }, open };
}

test("加密的消息只有那台设备解得开；VAPID 签名可用公钥验过，aud 只到来源", () => {
	const phone = device();
	assert.equal(phone.open(encryptPush("有事等你", phone.keys)), "有事等你");
	assert.throws(() => device().open(encryptPush("有事等你", phone.keys)));
	assert.throws(() => encryptPush("x".repeat(5000), phone.keys));

	const vapid = vapidFrom(generateVapidKey(), "mailto:ops@example.internal");
	const [, jwt, k] = /^vapid t=(\S+), k=(\S+)$/.exec(vapidHeader(vapid, "https://fcm.googleapis.com/fcm/send/abc", 1_700_000_000_000))!;
	const [head, claims, signature] = jwt!.split(".");
	const point = b64(k!);
	const key = createPublicKey({ format: "jwk", key: { kty: "EC", crv: "P-256", x: point.subarray(1, 33).toString("base64url"), y: point.subarray(33).toString("base64url") } });
	assert.ok(verify("sha256", Buffer.from(`${head}.${claims}`), { key, dsaEncoding: "ieee-p1363" }, b64(signature!)));
	assert.deepEqual(JSON.parse(b64(claims!).toString()), { aud: "https://fcm.googleapis.com", exp: 1_700_043_200, sub: "mailto:ops@example.internal" });
	assert.throws(() => vapidFrom("短", "mailto:a@b"));
});

test("端点只认浏览器厂商的推送服务", () => {
	for (const ok of ["https://fcm.googleapis.com/fcm/send/x", "https://updates.push.services.mozilla.com/wpush/v2/x", "https://wns2-par02p.notify.windows.com/w/?token=x", "https://web.push.apple.com/x"]) assert.ok(allowedEndpoint(ok), ok);
	for (const bad of [
		"http://fcm.googleapis.com/x", "https://fcm.googleapis.com:8443/x", "https://user@fcm.googleapis.com/x", "https://fcm.googleapis.com.evil.example/x",
		"https://evilfcm.googleapis.com/x", "https://xpush.apple.com/x", "https://notify.windows.com.evil/x", "https://127.0.0.1/x", "https://[::1]/x", "https://169.254.169.254/latest", "file:///etc/passwd", "不是地址",
	]) assert.ok(!allowedEndpoint(bad), bad);
	assert.ok(!validKeys({ p256dh: "AAAA", auth: "AAAA" }));
});

async function setup(t: TestContext, config: Partial<PushConfig> = {}, respond = () => new Response(null, { status: 201 })) {
	const h: Harness = harness();
	await h.app.start();
	const sent: { endpoint: string; init: RequestInit }[] = [];
	const push = new PushService(h.db, h.app, { vapid: vapidFrom(generateVapidKey(), "mailto:a@b.c"), ...config }, {
		fetch: (async (url: string, init: RequestInit) => {
			sent.push({ endpoint: url, init });
			return respond();
		}) as unknown as typeof fetch,
	});
	t.after(async () => {
		await push.close();
		await h.close();
	});
	const phone = device();
	const endpoint = "https://fcm.googleapis.com/fcm/send/alice";
	push.subscribe(alice, { endpoint, keys: phone.keys, lang: "zh" });
	const bodies = () => sent.map((s) => JSON.parse(phone.open(s.init.body as Uint8Array)));
	return { h, push, sent, phone, endpoint, bodies };
}

test("有事等人时推送：只有类别，不带标题；不跟重定向", async (t) => {
	const { h, sent, bodies, endpoint } = await setup(t);
	const id = await h.run("修复登录超时");
	await h.until(() => sent.length === 2, "两条推送");
	assert.deepEqual(bodies(), [{ category: "decision", lang: "zh" }, { category: "review", lang: "zh" }]);
	assert.equal(sent[0]!.endpoint, endpoint);
	assert.equal(sent[0]!.init.redirect, "error");
	assert.equal((sent[0]!.init.headers as Record<string, string>).urgency, "high");
	assert.ok(!JSON.stringify(sent.map((s) => s.init.headers)).includes(id));
});

test("打开 includeTitle 才带标题", async (t) => {
	const { h, sent, bodies } = await setup(t, { includeTitle: true });
	await h.delegate("修复登录超时");
	await h.until(() => sent.length === 1, "推送");
	assert.match(bodies()[0].title, /修复登录超时/);
});

test("不相干的人、额度用完进摘要的、自动验收的都不推", async (t) => {
	const { h, push, sent } = await setup(t);
	push.subscribe(as("bob"), { endpoint: "https://fcm.googleapis.com/fcm/send/bob", keys: device().keys, lang: "en" });
	const bobs = () => sent.filter((s) => s.endpoint.endsWith("/bob")).length;
	await h.run();
	assert.equal(bobs(), 0);
	await new Promise((r) => setTimeout(r, 10));
	const before = sent.length;
	for (let i = 0; i < 12; i++) await h.delegate(`任务 ${i}`);
	await new Promise((r) => setTimeout(r, 20));
	assert.ok(sent.length - before < 12, "超过每日打断上限之后不再推");
});

test("浏览器退订后清掉；换人登录订阅跟着走；只能退自己的", async (t) => {
	let status = 201;
	const { h, push, endpoint, phone } = await setup(t, {}, () => new Response(null, { status }));
	assert.equal(await push.test(alice), 1);
	push.unsubscribe(as("bob"), endpoint);
	assert.equal(await push.test(alice), 1);
	push.subscribe(as("bob"), { endpoint, keys: phone.keys, lang: "en" });
	assert.equal(await push.test(alice), 0);
	status = 410;
	assert.equal(await push.test(as("bob")), 0);
	assert.equal(h.db.get<{ n: number }>("SELECT COUNT(*) AS n FROM tna_push_subscriptions WHERE tenant_id='t1'")!.n, 0);
	assert.throws(() => push.subscribe(alice, { endpoint: "https://10.0.0.1/x", keys: phone.keys, lang: "zh" }), (e: unknown) => e instanceof TnaError && e.code === "invalid_input");
});
