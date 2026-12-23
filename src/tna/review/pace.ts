/** 审阅节奏检测与埋点缺陷校准（技术方案 §7.3）。个人检出率只有本人可见。 */
import { type TnaDb, TnaError } from "../db.ts";
import type { Ctx, ReviewAction, RiskLevel } from "../types.ts";

export const TARGET_MS: Readonly<Record<RiskLevel, number>> = { R0: 15_000, R1: 30_000, R2: 120_000, R3: 300_000 };
const WINDOW = 20;
/** 校准样本少，三次起就看；只看最近十次，进步了提示就消失 */
const MIN_PLANTS = 3;
const PLANT_WINDOW = 10;
const MIN_DETECTION = 0.7;
/** 打开到决定不足这么久，读不完一张卡片：不算达标 */
export const MIN_PLAUSIBLE_MS = 5_000;

export class PaceMonitor {
	readonly #db: TnaDb;

	constructor(db: TnaDb) {
		this.#db = db;
		db.migrate([{
			id: "review-pace-1",
			sql: `
CREATE TABLE review_pace (seq INTEGER PRIMARY KEY AUTOINCREMENT, tenant_id TEXT NOT NULL, actor TEXT NOT NULL, task_id TEXT NOT NULL, risk TEXT NOT NULL, action TEXT NOT NULL, attention_ms INTEGER NOT NULL, at INTEGER NOT NULL) STRICT;
CREATE INDEX review_pace_actor ON review_pace (tenant_id, actor, seq);
CREATE TABLE review_plants (tenant_id TEXT NOT NULL, task_id TEXT NOT NULL, reviewer TEXT NOT NULL, detected INTEGER NOT NULL, at INTEGER NOT NULL, PRIMARY KEY (tenant_id, task_id, reviewer)) STRICT;`,
		}, {
			id: "review-attention-1",
			sql: `
CREATE TABLE review_opened (tenant_id TEXT NOT NULL, actor TEXT NOT NULL, task_id TEXT NOT NULL, at INTEGER NOT NULL, PRIMARY KEY (tenant_id, actor, task_id)) STRICT;
CREATE TABLE review_credited (tenant_id TEXT NOT NULL, actor TEXT NOT NULL, until INTEGER NOT NULL, PRIMARY KEY (tenant_id, actor)) STRICT;`,
		}]);
	}

	/** 服务端看到这个人打开了任务；重复打开不往后挪起点 */
	opened(ctx: Ctx, taskId: string): void {
		this.#db.tx(() => this.#db.run("INSERT OR IGNORE INTO review_opened (tenant_id,actor,task_id,at) VALUES (?,?,?,?)", ctx.tenantId, ctx.actor.id, taskId, this.#db.clock.now()));
	}

	/**
	 * 上报的时长里能认多少：不超过打开到现在，几个标签页并着看的同一段时间只认一次。
	 * 没打开过就是 0，即「没有记录」。
	 */
	credit(ctx: Ctx, taskId: string, reportedMs: number): number {
		if (!(reportedMs > 0)) return 0;
		return this.#db.tx(() => {
			const open = this.#db.get<{ at: number }>("SELECT at FROM review_opened WHERE tenant_id=? AND actor=? AND task_id=?", ctx.tenantId, ctx.actor.id, taskId);
			if (!open) return 0;
			const now = this.#db.clock.now();
			const last = this.#db.get<{ until: number }>("SELECT until FROM review_credited WHERE tenant_id=? AND actor=?", ctx.tenantId, ctx.actor.id);
			const from = Math.max(open.at, last?.until ?? 0);
			const ms = Math.round(Math.max(0, Math.min(reportedMs, now - from)));
			if (ms === 0) return 0;
			this.#db.run("INSERT INTO review_credited (tenant_id,actor,until) VALUES (?,?,?) ON CONFLICT (tenant_id,actor) DO UPDATE SET until=excluded.until", ctx.tenantId, ctx.actor.id, from + ms);
			this.#db.run("UPDATE review_opened SET at=? WHERE tenant_id=? AND actor=? AND task_id=?", now, ctx.tenantId, ctx.actor.id, taskId);
			return ms;
		});
	}

	record(ctx: Ctx, input: { taskId: string; risk: RiskLevel; action: ReviewAction; attentionMs: number }): void {
		if (ctx.actor.kind !== "human") throw new TnaError("forbidden", "只记录人的审阅");
		if (!(input.attentionMs >= 0) || !(input.risk in TARGET_MS)) throw new TnaError("invalid_input", "审阅记录不合法");
		this.#db.tx(() => this.#db.run("INSERT INTO review_pace (tenant_id,actor,task_id,risk,action,attention_ms,at) VALUES (?,?,?,?,?,?,?)",
			ctx.tenantId, ctx.actor.id, input.taskId, input.risk, input.action, Math.round(input.attentionMs), this.#db.clock.now()));
	}

	assess(ctx: Ctx, actor: string): { warning?: string; depthBump: 0 | 1 } {
		if (ctx.actor.kind !== "system" && !(ctx.actor.kind === "human" && ctx.actor.id === actor)) {
			throw new TnaError("forbidden", "无权读取他人的审阅节奏");
		}
		const missed = this.#misses(ctx.tenantId, actor);
		if (missed) return { warning: missed, depthBump: 1 };
		const rows = this.#db.all<{ risk: RiskLevel; action: ReviewAction; attention_ms: number }>(
			"SELECT risk, action, attention_ms FROM review_pace WHERE tenant_id=? AND actor=? ORDER BY seq DESC LIMIT ?", ctx.tenantId, actor, WINDOW);
		if (rows.length < WINDOW) return { depthBump: 0 };
		const acceptRate = rows.filter((r) => r.action === "accept").length / rows.length;
		// 各风险档目标不同，先归一成比值再取中位数
		const ratios = rows.map((r) => r.attention_ms / TARGET_MS[r.risk]).sort((a, b) => a - b);
		const median = (ratios[WINDOW / 2 - 1]! + ratios[WINDOW / 2]!) / 2;
		if (acceptRate < 0.95 || median >= 1 / 3) return { depthBump: 0 };
		return { warning: `最近 ${WINDOW} 次审阅几乎全部接受且用时很短，本次请展开查看改动与验收标准`, depthBump: 1 };
	}

	/** 校准里漏得多的人，接受前多看几块；只对本人说 */
	#misses(tenantId: string, actor: string): string | undefined {
		const recent = this.#db.all<{ detected: number }>("SELECT detected FROM review_plants WHERE tenant_id=? AND reviewer=? ORDER BY at DESC, rowid DESC LIMIT ?", tenantId, actor, PLANT_WINDOW);
		const found = recent.filter((r) => r.detected === 1).length;
		if (recent.length < MIN_PLANTS || found / recent.length >= MIN_DETECTION) return undefined;
		return `最近 ${recent.length} 次校准你发现了 ${found} 处缺陷，本次请展开查看改动与验收标准`;
	}

	plantOutcome(ctx: Ctx, input: { taskId: string; reviewer: string; detected: boolean }): void {
		if (ctx.actor.kind !== "system") throw new TnaError("forbidden", "埋点结果只能由系统记录");
		this.#db.tx(() => this.#db.run("INSERT OR IGNORE INTO review_plants (tenant_id,task_id,reviewer,detected,at) VALUES (?,?,?,?,?)",
			ctx.tenantId, input.taskId, input.reviewer, input.detected ? 1 : 0, this.#db.clock.now()));
	}

	detectionRate(ctx: Ctx, reviewer: string): { total: number; detected: number; rate?: number } {
		if (reviewer !== "verifier" && !(ctx.actor.kind === "human" && ctx.actor.id === reviewer)) {
			throw new TnaError("forbidden", "个人检出率只有本人可见");
		}
		const r = this.#db.get<{ total: number; detected: number }>(
			"SELECT COUNT(*) AS total, COALESCE(SUM(detected),0) AS detected FROM review_plants WHERE tenant_id=? AND reviewer=?", ctx.tenantId, reviewer)!;
		return r.total === 0 ? { total: 0, detected: 0 } : { total: r.total, detected: r.detected, rate: r.detected / r.total };
	}
}
