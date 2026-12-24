/**
 * 「越用越懂」的那一组能力的门面：冷启动导入、契约模板、技能、路由策略、审阅沉淀、校准。
 * TnaApp 只在几个挂钩处调用这里；接口层经 app.learning 使用，命令都自己检查权限。
 */
import { sha256, TnaError } from "../db.ts";
import type { MemoryInput } from "../memory/gate.ts";
import { importProject, runBatch } from "../memory/importer.ts";
import { restatedIn } from "../memory/quality.ts";
import { parseRequirements, requirementMemories } from "../memory/requirements-import.ts";
import type { Ctx, InboxItem, MemoryEntry, PolicyProposal, Task, TaskEvent } from "../types.ts";
import { AgentMemory } from "./agent-memory.ts";
import { Calibration } from "./calibration.ts";
import type { MessageInput, MessageResult, ProjectConfig } from "./commands.ts";
import type { Core } from "./context.ts";
import { PolicyLab } from "./policy-lab.ts";
import { fromComment, fromProposal, proposeFromReview } from "./review-memory.ts";
import { Skills } from "./skills.ts";

export interface MemoryOutcome { memory: MemoryEntry; superseded?: string; rerun: boolean }
/** 会牵动重跑的记忆命令仍归 TnaApp */
export interface MemoryCommands {
	confirmMemory(ctx: Ctx, memoryId: string): MemoryOutcome;
	correctMemory(ctx: Ctx, memoryId: string, content: string): MemoryOutcome;
	writeMemory(ctx: Ctx, input: MemoryInput): MemoryOutcome;
	staleMemory(ctx: Ctx, memoryId: string, replacementId?: string): { memory: MemoryEntry; rerun: boolean };
}

export interface ImportSummary {
	/** 仓库 id；上传的文档是 "@upload"，历史需求是 "@history" */
	source: string;
	rev: string;
	/** 读了多少个文件（历史需求是多少条） */
	read: number;
	created: number;
	replacing: number;
	withdrawn: number;
	skipped: number;
	rejected: { path: string; reason: string }[];
	/** 文档里已经没有、但还在使用的条目 */
	vanishedIds: string[];
	by: string;
	at: number;
}

export interface BatchItem { id: string; action: "confirm" | "reject" | "stale" | "keep"; content?: string }

const SCHEMA = `
CREATE TABLE tna_imports (tenant_id TEXT NOT NULL, project TEXT NOT NULL, source TEXT NOT NULL, at INTEGER NOT NULL, summary TEXT NOT NULL, PRIMARY KEY (tenant_id, project, source)) STRICT;
`;
const UPLOAD = "@upload";
const HISTORY = "@history";
const MAX_REJECTED = 50;

export class Learning {
	readonly agentMemory: AgentMemory;
	readonly skills: Skills;
	readonly policies: PolicyLab;
	readonly calibration: Calibration;
	readonly #core: Core;
	readonly #commands: MemoryCommands;

	constructor(core: Core, commands: MemoryCommands) {
		this.#core = core;
		this.#commands = commands;
		core.settings.db.migrate([{ id: "orch-learning-1", sql: SCHEMA }]);
		this.agentMemory = new AgentMemory(core);
		this.skills = new Skills(core);
		this.policies = new PolicyLab(core);
		this.calibration = new Calibration(core);
	}

	get templates() { return this.#core.templates; }

	#owned(ctx: Ctx, projectId: string, what: string): ProjectConfig {
		const project = this.#core.visibleProjects(ctx).find((p) => p.id === projectId);
		if (!project) throw new TnaError("not_found", "项目不存在");
		if (!project.owners.includes(ctx.actor.id)) throw new TnaError("forbidden", `只有项目负责人可以${what}`);
		return project;
	}

	// ───────────── 冷启动导入 ─────────────

	#record(ctx: Ctx, project: string, summary: Omit<ImportSummary, "by" | "at">): ImportSummary {
		const full: ImportSummary = { ...summary, rejected: summary.rejected.slice(0, MAX_REJECTED), by: ctx.actor.id, at: this.#core.now() };
		this.#core.settings.db.run("INSERT INTO tna_imports (tenant_id, project, source, at, summary) VALUES (?,?,?,?,?) ON CONFLICT (tenant_id, project, source) DO UPDATE SET at=excluded.at, summary=excluded.summary",
			ctx.tenantId, project, full.source, full.at, JSON.stringify(full));
		return full;
	}

	/** 扫项目的仓库（缺省全部）。反复跑不会重复：没变的跳过，改过的提议取代 */
	async importRepos(ctx: Ctx, projectId: string, repos?: string[]): Promise<ImportSummary[]> {
		const project = this.#owned(ctx, projectId, "导入项目约定");
		const wanted = repos ?? project.repos.map((r) => r.id);
		if (wanted.some((id) => !project.repos.some((r) => r.id === id))) throw new TnaError("not_found", "仓库不存在");
		const plain: Ctx = { tenantId: ctx.tenantId, actor: ctx.actor };
		const out: ImportSummary[] = [];
		for (const repo of wanted) {
			const snapshot = await this.#core.settings.readRepo(repo);
			out.push(this.#core.tx(() => {
				const r = importProject(this.#core.memory, plain, { project: projectId, repo, rev: snapshot.rev.slice(0, 12), files: snapshot.files, complete: snapshot.skipped.length === 0 });
				return this.#record(plain, projectId, {
					source: repo, rev: snapshot.rev, read: snapshot.files.length, created: r.created.length, replacing: r.replacing, withdrawn: r.withdrawn, skipped: r.skipped,
					rejected: [...r.rejected, ...snapshot.skipped], vanishedIds: r.vanished.map((e) => e.id),
				});
			}));
		}
		return out;
	}

	importDocuments(ctx: Ctx, projectId: string, files: { path: string; text: string }[]): ImportSummary {
		return this.#core.once(ctx, "importDocuments", { projectId, files }, (plain) => {
			this.#owned(plain, projectId, "导入项目约定");
			const rev = sha256(JSON.stringify(files)).slice(0, 12);
			const r = importProject(this.#core.memory, plain, { project: projectId, repo: UPLOAD, rev, files });
			return this.#record(plain, projectId, {
				source: UPLOAD, rev, read: files.length, created: r.created.length, replacing: r.replacing, withdrawn: r.withdrawn, skipped: r.skipped, rejected: r.rejected, vanishedIds: r.vanished.map((e) => e.id),
			});
		});
	}

	/** 历史需求只提炼反复出现的验收标准与写明了意思的术语，需求正文不入库 */
	importRequirements(ctx: Ctx, projectId: string, input: { file: string; format: "csv" | "json"; text: string }): ImportSummary {
		return this.#core.once(ctx, "importRequirements", { projectId, input: sha256(JSON.stringify(input)) }, (plain) => {
			this.#owned(plain, projectId, "导入历史需求");
			const items = parseRequirements(input.format, input.text);
			const { memory } = this.#core;
			const known = new Set(memory.store.list(plain, { namespace: `project:${projectId}` }).map((e) => `${e.subject ?? ""}\0${e.content}`));
			let created = 0;
			let skipped = 0;
			const rejected: ImportSummary["rejected"] = [];
			for (const m of requirementMemories(projectId, input.file, input.text, items)) {
				// 被拒绝过的也算见过：再导一次不该又冒出来
				if (known.has(`${m.subject ?? ""}\0${m.content}`)) {
					skipped++;
					continue;
				}
				try {
					memory.propose(plain, m);
					created++;
				} catch (err) {
					if (!(err instanceof TnaError) || err.code !== "gate_rejected") throw err;
					rejected.push({ path: input.file, reason: err.message });
				}
			}
			return this.#record(plain, projectId, { source: HISTORY, rev: sha256(input.text).slice(0, 12), read: items.length, created, replacing: 0, withdrawn: 0, skipped, rejected, vanishedIds: [] });
		});
	}

	/** 导入页要的全部：每个来源上次导入的结果、等确认的初稿、文档里已经消失的条目 */
	imports(ctx: Ctx, projectId: string): { imports: ImportSummary[]; pending: MemoryEntry[]; vanished: MemoryEntry[] } {
		this.#owned(ctx, projectId, "查看导入");
		const imports = this.#core.settings.db.all<{ summary: string }>("SELECT summary FROM tna_imports WHERE tenant_id=? AND project=? ORDER BY source", ctx.tenantId, projectId).map((r) => JSON.parse(r.summary) as ImportSummary);
		const entries = this.#core.memory.list(ctx, { namespace: `project:${projectId}` });
		const gone = new Set(imports.flatMap((i) => i.vanishedIds));
		return {
			imports, pending: entries.filter((e) => e.status === "proposed" && e.source.kind === "document"),
			vanished: entries.filter((e) => gone.has(e.id) && e.status === "active"),
		};
	}

	// ───────────── 批量处理与矛盾 ─────────────

	/** 逐条生效，一条不成不影响别的 */
	batch(ctx: Ctx, items: readonly BatchItem[]): ReturnType<typeof runBatch> {
		const plain: Ctx = { tenantId: ctx.tenantId, actor: ctx.actor };
		return runBatch(items, ({ id, action, content }) => {
			if (action === "confirm") {
				const text = content?.trim();
				const same = text === undefined || this.#core.memory.get(plain, id).content === text;
				if (same) this.#commands.confirmMemory(plain, id);
				else this.#commands.correctMemory(plain, id, text);
			} else if (action === "reject") this.#core.memory.reject(plain, id);
			else if (action === "stale") this.#commands.staleMemory(plain, id);
			else this.#core.memory.keep(plain, id);
		});
	}

	/** 两条可能矛盾的记忆由人选一条，或者说明两条都对 */
	resolveConflict(ctx: Ctx, noticeId: string, keep: "new" | "old" | "both", scope?: string): { rerun: boolean } {
		return this.#core.once(ctx, "resolveConflict", { noticeId, keep, scope }, (plain) => {
			const { memory } = this.#core;
			const notice = memory.notices(plain).find((n) => n.id === noticeId);
			if (!notice) throw new TnaError("not_found", "通知不存在");
			if (notice.kind !== "possible_conflict") throw new TnaError("invalid_transition", "这条通知不需要选择");
			const { memoryId, otherId } = notice;
			let rerun = false;
			if (keep === "both") {
				// 「两条都对」会替所有收到通知的人关掉它，要能管这一层的人才算数
				memory.keep(plain, memoryId);
				// 都对但各管一摊：把后写那条的适用范围写进它的正文，agent 看得到
				if (scope) rerun = this.#commands.correctMemory(plain, memoryId, `${memory.get(plain, memoryId).content}（只适用于：${scope}）`).rerun;
			} else {
				const [winner, loser] = keep === "new" ? [memoryId, otherId] : [otherId, memoryId];
				rerun = this.#commands.staleMemory(plain, loser, winner).rerun;
			}
			memory.store.closePair(plain.tenantId, memoryId, otherId);
			return { rerun };
		});
	}

	// ───────────── 审阅沉淀 ─────────────

	rememberComment(ctx: Ctx, taskId: string, commentId: string, content?: string): MemoryOutcome {
		return this.#core.once(ctx, "rememberComment", { taskId, commentId, content }, (plain) => this.#commands.writeMemory(plain, fromComment(this.#core, plain, taskId, commentId, content)));
	}

	/** 确认一条 kind=memory 的提议。由调用方在同一事务里结掉提议 */
	acceptMemoryProposal(ctx: Ctx, p: PolicyProposal, content?: string): MemoryOutcome {
		const project = this.#core.projectOfRepo(ctx.tenantId, p.repo);
		if (!project?.owners.includes(ctx.actor.id)) throw new TnaError("forbidden", "只有项目负责人可以确认项目记忆");
		return this.#commands.writeMemory(ctx, fromProposal(this.#core, p, content));
	}

	// ───────────── 挂钩 ─────────────

	/** 事件提交后的观察。它们都只是建议或计数：出错只记日志，不影响主流程 */
	onEvent(e: TaskEvent): void {
		const { type } = e.body;
		if (type !== "contract.confirmed" && type !== "task.accepted" && type !== "changes.requested") return;
		try {
			const task = this.#core.store.find(this.#core.sys(e.tenantId), e.taskId);
			if (!task) return;
			this.#core.tx(() => {
				// 自动确认的不算人认可了模板
				if (type === "contract.confirmed") { if (!(e.body.type === "contract.confirmed" && e.body.auto)) this.#core.templates.onConfirmed(task); }
				else if (type === "task.accepted") this.skills.onAccepted(task);
				else {
					proposeFromReview(this.#core, e);
					if (e.body.type === "changes.requested" && e.actor.kind === "human") this.#observe({ tenantId: e.tenantId, actor: e.actor }, e.body.summary, task.project, `review:${task.id}#${e.seq}`, e.at);
				}
			});
		} catch (err) {
			console.error("[tna] 从任务事件里学习时出错", err instanceof Error ? err.name : typeof err);
		}
	}

	/** 人又说了一遍已经入库的话：记一次「重复解释」 */
	#observe(ctx: Ctx, text: string, project: string | undefined, source: string, before: number): void {
		const spaces = new Set(["org", `user:${ctx.actor.id}`, ...(project ? [`project:${project}`, `procedural:${project}`] : [])]);
		// 这条消息自己刚教会的不算
		const known = this.#core.memory.list(ctx, { status: "active" }).filter((e) => spaces.has(e.namespace) && e.createdAt < before);
		for (const id of restatedIn(text, known)) this.#core.memory.store.addRestatement(ctx.tenantId, id, source, ctx.actor.id);
	}

	observeMessage(ctx: Ctx, input: MessageInput, result: MessageResult, before: number): void {
		try {
			const project = result.taskId ? this.#core.store.find(ctx, result.taskId)?.project : input.project;
			this.#core.tx(() => this.#observe({ tenantId: ctx.tenantId, actor: ctx.actor }, input.text, project, `msg:${result.messageId}`, before));
		} catch (err) {
			console.error("[tna] 统计重复解释时出错", err instanceof Error ? err.name : typeof err);
		}
	}

	sweep(): void {
		try {
			this.calibration.sweep();
		} catch (err) {
			console.error("[tna] 校准投放失败", err);
		}
	}

	// ───────────── 收件箱 ─────────────

	/** 给项目负责人的模板提议，挂在最近那个作依据的任务上 */
	inboxProposals(ctx: Ctx): { id: string; task: Task; ask: string; since: number }[] {
		return this.#core.visibleProjects(ctx).filter((p) => p.owners.includes(ctx.actor.id)).flatMap((p) => this.#core.templates.openProposals(ctx.tenantId, p.id)).flatMap((p) => {
			const task = this.#core.store.find(ctx, p.evidenceTaskIds.at(-1) ?? "");
			return task ? [{ id: `template:${p.id}`, task, since: p.createdAt, ask: p.proposedBy === "orchestrator" ? `最近 ${p.evidenceTaskIds.length} 个 ${p.taskType} 任务的契约很像，建议存成模板` : `${p.proposedBy} 提议把这份契约存成 ${p.taskType} 的模板` }] : [];
		});
	}

	/** 套了模板又没有疑问的契约可以就地一键确认；要确认的内容随条目给出，不让人盲点 */
	quickConfirm(item: InboxItem, task: Task | undefined): InboxItem {
		const draft = task?.draft;
		if (!item.id.startsWith("contract:") || task?.state !== "clarifying" || !draft?.origin.templateId || draft.openQuestions.length > 0) return item;
		return { ...item, quickConfirm: { expectedVersion: task.version, template: draft.origin.templateName ?? draft.origin.templateId, criteria: draft.contract.criteria.map((c) => c.text), constraints: draft.contract.constraints } };
	}
}
