/** 自主授权、策略提议与抽检（技术方案 §7.2）。系统只能提议与收回，授予必须是具名的人。 */
import { randomBytes } from "node:crypto";
import { sha256, type TnaDb, TnaError } from "../db.ts";
import {
	type Actor, type AutonomyGrant, type AutonomyLevel, type Criterion, type Ctx, type GrantRef, IRREVERSIBLE_EFFECTS,
	type PolicyProposal, type ReviewCard, type Task,
} from "../types.ts";

export interface Unit { taskType: string; repo: string }
export type Outcome =
	| "accepted_as_is" | "accepted_after_changes" | "rejected" | "auto_accepted"
	| "spot_check_pass" | "spot_check_fail" | "escaped";
export type Rollback =
	| { by: "unit"; taskType: string; repo: string; reason: string }
	| { by: "confirmer"; confirmer: string; reason: string }
	| { by: "all"; reason: string };
export interface GrantHistoryEntry {
	grantId: string;
	action: "grant" | "downgrade" | "rollback";
	level: AutonomyLevel;
	status: AutonomyGrant["status"];
	sampleRate: number;
	reason: string;
	by: Actor;
	at: number;
}
export interface AutoAcceptDecision { accept: boolean; policyId?: string; sampled: boolean; reason: string }

const LEVELS: readonly AutonomyLevel[] = ["L0", "L1", "L2", "L3", "L4"];
const minLevel = (...levels: AutonomyLevel[]): AutonomyLevel => LEVELS[Math.min(...levels.map((l) => LEVELS.indexOf(l)))]!;
const STREAK = 20;
const THEME_RUN = 3;
const PROPOSED_SAMPLE_RATE = 0.1;
/** 打断连续原样接受的结果；downgrade 是降级时写入的标记 */
const BREAKERS = ["accepted_after_changes", "rejected", "spot_check_fail", "escaped", "downgrade"];

/**
 * 抽样由任务 id 与库内私有种子共同决定：可复现，但执行者算不出自己会不会被抽中。
 * 任务 id 会出现在分支名里，只用它做哈希等于把抽检名单告诉执行者。
 */
export function isSampled(seed: string, taskId: string, rate: number): boolean {
	return parseInt(sha256(`${seed}\0${taskId}`).slice(0, 8), 16) / 0x1_0000_0000 < rate;
}

interface GrantRow {
	tenant_id: string; id: string; task_type: string; repo: string; level: AutonomyLevel; confirmed_by: string;
	confirmed_at: number; status: AutonomyGrant["status"]; status_reason: string | null; sample_rate: number;
}
interface ProposalRow {
	tenant_id: string; id: string; kind: PolicyProposal["kind"]; task_type: string; repo: string; evidence: string;
	summary: string; payload: string; status: PolicyProposal["status"]; created_at: number; resolved_by: string | null; resolved_at: number | null;
}

const toGrant = (r: GrantRow): AutonomyGrant => ({
	tenantId: r.tenant_id, id: r.id, taskType: r.task_type, repo: r.repo, level: r.level, confirmedBy: r.confirmed_by,
	confirmedAt: r.confirmed_at, status: r.status, ...(r.status_reason === null ? {} : { statusReason: r.status_reason }), sampleRate: r.sample_rate,
});
const toProposal = (r: ProposalRow): PolicyProposal => ({
	tenantId: r.tenant_id, id: r.id, kind: r.kind, taskType: r.task_type, repo: r.repo,
	evidenceTaskIds: JSON.parse(r.evidence) as string[], summary: r.summary, payload: JSON.parse(r.payload) as Record<string, unknown>,
	status: r.status, createdAt: r.created_at,
	...(r.resolved_by === null ? {} : { resolvedBy: r.resolved_by }), ...(r.resolved_at === null ? {} : { resolvedAt: r.resolved_at }),
});

function requireActor(ctx: Ctx, kinds: Actor["kind"][], what: string): void {
	if (!kinds.includes(ctx.actor.kind) || ctx.actor.id.trim() === "") throw new TnaError("forbidden", `${ctx.actor.kind} 无权${what}`);
}

/** 主题归一：去掉大小写、标点、数字与客套词 */
const themeOf = (text: string): string =>
	text.normalize("NFKC").toLowerCase().replace(/请|麻烦|帮忙|帮我|一下|please/g, "").replace(/[^\p{L}]+/gu, "");

export class AutonomyService {
	readonly #db: TnaDb;
	readonly #defaultMax: AutonomyLevel;
	readonly #seed: string;
	/** 任何一次授权变动在同一事务里通知：收紧要立刻作用到进行中的任务 */
	onChange: ((ctx: Ctx, unit: Unit, why: string) => void) | undefined;

	constructor(db: TnaDb, opts: { defaultMax?: AutonomyLevel } = {}) {
		this.#db = db;
		this.#defaultMax = opts.defaultMax ?? "L3";
		if (this.#defaultMax === "L4") throw new TnaError("invalid_input", "默认上限不能是 L4：自动验收必须有显式授权");
		db.migrate([{
			id: "review-autonomy-1",
			sql: `
CREATE TABLE review_grants (tenant_id TEXT NOT NULL, id TEXT NOT NULL, task_type TEXT NOT NULL, repo TEXT NOT NULL, level TEXT NOT NULL, confirmed_by TEXT NOT NULL, confirmed_at INTEGER NOT NULL, status TEXT NOT NULL, status_reason TEXT, sample_rate REAL NOT NULL, PRIMARY KEY (tenant_id, task_type, repo)) STRICT;
CREATE TABLE review_grant_history (seq INTEGER PRIMARY KEY AUTOINCREMENT, tenant_id TEXT NOT NULL, task_type TEXT NOT NULL, repo TEXT NOT NULL, grant_id TEXT NOT NULL, action TEXT NOT NULL, level TEXT NOT NULL, status TEXT NOT NULL, sample_rate REAL NOT NULL, reason TEXT NOT NULL, actor_kind TEXT NOT NULL, actor_id TEXT NOT NULL, at INTEGER NOT NULL) STRICT;
CREATE TRIGGER review_grant_history_no_update BEFORE UPDATE ON review_grant_history BEGIN SELECT RAISE(ABORT, '授权历史只追加'); END;
CREATE TRIGGER review_grant_history_no_delete BEFORE DELETE ON review_grant_history BEGIN SELECT RAISE(ABORT, '授权历史只追加'); END;
CREATE TABLE review_outcomes (seq INTEGER PRIMARY KEY AUTOINCREMENT, tenant_id TEXT NOT NULL, task_type TEXT NOT NULL, repo TEXT NOT NULL, task_id TEXT NOT NULL, outcome TEXT NOT NULL, by_id TEXT NOT NULL, at INTEGER NOT NULL) STRICT;
CREATE INDEX review_outcomes_unit ON review_outcomes (tenant_id, task_type, repo, seq);
CREATE TABLE review_proposals (tenant_id TEXT NOT NULL, id TEXT NOT NULL, kind TEXT NOT NULL, task_type TEXT NOT NULL, repo TEXT NOT NULL, evidence TEXT NOT NULL, summary TEXT NOT NULL, payload TEXT NOT NULL, status TEXT NOT NULL, created_at INTEGER NOT NULL, resolved_by TEXT, resolved_at INTEGER, watermark INTEGER NOT NULL, PRIMARY KEY (tenant_id, id)) STRICT;
CREATE TABLE review_themes (seq INTEGER PRIMARY KEY AUTOINCREMENT, tenant_id TEXT NOT NULL, task_type TEXT NOT NULL, repo TEXT NOT NULL, task_id TEXT NOT NULL, theme TEXT NOT NULL, text TEXT NOT NULL, outcome_seq INTEGER NOT NULL, UNIQUE (tenant_id, task_type, repo, task_id, theme)) STRICT;
CREATE TABLE review_sampling (id INTEGER PRIMARY KEY CHECK (id = 1), seed TEXT NOT NULL) STRICT;`,
		}]);
		db.run("INSERT OR IGNORE INTO review_sampling (id, seed) VALUES (1, ?)", randomBytes(16).toString("hex"));
		this.#seed = db.get<{ seed: string }>("SELECT seed FROM review_sampling WHERE id=1")!.seed;
	}

	#row(tenantId: string, unit: Unit): GrantRow | undefined {
		return this.#db.get<GrantRow>("SELECT * FROM review_grants WHERE tenant_id=? AND task_type=? AND repo=?", tenantId, unit.taskType, unit.repo);
	}

	/** 精确单元优先；它一旦存在（即使已降级或撤销），"*" 授权就不再适用于它 */
	#applicable(tenantId: string, unit: Unit): GrantRow | undefined {
		return this.#row(tenantId, unit) ?? this.#row(tenantId, { taskType: unit.taskType, repo: "*" });
	}

	#save(ctx: Ctx, unit: Unit, g: { id: string; level: AutonomyLevel; confirmedBy: string; confirmedAt: number; status: AutonomyGrant["status"]; reason: string | null; sampleRate: number }, action: GrantHistoryEntry["action"]): AutonomyGrant {
		this.#db.run("INSERT OR REPLACE INTO review_grants (tenant_id,id,task_type,repo,level,confirmed_by,confirmed_at,status,status_reason,sample_rate) VALUES (?,?,?,?,?,?,?,?,?,?)",
			ctx.tenantId, g.id, unit.taskType, unit.repo, g.level, g.confirmedBy, g.confirmedAt, g.status, g.reason, g.sampleRate);
		this.#db.run("INSERT INTO review_grant_history (tenant_id,task_type,repo,grant_id,action,level,status,sample_rate,reason,actor_kind,actor_id,at) VALUES (?,?,?,?,?,?,?,?,?,?,?,?)",
			ctx.tenantId, unit.taskType, unit.repo, g.id, action, g.level, g.status, g.sampleRate, g.reason ?? "", ctx.actor.kind, ctx.actor.id, this.#db.clock.now());
		this.onChange?.(ctx, unit, `${action === "grant" ? `授权定为 ${g.level}` : action === "rollback" ? "授权回滚" : "授权降级"}（${unit.taskType} × ${unit.repo}，${ctx.actor.id}）${g.reason ? `：${g.reason}` : ""}`);
		return toGrant(this.#row(ctx.tenantId, unit)!);
	}

	grant(ctx: Ctx, input: Unit & { level: AutonomyLevel; sampleRate: number }): AutonomyGrant {
		requireActor(ctx, ["human"], "授予自主权");
		const { taskType, repo, level, sampleRate } = input;
		if (!taskType || !repo || !LEVELS.includes(level) || !(sampleRate >= 0 && sampleRate <= 1)) throw new TnaError("invalid_input", "授权参数不合法");
		return this.#db.tx(() => this.#save(ctx, { taskType, repo }, {
			id: this.#db.newId("grant"), level, confirmedBy: ctx.actor.id, confirmedAt: this.#db.clock.now(), status: "active", reason: null, sampleRate,
		}, "grant"));
	}

	listGrants(ctx: Ctx): AutonomyGrant[] {
		return this.#db.all<GrantRow>("SELECT * FROM review_grants WHERE tenant_id=? ORDER BY task_type, repo", ctx.tenantId).map(toGrant);
	}

	effective(ctx: Ctx, taskType: string, repo: string, requested: AutonomyLevel): AutonomyLevel {
		const row = this.#applicable(ctx.tenantId, { taskType, repo });
		if (!row) return minLevel(requested, this.#defaultMax);
		return row.status === "active" ? minLevel(requested, row.level) : minLevel(requested, row.level, this.#defaultMax);
	}

	/** 这几个仓库上此刻有效的 L4 授权；起草与确认契约时写进契约 */
	l4Grants(ctx: Ctx, taskType: string, repos: readonly string[]): GrantRef[] {
		return repos.flatMap((repo) => {
			const row = this.#applicable(ctx.tenantId, { taskType, repo });
			return row?.status === "active" && row.level === "L4" ? [{ repo, grantId: row.id, confirmedBy: row.confirmed_by, confirmedAt: row.confirmed_at }] : [];
		});
	}

	/** 收回只会缩小权限：人或系统皆可 */
	#withdraw(ctx: Ctx, unit: Unit, status: "downgraded" | "revoked", reason: string, action: "downgrade" | "rollback"): AutonomyGrant {
		const row = this.#row(ctx.tenantId, unit);
		const source = row ?? this.#applicable(ctx.tenantId, unit);
		this.#db.run("INSERT INTO review_outcomes (tenant_id,task_type,repo,task_id,outcome,by_id,at) VALUES (?,?,?,?,?,?,?)",
			ctx.tenantId, unit.taskType, unit.repo, "", "downgrade", ctx.actor.id, this.#db.clock.now());
		// 降级前攒出的提议已经不成立：留着可以一键把授权改回 L4
		this.#db.run("UPDATE review_proposals SET status='dismissed', resolved_by=?, resolved_at=?, watermark=? WHERE tenant_id=? AND kind='auto_accept' AND status='open' AND task_type=? AND (?='*' OR repo=?)",
			ctx.actor.id, this.#db.clock.now(), this.#outcomeSeq(), ctx.tenantId, unit.taskType, unit.repo, unit.repo);
		return this.#save(ctx, unit, {
			id: row?.id ?? this.#db.newId("grant"),
			level: minLevel(source?.level ?? this.#defaultMax, "L3", this.#defaultMax),
			confirmedBy: source?.confirmed_by ?? ctx.actor.id,
			confirmedAt: source?.confirmed_at ?? this.#db.clock.now(),
			status, reason, sampleRate: source?.sample_rate ?? 0,
		}, action);
	}

	downgrade(ctx: Ctx, unit: Unit, reason: string): AutonomyGrant {
		requireActor(ctx, ["human", "system"], "降级自主权");
		return this.#db.tx(() => this.#withdraw(ctx, unit, "downgraded", reason, "downgrade"));
	}

	rollback(ctx: Ctx, input: Rollback): AutonomyGrant[] {
		requireActor(ctx, ["human", "system"], "回滚授权");
		return this.#db.tx(() => {
			const units: Unit[] = input.by === "unit" ? [{ taskType: input.taskType, repo: input.repo }]
				: this.listGrants(ctx).filter((g) => g.status === "active" && (input.by === "all" || g.confirmedBy === input.confirmer));
			return units.map((u) => this.#withdraw(ctx, { taskType: u.taskType, repo: u.repo }, "revoked", input.reason, "rollback"));
		});
	}

	history(ctx: Ctx, unit: Unit): GrantHistoryEntry[] {
		return this.#db.all<{ grant_id: string; action: GrantHistoryEntry["action"]; level: AutonomyLevel; status: AutonomyGrant["status"]; sample_rate: number; reason: string; actor_kind: Actor["kind"]; actor_id: string; at: number }>(
			"SELECT * FROM review_grant_history WHERE tenant_id=? AND task_type=? AND repo=? ORDER BY seq", ctx.tenantId, unit.taskType, unit.repo,
		).map((r) => ({ grantId: r.grant_id, action: r.action, level: r.level, status: r.status, sampleRate: r.sample_rate, reason: r.reason, by: { kind: r.actor_kind, id: r.actor_id }, at: r.at }));
	}

	decideAutoAccept(ctx: Ctx, task: Task, card: ReviewCard): AutoAcceptDecision {
		const no = (reason: string, sampled = false): AutoAcceptDecision => ({ accept: false, sampled, reason });
		if (task.tenantId !== ctx.tenantId || card.taskId !== task.id) return no("任务与审阅卡不匹配");
		if (task.state !== "in_review") return no("任务不在待审阅状态");
		if (card.risk !== "R0" || task.risk?.level !== "R0") return no("风险不是 R0");
		if (card.unverified.length > 0 || task.risk.unverified.length > 0) return no("存在未验证项");
		const criteria = [...card.criteria, ...(task.contract?.criteria ?? [])];
		if (card.criteria.length === 0 || criteria.some((c) => c.status !== "pass")) return no("验收标准没有全部通过");
		for (const v of [card.verifier, task.verifier ?? card.verifier]) {
			if (v?.conclusion !== "pass" || v.findings.some((f) => f.severity === "blocker")) return no("独立验证没有通过");
		}
		if (task.risk.irreversible.length > 0 || task.scope?.effects.some((e) => IRREVERSIBLE_EFFECTS.has(e))) return no("包含不可逆副作用");

		const repos = new Set<string>();
		for (const g of task.scope?.resources ?? []) {
			if (g.access === "write" && g.kind !== "service") repos.add(g.kind === "path" ? g.id.split(":")[0]! : g.id);
		}
		for (const a of card.artifacts) if (a.repo) repos.add(a.repo);
		if (repos.size === 0) return no("无法确定涉及的仓库");

		const requested = task.contract?.autonomy ?? "L0";
		const grants: GrantRow[] = [];
		for (const repo of repos) {
			const row = this.#applicable(ctx.tenantId, { taskType: task.taskType, repo });
			if (!row || row.status !== "active" || row.level !== "L4" || requested !== "L4") return no(`仓库 ${repo} 没有有效的 L4 授权`);
			grants.push(row);
		}
		if (isSampled(this.#seed, task.id, Math.max(...grants.map((g) => g.sample_rate)))) return no("抽中人工复核", true);
		const policyId = [...new Set(grants.map((g) => g.id))].sort().join(",");
		return { accept: true, policyId, sampled: false, reason: "R0 且已授权 L4" };
	}

	recordOutcome(ctx: Ctx, input: Unit & { taskId: string; outcome: Outcome; by: string }): { proposal?: PolicyProposal; downgraded: boolean } {
		requireActor(ctx, input.outcome === "auto_accepted" ? ["human", "system", "policy"] : ["human", "system"], "记录审阅结果");
		const { taskType, repo, taskId, outcome, by } = input;
		if (!taskType || !repo || repo === "*" || !taskId) throw new TnaError("invalid_input", "审阅结果必须落在具体单元上");
		return this.#db.tx(() => {
			// 重试的重复记录不能凑出连续次数。负面结果不去重：同一任务的第二个缺陷照样要收回授权
			if (["accepted_as_is", "auto_accepted", "spot_check_pass"].includes(outcome) && this.#db.get("SELECT 1 AS ok FROM review_outcomes WHERE tenant_id=? AND task_type=? AND repo=? AND task_id=? AND outcome=?", ctx.tenantId, taskType, repo, taskId, outcome)) {
				return { downgraded: false };
			}
			this.#db.run("INSERT INTO review_outcomes (tenant_id,task_type,repo,task_id,outcome,by_id,at) VALUES (?,?,?,?,?,?,?)", ctx.tenantId, taskType, repo, taskId, outcome, by, this.#db.clock.now());
			if (outcome === "spot_check_fail" || outcome === "escaped") {
				this.#withdraw(ctx, { taskType, repo }, "downgraded", outcome === "escaped" ? `逃逸缺陷：${taskId}` : `抽检失败：${taskId}`, "downgrade");
				return { downgraded: true };
			}
			const proposal = outcome === "accepted_as_is" ? this.#proposeAutoAccept(ctx, { taskType, repo }) : undefined;
			return proposal ? { proposal, downgraded: false } : { downgraded: false };
		});
	}

	#proposeAutoAccept(ctx: Ctx, unit: Unit): PolicyProposal | undefined {
		const grant = this.#applicable(ctx.tenantId, unit);
		if (grant?.status === "active" && grant.level === "L4") return undefined;
		const last = this.#db.get<{ status: string; watermark: number }>(
			"SELECT status, watermark FROM review_proposals WHERE tenant_id=? AND kind='auto_accept' AND task_type=? AND repo=? ORDER BY watermark DESC, rowid DESC LIMIT 1",
			ctx.tenantId, unit.taskType, unit.repo);
		if (last?.status === "open") return undefined;
		// 被驳回后要重新攒满次数，不能下一次又提
		const rows = this.#db.all<{ task_id: string; outcome: string }>(
			`SELECT task_id, outcome FROM review_outcomes WHERE tenant_id=? AND task_type=? AND repo=? AND seq>? AND outcome IN (${["accepted_as_is", ...BREAKERS].map(() => "?").join(",")}) ORDER BY seq DESC LIMIT ?`,
			ctx.tenantId, unit.taskType, unit.repo, last?.watermark ?? 0, "accepted_as_is", ...BREAKERS, STREAK);
		if (rows.length < STREAK || rows.some((r) => r.outcome !== "accepted_as_is")) return undefined;
		return this.#insertProposal(ctx, {
			kind: "auto_accept", ...unit, evidenceTaskIds: rows.map((r) => r.task_id).reverse(),
			summary: `${unit.taskType} 在 ${unit.repo} 连续 ${STREAK} 次原样接受，建议 R0 自动验收`,
			payload: { level: "L4", sampleRate: PROPOSED_SAMPLE_RATE },
		});
	}

	#outcomeSeq(): number {
		return this.#db.get<{ seq: number }>("SELECT COALESCE(MAX(seq),0) AS seq FROM review_outcomes")!.seq;
	}

	#insertProposal(ctx: Ctx, p: Pick<PolicyProposal, "kind" | "taskType" | "repo" | "evidenceTaskIds" | "summary" | "payload">, watermark = this.#outcomeSeq()): PolicyProposal {
		const id = this.#db.newId("prop");
		this.#db.run("INSERT INTO review_proposals (tenant_id,id,kind,task_type,repo,evidence,summary,payload,status,created_at,watermark) VALUES (?,?,?,?,?,?,?,?,?,?,?)",
			ctx.tenantId, id, p.kind, p.taskType, p.repo, JSON.stringify(p.evidenceTaskIds), p.summary, JSON.stringify(p.payload), "open", this.#db.clock.now(), watermark);
		return this.#proposal(ctx, id);
	}

	#proposal(ctx: Ctx, id: string): PolicyProposal {
		const row = this.#db.get<ProposalRow>("SELECT * FROM review_proposals WHERE tenant_id=? AND id=?", ctx.tenantId, id);
		if (!row) throw new TnaError("not_found", "提议不存在");
		return toProposal(row);
	}

	propose(ctx: Ctx, input: Pick<PolicyProposal, "kind" | "taskType" | "repo" | "evidenceTaskIds" | "summary" | "payload">): PolicyProposal {
		requireActor(ctx, ["human", "system"], "提议策略");
		return this.#db.tx(() => this.#insertProposal(ctx, input));
	}

	listProposals(ctx: Ctx, status?: PolicyProposal["status"]): PolicyProposal[] {
		return this.#db.all<ProposalRow>("SELECT * FROM review_proposals WHERE tenant_id=? AND (? IS NULL OR status=?) ORDER BY rowid", ctx.tenantId, status ?? null, status ?? null).map(toProposal);
	}

	#resolve(ctx: Ctx, id: string, status: "confirmed" | "dismissed"): PolicyProposal {
		const current = this.#proposal(ctx, id);
		if (current.status !== "open") throw new TnaError("conflict", "提议已经处理过");
		this.#db.run("UPDATE review_proposals SET status=?, resolved_by=?, resolved_at=? WHERE tenant_id=? AND id=?", status, ctx.actor.id, this.#db.clock.now(), ctx.tenantId, id);
		// 水位推到处理时刻：驳回之前攒下的次数不能让它立刻再提一次
		const table = current.kind === "default_criterion" ? "review_themes" : "review_outcomes";
		this.#db.run(`UPDATE review_proposals SET watermark=(SELECT COALESCE(MAX(seq),0) FROM ${table}) WHERE tenant_id=? AND id=?`, ctx.tenantId, id);
		return this.#proposal(ctx, id);
	}

	confirm(ctx: Ctx, id: string): PolicyProposal {
		requireActor(ctx, ["human"], "确认策略提议");
		return this.#db.tx(() => {
			const p = this.#resolve(ctx, id, "confirmed");
			if (p.kind === "auto_accept") {
				const rate = p.payload.sampleRate;
				this.grant(ctx, { taskType: p.taskType, repo: p.repo, level: "L4", sampleRate: typeof rate === "number" ? rate : PROPOSED_SAMPLE_RATE });
			}
			return p;
		});
	}

	dismiss(ctx: Ctx, id: string): PolicyProposal {
		requireActor(ctx, ["human"], "驳回策略提议");
		return this.#db.tx(() => this.#resolve(ctx, id, "dismissed"));
	}

	recordChangeTheme(ctx: Ctx, input: Unit & { taskId: string; text: string; theme?: string }): PolicyProposal | undefined {
		requireActor(ctx, ["human", "system"], "记录修改主题");
		const { taskType, repo, taskId, text } = input;
		const theme = themeOf(input.theme ?? text);
		if (!theme) return undefined;
		return this.#db.tx(() => {
			this.#db.run("INSERT OR IGNORE INTO review_themes (tenant_id,task_type,repo,task_id,theme,text,outcome_seq) VALUES (?,?,?,?,?,?,?)", ctx.tenantId, taskType, repo, taskId, theme, text, this.#outcomeSeq());
			const prior = this.#db.all<{ status: string; payload: string; watermark: number }>(
				"SELECT status, payload, watermark FROM review_proposals WHERE tenant_id=? AND kind='default_criterion' AND task_type=? AND repo=?", ctx.tenantId, taskType, repo,
			).filter((p) => (JSON.parse(p.payload) as { theme?: string }).theme === theme);
			if (prior.some((p) => p.status !== "dismissed")) return undefined;
			const since = Math.max(0, ...prior.map((p) => p.watermark));
			const recent = this.#db.all<{ task_id: string; first: number; hit: number; outcome_seq: number; theme_seq: number }>(
				`SELECT task_id, MIN(seq) AS first, MAX(theme=?) AS hit, MIN(outcome_seq) AS outcome_seq, MAX(CASE WHEN theme=? THEN seq END) AS theme_seq
				 FROM review_themes WHERE tenant_id=? AND task_type=? AND repo=? GROUP BY task_id ORDER BY first DESC LIMIT ?`,
				theme, theme, ctx.tenantId, taskType, repo, THEME_RUN);
			// 驳回时记下的是主题序号：只有之后的新任务才算数
			if (recent.length < THEME_RUN || recent.some((r) => !r.hit || r.theme_seq <= since)) return undefined;
			// 中间有别的任务原样接受，就不算连续
			const ids = recent.map((r) => r.task_id);
			const clean = this.#db.get(
				`SELECT 1 AS ok FROM review_outcomes WHERE tenant_id=? AND task_type=? AND repo=? AND outcome='accepted_as_is' AND seq>? AND task_id NOT IN (${ids.map(() => "?").join(",")}) LIMIT 1`,
				ctx.tenantId, taskType, repo, Math.min(...recent.map((r) => r.outcome_seq)), ...ids);
			if (clean) return undefined;
			const mark = this.#db.get<{ seq: number }>("SELECT MAX(seq) AS seq FROM review_themes")!.seq;
			return this.#insertProposal(ctx, {
				kind: "default_criterion", taskType, repo, evidenceTaskIds: [...ids].reverse(),
				summary: `连续 ${THEME_RUN} 个任务被要求做同类修改：${text}`, payload: { theme, text },
			}, mark);
		});
	}

	defaultCriteria(ctx: Ctx, taskType: string, repo: string): Criterion[] {
		return this.#db.all<ProposalRow>(
			"SELECT * FROM review_proposals WHERE tenant_id=? AND kind='default_criterion' AND status='confirmed' AND task_type=? AND repo IN (?, '*') ORDER BY rowid", ctx.tenantId, taskType, repo,
		).map(toProposal).map((p) => {
			const { text, command } = p.payload;
			const c: Criterion = {
				id: `default:${p.id}`, text: typeof text === "string" ? text : p.summary,
				check: typeof command === "string" ? "machine" : "human", status: "pending", evidenceRefs: [],
			};
			if (typeof command === "string") c.command = command;
			if (p.repo !== "*") c.repo = p.repo;
			return c;
		});
	}
}
