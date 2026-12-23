export const C_LIKE = /\.(ts|tsx|js|jsx|mjs|cjs|mts|cts|java|kt|go|rs|c|cc|cpp|h|hpp|cs|swift|scala|php|dart)$/i;
const JS = /\.[mc]?[jt]sx?$/i;

/** 从 i 开始的正则字面量到哪里结束；不是正则返回 -1 */
function regexEnd(text: string, i: number, before: string): number {
	// 前面是 `<`、`}`、名字或右括号时不认：JSX 的闭标签和除号
	if (!/(^|[(,=:[!&|?{;+\-*%>~^\n]|\breturn|\btypeof|\bcase)[ \t]*$/.test(before) || text[i + 1] === ">") return -1;
	let cls = false;
	for (let j = i + 1; j < text.length && text[j] !== "\n"; j++) {
		if (text[j] === "\\") j++;
		else if (text[j] === "[") cls = true;
		else if (text[j] === "]") cls = false;
		else if (text[j] === "/" && !cls) return j + 1;
	}
	return -1;
}

/**
 * 把字符串与注释抹成空格，长度不变：只在真正的代码上动手。
 * holes：带插值的字符串、没闭合的引号原样留着，里面可能有调用。strings：只抹注释。
 */
export function maskCode(text: string, path: string, keep?: "holes" | "strings"): string {
	const hash = !C_LIKE.test(path);
	const js = JS.test(path);
	const out = text.split("");
	const blank = (from: number, to: number) => { for (let i = from; i < to; i++) if (out[i] !== "\n") out[i] = " "; };
	let i = 0;
	while (i < text.length) {
		const rest = text.slice(i, i + 3);
		let end = -1;
		let string = false;
		let open = false;
		if (hash && (rest === '"""' || rest === "'''")) {
			const close = text.indexOf(rest, i + 3);
			end = close < 0 ? text.length : close + 3;
			string = true;
		} else if (hash ? text[i] === "#" : rest.startsWith("//")) {
			const close = text.indexOf("\n", i);
			end = close < 0 ? text.length : close;
		} else if (!hash && rest.startsWith("/*")) {
			const close = text.indexOf("*/", i + 2);
			end = close < 0 ? text.length : close + 2;
		} else if (text[i] === '"' || text[i] === "'" || text[i] === "`") {
			const quote = text[i]!;
			let j = i + 1;
			while (j < text.length && text[j] !== quote && (quote === "`" || text[j] !== "\n")) j += text[j] === "\\" ? 2 : 1;
			open = text[j] !== quote;
			end = Math.min(text.length, j + (open ? 0 : 1));
			string = true;
		} else if (js && text[i] === "/") {
			end = regexEnd(text, i, out.slice(Math.max(0, i - 12), i).join(""));
			string = true;
		}
		if (end < 0) i++;
		else {
			const holes = string && (open || (text[i] === "`" && text.slice(i, end).includes("${")) || (hash && /[fF]/.test(text[i - 1] ?? "") && text.slice(i, end).includes("{")));
			if (!(string && keep === "strings") && !(holes && keep === "holes")) blank(i, end);
			i = end;
		}
	}
	return out.join("");
}
