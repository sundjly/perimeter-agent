/** 客户端统一 diff 解析，只用于展示：看不懂的行原样保留，绝不抛错、绝不丢内容。 */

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
			if (!file) open("（未知文件）");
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
			if (!file) open("（未识别的内容）");
			file.notes.push(line);
		}
	}
	return files;
}

/**
 * 按意图分组。一个文件只归到第一个认领它的意图；没有任何意图认领的单独成组，不能藏起来。
 * missing 是意图里提到、但 diff 里没有的文件。
 */
export function groupByIntent(changeGroups, files) {
	const rest = new Set(files);
	const groups = changeGroups.map((g) => {
		const mine = [];
		const missing = [];
		for (const path of g.files) {
			const hit = files.filter((f) => f.path === path || f.oldPath === path);
			if (hit.length === 0) missing.push(path);
			for (const f of hit) if (rest.delete(f)) mine.push(f);
		}
		return { intent: g.intent, summary: g.summary, files: mine, missing };
	});
	if (rest.size > 0) groups.push({ intent: "未归类的改动", summary: "这些文件没有出现在任何改动说明里。", files: [...rest], missing: [] });
	return groups;
}
