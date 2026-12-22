import type { Ctx, MemoryEntry } from "../types.ts";
import { TnaError, type TnaErrorCode } from "../db.ts";
import { cleanText } from "./gate.ts";
import type { MemoryService } from "./service.ts";

/** 冷启动：把仓库里的约定文档切成规则粒度的候选记忆，全部待负责人确认 */

export interface ImportRequest {
	project: string;
	files: { path: string; text: string }[];
	rev: string;
}

export interface ImportResult {
	created: MemoryEntry[];
	/** 此前已导入过（含已拒绝、已过期的） */
	skipped: number;
	rejected: { path: string; reason: string }[];
}

export interface Chunk {
	/** 带标题路径的候选内容 */
	content: string;
	quote: string;
}

const MIN_CHARS = 8;
const MAX_CHARS = 1500;

/** 按标题与列表项切分；代码块跟随它前面的那一条 */
export function splitMarkdown(text: string): Chunk[] {
	const chunks: Chunk[] = [];
	const headings: string[] = [];
	let buf: string[] = [];
	let inCode = false;
	const flush = (): void => {
		const quote = buf.join("\n").trim();
		buf = [];
		const body = quote
			.replace(/!\[[^\]]*\]\([^)]*\)/g, "")
			.replace(/\[([^\]]*)\]\([^)]*\)/g, "$1")
			.replace(/^\s*(?:[-*+]|\d+[.)])\s+/, "")
			.trim();
		if ([...body].length < MIN_CHARS || /^[|<]/.test(body)) return;
		const path = headings.filter(Boolean).join(" > ");
		const chars = [...`${path ? `${path}：` : ""}${body}`];
		chunks.push({ content: chars.slice(0, MAX_CHARS).join(""), quote: [...quote].slice(0, MAX_CHARS).join("") });
	};
	for (const line of text.replace(/<!--[\s\S]*?-->/g, "").split(/\r?\n/)) {
		if (/^\s*(```|~~~)/.test(line)) {
			inCode = !inCode;
			buf.push(line);
			continue;
		}
		if (inCode) {
			buf.push(line);
			continue;
		}
		const heading = /^(#{1,6})\s+(.*?)\s*#*$/.exec(line);
		if (heading) {
			flush();
			const depth = heading[1]!.length;
			headings.length = depth - 1;
			headings[depth - 1] = heading[2]!;
		} else if (/^(?:[-*+]|\d+[.)])\s+/.test(line)) {
			flush();
			buf.push(line);
		} else if (line.trim() === "") {
			// 空行结束段落；紧随其后的代码块仍归属本段
			if (buf.length > 0 && !/[:：]\s*$/.test(buf.at(-1)!)) flush();
		} else {
			buf.push(line);
		}
	}
	flush();
	return chunks;
}

const docKey = (path: string, content: string): string => `${path}\n${content}`;

export function importProject(service: MemoryService, ctx: Ctx, request: ImportRequest): ImportResult {
	const { project, rev } = request;
	const namespace = `project:${project}`;
	const seen = new Set<string>();
	for (const e of service.store.list(ctx, { namespace })) {
		// 条目内容从不原地修改，看当前内容即可
		if (e.source.kind === "document") seen.add(docKey(e.source.ref.replace(/^doc:/, "").replace(/@[^@]*$/, ""), e.content));
	}
	const result: ImportResult = { created: [], skipped: 0, rejected: [] };
	for (const file of request.files) {
		for (const chunk of splitMarkdown(file.text)) {
			const key = docKey(file.path, cleanText(chunk.content));
			if (seen.has(key)) {
				result.skipped++;
				continue;
			}
			seen.add(key);
			try {
				const { entry } = service.propose(ctx, {
					namespace, layer: "project", content: chunk.content,
					source: { kind: "document", ref: `doc:${file.path}@${rev}`, quote: chunk.quote },
				});
				// 不同文件里的同一句话会被去重成同一条
				if (result.created.some((c) => c.id === entry.id) || entry.source.ref !== `doc:${file.path}@${rev}`) result.skipped++;
				else result.created.push(entry);
			} catch (err) {
				if (!(err instanceof TnaError) || err.code !== "gate_rejected") throw err;
				result.rejected.push({ path: file.path, reason: err.message });
			}
		}
	}
	return result;
}

/** 负责人批量确认；逐条生效，失败的单独报告 */
export function confirmBatch(service: MemoryService, ctx: Ctx, ids: string[]): { confirmed: string[]; failed: { id: string; code: TnaErrorCode }[] } {
	const confirmed: string[] = [];
	const failed: { id: string; code: TnaErrorCode }[] = [];
	for (const id of ids) {
		try {
			service.confirm(ctx, id);
			confirmed.push(id);
		} catch (err) {
			if (!(err instanceof TnaError)) throw err;
			failed.push({ id, code: err.code });
		}
	}
	return { confirmed, failed };
}
