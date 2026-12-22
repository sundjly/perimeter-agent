import assert from "node:assert/strict";
import { describe, test } from "node:test";
import { type FocusPrefs, focusState, FocusStore, localDay } from "../src/tna/review/focus.ts";
import { as, harness } from "./fixtures/tna-fakes.ts";

const at = (text: string) => Date.parse(text);
const calm = (since: number) => ({ digestible: true, blocking: 0, since });

describe("免打扰与摘要时间", () => {
	test("跨零点的安静时段按本人时区算；R3 与挡着别人的事照常打断", () => {
		const prefs: FocusPrefs = { quiet: { from: "22:00", to: "08:00" }, digestAt: [], timeZone: "Asia/Shanghai" };
		const night = focusState(prefs, at("2026-03-01T23:30:00+08:00"));
		assert.equal(night.quietUntil, at("2026-03-02T08:00:00+08:00"));
		assert.equal(night.hold(calm(0)), true);
		assert.equal(night.hold({ ...calm(0), digestible: false }), false);
		assert.equal(night.hold({ ...calm(0), blocking: 1 }), false);
		assert.equal(focusState(prefs, at("2026-03-02T07:59:59+08:00")).quietUntil, at("2026-03-02T08:00:00+08:00"));
		assert.equal(focusState(prefs, at("2026-03-02T08:00:00+08:00")).quietUntil, undefined);
	});
	test("设了摘要时间：新来的不急的事攒到下一个时刻，之前的已经放出", () => {
		const prefs: FocusPrefs = { digestAt: ["09:00", "17:00"], timeZone: "UTC" };
		const noon = focusState(prefs, at("2026-03-01T12:00:00Z"));
		assert.equal(noon.nextDigestAt, at("2026-03-01T17:00:00Z"));
		assert.deepEqual([noon.hold(calm(at("2026-03-01T08:00:00Z"))), noon.hold(calm(at("2026-03-01T10:00:00Z")))], [false, true]);
		assert.equal(focusState(prefs, at("2026-03-01T17:00:00Z")).hold(calm(at("2026-03-01T10:00:00Z"))), false);
	});
	test("夏令时切换当天也不会算错；本地日界线", () => {
		const prefs: FocusPrefs = { quiet: { from: "01:30", to: "03:30" }, digestAt: [], timeZone: "America/New_York" };
		assert.equal(focusState(prefs, at("2026-03-08T03:15:00-04:00")).quietUntil, at("2026-03-08T03:30:00-04:00"));
		assert.equal(localDay("Asia/Shanghai", at("2026-03-02T00:10:00+08:00")) - localDay("Asia/Shanghai", at("2026-03-01T23:50:00+08:00")), 1);
	});
});

describe("收件箱遵守个人设置", () => {
	test("安静时段里可以等的进摘要，时段一过就回来；上限按个人的算；归属提问上限可配", async () => {
		const h = harness({ interruptLimit: 10, askLimit: 1 });
		try {
			await h.app.start();
			h.clock.at = at("2026-03-01T12:00:00Z");
			const id = await h.run("甲");
			const id2 = await h.run("乙");
			const ids = (list: { taskId: string }[]) => list.map((i) => i.taskId).sort();
			assert.deepEqual(ids(h.app.inbox(as("alice")).items), [id, id2].sort());
			const store = h.app.focus;
			store.set("t1", "alice", { quiet: { from: "11:00", to: "13:00" }, digestAt: [], timeZone: "UTC" }, 10);
			const quiet = h.app.inbox(as("alice"));
			assert.deepEqual([quiet.items, ids(quiet.digest), quiet.quietUntil], [[], [id, id2].sort(), at("2026-03-01T13:00:00Z")]);
			assert.equal(store.mayNotify("t1", "alice", quiet.digest[0]!, h.clock.now()), false);
			h.clock.at = at("2026-03-01T13:00:00Z");
			assert.equal(h.app.inbox(as("alice")).items.length, 2);
			// 两次确认契约已经用掉 2 次额度，只剩 1 次
			store.set("t1", "alice", { dailyLimit: 3, digestAt: [], timeZone: "UTC" }, 10);
			const limited = h.app.inbox(as("alice"));
			assert.deepEqual([limited.interruptLimit, limited.digest.length], [3, 1]);

			// 只有还能问的时候才问；用完就按新任务处理
			const left: number[] = [];
			h.route = async (_text, _actor, tasks, _projects, confirmationsLeft) => {
				left.push(confirmationsLeft);
				return confirmationsLeft > 0 ? { action: "ask", options: [{ taskId: tasks[0]!.id, title: "t", confidence: 0.5, reason: "像" }], reason: "拿不准" } : { action: "new", reason: "新任务" };
			};
			assert.equal((await h.app.postMessage(as("alice"), { text: "那个事再改改" })).action, "ask");
			await assert.rejects(h.app.postMessage(as("alice"), { text: "再来一件" }), /指明项目/);
			assert.deepEqual([left[0], left.at(-1)], [1, 0]);
		} finally {
			await h.close();
		}
	});
	test("管理员后来调低上限，以更低的为准", () => {
		const h = harness();
		try {
			const store: FocusStore = h.app.focus;
			store.set("t1", "alice", { dailyLimit: 8, digestAt: [], timeZone: "UTC" }, 10);
			assert.deepEqual([store.limitOf("t1", "alice", 10), store.limitOf("t1", "alice", 5), store.limitOf("t1", "bob", 5)], [8, 5, 5]);
		} finally {
			void h.close();
		}
	});
});

describe("需求规模必须由人选", () => {
	test("没选规模确认不了；选了才行；零散任务不要求", async () => {
		const h = harness();
		try {
			const id = await h.delegate("新登录页", { kind: "requirement" });
			assert.throws(() => h.confirm(id, { size: undefined }), /规模/);
			assert.equal(h.task(id).state, "clarifying");
			assert.equal(h.confirm(id, { size: "L" }).size, "L");
			h.confirm(await h.delegate("零散的活"));
		} finally {
			await h.close();
		}
	});
});
