import { canonicalJson, hashOf, TnaDb, TnaError } from "../db.ts";
import { type Actor, type Ctx, type EffectClass, recordedActor, type Task, type TaskEvent, type TaskEventBody, type TaskState } from "../types.ts";
import { applyEvent, assertAllowed, LIVE_STATES, scopeWithin } from "./machine.ts";

/** 事件溯源存储：task_events 是真相源，tna_tasks / deps / effects 是同事务写入的投影 */
const MIGRATION = {
	id: "task-1",
	sql: `
CREATE TABLE tna_task_events (tenant_id TEXT NOT NULL, task_id TEXT NOT NULL, seq INTEGER NOT NULL, gseq INTEGER NOT NULL UNIQUE,
	at INTEGER NOT NULL, actor TEXT NOT NULL, body TEXT NOT NULL, prev_hash TEXT NOT NULL, hash TEXT NOT NULL,
	PRIMARY KEY (tenant_id, task_id, seq)) STRICT;
CREATE INDEX tna_task_events_tenant ON tna_task_events (tenant_id, gseq);
CREATE TRIGGER tna_task_events_no_update BEFORE UPDATE ON tna_task_events BEGIN SELECT RAISE(ABORT, 'task_events 只追加'); END;
CREATE TRIGGER tna_task_events_no_delete BEFORE DELETE ON tna_task_events BEGIN SELECT RAISE(ABORT, 'task_events 只追加'); END;
-- INSERT OR REPLACE 的隐式删除不触发 DELETE 触发器，得在插入侧拦
CREATE TRIGGER tna_task_events_no_replace BEFORE INSERT ON tna_task_events
WHEN EXISTS (SELECT 1 FROM tna_task_events WHERE gseq = NEW.gseq)
	OR EXISTS (SELECT 1 FROM tna_task_events WHERE tenant_id = NEW.tenant_id AND task_id = NEW.task_id AND seq = NEW.seq)
BEGIN SELECT RAISE(ABORT, 'task_events 只追加'); END;
CREATE TABLE tna_tasks (tenant_id TEXT NOT NULL, id TEXT NOT NULL, state TEXT NOT NULL, project TEXT NOT NULL, parent TEXT, kind TEXT NOT NULL,
	created_at INTEGER NOT NULL, updated_at INTEGER NOT NULL, data TEXT NOT NULL, PRIMARY KEY (tenant_id, id)) STRICT;
CREATE INDEX tna_tasks_created ON tna_tasks (tenant_id, created_at, id);
CREATE INDEX tna_tasks_state ON tna_tasks (tenant_id, state, created_at, id);
CREATE INDEX tna_tasks_project ON tna_tasks (tenant_id, project, created_at, id);
CREATE INDEX tna_tasks_parent ON tna_tasks (tenant_id, parent, created_at, id);
CREATE TABLE tna_task_deps (tenant_id TEXT NOT NULL, task_id TEXT NOT NULL, dep_id TEXT NOT NULL, PRIMARY KEY (tenant_id, task_id, dep_id)) STRICT;
CREATE INDEX tna_task_deps_reverse ON tna_task_deps (tenant_id, dep_id);
CREATE TABLE tna_task_effects (tenant_id TEXT NOT NULL, task_id TEXT NOT NULL, key TEXT NOT NULL, class TEXT NOT NULL, description TEXT NOT NULL,
	args_hash TEXT NOT NULL, status TEXT NOT NULL, result TEXT, at INTEGER NOT NULL, PRIMARY KEY (tenant_id, task_id, key)) STRICT;
CREATE INDEX tna_task_effects_unsettled ON tna_task_effects (tenant_id, at) WHERE status = 'intended';
-- task_id = '' 表示 create() 的幂等键，此时 created_id 指向首次创建的任务
CREATE TABLE tna_task_idem (tenant_id TEXT NOT NULL, task_id TEXT NOT NULL, key TEXT NOT NULL, hash TEXT NOT NULL, created_id TEXT,
	PRIMARY KEY (tenant_id, task_id, key)) STRICT;
`,
};

export interface EffectRecord {
	taskId: string;
	key: string;
	class: EffectClass;
	description: string;
	argsHash: string;
	status: "intended" | "done" | "failed" | "not_executed";
	result?: string;
	/** 最近一次登记意图的时间 */
	at: number;
}

export type CreateTaskInput = Omit<Extract<TaskEventBody, { type: "task.created" }>, "type">;

export interface TaskFilter {
	states?: TaskState[];
	project?: string;
	/** null = 只要顶层任务 */
	parent?: string | null;
	kind?: Task["kind"];
	limit?: number;
	/** 翻页游标：上一页最后一条的任务 id。结果按创建时间倒序 */
	before?: string;
}

interface EventRow { tenant_id: string; task_id: string; seq: number; gseq: number; at: number; actor: string; body: string; prev_hash: string; hash: string }
interface EffectRow { task_id: string; key: string; class: EffectClass; description: string; args_hash: string; status: EffectRecord["status"]; result: string | null; at: number }

const toEvent = (r: EventRow): TaskEvent => ({
	tenantId: r.tenant_id, taskId: r.task_id, seq: r.seq, gseq: r.gseq, at: r.at,
	actor: JSON.parse(r.actor) as Actor, body: JSON.parse(r.body) as TaskEventBody, prevHash: r.prev_hash, hash: r.hash,
});
const toEffect = (r: EffectRow): EffectRecord => ({
	taskId: r.task_id, key: r.key, class: r.class, description: r.description, argsHash: r.args_hash, status: r.status,
	...(r.result === null ? {} : { result: r.result }), at: r.at,
});
const eventHash = (e: Omit<TaskEvent, "hash">): string => hashOf({
	tenantId: e.tenantId, taskId: e.taskId, seq: e.seq, gseq: e.gseq, at: e.at, actor: e.actor, body: e.body, prevHash: e.prevHash,
});

/** 副作用账本的状态折叠：写入时与 rebuild 共用 */
function foldEffect(prev: EffectRecord | undefined, e: TaskEvent): EffectRecord | undefined {
	const b = e.body;
	if (b.type === "effect.intended") {
		const { key, class: cls, description, argsHash } = b.effect;
		return { taskId: e.taskId, key, class: cls, description, argsHash, status: "intended", at: e.at };
	}
	if (b.type === "effect.settled" && prev) return { ...prev, status: b.outcome, ...(b.result === undefined ? {} : { result: b.result }) };
	return prev;
}

export class TaskStore {
	#db: TnaDb;
	#requireTwoPeople: boolean;
	#listeners = new Set<(e: TaskEvent) => void>();
	#notified: number;
	#flushing = false;

	constructor(db: TnaDb, opts: { requireTwoPeople?: boolean } = {}) {
		this.#db = db;
		this.#requireTwoPeople = opts.requireTwoPeople ?? false;
		db.migrate([MIGRATION]);
		this.#notified = this.#maxGseq();
	}

	/** 原子追加：任一事件不合法则整批不写 */
	append(ctx: Ctx, taskId: string, bodies: TaskEventBody[], opts: { expectedVersion?: number; requestHash?: string } = {}): Task {
		if (!ctx.tenantId || !taskId || bodies.length === 0) throw new TnaError("invalid_input", "缺少租户、任务 id 或事件");
		// 先按落库形态归一化：校验、投影、哈希看到的必须是同一份数据
		const normalized = bodies.map((b) => JSON.parse(canonicalJson(b)) as TaskEventBody);
		const requestHash = opts.requestHash ?? hashOf({ actor: ctx.actor, bodies: normalized });
		return this.#db.tx(() => {
			const replayed = this.replay(ctx, taskId, requestHash);
			if (replayed) return replayed;
			let task = this.find(ctx, taskId);
			if (opts.expectedVersion !== undefined && opts.expectedVersion !== (task?.version ?? 0)) {
				throw new TnaError("conflict", "任务已被更新，请刷新后重试");
			}
			for (const body of normalized) task = this.#appendOne(ctx, taskId, task, body);
			if (ctx.idempotencyKey !== undefined) {
				this.#db.run("INSERT INTO tna_task_idem (tenant_id, task_id, key, hash) VALUES (?,?,?,?)", ctx.tenantId, taskId, ctx.idempotencyKey, requestHash);
			}
			this.#db.afterCommit(() => this.#flush());
			return task!;
		});
	}

	/** 本次调用的幂等键是否已经生效过：是则返回当前任务，内容不同则报错 */
	replay(ctx: Ctx, taskId: string, requestHash: string): Task | undefined {
		if (ctx.idempotencyKey === undefined) return undefined;
		const row = this.#db.get<{ hash: string }>("SELECT hash FROM tna_task_idem WHERE tenant_id=? AND task_id=? AND key=?", ctx.tenantId, taskId, ctx.idempotencyKey);
		if (!row) return undefined;
		if (row.hash !== requestHash) throw new TnaError("idempotency_mismatch", "同一幂等键对应了不同的内容");
		return this.get(ctx, taskId);
	}

	create(ctx: Ctx, input: CreateTaskInput): Task {
		const body: TaskEventBody = { ...input, type: "task.created" };
		return this.#db.tx(() => {
			const key = ctx.idempotencyKey;
			const hash = hashOf({ actor: ctx.actor, body });
			if (key !== undefined) {
				const row = this.#db.get<{ hash: string; created_id: string }>("SELECT hash, created_id FROM tna_task_idem WHERE tenant_id=? AND task_id='' AND key=?", ctx.tenantId, key);
				if (row) {
					if (row.hash !== hash) throw new TnaError("idempotency_mismatch", "同一幂等键对应了不同的内容");
					return this.get(ctx, row.created_id);
				}
			}
			const id = this.#db.newId("task");
			const task = this.append({ tenantId: ctx.tenantId, actor: ctx.actor }, id, [body]);
			if (key !== undefined) this.#db.run("INSERT INTO tna_task_idem (tenant_id, task_id, key, hash, created_id) VALUES (?,'',?,?,?)", ctx.tenantId, key, hash, id);
			return task;
		});
	}

	#appendOne(ctx: Ctx, taskId: string, task: Task | undefined, body: TaskEventBody): Task {
		const actor = recordedActor(ctx.actor);
		assertAllowed(task, body, actor, { requireTwoPeople: this.#requireTwoPeople });
		this.#assertCrossTask(ctx, taskId, task, body);
		const t = ctx.tenantId;
		const last = this.#db.get<{ seq: number; hash: string }>("SELECT seq, hash FROM tna_task_events WHERE tenant_id=? AND task_id=? ORDER BY seq DESC LIMIT 1", t, taskId);
		const partial = {
			tenantId: t, taskId, seq: (last?.seq ?? 0) + 1, gseq: this.#maxGseq() + 1, at: this.#db.clock.now(),
			actor, body, prevHash: last?.hash ?? "",
		};
		const event: TaskEvent = { ...partial, hash: eventHash(partial) };
		this.#db.run(
			"INSERT INTO tna_task_events (tenant_id, task_id, seq, gseq, at, actor, body, prev_hash, hash) VALUES (?,?,?,?,?,?,?,?,?)",
			t, taskId, event.seq, event.gseq, event.at, canonicalJson(event.actor), canonicalJson(body), event.prevHash, event.hash,
		);
		const next = applyEvent(task, event);
		this.#db.run(
			`INSERT INTO tna_tasks (tenant_id, id, state, project, parent, kind, created_at, updated_at, data) VALUES (?,?,?,?,?,?,?,?,?)
			 ON CONFLICT (tenant_id, id) DO UPDATE SET state=excluded.state, updated_at=excluded.updated_at, data=excluded.data`,
			t, taskId, next.state, next.project, next.relations.parent ?? null, next.kind, next.createdAt, next.updatedAt, canonicalJson(next),
		);
		if (body.type === "task.created" || body.type === "relation.added" || body.type === "relation.removed") {
			this.#db.run("DELETE FROM tna_task_deps WHERE tenant_id=? AND task_id=?", t, taskId);
			for (const dep of next.relations.dependsOn) this.#db.run("INSERT INTO tna_task_deps (tenant_id, task_id, dep_id) VALUES (?,?,?)", t, taskId, dep);
		}
		if (body.type === "effect.intended" || body.type === "effect.settled") {
			const key = body.type === "effect.intended" ? body.effect.key : body.key;
			const e = foldEffect(this.effect(ctx, taskId, key), event)!;
			this.#db.run(
				"INSERT OR REPLACE INTO tna_task_effects (tenant_id, task_id, key, class, description, args_hash, status, result, at) VALUES (?,?,?,?,?,?,?,?,?)",
				t, taskId, e.key, e.class, e.description, e.argsHash, e.status, e.result ?? null, e.at,
			);
		}
		if (body.type === "task.created" && body.parent !== undefined) {
			this.#appendOne(ctx, body.parent, this.get(ctx, body.parent), { type: "relation.added", relation: "child", taskId });
		}
		// 返工后重新提交：已经基于旧版动过手的下游要在审阅时看得见。不自动重做
		if (body.type === "work.submitted" && task!.submissionRunId !== undefined) {
			const system: Ctx = { tenantId: t, actor: { kind: "system", id: "task-store" } };
			for (const d of this.dependents(ctx, taskId)) {
				if (d.state === "accepted" || d.state === "cancelled" || (d.runs === 0 && d.submissionRunId === undefined)) continue;
				this.#appendOne(system, d.id, d, { type: "dependency.resubmitted", taskId, title: next.title });
			}
		}
		return next;
	}

	/** 需要读别的任务（或账本）才能判断的约束 */
	#assertCrossTask(ctx: Ctx, taskId: string, task: Task | undefined, body: TaskEventBody): void {
		switch (body.type) {
			case "task.created": {
				if (body.parent !== undefined && !LIVE_STATES.includes(this.get(ctx, body.parent).state)) {
					throw new TnaError("invalid_transition", "父任务已终结，不能再挂子任务");
				}
				// 新任务还没有下游，不可能成环
				for (const dep of body.dependsOn ?? []) this.get(ctx, dep);
				return;
			}
			case "relation.added": {
				const target = this.get(ctx, body.taskId);
				if (body.relation === "child" && target.relations.parent !== taskId) throw new TnaError("invalid_input", "目标并非本任务的子任务");
				if (body.relation === "dependsOn" && this.#dependsTransitively(ctx.tenantId, body.taskId, taskId)) {
					throw new TnaError("invalid_input", "依赖成环");
				}
				return;
			}
			case "run.started": {
				const pending = this.pendingDependencies(ctx, task!);
				if (pending.length > 0) throw new TnaError("invalid_transition", `依赖尚未验收：${pending.join(", ")}`);
				return;
			}
			case "contract.confirmed": {
				const parentId = task!.relations.parent;
				if (parentId === undefined) return;
				const parent = this.get(ctx, parentId);
				if (!parent.contractConfirmed || !parent.contract || !parent.scope) throw new TnaError("invalid_transition", "父任务契约尚未确认");
				if (!scopeWithin(body.scope, parent.scope)) throw new TnaError("forbidden", "子任务 scope 超出父任务");
				if (ctx.actor.kind !== "system") return;
				// 系统继承不经过人：命令与自主等级不得超出人在父契约上确认过的范围
				const commands = new Set(parent.contract.criteria.map((c) => c.command));
				if (body.contract.criteria.some((c) => c.command !== undefined && !commands.has(c.command))) {
					throw new TnaError("forbidden", "继承契约不得引入父契约没有的命令");
				}
				if (body.contract.autonomy > parent.contract.autonomy) throw new TnaError("forbidden", "继承契约的自主等级不得高于父任务");
				return;
			}
			case "autonomy.changed": {
				const parentId = task!.relations.parent;
				if (parentId !== undefined && body.level > this.get(ctx, parentId).contract!.autonomy) throw new TnaError("forbidden", "子任务的自主等级不得高于父任务");
				return;
			}
			case "effect.intended": {
				const { key, class: cls, argsHash } = body.effect;
				const prev = this.effect(ctx, taskId, key);
				if (!prev) return;
				if (prev.argsHash !== argsHash || prev.class !== cls) throw new TnaError("idempotency_mismatch", "同一副作用键对应了不同的参数");
				if (prev.status === "intended" || prev.status === "done") throw new TnaError("conflict", "副作用已登记或已完成");
				return;
			}
			case "effect.settled": {
				if (this.effect(ctx, taskId, body.key)?.status !== "intended") throw new TnaError("conflict", "没有待结算的副作用");
				return;
			}
			default:
		}
	}

	/**
	 * 还没就绪的依赖。同一父任务下的兄弟依赖到 in_review 即算就绪：子任务只随父任务一起验收，
	 * 若要求 accepted，父任务永远等不齐，形成死锁。
	 */
	pendingDependencies(ctx: Ctx, task: Task): string[] {
		return task.relations.dependsOn.filter((id) => {
			const dep = this.get(ctx, id);
			if (dep.state === "accepted") return false;
			const sibling = task.relations.parent !== undefined && dep.relations.parent === task.relations.parent;
			return !(sibling && dep.state === "in_review");
		});
	}

	/** from 是否（直接或间接）依赖 target；from === target 也算 */
	#dependsTransitively(tenantId: string, from: string, target: string): boolean {
		const seen = new Set([from]);
		for (const id of seen) {
			if (id === target) return true;
			for (const r of this.#db.all<{ dep_id: string }>("SELECT dep_id FROM tna_task_deps WHERE tenant_id=? AND task_id=?", tenantId, id)) seen.add(r.dep_id);
		}
		return false;
	}

	find(ctx: Ctx, id: string): Task | undefined {
		const row = this.#db.get<{ data: string }>("SELECT data FROM tna_tasks WHERE tenant_id=? AND id=?", ctx.tenantId, id);
		return row && (JSON.parse(row.data) as Task);
	}

	get(ctx: Ctx, id: string): Task {
		const task = this.find(ctx, id);
		if (!task) throw new TnaError("not_found", "任务不存在");
		return task;
	}

	list(ctx: Ctx, filter: TaskFilter = {}): Task[] {
		const where = ["tenant_id=?"];
		const params: (string | number)[] = [ctx.tenantId];
		if (filter.states) {
			if (filter.states.length === 0) return [];
			where.push(`state IN (${filter.states.map(() => "?").join(",")})`);
			params.push(...filter.states);
		}
		if (filter.project !== undefined) { where.push("project=?"); params.push(filter.project); }
		if (filter.kind !== undefined) { where.push("kind=?"); params.push(filter.kind); }
		if (filter.parent === null) where.push("parent IS NULL");
		else if (filter.parent !== undefined) { where.push("parent=?"); params.push(filter.parent); }
		if (filter.before !== undefined) {
			const cursor = this.get(ctx, filter.before);
			where.push("(created_at, id) < (?, ?)");
			params.push(cursor.createdAt, cursor.id);
		}
		if (filter.limit !== undefined && !(Number.isInteger(filter.limit) && filter.limit >= 0)) throw new TnaError("invalid_input", "limit 必须是非负整数");
		params.push(filter.limit ?? -1);
		return this.#db.all<{ data: string }>(`SELECT data FROM tna_tasks WHERE ${where.join(" AND ")} ORDER BY created_at DESC, id DESC LIMIT ?`, ...params)
			.map((r) => JSON.parse(r.data) as Task);
	}

	/** 直接依赖 id 的任务 */
	dependents(ctx: Ctx, id: string): Task[] {
		return this.#db.all<{ data: string }>(
			`SELECT t.data FROM tna_task_deps d JOIN tna_tasks t ON t.tenant_id=d.tenant_id AND t.id=d.task_id
			 WHERE d.tenant_id=? AND d.dep_id=? ORDER BY t.created_at, t.id`, ctx.tenantId, id,
		).map((r) => JSON.parse(r.data) as Task);
	}

	#rows(tenantId: string, taskId: string, fromSeq = 1, toSeq = Number.MAX_SAFE_INTEGER): EventRow[] {
		return this.#db.all<EventRow & Record<string, unknown>>(
			"SELECT * FROM tna_task_events WHERE tenant_id=? AND task_id=? AND seq BETWEEN ? AND ? ORDER BY seq", tenantId, taskId, fromSeq, toSeq,
		);
	}

	events(ctx: Ctx, taskId: string, fromSeq = 1): TaskEvent[] {
		this.get(ctx, taskId);
		return this.#rows(ctx.tenantId, taskId, fromSeq).map(toEvent);
	}

	eventsSince(tenantId: string, gseq: number, limit: number): TaskEvent[] {
		return this.#db.all<EventRow & Record<string, unknown>>("SELECT * FROM tna_task_events WHERE tenant_id=? AND gseq>? ORDER BY gseq LIMIT ?", tenantId, gseq, limit).map(toEvent);
	}

	/** 重放到任务内序号 seq 时的样子 */
	at(ctx: Ctx, taskId: string, seq: number): Task {
		this.get(ctx, taskId);
		const task = this.#fold(this.#rows(ctx.tenantId, taskId, 1, seq).map(toEvent));
		if (!task) throw new TnaError("not_found", "该序号之前任务不存在");
		return task;
	}

	/** 那一刻（含）为止的最后一条任务内序号；那时任务还不存在则为 0 */
	seqAt(ctx: Ctx, taskId: string, time: number): number {
		return this.#db.get<{ n: number }>("SELECT COALESCE(MAX(seq), 0) AS n FROM tna_task_events WHERE tenant_id=? AND task_id=? AND at<=?", ctx.tenantId, taskId, time)!.n;
	}

	#fold(events: TaskEvent[]): Task | undefined {
		let task: Task | undefined;
		for (const e of events) task = applyEvent(task, e);
		return task && (JSON.parse(canonicalJson(task)) as Task);
	}

	rebuild(tenantId: string): { checked: number; mismatched: string[] } {
		const ids = this.#db.all<{ id: string }>(
			"SELECT task_id AS id FROM tna_task_events WHERE tenant_id=? UNION SELECT id FROM tna_tasks WHERE tenant_id=?", tenantId, tenantId,
		).map((r) => r.id);
		const mismatched = ids.filter((id) => {
			const events = this.#rows(tenantId, id).map(toEvent);
			const task = this.#fold(events);
			const row = this.#db.get<{ state: string; project: string; parent: string | null; updated_at: number; data: string }>(
				"SELECT state, project, parent, updated_at, data FROM tna_tasks WHERE tenant_id=? AND id=?", tenantId, id);
			if (!task || !row) return true;
			const deps = this.#db.all<{ dep_id: string }>("SELECT dep_id FROM tna_task_deps WHERE tenant_id=? AND task_id=?", tenantId, id).map((r) => r.dep_id);
			const effects = new Map<string, EffectRecord>();
			for (const e of events) {
				const key = e.body.type === "effect.intended" ? e.body.effect.key : e.body.type === "effect.settled" ? e.body.key : undefined;
				if (key !== undefined) effects.set(key, foldEffect(effects.get(key), e)!);
			}
			const stored = this.#db.all<EffectRow & Record<string, unknown>>("SELECT * FROM tna_task_effects WHERE tenant_id=? AND task_id=?", tenantId, id).map(toEffect);
			const byKey = (list: EffectRecord[]) => canonicalJson(list.sort((a, b) => (a.key < b.key ? -1 : 1)));
			return canonicalJson(task) !== row.data
				|| task.state !== row.state || task.project !== row.project || (task.relations.parent ?? null) !== row.parent || task.updatedAt !== row.updated_at
				|| canonicalJson([...task.relations.dependsOn].sort()) !== canonicalJson(deps.sort())
				|| byKey([...effects.values()]) !== byKey(stored);
		});
		return { checked: ids.length, mismatched };
	}

	/** brokenAt = 第一个对不上的任务内 seq；尾部被截掉时为缺失的第一条 */
	verifyChain(ctx: Ctx, taskId: string): { ok: boolean; brokenAt?: number } {
		const task = this.get(ctx, taskId);
		let prevHash = "";
		let expected = 1;
		for (const row of this.#rows(ctx.tenantId, taskId)) {
			// 解析失败本身就是被篡改的证据
			let intact = row.seq === expected && row.prev_hash === prevHash;
			try {
				intact &&= eventHash(toEvent(row)) === row.hash;
			} catch (err) {
				if (!(err instanceof SyntaxError)) throw err;
				intact = false;
			}
			if (!intact) return { ok: false, brokenAt: expected };
			prevHash = row.hash;
			expected++;
		}
		return expected - 1 === task.version ? { ok: true } : { ok: false, brokenAt: Math.min(expected, task.version + 1) };
	}

	effect(ctx: Ctx, taskId: string, key: string): EffectRecord | undefined {
		const row = this.#db.get<EffectRow & Record<string, unknown>>("SELECT * FROM tna_task_effects WHERE tenant_id=? AND task_id=? AND key=?", ctx.tenantId, taskId, key);
		return row && toEffect(row);
	}

	unsettledEffects(tenantId: string): EffectRecord[] {
		return this.#db.all<EffectRow & Record<string, unknown>>("SELECT * FROM tna_task_effects WHERE tenant_id=? AND status='intended' ORDER BY at", tenantId).map(toEffect);
	}

	/** 提交后按 gseq 顺序通知；返回退订函数 */
	subscribe(listener: (e: TaskEvent) => void): () => void {
		this.#listeners.add(listener);
		return () => void this.#listeners.delete(listener);
	}

	#flush(): void {
		// 订阅者里再写入时不递归投递，交给外层循环，保证顺序
		if (this.#flushing) return;
		this.#flushing = true;
		try {
			for (;;) {
				if (this.#listeners.size === 0) { this.#notified = this.#maxGseq(); return; }
				const rows = this.#db.all<EventRow & Record<string, unknown>>("SELECT * FROM tna_task_events WHERE gseq>? ORDER BY gseq LIMIT 200", this.#notified);
				if (rows.length === 0) return;
				for (const row of rows) {
					this.#notified = row.gseq;
					for (const listener of this.#listeners) {
						// 事件已提交：订阅者出错只记录，不能让写入方以为失败
						try {
							listener(toEvent(row));
						} catch (err) {
							console.error("[tna] 任务事件订阅者抛错", err);
						}
					}
				}
			}
		} finally {
			this.#flushing = false;
		}
	}

	#maxGseq(): number {
		return this.#db.get<{ m: number }>("SELECT COALESCE(MAX(gseq), 0) AS m FROM tna_task_events")!.m;
	}

	headSeq(tenantId: string): number {
		return this.#db.get<{ m: number }>("SELECT COALESCE(MAX(gseq), 0) AS m FROM tna_task_events WHERE tenant_id=?", tenantId)!.m;
	}

	tenants(): string[] {
		return this.#db.all<{ tenant_id: string }>("SELECT DISTINCT tenant_id FROM tna_tasks ORDER BY tenant_id").map((r) => r.tenant_id);
	}
}
