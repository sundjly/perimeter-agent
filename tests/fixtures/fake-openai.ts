/** 照剧本回答的 OpenAI 兼容服务：最后一条用户消息里 <script>[…]</script> 的第几步，看它后面有几条工具结果。 */
import { once } from "node:events";
import { createServer } from "node:http";
import type { AddressInfo } from "node:net";

interface Message { role: string; content?: string | { type: string; text?: string }[] | null }
export interface Seen { model: string; authorization: string | undefined; messages: Message[]; tools: string[] }
const textOf = (m: Message): string => (typeof m.content === "string" ? m.content : (m.content ?? []).map((c) => c.text ?? "").join(""));

/** 步骤：{ bash } { write, content } { edit, from, to } { read } { tool, args } { say } { hang } { fail } */
export async function fakeOpenAi() {
	const seen: Seen[] = [];
	const server = createServer(async (req, res) => {
		if (req.method === "GET") return void res.end(JSON.stringify({ data: [{ id: "fake-coder" }] }));
		let raw = "";
		for await (const chunk of req) raw += chunk;
		const body = JSON.parse(raw) as { model: string; messages: Message[]; tools?: { function: { name: string } }[] };
		seen.push({ model: body.model, authorization: req.headers.authorization, messages: body.messages, tools: (body.tools ?? []).map((t) => t.function.name) });
		const at = body.messages.findLastIndex((m) => m.role === "user");
		const script = JSON.parse(/<script>(.*)<\/script>/s.exec(textOf(body.messages[at]!))?.[1] ?? '[{"say":"ok"}]') as Record<string, any>[];
		const step = script[body.messages.slice(at).filter((m) => m.role === "tool").length] ?? { say: "剧本演完了" };
		if (step.hang) return;
		if (step.fail) return void res.writeHead(400, { "content-type": "application/json" }).end(JSON.stringify({ error: { message: step.fail } }));
		const call: [string, object] | undefined = step.bash ? ["bash", { command: step.bash }] : step.write ? ["write", { path: step.write, content: step.content ?? "x\n" }]
			: step.edit ? ["edit", { path: step.edit, edits: [{ oldText: step.from, newText: step.to }] }] : step.read ? ["read", { path: step.read }] : step.tool ? [step.tool, step.args ?? {}] : undefined;
		const delta = call ? { tool_calls: [{ index: 0, id: `call_${seen.length}`, type: "function", function: { name: call[0], arguments: JSON.stringify(call[1]) } }] } : { content: step.say };
		res.writeHead(200, { "content-type": "text/event-stream" });
		const send = (o: object) => res.write(`data: ${JSON.stringify({ id: "x", object: "chat.completion.chunk", created: 1, model: body.model, ...o })}\n\n`);
		send({ choices: [{ index: 0, delta: { role: "assistant", ...delta }, finish_reason: null }] });
		send({ choices: [{ index: 0, delta: {}, finish_reason: call ? "tool_calls" : "stop" }] });
		send({ choices: [], usage: { prompt_tokens: 110, completion_tokens: 5, total_tokens: 115, prompt_tokens_details: { cached_tokens: 100 } } });
		res.end("data: [DONE]\n\n");
	}).listen(0, "127.0.0.1");
	await once(server, "listening");
	return { seen, baseUrl: `http://127.0.0.1:${(server.address() as AddressInfo).port}/v1`, close: () => { server.closeAllConnections(); server.close(); } };
}
