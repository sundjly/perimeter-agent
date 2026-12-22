import { hashOf, TnaDb, TnaError } from "../db.ts";
import { type Ctx, type EffectClass, IRREVERSIBLE_EFFECTS, type Release, type TaskEventBody } from "../types.ts";
import type { EffectRecord, TaskStore } from "./store.ts";

/** 每次重新检查都换一个键：上一次的确认与执行结果不会被下一次沿用 */
export const releaseKey = (r: Pick<Release, "repo" | "attempt">): string => `release:${r.repo}:${r.attempt}`;

export interface EffectRequest { key: string; class: EffectClass; description: string; args: unknown }

export type ReconcileResult = { happened: true; result: string } | { happened: false } | { happened: "unknown" };

export interface EffectIo {
	execute(): Promise<string>;
	/** 查真实世界：这个副作用到底发生了没有 */
	reconcile(): Promise<ReconcileResult>;
}

/** 按库共享：同一进程里两个账本实例也不能把同一个键执行两次 */
const inflight = new WeakMap<TnaDb, Map<string, { argsHash: string; promise: Promise<string> }>>();

/**
 * 副作用账本（技术方案 §4.3）：先登记意图、再执行、后结算。
 * 已登记未结算的条目只能先对账，查不清就停下来，绝不盲目重放。
 */
export class EffectLedger {
	#store: TaskStore;
	#db: TnaDb;

	constructor(store: TaskStore, db: TnaDb) {
		this.#store = store;
		this.#db = db;
	}

	async perform(ctx: Ctx, taskId: string, intent: EffectRequest, io: EffectIo): Promise<string> {
		this.#store.get(ctx, taskId);
		const argsHash = hashOf({ class: intent.class, args: intent.args });
		let running = inflight.get(this.#db);
		if (!running) inflight.set(this.#db, running = new Map());
		const slot = JSON.stringify([ctx.tenantId, taskId, intent.key]);
		const current = running.get(slot);
		if (current) {
			if (current.argsHash !== argsHash) throw new TnaError("idempotency_mismatch", "同一副作用键对应了不同的参数");
			return current.promise;
		}
		const promise = this.#perform(ctx, taskId, intent, argsHash, io).finally(() => running.delete(slot));
		running.set(slot, { argsHash, promise });
		return promise;
	}

	unsettled(tenantId: string): EffectRecord[] {
		return this.#store.unsettledEffects(tenantId);
	}

	async #perform(ctx: Ctx, taskId: string, intent: EffectRequest, argsHash: string, io: EffectIo): Promise<string> {
		const prev = this.#store.effect(ctx, taskId, intent.key);
		if (prev && prev.argsHash !== argsHash) throw new TnaError("idempotency_mismatch", "同一副作用键对应了不同的参数");
		if (prev?.status === "done") return prev.result ?? "";
		// 账本事件不沿用调用方的幂等键：一次 perform 会写两条不同的事件
		const write = (body: TaskEventBody) => void this.#store.append({ tenantId: ctx.tenantId, actor: ctx.actor }, taskId, [body]);
		const settle = (outcome: "done" | "not_executed", result?: string) =>
			write({ type: "effect.settled", key: intent.key, outcome, ...(result === undefined ? {} : { result }) });

		if (prev?.status === "intended") {
			const seen = await io.reconcile();
			if (seen.happened === true) {
				settle("done", seen.result);
				return seen.result;
			}
			if (seen.happened !== false) throw new TnaError("unavailable", "无法确认副作用是否已经发生，需要人工处理");
			this.#assertPermitted(ctx, taskId, intent);
		} else {
			this.#assertPermitted(ctx, taskId, intent);
			write({ type: "effect.intended", effect: { key: intent.key, class: intent.class, description: intent.description, argsHash } });
		}

		let result: string;
		try {
			result = await io.execute();
		} catch (err) {
			let seen: ReconcileResult;
			try {
				seen = await io.reconcile();
			} catch (reconcileErr) {
				throw new AggregateError([err, reconcileErr], "副作用执行失败且无法对账，保持未结算");
			}
			if (seen.happened === true) {
				settle("done", seen.result);
				return seen.result;
			}
			if (seen.happened === false) settle("not_executed");
			throw err;
		}
		settle("done", result);
		return result;
	}

	/** 不可逆动作只在人已完成 R3 两次确认并验收之后执行；发布另有自己的两次确认，凭那一次的键放行 */
	#assertPermitted(ctx: Ctx, taskId: string, { class: cls, key }: EffectRequest): void {
		if (!IRREVERSIBLE_EFFECTS.has(cls)) return;
		const task = this.#store.get(ctx, taskId);
		if (cls === "prod_deploy" && task.releases?.some((r) => r.status === "releasing" && releaseKey(r) === key)) return;
		if (task.state !== "accepted" || task.acceptedBy?.actor.kind !== "human" || task.risk?.level !== "R3") {
			throw new TnaError("forbidden", "不可逆副作用需要先完成 R3 的人工确认");
		}
	}
}
