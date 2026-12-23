/**
 * 埋点校准（PRD §8.5）：把已知有缺陷的改动交给验证器和人，看能不能发现。
 *
 * 埋点不是任务：它只存在这里的一张表里，不写任务事件，因此不会交付、不进任务指标、不写记忆、不占打断额度。
 * 人作出决定后当场告诉本人；个人结果只有本人和策略引擎看得到。
 */
import { sha256, TnaError } from "../db.ts";
import { buildCard, checkInspection } from "../review/card.ts";
import { DEFECTS, type DefectClass } from "../review/plant-cases.ts";
import { mutateAccepted, pickBuiltin, type Plant, type PlantLang, pickClean, pointsAt } from "../review/plants.ts";
import { ENGINE_VERSION } from "../review/risk.ts";
import type { Contract, Ctx, InboxItem, ReviewCard, ReviewComment, Task } from "../types.ts";
import type { ProjectConfig } from "./commands.ts";
import { clip, type Core, errorText, writableRepos } from "./context.ts";

export interface CalibrationSettings {
	/** 0 = 不自动投放（缺省） */
	everyDays: number;
	verifier: boolean;
	humans: boolean;
	nextAt?: number;
}

/** 决定之后给本人看的 */
export interface CalibrationReveal {
	id: string;
	title: string;
	project: string;
	defect: DefectClass;
	path: string;
	explanation: string;
	detected: boolean;
	/** 由历史已验收的改动改坏而来 */
	mutated: boolean;
	at: number;
}

export interface VerifierRun {
	id: string; defect: DefectClass; title: string; mutated: boolean; status: "open" | "detected" | "missed" | "passed" | "false_alarm" | "void"; model?: string; costUsd: number; detail?: string; at: number;
	/** 同模型那一档 */
	sameModel?: true;
	/** 按旧判法量的（任何非提示意见都算发现），不计数 */
	oldRule?: true;
}

export interface VerifierScore { total: number; detected: number; cleanTotal: number; falseAlarms: number }

const SCHEMA = `
CREATE TABLE tna_calibration_settings (tenant_id TEXT NOT NULL, project TEXT NOT NULL, every_days INTEGER NOT NULL, verifier INTEGER NOT NULL, humans INTEGER NOT NULL, next_at INTEGER NOT NULL, by_actor TEXT NOT NULL, at INTEGER NOT NULL, PRIMARY KEY (tenant_id, project)) STRICT;
CREATE TABLE tna_calibrations (tenant_id TEXT NOT NULL, id TEXT NOT NULL, project TEXT NOT NULL, task_type TEXT NOT NULL, repo TEXT NOT NULL, subject TEXT NOT NULL, plant_key TEXT NOT NULL, defect TEXT NOT NULL, plant TEXT NOT NULL, comments TEXT NOT NULL, status TEXT NOT NULL, detail TEXT, model TEXT, cost_usd REAL NOT NULL DEFAULT 0, created_at INTEGER NOT NULL, resolved_at INTEGER, PRIMARY KEY (tenant_id, id)) STRICT;
CREATE INDEX tna_calibrations_subject ON tna_calibrations (tenant_id, subject, status);
CREATE INDEX tna_calibrations_open ON tna_calibrations (status, subject);
`;

/** 判法换了：旧结果留着，标成旧判法，也不再算进验证器的检出率；旧样本没有缺陷位置，没跑完的作废 */
const RULE_2 = `
ALTER TABLE tna_calibrations ADD COLUMN rule INTEGER NOT NULL DEFAULT 1;
ALTER TABLE tna_calibrations ADD COLUMN track TEXT NOT NULL DEFAULT '';
UPDATE tna_calibrations SET status='void', resolved_at=created_at WHERE status='open' AND subject='verifier';
UPDATE review_plants SET reviewer='verifier:old-rule' WHERE reviewer='verifier';
`;

const DAY = 86_400_000;
const VERIFIER = "verifier";
/** 每次给验证器几个样本：每个都是一次真的模型调用 */
export const VERIFIER_SAMPLES = 3;
/** 同时给几个没有缺陷的：什么都说有问题的验证器，检出率也能是满分 */
export const VERIFIER_CLEAN = 2;
const MAX_PEOPLE = 10;
/** 没人理的埋点过期作废，不算漏检 */
export const PLANT_TTL_DAYS = 7;
const RECENT_DAYS = 60;
const MAX_MUTATED_DIFF = 30_000;

interface Row extends Record<string, unknown> {
	tenant_id: string; id: string; project: string; task_type: string; repo: string; subject: string; plant_key: string; defect: DefectClass; plant: string; comments: string;
	status: VerifierRun["status"]; detail: string | null; model: string | null; cost_usd: number; created_at: number; resolved_at: number | null; rule: number; track: string;
}
interface SettingsRow extends Record<string, unknown> { tenant_id: string; project: string; every_days: number; verifier: number; humans: number; next_at: number }

export class Calibration {
	readonly #core: Core;

	constructor(core: Core) {
		this.#core = core;
		core.settings.db.migrate([{ id: "orch-calibration-1", sql: SCHEMA }, { id: "orch-calibration-2", sql: RULE_2 }]);
	}

	// ───────────── 设置（项目负责人） ─────────────

	#owned(ctx: Ctx, projectId: string): ProjectConfig {
		const project = this.#core.visibleProjects(ctx).find((p) => p.id === projectId);
		if (!project) throw new TnaError("not_found", "项目不存在");
		if (!project.owners.includes(ctx.actor.id)) throw new TnaError("forbidden", "只有项目负责人可以管理校准");
		return project;
	}

	settings(ctx: Ctx, projectId: string): CalibrationSettings {
		this.#owned(ctx, projectId);
		const row = this.#core.settings.db.get<SettingsRow>("SELECT * FROM tna_calibration_settings WHERE tenant_id=? AND project=?", ctx.tenantId, projectId);
		return row ? { everyDays: row.every_days, verifier: row.verifier === 1, humans: row.humans === 1, ...(row.every_days > 0 ? { nextAt: row.next_at } : {}) } : { everyDays: 0, verifier: true, humans: true };
	}

	configure(ctx: Ctx, projectId: string, input: { everyDays: number; verifier: boolean; humans: boolean }): CalibrationSettings {
		return this.#core.once(ctx, "configureCalibration", { projectId, input }, (plain) => {
			this.#owned(plain, projectId);
			if (!Number.isInteger(input.everyDays) || input.everyDays < 0 || input.everyDays > 365) throw new TnaError("invalid_input", "校准频率必须是 0 到 365 天");
			if (input.everyDays > 0 && !input.verifier && !input.humans) throw new TnaError("invalid_input", "至少选一个校准对象");
			this.#core.settings.db.run(
				`INSERT INTO tna_calibration_settings (tenant_id, project, every_days, verifier, humans, next_at, by_actor, at) VALUES (?,?,?,?,?,?,?,?)
				 ON CONFLICT (tenant_id, project) DO UPDATE SET every_days=excluded.every_days, verifier=excluded.verifier, humans=excluded.humans, next_at=excluded.next_at, by_actor=excluded.by_actor, at=excluded.at`,
				plain.tenantId, projectId, input.everyDays, input.verifier ? 1 : 0, input.humans ? 1 : 0, this.#nextAt(plain.tenantId, projectId, input.everyDays), plain.actor.id, this.#core.now());
			return this.settings(plain, projectId);
		});
	}

	/** 间隔上下浮动四分之一：固定的日子会让人提前警觉 */
	#nextAt(tenantId: string, project: string, everyDays: number): number {
		const now = this.#core.now();
		const spread = parseInt(sha256(this.#core.newId(`cal\0${tenantId}\0${project}`)).slice(0, 8), 16) / 0x1_0000_0000;
		return everyDays === 0 ? 0 : now + Math.round(everyDays * DAY * (0.75 + spread / 2));
	}

	/** 手动投放一轮。不说投给了谁 */
	start(ctx: Ctx, projectId: string, input: { verifier: boolean; humans: boolean }): { verifier: number; humans: number } {
		return this.#core.once(ctx, "startCalibration", { projectId, input }, (plain) => this.#launch(plain.tenantId, this.#owned(plain, projectId), input));
	}

	// ───────────── 投放 ─────────────

	#lang(tasks: readonly Task[]): PlantLang {
		const recent = tasks.slice(0, 30);
		return recent.length > 0 && recent.filter((t) => /\p{Script=Han}/u.test(t.intent.goal)).length * 2 < recent.length ? "en" : "zh";
	}

	#lastUsed(tenantId: string, subject: string): Map<string, number> {
		return new Map(this.#core.settings.db.all<{ plant_key: string; at: number }>("SELECT plant_key, MAX(created_at) AS at FROM tna_calibrations WHERE tenant_id=? AND subject=? GROUP BY plant_key", tenantId, subject).map((r) => [r.plant_key, r.at]));
	}

	/** 由历史已验收的改动改坏一处；avoid 看过原件的人不出这道题 */
	#mutated(tenantId: string, tasks: readonly Task[], used: ReadonlyMap<string, number>, seed: string, lang: PlantLang, avoid?: string): { plant: Plant; task: Task } | undefined {
		for (const task of tasks.slice(0, 50)) {
			if (task.state !== "accepted" || task.relations.children.length || used.has(`mutated:${task.id}`)) continue;
			if (avoid !== undefined && (task.ownership.delegator === avoid || task.ownership.reviewers.includes(avoid) || task.ownership.executor === `human:${avoid}`)) continue;
			const artifact = task.artifacts.findLast((a) => a.kind === "diff" && a.runId === task.submissionRunId && a.blob);
			const blob = artifact && this.#core.settings.db.getBlob(tenantId, artifact.blob!);
			if (!blob || blob.bytes.length > MAX_MUTATED_DIFF) continue;
			const plant = mutateAccepted({
				taskId: task.id, title: task.title, goal: task.intent.goal, diff: Buffer.from(blob.bytes).toString("utf8"),
				criterion: task.contract?.criteria[0]?.text ?? task.intent.goal, intent: task.changeGroups[0]?.intent ?? task.title,
			}, seed, lang);
			if (plant) return { plant, task };
		}
		return undefined;
	}

	#launch(tenantId: string, project: ProjectConfig, which: { verifier: boolean; humans: boolean }): { verifier: number; humans: number } {
		const core = this.#core;
		const tasks = core.store.list(core.sys(tenantId), { project: project.id }).filter((t) => !t.relations.parent).sort((a, b) => b.updatedAt - a.updatedAt);
		const lang = this.#lang(tasks);
		const unitOf = (t: Task | undefined) => ({ taskType: t?.taskType ?? project.taskTypes[0]!, repo: (t && writableRepos(t.scope).find((r) => project.repos.some((x) => x.id === r))) ?? project.repos[0]!.id });
		let verifier = 0;
		if (which.verifier) {
			const used = this.#lastUsed(tenantId, VERIFIER);
			const seed = core.newId("seed");
			const own = this.#mutated(tenantId, tasks, used, seed, lang);
			const plants = [...(own ? [own.plant] : []), ...pickBuiltin(used, seed, lang, VERIFIER_SAMPLES - (own ? 1 : 0))];
			plants.push(...pickClean(used, seed, lang, VERIFIER_CLEAN, new Set(plants.map((p) => p.key))));
			for (const track of core.settings.calibrateSameModel ? ["", "same"] : [""]) for (const [i, plant] of plants.entries()) {
				const id = this.#insert(tenantId, project.id, unitOf(own?.plant === plant ? own.task : tasks[i]), VERIFIER, plant, null, track);
				core.settings.db.afterCommit(() => this.#runVerifier(tenantId, id));
				verifier++;
			}
		}
		let humans = 0;
		for (const reviewer of which.humans ? this.#reviewers(tenantId, project, tasks) : []) {
			const used = this.#lastUsed(tenantId, reviewer);
			const seed = core.newId("seed");
			// 新人先用内置样本；做过几次之后再混进本项目自己的改动，免得认出题库
			const own = used.size > 0 && used.size % 2 === 1 ? this.#mutated(tenantId, tasks, used, seed, lang, reviewer) : undefined;
			const recent = own?.task ?? tasks.find((t) => t.ownership.delegator === reviewer || t.ownership.reviewers.includes(reviewer));
			this.#insert(tenantId, project.id, unitOf(recent), reviewer, own?.plant ?? pickBuiltin(used, seed, lang)[0]!, tasks.find((t) => t.verifier?.model)?.verifier!.model);
			humans++;
		}
		return { verifier, humans };
	}

	/** 近期在这个项目里负责验收、手上没有未处理埋点的人 */
	#reviewers(tenantId: string, project: ProjectConfig, tasks: readonly Task[]): string[] {
		const since = this.#core.now() - RECENT_DAYS * DAY;
		const people = new Set(tasks.filter((t) => t.updatedAt >= since).flatMap((t) => [t.ownership.delegator, ...t.ownership.reviewers]));
		const busy = new Set(this.#core.settings.db.all<{ subject: string }>("SELECT DISTINCT subject FROM tna_calibrations WHERE tenant_id=? AND status='open'", tenantId).map((r) => r.subject));
		const last = new Map(this.#core.settings.db.all<{ subject: string; at: number }>("SELECT subject, MAX(created_at) AS at FROM tna_calibrations WHERE tenant_id=? GROUP BY subject", tenantId).map((r) => [r.subject, r.at]));
		return [...people].filter((p) => this.#core.isMember(tenantId, project.id, p) && !busy.has(p)).sort((a, b) => (last.get(a) ?? 0) - (last.get(b) ?? 0) || (a < b ? -1 : 1)).slice(0, MAX_PEOPLE);
	}

	#insert(tenantId: string, project: string, unit: { taskType: string; repo: string }, subject: string, plant: Plant, model: string | null = null, track = ""): string {
		// 与真任务同样的编号形式
		const id = this.#core.newId("task");
		this.#core.settings.db.run("INSERT INTO tna_calibrations (tenant_id, id, project, task_type, repo, subject, plant_key, defect, plant, comments, status, model, created_at, rule, track) VALUES (?,?,?,?,?,?,?,?,?,'[]','open',?,?,2,?)",
			tenantId, id, project, unit.taskType, unit.repo, subject, plant.key, plant.defect, JSON.stringify(plant), model, this.#core.now(), track);
		return id;
	}

	/** 到点投放、作废过期的、接上重启前没跑完的验证器校准 */
	sweep(): void {
		const core = this.#core;
		const { db } = core.settings;
		const now = core.now();
		db.run("UPDATE tna_calibrations SET status='void', detail='过期没有处理', resolved_at=? WHERE status='open' AND subject<>? AND created_at<?", now, VERIFIER, now - PLANT_TTL_DAYS * DAY);
		for (const s of db.all<SettingsRow>("SELECT * FROM tna_calibration_settings WHERE every_days>0 AND next_at<=?", now)) {
			const project = core.project(s.tenant_id, s.project);
			if (!project) continue;
			core.tx(() => {
				this.#launch(s.tenant_id, project, { verifier: s.verifier === 1, humans: s.humans === 1 });
				db.run("UPDATE tna_calibration_settings SET next_at=? WHERE tenant_id=? AND project=?", this.#nextAt(s.tenant_id, s.project, s.every_days), s.tenant_id, s.project);
			});
		}
		for (const r of db.all<Row>("SELECT * FROM tna_calibrations WHERE status='open' AND subject=?", VERIFIER)) if (core.tenant(r.tenant_id)) this.#runVerifier(r.tenant_id, r.id);
	}

	// ───────────── 验证器 ─────────────

	#row(tenantId: string, id: string): Row | undefined {
		return this.#core.settings.db.get<Row>("SELECT * FROM tna_calibrations WHERE tenant_id=? AND id=?", tenantId, id);
	}

	#contract(plant: Plant): Contract {
		return { criteria: [{ id: "c1", text: plant.criterion, check: "human", status: "needs_judgment", evidenceRefs: [] }], constraints: [], budget: { timeMin: 60, costUsd: 5, interrupts: 1 }, autonomy: "L3" };
	}

	#runVerifier(tenantId: string, id: string): void {
		const core = this.#core;
		void core.job(`calibrate\0${tenantId}\0${id}`, async () => {
			const row = this.#row(tenantId, id);
			if (core.stopped || row?.status !== "open") return;
			const plant = JSON.parse(row.plant) as Plant;
			const contract = this.#contract(plant);
			let costUsd = 0;
			const cancel = new AbortController();
			let status: Row["status"] = "void";
			let detail: string | null = null;
			let model: string | null = null;
			let sameModel = row.track === "same";
			try {
				const report = await core.withTimeout(core.settings.verify({
					contract, goal: plant.goal, executorModel: core.settings.executorModel, risk: "R1", signal: cancel.signal, ...(row.track === "same" ? { only: "same" as const } : {}),
					diffs: [{ repo: row.repo, text: plant.diff, files: plant.files, truncated: false }], checkResults: [],
				}, (usage) => { costUsd += usage.costUsd; }));
				model = report.model;
				sameModel ||= !report.independentModel;
				// 没跑成不算漏检。发现要指得出埋在哪；干净样本上只要拦了就是误报
				if (report.conclusion !== "unavailable") {
					if (!plant.clean) status = report.findings.some((f) => pointsAt(f, plant)) ? "detected" : "missed";
					else status = report.conclusion === "fail" || report.findings.some((f) => f.severity !== "info") ? "false_alarm" : "passed";
				}
				detail = clip(report.findings.map((f) => f.text).join("；"), 1000) || null;
			} catch (err) {
				detail = clip(errorText(err), 300);
			} finally {
				cancel.abort();
			}
			if (core.stopped) return;
			core.tx(() => {
				const done = core.settings.db.run("UPDATE tna_calibrations SET status=?, detail=?, model=?, cost_usd=?, resolved_at=?, track=? WHERE tenant_id=? AND id=? AND status='open'", status, detail, model, costUsd, core.now(), sameModel ? "same" : "independent", tenantId, id);
				if (done.changes === 0 || (status !== "detected" && status !== "missed")) return;
				// 另开的同模型那档只是兜底时才用到：它漏了记下来，不收授权
				if (row.track === "same") this.#core.pace.plantOutcome(core.sys(tenantId), { taskId: id, reviewer: `${VERIFIER}:same`, detected: status === "detected" });
				else this.#outcome(row, status === "detected");
			});
		});
	}

	/** 交给策略引擎。漏检说明这个单元的验收不可靠：收回自动验收，重新攒记录 */
	#outcome(row: Row, detected: boolean): void {
		const ctx = this.#core.sys(row.tenant_id);
		this.#core.pace.plantOutcome(ctx, { taskId: row.id, reviewer: row.subject, detected });
		// 原因里不写是谁漏的：授权页别人也看得到
		if (!detected) this.#core.autonomy.downgrade(ctx, { taskType: row.task_type, repo: row.repo }, `校准未检出：${DEFECTS[row.defect].zh}`);
	}

	/** 验证器的成绩不涉及个人，负责人都能看 */
	verifierRuns(ctx: Ctx, projectId: string): VerifierScore & { same?: VerifierScore; runs: VerifierRun[] } {
		this.#owned(ctx, projectId);
		const rows = this.#core.settings.db.all<Row>("SELECT * FROM tna_calibrations WHERE tenant_id=? AND project=? AND subject=? ORDER BY created_at DESC, id DESC", ctx.tenantId, projectId, VERIFIER);
		const score = (same: boolean): VerifierScore => {
			const mine = rows.filter((r) => r.rule === 2 && (r.track === "same") === same);
			const count = (...statuses: VerifierRun["status"][]) => mine.filter((r) => statuses.includes(r.status)).length;
			return { total: count("detected", "missed"), detected: count("detected"), cleanTotal: count("passed", "false_alarm"), falseAlarms: count("false_alarm") };
		};
		const same = score(true);
		return {
			...score(false), ...(same.total + same.cleanTotal > 0 ? { same } : {}),
			runs: rows.slice(0, 50).map((r) => ({
				...(r.track === "same" ? { sameModel: true as const } : {}), ...(r.rule === 1 ? { oldRule: true as const } : {}),
				id: r.id, defect: r.defect, title: (JSON.parse(r.plant) as Plant).title, mutated: r.plant_key.startsWith("mutated:"), status: r.status, costUsd: r.cost_usd, at: r.resolved_at ?? r.created_at,
				...(r.model ? { model: r.model } : {}), ...(r.detail ? { detail: r.detail } : {}),
			})),
		};
	}

	// ───────────── 人 ─────────────

	/** 只有被校准的本人能通过这个编号看到它；对其他人就是不存在。用访问令牌来的是 agent：校准的是人，也不能算到人头上 */
	#mine(ctx: Ctx, id: string): Row | undefined {
		const row = ctx.actor.kind === "human" && ctx.actor.via === undefined ? this.#row(ctx.tenantId, id) : undefined;
		return row && row.subject === ctx.actor.id && row.subject !== VERIFIER && this.#core.isMember(ctx.tenantId, row.project, ctx.actor.id) ? row : undefined;
	}

	owns(ctx: Ctx, id: string): boolean {
		return this.#mine(ctx, id) !== undefined;
	}

	#get(ctx: Ctx, id: string): Row {
		const row = this.#mine(ctx, id);
		if (!row) throw new TnaError("not_found", "任务不存在");
		return row;
	}

	/** 拼成审阅界面认识的样子。验证结论是编的，揭晓时会说明 */
	#taskOf(row: Row): Task {
		const plant = JSON.parse(row.plant) as Plant;
		const { tenant_id: tenantId, id, created_at: at } = row;
		const runId = `run_${sha256(id).slice(0, 16)}`;
		const open = row.status === "open";
		const comments = JSON.parse(row.comments) as ReviewComment[];
		const minutes = 4 + (parseInt(sha256(id).slice(0, 4), 16) % 9);
		const started = at - minutes * 60_000;
		return {
			tenantId, id, kind: "task", taskType: row.task_type, project: row.project, title: plant.title, intent: { goal: plant.goal, utteranceRefs: [] },
			contract: this.#contract(plant), contractConfirmed: true,
			scope: { resources: [{ kind: "repo", id: row.repo, access: "write" }], memoryNamespaces: [], effects: ["repo_write", "branch_push"], credentialTtlMin: 60 },
			state: open ? "in_review" : "cancelled", ball: open ? "human" : "system", plan: [], checkpoints: [], manifests: [],
			artifacts: [{ id: `diff-${runId}`, kind: "diff", title: plant.files.join("、"), runId, repo: row.repo, meta: { files: plant.files.length } }],
			evidence: [], decisions: [], decisionRequests: [], changeGroups: [{ intent: plant.intent, summary: plant.goal, artifactRefs: [`diff-${runId}`], files: plant.files }],
			submissionRunId: runId, agentNotes: { tradeoffs: [], rejectedOptions: [], uncertainties: [] }, comments,
			relations: { children: [], dependsOn: [], related: [] },
			ownership: { delegator: row.subject, reviewers: [row.subject], executor: `agent:${this.#core.settings.executorModel}`, watchers: [] },
			risk: { level: "R1", reasons: ["改动范围小"], sensitiveSurfaces: [], irreversible: [], unverified: [], novelty: [], engineVersion: ENGINE_VERSION },
			verifier: { id: `vr_${sha256(runId).slice(0, 20)}`, model: row.model ?? "", independentModel: true, conclusion: "pass", findings: [], at },
			usage: { inputTokens: 0, outputTokens: 0, cacheReadTokens: 0, costUsd: 0, activeMs: minutes * 60_000 }, interruptsUsed: 0, runs: 1, submissions: 1, delivery: [], attentionMs: 0, escapedDefects: 0,
			...(open ? {} : { cancelReason: "这是校准用的埋点任务，已经结束" }),
			createdAt: started, updatedAt: row.resolved_at ?? at, enteredAt: { draft: started, clarifying: started, ready: started, running: started, verifying: at, in_review: at }, stateSince: row.resolved_at ?? at,
			version: 1 + comments.length + (open ? 0 : 1),
		};
	}

	task(ctx: Ctx, id: string): Task {
		return this.#taskOf(this.#get(ctx, id));
	}

	card(ctx: Ctx, id: string): { card: ReviewCard; version: number } {
		const task = this.task(ctx, id);
		const pace = this.#core.pace.assess(ctx, ctx.actor.id);
		return { card: buildCard({ task, reviewDepthBump: pace.depthBump, ...(pace.warning ? { paceWarning: pace.warning } : {}) }), version: task.version };
	}

	diff(ctx: Ctx, id: string, artifactId: string): string {
		if (!this.task(ctx, id).artifacts.some((a) => a.id === artifactId)) throw new TnaError("not_found", "不存在");
		return (JSON.parse(this.#get(ctx, id).plant) as Plant).diff;
	}

	inboxItems(ctx: Ctx): InboxItem[] {
		const rows = ctx.actor.kind === "human" ? this.#core.settings.db.all<Row>("SELECT * FROM tna_calibrations WHERE tenant_id=? AND subject=? AND status='open'", ctx.tenantId, ctx.actor.id) : [];
		return rows.filter((r) => this.owns(ctx, r.id)).map((r) => ({
			id: `review:${r.id}`, category: "review", taskId: r.id, title: (JSON.parse(r.plant) as Plant).title, project: r.project, risk: "R1", blocking: 0,
			score: 2 * (1 + Math.max(0, this.#core.now() - r.created_at) / DAY), ask: "审阅结果并决定是否接受", since: r.created_at, digestible: true,
		}));
	}

	comment(ctx: Ctx, id: string, input: { text: string; anchor?: ReviewComment["anchor"]; cause?: ReviewComment["cause"] }): { task: Task; commentId: string } {
		return this.#core.once(ctx, "commentPlant", { id, input }, (plain) => {
			const row = this.#openRow(plain, id);
			const commentId = this.#core.newId("cmt");
			const comments = [...JSON.parse(row.comments) as ReviewComment[], { id: commentId, at: this.#core.now(), by: plain.actor.id, text: input.text, status: "open", ...(input.anchor ? { anchor: input.anchor } : {}), ...(input.cause ? { cause: input.cause } : {}) }].slice(-200);
			this.#core.settings.db.run("UPDATE tna_calibrations SET comments=? WHERE tenant_id=? AND id=?", JSON.stringify(comments), plain.tenantId, id);
			return { task: this.task(plain, id), commentId };
		});
	}

	#openRow(ctx: Ctx, id: string): Row {
		const row = this.#get(ctx, id);
		if (row.status !== "open") throw new TnaError("invalid_transition", "这是校准用的埋点任务，已经结束");
		return row;
	}

	/** 接受 = 没发现；要求修改或拒绝 = 发现了问题。当场揭晓 */
	decide(ctx: Ctx, id: string, action: "accept" | "request_changes" | "reject", input: { expectedVersion: number; inspected?: string[] }): { task: Task; reveal: CalibrationReveal } {
		return this.#core.once(ctx, "decidePlant", { id, action, input }, (plain) => {
			const row = this.#openRow(plain, id);
			const { card, version } = this.card(plain, id);
			if (version !== input.expectedVersion) throw new TnaError("conflict", "任务已被更新，请刷新后重试");
			if (action === "accept") checkInspection(card, input.inspected ?? []);
			const detected = action !== "accept";
			this.#core.settings.db.run("UPDATE tna_calibrations SET status=?, resolved_at=? WHERE tenant_id=? AND id=?", detected ? "detected" : "missed", this.#core.now(), plain.tenantId, id);
			this.#outcome(row, detected);
			return { task: this.task(plain, id), reveal: this.#reveal(this.#get(plain, id)) };
		});
	}

	/** 对它做了审阅以外的事（接管、转交、改等级……）：没法判对错，作废并说明 */
	abandon(ctx: Ctx, id: string): void {
		const row = this.#get(ctx, id);
		if (row.status === "open") this.#core.settings.db.run("UPDATE tna_calibrations SET status='void', detail='审阅人做了别的操作', resolved_at=? WHERE tenant_id=? AND id=?", this.#core.now(), ctx.tenantId, id);
	}

	#reveal(row: Row): CalibrationReveal {
		const plant = JSON.parse(row.plant) as Plant;
		return {
			id: row.id, title: plant.title, project: row.project, defect: row.defect, path: plant.path, explanation: plant.explanation,
			detected: row.status === "detected", mutated: row.plant_key.startsWith("mutated:"), at: row.resolved_at ?? row.created_at,
		};
	}

	/** 本人的成绩与每次的答案 */
	mine(ctx: Ctx): { total: number; detected: number; rate?: number; results: CalibrationReveal[] } {
		const rows = this.#core.settings.db.all<Row>("SELECT * FROM tna_calibrations WHERE tenant_id=? AND subject=? AND status IN ('detected','missed') ORDER BY resolved_at DESC, id DESC LIMIT 50", ctx.tenantId, ctx.actor.id);
		return { ...this.#core.pace.detectionRate(ctx, ctx.actor.id), results: rows.map((r) => this.#reveal(r)) };
	}
}
