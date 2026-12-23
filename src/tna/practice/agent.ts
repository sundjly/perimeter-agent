/** 练习 agent：照剧本走的一个 ACP agent。会改东西的动作和真的 agent 一样，先请求许可，放行了才做。 */
import { execFileSync } from "node:child_process";
import { mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { createInterface } from "node:readline";
import { draft, perform, type Step, verify } from "./script.ts";

interface Message { id?: number; method?: string; params?: Record<string, any>; result?: any }
/** 每一步停一下，人才看得清它在做什么；测试里设成 0 */
const PACE = Number(process.argv[2] ?? 700);

const cwd = process.cwd();
const pause = (): Promise<void> => new Promise((done) => setTimeout(done, PACE));
const send = (message: object): void => void process.stdout.write(`${JSON.stringify({ jsonrpc: "2.0", ...message })}\n`);
const waiting = new Map<number, (result: any) => void>();
let serial = 0;
const read = (path: string): string | undefined => {
	try {
		return readFileSync(join(cwd, path), "utf8");
	} catch {
		return undefined;
	}
};

function act(step: Step): boolean {
	try {
		if ("write" in step) {
			mkdirSync(dirname(join(cwd, step.write)), { recursive: true });
			writeFileSync(join(cwd, step.write), step.content);
		} else if ("bash" in step) execFileSync("/bin/sh", ["-c", step.bash], { cwd, stdio: "ignore", timeout: 60_000 });
		return true;
	} catch {
		return false;
	}
}

async function play(sessionId: string, steps: Step[]): Promise<void> {
	const update = (body: object): void => send({ method: "session/update", params: { sessionId, update: body } });
	for (const step of steps) {
		await pause();
		if ("say" in step) {
			update({ sessionUpdate: "agent_message_chunk", content: { type: "text", text: step.say } });
			continue;
		}
		const toolCallId = `step-${process.pid}-${++serial}`;
		const [title, kind, rawInput] = "bash" in step ? ["bash", "execute", { command: step.bash }] : "write" in step ? ["write", "edit", { filePath: join(cwd, step.write) }] : ["read", "read", { filePath: join(cwd, step.read) }];
		const call = { toolCallId, title, kind, status: "pending", rawInput };
		update({ sessionUpdate: "tool_call", ...call });
		const id = ++serial;
		const { outcome } = await new Promise<{ outcome: { outcome: string; optionId?: string } }>((done) => {
			waiting.set(id, done);
			send({ id, method: "session/request_permission", params: { sessionId, toolCall: call, options: [{ optionId: "yes", kind: "allow_once" }, { optionId: "no", kind: "reject_once" }] } });
		});
		const ok = outcome.outcome === "selected" && outcome.optionId === "yes" && act(step);
		update({ sessionUpdate: "tool_call_update", toolCallId, status: ok ? "completed" : "failed" });
	}
}

/** TNA 问模型的话都以 [tna:用途] 开头，后面空一行是数据 */
function answer(text: string): Step[] {
	const purpose = /^\[tna:(\w+)\]/.exec(text)?.[1];
	if (purpose === undefined) return perform(text, read);
	const data = text.slice(text.indexOf("\n\n") + 2);
	return [{ say: JSON.stringify(purpose === "drafter" ? draft(data) : purpose === "verifier" ? verify(data) : { taskId: null }) }];
}

const lines = createInterface({ input: process.stdin });
lines.on("close", () => process.exit(0));
lines.on("line", (line) => {
	const { id, method, params, result } = JSON.parse(line) as Message;
	if (method === undefined) return waiting.get(id!)?.(result);
	if (id === undefined) return;
	switch (method) {
		case "initialize": return send({ id, result: { protocolVersion: 1, agentCapabilities: { sessionCapabilities: { resume: {} } } } });
		case "session/new": return send({ id, result: { sessionId: `practice-${process.pid}` } });
		case "session/resume": return send({ id, result: {} });
		case "session/prompt":
			void play(params!.sessionId, answer(params!.prompt[0].text)).then(() => send({ id, result: { stopReason: "end_turn" } }));
			return;
		default: send({ id, error: { code: -32601, message: method } });
	}
});
