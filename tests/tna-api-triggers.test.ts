import assert from "node:assert/strict";
import { createHmac } from "node:crypto";
import { after, before, describe, test } from "node:test";
import { latestSlot, type ScheduleTrigger } from "../src/tna/api/hooks.ts";
import { createTnaServer } from "../src/tna/api/server.ts";
import { DEMO, harness, type Harness, HUMAN, TENANTS } from "./tna-api-fixture.test.ts";
import { TnaError } from "../src/tna/db.ts";
import { as, harness as realHarness, tenants as realTenants } from "./fixtures/tna-fakes.ts";

const SECRET = "hook-secret-0123456789";
const NOW = Date.UTC(2026, 5, 1, 12, 0, 0);

describe("Webhook", () => {
	let h: Harness;
	before(async () => {
		h = await harness({ hooks: { ci: { secret: SECRET, tenantId: "t1", project: "alpha" }, other: { secret: `${SECRET}-other`, tenantId: "t1", project: "alpha" } } }, { now: () => NOW });
	});
	after(async () => { await h?.close(); });

	interface Opts { source?: string; secret?: string; ts?: number; delivery?: string; sent?: Partial<{ body: string; ts: string; delivery: string; signature: string; type: string }> }
	const post = async (body: string, o: Opts = {}) => {
		const ts = String(o.ts ?? NOW);
		const delivery = o.delivery ?? "d1";
		const signature = `sha256=${createHmac("sha256", o.secret ?? SECRET).update(`${ts}.${delivery}.${body}`).digest("hex")}`;
		const res = await fetch(`${h.base}/hooks/${o.source ?? "ci"}`, {
			method: "POST", body: o.sent?.body ?? body,
			headers: {
				"content-type": o.sent?.type ?? "application/json", "x-tna-timestamp": o.sent?.ts ?? ts,
				"x-tna-delivery": o.sent?.delivery ?? delivery, "x-tna-signature": o.sent?.signature ?? signature,
			},
		});
		return { status: res.status, body: (await res.json()) as any };
	};

	test("签名正确则建任务；重复投递返回同一任务；项目只来自配置", async () => {
		const body = JSON.stringify({ title: "构建失败", body: "日志", url: "https://ci.example/1" });
		const first = await post(body);
		assert.equal(first.status, 202);
		const again = await post(body);
		assert.deepEqual(again, first);
		const task = h.app.store.get(HUMAN("alice"), first.body.taskId);
		assert.deepEqual([task.project, task.state], ["alpha", "draft"]);
		assert.deepEqual(h.calls[0]!.args[0], { source: "ci", deliveryId: "d1", project: "alpha", title: "构建失败", body: "日志", url: "https://ci.example/1" });
		assert.equal(h.app.store.list(HUMAN("alice")).length, 1);
	});

	test("未知来源、错密钥、篡改、过期，响应完全一样且不建任务", async () => {
		const body = JSON.stringify({ title: "t" });
		h.calls.length = 0;
		const rejected = [
			await post(body, { source: "nope" }), await post(body, { secret: "wrong-secret-0123456789" }), await post(body, { source: "other" }),
			await post(body, { sent: { body: JSON.stringify({ title: "改" }) } }), await post(body, { sent: { delivery: "d2" } }),
			await post(body, { sent: { ts: String(NOW + 1) } }), await post(body, { sent: { signature: "" } }), await post(body, { sent: { signature: "sha256=00" } }),
			await post(body, { ts: NOW - 5 * 60_000 - 1 }), await post(body, { ts: NOW + 5 * 60_000 + 1 }), await post(body, { delivery: "a.b" }), await post(body, { delivery: "" }),
		];
		for (const r of rejected) assert.deepEqual(r, { status: 401, body: { error: { code: "unauthenticated", message: "签名校验失败" } } });
		assert.equal(h.calls.length, 0);
		assert.equal((await post(body, { ts: NOW - 5 * 60_000, delivery: "edge" })).status, 202);
	});

	test("请求体仍按严格格式校验", async () => {
		let n = 0;
		const bad = (body: string) => post(body, { delivery: `bad-${n++}` });
		for (const body of ["{}", '{"title":""}', '{"title":"t","project":"vaultproj"}', '{"title":"t","tenantId":"t2"}', '{"title":"t","url":"javascript:alert(1)"}', "nope"]) {
			assert.equal((await bad(body)).status, 400, body);
		}
		assert.equal((await post('{"title":"t"}', { sent: { type: "text/plain" } })).status, 415);
		assert.equal((await post(`{"title":"${"a".repeat(300 * 1024)}"}`)).status, 413);
		assert.equal((await fetch(`${h.base}/hooks/ci`)).status, 405);
	});

	test("弱密钥与非法来源名拒绝启动", () => {
		const make = (hooks: Record<string, { secret: string; tenantId: string; project: string }>) => () =>
			createTnaServer({ app: h.app, db: h.db, auth: DEMO, tenants: TENANTS, webRoot: h.webRoot, hooks });
		assert.throws(make({ ci: { secret: "short", tenantId: "t1", project: "alpha" } }));
		assert.throws(make({ "a:b": { secret: SECRET, tenantId: "t1", project: "alpha" } }));
	});
});

describe("定时触发", () => {
	const every: ScheduleTrigger = { id: "triage", tenantId: "t1", project: "alpha", title: "分拣", everyMinutes: 60 };

	test("时刻计算：固定间隔、时区每日、夏令时", () => {
		assert.equal(latestSlot(every, NOW + 59 * 60_000), NOW);
		const daily = (timeZone: string, at: string): ScheduleTrigger => ({ id: "d", tenantId: "t1", project: "alpha", title: "d", daily: at, timeZone });
		assert.equal(latestSlot(daily("Asia/Shanghai", "09:30"), NOW), Date.UTC(2026, 5, 1, 1, 30));
		assert.equal(latestSlot(daily("Asia/Shanghai", "21:00"), NOW), Date.UTC(2026, 4, 31, 13, 0));
		assert.equal(latestSlot(daily("America/New_York", "09:00"), Date.UTC(2026, 2, 8, 20)), Date.UTC(2026, 2, 8, 13));
		assert.equal(latestSlot(daily("America/New_York", "09:00"), Date.UTC(2026, 2, 7, 20)), Date.UTC(2026, 2, 7, 14));
		// 秋季回拨日 01:30 出现两次，只对应一个时刻
		const fall = daily("America/New_York", "01:30");
		assert.equal(latestSlot(fall, Date.UTC(2026, 10, 1, 5, 45)), latestSlot(fall, Date.UTC(2026, 10, 1, 7, 0)));
	});

	test("重启后最多补一次，且不重复触发", async () => {
		let now = NOW + 60_000;
		const clock = { now: () => now };
		const h = await harness({ schedules: [every] }, clock);
		try {
			const fired = () => h.calls.filter((c) => c.name === "trigger").map((c) => (c.args[0] as { deliveryId: string }).deliveryId);
			await h.server.runSchedules();
			assert.deepEqual(fired(), [], "首次登记不补发历史时刻");
			now += 3_600_000;
			await Promise.all([h.server.runSchedules(), h.server.runSchedules()]);
			await h.server.runSchedules();
			assert.deepEqual(fired(), [`schedule.triage:${NOW + 3_600_000}`]);

			// 同一个库上的新实例 = 重启；停机跨过了 5 个时刻
			now += 5 * 3_600_000;
			const restarted = createTnaServer({ app: h.app, db: h.db, auth: DEMO, tenants: TENANTS, webRoot: h.webRoot, schedules: [every] });
			await restarted.runSchedules();
			await restarted.runSchedules();
			await restarted.close();
			assert.deepEqual(fired().slice(1), [`schedule.triage:${NOW + 6 * 3_600_000}`]);

			// 投递失败不记水位，下次重试同一个 deliveryId
			now += 3_600_000;
			const original = h.app.trigger;
			h.app.trigger = async () => { throw new Error("down"); };
			await h.server.runSchedules();
			h.app.trigger = original;
			await h.server.runSchedules();
			assert.deepEqual(fired().slice(2), [`schedule.triage:${NOW + 7 * 3_600_000}`]);
			assert.ok(h.logs.some((l) => l.includes("triage")));
		} finally {
			await h.close();
		}
	});

	test("配置错误拒绝启动", async () => {
		const h = await harness();
		try {
			for (const bad of [
				{ ...every, everyMinutes: 0 }, { ...every, daily: "09:00", timeZone: "UTC" }, { ...every, everyMinutes: undefined },
				{ ...every, everyMinutes: undefined, daily: "25:00", timeZone: "UTC" }, { ...every, everyMinutes: undefined, daily: "09:00", timeZone: "Mars/Base" },
			] as ScheduleTrigger[]) {
				assert.throws(() => createTnaServer({ app: h.app, db: h.db, auth: DEMO, tenants: TENANTS, webRoot: h.webRoot, schedules: [bad] }), JSON.stringify(bad));
			}
			assert.throws(() => createTnaServer({ app: h.app, db: h.db, auth: DEMO, tenants: TENANTS, webRoot: h.webRoot, schedules: [every, every] }));
		} finally {
			await h.close();
		}
	});
});

describe("触发器接真实编排器", () => {
	/** 真实 TnaApp：替身不做来源与长度校验，只有这里能发现接口层与编排器对不上 */
	async function real(options: { hooks?: Parameters<typeof createTnaServer>[0]["hooks"]; schedules?: ScheduleTrigger[] }) {
		const h = realHarness();
		const logs: string[] = [];
		const server = createTnaServer({ app: h.app, db: h.db, auth: DEMO, tenants: realTenants, webRoot: ".", log: (l) => logs.push(l), ...options });
		await server.listen();
		return { h, server, logs, base: `http://127.0.0.1:${server.port}`, async close() { await server.close(); await h.close(); } };
	}

	test("定时触发真的建出任务；最长的 id、标题和正文也放得下", async () => {
		const schedule: ScheduleTrigger = { id: "s".repeat(64), tenantId: "t1", project: "web", title: "题".repeat(500), body: "文".repeat(16 * 1024), everyMinutes: 1 };
		const w = await real({ schedules: [schedule] });
		try {
			await w.server.runSchedules();
			w.h.clock.at += 3 * 60_000;
			await w.server.runSchedules();
			await w.h.idle();
			assert.deepEqual(w.logs, []);
			assert.equal(w.h.app.store.list(as("alice")).length, 1);

			w.h.app.trigger = async () => { throw new TnaError("invalid_input", "不该进日志的内容"); };
			w.h.clock.at += 60_000;
			await w.server.runSchedules();
			assert.match(w.logs.join("\n"), /失败 invalid_input$/);
		} finally {
			await w.close();
		}
	});

	test("接口层与编排器的正文上限一致", async () => {
		const w = await real({ hooks: { ci: { secret: SECRET, tenantId: "t1", project: "web" } } });
		try {
			const hook = async (delivery: string, payload: object) => {
				const body = JSON.stringify(payload);
				const ts = String(w.h.clock.at);
				const signature = `sha256=${createHmac("sha256", SECRET).update(`${ts}.${delivery}.${body}`).digest("hex")}`;
				const res = await fetch(`${w.base}/hooks/ci`, { method: "POST", body, headers: { "content-type": "application/json", "x-tna-timestamp": ts, "x-tna-delivery": delivery, "x-tna-signature": signature } });
				return { status: res.status, body: (await res.json()) as any };
			};
			assert.equal((await hook("max", { title: "t", body: "a".repeat(16 * 1024), url: `https://x.example/${"a".repeat(1900)}` })).status, 202);
			const over = await hook("over", { title: "t", body: "a".repeat(16 * 1024 + 1) });
			assert.deepEqual([over.status, over.body.error.message], [400, "body 最长 16384 个字符"]);
			assert.match((await hook("url", { title: "t", url: `https://x.example/${"a".repeat(2000)}` })).body.error.message, /url 最长 2000/);
			const message = await fetch(`${w.base}/api/v1/messages`, {
				method: "POST", headers: { authorization: `Bearer ${DEMO.mode === "demo" ? DEMO.token : ""}`, "x-actor": "alice", "content-type": "application/json" },
				body: JSON.stringify({ text: "修".repeat(16 * 1024 + 1), project: "web" }),
			});
			assert.match(((await message.json()) as any).error.message, /text 最长 16384/);
		} finally {
			await w.close();
		}
	});
});
