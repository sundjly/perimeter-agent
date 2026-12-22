/**
 * 统一格式 git diff 解析器。严格模式：任何看不懂的内容都抛错，
 * 由风险引擎按「分析失败」处理（R3），宁可误报也不静默漏看一段改动。
 */

export interface DiffLine {
	kind: "add" | "del" | "context";
	text: string;
	/** 新文件侧行号；删除行记删除发生处的新侧行号 */
	newLine: number;
}

export interface DiffHunk {
	oldStart: number;
	oldLines: number;
	newStart: number;
	newLines: number;
	lines: DiffLine[];
}

export interface DiffFile {
	/** 新增文件为 null */
	oldPath: string | null;
	/** 删除文件为 null */
	newPath: string | null;
	status: "added" | "deleted" | "renamed" | "copied" | "modified";
	binary: boolean;
	oldMode?: string;
	newMode?: string;
	modeChanged: boolean;
	noNewlineAtEnd: boolean;
	hunks: DiffHunk[];
}

const HUNK = /^@@ -(\d+)(?:,(\d+))? \+(\d+)(?:,(\d+))? @@(?:\s.*)?$/;
const ESCAPES: Record<string, number> = { a: 7, b: 8, t: 9, n: 10, v: 11, f: 12, r: 13, '"': 34, "\\": 92 };

function fail(line: number, why: string): never {
	throw new Error(`diff 格式错误（第 ${line + 1} 行）：${why}`);
}

/** 解析 git 的 C 风格引号路径；返回值与闭合引号之后的下标 */
function unquote(s: string, start: number, line: number): { value: string; end: number } {
	const bytes: number[] = [];
	for (let i = start + 1; i < s.length;) {
		const c = s[i]!;
		if (c === '"') return { value: Buffer.from(bytes).toString("utf8"), end: i + 1 };
		if (c !== "\\") {
			const ch = String.fromCodePoint(s.codePointAt(i)!);
			bytes.push(...Buffer.from(ch, "utf8"));
			i += ch.length;
			continue;
		}
		const octal = /^[0-7]{3}/.exec(s.slice(i + 1, i + 4));
		if (octal) {
			bytes.push(parseInt(octal[0], 8) & 0xff);
			i += 4;
			continue;
		}
		const b = ESCAPES[s[i + 1] ?? ""];
		if (b === undefined) fail(line, "无法识别的路径转义");
		bytes.push(b);
		i += 2;
	}
	return fail(line, "引号路径未闭合");
}

function checkPath(path: string, line: number): string {
	if (path === "" || path.startsWith("/") || path.split("/").includes("..")) fail(line, "非法路径");
	return path;
}

function stripPrefix(path: string, prefix: "a/" | "b/", line: number): string {
	if (!path.startsWith(prefix)) fail(line, `路径缺少 ${prefix} 前缀`);
	return checkPath(path.slice(2), line);
}

/** `--- x` / `+++ x` 一行里的路径；带空格的路径 git 会追加一个制表符 */
function headerPath(rest: string, prefix: "a/" | "b/", line: number): string | null {
	let p: string;
	if (rest.startsWith('"')) p = unquote(rest, 0, line).value;
	else p = rest.replace(/\t.*$/, "");
	return p === "/dev/null" ? null : stripPrefix(p, prefix, line);
}

/** `diff --git a/x b/y`。未加引号且含空格时有歧义，只在两侧同名时能确定 */
function gitLinePaths(rest: string, line: number): [string, string] | undefined {
	if (rest.startsWith('"')) {
		const a = unquote(rest, 0, line);
		const tail = rest.slice(a.end + 1);
		const b = tail.startsWith('"') ? unquote(tail, 0, line).value : tail;
		return [stripPrefix(a.value, "a/", line), stripPrefix(b, "b/", line)];
	}
	const q = rest.indexOf(' "');
	if (q > 0) return [stripPrefix(rest.slice(0, q), "a/", line), stripPrefix(unquote(rest, q + 1, line).value, "b/", line)];
	const half = (rest.length - 1) / 2;
	if (Number.isInteger(half) && rest[half] === " " && rest.slice(2, half) === rest.slice(half + 3)) {
		return [stripPrefix(rest.slice(0, half), "a/", line), stripPrefix(rest.slice(half + 1), "b/", line)];
	}
	const parts = rest.split(" b/");
	if (parts.length === 2) return [stripPrefix(parts[0]!, "a/", line), checkPath(parts[1]!, line)];
	return undefined;
}

export function parseDiff(text: string): DiffFile[] {
	const lines = text.split("\n");
	while (lines.length > 0 && lines[lines.length - 1] === "") lines.pop();
	const files: DiffFile[] = [];
	let i = 0;
	while (i < lines.length) {
		if (!lines[i]!.startsWith("diff --git ")) fail(i, "缺少 diff --git 头");
		const start = i;
		const fromGit = gitLinePaths(lines[i]!.slice(11), i);
		i++;
		const f: DiffFile = { oldPath: null, newPath: null, status: "modified", binary: false, modeChanged: false, noNewlineAtEnd: false, hunks: [] };
		let moveFrom: string | undefined;
		let moveTo: string | undefined;
		let minus: string | null | undefined;
		let plus: string | null | undefined;
		for (; i < lines.length; i++) {
			const l = lines[i]!;
			let m: RegExpExecArray | null;
			if (l.startsWith("diff --git ") || l.startsWith("@@")) break;
			if ((m = /^old mode (\d+)$/.exec(l))) f.oldMode = m[1]!;
			else if ((m = /^new mode (\d+)$/.exec(l))) f.newMode = m[1]!;
			else if ((m = /^new file mode (\d+)$/.exec(l))) { f.status = "added"; f.newMode = m[1]!; }
			else if ((m = /^deleted file mode (\d+)$/.exec(l))) { f.status = "deleted"; f.oldMode = m[1]!; }
			else if ((m = /^(rename|copy) (from|to) (.+)$/.exec(l))) {
				const raw = m[3]!;
				const p = checkPath(raw.startsWith('"') ? unquote(raw, 0, i).value : raw, i);
				f.status = m[1] === "rename" ? "renamed" : "copied";
				if (m[2] === "from") moveFrom = p;
				else moveTo = p;
			} else if (/^(similarity|dissimilarity) index \d+%$/.test(l) || /^index [0-9a-f]+\.\.[0-9a-f]+( \d+)?$/.test(l)) {
				continue;
			} else if (l.startsWith("--- ") && minus === undefined) minus = headerPath(l.slice(4), "a/", i);
			else if (l.startsWith("+++ ") && minus !== undefined && plus === undefined) plus = headerPath(l.slice(4), "b/", i);
			else if (/^Binary files .+ differ$/.test(l)) f.binary = true;
			else if (l === "GIT binary patch") {
				f.binary = true;
				while (i + 1 < lines.length && !lines[i + 1]!.startsWith("diff --git ")) i++;
			} else fail(i, "无法识别的文件头");
		}
		if ((minus === undefined) !== (plus === undefined)) fail(i, "--- 与 +++ 不成对");

		if (moveFrom !== undefined || moveTo !== undefined) {
			if (moveFrom === undefined || moveTo === undefined) fail(start, "重命名信息不完整");
			f.oldPath = moveFrom;
			f.newPath = moveTo;
		} else {
			const a = minus !== undefined ? minus : fromGit?.[0];
			const b = plus !== undefined ? plus : fromGit?.[1];
			if (a === undefined || b === undefined) fail(start, "无法确定文件路径");
			if (fromGit && ((minus && minus !== fromGit[0]) || (plus && plus !== fromGit[1]))) fail(start, "文件头路径不一致");
			if (minus === null) f.status = "added";
			if (plus === null) f.status = "deleted";
			f.oldPath = f.status === "added" ? null : a;
			f.newPath = f.status === "deleted" ? null : b;
			if (f.oldPath === null && f.newPath === null) fail(start, "两侧都是 /dev/null");
		}
		f.modeChanged = f.oldMode !== undefined && f.newMode !== undefined && f.oldMode !== f.newMode;

		while (i < lines.length && lines[i]!.startsWith("@@")) {
			const m = HUNK.exec(lines[i]!);
			if (!m || minus === undefined) fail(i, "无效的 hunk 头");
			const h: DiffHunk = { oldStart: Number(m[1]), oldLines: Number(m[2] ?? 1), newStart: Number(m[3]), newLines: Number(m[4] ?? 1), lines: [] };
			i++;
			let oldLeft = h.oldLines;
			let newLeft = h.newLines;
			let newLine = h.newStart;
			// 只按 hunk 头声明的行数消费：内容里形如 "--- a/x" 的行不会被当成文件头
			while (oldLeft > 0 || newLeft > 0) {
				const l = lines[i];
				if (l === undefined) fail(i, "hunk 被截断");
				const tag = l === "" ? " " : l[0];
				if (tag === "\\") { f.noNewlineAtEnd = true; i++; continue; }
				if (tag !== " " && tag !== "+" && tag !== "-") fail(i, "hunk 内容行前缀无效");
				if (tag !== "+") oldLeft--;
				if (tag !== "-") newLeft--;
				if (oldLeft < 0 || newLeft < 0) fail(i, "hunk 行数与声明不符");
				h.lines.push({ kind: tag === "+" ? "add" : tag === "-" ? "del" : "context", text: l.slice(1), newLine });
				if (tag !== "-") newLine++;
				i++;
			}
			while (lines[i]?.startsWith("\\")) { f.noNewlineAtEnd = true; i++; }
			f.hunks.push(h);
		}
		if (minus !== undefined && f.hunks.length === 0) fail(i, "有文件头但没有 hunk");
		files.push(f);
	}
	return files;
}
