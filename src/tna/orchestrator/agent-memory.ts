/**
 * agent 在一次运行里查询与记录记忆的服务（PRD §7.4 第 2 条）。
 * 接口只认 runId：任务、租户、委派人都从正在进行的那次运行推出来，agent 说不了自己是谁。
 */
import { TnaError } from "../db.ts";
import type { RunTool } from "../agents/bridge.ts";
import type { ExpandResult } from "../memory/service.ts";
import type { ManifestItem, MemoryLayer, Task } from "../types.ts";
import type { ActiveRun, Core } from "./context.ts";

export const MAX_SEARCHES_PER_RUN = 20;
export const MAX_NOTES_PER_RUN = 20;
const MAX_QUERY_CHARS = 500;
const MAX_NOTE_CHARS = 2000;

/** 接成 agent 工具时用的名字与说明；提示词里引用的是同一组名字 */
export const AGENT_MEMORY_TOOLS = {
	search: { name: "memory_search", description: "按关键词查本任务可见的记忆（约定、决定、做法）。结果带编号，用到时在报告的 cited 里写明" },
	expand: { name: "memory_expand", description: "按编号（如 M3）读取一条记忆的全文；记忆目录里只有标题的条目用它读" },
	note: { name: "memory_note", description: "记一条本任务的笔记，之后的运行也能看到。不要写密钥" },
} as const;

export interface AgentMemoryItem { cite: string; layer: MemoryLayer; form: ManifestItem["form"]; content: string }

export interface AgentMemorySearch {
	items: AgentMemoryItem[];
	/** 直接交给 agent 的文字：参考资料带围栏，伪造不了指令 */
	text: string;
}

export class AgentMemory {
	readonly #core: Core;
	/** 次数上限只为拦住失控的循环，进程重启后重新计也无妨 */
	readonly #searches = new Map<string, number>();

	constructor(core: Core) {
		this.#core = core;
	}

	/** 只认正在进行的那次运行；结束的、作废的、别人的一律当作不存在 */
	#run(runId: string): { task: Task; run: ActiveRun } {
		const core = this.#core;
		if (typeof runId === "string" && runId) {
			for (const tenantId of core.tenantIds()) {
				const row = core.settings.db.get<{ task_id: string }>("SELECT task_id FROM tna_orch_state WHERE tenant_id=? AND json_extract(data, '$.activeRun.runId')=?", tenantId, runId);
				if (!row) continue;
				const task = core.store.find(core.sys(tenantId), row.task_id);
				const run = core.state(tenantId, row.task_id).activeRun;
				if (task && run && task.currentRunId === runId && (task.state === "running" || task.state === "waiting")) return { task, run };
			}
		}
		throw new TnaError("not_found", "没有这次运行，或它已经结束");
	}

	search(runId: string, query: string): AgentMemorySearch {
		const { task, run } = this.#run(runId);
		const wanted = typeof query === "string" ? query.trim().slice(0, MAX_QUERY_CHARS) : "";
		if (!wanted) throw new TnaError("invalid_input", "请给出要查的内容");
		const used = this.#searches.get(runId) ?? 0;
		if (used >= MAX_SEARCHES_PER_RUN) throw new TnaError("forbidden", `本次运行最多查 ${MAX_SEARCHES_PER_RUN} 次记忆`);
		if (this.#searches.size > 1000) this.#searches.clear();
		this.#searches.set(runId, used + 1);
		const { items, sections } = this.#core.memory.loadMore(this.#core.agent(task), run.manifestId, wanted);
		return {
			items: items.map(({ cite, layer, form, content }) => ({ cite, layer, form, content })),
			text: [sections.instructions, sections.data].filter(Boolean).join("\n") || "没有更多相关的记忆",
		};
	}

	expand(runId: string, cite: string): ExpandResult {
		const { task, run } = this.#run(runId);
		return this.#core.memory.expand(this.#core.agent(task), run.manifestId, typeof cite === "string" ? cite.replace(/^\[|\]$/g, "") : "");
	}

	note(runId: string, content: string): { memoryId: string } {
		const { task } = this.#run(runId);
		const { memory } = this.#core;
		const namespace = `working:${runId}`;
		if (typeof content !== "string" || !content.trim() || content.length > MAX_NOTE_CHARS) throw new TnaError("invalid_input", `笔记不能为空，也不能超过 ${MAX_NOTE_CHARS} 字`);
		const mine = memory.store.list(this.#core.sys(task.tenantId), { namespace, status: "active" }).filter((e) => e.subject === undefined);
		if (mine.length >= MAX_NOTES_PER_RUN) throw new TnaError("forbidden", `本次运行最多记 ${MAX_NOTES_PER_RUN} 条笔记`);
		const { entry } = memory.write(this.#core.agent(task), {
			namespace, layer: "working", content, onBehalfOf: task.ownership.delegator,
			source: { kind: "agent_inferred", ref: `task:${task.id}#${runId}`, author: this.#core.agent(task).actor.id },
		});
		return { memoryId: entry.id };
	}

	/** 本机 agent 经 MCP 用的三个工具，绑定在这一次运行上 */
	tools(runId: string): RunTool[] {
		const one = (key: string, description: string) => ({ type: "object", properties: { [key]: { type: "string", description } }, required: [key], additionalProperties: false });
		const { search, expand, note } = AGENT_MEMORY_TOOLS;
		return [
			{ ...search, inputSchema: one("query", "关键词"), call: (i) => this.search(runId, String(i.query ?? "")).text },
			{ ...expand, inputSchema: one("cite", "编号，如 M3"), call: (i) => this.expand(runId, String(i.cite ?? "")).rendered },
			{ ...note, inputSchema: one("content", "笔记内容"), call: (i) => {
				this.note(runId, String(i.content ?? ""));
				return "已记下";
			} },
		];
	}
}
