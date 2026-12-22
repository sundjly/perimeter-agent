import assert from "node:assert/strict";
import { createHmac } from "node:crypto";
import type { lookup } from "node:dns";
import { afterEach, describe, test } from "node:test";
import { BACKOFF_MS, guardedLookup, isPrivateAddress } from "../src/tna/enterprise/outbound.ts";
import { createTask, type Harness, harness, HUMAN, toReview } from "./tna-api-fixture.test.ts";

const KEY = "outbound-master-key-0123456789abcdef";
const HOOK = "https://hooks.example.com/tna/abc";
const MIN = 60_000;

interface Sent { url: string; body: string; headers: Record<string, string> }
const open: Harness[] = [];
afterEach(async () => { for (const h of open.splice(0)) await h.close(); });

async function setup(reply: (n: number) => number | Error = () => 200) {
	const clock = { at: Date.UTC(2026, 0, 5), now() { return this.at; } };
	const sent: Sent[] = [];
	const h = await harness({
		enterprise: {
			outbound: { hosts: ["hooks.example.com"], signingKey: KEY },
			send: async (url, body, headers) => {
				sent.push({ url, body, headers });
				const r = reply(sent.length);
				if (r instanceof Error) throw r;
				return r;
			},
		},
	}, clock);
	open.push(h);
	const subscribe = (body: object = {}) => h.call("root", "POST", "/admin/webhooks", { url: HOOK, events: ["task.created", "review.requested", "task.accepted"], ...body });
	return { h, clock, sent, subscribe, tick: () => h.server.enterprise.outbound.tick(), deliveries: async (q = "") => (await h.call("root", "GET", `/admin/deliveries${q}`)).body.deliveries };
}

describe("出站 webhook", () => {
	test("只推订阅之后、所选事件与项目的元数据；签名可由收方独立验证", async () => {
		const { h, sent, subscribe, tick } = await setup();
		createTask(h.app, "alice", "alpha", "订阅之前的");
		const { subscription, secret } = (await subscribe({ projects: ["alpha"] })).body;
		assert.match(secret, /^whsec_/);
		assert.ok(!(await h.call("root", "GET", "/admin/webhooks")).text.includes(secret));
		const task = createTask(h.app, "alice", "alpha", "SECRET-标题");
		createTask(h.app, "carol", "vaultproj", "别的项目");
		createTask(h.app, "mallory", "other", "别的租户", { tenantId: "t2" });
		toReview(h.app, task.id);
		await tick();
		await tick();
		assert.deepEqual(sent.map((s) => JSON.parse(s.body).event), ["task.created", "review.requested"]);
		const [first] = sent;
		assert.equal(first!.url, HOOK);
		assert.deepEqual(JSON.parse(first!.body).task, { id: task.id, project: "alpha", kind: "task", state: "in_review", version: h.app.store.get(HUMAN("alice"), task.id).version });
		assert.ok(!first!.body.includes("SECRET"));
		const { headers } = first!;
		const expected = createHmac("sha256", secret).update(`${headers["x-tna-timestamp"]}.${headers["x-tna-delivery"]}.${first!.body}`).digest("hex");
		assert.equal(headers["x-tna-signature"], `sha256=${expected}`);

		assert.equal((await h.call("root", "POST", `/admin/webhooks/${subscription.id}/disable`)).status, 200);
		createTask(h.app, "alice", "alpha", "停用之后");
		await tick();
		assert.equal(sent.length, 2);
	});

	test("失败按退避重试，用尽进死信；死信可见、可重投；成功后不再发", async () => {
		let healthy = false;
		const { h, clock, sent, subscribe, tick, deliveries } = await setup((n) => (healthy ? 204 : n % 2 ? 500 : Object.assign(new Error("boom"), { code: "ECONNRESET" })));
		await subscribe();
		createTask(h.app, "alice", "alpha", "x");
		await tick();
		await tick();
		assert.equal(sent.length, 1, "没到时间不重试");
		for (const wait of BACKOFF_MS) {
			clock.at += wait - 1;
			const before: number = sent.length;
			await tick();
			assert.equal(sent.length, before);
			clock.at += 1;
			await tick();
			assert.equal(sent.length, before + 1);
		}
		assert.equal(new Set(sent.map((s) => s.headers["x-tna-delivery"])).size, 1, "重试用同一个投递 id，收方可以去重");
		const [dead] = await deliveries("?status=dead");
		assert.deepEqual([dead.attempts, dead.lastResult], [BACKOFF_MS.length + 1, "HTTP 500"]);
		clock.at += 1000 * MIN;
		await tick();
		assert.equal(sent.length, BACKOFF_MS.length + 1);
		assert.equal((await h.call("alice", "POST", `/admin/deliveries/${dead.id}/redeliver`)).status, 403);
		healthy = true;
		assert.equal((await h.call("root", "POST", `/admin/deliveries/${dead.id}/redeliver`)).status, 200);
		await tick();
		assert.deepEqual((await deliveries()).map((d: { status: string }) => d.status), ["delivered"]);
		assert.equal((await h.call("root", "POST", `/admin/deliveries/${dead.id}/redeliver`)).status, 409);
	});

	test("防 SSRF：只收 https、名单里的主机，不带凭据；没配置就建不了", async () => {
		const { subscribe } = await setup();
		for (const url of ["http://hooks.example.com/", "https://evil.example/", "https://hooks.example.com:8443/", "https://hooks.example.com.evil.example/", "https://u:p@hooks.example.com/", "https://hooks.example.com@evil.example/", "https://127.0.0.1/", "file:///etc/passwd", "不是地址"]) {
			assert.equal((await subscribe({ url })).status, 400, url);
		}
		assert.equal((await subscribe({ events: ["memory.erased"] })).status, 400);
		assert.equal((await subscribe({ projects: ["nope"] })).status, 400);
		const bare = await harness();
		open.push(bare);
		assert.equal((await bare.call("root", "POST", "/admin/webhooks", { url: HOOK, events: ["task.created"] })).status, 409);
		assert.equal((await bare.call("alice", "GET", "/admin/webhooks")).status, 403);
	});

	test("内网地址一律不连：各种写法、以及解析结果里混着一个", async () => {
		for (const a of ["127.0.0.1", "10.1.2.3", "172.31.0.1", "192.168.1.1", "169.254.169.254", "100.64.0.1", "0.0.0.0", "::1", "::", "fe80::1", "fd00::1", "::ffff:127.0.0.1", "::ffff:7f00:1", "64:ff9b::a00:1", "2002:7f00:1::", "不是地址"]) assert.equal(isPrivateAddress(a), true, a);
		for (const a of ["93.184.216.34", "172.32.0.1", "2606:4700::1111", "::ffff:8.8.8.8"]) assert.equal(isPrivateAddress(a), false, a);
		const resolving = (addresses: { address: string; family: number }[]) => ((_h: string, _o: unknown, cb: (e: null, a: typeof addresses) => void) => cb(null, addresses)) as unknown as typeof lookup;
		const ask = (addresses: { address: string; family: number }[]) => new Promise((resolve) => guardedLookup(resolving(addresses))("hooks.example.com", {}, (err, address) => resolve((err as { code?: string } | null)?.code ?? address)));
		assert.equal(await ask([{ address: "93.184.216.34", family: 4 }]), "93.184.216.34");
		assert.equal(await ask([{ address: "93.184.216.34", family: 4 }, { address: "10.0.0.1", family: 4 }]), "EPRIVATE");
		assert.equal(await ask([]), "EPRIVATE");
	});
});
