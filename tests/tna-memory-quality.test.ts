/** 写入门控补强与记忆质量：没有主题键的矛盾（M-8）、重复解释与纠正后复发（M-3）、治理与审阅沉淀 */
import assert from "node:assert/strict";
import { test } from "node:test";
import { TnaError } from "../src/tna/db.ts";
import type { MemoryInput } from "../src/tna/memory/gate.ts";
import { recurrenceRate, repeatedExplanations, restatedIn } from "../src/tna/memory/quality.ts";
import { alice, as, type Harness, harness } from "./fixtures/tna-fakes.ts";

const olivia = as("olivia");
const root = as("root");
const code = (c: string) => (err: unknown) => err instanceof TnaError && err.code === c;
const said = (content: string, over: Partial<MemoryInput> = {}): MemoryInput => ({ namespace: "project:web", layer: "project", content, source: { kind: "human_stated", ref: "t", author: "olivia" }, ...over });
const DAY = 86_400_000;

async function withApp(run: (h: Harness) => Promise<void>) {
	const h = harness();
	try {
		await h.app.start();
		await run(h);
	} finally {
		await h.close();
	}
}
const conflicts = (h: Harness, who = olivia) => h.app.memory.notices(who).filter((n) => n.kind === "possible_conflict");

test("没有主题键的两条说法相反：两条都留着、通知人选，不自动取代", async () => {
	await withApp(async (h) => {
		const a = h.app.writeMemory(olivia, said("提交代码前必须运行完整的端到端测试")).memory;
		const b = h.app.writeMemory(olivia, said("提交代码前不必运行完整的端到端测试")).memory;
		assert.deepEqual([h.app.memory.get(olivia, a.id).status, h.app.memory.get(olivia, b.id).status], ["active", "active"]);
		const [notice] = conflicts(h);
		assert.deepEqual([notice!.memoryId, notice!.otherId], [b.id, a.id]);
		assert.throws(() => h.app.learning.resolveConflict(alice, notice!.id, "new"), code("not_found"), "不是给他的通知");

		h.app.learning.resolveConflict(olivia, notice!.id, "new");
		const old = h.app.memory.get(olivia, a.id);
		assert.deepEqual([old.status, old.supersededBy], ["stale", b.id]);
		assert.equal(conflicts(h).length, 0);
	});
});

test("只有数值不同也算矛盾；说两条都对就不再提；讲不同事情的不误报", async () => {
	await withApp(async (h) => {
		h.app.writeMemory(olivia, said("订单接口的超时时间设置为 3 秒"));
		h.app.writeMemory(olivia, said("订单接口的超时时间设置为 30 秒"));
		const [notice] = conflicts(h);
		assert.ok(notice);
		h.app.learning.resolveConflict(olivia, notice.id, "both");
		assert.equal(conflicts(h).length, 0);
		assert.equal(h.app.memory.list(olivia, { namespace: "project:web", status: "active" }).length, 2);

		h.app.writeMemory(olivia, said("前端样式不要写内联"));
		h.app.writeMemory(olivia, said("数据库迁移必须可重复执行"));
		assert.equal(conflicts(h).length, 0);
	});
});

test("普通成员提议了矛盾的说法：负责人收到通知，但成员自己选不了", async () => {
	await withApp(async (h) => {
		const kept = h.app.writeMemory(olivia, said("提交代码前必须运行完整的端到端测试")).memory;
		h.app.memory.propose(alice, said("提交代码前不必运行完整的端到端测试", { source: { kind: "human_stated", ref: "t", author: "alice" } }));
		const [mine] = conflicts(h, alice);
		if (mine) assert.throws(() => h.app.learning.resolveConflict(alice, mine.id, "new"), code("forbidden"));
		const [notice] = conflicts(h);
		h.app.learning.resolveConflict(olivia, notice!.id, "old");
		assert.equal(h.app.memory.get(olivia, kept.id).status, "active");
	});
});

test("重复解释：人在委派里又说了一遍已入库的话才计数；刚教会的那句、别人项目的不算", async () => {
	await withApp(async (h) => {
		h.app.writeMemory(olivia, said("金额一律用整数分存储"));
		h.clock.at += 1000;
		const count = () => repeatedExplanations(h.db, "t1", 0, h.clock.at);
		await h.delegate("修复对账误差");
		assert.equal(count().count, 0);
		await h.delegate("修复导出金额。注意金额一律用整数分存储。");
		assert.deepEqual(count(), { count: 1, memories: 1, people: 1 });
		await h.delegate("修复汇总：金额一律用整数分存储", { project: "secret", actor: "mallory" });
		assert.equal(count().count, 1);
		// 重发同一条消息（同一幂等键）不重复计
		const send = () => h.app.postMessage(as("bob", "t1", "k1"), { text: "再修一处，金额一律用整数分存储", project: "web" });
		await send();
		await send();
		assert.deepEqual([count().count, count().people], [2, 2]);
		assert.equal(repeatedExplanations(h.db, "t2", 0, h.clock.at).count, 0);
		assert.equal(repeatedExplanations(h.db, "t1", 0, h.clock.at - 1).count, 0, "只数时间段内的");
	});
});

test("审阅意见里重说一遍也计数", async () => {
	await withApp(async (h) => {
		h.app.writeMemory(olivia, said("金额一律用整数分存储"));
		h.clock.at += 1000;
		const id = await h.run();
		h.app.requestChanges(alice, id, { expectedVersion: h.task(id).version, summary: "金额一律用整数分存储，这里又用了浮点" });
		await h.idle();
		assert.equal(repeatedExplanations(h.db, "t1", 0, h.clock.at).count, 1);
	});
});

test("复发率：纠正之后又被纠正或又得说一遍的占比；没有纠正时是空值", async () => {
	await withApp(async (h) => {
		const rate = () => recurrenceRate(h.db, "t1", 0, h.clock.at);
		assert.deepEqual(rate(), { corrected: 0, recurred: 0, rate: null });
		const a = h.app.writeMemory(olivia, said("缓存默认保留一小时")).memory;
		const b = h.app.writeMemory(olivia, said("日志按天切分归档")).memory;
		const a2 = h.app.correctMemory(olivia, a.id, "缓存默认保留十分钟").memory;
		h.app.correctMemory(olivia, b.id, "日志按小时切分归档");
		assert.deepEqual(rate(), { corrected: 2, recurred: 0, rate: 0 });
		h.clock.at += DAY;
		h.app.correctMemory(olivia, a2.id, "缓存默认保留五分钟");
		assert.deepEqual(rate(), { corrected: 2, recurred: 1, rate: 0.5 });
		h.clock.at += DAY;
		await h.delegate("修复归档：日志按小时切分归档");
		assert.equal(rate().recurred, 2);
	});
});

test("restatedIn：说到同一个词不算，整句意思都在才算", () => {
	const e = [{ id: "m", content: "金额一律用整数分存储" }];
	assert.deepEqual(restatedIn("修一下金额显示", e), []);
	assert.deepEqual(restatedIn("记住：金额一律用整数分存储！", e), ["m"]);
	assert.deepEqual(restatedIn("", e), []);
});

test("组织记忆治理：管理员新增、限定可见范围、敏感标签与有效期；到期不再装载", async () => {
	await withApp(async (h) => {
		const org = (content: string, over: Partial<MemoryInput> = {}): MemoryInput => ({ namespace: "org", layer: "org", content, source: { kind: "human_stated", ref: "t", author: "root" }, ...over });
		assert.equal(h.app.writeMemory(alice, { ...org("所有登录改动要通知安全组"), source: { kind: "human_stated", ref: "t", author: "alice" } }).memory.status, "proposed", "普通人写组织记忆只是提议");
		const m = h.app.writeMemory(root, org("登录改动上线前要通知安全值班", { expiresAt: h.clock.at + DAY })).memory;
		assert.equal(m.status, "active");
		const loaded = async (text: string) => {
			const id = await h.run(text);
			return h.app.memory.manifest(alice, h.task(id).manifests[0]!).items.some((i) => i.memoryId === m.id);
		};
		assert.equal(await loaded("登录改动一"), true);
		h.clock.at += 2 * DAY;
		assert.equal(await loaded("登录改动二"), false, "过了有效期");
		assert.throws(() => h.app.memory.amend(alice, m.id, { expiresAt: null }), code("forbidden"));
		h.app.memory.amend(root, m.id, { expiresAt: null });
		assert.equal(await loaded("登录改动三"), true);

		assert.throws(() => h.app.memory.amend(root, m.id, { tags: ["敏感"] }), code("gate_rejected"), "敏感的必须限定可见的人");
		h.app.memory.amend(root, m.id, { tags: ["敏感"], visibleTo: ["root", "olivia"] });
		assert.equal(await loaded("登录改动四"), false, "委派人看不见的不装");
		assert.throws(() => h.app.memory.get(alice, m.id), code("not_found"));
	});
});

test("清理队列：看过决定留着的一段时间内不再列出", async () => {
	await withApp(async (h) => {
		const m = h.app.writeMemory(olivia, said("老约定：接口返回驼峰字段")).memory;
		h.clock.at += 400 * DAY;
		assert.ok(h.app.memory.reviewQueue(olivia, "web").some((i) => i.entry.id === m.id));
		const out = h.app.learning.batch(olivia, [{ id: m.id, action: "keep" }]);
		assert.deepEqual(out.done, [m.id]);
		assert.equal(h.app.memory.reviewQueue(olivia, "web").length, 0);
	});
});

test("审阅意见一键记成项目记忆：负责人直接生效，别人成为提议，来源留着原话", async () => {
	await withApp(async (h) => {
		const id = await h.run();
		const { commentId } = h.app.comment(alice, id, { text: "错误码要用统一的枚举" });
		const { learning } = h.app;
		const mine = learning.rememberComment(alice, id, commentId);
		assert.equal(mine.memory.status, "proposed");
		const kept = learning.rememberComment(olivia, id, commentId, "接口错误码一律取自 ErrorCode 枚举");
		assert.equal(kept.memory.status, "active");
		assert.deepEqual([kept.memory.source.author, kept.memory.source.quote, kept.memory.source.ref], ["alice", "错误码要用统一的枚举", `review:${id}#${commentId}`]);
		assert.throws(() => learning.rememberComment(as("mallory"), id, commentId), code("not_found"));
		assert.throws(() => learning.rememberComment(olivia, id, "cmt_没有"), code("not_found"));
	});
});

test("归因为缺上下文的返工：系统提议记成约定，负责人确认（可改措辞）才生效", async () => {
	await withApp(async (h) => {
		const id = await h.run();
		const change = (summary: string, cause?: "context_missing" | "taste") => {
			h.app.requestChanges(alice, id, { expectedVersion: h.task(id).version, summary, ...(cause ? { cause } : {}) });
			return h.idle();
		};
		const open = () => h.app.autonomy.listProposals(olivia, "open").filter((p) => p.kind === "memory");
		await change("配色再淡一点", "taste");
		assert.equal(open().length, 0);
		await change("我们的时间一律存 UTC，展示时再转时区", "context_missing");
		const [p] = open();
		assert.ok(p);
		assert.ok(h.app.inbox(olivia).items.some((i) => i.id === `proposal:${p.id}`));
		assert.equal(h.app.memory.list(olivia, { namespace: "project:web" }).length, 0, "确认前不入库");
		await change("我们的时间一律存 UTC，展示时再转时区", "context_missing");
		assert.equal(open().length, 1, "同一句话不重复提议");
		assert.throws(() => h.app.resolveProposal(alice, p.id, true), code("forbidden"));
		assert.throws(() => h.app.resolveProposal(root, p.id, true), code("forbidden"), "管理员不是项目负责人，不能替他确认项目记忆");
		h.app.resolveProposal(olivia, p.id, true, "时间一律以 UTC 存储，只在展示时转时区");
		const [m] = h.app.memory.list(olivia, { namespace: "project:web", status: "active" });
		assert.deepEqual([m!.content, m!.source.author, m!.confirmedBy], ["时间一律以 UTC 存储，只在展示时转时区", "alice", "olivia"]);
		assert.equal(open().length, 0);
	});
});
