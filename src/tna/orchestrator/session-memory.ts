/** 人自己开的会话（不是 TNA 派的运行）要带上的记忆：按检出认项目，按派活时同一套规则编译。 */
import { identify, type Identity } from "../evidence/local.ts";
import { ownSessionTask } from "../memory/service.ts";
import type { Ctx } from "../types.ts";
import type { Core } from "./context.ts";
import { buildSessionContext, sessionExpand } from "./prompt.ts";

/** Claude Code 对钩子给的上下文封顶一万字符，超出的只留开头；留出说明的位置 */
const MAX_CHARS = 9000;

export interface SessionInput extends Identity {
	session: string;
	/** 怎么调命令行，例如 tna */
	run: string;
}
export interface SessionMemory { manifestId?: string; count?: number; text?: string }

export function sessionMemory(core: Core, ctx: Ctx, input: SessionInput): SessionMemory {
	const found = core.visibleProjects(ctx).flatMap((project) => project.repos.flatMap((repo) => {
		const source = core.settings.repoSource?.(repo.id);
		const at = source === undefined ? undefined : identify(source);
		if (!at) return [];
		const same = at.commonDir === input.commonDir;
		const cloned = input.origin !== undefined && (input.origin === at.commonDir || input.origin === at.origin);
		return same || cloned ? [{ project: project.id, repo: repo.id, same }] : [];
	}));
	const hits = found.some((f) => f.same) ? found.filter((f) => f.same) : found;
	// 一个仓库挂在好几个项目下就分不清是哪个的：宁可不给
	const [hit] = hits;
	if (!hit || hits.some((h) => h.project !== hit.project)) return {};
	const actor = ctx.actor.id;
	const files = core.settings.repoCheckout?.(hit.repo, "");
	const { sections, manifest } = core.memory.compileFor(ctx, {
		id: ownSessionTask(hit.project, actor), taskType: "session", project: hit.project, goal: "", criteria: [], constraints: [],
		namespaces: ["org", `user:${actor}`, `project:${hit.project}`, `procedural:${hit.project}`], delegator: actor, repos: [hit.repo],
	}, {
		runId: `session:${input.session}`, canExpand: true, maxChars: MAX_CHARS - 3 * input.run.length,
		expandWith: sessionExpand(input.run),
		...(files ? { checkout: { repo: hit.repo, ...files, agent: "claude" } } : {}),
	});
	const body = [sections.instructions, sections.data].filter(Boolean).join("\n\n");
	if (!body) return {};
	const count = manifest.items.filter((i) => i.form !== "native").length;
	return {
		manifestId: manifest.id, count,
		text: buildSessionContext(input.run, manifest.id, body, { count: manifest.excludedCounts.budget + manifest.excludedCounts.relevance, namespace: `project:${hit.project}` }),
	};
}
