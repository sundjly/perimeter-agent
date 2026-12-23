/** 能对着改动核对的约束，提交时核对（PRD §6.2 契约、§8.1）。纯函数。 */
import { parseConstraint } from "../../../web/tna/constraints.js";
import type { ConstraintResult } from "../types.ts";
import { type DiffFile, parseDiff } from "./diff.ts";
import { matchesCriteriaFile } from "./risk.ts";

function matches(pattern: string, repo: string, path: string): boolean {
	const colon = pattern.indexOf(":");
	if (colon > 0 && pattern.slice(0, colon) !== repo) return false;
	const entry = pattern.slice(colon + 1);
	// 没写目录的名字或通配认任何目录下的同名文件
	if (!entry.includes("/")) return matchesCriteriaFile(entry.toLowerCase(), repo, path.slice(path.lastIndexOf("/") + 1).toLowerCase());
	return matchesCriteriaFile(entry.startsWith("**/") ? entry.slice(3) : entry, repo, path) || (entry.startsWith("**/") && matchesCriteriaFile(entry, repo, path));
}

const VERSION = /^([\^~<>=v]{0,2}\d|\*|latest$|workspace:|file:|link:|npm:|git[+:]|https?:)/;
const NOT_PACKAGES = new Set(["version", "node", "npm", "pnpm", "yarn", "bun", "packageManager"]);
/** 一行依赖声明里的包名；认得的清单格式才有 */
const DECLARED: [RegExp, (line: string) => string | undefined][] = [
	[/(^|\/)(package|composer)\.json$/, (line) => {
		const [, name = "", spec = ""] = /^\s*"([^"]+)"\s*:\s*"([^"]*)"/.exec(line) ?? [];
		return VERSION.test(spec) && !NOT_PACKAGES.has(name) ? name : undefined;
	}],
	[/(^|\/)requirements[^/]*\.txt$/, (line) => /^([A-Za-z0-9][\w.-]*)/.exec(line)?.[1]?.toLowerCase()],
	[/(^|\/)go\.mod$/, (line) => /^(?:require\s+|\t)([\w.-]+\.[\w.-]+\/\S+)\s+v/.exec(line)?.[1]],
];
const MANIFEST = /(^|\/)(package\.json|composer\.json|requirements[^/]*\.txt|go\.mod|pyproject\.toml|Pipfile|Cargo\.toml|Gemfile|pom\.xml|build\.gradle(\.kts)?)$/i;

function newDependencies(files: DiffFile[]): { added: string[]; unread: string[] } {
	const added = new Set<string>();
	const removed = new Set<string>();
	const unread: string[] = [];
	for (const file of files) {
		const path = (file.newPath ?? file.oldPath)!;
		if (!MANIFEST.test(path)) continue;
		const name = DECLARED.find(([re]) => re.test(path))?.[1];
		if (!name) {
			unread.push(path);
			continue;
		}
		for (const line of file.hunks.flatMap((h) => h.lines)) {
			const found = line.kind === "context" ? undefined : name(line.text);
			if (found) (line.kind === "add" ? added : removed).add(found);
		}
	}
	return { added: [...added].filter((n) => !removed.has(n)), unread };
}

const listed = (names: string[]): string => `${names.slice(0, 5).join("、")}${names.length > 5 ? " …" : ""}`;

/** 只返回能核对的那几条；没取全改动时一律说没核对，不说守住了 */
export function checkConstraints(constraints: readonly string[], repo: string, diff: { text: string; files: readonly string[]; truncated: boolean } | undefined): ConstraintResult[] {
	let files: DiffFile[] | undefined;
	try {
		if (diff && !diff.truncated) files = parseDiff(diff.text);
	} catch { /* 解析不了就是没核对 */ }
	return constraints.flatMap((text): ConstraintResult[] => {
		const rule = parseConstraint(text);
		if (!rule) return [];
		if (!files) return [{ text, status: "unknown", detail: "没有取到完整的改动" }];
		if (rule.rule === "no_deps") {
			const { added, unread } = newDependencies(files);
			if (added.length) return [{ text, status: "violated", detail: listed(added) }];
			return [unread.length ? { text, status: "unknown", detail: listed(unread) } : { text, status: "met" }];
		}
		const touched = [...new Set(files.flatMap((f) => [f.status === "copied" ? null : f.oldPath, f.newPath]).filter((p): p is string => p !== null))];
		const bad = touched.filter((path) => rule.paths.some((p) => matches(p, repo, path)) !== (rule.rule === "only"));
		return [bad.length ? { text, status: "violated", detail: listed(bad) } : { text, status: "met" }];
	});
}
