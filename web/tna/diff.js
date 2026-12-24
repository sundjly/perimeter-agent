/** 客户端统一 diff 解析，只用于展示：看不懂的行原样保留，绝不抛错、绝不丢内容。 */
import { tr } from "./i18n.js";

const HUNK = /^@@ -(\d+)(?:,(\d+))? \+(\d+)(?:,(\d+))? @@(.*)$/;

const stripPrefix = (p) => p.replace(/^"(.*)"$/, "$1").replace(/\t.*$/, "").replace(/^[ab]\//, "");

export function parseUnifiedDiff(text) {
	const files = [];
	let file;
	let hunk;
	let oldLine = 0;
	let newLine = 0;
	let oldLeft = 0;
	let newLeft = 0;
	const open = (path) => {
		file = { path, oldPath: path, status: "modified", binary: false, hunks: [], notes: [], additions: 0, deletions: 0, size: 0 };
		hunk = undefined;
		files.push(file);
	};
	const source = text.split("\n");
	if (source.at(-1) === "") source.pop();
	for (const line of source) {
		// 只按 hunk 声明的行数认内容行，内容里形如 "--- a/x" 的行不会被当成文件头
		if (hunk && (oldLeft > 0 || newLeft > 0)) {
			const tag = line[0] ?? " ";
			if (tag === "+" || tag === "-" || tag === " ") {
				const kind = tag === "+" ? "add" : tag === "-" ? "del" : "context";
				const entry = { kind, text: line.slice(1) };
				if (kind !== "add") {
					entry.oldLine = oldLine++;
					oldLeft--;
				}
				if (kind !== "del") {
					entry.newLine = newLine++;
					newLeft--;
				}
				if (kind === "add") file.additions++;
				if (kind === "del") file.deletions++;
				hunk.lines.push(entry);
				file.size++;
				continue;
			}
			if (tag === "\\") continue;
			oldLeft = newLeft = 0;
		}
		let m;
		if (line.startsWith("diff --git ")) {
			const rest = line.slice(11);
			const at = rest.lastIndexOf(" b/");
			open(stripPrefix(at >= 0 ? rest.slice(at + 1) : rest));
		} else if ((m = HUNK.exec(line))) {
			if (!file) open(tr`（未知文件）`);
			hunk = { header: line, lines: [] };
			file.hunks.push(hunk);
			oldLine = Number(m[1]);
			newLine = Number(m[3]);
			oldLeft = Number(m[2] ?? 1);
			newLeft = Number(m[4] ?? 1);
		} else if (line.startsWith("--- ")) {
			if (!file || file.hunks.length > 0) open(stripPrefix(line.slice(4)));
			if (line.slice(4) === "/dev/null") file.status = "added";
			else file.oldPath = stripPrefix(line.slice(4));
		} else if (line.startsWith("+++ ") && file) {
			if (line.slice(4) === "/dev/null") file.status = "deleted";
			else file.path = stripPrefix(line.slice(4));
		} else if (line.startsWith("new file mode") && file) file.status = "added";
		else if (line.startsWith("deleted file mode") && file) file.status = "deleted";
		else if (line.startsWith("rename from ") && file) {
			file.status = "renamed";
			file.oldPath = line.slice(12);
		} else if (line.startsWith("rename to ") && file) file.path = line.slice(10);
		else if ((line.startsWith("Binary files ") || line === "GIT binary patch") && file) file.binary = true;
		else if (line.startsWith("\\") || /^(index |similarity |dissimilarity )/.test(line)) continue;
		else if (line !== "") {
			if (!file) open(tr`（未识别的内容）`);
			file.notes.push(line);
		}
	}
	return files;
}

// 标识符和数字整个算一个词，空白连成一个，其余（含汉字）一字一个
const tokens = (s) => s.match(/[A-Za-z0-9_$]+|\s+|./gsu) ?? [];
const solid = (list) => list.reduce((n, t) => n + t.trim().length, 0);

/** 两行掐掉按词对齐的相同开头和结尾，各自剩下 [起, 止)。相同部分（不算空白）不到三成时返回 undefined */
function changedRange(before, after) {
	const a = tokens(before);
	const b = tokens(after);
	const max = Math.min(a.length, b.length);
	let head = 0;
	while (head < max && a[head] === b[head]) head++;
	let tail = 0;
	while (tail < max - head && a[a.length - 1 - tail] === b[b.length - 1 - tail]) tail++;
	const shared = solid(a.slice(0, head)) + solid(a.slice(a.length - tail));
	if (shared < 0.3 * Math.max(solid(a), solid(b))) return undefined;
	const start = a.slice(0, head).join("").length;
	const end = a.slice(a.length - tail).join("").length;
	return [[start, before.length - end], [start, after.length - end]];
}

/** 一段连续删除紧跟一段连续新增时按顺序两两配对，返回「行 → 这行里变了的区间」 */
export function changedParts(lines) {
	const parts = new Map();
	let dels = [];
	let paired = 0;
	for (const line of lines) {
		if (line.kind === "del") {
			if (paired > 0) {
				dels = [];
				paired = 0;
			}
			dels.push(line);
		} else if (line.kind === "add" && paired < dels.length) {
			const del = dels[paired++];
			const ranges = changedRange(del.text, line.text);
			if (!ranges) continue;
			for (const [i, side] of [del, line].entries()) if (ranges[i][1] > ranges[i][0]) parts.set(side, ranges[i]);
		} else if (line.kind === "context") {
			dels = [];
			paired = 0;
		}
	}
	return parts;
}

/**
 * 不同子任务在同一路径做了一模一样的改动时只留一份，来源都记在 sources 里。二进制内容看不到，不合并。
 */
export function mergeIdentical(files) {
	const seen = new Map();
	const out = [];
	for (const f of files) {
		const body = f.hunks.map((x) => x.lines.map((l) => [l.kind, l.text]));
		const key = f.binary ? undefined : JSON.stringify([f.path, f.oldPath, f.status, f.notes, body]);
		let kept = seen.get(key);
		if (!kept) {
			kept = { ...f, sources: [], artifactIds: [] };
			if (key !== undefined) seen.set(key, kept);
			out.push(kept);
		}
		kept.artifactIds.push(f.artifactId);
		if (!kept.sources.some((s) => s.taskId === f.taskId && s.repo === f.repo)) kept.sources.push({ taskId: f.taskId, repo: f.repo, title: f.title });
	}
	return out;
}

/** 几个子任务写了同名的意图时合成一组看，记住每个任务各改了哪些文件 */
function mergeIntents(changeGroups) {
	const byIntent = new Map();
	for (const g of changeGroups) {
		let merged = byIntent.get(g.intent);
		if (!merged) byIntent.set(g.intent, merged = { intent: g.intent, summaries: new Set(), parts: [] });
		if (g.summary) merged.summaries.add(g.summary);
		merged.parts.push({ taskId: g.taskId, files: g.files });
	}
	return [...byIntent.values()];
}

/**
 * 按意图分组。一个文件只归到第一个认领它的意图；没有任何意图认领的单独成组，不能藏起来。
 * missing 是意图里提到、但 diff 里没有的文件。
 */
export function groupByIntent(changeGroups, files) {
	const rest = new Set(files);
	const groups = mergeIntents(changeGroups).map((g) => {
		const mine = [];
		const missing = new Set();
		for (const { taskId, files: paths } of g.parts) {
			for (const path of paths) {
				// 同一路径在几个仓库里都有时，只认这个任务自己的那份
				const hit = files.filter((f) => (f.path === path || f.oldPath === path) && (f.sources ?? [f]).some((s) => s.taskId === taskId));
				if (hit.length === 0) missing.add(path);
				for (const f of hit) if (rest.delete(f)) mine.push(f);
			}
		}
		return { intent: g.intent, summary: [...g.summaries].join(tr`；`), files: mine, missing: [...missing] };
	});
	if (rest.size > 0) groups.push({ intent: tr`未归类的改动`, summary: tr`这些文件没有出现在任何改动说明里。`, files: [...rest], missing: [] });
	return groups;
}
