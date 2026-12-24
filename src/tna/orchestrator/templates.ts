/**
 * 契约模板（PRD T-10）：按「任务类型 × 项目」存判据、约束、预算、自主等级与子任务骨架。
 * 来源有三种：项目配置、人保存、系统从连续几次相似的契约里提议。提议只有负责人确认后才生效。
 */
import { TnaError } from "../db.ts";
import type { AutonomyLevel, Budget, Contract, Ctx, ExecutorChoice, Task } from "../types.ts";
import type { ProjectConfig } from "./commands.ts";
import type { Core } from "./context.ts";
import type { ContractTemplate } from "./drafter.ts";

export interface TemplateCriterion {
	text: string;
	check: "machine" | "human";
	/** check=machine 时引用项目配置里的检查；模板里从不存命令 */
	checkId?: string;
	repo?: string;
}

export interface TemplateSubtask {
	key: string;
	/** {goal} 会换成任务目标 */
	goal: string;
	repo: string;
	/** 判据的下标 */
	criteria: number[];
	dependsOn: string[];
	/** 缺省随整份契约 */
	executor?: ExecutorChoice;
}

export interface TemplateBody {
	name: string;
	criteria: TemplateCriterion[];
	constraints: string[];
	budget?: Budget;
	autonomy?: AutonomyLevel;
	subtasks: TemplateSubtask[];
	/** 这些触发来源建的任务直接按模板确认契约，不等人。只有负责人在这里开才算数，配置文件里写的不认 */
	autoConfirm?: { sources: string[]; dailyLimit: number };
}

export interface TemplateConfig extends TemplateBody { taskType: string }

export interface TemplateView extends TemplateBody {
	project: string;
	taskType: string;
	version: number;
	status: "active" | "disabled";
	/** system = 系统提议、人确认的 */
	source: "config" | "human" | "system";
	updatedBy?: string;
	updatedAt?: number;
	/** 用这个模板起草过多少次、其中多少次未改动就确认 */
	usage: { drafted: number; confirmedAsIs: number };
}

export interface TemplateProposal {
	id: string;
	project: string;
	taskType: string;
	body: TemplateBody;
	/** 依据的任务；人直接提交的没有 */
	evidenceTaskIds: string[];
	proposedBy: string;
	createdAt: number;
}

const SCHEMA = `
CREATE TABLE tna_templates (seq INTEGER PRIMARY KEY AUTOINCREMENT, tenant_id TEXT NOT NULL, project TEXT NOT NULL, task_type TEXT NOT NULL, version INTEGER NOT NULL, status TEXT NOT NULL, source TEXT NOT NULL, body TEXT NOT NULL, by_actor TEXT NOT NULL, at INTEGER NOT NULL) STRICT;
CREATE INDEX tna_templates_unit ON tna_templates (tenant_id, project, task_type, seq);
CREATE TABLE tna_template_proposals (tenant_id TEXT NOT NULL, id TEXT NOT NULL, project TEXT NOT NULL, task_type TEXT NOT NULL, body TEXT NOT NULL, evidence TEXT NOT NULL, by_actor TEXT NOT NULL, at INTEGER NOT NULL, status TEXT NOT NULL, resolved_by TEXT, resolved_at INTEGER, PRIMARY KEY (tenant_id, id)) STRICT;
CREATE TABLE tna_template_usage (tenant_id TEXT NOT NULL, task_id TEXT NOT NULL, project TEXT NOT NULL, task_type TEXT NOT NULL, template_id TEXT NOT NULL, as_is INTEGER, PRIMARY KEY (tenant_id, task_id)) STRICT;
`;

const LEVELS: readonly AutonomyLevel[] = ["L0", "L1", "L2", "L3", "L4"];
/** 连续这么多份契约相似才提议 */
export const SIMILAR_RUN = 3;
const SIMILARITY = 0.6;
const MAX_CRITERIA = 12;

/** 系统给每份草案都加的「符合目标」判据只对那一个任务有意义 */
const GOAL_CRITERION = /^结果符合目标：/;
const norm = (s: string): string => s.normalize("NFKC").toLowerCase().replace(/[\s\p{P}]+/gu, "");

interface Row extends Record<string, unknown> {
	project: string; task_type: string; version: number; status: "active" | "disabled" | "removed"; source: "human" | "system"; body: string; by_actor: string; at: number;
}
interface ProposalRow extends Record<string, unknown> { id: string; project: string; task_type: string; body: string; evidence: string; by_actor: string; at: number }

export class Templates {
	readonly #core: Core;

	constructor(core: Core) {
		this.#core = core;
		core.settings.db.migrate([{ id: "orch-templates-1", sql: SCHEMA }]);
	}

	// ───────────── 查询 ─────────────

	#latest(tenantId: string, project: string, taskType: string): Row | undefined {
		return this.#core.settings.db.get<Row>("SELECT * FROM tna_templates WHERE tenant_id=? AND project=? AND task_type=? ORDER BY seq DESC LIMIT 1", tenantId, project, taskType);
	}

	/** 现行模板：人改过或停用过的压过配置；删除 = 回到配置（配置里没有就是没有） */
	#current(tenantId: string, project: ProjectConfig, taskType: string): Omit<TemplateView, "usage"> | undefined {
		const row = this.#latest(tenantId, project.id, taskType);
		if (row && row.status !== "removed") {
			return { ...(JSON.parse(row.body) as TemplateBody), project: project.id, taskType, version: row.version, status: row.status, source: row.source, updatedBy: row.by_actor, updatedAt: row.at };
		}
		const configured = project.templates?.find((t) => t.taskType === taskType);
		if (!configured) return undefined;
		const { taskType: _type, ...body } = configured;
		return { ...body, project: project.id, taskType, version: 0, status: "active", source: "config" };
	}

	#member(ctx: Ctx, projectId: string): ProjectConfig {
		const project = this.#core.visibleProjects(ctx).find((p) => p.id === projectId);
		if (!project) throw new TnaError("not_found", "项目不存在");
		return project;
	}

	#owned(ctx: Ctx, projectId: string): ProjectConfig {
		const project = this.#member(ctx, projectId);
		if (!project.owners.includes(ctx.actor.id)) throw new TnaError("forbidden", "只有项目负责人可以改契约模板");
		return project;
	}

	list(ctx: Ctx, projectId: string): { templates: TemplateView[]; proposals: TemplateProposal[] } {
		const project = this.#member(ctx, projectId);
		const { db } = this.#core.settings;
		const types = new Set([...project.taskTypes, ...(project.templates ?? []).map((t) => t.taskType),
			...db.all<{ t: string }>("SELECT DISTINCT task_type AS t FROM tna_templates WHERE tenant_id=? AND project=?", ctx.tenantId, project.id).map((r) => r.t)]);
		const usage = new Map(db.all<{ task_type: string; drafted: number; as_is: number }>(
			"SELECT task_type, COUNT(*) AS drafted, COALESCE(SUM(as_is),0) AS as_is FROM tna_template_usage WHERE tenant_id=? AND project=? GROUP BY task_type", ctx.tenantId, project.id,
		).map((r) => [r.task_type, { drafted: r.drafted, confirmedAsIs: r.as_is }]));
		const templates = [...types].flatMap((t): TemplateView[] => {
			const view = this.#current(ctx.tenantId, project, t);
			return view ? [{ ...view, usage: usage.get(t) ?? { drafted: 0, confirmedAsIs: 0 } }] : [];
		});
		return { templates, proposals: this.openProposals(ctx.tenantId, project.id) };
	}

	openProposals(tenantId: string, project: string): TemplateProposal[] {
		return this.#core.settings.db.all<ProposalRow>("SELECT * FROM tna_template_proposals WHERE tenant_id=? AND project=? AND status='open' ORDER BY rowid", tenantId, project).map((r) => ({
			id: r.id, project: r.project, taskType: r.task_type, body: JSON.parse(r.body) as TemplateBody, evidenceTaskIds: JSON.parse(r.evidence) as string[], proposedBy: r.by_actor, createdAt: r.at,
		}));
	}

	// ───────────── 起草时套用 ─────────────

	/** 命令只在这一刻从项目配置里取：检查被删掉的判据降为人判断 */
	forDraft(tenantId: string, projectId: string, taskType: string, goal: string): ContractTemplate | undefined {
		const project = this.#core.project(tenantId, projectId);
		const t = project && this.#current(tenantId, project, taskType);
		if (!project || !t || t.status !== "active") return undefined;
		const notes: string[] = [];
		const criteria = t.criteria.map((c) => {
			const repo = c.repo !== undefined && project.repos.some((r) => r.id === c.repo) ? { repo: c.repo } : {};
			if (c.check === "human") return { text: c.text, check: c.check, ...repo };
			const found = this.#check(project, c);
			if (found) return { text: c.text, check: c.check, command: found.command, repo: found.repo };
			notes.push(`模板判据「${c.text}」引用的检查已不在项目配置里，改为人判断`);
			return { text: c.text, check: "human" as const, ...repo };
		});
		const subtasks = t.subtasks.map((s) => ({ key: s.key, repo: s.repo, dependsOn: s.dependsOn, goal: s.goal.replaceAll("{goal}", goal).slice(0, 500), criteriaIds: s.criteria.map(String), ...(s.executor ? { executor: s.executor } : {}) }));
		return {
			id: `${projectId}/${taskType}@${t.source === "config" ? "config" : t.version}`, name: t.name, criteria, constraints: t.constraints, notes,
			...(t.budget ? { budget: t.budget } : {}), ...(t.autonomy ? { autonomy: t.autonomy } : {}), ...(subtasks.length ? { subtasks } : {}),
		};
	}

	#check(project: ProjectConfig, c: Pick<TemplateCriterion, "checkId" | "repo">): { command: string; repo: string } | undefined {
		for (const r of project.repos) {
			if (c.repo !== undefined && r.id !== c.repo) continue;
			const check = r.checks.find((k) => k.id === c.checkId);
			if (check) return { command: check.command, repo: r.id };
		}
		return undefined;
	}

	// ───────────── 修改 ─────────────

	#validate(project: ProjectConfig, taskType: string, body: TemplateBody): TemplateBody {
		const bad = (why: string): never => { throw new TnaError("invalid_input", why); };
		if (!project.taskTypes.includes(taskType)) bad("项目没有这个任务类型");
		if (!body.name.trim()) bad("模板需要名字");
		if (body.criteria.length === 0 || body.criteria.length > MAX_CRITERIA) bad(`模板需要 1 到 ${MAX_CRITERIA} 条判据`);
		for (const c of body.criteria) {
			if (c.repo !== undefined && !project.repos.some((r) => r.id === c.repo)) bad("模板引用了不存在的仓库");
			if (c.check === "machine" && !this.#check(project, c)) bad("机器判据只能引用项目配置的检查");
		}
		if (body.autonomy && LEVELS.indexOf(body.autonomy) > LEVELS.indexOf(project.maxAutonomy)) bad(`自主等级不能高于项目上限 ${project.maxAutonomy}`);
		const keys = new Set(body.subtasks.map((s) => s.key));
		if (keys.size !== body.subtasks.length || body.subtasks.length === 1) bad("子任务骨架至少两项，且编号不能重复");
		for (const s of body.subtasks) {
			if (!project.repos.some((r) => r.id === s.repo)) bad("模板引用了不存在的仓库");
			if (s.criteria.length === 0 || s.criteria.some((i) => !body.criteria[i])) bad("每个子任务至少要引用一条现有判据");
			if (s.dependsOn.some((d) => !keys.has(d) || d === s.key)) bad("子任务依赖了不存在的子任务");
			if (s.executor && !this.#core.settings.agents?.list.some((a) => a.id === s.executor!.agent)) bad(`没有配置这个 agent：${s.executor.agent}`);
		}
		return {
			name: body.name.trim(), constraints: body.constraints, subtasks: body.subtasks,
			criteria: body.criteria.map(({ text, check, checkId, repo }) => ({ text, check, ...(check === "machine" && checkId ? { checkId } : {}), ...(repo ? { repo } : {}) })),
			...(body.budget ? { budget: body.budget } : {}), ...(body.autonomy ? { autonomy: body.autonomy } : {}),
			...(body.autoConfirm ? { autoConfirm: this.#rule(body.autoConfirm) } : {}),
		};
	}

	#rule({ sources, dailyLimit }: NonNullable<TemplateBody["autoConfirm"]>): NonNullable<TemplateBody["autoConfirm"]> {
		if (!sources.length || sources.length > 20 || !sources.every((s) => /^[\w.-]{1,80}$/.test(s)) || !Number.isInteger(dailyLimit) || dailyLimit < 1 || dailyLimit > 100) {
			throw new TnaError("invalid_input", "自动确认要列出触发来源，并给 1 到 100 的每日上限");
		}
		return { sources, dailyLimit };
	}

	/** 这个来源现在能不能自动确认：规则要是现任负责人存的、模板启用着 */
	autoRule(tenantId: string, projectId: string, taskType: string, source: string): { setBy: string; dailyLimit: number; template: TemplateView | Omit<TemplateView, "usage"> } | undefined {
		const project = this.#core.project(tenantId, projectId);
		const t = project && this.#current(tenantId, project, taskType);
		if (!t || t.status !== "active" || !t.autoConfirm?.sources.includes(source) || !t.updatedBy || !project.owners.includes(t.updatedBy)) return undefined;
		return { setBy: t.updatedBy, dailyLimit: t.autoConfirm.dailyLimit, template: t };
	}

	#append(ctx: Ctx, project: string, taskType: string, status: Row["status"], source: Row["source"], body: TemplateBody): void {
		const version = (this.#latest(ctx.tenantId, project, taskType)?.version ?? 0) + 1;
		this.#core.settings.db.run("INSERT INTO tna_templates (tenant_id, project, task_type, version, status, source, body, by_actor, at) VALUES (?,?,?,?,?,?,?,?,?)",
			ctx.tenantId, project, taskType, version, status, source, JSON.stringify(body), ctx.actor.id, this.#core.now());
	}

	save(ctx: Ctx, projectId: string, taskType: string, body: TemplateBody): TemplateView {
		return this.#core.once(ctx, "saveTemplate", { projectId, taskType, body }, (plain) => {
			const project = this.#owned(plain, projectId);
			this.#append(plain, projectId, taskType, "active", "human", this.#validate(project, taskType, body));
			return this.#one(plain, projectId, taskType);
		});
	}

	setStatus(ctx: Ctx, projectId: string, taskType: string, active: boolean): TemplateView {
		return this.#core.once(ctx, "templateStatus", { projectId, taskType, active }, (plain) => {
			const project = this.#owned(plain, projectId);
			const now = this.#current(plain.tenantId, project, taskType);
			if (!now) throw new TnaError("not_found", "没有这个模板");
			if ((now.status === "active") !== active) {
				const { name, criteria, constraints, budget, autonomy, subtasks, autoConfirm } = now;
				this.#append(plain, projectId, taskType, active ? "active" : "disabled", now.source === "system" ? "system" : "human",
					{ name, criteria, constraints, subtasks, ...(budget ? { budget } : {}), ...(autonomy ? { autonomy } : {}), ...(autoConfirm ? { autoConfirm } : {}) });
			}
			return this.#one(plain, projectId, taskType);
		});
	}

	/** 删掉人存的那份；项目配置里写了的会重新生效，要彻底不用请停用 */
	remove(ctx: Ctx, projectId: string, taskType: string): { restored: boolean } {
		return this.#core.once(ctx, "removeTemplate", { projectId, taskType }, (plain) => {
			const project = this.#owned(plain, projectId);
			const row = this.#latest(plain.tenantId, projectId, taskType);
			if (!row || row.status === "removed") {
				if (project.templates?.some((t) => t.taskType === taskType)) throw new TnaError("invalid_transition", "这个模板写在项目配置里，只能停用");
				throw new TnaError("not_found", "没有这个模板");
			}
			this.#append(plain, projectId, taskType, "removed", row.source, JSON.parse(row.body) as TemplateBody);
			return { restored: this.#current(plain.tenantId, project, taskType) !== undefined };
		});
	}

	#one(ctx: Ctx, projectId: string, taskType: string): TemplateView {
		return this.list(ctx, projectId).templates.find((t) => t.taskType === taskType)!;
	}

	// ───────────── 从契约来 ─────────────

	/** 契约 → 模板：命令换回检查编号，只对那一个任务有意义的判据不要 */
	fromContract(task: Task, name = `${task.taskType} 常用契约`): TemplateBody {
		const project = this.#core.project(task.tenantId, task.project)!;
		const contract = task.contract!;
		const index = new Map<string, number>();
		const criteria: TemplateCriterion[] = [];
		for (const c of contract.criteria) {
			if (GOAL_CRITERION.test(c.text)) continue;
			const owner = c.command === undefined ? undefined : project.repos.filter((r) => c.repo === undefined || r.id === c.repo).find((r) => r.checks.some((k) => k.command === c.command));
			const check = owner?.checks.find((k) => k.command === c.command);
			index.set(c.id, criteria.length);
			criteria.push(check ? { text: c.text, check: "machine", checkId: check.id, ...(project.repos.length > 1 ? { repo: owner!.id } : {}) }
				: { text: c.text, check: "human", ...(c.repo && project.repos.length > 1 ? { repo: c.repo } : {}) });
		}
		const children = task.relations.children.map((id) => this.#core.store.get(this.#core.sys(task.tenantId), id));
		const subtasks = children.length < 2 ? [] : children.map((c): TemplateSubtask => ({
			key: c.id, repo: c.scope?.resources[0]?.id ?? project.repos[0]!.id,
			goal: c.intent.goal.includes(task.intent.goal) ? c.intent.goal.replaceAll(task.intent.goal, "{goal}") : `{goal}（${c.title}）`,
			criteria: (c.contract?.criteria ?? []).flatMap((x) => index.get(x.id) ?? []), dependsOn: c.relations.dependsOn.filter((d) => children.some((x) => x.id === d)),
			...(c.contract?.executor && JSON.stringify(c.contract.executor) !== JSON.stringify(contract.executor) ? { executor: c.contract.executor } : {}),
		}));
		// 任务编号换成短键：模板不该带着某个任务的编号
		const short = new Map(subtasks.map((s, i) => [s.key, `s${i + 1}`]));
		return {
			name, criteria, constraints: contract.constraints, budget: contract.budget, autonomy: contract.autonomy,
			subtasks: subtasks.every((s) => s.criteria.length > 0) ? subtasks.map((s) => ({ ...s, key: short.get(s.key)!, dependsOn: s.dependsOn.map((d) => short.get(d)!) })) : [],
		};
	}

	/** 「存为模板」：负责人直接生效，其他人变成给负责人的提议 */
	saveFromTask(ctx: Ctx, taskId: string, name?: string): { template?: TemplateView; proposal?: TemplateProposal } {
		return this.#core.once(ctx, "saveTemplateFromTask", { taskId, name }, (plain) => {
			const task = this.#core.actable(plain, taskId);
			if (!task.contract || !task.contractConfirmed || task.relations.parent) throw new TnaError("invalid_transition", "只有确认过的契约可以存为模板");
			const project = this.#member(plain, task.project);
			const body = this.#validate(project, task.taskType, this.fromContract(task, name));
			if (!project.owners.includes(plain.actor.id)) return { proposal: this.#propose(plain, project.id, task.taskType, body, [task.id]) };
			this.#append(plain, project.id, task.taskType, "active", "human", body);
			return { template: this.#one(plain, project.id, task.taskType) };
		});
	}

	#propose(ctx: Ctx, project: string, taskType: string, body: TemplateBody, evidence: string[]): TemplateProposal {
		const { db } = this.#core.settings;
		const id = this.#core.newId("tplprop");
		// 同一单元同时只留一份待处理的：新的包含更近的证据
		db.run("UPDATE tna_template_proposals SET status='replaced', resolved_at=? WHERE tenant_id=? AND project=? AND task_type=? AND status='open'", this.#core.now(), ctx.tenantId, project, taskType);
		db.run("INSERT INTO tna_template_proposals (tenant_id, id, project, task_type, body, evidence, by_actor, at, status) VALUES (?,?,?,?,?,?,?,?,'open')",
			ctx.tenantId, id, project, taskType, JSON.stringify(body), JSON.stringify(evidence), ctx.actor.id, this.#core.now());
		return this.openProposals(ctx.tenantId, project).find((p) => p.id === id)!;
	}

	resolveProposal(ctx: Ctx, id: string, accept: boolean, edited?: TemplateBody): TemplateView | null {
		return this.#core.once(ctx, "resolveTemplateProposal", { id, accept, edited }, (plain) => {
			const { db } = this.#core.settings;
			const row = db.get<ProposalRow & { status: string }>("SELECT * FROM tna_template_proposals WHERE tenant_id=? AND id=?", plain.tenantId, id);
			if (!row || !this.#core.visibleProjects(plain).some((p) => p.id === row.project)) throw new TnaError("not_found", "提议不存在");
			const project = this.#owned(plain, row.project);
			if (row.status !== "open") throw new TnaError("conflict", "提议已经处理过");
			db.run("UPDATE tna_template_proposals SET status=?, resolved_by=?, resolved_at=? WHERE tenant_id=? AND id=?", accept ? "confirmed" : "dismissed", plain.actor.id, this.#core.now(), plain.tenantId, id);
			if (!accept) return null;
			this.#append(plain, row.project, row.task_type, "active", edited || row.by_actor !== "orchestrator" ? "human" : "system", this.#validate(project, row.task_type, edited ?? (JSON.parse(row.body) as TemplateBody)));
			return this.#one(plain, row.project, row.task_type);
		});
	}

	// ───────────── 系统观察 ─────────────

	/** 契约确认后：记下套用效果；同类契约连续相似就提议存成模板 */
	onConfirmed(task: Task): void {
		if (task.relations.parent || !task.contract) return;
		const { tenantId, project: projectId, taskType } = task;
		const { db } = this.#core.settings;
		const origin = task.draft?.origin;
		if (origin?.templateId) {
			db.run("INSERT OR IGNORE INTO tna_template_usage (tenant_id, task_id, project, task_type, template_id, as_is) VALUES (?,?,?,?,?,?)",
				tenantId, task.id, projectId, taskType, origin.templateId, this.#asIs(task.draft!.contract, task.contract) ? 1 : 0);
		}
		const project = this.#core.project(tenantId, projectId);
		// 有模板（哪怕被停用）就不再提议：那是人已经作过的决定
		if (!project || !project.taskTypes.includes(taskType) || this.#current(tenantId, project, taskType) || this.openProposals(tenantId, projectId).some((p) => p.taskType === taskType)) return;
		const since = db.get<{ at: number }>("SELECT COALESCE(MAX(resolved_at),0) AS at FROM tna_template_proposals WHERE tenant_id=? AND project=? AND task_type=? AND status='dismissed'", tenantId, projectId, taskType)!.at;
		const removed = this.#latest(tenantId, projectId, taskType)?.at ?? 0;
		const recent = this.#core.store.list(this.#core.sys(tenantId), { project: projectId })
			.filter((t) => t.taskType === taskType && t.contract && t.contractConfirmed && !t.relations.parent && (t.enteredAt.ready ?? t.updatedAt) > Math.max(since, removed))
			.sort((a, b) => (b.enteredAt.ready ?? b.updatedAt) - (a.enteredAt.ready ?? a.updatedAt) || (a.id < b.id ? 1 : -1)).slice(0, SIMILAR_RUN);
		const body = recent.length < SIMILAR_RUN ? undefined : this.#common(project, recent);
		if (body) this.#propose(this.#core.sys(tenantId), projectId, taskType, body, recent.map((t) => t.id).reverse());
	}

	#asIs(draft: Contract, confirmed: Contract): boolean {
		const shape = (c: Contract) => JSON.stringify([c.criteria.map((x) => [x.text, x.command]), c.constraints, c.budget]);
		return shape(draft) === shape(confirmed);
	}

	/** 几份契约共有的部分。只有检查命令、别的都和默认一样时不值得做成模板 */
	#common(project: ProjectConfig, tasks: Task[]): TemplateBody | undefined {
		const bodies = tasks.map((t) => this.fromContract(t));
		const keyOf = (c: TemplateCriterion) => `${c.repo ?? ""}\0${c.checkId ?? norm(c.text)}`;
		const sets = bodies.map((b) => new Set(b.criteria.map(keyOf)));
		const criteria = bodies[0]!.criteria.filter((c) => sets.every((s) => s.has(keyOf(c))));
		if (criteria.length === 0 || criteria.length / Math.max(...sets.map((s) => s.size)) < SIMILARITY) return undefined;
		const rules = bodies.map((b) => new Set(b.constraints.map(norm)));
		// 起草器自己会按仓库补上的约束不算
		const constraints = bodies[0]!.constraints.filter((c) => !/的敏感路径改动需单独说明：/.test(c) && rules.every((s) => s.has(norm(c))));
		const { budget, autonomy } = project.defaults;
		const same = <T>(values: T[]): T | undefined => (values.every((v) => JSON.stringify(v) === JSON.stringify(values[0])) ? values[0] : undefined);
		const shared = { budget: same(bodies.map((b) => b.budget!)), autonomy: same(bodies.map((b) => b.autonomy!)) };
		const own = { ...(shared.budget && JSON.stringify(shared.budget) !== JSON.stringify(budget) ? { budget: shared.budget } : {}), ...(shared.autonomy && shared.autonomy !== autonomy ? { autonomy: shared.autonomy } : {}) };
		if (!criteria.some((c) => c.check === "human") && constraints.length === 0 && Object.keys(own).length === 0) return undefined;
		return { name: `${tasks[0]!.taskType} 常用契约`, criteria, constraints, subtasks: [], ...own };
	}
}
