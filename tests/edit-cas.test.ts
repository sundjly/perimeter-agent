import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { mkdirSync, mkdtempSync, readFileSync, readdirSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import { BACKGROUND_CONTEXT } from "@earendil-works/chord/context";
import { ABSENT, EditCas, casEnv } from "../src/runtime/edit-cas.ts";
import { localEnvironment } from "../src/runtime/execution-env.ts";
import { fixture } from "./fixtures/durable.ts";

const sha = (s: string) => createHash("sha256").update(s).digest("hex");
const setup = () => {
	const dir = mkdtempSync(join(tmpdir(), "cas-"));
	const env = localEnvironment(dir);
	return { dir, env, cas: new EditCas(() => env), done: () => rmSync(dir, { recursive: true, force: true }) };
};

test("EditCas：未 read 的已存在文件被拒；read 后通过；新建文件通过", async () => {
	const { dir, cas, done } = setup();
	try {
		writeFileSync(join(dir, "a.txt"), "one");
		const denied = await cas.preflight("a.txt");
		assert.equal(denied.ok, false);
		await cas.beginRead("c1", "a.txt"); cas.endRead("c1", true);
		const ok = await cas.preflight("a.txt");
		assert.deepEqual([ok.ok, ok.ok && ok.baseHash], [true, sha("one")]);
		const created = await cas.preflight("new.txt");
		assert.deepEqual([created.ok, created.ok && created.baseHash], [true, ABSENT]);
	} finally { done(); }
});

test("EditCas：read 之后文件被改 → 拒绝；失败的 read 不落基线", async () => {
	const { dir, cas, done } = setup();
	try {
		writeFileSync(join(dir, "a.txt"), "one");
		await cas.beginRead("c1", "a.txt"); cas.endRead("c1", false);
		assert.equal((await cas.preflight("a.txt")).ok, false);
		await cas.beginRead("c2", "a.txt"); cas.endRead("c2", true);
		writeFileSync(join(dir, "a.txt"), "two");
		const r = await cas.preflight("a.txt");
		assert.equal(r.ok, false);
		assert.ok(!r.ok && r.baseHash === sha("one"));
	} finally { done(); }
});

test("EditCas：连续第 3 次拒绝升级；成功写入清零计数；reset 清基线", async () => {
	const { dir, cas, done } = setup();
	try {
		writeFileSync(join(dir, "a.txt"), "one");
		const flags: boolean[] = [];
		for (let i = 0; i < 3; i++) { const r = await cas.preflight("a.txt"); flags.push(!r.ok && r.escalate); }
		assert.deepEqual(flags, [false, false, true]);
		const abs = await cas.absolute("a.txt");
		cas.reset(abs);
		assert.equal(cas.rejectCount(abs), 0);
		await cas.beginRead("c", "a.txt"); cas.endRead("c", true);
		assert.equal((await cas.preflight("a.txt")).ok, true);
	} finally { done(); }
});

test("casEnv：期望一致才覆盖，不一致保留原文件、清理临时文件并记冲突", async () => {
	const { dir, env, cas, done } = setup();
	try {
		const wrapped = casEnv(env, cas);
		const file = join(dir, "a.txt");
		writeFileSync(file, "one");
		cas.arm(file, sha("one"));
		assert.equal((await wrapped.writeFile(file, "mine", BACKGROUND_CONTEXT)).ok, true);
		assert.equal(readFileSync(file, "utf8"), "mine");
		assert.deepEqual(cas.endWrite(file, true), { atomicConflict: false, count: 0 });

		writeFileSync(file, "human");
		cas.arm(file, sha("mine"));
		const r = await wrapped.writeFile(file, "agent", BACKGROUND_CONTEXT);
		assert.equal(r.ok, false);
		assert.equal(readFileSync(file, "utf8"), "human");
		assert.deepEqual(readdirSync(dir), ["a.txt"]);
		assert.deepEqual(cas.endWrite(file, false), { atomicConflict: true, count: 1 });
		// 未 arm 的写入原样透传
		assert.equal((await wrapped.writeFile(file, "free", BACKGROUND_CONTEXT)).ok, true);
		assert.equal(readFileSync(file, "utf8"), "free");
	} finally { done(); }
});

test("casEnv：新建文件期望 absent；文件已出现则拒绝", async () => {
	const { dir, env, cas, done } = setup();
	try {
		const wrapped = casEnv(env, cas);
		const file = join(dir, "sub/new.txt");
		mkdirSync(join(dir, "sub"));
		cas.arm(file, ABSENT);
		assert.equal((await wrapped.writeFile(file, "x", BACKGROUND_CONTEXT)).ok, true);
		cas.endWrite(file, true);
		writeFileSync(join(dir, "sub/raced.txt"), "human");
		cas.arm(join(dir, "sub/raced.txt"), ABSENT);
		assert.equal((await wrapped.writeFile(join(dir, "sub/raced.txt"), "agent", BACKGROUND_CONTEXT)).ok, false);
		assert.equal(readFileSync(join(dir, "sub/raced.txt"), "utf8"), "human");
	} finally { done(); }
});

test("集成：read 后被 bash 改动，edit 被拒且文件不被覆盖；重读后 edit 成功", async () => {
	await fixture([
		{ tool: "read", args: { path: "a.txt" } },
		{ tool: "bash", args: { command: "printf human >> a.txt" } },
		{ tool: "edit", args: { path: "a.txt", edits: [{ oldText: "one", newText: "agent" }] } },
		{ tool: "read", args: { path: "a.txt" } },
		{ tool: "edit", args: { path: "a.txt", edits: [{ oldText: "one", newText: "agent" }] } },
		{ text: "完成" },
	], async (host, dir, _reopen, events) => {
		writeFileSync(join(dir, "workspace/a.txt"), "one");
		assert.equal((await (await host.submit("改", "r1")).wait(BACKGROUND_CONTEXT)).status, "done");
		assert.equal(readFileSync(join(dir, "workspace/a.txt"), "utf8"), "agenthuman");
		const denied = events.filter((e) => e.type === "policy.denied" && e.rule === "edit-cas-conflict");
		assert.equal(denied.length, 1);
		const records = readFileSync(join(dir, "audit.jsonl"), "utf8");
		assert.ok(records.includes('"rule":"edit-cas-conflict"'));
		assert.ok(records.includes(`"baseHash":"${sha("one")}"`)); // 拒绝记录里是旧基线
		assert.ok(records.includes(`"baseHash":"${sha("onehuman")}"`)); // 重读后通过记录里是新基线
	});
});

test("集成：未 read 直接 edit 已存在文件被拒；write 新文件放行并写入审计", async () => {
	await fixture([
		{ tool: "edit", args: { path: "a.txt", edits: [{ oldText: "one", newText: "agent" }] } },
		{ tool: "write", args: { path: "fresh.txt", content: "hello" } },
		{ text: "完成" },
	], async (host, dir, _reopen, events) => {
		writeFileSync(join(dir, "workspace/a.txt"), "one");
		await (await host.submit("改", "r1")).wait(BACKGROUND_CONTEXT);
		assert.equal(readFileSync(join(dir, "workspace/a.txt"), "utf8"), "one");
		assert.equal(readFileSync(join(dir, "workspace/fresh.txt"), "utf8"), "hello");
		assert.equal(events.filter((e) => e.type === "policy.denied" && e.rule === "edit-cas-conflict").length, 1);
		assert.ok(readFileSync(join(dir, "audit.jsonl"), "utf8").includes('"baseHash":"absent"'));
	});
});

test("集成：同一文件连续 3 次被拒 → 升级审批；批准后须重读，拒绝则放弃", async () => {
	const stale = { tool: "edit", args: { path: "a.txt", edits: [{ oldText: "one", newText: "agent" }] } };
	await fixture([stale, stale, stale, { text: "放弃" }], async (host, dir, _reopen, events) => {
		writeFileSync(join(dir, "workspace/a.txt"), "one");
		const done = (await host.submit("改", "r1")).wait(BACKGROUND_CONTEXT);
		const deadline = Date.now() + 5000;
		while (!events.some((e) => e.type === "approval.request") && Date.now() < deadline) await new Promise((r) => setTimeout(r, 20));
		const req = events.find((e) => e.type === "approval.request");
		assert.ok(req && req.type === "approval.request");
		assert.equal(req.action.path, "a.txt");
		assert.equal(events.filter((e) => e.type === "policy.denied" && e.rule === "edit-cas-conflict").length, 3);
		await host.approvals.decide(req.approvalId, "deny", "bob");
		assert.equal((await done).status, "done");
		assert.equal(readFileSync(join(dir, "workspace/a.txt"), "utf8"), "one");
		assert.ok(readFileSync(join(dir, "audit.jsonl"), "utf8").includes('"rule":"edit-cas-conflict"'));
	}, 5000);
});

test("审批绑定 baseHash：基线与审批时一致才通过，文件被改则失效", async () => {
	await fixture([], async (host) => {
		const ctx = { sessionIdentity: "test", tenantIdentity: "default", repoIdentity: "default", gitRevision: "0".repeat(40), dirtyHash: "0".repeat(64), policyHash: "f".repeat(64), aclVersion: 1, reliable: false, isProduction: false };
		const action = { tool: "edit", path: "a.txt", args: { path: "a.txt" } };
		const pending = host.approvals.request("call1", action, "r", "x", "alice", 2000, new AbortController().signal, ctx, undefined, false, sha("one"));
		await new Promise((r) => setTimeout(r, 50));
		const item = (await host.harness.snapshot((await import("../src/runtime/approvals.ts")).ApprovalsDoc, host.root.id, BACKGROUND_CONTEXT))!.items[0]!;
		await host.approvals.decide(item.id, "allow", "bob");
		assert.equal(await pending, true);
		assert.equal((await host.approvals.verifyApproved("call1", action, ctx, false, sha("one"))).ok, true);
		const bad = await host.approvals.verifyApproved("call1", action, ctx, false, sha("changed"));
		assert.equal(bad.ok, false);
		assert.match(bad.reason ?? "", /baseHash/);
	});
});
