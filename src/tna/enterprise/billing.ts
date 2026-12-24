/**
 * 计费视图（PRD §5.4）：审阅席位 + 已验收需求点。只出账单，不接支付渠道，也不发起扣款。
 * 返工和失败任务的模型费用由产品承担，列出来但不收钱。
 */
import type { TnaDb } from "../db.ts";
import { type RequirementSize, SIZE_POINTS, type Task, type TaskEvent } from "../types.ts";
import { OBSERVATION_MS, releasedAt } from "../api/metrics/value.ts";
import { toCsv } from "./csv.ts";
import { monthRange } from "./sizing.ts";

export interface BillingConfig {
	currency: string;
	seatPrice: number;
	pointPrice: number;
	/** 当月预算；不设就不告警 */
	monthlyBudget?: number;
	/** 用掉预算的这些比例时各告警一次 */
	alertAt: number[];
}
export const DEFAULT_BILLING: BillingConfig = { currency: "USD", seatPrice: 0, pointPrice: 0, alertAt: [0.8, 1] };

export interface Seat { actor: string; actions: number; lastAt: number }
export interface PointLine { taskId: string; title: string; project: string; size: RequirementSize; points: number; at: number }
export type CreditLine = PointLine & { acceptedAt: number };

export interface Bill {
	month: string;
	currency: string;
	/** 当月还没过完，数字还会变 */
	open: boolean;
	seats: { count: number; price: number; amount: number; people: Seat[] };
	points: { count: number; price: number; amount: number; lines: PointLine[] };
	/** 观察期内出了缺陷的需求，把收过的点数退回来 */
	credits: { count: number; price: number; amount: number; lines: CreditLine[] };
	/** 产品承担，不计入应付 */
	rework: { modelCostUsd: number; tasks: number };
	total: number;
	budget?: { limit: number; used: number; reached: number[] };
}

const REVIEW_EVENTS = new Set<TaskEvent["body"]["type"]>(["review.confirmed", "task.accepted", "changes.requested"]);
const cents = (n: number): number => Math.round(n * 100) / 100;

export interface BillInput {
	month: string;
	/** 全租户的任务与事件 */
	tasks: readonly Task[];
	eventsOf: (taskId: string) => readonly TaskEvent[];
	/** 审阅节奏表里当月的动作（含没有对应事件的拒绝） */
	paces: readonly { actor: string; at: number }[];
	config: BillingConfig;
	now: number;
}

export function computeBill(input: BillInput): Bill {
	const { month, tasks, eventsOf, config } = input;
	const { from, to } = monthRange(month);
	const within = (at: number | undefined): boolean => at !== undefined && at >= from && at < to;
	const byId = new Map(tasks.map((t) => [t.id, t]));

	const people = new Map<string, Seat>();
	const seat = (actor: string, at: number, counted: boolean) => {
		const s = people.get(actor) ?? { actor, actions: 0, lastAt: 0 };
		people.set(actor, { actor, actions: s.actions + (counted ? 1 : 0), lastAt: Math.max(s.lastAt, at) });
	};
	for (const p of input.paces) if (within(p.at)) seat(p.actor, p.at, true);

	const line = (t: Task, at: number): PointLine => ({ taskId: t.id, title: t.title, project: t.project, size: t.size!, points: SIZE_POINTS[t.size!], at });
	const lines: PointLine[] = [];
	const credits: CreditLine[] = [];
	const rework = { modelCostUsd: 0, tasks: 0 };
	for (const t of tasks) {
		const own = eventsOf(t.id);
		let redo = false;
		let cost = 0;
		for (const e of own) {
			// 审阅节奏已经记过次数的动作这里只保证占席位，不重复计数
			if (within(e.at) && e.actor.kind === "human" && REVIEW_EVENTS.has(e.body.type)) seat(e.actor.id, e.at, false);
			if (e.body.type === "changes.requested" || e.body.type === "rerun.requested" || e.body.type === "upstream.changed" || e.body.type === "self_check.failed" || e.body.type === "task.retried") redo = true;
			if (within(e.at) && e.body.type === "usage.recorded" && (redo || t.state === "failed" || t.state === "cancelled")) cost += e.body.usage.costUsd;
		}
		if (cost > 0) {
			rework.tasks++;
			rework.modelCostUsd += cost;
		}

		const acceptedAt = t.enteredAt.accepted;
		if (t.kind !== "requirement" || !t.size || t.state !== "accepted" || acceptedAt === undefined) continue;
		if (within(acceptedAt)) lines.push(line(t, acceptedAt));
		const until = (releasedAt(t) ?? acceptedAt) + OBSERVATION_MS;
		const family = [t];
		for (const x of family) for (const id of x.relations.children) if (byId.has(id)) family.push(byId.get(id)!);
		// 一个需求只退一次，按最早那个缺陷所在的月份退
		const first = family.flatMap((x) => eventsOf(x.id)).filter((e) => e.body.type === "defect.escaped" && e.at < until).map((e) => e.at).sort((a, b) => a - b)[0];
		if (first !== undefined && within(first)) credits.push({ ...line(t, first), acceptedAt });
	}

	const sum = (list: readonly PointLine[]) => list.reduce((n, l) => n + l.points, 0);
	const part = (count: number, price: number) => ({ count, price, amount: cents(count * price) });
	const seats = { ...part(people.size, config.seatPrice), people: [...people.values()].sort((a, b) => (a.actor < b.actor ? -1 : 1)) };
	const points = { ...part(sum(lines), config.pointPrice), lines: lines.sort((a, b) => a.at - b.at) };
	const credit = { ...part(sum(credits), config.pointPrice), lines: credits.sort((a, b) => a.at - b.at) };
	const total = cents(seats.amount + points.amount - credit.amount);
	const budget = config.monthlyBudget;
	return {
		month, currency: config.currency, open: input.now < to, seats, points, credits: credit, rework: { ...rework, modelCostUsd: cents(rework.modelCostUsd) }, total,
		...(budget === undefined ? {} : { budget: { limit: budget, used: budget === 0 ? (total > 0 ? 1 : 0) : total / budget, reached: config.alertAt.filter((r) => total > 0 && total >= budget * r).sort((a, b) => a - b) } }),
	};
}

export function billCsv(bill: Bill): string {
	const date = (at: number) => new Date(at).toISOString();
	return toCsv([
		["type", "month", "id", "title", "project", "size", "quantity", "unit_price", "amount", "currency", "at"],
		...bill.seats.people.map((p) => ["seat", bill.month, p.actor, "", "", "", 1, bill.seats.price, bill.seats.price, bill.currency, date(p.lastAt)]),
		...bill.points.lines.map((l) => ["points", bill.month, l.taskId, l.title, l.project, l.size, l.points, bill.points.price, cents(l.points * bill.points.price), bill.currency, date(l.at)]),
		...bill.credits.lines.map((l) => ["credit", bill.month, l.taskId, l.title, l.project, l.size, l.points, bill.credits.price, -cents(l.points * bill.credits.price), bill.currency, date(l.at)]),
		["rework_not_charged", bill.month, "", "", "", "", bill.rework.tasks, 0, 0, bill.currency, ""],
		["total", bill.month, "", "", "", "", "", "", bill.total, bill.currency, ""],
	]);
}

/** 每个阈值每月只告警一次；返回这次新到的 */
export class BudgetAlerts {
	readonly #db: TnaDb;
	constructor(db: TnaDb) {
		this.#db = db;
		db.migrate([{
			id: "enterprise-budget-1",
			sql: "CREATE TABLE IF NOT EXISTS tna_budget_alerts (tenant_id TEXT NOT NULL, month TEXT NOT NULL, ratio REAL NOT NULL, total REAL NOT NULL, at INTEGER NOT NULL, PRIMARY KEY (tenant_id, month, ratio)) STRICT;",
		}]);
	}
	reach(tenantId: string, bill: Bill): number[] {
		return this.#db.tx(() => (bill.budget?.reached ?? []).filter((ratio) =>
			this.#db.run("INSERT OR IGNORE INTO tna_budget_alerts (tenant_id, month, ratio, total, at) VALUES (?,?,?,?,?)", tenantId, bill.month, ratio, bill.total, this.#db.clock.now()).changes > 0));
	}
	list(tenantId: string, month: string): { ratio: number; total: number; at: number }[] {
		return this.#db.all("SELECT ratio, total, at FROM tna_budget_alerts WHERE tenant_id=? AND month=? ORDER BY ratio", tenantId, month);
	}
}
