/** 最小 CSV 读写（RFC 4180）：只供基线导入与账单导出 */

/** 引号没闭合时返回 undefined：宁可整份拒绝，也不猜哪里断开 */
export function parseCsv(text: string): string[][] | undefined {
	const rows: string[][] = [];
	let row: string[] = [];
	let cell = "";
	let quoted = false;
	const src = text.replace(/^\uFEFF/, "");
	for (let i = 0; i < src.length; i++) {
		const c = src[i]!;
		if (quoted) {
			if (c !== '"') cell += c;
			else if (src[i + 1] === '"') { cell += '"'; i++; }
			else quoted = false;
		} else if (c === '"' && cell === "") quoted = true;
		else if (c === ",") { row.push(cell); cell = ""; }
		else if (c === "\n" || c === "\r") {
			if (c === "\r" && src[i + 1] === "\n") i++;
			row.push(cell);
			rows.push(row);
			row = [];
			cell = "";
		} else cell += c;
	}
	if (quoted) return undefined;
	if (cell !== "" || row.length > 0) rows.push([...row, cell]);
	return rows.filter((r) => r.some((c) => c.trim() !== ""));
}

/** 以 = + - @ 开头的文本会被表格软件当公式执行，前面垫一个单引号 */
const cellOf = (v: string | number): string => {
	const text = typeof v === "string" && /^[=+\-@\t\r]/.test(v) ? `'${v}` : String(v);
	return /[",\r\n]/.test(text) ? `"${text.replaceAll('"', '""')}"` : text;
};
export const toCsv = (rows: readonly (readonly (string | number)[])[]): string => `${rows.map((r) => r.map(cellOf).join(",")).join("\r\n")}\r\n`;
