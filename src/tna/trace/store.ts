/**
 * 链路追踪的采集与存储。任务事件回答「发生了什么决定」，这里回答「每一步花了多久、卡在哪、哪里出错」。
 *
 * - 只是诊断数据：写不进去绝不能连累任务，所有写入都吞掉错误；审计以 task_events 为准。
 * - id 与 W3C Trace Context 兼容，模型请求带上 traceparent 就能和网关侧对上。
 * - 父子关系经 AsyncLocalStorage 传递：模型客户端不必知道自己在为哪个任务干活。
 */
import { AsyncLocalStorage } from "node:async_hooks";
import { randomBytes } from "node:crypto";
import { RULES } from "../../modelgw/secrets.ts";
import { sha256, type TnaDb } from "../db.ts";

export type SpanKind = "route" | "draft" | "context" | "run" | "model" | "tool" | "verify" | "check" | "diff" | "deliver";
/** lost = 进程重启时还没结束，结束时间不可知 */
export type SpanStatus = "running" | "ok" | "error" | "denied" | "cancelled" | "lost";
export type SpanAttrs = Record<string, string | number | boolean>;

export interface SpanRecord {
	id: string;
	traceId: string;
	taskId: string;
	parentId?: string;
	runId?: string;
	kind: SpanKind;
	name: string;
	status: SpanStatus;
	startedAt: number;
	endedAt?: number;
	attrs: SpanAttrs;
}

const MIGRATION = {
	id: "trace-1",
	sql: `
CREATE TABLE tna_spans (tenant_id TEXT NOT NULL, span_id TEXT NOT NULL, task_id TEXT NOT NULL, trace_id TEXT NOT NULL, parent_id TEXT, run_id TEXT,
	kind TEXT NOT NULL, name TEXT NOT NULL, status TEXT NOT NULL, started_at INTEGER NOT NULL, ended_at INTEGER, attrs TEXT NOT NULL,
	PRIMARY KEY (tenant_id, span_id)) STRICT;
CREATE INDEX tna_spans_task ON tna_spans (tenant_id, task_id, started_at);
CREATE INDEX tna_spans_time ON tna_spans (tenant_id, started_at);
CREATE INDEX tna_spans_open ON tna_spans (status) WHERE status = 'running';
CREATE TABLE tna_span_drops (tenant_id TEXT NOT NULL, task_id TEXT NOT NULL, n INTEGER NOT NULL, PRIMARY KEY (tenant_id, task_id)) STRICT;
`,
};

/** 单个任务最多留这么多步：失控的循环不能把库撑爆 */
export const MAX_SPANS_PER_TASK = 5_000;
/** 没有归到任何任务的消息（闲聊、反问）只留这么久 */
const UNBOUND_TTL_MS = 7 * 86_400_000;
const MAX_NAME = 300;
const MAX_ATTR = 1_000;

/** 命令行里常带着凭据；留痕要能看懂在干什么，但不能自己变成泄漏源 */
export function mask(text: string): string {
	let out = text;
	for (const { kind, re } of RULES) out = out.replace(new RegExp(re.source, re.flags), `[已隐去 ${kind}]`);
	return out;
}
const tidy = (text: string, max: number): string => {
	const safe = mask(text);
	return safe.length > max ? `${safe.slice(0, max)}…` : safe;
};
const cleanAttrs = (attrs: SpanAttrs): SpanAttrs =>
	Object.fromEntries(Object.entries(attrs).map(([k, v]) => [k, typeof v === "string" ? tidy(v, MAX_ATTR) : v]));

/** 同一个需求的父子任务共用一条 trace */
export const traceIdOf = (tenantId: string, rootTaskId: string): string => sha256(`trace\0${tenantId}\0${rootTaskId}`).slice(0, 32);
/** 可重算的 id：接回旧运行、重连补报时落到同一条记录上 */
export const spanIdOf = (...parts: string[]): string => sha256(parts.join("\0")).slice(0, 16);

const active = new AsyncLocalStorage<Span>();
export const activeSpan = (): Span | undefined => active.getStore();

/** 一串步骤的归属。消息归属判断发生在任务存在之前：先攒着，知道是哪个任务再写 */
interface Scope {
	tenantId: string;
	traceId: string;
	taskId?: string;
	held: Span[];
}

export interface SpanInit {
	kind: SpanKind;
	name: string;
	attrs?: SpanAttrs;
	runId?: string;
	id?: string;
	startedAt?: number;
}

export class Span {
	readonly id: string;
	readonly #store: TraceStore;
	readonly #scope: Scope;
	readonly #parentId: string | undefined;
	readonly #init: SpanInit;
	#attrs: SpanAttrs;
	#status: SpanStatus = "running";
	#startedAt: number;
	#endedAt: number | undefined;

	constructor(store: TraceStore, scope: Scope, init: SpanInit, parentId?: string) {
		this.#store = store;
		this.#scope = scope;
		this.#init = { ...init, name: tidy(init.name, MAX_NAME) };
		this.#parentId = parentId;
		this.id = init.id ?? randomBytes(8).toString("hex");
		// 指定了 id 就可能是接回旧的一步：用量接着累加，开始时间以第一次为准
		const known = init.id === undefined ? undefined : store.find(scope.tenantId, init.id);
		this.#attrs = { ...known?.attrs, ...cleanAttrs(init.attrs ?? {}) };
		this.#startedAt = known?.startedAt ?? init.startedAt ?? store.now();
		if (scope.taskId === undefined) scope.held.push(this);
		else store.save(scope.tenantId, this.record(scope.taskId));
	}

	get tenantId(): string {
		return this.#scope.tenantId;
	}
	get ended(): boolean {
		return this.#status !== "running";
	}
	get traceparent(): string {
		return `00-${this.#scope.traceId}-${this.id}-01`;
	}

	record(taskId: string): SpanRecord {
		const { kind, name, runId } = this.#init;
		return {
			id: this.id, traceId: this.#scope.traceId, taskId, kind, name, status: this.#status, startedAt: this.#startedAt, attrs: this.#attrs,
			...(this.#parentId === undefined ? {} : { parentId: this.#parentId }), ...(runId === undefined ? {} : { runId }),
			...(this.#endedAt === undefined ? {} : { endedAt: this.#endedAt }),
		};
	}

	child(init: SpanInit): Span {
		const runId = init.runId ?? this.#init.runId;
		return new Span(this.#store, this.#scope, { ...init, ...(runId === undefined ? {} : { runId }) }, this.id);
	}

	set(attrs: SpanAttrs): void {
		Object.assign(this.#attrs, cleanAttrs(attrs));
		this.#sync();
	}
	/** 数值累加：用量按增量上报 */
	add(attrs: Record<string, number>): void {
		for (const [k, v] of Object.entries(attrs)) if (v) this.#attrs[k] = (Number(this.#attrs[k]) || 0) + v;
		this.#sync();
	}

	/** 第一次结论作数：被拒的调用随后还会报一次「失败」 */
	end(status: Exclude<SpanStatus, "running"> = "ok", attrs: SpanAttrs = {}): void {
		if (this.ended) return;
		Object.assign(this.#attrs, cleanAttrs(attrs));
		this.#status = status;
		this.#endedAt = Math.max(this.#startedAt, this.#store.now());
		this.#sync();
	}

	/** 结束之后才知道结果不对：改结论，不改时间 */
	amend(status: Exclude<SpanStatus, "running">, attrs: SpanAttrs = {}): void {
		Object.assign(this.#attrs, cleanAttrs(attrs));
		this.#status = status;
		this.#sync();
	}

	/** 在 fn 里发起的模型调用自动挂到这一步下面；抛错即记为出错并原样抛出 */
	async run<T>(fn: () => Promise<T>, done?: (value: T) => { status?: Exclude<SpanStatus, "running">; attrs?: SpanAttrs } | void): Promise<T> {
		try {
			const value = await active.run(this, fn);
			const { status, attrs } = done?.(value) ?? {};
			this.end(status, attrs);
			return value;
		} catch (err) {
			this.end("error", { error: err instanceof Error ? err.message : String(err) });
			throw err;
		}
	}

	/** 归属定了：把攒着的步骤一起落库。空串 = 没有归到任务 */
	bind(taskId: string): void {
		const scope = this.#scope;
		if (scope.taskId !== undefined) return;
		scope.taskId = taskId;
		for (const span of scope.held.splice(0)) this.#store.save(scope.tenantId, span.record(taskId));
	}

	#sync(): void {
		const { tenantId, taskId } = this.#scope;
		if (taskId !== undefined) this.#store.update(tenantId, this.record(taskId));
	}
}

interface Row {
	span_id: string; task_id: string; trace_id: string; parent_id: string | null; run_id: string | null; kind: SpanKind; name: string;
	status: SpanStatus; started_at: number; ended_at: number | null; attrs: string; [k: string]: unknown;
}
const toRecord = (r: Row): SpanRecord => ({
	id: r.span_id, traceId: r.trace_id, taskId: r.task_id, kind: r.kind, name: r.name, status: r.status, startedAt: r.started_at,
	attrs: JSON.parse(r.attrs) as SpanAttrs,
	...(r.parent_id === null ? {} : { parentId: r.parent_id }), ...(r.run_id === null ? {} : { runId: r.run_id }), ...(r.ended_at === null ? {} : { endedAt: r.ended_at }),
});

export class TraceStore {
	readonly #db: TnaDb;

	constructor(db: TnaDb) {
		this.#db = db;
		db.migrate([MIGRATION]);
		// 库由单进程独占：打开时还「进行中」的都是上个进程留下的。能接回的运行会重新标为进行中
		db.run("UPDATE tna_spans SET status='lost' WHERE status='running'");
	}

	now(): number {
		return this.#db.clock.now();
	}

	/** 任务里的一步。rootId = 需求（父任务）的 id，没有父任务就是自己 */
	begin(task: { tenantId: string; id: string; relations: { parent?: string } }, init: SpanInit): Span {
		return new Span(this, { tenantId: task.tenantId, taskId: task.id, traceId: traceIdOf(task.tenantId, task.relations.parent ?? task.id), held: [] }, init);
	}

	/** 还不知道归到哪个任务：之后必须 bind */
	beginUnbound(tenantId: string, init: SpanInit): Span {
		return new Span(this, { tenantId, traceId: randomBytes(16).toString("hex"), held: [] }, init);
	}

	#guard(write: () => void): void {
		try {
			write();
		} catch (err) {
			// 停机后才结束的步骤写不进去是正常的
			if (this.#db.raw.isOpen) console.error("[tna] 记录链路失败", err instanceof Error ? err.message : err);
		}
	}

	save(tenantId: string, s: SpanRecord): void {
		this.#guard(() => {
			const known = this.#db.get("SELECT 1 AS ok FROM tna_spans WHERE tenant_id=? AND span_id=?", tenantId, s.id);
			if (!known && s.taskId !== "") {
				const { n } = this.#db.get<{ n: number }>("SELECT COUNT(*) AS n FROM tna_spans WHERE tenant_id=? AND task_id=?", tenantId, s.taskId)!;
				if (n >= MAX_SPANS_PER_TASK) {
					this.#db.run("INSERT INTO tna_span_drops (tenant_id, task_id, n) VALUES (?,?,1) ON CONFLICT (tenant_id, task_id) DO UPDATE SET n=n+1", tenantId, s.taskId);
					return;
				}
			}
			if (s.taskId === "") this.#db.run("DELETE FROM tna_spans WHERE tenant_id=? AND task_id='' AND started_at<?", tenantId, this.now() - UNBOUND_TTL_MS);
			this.#db.run(
				`INSERT INTO tna_spans (tenant_id, span_id, task_id, trace_id, parent_id, run_id, kind, name, status, started_at, ended_at, attrs) VALUES (?,?,?,?,?,?,?,?,?,?,?,?)
				 ON CONFLICT (tenant_id, span_id) DO UPDATE SET status=excluded.status, ended_at=excluded.ended_at, attrs=excluded.attrs`,
				tenantId, s.id, s.taskId, s.traceId, s.parentId ?? null, s.runId ?? null, s.kind, s.name, s.status, s.startedAt, s.endedAt ?? null, JSON.stringify(s.attrs));
		});
	}

	update(tenantId: string, s: SpanRecord): void {
		this.#guard(() => void this.#db.run("UPDATE tna_spans SET status=?, ended_at=?, attrs=? WHERE tenant_id=? AND span_id=?",
			s.status, s.endedAt ?? null, JSON.stringify(s.attrs), tenantId, s.id));
	}

	find(tenantId: string, spanId: string): SpanRecord | undefined {
		let row: Row | undefined;
		this.#guard(() => { row = this.#db.get<Row>("SELECT * FROM tna_spans WHERE tenant_id=? AND span_id=?", tenantId, spanId); });
		return row && toRecord(row);
	}

	forTask(tenantId: string, taskId: string): { spans: SpanRecord[]; dropped: number } {
		return {
			spans: this.#db.all<Row>("SELECT * FROM tna_spans WHERE tenant_id=? AND task_id=? ORDER BY started_at, rowid", tenantId, taskId).map(toRecord),
			dropped: this.#db.get<{ n: number }>("SELECT n FROM tna_span_drops WHERE tenant_id=? AND task_id=?", tenantId, taskId)?.n ?? 0,
		};
	}

	/** 某个时刻之后开始、或仍在进行的全部步骤，按时间倒序 */
	since(tenantId: string, from: number, limit: number): SpanRecord[] {
		return this.#db.all<Row>("SELECT * FROM tna_spans WHERE tenant_id=? AND (started_at>=? OR status='running') ORDER BY started_at DESC LIMIT ?", tenantId, from, limit).map(toRecord);
	}
}
