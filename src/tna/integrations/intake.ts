/** 外部来的事情变成任务：CI 与告警建修复任务，带标签的 issue 建需求。外部内容只当资料。 */
import { hashOf } from "../db.ts";
import { INPUT_LIMITS } from "../orchestrator/commands.ts";
import { clip, type Core, isParent } from "../orchestrator/context.ts";
import { cancelTask, createTriggered, draftTask, externalBackground } from "../orchestrator/messages.ts";
import type { Task, TaskEventBody } from "../types.ts";
import type { RequirementConfig } from "./config.ts";
import type { Incident, IssueSnapshot } from "./events.ts";
import type { IntegrationStore, LinkRow } from "./store.ts";

const terminal = (task: Task): boolean => task.state === "accepted" || task.state === "cancelled";
const unconfirmed = (task: Task): boolean => task.state === "draft" || task.state === "clarifying";
const notStarted = (task: Task): boolean => unconfirmed(task) || (task.state === "ready" && task.runs === 0 && !isParent(task));

const note = (core: Core, tenantId: string, taskId: string, text: string, url?: string) =>
	core.append(tenantId, core.sys(tenantId).actor, taskId, { type: "origin.noted", text, ...(url ? { url } : {}) });

/** 修好了但还没合并时，同一个问题再报一次不另建任务 */
const ongoing = (task: Task): boolean => !terminal(task) || (task.state === "accepted" && (task.pullRequests ?? []).some((p) => p.state === "open"));

export function applyIncident(core: Core, store: IntegrationStore, at: { tenantId: string; source: string; project: string }, incident: Incident): void {
	const { tenantId, source } = at;
	const created = core.tx((): Task | undefined => {
		const seen = store.incident(tenantId, source, incident.key);
		const task = seen && core.store.find(core.sys(tenantId), seen.task_id);
		if (incident.status === "resolved") {
			if (!task || terminal(task)) return undefined;
			if (unconfirmed(task)) cancelTask(core, core.sys(tenantId), task, "来源报告已经恢复，还没确认的任务自动取消");
			else note(core, tenantId, task.id, `来源报告已经恢复：${incident.title}`, incident.url);
			return undefined;
		}
		if (task && ongoing(task)) {
			// 告警系统会定时重发同一条，只在又发生了一次时记
			if (seen!.occurrence === incident.occurrence) return undefined;
			store.saveIncident(tenantId, source, incident.key, task.id, incident.occurrence);
			note(core, tenantId, task.id, `又发生了一次：${incident.title}`, incident.url);
			return undefined;
		}
		// 任务已经了结之后，对同一次发生的重发不再开新任务
		if (seen?.occurrence === incident.occurrence) return undefined;
		const next = createTriggered(core, tenantId, {
			source, deliveryId: hashOf([incident.key, incident.occurrence]), project: at.project, title: clip(incident.title, INPUT_LIMITS.title - 1), body: clip(incident.body, INPUT_LIMITS.text - 1),
			...(incident.url ? { url: incident.url } : {}),
			origin: { provider: incident.provider, kind: incident.kind, key: incident.key, label: incident.label, ...(incident.url ? { url: incident.url } : {}) },
		});
		store.saveIncident(tenantId, source, incident.key, next.id, incident.occurrence);
		return next;
	});
	if (created) void draftTask(core, tenantId, created.id);
}

/** 标题里不能有换行，太长的截断；空标题也要能建 */
const titleOf = (s: IssueSnapshot): string => s.title.replace(/\s+/g, " ").trim() || s.label;

export function applyIssue(core: Core, store: IntegrationStore, cfg: RequirementConfig, s: IssueSnapshot): void {
	const { tenantId } = cfg;
	const closed = s.closed || !s.tagged;
	const title = titleOf(s);
	const redraft = core.tx((): string | undefined => {
		const link = store.link(tenantId, cfg.id, s.key);
		const save = (taskId: string, renew = false) => store.saveLink({ tenantId, source: cfg.id, key: s.key, ref: s.ref, taskId, title, body: s.body, closed, updatedAt: s.updatedAt }, renew);
		const create = (): string => {
			const task = createTriggered(core, tenantId, {
				source: cfg.id, deliveryId: hashOf([s.key, s.updatedAt]), project: cfg.project, title, body: s.body, kind: "requirement", ...(s.url ? { url: s.url } : {}),
				origin: { provider: cfg.provider, kind: "issue", key: s.key, label: s.label, ...(s.url ? { url: s.url } : {}) },
			});
			save(task.id, true);
			return task.id;
		};
		if (!link) return closed ? undefined : create();
		// 投递不保证顺序：比已知的旧就不看
		if (s.updatedAt < link.updated_at) return undefined;
		const task = core.store.find(core.sys(tenantId), link.task_id);
		// 了结之后只有「关了又重开」才算新的一次；自己回写的评论、标签、状态都不会走到这里
		if (!task || terminal(task)) {
			if (link.closed && !closed) return create();
			save(link.task_id);
			return undefined;
		}
		save(task.id);
		if (closed) {
			if (notStarted(task)) cancelTask(core, core.sys(tenantId), task, s.closed ? "来源里的需求已经关闭" : "来源里的需求去掉了标签");
			else if (!link.closed) note(core, tenantId, task.id, s.closed ? "来源里的需求已经关闭；任务已经开工，要不要停由人决定" : "来源里的需求去掉了标签；任务已经开工，要不要停由人决定", s.url);
			return undefined;
		}
		if (title === link.title && s.body === link.body) return undefined;
		if (!unconfirmed(task)) {
			note(core, tenantId, task.id, "来源里的需求改过了；验收标准已经确认，没有跟着变", s.url);
			return undefined;
		}
		core.append(tenantId, core.sys(tenantId).actor, task.id, revise(cfg, task, link, title, s));
		return task.id;
	});
	if (redraft) void draftTask(core, tenantId, redraft);
}

/** 只换掉来自外部的那一段：人在 TNA 里补充的背景、改过的目标都留着 */
function revise(cfg: RequirementConfig, task: Task, link: LinkRow, title: string, s: IssueSnapshot): TaskEventBody {
	const before = externalBackground(cfg.id, link.body, s.url);
	const after = externalBackground(cfg.id, s.body, s.url);
	const now = task.intent.background ?? "";
	return {
		type: "intent.revised", goal: task.intent.goal === link.title ? title : task.intent.goal, title: clip(title, 80),
		background: now.startsWith(before) ? after + now.slice(before.length) : after,
	};
}
