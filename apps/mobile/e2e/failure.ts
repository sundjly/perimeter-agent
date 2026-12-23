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
