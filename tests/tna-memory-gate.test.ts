import assert from "node:assert/strict";
import { test } from "node:test";
import type { Actor, Ctx } from "../src/tna/types.ts";
import { TnaError } from "../src/tna/db.ts";
import { gateWrite, MAX_CONTENT_BYTES, MAX_SUMMARY_BYTES, type MemoryAuthority, type MemoryInput } from "../src/tna/memory/gate.ts";

const authority: MemoryAuthority = {
	isProjectOwner: (_t, p, a) => p === "web" && a === "olivia",
	isAdmin: (_t, a) => a === "root",
	canActOnTask: (_t, _task, a) => a === "olivia",
};
const human = (id: string): Actor => ({ kind: "human", id });
const agent: Actor = { kind: "agent", id: "agent:m1" };
const ctx = (actor: Actor): Ctx => ({ tenantId: "t1", actor });
const gate = (actor: Actor, over: Partial<MemoryInput> = {}) => gateWrite({
	namespace: "project:web", layer: "project", content: "使用 pnpm 管理依赖",
	source: { kind: "human_stated", ref: "task:1#2" }, ...over,
}, { ctx: ctx(actor), authority });
const rejected = (fn: () => unknown) => assert.throws(fn, (e: unknown) => e instanceof TnaError && e.code === "gate_rejected");

test("规则1：来源 ref 必须非空", () => {
	for (const ref of ["", "   ", "\u200b\u200b"]) rejected(() => gate(human("olivia"), { source: { kind: "human_stated", ref } }));
});

test("规则2：任一文本字段含凭据即拒绝，零宽字符拆分不能绕过，错误信息不回显", () => {
	const secret = `ghp_${"a1B2".repeat(10)}`;
	const split = `${secret.slice(0, 10)}\u200b${secret.slice(10)}`;
	for (const over of [
		{ content: `token 是 ${secret}` }, { content: split }, { summary: secret }, { subject: secret }, { tags: [secret] },
		{ source: { kind: "human_stated" as const, ref: "task:1", quote: secret } }, { source: { kind: "human_stated" as const, ref: secret } },
	]) {
		assert.throws(() => gate(human("olivia"), over), (e: unknown) => e instanceof TnaError && e.code === "gate_rejected" && !e.message.includes(secret.slice(0, 8)));
	}
});

test("规则3：层级与命名空间必须匹配", () => {
	rejected(() => gate(human("olivia"), { layer: "org" }));
	rejected(() => gate(human("olivia"), { namespace: "project:" }));
	rejected(() => gate(human("olivia"), { namespace: "org", layer: "user" }));
	rejected(() => gate(human("olivia"), { layer: "__proto__" as never }));
});

test("规则4：external 恒为 data，且不得进入 user、org、procedural", () => {
	const source = { kind: "external" as const, ref: "url:x" };
	for (const [layer, namespace] of [["user", "user:olivia"], ["org", "org"], ["procedural", "procedural:web"]] as const) {
		rejected(() => gate(human("olivia"), { layer, namespace, source }));
	}
	const project = gate(human("olivia"), { source, trust: "instruction" });
	assert.equal(project.verdict, "proposed");
	assert.equal(project.normalized.trust, "data");
	const local = gate(human("olivia"), { layer: "task", namespace: "task:1", source });
	assert.deepEqual([local.verdict, local.normalized.trust], ["active", "data"]);
});

test("规则5：agent_inferred 在长期层只能是低置信提议", () => {
	const source = { kind: "agent_inferred" as const, ref: "task:1" };
	for (const [layer, namespace] of [["project", "project:web"], ["user", "user:olivia"], ["org", "org"], ["procedural", "procedural:web"]] as const) {
		const r = gate(human("olivia"), { layer, namespace, source });
		assert.deepEqual([r.verdict, r.normalized.confidence, r.normalized.trust], ["proposed", "low", "data"], layer);
	}
	assert.equal(gate(agent, { layer: "working", namespace: "working:r1", source }).verdict, "active");
});

test("规则6：project 由负责人、user 由本人、org 由管理员生效，其余人只能提议", () => {
	const cases = [
		["project", "project:web", "olivia", "bob"], ["procedural", "procedural:web", "olivia", "bob"],
		["user", "user:bob", "bob", "olivia"], ["org", "org", "root", "olivia"],
	] as const;
	for (const [layer, namespace, owner, other] of cases) {
		assert.equal(gate(human(owner), { layer, namespace }).verdict, "active", layer);
		assert.equal(gate(human(other), { layer, namespace }).verdict, "proposed", layer);
	}
});

test("非人类声明 human_stated：缺人类作者或原话即拒绝，齐全也只能提议且为 data", () => {
	for (const actor of [agent, { kind: "system", id: "sys" } as Actor, { kind: "policy", id: "p1" } as Actor]) {
		rejected(() => gate(actor));
		rejected(() => gate(actor, { source: { kind: "human_stated", ref: "task:1", author: "olivia" } }));
		rejected(() => gate(actor, { source: { kind: "human_stated", ref: "task:1", quote: "用 pnpm" } }));
		rejected(() => gate(actor, { source: { kind: "human_stated", ref: "task:1", author: actor.id, quote: "用 pnpm" } }));
		for (const layer of ["project", "task"] as const) {
			const r = gate(actor, { layer, namespace: `${layer}:web`, source: { kind: "human_stated", ref: "task:1", author: "olivia", quote: "用 pnpm" } });
			assert.deepEqual([r.verdict, r.normalized.trust], ["proposed", "data"]);
		}
	}
});

test("文档来源在长期层待确认，未确认前是 data", () => {
	const r = gate(human("olivia"), { source: { kind: "document", ref: "doc:README.md@abc" } });
	assert.deepEqual([r.verdict, r.normalized.trust], ["proposed", "data"]);
});

test("长度上限与不可见字符清洗", () => {
	rejected(() => gate(human("olivia"), { content: "a".repeat(MAX_CONTENT_BYTES + 1) }));
	rejected(() => gate(human("olivia"), { summary: "汉".repeat(Math.floor(MAX_SUMMARY_BYTES / 3) + 1) }));
	rejected(() => gate(human("olivia"), { content: "\u200b\u202e" }));
	assert.equal(gate(human("olivia"), { content: "a".repeat(MAX_CONTENT_BYTES) }).normalized.content.length, MAX_CONTENT_BYTES);
	const r = gate(human("olivia"), { content: "a\u0000b\u200bc\u202ed\u2066e\u{e0041}f\r\ng\th", tags: ["x\u200by", "xy"] });
	assert.equal(r.normalized.content, "abcdef\ng\th");
	assert.deepEqual(r.normalized.tags, ["xy"]);
});
