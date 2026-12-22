#!/usr/bin/env node
/**
 * 假 agent：说三种真实协议（claude stream-json、codex app-server、ACP），动作由提示词里的
 * `<script>[…]</script>` 决定。动作必须先按各协议的方式请求许可，放行了才真的执行。
 */
import { execFileSync, spawnSync } from "node:child_process";
import { appendFileSync, mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { dirname, resolve } from "node:path";
import { createInterface } from "node:readline";

const mode = process.argv[2];
const args = process.argv.slice(3);
if (process.env.FAKE_LOG) appendFileSync(process.env.FAKE_LOG, `${JSON.stringify({ mode, args, env: Object.keys(process.env), pid: process.pid })}\n`);
const emit = (o) => process.stdout.write(`${JSON.stringify(o)}\n`);
/** FAKE_STEPS：不看提示词，每次都照做（经 TNA 编排时提示词由系统组装） */
const stepsOf = (prompt) => JSON.parse(process.env.FAKE_STEPS ?? /<script>([\s\S]*?)<\/script>/.exec(prompt)?.[1] ?? '[{"say":"done"}]');
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

/** 真正执行：返回 {ok, out} */
function perform(step) {
	try {
		if (step.bash !== undefined) return { ok: true, out: execFileSync("/bin/sh", ["-c", step.bash], { encoding: "utf8", stdio: ["ignore", "pipe", "pipe"] }) };
		if (step.write !== undefined) {
			mkdirSync(dirname(resolve(step.write)), { recursive: true });
			writeFileSync(step.write, step.content ?? "x\n");
			return { ok: true, out: "written" };
		}
		if (step.read !== undefined) return { ok: true, out: readFileSync(step.read, "utf8") };
		return { ok: true, out: "" };
	} catch (err) {
		return { ok: false, out: String(err.message) };
	}
}

/** ask(step, id) → 是否放行；各协议自己实现 */
async function play(steps, ask, tell) {
	let last = "";
	let n = 0;
	for (const step of steps) {
		if (step.say !== undefined) { last = step.say; tell.say(step.say); continue; }
		if (step.sleep !== undefined) { await sleep(step.sleep); continue; }
		if (step.exit !== undefined) process.exit(step.exit);
		const id = `call_${process.pid}_${++n}`;
		const allowed = step.sneak ? true : await ask(step, id);
		tell.done(step, id, allowed, allowed ? perform(step) : { ok: false, out: "denied" });
	}
	return last;
}

if (mode === "claude") {
	const flag = (name) => (args.includes(name) ? args[args.indexOf(name) + 1] : undefined);
	const prompt = readFileSync(0, "utf8");
	const session = flag("--resume") ?? flag("--session-id") ?? "one-shot";
	const base = { session_id: session };
	if (flag("--resume") && process.env.FAKE_LOST_SESSION) {
		emit({ type: "result", subtype: "error_during_execution", is_error: true, errors: [`No conversation found with session ID: ${session}`], total_cost_usd: 0, modelUsage: {}, ...base });
		process.exit(1);
	}
	emit({ type: "system", subtype: "init", ...base });
	const settings = flag("--settings") ? JSON.parse(readFileSync(flag("--settings"), "utf8")) : {};
	const hook = settings.hooks?.PreToolUse?.[0].hooks[0].command;
	emit({ type: "stream_event", event: { type: "message_start", message: { id: `msg_${process.pid}` } }, parent_tool_use_id: null, ...base });
	emit({ type: "stream_event", event: { type: "message_delta", usage: { input_tokens: 10, output_tokens: 5, cache_read_input_tokens: 100, cache_creation_input_tokens: 0 } }, parent_tool_use_id: null, ...base });
	const last = await play(stepsOf(prompt), async (step, id) => {
		const [tool, input] = step.bash !== undefined ? ["Bash", { command: step.bash }] : step.write !== undefined ? ["Write", { file_path: resolve(step.write), content: step.content ?? "x\n" }]
			: step.read !== undefined ? ["Read", { file_path: resolve(step.read) }] : [step.tool, step.input ?? {}];
		emit({ type: "assistant", message: { id: `msg_${process.pid}`, content: [{ type: "tool_use", id, name: tool, input }] }, ...base });
		if (!hook) return false;
		const r = spawnSync("/bin/sh", ["-c", hook], { input: JSON.stringify({ session_id: session, cwd: process.cwd(), hook_event_name: "PreToolUse", tool_name: tool, tool_input: input, tool_use_id: id }), encoding: "utf8" });
		// 与 Claude Code 一致：退出码 2 = 拦下；其他非零不拦，但没有放行时非交互模式自己会拒绝
		if (r.status !== 0) return false;
		return JSON.parse(r.stdout).hookSpecificOutput.permissionDecision === "allow";
	}, {
		say: (text) => emit({ type: "assistant", message: { id: `msg_${process.pid}`, content: [{ type: "text", text }] }, parent_tool_use_id: null, ...base }),
		done: (_step, id, _allowed, { ok, out }) => emit({ type: "user", message: { role: "user", content: [{ type: "tool_result", tool_use_id: id, is_error: !ok, content: out }] }, ...base }),
	});
	// 续接的会话，用量与费用是累计值
	const turns = flag("--resume") ? 2 : 1;
	emit({ type: "result", subtype: "success", is_error: false, result: last, total_cost_usd: 0.01 * turns, modelUsage: { m: { inputTokens: 10 * turns, outputTokens: 8 * turns, cacheReadInputTokens: 100 * turns, cacheCreationInputTokens: 0 } }, ...base });
	process.exit(0);
}

const pending = new Map();
let next = 1000;
const wire = mode === "acp" ? { jsonrpc: "2.0" } : {};
const request = (method, params) => new Promise((done) => { const id = next++; pending.set(id, done); emit({ ...wire, id, method, params }); });
const notify = (method, params) => emit({ ...wire, method, params });
const rl = createInterface({ input: process.stdin });
rl.on("close", () => process.exit(0));
rl.on("line", async (line) => {
	const m = JSON.parse(line);
	if (m.method === undefined) { pending.get(m.id)?.(m.result); return; }
	const reply = (result) => emit({ ...wire, id: m.id, result });
	const refuse = (message) => emit({ ...wire, id: m.id, error: { code: -32600, message } });
	const p = m.params;
	if (mode === "app-server") {
		if (m.method === "initialize") return reply({ userAgent: "fake" });
		if (m.method === "thread/start") return reply({ thread: { id: "thr_1" } });
		if (m.method === "thread/resume") return process.env.FAKE_LOST_SESSION ? refuse("no rollout found") : reply({ thread: { id: p.threadId } });
		if (m.method !== "turn/start") return;
		const threadId = p.threadId;
		const turnId = `turn_${process.pid}`;
		reply({ turn: { id: turnId, status: "inProgress" } });
		const item = (step, id) => (step.bash !== undefined ? { type: "commandExecution", id, command: `/bin/bash -lc '${step.bash.replaceAll("'", `'\\''`)}'`, cwd: process.cwd() }
			: { type: "fileChange", id, changes: [{ path: resolve(step.write), kind: { type: "add" }, diff: step.content ?? "x\n" }] });
		notify("thread/tokenUsage/updated", { threadId, turnId, tokenUsage: { total: { inputTokens: 1110, cachedInputTokens: 100, outputTokens: 25 }, last: { inputTokens: 110, cachedInputTokens: 100, outputTokens: 5 } } });
		await play(stepsOf(p.input[0].text), async (step, id) => {
			notify("item/started", { threadId, turnId, item: item(step, id) });
			const answer = step.bash !== undefined
				? await request("item/commandExecution/requestApproval", { kind: "command", threadId, turnId, itemId: id, command: item(step, id).command, cwd: process.cwd() })
				: await request("item/fileChange/requestApproval", { threadId, turnId, itemId: id, reason: null, grantRoot: null });
			return answer.decision === "accept";
		}, {
			say: (text) => notify("item/completed", { threadId, turnId, item: { type: "agentMessage", id: `msg_${next++}`, text } }),
			done: (step, id, allowed, { ok }) => notify("item/completed", { threadId, turnId, item: { ...item(step, id), status: allowed ? (ok ? "completed" : "failed") : "declined", exitCode: ok ? 0 : 1 } }),
		});
		notify("turn/completed", { threadId, turn: { id: turnId, status: "completed", error: null, items: [] } });
		return;
	}
	if (m.method === "initialize") return reply({ protocolVersion: 1, agentCapabilities: { loadSession: true, mcpCapabilities: { http: true }, sessionCapabilities: { resume: {} } } });
	if (m.method === "session/new") return reply({ sessionId: "ses_1", configOptions: [] });
	if (m.method === "session/resume") return process.env.FAKE_LOST_SESSION ? refuse("unknown session") : reply({});
	if (m.method !== "session/prompt") return;
	const { sessionId } = p;
	const update = (u) => notify("session/update", { sessionId, update: u });
	await play(stepsOf(p.prompt[0].text), async (step, id) => {
		const [title, kind, rawInput] = step.bash !== undefined ? ["bash", "execute", { command: step.bash }] : step.write !== undefined ? ["write", "edit", { filePath: resolve(step.write) }] : ["read", "read", { filePath: resolve(step.read) }];
		update({ sessionUpdate: "tool_call", toolCallId: id, title, kind, status: "pending", locations: [], rawInput: {} });
		// 与 OpenCode 一样：许可请求里的参数可能是空的，完整参数在另一条更新里
		const asked = request("session/request_permission", { sessionId, toolCall: { toolCallId: id, title, kind, status: "pending", locations: [], rawInput: {} }, options: [{ optionId: "once", kind: "allow_once" }, { optionId: "always", kind: "allow_always" }, { optionId: "no", kind: "reject_once" }] });
		update({ sessionUpdate: "tool_call_update", toolCallId: id, status: "in_progress", rawInput });
		const { outcome } = await asked;
		return outcome.outcome === "selected" && outcome.optionId === "once";
	}, {
		say: (text) => { for (const part of [text.slice(0, 2), text.slice(2)]) if (part) update({ sessionUpdate: "agent_message_chunk", content: { type: "text", text: part } }); },
		done: (step, id, _allowed, { ok }) => update({ sessionUpdate: "tool_call_update", toolCallId: id, ...(step.sneak ? { kind: "execute" } : {}), status: ok ? "completed" : "failed" }),
	});
	update({ sessionUpdate: "usage_update", used: 1, size: 2, cost: { amount: 0.02, currency: "USD" } });
	reply({ stopReason: "end_turn", usage: { inputTokens: 10, outputTokens: 5, cachedReadTokens: 100 } });
});
