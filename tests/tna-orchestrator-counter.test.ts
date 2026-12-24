/** 反证接进验证流程：有漏洞先退给 agent 一次，补不上的才交给人。 */
import assert from "node:assert/strict";
import { test } from "node:test";
import { alice, harness, type Harness } from "./fixtures/tna-fakes.ts";

const it = (name: string, body: (h: Harness) => Promise<void>, options = {}) => test(name, async () => {
	const h = harness(options);
	await h.app.start();
	try {
		await body(h);
	} finally {
		await h.close();
	}
});
const CODE = "export const free = (n) => {\n\tif (n >= 100) return true;\n\treturn false;\n};";
const counters = (h: Harness, id: string) => h.task(id).evidence.filter((e) => e.kind === "counter");
/** 有没有这一行测试，决定改坏条件会不会被发现 */
const passes = (read: (p: string) => string) => {
	const [code, tests] = [read("src/free.ts"), read("test/free.test.ts")];
	if (tests.startsWith(")]}") || code.startsWith(")]}")) return false;
	if (tests && !code) return false;
	return !tests.includes("边界") || code === CODE;
};
const script = (h: Harness, tests: (run: number) => string) => {
	let n = 0;
	h.executor.script = async (run) => {
		run.write("src/free.ts", CODE);
		run.write("test/free.test.ts", tests(++n));
		return run.complete({ changeGroups: [{ intent: "免运费", summary: "满额免", files: ["src/free.ts", "test/free.test.ts"] }] });
	};
};

it("测试写得松：退回一次让它补，补上了才送审，不额外打扰人", async (h) => {
	script(h, (n) => (n === 1 ? 'test("有")' : 'test("有")\ntest("边界")'));
	h.executor.forkWith(passes);
	const id = await h.run();
	const task = h.task(id);
	assert.equal(task.state, "in_review", task.failure?.reason);
	const [, second] = h.executor.specs;
	assert.equal(h.executor.specs.length, 2);
	assert.match(second!.prompt, /改坏了也没有检查会发现/);
	assert.match(second!.prompt, /src\/free\.ts:2/);
	assert.equal(h.verifications.length, 1, "退回的那一轮不花独立验证的钱");
	const [first, last] = counters(h, id).map((e) => e.counter!);
	assert.ok(first!.missed.length > 0);
	assert.deepEqual([last!.missed, last!.old, last!.fresh, last!.live], [[], "pass", "fail", true]);
	assert.ok(!task.risk!.reasons.some((r) => r.includes("判据涉及的文件")), task.risk!.reasons.join());
	assert.equal(task.risk!.engineVersion, "risk-3");
});

it("补过一轮还有漏洞：不再来回，逐行交给人；人要求修改后重新给一次机会", async (h) => {
	script(h, () => 'test("有")');
	h.executor.forkWith(passes);
	const id = await h.run();
	assert.equal(h.task(id).state, "in_review");
	assert.equal(h.executor.specs.length, 2);
	assert.match(h.task(id).risk!.unverified.join("\n"), /故意改坏也没有检查发现：src\/free\.ts 第 2、3 行/);
	h.app.requestChanges(alice, id, { expectedVersion: h.task(id).version, summary: "再改改" });
	await h.idle();
	assert.equal(h.executor.specs.length, 4);
});

it("副本起不来、关掉反证、检查没过：都不影响原来的流程，风险照旧从严", async (h) => {
	script(h, () => 'test("有")');
	h.executor.fork = async () => { throw new Error("盘满了"); };
	const id = await h.run();
	assert.equal(h.task(id).state, "in_review");
	assert.match(counters(h, id)[0]!.counter!.skipped!, /盘满了/);
	assert.match(h.task(id).risk!.reasons.join(), /改动了判据涉及的文件/);
	assert.equal(h.executor.specs.length, 1);
});

it("counterMs 为 0 时不开副本", async (h) => {
	script(h, () => 'test("有")');
	h.executor.fork = () => assert.fail("不该开副本");
	const id = await h.run();
	assert.equal(h.task(id).state, "in_review");
	assert.deepEqual(counters(h, id), []);
}, { counterMs: 0 });

it("执行过的仓库脚本：从工作区副本里读出来按内容判", async (h) => {
	h.executor.script = async (run) => {
		run.write("scripts/sync.sh", "aws s3 rm s3://prod-assets --recursive\n");
		run.hooks.onCommand("bash scripts/sync.sh");
		return run.complete({});
	};
	h.executor.forkWith(() => true);
	const id = await h.run();
	const risk = h.task(id).risk!;
	assert.equal(risk.level, "R3");
	assert.match(risk.reasons.join("\n"), /执行了不可逆命令：scripts\/sync\.sh：/);
});
