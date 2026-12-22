/**
 * Claude Code 的 PreToolUse 钩子：把工具调用交给 TNA 裁决，按答复放行或拒绝。
 * 用法：node pre-tool-hook <hook.json>，内容是 {url, token}。
 * 任何意外都以退出码 2 结束 —— Claude Code 只把 2 当成拦下，其他非零会照常执行。
 */
import { readFileSync } from "node:fs";
import { request } from "node:http";

function block(why: string): never {
	process.stderr.write(`策略服务不可用，按拒绝处理：${why}\n`);
	process.exit(2);
}

process.on("uncaughtException", (err) => block(err.message));
process.on("unhandledRejection", (err) => block(String(err)));

const { url, token } = JSON.parse(readFileSync(process.argv[2]!, "utf8")) as { url: string; token: string };
const body = readFileSync(0);
// 可能要等人批几个小时，不能设超时；fetch 自带 5 分钟的响应头时限，所以用 http
const req = request(url, { method: "POST", headers: { "content-type": "application/json", authorization: `Bearer ${token}`, "content-length": body.length } }, (res) => {
	let text = "";
	res.setEncoding("utf8").on("data", (d: string) => { text += d; }).on("end", () => {
		if (res.statusCode !== 200) block(`返回 ${res.statusCode}`);
		const answer = JSON.parse(text) as { allow?: unknown; message?: unknown };
		if (answer.allow !== true && typeof answer.message !== "string") block("答复格式不对");
		process.stdout.write(JSON.stringify({
			hookSpecificOutput: {
				hookEventName: "PreToolUse", permissionDecision: answer.allow === true ? "allow" : "deny",
				...(answer.allow === true ? {} : { permissionDecisionReason: answer.message }),
			},
		}));
	}).on("error", (err) => block(err.message));
});
req.on("error", (err) => block(err.message));
req.end(body);
