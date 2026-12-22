/**
 * TNA 用的 OpenAI 兼容 mock 模型。与 mock-model.mjs 不同，它按请求内容决定回答
 * （无全局序号），因此多个任务可以并行跑。
 *
 * 用法：node tna-mock-model.mjs <port> <rulesFile> [logFile]
 * 启动后在 stdout 输出一行 {"port":n}。
 *
 * 规则文件（JSON），所有字段可省略：
 * {
 *   "rules": [{                       // agent 执行请求
 *     "match": "正则",                 // 匹配对话里第一条用户消息
 *     "matchLast": "正则",             // 可选，再匹配最后一条用户消息（同一会话的后续运行）
 *     "steps": [
 *       { "tool": "bash", "args": { "command": "ls" } },
 *       { "text": "完成" },
 *       { "report": { "summary": "…" }, "text": "正文" }   // 正文后接 ```tna-report 代码块
 *     ],
 *     "delayMs": 0                    // 每次回答前等待；步骤里也可单独写 delayMs
 *   }],
 *   "drafter":     [{ "match": "正则", "response": {…} 或 "原样文本", "delayMs": 0 }],
 *   "verifier":    [同上],
 *   "attribution": [同上]
 * }
 * 系统提示含 [tna:drafter] / [tna:verifier] / [tna:attribution] 的请求走对应分组，
 * match 匹配其用户消息。规则按顺序取第一条匹配。
 * 步骤下标 = 最后一条用户消息之后已有的 assistant 回合数；超出时返回固定文本。
 *
 * 日志（JSONL，每个请求一行）：{ kind, rule, step, user, toolResults, body }
 */
import { createHash } from "node:crypto";
import { appendFileSync, readFileSync } from "node:fs";
import { createServer } from "node:http";

const port = Number(process.argv[2] ?? 0);
const rules = JSON.parse(readFileSync(process.argv[3], "utf8"));
const logFile = process.argv[4];

const textOf = (content) => (typeof content === "string" ? content : (content ?? []).map((p) => p.text ?? "").join(""));
const find = (list, user, last) => (list ?? []).findIndex((r) => new RegExp(r.match ?? "").test(user) && (!r.matchLast || new RegExp(r.matchLast).test(last)));

function answer(body) {
	const messages = body.messages ?? [];
	const system = messages.filter((m) => m.role === "system" || m.role === "developer").map((m) => textOf(m.content)).join("\n");
	const users = messages.filter((m) => m.role === "user");
	const first = textOf(users[0]?.content);
	const last = textOf(users.at(-1)?.content);
	const after = messages.slice(messages.findLastIndex((m) => m.role === "user") + 1);
	const toolResults = after.filter((m) => m.role === "tool").map((m) => textOf(m.content));
	const kind = ["drafter", "verifier", "attribution"].find((k) => system.includes(`[tna:${k}]`)) ?? "agent";
	if (kind !== "agent") {
		const index = find(rules[kind], last, last);
		const rule = rules[kind]?.[index];
		const response = rule?.response ?? "no matching rule";
		return { kind, rule: index, step: 0, user: last, toolResults, delayMs: rule?.delayMs, text: typeof response === "string" ? response : JSON.stringify(response) };
	}
	const index = find(rules.rules, first, last);
	const rule = rules.rules?.[index];
	const step = after.filter((m) => m.role === "assistant").length;
	const planned = rule?.steps?.[step] ?? { text: rule ? "no more steps" : "no matching rule" };
	let text = planned.text ?? "";
	if (planned.report) text += `\n\n\`\`\`tna-report\n${JSON.stringify(planned.report)}\n\`\`\``;
	return { kind, rule: index, step, user: last, toolResults, delayMs: planned.delayMs ?? rule?.delayMs, tool: planned.tool, args: planned.args, text };
}

const server = createServer((req, res) => {
	if (!req.url?.includes("/chat/completions")) {
		res.writeHead(404).end();
		return;
	}
	const chunks = [];
	req.on("data", (c) => chunks.push(c));
	req.on("end", async () => {
		const raw = Buffer.concat(chunks).toString("utf8");
		const body = JSON.parse(raw);
		const a = answer(body);
		if (logFile) appendFileSync(logFile, `${JSON.stringify({ kind: a.kind, rule: a.rule, step: a.step, user: a.user, toolResults: a.toolResults, body })}\n`);
		if (a.delayMs) await new Promise((resolve) => setTimeout(resolve, a.delayMs));
		if (res.destroyed) return;
		const id = createHash("sha256").update(raw).digest("hex").slice(0, 16);
		const usage = { prompt_tokens: 100, completion_tokens: a.tool ? 10 : 5, total_tokens: a.tool ? 110 : 105 };
		const call = a.tool ? [{ index: 0, id: `call_${id}`, type: "function", function: { name: a.tool, arguments: JSON.stringify(a.args ?? {}) } }] : undefined;
		if (!body.stream) {
			res.writeHead(200, { "content-type": "application/json" });
			res.end(JSON.stringify({ id, model: body.model, choices: [{ index: 0, message: { role: "assistant", content: a.text, ...(call ? { tool_calls: call } : {}) }, finish_reason: call ? "tool_calls" : "stop" }], usage }));
			return;
		}
		res.writeHead(200, { "content-type": "text/event-stream", "cache-control": "no-cache" });
		const send = (choices, extra = {}) => res.write(`data: ${JSON.stringify({ id, object: "chat.completion.chunk", created: 0, model: body.model, choices, ...extra })}\n\n`);
		send([{ index: 0, delta: call ? { role: "assistant", tool_calls: call } : { role: "assistant", content: a.text }, finish_reason: null }]);
		send([{ index: 0, delta: {}, finish_reason: call ? "tool_calls" : "stop" }], { usage });
		res.end("data: [DONE]\n\n");
	});
});

server.listen(port, "127.0.0.1", () => {
	process.stdout.write(`${JSON.stringify({ port: server.address().port })}\n`);
});
