/** 企业能力的装配：审计、基线、规模复核、令牌、出站 webhook、计费 */
import type { TnaDb } from "../db.ts";
import type { MemoryQuality } from "../api/metrics/collect.ts";
import type { TenantConfig } from "../orchestrator/commands.ts";
import type { TaskStore } from "../task/store.ts";
import type { Ctx } from "../types.ts";
import { AdminAudit } from "./audit.ts";
import { BaselineStore } from "./baseline.ts";
import { type Bill, type BillingConfig, BudgetAlerts, computeBill, DEFAULT_BILLING } from "./billing.ts";
import { Outbound, type OutboundConfig, type Send } from "./outbound.ts";
import { monthOf, monthRange, SizeReviews } from "./sizing.ts";
import { AccessTokens } from "./tokens.ts";

export interface EnterpriseOptions {
	billing?: Partial<BillingConfig>;
	/** 人工时薪（美元），算成本占比用；不配则那一项显示「暂无数据」 */
	hourlyRateUsd?: number;
	outbound?: OutboundConfig;
	/** 记忆模块的质量统计 */
	memoryQuality?: MemoryQuality;
	/** 测试注入 */
	send?: Send;
}

const ALERT_EVERY_MS = 3600_000;

export class Enterprise {
	readonly audit: AdminAudit;
	readonly baselines: BaselineStore;
	readonly sizes: SizeReviews;
	readonly tokens: AccessTokens;
	readonly outbound: Outbound;
	readonly alerts: BudgetAlerts;
	readonly billing: BillingConfig;
	readonly options: EnterpriseOptions;
	readonly #db: TnaDb;
	readonly #store: TaskStore;
	readonly #tenants: readonly TenantConfig[];
	readonly #log: (line: string) => void;
	#timer: NodeJS.Timeout | undefined;

	constructor(db: TnaDb, store: TaskStore, tenants: readonly TenantConfig[], options: EnterpriseOptions = {}, log: (line: string) => void = () => {}) {
		this.#db = db;
		this.#store = store;
		this.#tenants = tenants;
		this.#log = log;
		this.options = options;
		this.audit = new AdminAudit(db);
		this.baselines = new BaselineStore(db, this.audit);
		this.sizes = new SizeReviews(db, this.audit);
		this.tokens = new AccessTokens(db, this.audit);
		this.outbound = new Outbound({ db, audit: this.audit, store, log, ...(options.outbound ? { config: options.outbound } : {}), ...(options.send ? { send: options.send } : {}) });
		this.alerts = new BudgetAlerts(db);
		this.billing = { ...DEFAULT_BILLING, ...options.billing };
	}

	bill(tenantId: string, month: string): Bill {
		const { from, to } = monthRange(month);
		const ctx: Ctx = { tenantId, actor: { kind: "system", id: "billing" } };
		const bill = computeBill({
			month, tasks: this.#store.list(ctx, {}), eventsOf: (id) => this.#store.events(ctx, id), config: this.billing, now: this.#db.clock.now(),
			paces: this.#db.all<{ actor: string; at: number }>("SELECT actor, at FROM review_pace WHERE tenant_id=? AND at>=? AND at<?", tenantId, from, to),
		});
		for (const ratio of this.alerts.reach(tenantId, bill)) this.#log(`[tna-billing] 租户 ${tenantId} ${month} 已用到预算的 ${Math.round(ratio * 100)}%`);
		return bill;
	}

	/** 本月最高一档预算告警 */
	alert(tenantId: string): { month: string; ratio: number; total: number; limit: number; currency: string } | undefined {
		const { monthlyBudget, currency } = this.billing;
		const month = monthOf(this.#db.clock.now());
		const top = monthlyBudget === undefined ? undefined : this.alerts.list(tenantId, month).at(-1);
		return top && { month, ratio: top.ratio, total: top.total, limit: monthlyBudget!, currency };
	}

	checkBudgets(): void {
		if (this.billing.monthlyBudget === undefined) return;
		for (const t of this.#tenants) this.bill(t.id, monthOf(this.#db.clock.now()));
	}

	start(): void {
		this.outbound.start();
		if (this.billing.monthlyBudget === undefined) return;
		const check = () => {
			try {
				this.checkBudgets();
			} catch (err) {
				this.#log(`[tna-billing] 预算检查失败 ${err instanceof Error ? err.name : typeof err}`);
			}
		};
		check();
		this.#timer ??= setInterval(check, ALERT_EVERY_MS);
	}

	async stop(): Promise<void> {
		clearInterval(this.#timer);
		this.#timer = undefined;
		await this.outbound.stop();
	}
}
