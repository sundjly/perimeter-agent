import type { Ctx, MemoryEntry } from "../types.ts";
import { TnaError, type TnaErrorCode } from "../db.ts";
import { tokenize, type SourceState } from "./compiler.ts";
import { configFacts } from "./config-facts.ts";
import { cleanText } from "./gate.ts";
import type { MemoryService } from "./service.ts";

/** 冷启动：把仓库里的约定文档切成规则粒度的候选记忆，全部待负责人确认 */

export interface ImportRequest {
	project: string;
	files: { path: string; text: string }[];
	rev: string;
	/** 文档属于哪个仓库；不同仓库的同名文件不能混在一起 */
	repo?: string;
	/** files 已是该仓库的全部约定文档：以前导入过、现在找不到的文件按删除处理 */
	complete?: boolean;
}

export interface ImportResult {
	created: MemoryEntry[];
	/** created 里要取代旧版本的 */
	replacing: number;
	/** 文档里已经没有、但仍在使用的条目：该不该作废由负责人决定 */
	vanished: MemoryEntry[];
	/** 还没人确认就从文档里消失或改写了的提议，已撤回 */
	withdrawn: number;
	/** 此前已导入过（含已拒绝、已过期的） */
	skipped: number;
	rejected: { path: string; reason: string }[];
}

export interface Chunk {
	/** 带标题路径的候选内容 */
	content: string;
	quote: string;
	/** 配置项的键：同一项改了值也认得出来 */
	key?: string;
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

const headingOf = (content: string): string => /^(.*?)：/.exec(content)?.[1] ?? "";

/** 是不是同一条规则的新旧两版：同一标题下大半用词相同，或（标题改了）几乎全同 */
function similarity(a: string, b: string): number {
	const [x, y] = [tokenize(a), tokenize(b)];
	let shared = 0;
	for (const t of x) if (y.has(t)) shared++;
	const score = shared / Math.max(1, x.size + y.size - shared);
	return score >= (headingOf(a) === headingOf(b) ? 0.4 : 0.7) ? score : 0;
}

/** 配置类文件按项提取，其余按标题与列表项切；.mdc 开头的元数据不是规则 */
function chunksOf(path: string, text: string): Chunk[] {
	const seen = new Set<string>();
	return (configFacts(path, text) ?? splitMarkdown(path.endsWith(".mdc") ? text.replace(/^---\r?\n[\s\S]*?\n---\r?\n/, "") : text))
		.map((c) => ({ ...c, content: cleanText(c.content) })).filter((c) => !seen.has(c.content) && seen.add(c.content));
}

/** 本次运行检出的仓库。读到 null = 没有这个文件，undefined = 读不到（不下结论） */
export interface Checkout {
	repo: string;
	/** 执行这次运行的 agent 的驱动类型；不填 = 不知道它自己读什么 */
	agent?: string;
	/** 工作区里的文件：agent 实际读到的 */
	read(path: string): string | null | undefined;
	/** 仓库 HEAD 里的文件：判断来源改没改过 */
	head(path: string): string | null | undefined;
}

const NATIVE_MAX = 32 * 1024;

/** 各驱动不用我们给、自己就放进上下文的说明文件（只算仓库根目录的） */
function nativeFiles({ agent, read }: Checkout): [string, string][] {
	const present = (path: string): [string, string][] => {
		const text = read(path);
		return typeof text === "string" ? [[path, text]] : [];
	};
	// codex 与 pi 超过 32 KiB 会截断，截掉的部分 agent 看不到
	const whole = (files: [string, string][]) => files.filter(([, text]) => Buffer.byteLength(text) <= NATIVE_MAX);
	if (agent === "claude") return [...present("CLAUDE.md"), ...present(".claude/CLAUDE.md")];
	if (agent === "codex") return read("AGENTS.override.md") === null ? whole(present("AGENTS.md")) : [];
	if (agent === "pi") return whole(read("AGENTS.md") === null ? present("CLAUDE.md") : present("AGENTS.md"));
	return [];
}

/** 从本仓库文档导入的条目：agent 是否自己会读到、来源里是否还有这句话 */
export function sourceStates(entries: readonly MemoryEntry[], checkout: Checkout): Map<string, SourceState> {
	const out = new Map<string, SourceState>();
	const prefix = `doc:${checkout.repo}/`;
	const mine = entries.filter((e) => e.source.kind === "document" && e.source.ref.startsWith(prefix) && (e.status === "active" || e.status === "proposed") && !e.supersededBy);
	if (mine.length === 0) return out;
	const contents = (path: string, text: string) => new Set(chunksOf(path, text).map((c) => c.content));
	const native = nativeFiles(checkout).map(([path, text]) => [path, contents(path, text)] as const);
	const heads = new Map<string, Set<string> | undefined>();
	for (const e of mine) {
		const path = e.source.ref.slice(prefix.length).replace(/@[^@]*$/, "");
		if (!heads.has(path)) {
			const text = checkout.head(path);
			heads.set(path, text === undefined ? undefined : contents(path, text ?? ""));
		}
		const now = heads.get(path);
		if (now && !now.has(e.content)) out.set(e.id, { outdated: true });
		else {
			const own = native.find(([, has]) => has.has(e.content));
			out.set(e.id, own ? { native: own[0] } : {});
		}
	}
	return out;
}

/** 导入可以反复跑：没变的跳过，改过的提议取代旧条目，消失的报给负责人 */
export function importProject(service: MemoryService, ctx: Ctx, request: ImportRequest): ImportResult {
	const { project, rev, repo } = request;
	const namespace = `project:${project}`;
	const prefix = `doc:${repo ? `${repo}/` : ""}`;
	const pathOf = (e: MemoryEntry): string => e.source.ref.slice(prefix.length).replace(/@[^@]*$/, "");
	const all = new Map(service.store.list(ctx, { namespace }).map((e) => [e.id, e]));
	const known = new Map<string, MemoryEntry[]>();
	for (const e of all.values()) {
		if (e.source.kind === "document" && e.source.ref.startsWith(prefix)) known.set(pathOf(e), [...(known.get(pathOf(e)) ?? []), e]);
	}
	const result: ImportResult = { created: [], replacing: 0, vanished: [], withdrawn: 0, skipped: 0, rejected: [] };
	const files = [...request.files];
	if (request.complete) for (const path of known.keys()) if (!files.some((f) => f.path === path)) files.push({ path, text: "" });

	for (const file of files) {
		const ref = `${prefix}${file.path}@${rev}`;
		const before = known.get(file.path) ?? [];
		const chunks = chunksOf(file.path, file.text);
		const seen = new Set(chunks.map((c) => c.content));
		const live = (e: MemoryEntry): boolean => !e.supersededBy && (e.status === "active" || e.status === "proposed");
		// 被文档新版本取代过的旧话不算「已导入」：文档改回去时要能再提出来；被人改写过的仍算
		const same = new Set(before.filter((e) => !e.supersededBy || all.get(e.supersededBy)?.source.kind !== "document").map((e) => e.content));
		const fresh = chunks.filter((c) => !same.has(c.content));
		result.skipped += chunks.length - fresh.length;

		const pendingFor = new Map(before.filter((e) => e.status === "proposed" && e.supersedes).map((e) => [e.supersedes!, e]));
		const orphans = before.filter((e) => live(e) && !seen.has(e.content));
		const candidates = new Set(orphans.filter((e) => !pendingFor.has(e.id)));
		const taken = new Set<MemoryEntry>();
		for (const chunk of fresh) {
			const old = chunk.key === undefined ? best(chunk.content, [...candidates]) : [...candidates].find((e) => e.tags.includes(`config:${chunk.key}`));
			try {
				const input = {
					namespace, layer: "project" as const, content: chunk.content, source: { kind: "document" as const, ref, quote: chunk.quote },
					...(chunk.key ? { tags: [`config:${chunk.key}`] } : {}),
				};
				const target = old?.status === "proposed" ? old.supersedes : old?.id;
				const { entry } = target ? service.proposeReplacement(ctx, input, target) : service.propose(ctx, input);
				if (old) {
					candidates.delete(old);
					taken.add(old);
				}
				if (old?.status === "proposed") {
					service.reject(ctx, old.id);
					result.withdrawn++;
				}
				// 不同文件里的同一句话会被去重成同一条
				if (result.created.some((c) => c.id === entry.id) || entry.source.ref !== ref) result.skipped++;
				else {
					result.created.push(entry);
					if (target) result.replacing++;
				}
			} catch (err) {
				if (!(err instanceof TnaError) || err.code !== "gate_rejected") throw err;
				result.rejected.push({ path: file.path, reason: err.message });
			}
		}
		for (const e of orphans) {
			const pending = pendingFor.get(e.id);
			// 已有一条提议等着取代它，不算消失
			if (taken.has(e) || (pending && (taken.has(pending) || !orphans.includes(pending)))) continue;
			if (e.status === "active") result.vanished.push(e);
			else {
				service.reject(ctx, e.id);
				result.withdrawn++;
			}
		}
	}
	return result;
}

function best(content: string, candidates: MemoryEntry[]): MemoryEntry | undefined {
	let found: MemoryEntry | undefined;
	let top = 0;
	for (const e of candidates) {
		const score = similarity(content, e.content);
		if (score > top) [found, top] = [e, score];
	}
	return found;
}

/** 逐条生效，失败的单独报告 */
export function runBatch<T extends { id: string }>(items: readonly T[], fn: (item: T, index: number) => unknown): { done: string[]; failed: { id: string; code: TnaErrorCode; message: string }[] } {
	const done: string[] = [];
	const failed: { id: string; code: TnaErrorCode; message: string }[] = [];
	for (const [i, item] of items.entries()) {
		try {
			fn(item, i);
			done.push(item.id);
		} catch (err) {
			if (!(err instanceof TnaError)) throw err;
			failed.push({ id: item.id, code: err.code, message: err.message });
		}
	}
	return { done, failed };
}

/** 负责人批量确认 */
export function confirmBatch(service: MemoryService, ctx: Ctx, ids: string[]): { confirmed: string[]; failed: { id: string; code: TnaErrorCode }[] } {
	const { done, failed } = runBatch(ids.map((id) => ({ id })), ({ id }) => service.confirm(ctx, id));
	return { confirmed: done, failed: failed.map(({ id, code }) => ({ id, code })) };
}
