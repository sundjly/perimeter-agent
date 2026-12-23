/** 失败那一刻屏幕上有什么：Maestro 把界面层级写在调试目录里，挑出文字打进日志，不用下载附件也看得到。 */
import { readdirSync, readFileSync } from "node:fs";
import { join } from "node:path";

const dir = process.argv[2]!;
interface Node { attributes?: Record<string, string>; children?: Node[] }
const lines: string[] = [];
const walk = (node: Node, depth: number): void => {
	const a = node.attributes ?? {};
	const text = [a.text, a.accessibilityText, a.title, a.hintText].filter(Boolean).join(" | ");
	const id = a["resource-id"] ?? "";
	if (text || id || /WebView/.test(a.class ?? "")) lines.push(`${"  ".repeat(Math.min(depth, 12))}${a.class ?? ""} ${id ? `#${id}` : ""} ${text.slice(0, 160)} ${a.bounds ?? ""}`);
	for (const child of node.children ?? []) walk(child, depth + 1);
};
for (const name of readdirSync(dir, { recursive: true }) as string[]) {
	if (!/commands[^/]*\.json$/.test(name)) continue;
	const steps = JSON.parse(readFileSync(join(dir, name), "utf8")) as { metadata?: { status?: string; hierarchy?: Node; error?: { hierarchyRoot?: Node } } }[];
	for (const step of steps) {
		const root = step.metadata?.error?.hierarchyRoot ?? step.metadata?.hierarchy;
		if (step.metadata?.status === "FAILED" && root) walk(root, 0);
	}
}
console.log(lines.length ? `── 失败时的界面 ──\n${lines.slice(0, 200).join("\n")}` : `没有找到失败时的界面：${(readdirSync(dir, { recursive: true }) as string[]).join(" ")}`);

// 还没走到断言就停下的（驱动断开、应用启动不了），界面层级里没有，原因只在 Maestro 自己的日志里
for (const name of readdirSync(dir, { recursive: true }) as string[]) {
	if (!/(^|\/)maestro\.log$/.test(name)) continue;
	const log = readFileSync(join(dir, name), "utf8").split("\n").filter(Boolean);
	const why = log.filter((l) => /\b(ERROR|WARN|FAILED)\b|Exception|Caused by|StatusRuntime/.test(l));
	console.log(`── ${name} ──\n${[...why.slice(-40), "…… 最后几行", ...log.slice(-25)].map((l) => l.slice(0, 400)).join("\n")}`);
}
