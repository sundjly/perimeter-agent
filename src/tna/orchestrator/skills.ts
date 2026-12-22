/**
 * 程序记忆（PRD §7.2）：从一次通过的低风险任务里提炼可复用的做法，过了评测闸并由负责人发布后才进入路由。
 * 正文只存在记忆条目里（procedural 层），这里只存编号、版本与评测结果，彻底删除才删得干净。
 */
import { TnaError } from "../db.ts";
import { tokenize } from "../memory/compiler.ts";
import type { MemoryInput } from "../memory/gate.ts";
import type { Ctx, MemoryEntry, Task } from "../types.ts";
import type { ProjectConfig } from "./commands.ts";
import { clip, type Core, humanExecuted } from "./context.ts";
import { rerunAffected } from "./rerun.ts";

export type SkillVersionState = "candidate" | "published" | "replaced" | "discarded";

export interface SkillEvaluation {
	/** pass：装得进、没挤掉当时有用的；regressed：挤掉了被引用过的；no_effect：放进去也不会被装载；not_evaluated：样本不够 */
	verdict: "pass" | "regressed" | "no_effect" | "not_evaluated";
	/** 回放了多少个同类历史任务 */
	sample: number;
	needed: number;
	loadedIn: number;
	/** 因它而装不下的条目数，以及其中当时被引用过的 */
	displaced: number;
	displacedCited: number;
	tokensBefore: number;
	tokensAfter: number;
	method: string;
	at: number;
}

export interface SkillVersion {
	version: number;
	state: SkillVersionState;
	memoryId: string;
	/** 已被彻底删除时没有正文 */
	content?: string;
	evidenceTaskIds: string[];
	evaluation?: SkillEvaluation;
	by: string;
	at: number;
	/** 这一版是从哪一版恢复来的 */
	restoredFrom?: number;
}

export interface SkillView {
	id: string;
	project: string;
	taskType: string;
	name: string;
	status: "candidate" | "published" | "retired";
	versions: SkillVersion[];
	/** 发布前后的一次通过率，只是对照，不是因果 */
	observed: { before: { passed: number; total: number }; after: { passed: number; total: number } };
}

const SCHEMA = `
CREATE TABLE tna_skills (tenant_id TEXT NOT NULL, id TEXT NOT NULL, project TEXT NOT NULL, task_type TEXT NOT NULL, name TEXT NOT NULL, status TEXT NOT NULL, created_at INTEGER NOT NULL, PRIMARY KEY (tenant_id, id)) STRICT;
CREATE TABLE tna_skill_versions (tenant_id TEXT NOT NULL, skill_id TEXT NOT NULL, version INTEGER NOT NULL, state TEXT NOT NULL, memory_id TEXT NOT NULL, evidence TEXT NOT NULL, evaluation TEXT, by_actor TEXT NOT NULL, at INTEGER NOT NULL, restored_from INTEGER, PRIMARY KEY (tenant_id, skill_id, version)) STRICT;
CREATE INDEX tna_skill_versions_memory ON tna_skill_versions (tenant_id, memory_id);
`;

export const MIN_EVAL_SAMPLE = 5;
const MAX_EVAL_SAMPLE = 40;
const MAX_OPEN_CANDIDATES = 5;
const MERGE_SIMILARITY = 0.5;
export const SKILL_TAG = "技能";
const METHOD = "用同类历史任务当时的上下文重新编译，比较放进这条技能前后的装载；只说明装不装得进、挤掉了什么，不证明结果会变好";

interface SkillRow extends Record<string, unknown> { id: string; project: string; task_type: string; name: string; status: SkillView["status"]; created_at: number }
interface VersionRow extends Record<string, unknown> {
	skill_id: string; version: number; state: SkillVersionState; memory_id: string; evidence: string; evaluation: string | null; by_actor: string; at: number; restored_from: number | null;
}

const flat = (s: string): string => s.replace(/\s+/g, " ").trim();

/** 任务 → 做法。步骤太少的不值得提炼 */
export function distill(task: Task): { name: string; content: string } | undefined {
	const plan = task.plan.map((p) => flat(p.text)).filter(Boolean);
	const groups = task.changeGroups.filter((g) => g.files.length > 0 && g.intent !== "未说明的改动");
	const steps = (plan.length >= 2 ? plan : groups.map((g) => `${flat(g.intent)}：${flat(g.summary)}`)).slice(0, 8);
	if (steps.length < 2) return undefined;
	const dirs = new Map<string, number>();
	for (const f of groups.flatMap((g) => g.files)) {
		const dir = f.includes("/") ? f.slice(0, f.lastIndexOf("/")) : "仓库根目录";
		dirs.set(dir, (dirs.get(dir) ?? 0) + 1);
	}
	const places = [...dirs].sort((a, b) => b[1] - a[1]).slice(0, 4).map(([d]) => d);
	const lines = [
		`${task.taskType} 类任务的做法（提炼自「${clip(flat(task.title), 60)}」）：`,
		...steps.map((s, i) => `${i + 1}. ${clip(s, 200)}`),
		...(places.length ? [`改动通常落在：${places.join("、")}`] : []),
		...(task.contract?.criteria.some((c) => c.check === "machine") ? [`交付前自己先跑：${task.contract.criteria.filter((c) => c.check === "machine").map((c) => clip(c.text, 80)).join("；")}`] : []),
		...(task.agentNotes.rejectedOptions.length ? [`试过或考虑过、没有采用：${task.agentNotes.rejectedOptions.slice(0, 3).map((o) => clip(flat(o), 120)).join("；")}`] : []),
	];
	return { name: clip(flat(task.title), 60), content: lines.join("\n") };
}

export class Skills {
	readonly #core: Core;

	constructor(core: Core) {
		this.#core = core;
		core.settings.db.migrate([{ id: "orch-skills-1", sql: SCHEMA }]);
	}

	// ───────────── 提炼 ─────────────

	/** 一次通过、低风险、agent 自己做完的任务 */
	#qualifies(task: Task): boolean {
		return task.state === "accepted" && !task.relations.children.length && !humanExecuted(task) && task.submissions === 1 && task.runs > 0
			&& (task.risk?.level === "R0" || task.risk?.level === "R1") && !this.#core.state(task.tenantId, task.id).reworked;
	}

	onAccepted(task: Task): void {
		if (!this.#qualifies(task)) return;
		const made = distill(task);
		if (!made) return;
		const { tenantId } = task;
		const { db } = this.#core.settings;
		const rows = db.all<SkillRow>("SELECT * FROM tna_skills WHERE tenant_id=? AND project=? AND task_type=? AND status<>'retired' ORDER BY created_at, id", tenantId, task.project, task.taskType);
		const words = tokenize(made.content);
		for (const row of rows) {
			const latest = this.#versions(tenantId, row.id).at(-1);
			const text = latest && this.#core.memory.store.get(this.#core.sys(tenantId), latest.memory_id)?.content;
			if (!latest || !text) continue;
			const known = tokenize(text);
			let shared = 0;
			for (const w of words) if (known.has(w)) shared++;
			if (shared / Math.max(1, words.size + known.size - shared) < MERGE_SIMILARITY) continue;
			// 又一次印证同一套做法：只加证据，不动人可能已经看过的正文
			const evidence = [...new Set([...JSON.parse(latest.evidence) as string[], task.id])].slice(-20);
			db.run("UPDATE tna_skill_versions SET evidence=? WHERE tenant_id=? AND skill_id=? AND version=?", JSON.stringify(evidence), tenantId, row.id, latest.version);
			return;
		}
		if (rows.filter((r) => r.status === "candidate").length >= MAX_OPEN_CANDIDATES) return;
		const id = this.#core.newId("skill");
		try {
			// 以系统名义提议：挂在委派人名下的提议会提前进到他的任务里，绕过评测闸
			const { entry } = this.#core.memory.propose(this.#core.sys(tenantId), this.#input(id, task.project, task.taskType, made.content, { kind: "agent_inferred", ref: `task:${task.id}`, author: task.ownership.executor }));
			db.run("INSERT INTO tna_skills (tenant_id, id, project, task_type, name, status, created_at) VALUES (?,?,?,?,?,'candidate',?)", tenantId, id, task.project, task.taskType, made.name, this.#core.now());
			this.#insert(tenantId, id, 1, "candidate", entry.id, [task.id], "orchestrator");
		} catch (err) {
			if (!(err instanceof TnaError) || err.code !== "gate_rejected") throw err;
		}
	}

	#input(id: string, project: string, taskType: string, content: string, source: MemoryInput["source"]): MemoryInput {
		return { namespace: `procedural:${project}`, layer: "procedural", content, subject: `skill:${id}`, tags: [taskType, SKILL_TAG], source };
	}

	#insert(tenantId: string, id: string, version: number, state: SkillVersionState, memoryId: string, evidence: string[], by: string, restoredFrom?: number): void {
		this.#core.settings.db.run("INSERT INTO tna_skill_versions (tenant_id, skill_id, version, state, memory_id, evidence, by_actor, at, restored_from) VALUES (?,?,?,?,?,?,?,?,?)",
			tenantId, id, version, state, memoryId, JSON.stringify(evidence), by, this.#core.now(), restoredFrom ?? null);
	}

	// ───────────── 查询 ─────────────

	#versions(tenantId: string, id: string): VersionRow[] {
		return this.#core.settings.db.all<VersionRow>("SELECT * FROM tna_skill_versions WHERE tenant_id=? AND skill_id=? ORDER BY version", tenantId, id);
	}

	/** 还没发布的技能不能当普通记忆确认或改写：那样就绕过了评测闸 */
	requireManaged(tenantId: string, memoryId: string): void {
		if (this.#core.settings.db.get("SELECT 1 AS ok FROM tna_skill_versions WHERE tenant_id=? AND memory_id=? AND state='candidate'", tenantId, memoryId)) {
			throw new TnaError("invalid_transition", "这是待发布的技能，请在技能页评测后发布");
		}
	}

	/** 已发布的技能在别处被当场纠正：记成新的一版，版本历史不断档 */
	onCorrected(ctx: Ctx, memoryId: string, entry: MemoryEntry): void {
		const row = this.#core.settings.db.get<VersionRow>("SELECT * FROM tna_skill_versions WHERE tenant_id=? AND memory_id=? AND state='published'", ctx.tenantId, memoryId);
		if (!row || entry.status !== "active") return;
		this.#setState(ctx.tenantId, row.skill_id, row.version, "replaced");
		this.#insert(ctx.tenantId, row.skill_id, this.#versions(ctx.tenantId, row.skill_id).at(-1)!.version + 1, "published", entry.id, JSON.parse(row.evidence) as string[], ctx.actor.id);
	}

	/** 正文可能含有还没人看过的推断：只给能拍板的人看 */
	list(ctx: Ctx, projectId: string): SkillView[] {
		const project = this.#project(ctx, projectId);
		const owner = project.owners.includes(ctx.actor.id);
		return this.#core.settings.db.all<SkillRow>("SELECT * FROM tna_skills WHERE tenant_id=? AND project=? ORDER BY created_at DESC, id DESC", ctx.tenantId, projectId)
			.filter((r) => owner || r.status === "published").map((r) => this.#view(ctx, r, owner));
	}

	#view(ctx: Ctx, row: SkillRow, owner: boolean): SkillView {
		const versions = this.#versions(ctx.tenantId, row.id).filter((v) => owner || v.state === "published");
		// 发布的那条可能在记忆页被标成过时或彻底删除：那就不再进任何任务，不能还显示成已发布
		const live = versions.find((v) => v.state === "published");
		const dead = live && this.#core.memory.store.get(this.#core.sys(ctx.tenantId), live.memory_id)?.status !== "active";
		return {
			id: row.id, project: row.project, taskType: row.task_type, name: row.name, status: row.status === "published" && dead ? "retired" : row.status, observed: this.#observed(ctx.tenantId, row),
			versions: versions.map((v) => {
				const entry = this.#core.memory.store.get(this.#core.sys(ctx.tenantId), v.memory_id);
				return {
					version: v.version, state: v.state, memoryId: v.memory_id, ...(entry ? { content: entry.content } : {}), evidenceTaskIds: JSON.parse(v.evidence) as string[],
					...(v.evaluation ? { evaluation: JSON.parse(v.evaluation) as SkillEvaluation } : {}), by: v.by_actor, at: v.at, ...(v.restored_from === null ? {} : { restoredFrom: v.restored_from }),
				};
			}),
		};
	}

	#observed(tenantId: string, row: SkillRow): SkillView["observed"] {
		const out = { before: { passed: 0, total: 0 }, after: { passed: 0, total: 0 } };
		const ids = new Set(this.#versions(tenantId, row.id).filter((v) => v.state !== "candidate").map((v) => v.memory_id));
		if (ids.size === 0) return out;
		for (const t of this.#history(tenantId, row)) {
			const used = t.manifests.some((m) => this.#core.memory.store.getManifest(tenantId, m)?.manifest.items.some((i) => ids.has(i.memoryId)));
			const side = used ? out.after : out.before;
			side.total++;
			if (firstPass(this.#core, t)) side.passed++;
		}
		return out;
	}

	#history(tenantId: string, unit: { project: string; task_type: string }): Task[] {
		return this.#core.store.list(this.#core.sys(tenantId), { project: unit.project, states: ["accepted"] })
			.filter((t) => t.taskType === unit.task_type && t.manifests.length > 0).sort((a, b) => b.updatedAt - a.updatedAt).slice(0, 200);
	}

	#project(ctx: Ctx, projectId: string): ProjectConfig {
		const project = this.#core.visibleProjects(ctx).find((p) => p.id === projectId);
		if (!project) throw new TnaError("not_found", "项目不存在");
		return project;
	}

	#owned(ctx: Ctx, id: string): SkillRow {
		const row = this.#core.settings.db.get<SkillRow>("SELECT * FROM tna_skills WHERE tenant_id=? AND id=?", ctx.tenantId, id);
		const project = row && this.#core.visibleProjects(ctx).find((p) => p.id === row.project);
		if (!row || !project) throw new TnaError("not_found", "技能不存在");
		if (!project.owners.includes(ctx.actor.id)) throw new TnaError("forbidden", "只有项目负责人可以管理技能");
		return row;
	}

	#candidate(tenantId: string, id: string): VersionRow {
		const v = this.#versions(tenantId, id).find((x) => x.state === "candidate");
		if (!v) throw new TnaError("invalid_transition", "没有待发布的版本");
		return v;
	}

	#entry(tenantId: string, v: VersionRow): MemoryEntry {
		const entry = this.#core.memory.store.get(this.#core.sys(tenantId), v.memory_id);
		if (!entry) throw new TnaError("not_found", "这个版本的正文已被彻底删除");
		return entry;
	}

	// ───────────── 评测、发布、回滚 ─────────────

	/** 改写成新的候选版本；旧候选作废。评测结果不沿用 */
	revise(ctx: Ctx, id: string, content: string): SkillView {
		return this.#core.once(ctx, "reviseSkill", { id, content }, (plain) => {
			const row = this.#owned(plain, id);
			const versions = this.#versions(plain.tenantId, id);
			const last = versions.at(-1)!;
			const { entry } = this.#core.memory.propose(this.#core.sys(plain.tenantId), this.#input(id, row.project, row.task_type, content, {
				kind: "human_stated", ref: `skill:${id}`, author: plain.actor.id, quote: content,
			}));
			if (entry.id === last.memory_id) return this.#view(plain, row, true);
			for (const v of versions) {
				if (v.state !== "candidate") continue;
				this.#core.memory.reject(plain, v.memory_id);
				this.#setState(plain.tenantId, id, v.version, "discarded");
			}
			this.#insert(plain.tenantId, id, last.version + 1, "candidate", entry.id, JSON.parse(last.evidence) as string[], plain.actor.id);
			return this.#view(plain, row, true);
		});
	}

	#setState(tenantId: string, id: string, version: number, state: SkillVersionState): void {
		this.#core.settings.db.run("UPDATE tna_skill_versions SET state=? WHERE tenant_id=? AND skill_id=? AND version=?", state, tenantId, id, version);
	}
	#setStatus(tenantId: string, id: string, status: SkillView["status"]): void {
		this.#core.settings.db.run("UPDATE tna_skills SET status=? WHERE tenant_id=? AND id=?", status, tenantId, id);
	}

	evaluate(ctx: Ctx, id: string): SkillEvaluation {
		const row = this.#owned(ctx, id);
		const candidate = this.#candidate(ctx.tenantId, id);
		const entry = this.#entry(ctx.tenantId, candidate);
		const { memory } = this.#core;
		const sys = this.#core.sys(ctx.tenantId);
		const mine = new Set(this.#versions(ctx.tenantId, id).map((v) => v.memory_id));
		// 发布后用的是现行策略，不是历史任务当时的
		const baseline = memory.policies.current(ctx.tenantId, row.project).policy;
		const out: SkillEvaluation = { verdict: "not_evaluated", sample: 0, needed: MIN_EVAL_SAMPLE, loadedIn: 0, displaced: 0, displacedCited: 0, tokensBefore: 0, tokensAfter: 0, method: METHOD, at: this.#core.now() };
		for (const task of this.#history(ctx.tenantId, row).slice(0, MAX_EVAL_SAMPLE)) {
			const manifest = task.manifests[0]!;
			let sim;
			try {
				// 假定它在那个任务之前就已发布：确认时间取当时，时效分不占便宜
				sim = memory.simulate(sys, manifest, { baseline, without: [...mine], extra: [{ ...entry, status: "active", trust: "instruction", confirmedAt: task.createdAt, confirmedBy: ctx.actor.id }] });
			} catch (err) {
				if (err instanceof TnaError) continue;
				throw err;
			}
			out.sample++;
			out.tokensBefore += sim.tokensBefore;
			out.tokensAfter += sim.tokensAfter;
			const after = new Set(sim.after.map((i) => i.memoryId));
			if (after.has(entry.id)) out.loadedIn++;
			const lost = sim.before.filter((i) => !after.has(i.memoryId) && !mine.has(i.memoryId));
			out.displaced += lost.length;
			out.displacedCited += lost.filter((i) => sim.cited.includes(i.memoryId)).length;
		}
		if (out.sample >= MIN_EVAL_SAMPLE) out.verdict = out.displacedCited > 0 ? "regressed" : out.loadedIn === 0 ? "no_effect" : "pass";
		this.#core.settings.db.run("UPDATE tna_skill_versions SET evaluation=? WHERE tenant_id=? AND skill_id=? AND version=?", JSON.stringify(out), ctx.tenantId, id, candidate.version);
		return out;
	}

	/** 没评测过或评测不了的，要负责人明说知道这一点；挤掉有用条目的不给发布 */
	publish(ctx: Ctx, id: string, acknowledged: boolean): { skill: SkillView; rerun: boolean } {
		return this.#core.once(ctx, "publishSkill", { id, acknowledged }, (plain) => {
			const row = this.#owned(plain, id);
			const candidate = this.#candidate(plain.tenantId, id);
			const evaluation = candidate.evaluation ? JSON.parse(candidate.evaluation) as SkillEvaluation : undefined;
			if (!evaluation) throw new TnaError("invalid_transition", "先跑一次评测再发布");
			if (evaluation.verdict === "regressed") throw new TnaError("invalid_transition", "评测发现它会挤掉历史任务里用到过的记忆，不能发布；请改短或改写后重新评测");
			if (evaluation.verdict !== "pass" && !acknowledged) throw new TnaError("invalid_transition", "历史样本不够或看不出效果，等于没有评测；要发布请明确确认知道这一点");
			const { replaced } = this.#core.memory.confirm(plain, candidate.memory_id);
			for (const v of this.#versions(plain.tenantId, id)) if (v.state === "published") this.#setState(plain.tenantId, id, v.version, "replaced");
			this.#setState(plain.tenantId, id, candidate.version, "published");
			this.#setStatus(plain.tenantId, id, "published");
			const rerun = replaced ? rerunAffected(this.#core, plain.actor, plain.tenantId, replaced) : false;
			return { skill: this.#view(plain, { ...row, status: "published" }, true), rerun };
		});
	}

	/** 回到以前发布过的某一版（缺省上一版）：用它的正文重新生效一份，历史不改写 */
	rollback(ctx: Ctx, id: string, to?: number): { skill: SkillView; rerun: boolean } {
		return this.#core.once(ctx, "rollbackSkill", { id, to }, (plain) => {
			const row = this.#owned(plain, id);
			const versions = this.#versions(plain.tenantId, id);
			const target = versions.filter((v) => v.state === "replaced" && (to === undefined || v.version === to)).at(-1);
			if (row.status !== "published" || !target) throw new TnaError("invalid_transition", "没有可以回滚到的版本");
			const { content } = this.#entry(plain.tenantId, target);
			const { entry, replaced } = this.#core.memory.write(plain, this.#input(id, row.project, row.task_type, content, { kind: "human_stated", ref: `skill:${id}@v${target.version}`, author: plain.actor.id, quote: content }));
			for (const v of versions) if (v.state === "published") this.#setState(plain.tenantId, id, v.version, "replaced");
			this.#insert(plain.tenantId, id, versions.at(-1)!.version + 1, "published", entry.id, JSON.parse(target.evidence) as string[], plain.actor.id, target.version);
			const rerun = replaced ? rerunAffected(this.#core, plain.actor, plain.tenantId, replaced) : false;
			return { skill: this.#view(plain, row, true), rerun };
		});
	}

	/** 停用已发布的，或丢掉候选 */
	retire(ctx: Ctx, id: string): { rerun: boolean } {
		return this.#core.once(ctx, "retireSkill", { id }, (plain) => {
			const row = this.#owned(plain, id);
			if (row.status === "retired") throw new TnaError("invalid_transition", "技能已经停用");
			let rerun = false;
			for (const v of this.#versions(plain.tenantId, id)) {
				const entry = this.#core.memory.store.get(this.#core.sys(plain.tenantId), v.memory_id);
				if (v.state === "candidate") {
					if (entry?.status === "proposed") this.#core.memory.reject(plain, v.memory_id);
					this.#setState(plain.tenantId, id, v.version, "discarded");
				} else if (v.state === "published") {
					if (entry?.status === "active") {
						this.#core.memory.markStale(plain, v.memory_id);
						rerun = rerunAffected(this.#core, plain.actor, plain.tenantId, [v.memory_id]) || rerun;
					}
					this.#setState(plain.tenantId, id, v.version, "replaced");
				}
			}
			this.#setStatus(plain.tenantId, id, "retired");
			return { rerun };
		});
	}
}

/** 与指标口径一致：提交一次就通过，中间没有人要求修改，也没有因纠正重跑 */
export const firstPass = (core: Pick<Core, "state">, task: Task): boolean => task.submissions === 1 && !core.state(task.tenantId, task.id).reworked;
