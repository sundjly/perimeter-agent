import type { ContextManifest, Ctx, ExclusionCause, ManifestItem, MemoryEntry, MemoryLayer, RoutingPolicy } from "../types.ts";
import { TnaError, hashOf, type TnaDb } from "../db.ts";
import { scanSecrets } from "../../modelgw/secrets.ts";
import { cleanText, gateWrite, hasAuthority, namespaceOwner, type MemoryAuthority, type MemoryInput } from "./gate.ts";
import {
	DEFAULT_POLICY, compileContext, estimateTokens, fenceData, isData, isPenalized, loadForm, neutralize, ngramVectorizer, permissionBlock,
	rankByWords, renderItem, routeEntries, type CompileInput, type CompileResult, type CompileTask, type SourceState, type Vectorizer,
} from "./compiler.ts";
import { sourceStates, type Checkout } from "./importer.ts";
import { contradiction, CONTRADICTION_TEXT, MIN_SHARED } from "./contradiction.ts";
import { PolicyStore } from "./policies.ts";
import { MemoryStore, type ManifestRecord, type MemoryFilter, type MemoryNotice, type PromptInUse } from "./store.ts";

export const HIDDEN = "[无权查看]";
const HIDDEN_DETAIL = "无权限查看或条目不存在";
const UNUSED_AFTER_MS = 90 * 86_400_000;
const OFTEN_REMOVED = 2;
const MID_RUN_LIMIT = 5;
const MAX_STEPS = 20;
/** 装过这么多次全文仍没被读过、没被引用：请负责人看一眼（不降权、不藏） */
const UNSEEN_MIN_LOADS = 10;

export interface WriteResult {
	entry: MemoryEntry;
	/** 被本次写入取代的条目 id */
	superseded?: string;
	/** 全部被取代的条目（superseded 只是第一个） */
	replaced?: string[];
	notice?: MemoryNotice;
	/** 看起来与它矛盾、但没有自动取代的现行条目 */
	conflicts?: string[];
}

export interface SimulatedItem { memoryId: string; tokens: number }

/** 同一次历史编译，换一个条件重算 */
export interface Simulation {
	manifestId: string;
	before: SimulatedItem[];
	after: SimulatedItem[];
	/** 当时被引用过的条目 */
	cited: string[];
	tokensBefore: number;
	tokensAfter: number;
}

export interface Explanation {
	included: boolean;
	cause?: ExclusionCause;
	detail: string;
}

export interface ReplayResult {
	identical: boolean;
	manifest: ContextManifest;
	diff: { added: string[]; removed: string[] };
}

export interface ReviewQueueItem {
	entry: MemoryEntry;
	reason: "long_unused" | "often_removed" | "no_sign_of_use" | "source_changed";
}

export interface ExpandResult {
	cite: string;
	memoryId: string;
	version: number;
	content: string;
	/** 可直接放进提示词的渲染结果；data 类带围栏 */
	rendered: string;
}

/** 矛盾比对与交给模型看的条数上限：范围再大，一次写入的开销也不跟着长 */
const CONFLICT_CANDIDATES = 50;
const JUDGED_CANDIDATES = 60;
const JUDGED_CHARS = 24_000;

const saidBy = (e: MemoryEntry, actorId: string): boolean => e.source.kind === "human_stated" && e.source.author === actorId;

/** 同一主题的新旧、取代关系不算矛盾 */
const comparable = (entry: MemoryEntry, other: MemoryEntry): boolean =>
	other.id !== entry.id && !other.supersededBy && entry.supersedes !== other.id && (entry.subject === undefined || entry.subject !== other.subject);

/** 事务提交后调用：判断 entry 与 others 里哪几条矛盾，结论经 judgedConflict 落下 */
export type ConflictJudge = (entry: MemoryEntry, others: MemoryEntry[]) => void;

/** 取代不能顺带丢掉置顶，否则纠正一条置顶规则后新旧两条都不在上下文里 */
const mergedPins = (entry: MemoryEntry, victims: MemoryEntry[]): string[] => [...new Set([entry, ...victims].flatMap((e) => e.pinnedFor))];

/** 任务层与工作层只对自己的任务、运行有意义 */
const scopedTo = (entries: MemoryEntry[], taskId: string, runId: string): MemoryEntry[] =>
	entries.filter((e) => (e.layer !== "task" && e.layer !== "working") || e.namespace === `task:${taskId}` || e.namespace === `working:${runId}`);

/** 人自己开的会话没有任务，清单记在这个名下：同一人同一项目共用剔除 */
export const ownSessionTask = (project: string, actor: string): string => `session:${project}:${actor}`;
export const isOwnSession = (taskId: string): boolean => taskId.startsWith("session:");

export class MemoryService {
	readonly store: MemoryStore;
	readonly authority: MemoryAuthority;
	readonly #db: TnaDb;
	readonly #vectorizer: Vectorizer;
	readonly #judge: ConflictJudge | undefined;
	readonly policies: PolicyStore;
	/** 运行里有没有查询工具；不填按「有」处理，沿用原来的文字 */
	readonly #canExpand: { canExpand?: boolean };

	constructor(db: TnaDb, opts: { authority: MemoryAuthority; vectorizer?: Vectorizer; policy?: RoutingPolicy; promptInUse?: PromptInUse; canExpand?: boolean; judge?: ConflictJudge }) {
		this.#db = db;
		this.store = new MemoryStore(db, opts.promptInUse);
		this.authority = opts.authority;
		this.#vectorizer = opts.vectorizer ?? ngramVectorizer;
		this.#judge = opts.judge;
		this.policies = new PolicyStore(db, opts.policy ?? DEFAULT_POLICY);
		this.#canExpand = opts.canExpand === undefined ? {} : { canExpand: opts.canExpand };
	}

	// ───────────── 可见性 ─────────────

	#canReadProject(tenantId: string, project: string, actorId: string): boolean {
		return this.authority.isProjectMember?.(tenantId, project, actorId) ?? true;
	}

	#authorityOver(ctx: Ctx, e: Pick<MemoryEntry, "layer" | "namespace">): boolean {
		return hasAuthority(this.authority, ctx.tenantId, ctx.actor, e.layer, e.namespace);
	}

	/** 管理与查询接口的可见性。system 是编排器自身 */
	#canView(ctx: Ctx, e: MemoryEntry): boolean {
		const { actor } = ctx;
		if (actor.kind === "system") return true;
		const id = actor.id;
		if (e.namespace.startsWith("user:")) return namespaceOwner(e.namespace) === id || (e.status === "proposed" && e.proposedBy === id);
		if ((e.layer === "project" || e.layer === "procedural") && !this.#canReadProject(ctx.tenantId, namespaceOwner(e.namespace), id)) return false;
		if ((e.layer === "task" || e.layer === "working") && e.proposedBy !== id && this.authority.canReadTask) {
			// 工作层的命名空间只有运行号，属于哪个任务写在来源里
			const taskId = e.layer === "task" ? namespaceOwner(e.namespace) : /^task:([^#]+)/.exec(e.source.ref)?.[1];
			if (taskId === undefined || !this.authority.canReadTask(ctx.tenantId, taskId, id)) return false;
		}
		if (e.visibleTo.length > 0 && !e.visibleTo.includes(id) && e.proposedBy !== id) return false;
		// 从未确认过的内容（提议、被拒、确认前就作废）始终只对提议相关人可见
		if (e.status !== "active" && e.confirmedAt === undefined) return e.proposedBy === id || e.source.author === id || (e.layer !== "working" && this.#authorityOver(ctx, e));
		return true;
	}

	/** 看不见与不存在同样报 not_found，不泄露存在性 */
	#visible(ctx: Ctx, id: string): MemoryEntry {
		const e = this.store.get(ctx, id);
		if (!e || !this.#canView(ctx, e)) throw new TnaError("not_found", "记忆不存在");
		return e;
	}

	get(ctx: Ctx, id: string): MemoryEntry {
		return this.#visible(ctx, id);
	}

	list(ctx: Ctx, filter: MemoryFilter = {}): MemoryEntry[] {
		return this.store.list(ctx, filter).filter((e) => this.#canView(ctx, e));
	}

	history(ctx: Ctx, id: string): MemoryEntry[] {
		this.#visible(ctx, id);
		return this.store.history(ctx, id).filter((e) => this.#canView(ctx, { ...e, status: "active" }));
	}

	// ───────────── 写入 ─────────────

	write(ctx: Ctx, input: MemoryInput): WriteResult {
		return this.#write(ctx, input, false);
	}

	/** 同 write，但无论来源与身份都只进入 proposed */
	propose(ctx: Ctx, input: MemoryInput): WriteResult {
		return this.#write(ctx, input, true);
	}

	/** 提议用新内容取代某一条（同一份文档的新版本）；确认时才真正取代 */
	proposeReplacement(ctx: Ctx, input: MemoryInput, supersedes: string): WriteResult {
		return this.#write(ctx, input, true, supersedes);
	}

	/**
	 * 系统从任务事件里提炼的任务记忆与运行内笔记。人的决定在事件日志里已有具名的人，
	 * 所以可以直接作数；同主题的旧条目静默换掉，不打扰任何人。
	 */
	record(ctx: Ctx, input: MemoryInput & { pinnedFor?: string[] }): MemoryEntry {
		if (ctx.actor.kind !== "system" || (input.layer !== "task" && input.layer !== "working")) throw new TnaError("forbidden", "只有系统可以直接记录任务内的记忆");
		const n = gateWrite(input, { ctx, authority: this.authority }).normalized;
		const human = n.source.kind === "human_stated";
		return this.#db.tx(() => {
			const now = this.#db.clock.now();
			const old = n.subject === undefined ? [] : this.store.list(ctx, { namespace: n.namespace, subject: n.subject, status: "active" });
			const entry = this.store.save({
				tenantId: ctx.tenantId, id: this.#db.newId("mem"), version: 0, ...n, status: "active",
				...(human ? { trust: "instruction" as const, confidence: "high" as const, confirmedBy: n.source.author!, confirmedAt: now } : {}),
				pinnedFor: input.pinnedFor ?? [], proposedBy: input.onBehalfOf ?? ctx.actor.id, createdAt: now, updatedAt: now, stats: { loaded: 0, cited: 0, removed: 0 },
				...(old[0] ? { supersedes: old[0].id } : {}),
			}, ctx.actor);
			for (const e of old) this.store.save({ ...e, status: "stale", supersededBy: entry.id }, ctx.actor);
			return entry;
		});
	}

	/** 系统收起自己记的任务记忆（已并入汇总、已过时） */
	retire(ctx: Ctx, id: string): void {
		if (ctx.actor.kind !== "system") throw new TnaError("forbidden", "只有系统可以收起任务内的记忆");
		const e = this.store.get(ctx, id);
		if (e?.status === "active" && (e.layer === "task" || e.layer === "working")) this.store.save({ ...e, status: "stale" }, ctx.actor);
	}

	/** 依据可疑（从出错的任务里学到的）：退回待确认，确认前只在提议人自己的任务里作资料用 */
	suspect(ctx: Ctx, id: string): void {
		if (ctx.actor.kind !== "system") throw new TnaError("forbidden", "只有系统可以把记忆退回待确认");
		const e = this.store.get(ctx, id);
		if (e?.status === "active") this.store.save({ ...e, status: "proposed", confidence: "low", trust: "data" }, ctx.actor);
	}

	/** 这个人看得见的现行条目里，没有主题键又与它矛盾的。提醒双方，取舍留给人 */
	#flagConflicts(ctx: Ctx, entry: MemoryEntry): string[] {
		if (entry.layer === "task" || entry.layer === "working") return [];
		const hits: string[] = [];
		for (const other of this.store.similar(ctx, entry.namespace, entry.content, MIN_SHARED, CONFLICT_CANDIDATES)) {
			if (!comparable(entry, other)) continue;
			const why = contradiction(entry.content, other.content);
			if (!why) continue;
			hits.push(other.id);
			this.#noticeConflict(ctx.tenantId, entry, other, CONTRADICTION_TEXT[why]);
		}
		// 字面看不出来的（换了个工具、换了种语言）交给模型。两句话可能一个词都不重样，
		// 所以放得下就把整个范围给它看，放不下才先挑字面相近的，余下的位置给最近写的
		if (this.#judge) {
			const others: MemoryEntry[] = [];
			const seen = new Set(hits);
			let chars = 0;
			for (const o of [...this.store.similar(ctx, entry.namespace, entry.content, 1, JUDGED_CANDIDATES), ...this.store.recent(ctx, entry.namespace, JUDGED_CANDIDATES + 1)]) {
				if (seen.has(o.id) || !comparable(entry, o)) continue;
				seen.add(o.id);
				if (others.length === JUDGED_CANDIDATES || (chars += o.content.length) > JUDGED_CHARS) break;
				others.push(o);
			}
			if (others.length) this.#db.afterCommit(() => this.#judge!(entry, others));
		}
		return hits;
	}

	#noticeConflict(tenantId: string, entry: MemoryEntry, other: MemoryEntry, why: string): void {
		const people = new Set([other.source.author ?? other.proposedBy, entry.source.author ?? entry.proposedBy, entry.confirmedBy, other.confirmedBy]);
		for (const recipient of people) {
			if (!recipient || recipient.startsWith("agent:")) continue;
			const reader: Ctx = { tenantId, actor: { kind: "human", id: recipient } };
			// 看不见其中一条的人不通知：通知本身也会泄露它的存在
			if (!this.#canView(reader, entry) || !this.#canView(reader, other)) continue;
			this.store.addNotice(tenantId, { recipient, kind: "possible_conflict", memoryId: entry.id, otherId: other.id, message: `记忆 ${entry.id} 与 ${other.id} 可能矛盾（${why}），两条都还在用，请选一条` });
		}
	}

	/** 模型认为矛盾：只提醒，不取代。回答到的时候条目可能已经变了，变了就作罢 */
	judgedConflict(tenantId: string, entry: MemoryEntry, others: readonly MemoryEntry[]): void {
		this.#db.tx(() => {
			const ctx: Ctx = { tenantId, actor: { kind: "system", id: "orchestrator" } };
			const same = (was: MemoryEntry): MemoryEntry | undefined => {
				const now = this.store.get(ctx, was.id);
				return now && now.content === was.content && (now.status === "active" || now.status === "proposed") && !now.supersededBy ? now : undefined;
			};
			const fresh = same(entry);
			if (!fresh) return;
			for (const other of others.flatMap((o) => same(o) ?? [])) this.#noticeConflict(tenantId, fresh, other, "模型判断");
		});
	}

	#withConflicts(ctx: Ctx, r: WriteResult): WriteResult {
		// 文档切出来的提议先不查，等负责人确认时再查，免得导入一次就刷屏
		if (r.entry.status !== "active" && r.entry.source.kind === "document") return r;
		const conflicts = this.#flagConflicts(ctx, r.entry);
		return conflicts.length ? { ...r, conflicts } : r;
	}

	#write(ctx: Ctx, input: MemoryInput, forceProposed: boolean, supersedes?: string): WriteResult {
		const gate = gateWrite(input, { ctx, authority: this.authority });
		const n = gate.normalized;
		const verdict = forceProposed ? "proposed" : gate.verdict;
		const proposedBy = ctx.actor.kind !== "human" && input.onBehalfOf ? input.onBehalfOf : ctx.actor.id;
		return this.#db.tx(() => {
			const key = ctx.idempotencyKey;
			const requestHash = key === undefined ? "" : hashOf({ n, verdict, proposedBy, supersedes });
			if (key !== undefined) {
				const seen = this.store.idempotent(ctx.tenantId, key);
				if (seen) {
					if (seen.hash !== requestHash) throw new TnaError("idempotency_mismatch", "同一幂等键对应不同内容");
					return { entry: this.store.get(ctx, seen.memoryId)! };
				}
			}
			const done = (r: WriteResult): WriteResult => {
				if (key !== undefined) this.store.remember(ctx.tenantId, key, requestHash, r.entry.id);
				return r;
			};

			const duplicate = supersedes ? undefined : this.store.sameText(ctx, n.namespace, n.content).find((e) =>
				(n.subject === undefined || e.subject === n.subject)
				&& hashOf([...e.visibleTo].sort()) === hashOf([...n.visibleTo].sort())
				&& this.#canView({ tenantId: ctx.tenantId, actor: { kind: "human", id: proposedBy } }, e));
			if (duplicate) {
				// 有权者重述一条待确认的提议，等于确认它
				if (duplicate.status === "proposed" && verdict === "active" && n.source.kind === "human_stated") return done(this.#activate(ctx, duplicate));
				if (duplicate.status === "active" && ctx.actor.kind === "human") this.store.addRestatement(ctx.tenantId, duplicate.id, `write:${this.#db.newId("say")}`, ctx.actor.id);
				return done({ entry: duplicate });
			}

			const now = this.#db.clock.now();
			if (n.expiresAt !== undefined && n.expiresAt <= now) throw new TnaError("invalid_input", "有效期必须晚于现在");
			const confirmedNow = verdict === "active" && ctx.actor.kind === "human";
			const draft: MemoryEntry = {
				tenantId: ctx.tenantId, id: this.#db.newId("mem"), version: 0, ...n, status: verdict,
				pinnedFor: [], proposedBy, createdAt: now, updatedAt: now, stats: { loaded: 0, cited: 0, removed: 0 },
				...(confirmedNow ? { confirmedBy: ctx.actor.id, confirmedAt: now } : {}),
				...(supersedes ? { supersedes } : {}),
			};
			const victims = this.#victims(ctx, draft);
			// 人的陈述胜过推断与资料：机器来源不得自动取代人说过的话
			const human = draft.source.kind !== "human_stated" ? victims.find((v) => v.source.kind === "human_stated") : undefined;
			if (human) {
				const held = this.store.save({ ...draft, status: "proposed", trust: "data" }, ctx.actor);
				const notice = this.store.addNotice(ctx.tenantId, {
					recipient: human.source.author ?? human.proposedBy, kind: "conflict", memoryId: human.id, otherId: held.id,
					message: `新的推断与你确认的记忆 ${human.id} 冲突，已暂存为提议 ${held.id}，未生效`,
				});
				return done({ entry: held, notice });
			}
			if (verdict === "active" && victims.length > 0) {
				const entry = this.store.save({ ...draft, supersedes: victims[0]!.id, pinnedFor: mergedPins(draft, victims) }, ctx.actor);
				const notice = this.#supersede(ctx, victims, entry.id);
				return done(this.#withConflicts(ctx, { entry, superseded: victims[0]!.id, replaced: victims.map((v) => v.id), ...(notice ? { notice } : {}) }));
			}
			return done(this.#withConflicts(ctx, { entry: this.store.save(draft, ctx.actor) }));
		});
	}

	/** 生效时会被它取代的条目：同命名空间同主题的活跃条目，以及显式指定的纠正目标 */
	#victims(ctx: Ctx, entry: MemoryEntry): MemoryEntry[] {
		const out = new Map<string, MemoryEntry>();
		if (entry.supersedes) {
			// 目标在提议期间可能已被别的纠正取代：沿取代链找到现行条目
			const seen = new Set<string>();
			let target = this.store.get(ctx, entry.supersedes);
			while (target?.supersededBy && target.supersededBy !== entry.id && !seen.has(target.id)) {
				seen.add(target.id);
				target = this.store.get(ctx, target.supersededBy);
			}
			if (target && !target.supersededBy && target.status !== "rejected") out.set(target.id, target);
		}
		if (entry.subject !== undefined) {
			for (const e of this.store.list(ctx, { namespace: entry.namespace, subject: entry.subject, status: "active" })) out.set(e.id, e);
		}
		out.delete(entry.id);
		return [...out.values()];
	}

	#supersede(ctx: Ctx, victims: MemoryEntry[], replacement: string): MemoryNotice | undefined {
		let first: MemoryNotice | undefined;
		for (const v of victims) {
			this.store.save({ ...v, status: "stale", supersededBy: replacement }, ctx.actor);
			const recipient = v.source.author ?? v.proposedBy;
			if (recipient === ctx.actor.id) continue;
			const notice = this.store.addNotice(ctx.tenantId, { recipient, kind: "superseded", memoryId: v.id, otherId: replacement, message: `记忆 ${v.id} 已被 ${replacement} 取代` });
			first ??= notice;
		}
		return first;
	}

	#activate(ctx: Ctx, e: MemoryEntry): WriteResult {
		const now = this.#db.clock.now();
		const long = e.layer !== "task" && e.layer !== "working";
		const next: MemoryEntry = {
			...e, status: "active", confidence: "high", confirmedBy: ctx.actor.id, confirmedAt: now,
			// 外部来源恒为 data；任务内资料的确认不抬高信任级别
			trust: e.source.kind === "external" || (!long && e.source.kind !== "human_stated") ? "data" : "instruction",
		};
		const victims = this.#victims(ctx, next);
		const entry = this.store.save(victims.length > 0 ? { ...next, supersedes: e.supersedes ?? victims[0]!.id, pinnedFor: mergedPins(next, victims) } : next, ctx.actor);
		const notice = this.#supersede(ctx, victims, entry.id);
		return this.#withConflicts(ctx, { entry, ...(victims[0] ? { superseded: victims[0].id, replaced: victims.map((v) => v.id) } : {}), ...(notice ? { notice } : {}) });
	}

	#requireAuthority(ctx: Ctx, e: MemoryEntry): void {
		if (!this.#authorityOver(ctx, e)) throw new TnaError("forbidden", "无权对该层记忆做此操作");
	}

	/** 看得见且能对它拍板，否则抛错 */
	requireDecide(ctx: Ctx, id: string): MemoryEntry {
		const e = this.#visible(ctx, id);
		this.#requireAuthority(ctx, e);
		return e;
	}

	confirm(ctx: Ctx, id: string): WriteResult {
		return this.#db.tx(() => {
			const e = this.#visible(ctx, id);
			this.#requireAuthority(ctx, e);
			if (e.status !== "proposed") throw new TnaError("invalid_transition", "只有待确认的记忆可以确认");
			return this.#activate(ctx, e);
		});
	}

	reject(ctx: Ctx, id: string): MemoryEntry {
		return this.#db.tx(() => {
			const e = this.#visible(ctx, id);
			if (ctx.actor.kind !== "human" || e.proposedBy !== ctx.actor.id) this.#requireAuthority(ctx, e);
			if (e.status !== "proposed") throw new TnaError("invalid_transition", "只有待确认的记忆可以拒绝");
			return this.store.save({ ...e, status: "rejected" }, ctx.actor);
		});
	}

	/** 纠正 = 新条目取代旧条目；无权者的纠正成为提议 */
	correct(ctx: Ctx, id: string, newContent: string): WriteResult {
		return this.#db.tx(() => {
			const old = this.#visible(ctx, id);
			if (ctx.actor.kind !== "human") throw new TnaError("forbidden", "只有人可以纠正记忆");
			if (old.status === "rejected" || old.supersededBy) throw new TnaError("invalid_transition", "该记忆已失效，请纠正它的替代条目");
			const out = this.#write(ctx, {
				namespace: old.namespace, layer: old.layer, content: newContent, subject: old.subject, tags: old.tags, visibleTo: old.visibleTo,
				...(old.expiresAt !== undefined && old.expiresAt > this.#db.clock.now() ? { expiresAt: old.expiresAt } : {}),
				source: { kind: "human_stated", ref: `correction:${old.id}@v${old.version}`, author: ctx.actor.id, quote: newContent },
			}, false, old.id);
			// 改还没生效的草稿不算「错了被纠正」
			if (old.status !== "proposed") this.store.addCorrection(ctx.tenantId, this.#rootOf(ctx, old), out.entry.id, ctx.actor.id);
			return out;
		});
	}

	/** 取代链的源头：同一件事被纠正几次都算在它名下 */
	#rootOf(ctx: Ctx, entry: MemoryEntry): string {
		const seen = new Set([entry.id]);
		let root = entry;
		while (root.supersedes && !seen.has(root.supersedes)) {
			const older = this.store.get(ctx, root.supersedes);
			if (!older) break;
			seen.add(older.id);
			root = older;
		}
		return root.id;
	}

	/** 改可见范围、标签与有效期；内容不动，但仍要过门控 */
	amend(ctx: Ctx, id: string, change: { visibleTo?: string[]; tags?: string[]; expiresAt?: number | null }): MemoryEntry {
		return this.#db.tx(() => {
			const e = this.#visible(ctx, id);
			this.#requireAuthority(ctx, e);
			if (e.status === "rejected" || e.supersededBy) throw new TnaError("invalid_transition", "该记忆已失效");
			const { expiresAt: old, ...rest } = e;
			const expiresAt = change.expiresAt === undefined ? old : change.expiresAt ?? undefined;
			if (change.expiresAt && change.expiresAt <= this.#db.clock.now()) throw new TnaError("invalid_input", "有效期必须晚于现在");
			const { normalized } = gateWrite({ ...e, visibleTo: change.visibleTo ?? e.visibleTo, tags: change.tags ?? e.tags, expiresAt }, { ctx, authority: this.authority });
			return this.store.save({ ...rest, visibleTo: normalized.visibleTo, tags: normalized.tags, ...(expiresAt === undefined ? {} : { expiresAt }) }, ctx.actor);
		});
	}

	/** 清理队列里看过、决定留着：一段时间内不再列出来 */
	keep(ctx: Ctx, id: string): MemoryEntry {
		const e = this.#visible(ctx, id);
		this.#requireAuthority(ctx, e);
		this.store.keep(ctx.tenantId, id, ctx.actor.id);
		return e;
	}

	closeNotice(ctx: Ctx, id: string): void {
		if (!this.store.closeNotice(ctx.tenantId, ctx.actor.id, id)) throw new TnaError("not_found", "通知不存在");
	}

	markStale(ctx: Ctx, id: string, replacementId?: string): MemoryEntry {
		return this.#db.tx(() => {
			const e = this.#visible(ctx, id);
			this.#requireAuthority(ctx, e);
			if (e.status === "rejected") throw new TnaError("invalid_transition", "已拒绝的记忆无需标记过期");
			if (replacementId !== undefined) {
				if (replacementId === id) throw new TnaError("invalid_input", "不能用自身替代");
				this.#visible(ctx, replacementId);
			}
			return this.store.save({ ...e, status: "stale", ...(replacementId ? { supersededBy: replacementId } : {}) }, ctx.actor);
		});
	}

	pin(ctx: Ctx, id: string, taskType: string): MemoryEntry {
		return this.#repin(ctx, id, taskType, true);
	}

	unpin(ctx: Ctx, id: string, taskType: string): MemoryEntry {
		return this.#repin(ctx, id, taskType, false);
	}

	#repin(ctx: Ctx, id: string, taskType: string, on: boolean): MemoryEntry {
		if (!taskType) throw new TnaError("invalid_input", "缺少任务类型");
		return this.#db.tx(() => {
			const e = this.#visible(ctx, id);
			this.#requireAuthority(ctx, e);
			if (e.pinnedFor.includes(taskType) === on) return e;
			return this.store.save({ ...e, pinnedFor: on ? [...e.pinnedFor, taskType] : e.pinnedFor.filter((t) => t !== taskType) }, ctx.actor);
		});
	}

	erase(ctx: Ctx, id: string): void {
		this.#db.tx(() => {
			const e = this.store.get(ctx, id);
			const admin = ctx.actor.kind === "human" && this.authority.isAdmin(ctx.tenantId, ctx.actor.id);
			if (!e || (!admin && !this.#canView(ctx, e))) throw new TnaError("not_found", "记忆不存在");
			const ownDraft = ctx.actor.kind === "human" && e.status === "proposed" && e.proposedBy === ctx.actor.id;
			// 任务层没有「负责人」可言，只允许写入者本人或管理员删除
			const layerOwner = e.layer !== "task" && e.layer !== "working" ? this.#authorityOver(ctx, e) : ctx.actor.kind === "human" && e.proposedBy === ctx.actor.id;
			// 记下来的是他自己的原话：哪一层都可以收回
			const ownWords = saidBy(e, ctx.actor.id) && ctx.actor.kind === "human";
			if (!admin && !ownDraft && !layerOwner && !ownWords) throw new TnaError("forbidden", "无权删除该记忆");
			this.store.erase(ctx, id);
			if (ownWords && !admin && !layerOwner) this.#noticeErased(ctx, e);
		});
	}

	/** 生效中的项目规矩被原话作者删掉了：告诉负责人少了一条。只说是哪条，不带内容 */
	#noticeErased(ctx: Ctx, e: MemoryEntry): void {
		const [kind, project] = e.namespace.split(":");
		if (e.status !== "active" || e.layer === "task" || e.layer === "working" || kind === "user") return;
		const owners = (kind === "project" || kind === "procedural") ? this.authority.projectOwners?.(ctx.tenantId, project!) : undefined;
		for (const recipient of new Set(owners ?? (e.confirmedBy ? [e.confirmedBy] : []))) {
			if (recipient === ctx.actor.id) continue;
			this.store.addNotice(ctx.tenantId, { recipient, kind: "erased", memoryId: e.id, otherId: "", message: `${e.namespace} 的记忆 ${e.id} 被原话作者 ${ctx.actor.id} 删除了，靠它的约定从现在起不再带给 agent` });
		}
	}

	/** 某个用户自己的记忆：个人层、他提议的条目、记着他原话的条目（含历史版本） */
	exportAll(ctx: Ctx, opts: { owner: string }): { owner: string; entries: MemoryEntry[]; history: Record<string, MemoryEntry[]> } {
		if (ctx.actor.kind !== "system" && !(ctx.actor.kind === "human" && ctx.actor.id === opts.owner)) throw new TnaError("forbidden", "只能导出自己的记忆");
		const self: Ctx = { tenantId: ctx.tenantId, actor: { kind: "human", id: opts.owner } };
		const entries = this.list(self).filter((e) => e.namespace === `user:${opts.owner}` || e.proposedBy === opts.owner || saidBy(e, opts.owner));
		return { owner: opts.owner, entries, history: Object.fromEntries(entries.map((e) => [e.id, this.history(self, e.id)])) };
	}

	/** 删掉已 erase 条目的提示词里、此刻不再被运行需要的那些 */
	purgePrompts(tenantId: string): void {
		this.store.purgePrompts(tenantId);
	}

	// ───────────── 编译与清单 ─────────────

	compileFor(ctx: Ctx, task: CompileTask, run: { runId: string; model?: string; canExpand?: boolean; checkout?: Checkout; expandWith?: string; maxChars?: number }): CompileResult {
		const { kind, id } = ctx.actor;
		if (kind === "verifier" || (kind === "human" && id !== task.delegator)) throw new TnaError("forbidden", "不能为他人的任务编译记忆");
		return this.#db.tx(() => {
			// 别的任务和运行的私有条目本来也装不进来，先滤掉，免得每次编译都替它们打分
			const entries = scopedTo(this.store.snapshot(ctx.tenantId), task.id, run.runId);
			const { policy } = this.policies.current(ctx.tenantId, task.project);
			const canExpand = run.canExpand === undefined ? this.#canExpand : { canExpand: run.canExpand };
			const sources = this.#sources(ctx.tenantId, entries, run.checkout);
			const input: CompileInput = {
				tenantId: ctx.tenantId, manifestId: this.#db.newId("ctx"), task: structuredClone(task),
				run: { runId: run.runId, ...(run.model === undefined ? {} : { model: run.model }) }, entries,
				removed: this.store.removals(ctx.tenantId, task.id), policy, now: this.#db.clock.now(),
				snapshot: this.store.head(ctx.tenantId), vectorizer: this.#vectorizer, ...canExpand, ...(sources ? { sources } : {}),
				...(run.expandWith === undefined ? {} : { expandWith: run.expandWith }),
			};
			// 没有任务文字时相关度说明不了什么：一定要有目录
			if (run.maxChars !== undefined) input.policy = { ...policy, indexBudget: policy.indexBudget ?? DEFAULT_POLICY.indexBudget! };
			let result = compileContext(input);
			// 接收方按字符数封顶时收紧预算重编译：清单记的必须就是送到的那些
			const size = () => result.sections.instructions.length + result.sections.data.length;
			while (run.maxChars !== undefined && size() > run.maxChars && input.policy.tokenBudget + input.policy.indexBudget! > 0) {
				const ratio = (run.maxChars / size()) * 0.9;
				input.policy = { ...input.policy, tokenBudget: Math.floor(input.policy.tokenBudget * ratio), indexBudget: Math.floor(input.policy.indexBudget! * ratio) };
				result = compileContext(input);
			}
			// 自己开的会话：什么都没给就不留清单；没有引用回报，也不算「装载过」
			const own = isOwnSession(task.id);
			if (own && size() === 0) return result;
			this.store.putManifest({
				manifest: result.manifest, task: input.task, removed: [...input.removed], policy: input.policy, scoped: true, ...canExpand,
				...(run.expandWith === undefined ? {} : { expandWith: run.expandWith }),
				penalized: entries.filter(isPenalized).map((e) => e.id), vectorizerId: this.#vectorizer.id,
				...(run.model === undefined ? {} : { model: run.model }), ...(sources ? { sources } : {}),
			});
			for (const item of own ? [] : result.manifest.items) {
				if (item.form === "full" || item.form === "summary_with_pointer") this.store.bumpStats(ctx.tenantId, item.memoryId, { loaded: 1 });
			}
			return result;
		});
	}

	/** 来源文件的现状；「已改过」另记一份给清理队列 */
	#sources(tenantId: string, entries: MemoryEntry[], checkout?: Checkout): Record<string, SourceState> | undefined {
		if (!checkout) return undefined;
		const out: Record<string, SourceState> = {};
		for (const [id, state] of sourceStates(entries, checkout)) {
			this.store.setOutdated(tenantId, id, state.outdated === true);
			if (state.outdated || state.native) out[id] = state;
		}
		return Object.keys(out).length ? out : undefined;
	}

	#record(ctx: Ctx, manifestId: string): ManifestRecord {
		const r = this.store.getManifest(ctx.tenantId, manifestId);
		const actor = ctx.actor;
		// 自己开的会话的清单只有本人能看
		if (!r || (actor.kind === "human" && (!this.#canReadProject(ctx.tenantId, r.task.project, actor.id) || (isOwnSession(r.task.id) && actor.id !== r.task.delegator)))) throw new TnaError("not_found", "清单不存在");
		return r;
	}

	/** agent 以任务委派人的身份阅读清单 */
	#viewer(ctx: Ctx, record: ManifestRecord): Ctx {
		return ctx.actor.kind === "agent" ? { tenantId: ctx.tenantId, actor: { kind: "human", id: record.task.delegator } } : ctx;
	}

	#redact(ctx: Ctx, record: ManifestRecord, manifest: ContextManifest): ContextManifest {
		const viewer = this.#viewer(ctx, record);
		const redacted = {
			...manifest,
			items: manifest.items.map((item): ManifestItem => {
				const current = this.store.get(ctx, item.memoryId);
				if (!current) return item; // 已删除的条目在存储里已抹掉内容
				const loaded = this.store.version(ctx.tenantId, item.memoryId, item.version) ?? current;
				// 装载时的版本与当前版本都须可见：收紧可见范围对历史清单同样生效
				if (this.#canView(viewer, current) && this.#canView(viewer, { ...loaded, status: current.status })) {
					return current.supersededBy ? { ...item, supersededBy: current.supersededBy } : item;
				}
				const { usage: _usage, ...rest } = item;
				return { ...rest, content: HIDDEN, source: { kind: item.source.kind, ref: HIDDEN }, reason: HIDDEN };
			}),
		};
		const conflicts = this.store.openConflicts(ctx.tenantId, redacted.items.flatMap((i) => (i.content === HIDDEN ? [] : [i.memoryId])));
		return conflicts.length ? { ...redacted, conflicts } : redacted;
	}

	manifest(ctx: Ctx, id: string): ContextManifest {
		const r = this.#record(ctx, id);
		return this.#redact(ctx, r, r.manifest);
	}

	/** 本任务内剔除清单里的某条记忆 */
	removeForTask(ctx: Ctx, manifestId: string, memoryId: string): void {
		this.#db.tx(() => {
			const r = this.#record(ctx, manifestId);
			if (ctx.actor.kind !== "human") throw new TnaError("forbidden", "只有人可以剔除记忆");
			const current = this.store.get(ctx, memoryId);
			const inManifest = r.manifest.items.some((i) => i.memoryId === memoryId);
			if (!inManifest || !current || !this.#canView(ctx, current)) throw new TnaError("not_found", "清单中没有这条记忆");
			if (this.store.addRemoval(ctx.tenantId, r.task.id, memoryId, ctx.actor.id)) this.store.bumpStats(ctx.tenantId, memoryId, { removed: 1 });
		});
	}

	/** 运行中对该任务仍然可读：当前权限、剔除、过期都要重新过一遍 */
	#readableForRun(ctx: Ctx, r: ManifestRecord, e: MemoryEntry): boolean {
		return permissionBlock(e, ctx.tenantId, r.task, r.manifest.runId) === undefined && this.#canView(this.#viewer(ctx, r), e);
	}

	expand(ctx: Ctx, manifestId: string, cite: string): ExpandResult {
		return this.#db.tx(() => this.#expand(ctx, manifestId, cite));
	}

	#expand(ctx: Ctx, manifestId: string, cite: string): ExpandResult {
		const r = this.#record(ctx, manifestId);
		const item = r.manifest.items.find((i) => i.cite === cite);
		const current = item && this.store.get(ctx, item.memoryId);
		const loaded = item && this.store.version(ctx.tenantId, item.memoryId, item.version);
		if (!item || !current || !loaded || !this.#readableForRun(ctx, r, current) || this.store.removals(ctx.tenantId, r.task.id).includes(item.memoryId)) {
			throw new TnaError("not_found", "引用不存在或已不可读");
		}
		if (ctx.actor.kind === "agent" && !item.opened) {
			this.#opened(ctx.tenantId, item);
			this.store.putManifest(r);
		}
		const line = renderItem({ cite, layer: loaded.layer, content: loaded.content, outdated: item.outdated });
		return { cite, memoryId: item.memoryId, version: item.version, content: neutralize(loaded.content), rendered: isData(loaded) ? fenceData(line) : line };
	}

	#opened(tenantId: string, item: ManifestItem): void {
		item.opened = true;
		this.store.bumpStats(tenantId, item.memoryId, { opened: 1, usedAt: this.#db.clock.now() });
	}

	/** 运行中按查询增量装载，记入同一清单并标记 addedMidRun */
	loadMore(ctx: Ctx, manifestId: string, query: string): { items: ManifestItem[]; sections: CompileResult["sections"] } {
		return this.#db.tx(() => {
			const r = this.#record(ctx, manifestId);
			if (ctx.actor.kind === "verifier" || (ctx.actor.kind === "human" && ctx.actor.id !== r.task.delegator)) throw new TnaError("forbidden", "只有执行端与委派人可以增量装载");
			const manifest = r.manifest;
			const removed = new Set(this.store.removals(ctx.tenantId, r.task.id));
			// 目录里的条目查得到并给全文；已经装了全文的、agent 自己读的不重复给
			const listed = new Map(manifest.items.map((i) => [i.memoryId, i]));
			const searchable = this.store.snapshot(ctx.tenantId).filter((e) => {
				const had = listed.get(e.id);
				return !removed.has(e.id) && (!had || (had.form === "index" && !had.opened)) && !e.supersededBy
					&& (e.status === "active" || e.status === "proposed") && this.#readableForRun(ctx, r, e);
			});

			// 即使首次编译用满了预算，也给运行中装载留四分之一
			let budget = Math.max(manifest.tokenBudget - manifest.tokensUsed, Math.floor(manifest.tokenBudget / 4));
			const found: ManifestItem[] = [];
			const instructions: string[] = [];
			const data: string[] = [];
			for (const { entry: e, hits } of rankByWords(query, searchable)) {
				if (found.length >= MID_RUN_LIMIT) break;
				const had = listed.get(e.id);
				const loaded = had ? this.store.version(ctx.tenantId, e.id, had.version) ?? e : e;
				const { content, form } = loadForm(loaded, r.policy, r.canExpand);
				const cite = had?.cite ?? `M${manifest.items.length + 1}`;
				const outdated = had?.outdated ?? r.sources?.[e.id]?.outdated;
				const line = renderItem({ cite, layer: loaded.layer, content, outdated });
				const tokens = estimateTokens(line);
				if (tokens > budget) continue;
				budget -= tokens;
				let item = had;
				if (!item) {
					item = {
						memoryId: e.id, version: e.version, cite, layer: e.layer, namespace: e.namespace, content, source: e.source,
						reason: `运行中查询命中 ${hits} 个词`, tokens, form, pinned: false, addedMidRun: true,
						...(e.confirmedAt === undefined ? {} : { confirmedAt: e.confirmedAt }), ...(outdated ? { outdated: true } : {}),
					};
					manifest.items.push(item);
					this.store.bumpStats(ctx.tenantId, e.id, { loaded: 1 });
				}
				manifest.tokensUsed += tokens;
				this.#opened(ctx.tenantId, item);
				found.push(had ? { ...item, content, form } : item);
				(isData(e) ? data : instructions).push(line);
			}
			if (found.length > 0) this.store.putManifest(r);
			return { items: found, sections: { instructions: instructions.join("\n"), data: data.length ? fenceData(data.join("\n")) : "" } };
		});
	}

	/** 归因：agent 报告引用了哪些编号。不认识的编号忽略并返回 */
	attribute(ctx: Ctx, manifestId: string, cited: { cite: string; step?: string }[]): { unknown: string[] } {
		if (ctx.actor.kind !== "agent" && ctx.actor.kind !== "system") throw new TnaError("forbidden", "归因只能由执行端或系统记录");
		return this.#db.tx(() => {
			const r = this.#record(ctx, manifestId);
			const unknown: string[] = [];
			for (const c of cited) {
				const item = r.manifest.items.find((i) => i.cite === c.cite);
				if (!item) {
					unknown.push(c.cite);
					continue;
				}
				if (this.store.isErased(ctx.tenantId, item.memoryId)) continue;
				if (!item.usage) {
					item.usage = { cited: true, influencedSteps: [] };
					this.store.bumpStats(ctx.tenantId, item.memoryId, { cited: 1, usedAt: this.#db.clock.now() });
				}
				const step = cleanText(c.step ?? "").slice(0, 200);
				const steps = item.usage.influencedSteps;
				if (step && !steps.includes(step) && steps.length < MAX_STEPS && scanSecrets(step, 1).length === 0) steps.push(step);
			}
			this.store.putManifest(r);
			return { unknown };
		});
	}

	#replayInput(ctx: Ctx, r: ManifestRecord, policy: RoutingPolicy): CompileInput {
		if (r.vectorizerId !== this.#vectorizer.id) throw new TnaError("unavailable", "清单使用的向量器当前不可用");
		const penalized = new Set(r.penalized);
		const m = r.manifest;
		const snapshot = this.store.snapshot(ctx.tenantId, m.memorySnapshot);
		return {
			...(r.canExpand === undefined ? {} : { canExpand: r.canExpand }),
			...(r.sources === undefined ? {} : { sources: r.sources }),
			...(r.expandWith === undefined ? {} : { expandWith: r.expandWith }),
			tenantId: ctx.tenantId, manifestId: m.id, task: r.task, run: { runId: m.runId, ...(r.model === undefined ? {} : { model: r.model }) },
			entries: (r.scoped ? scopedTo(snapshot, r.task.id, m.runId) : snapshot).map((e) => ({ ...e, stats: { loaded: penalized.has(e.id) ? Number.MAX_SAFE_INTEGER : 0, cited: 0, removed: 0 } })),
			removed: r.removed, policy, now: m.compiledAt, snapshot: m.memorySnapshot, vectorizer: this.#vectorizer,
		};
	}

	replay(ctx: Ctx, manifestId: string, policy?: RoutingPolicy): ReplayResult {
		const r = this.#record(ctx, manifestId);
		const { manifest } = compileContext(this.#replayInput(ctx, r, policy ?? r.policy));
		const original = r.manifest.items.filter((i) => !i.addedMidRun);
		const key = (i: ManifestItem): string => `${i.memoryId}@${i.version}/${i.form}/${i.cite}`;
		const before = new Set(original.map((i) => i.memoryId));
		const after = new Set(manifest.items.map((i) => i.memoryId));
		return {
			identical: manifest.inputHash === r.manifest.inputHash && hashOf(original.map(key)) === hashOf(manifest.items.map(key)),
			manifest: this.#redact(ctx, r, manifest),
			diff: { added: [...after].filter((id) => !before.has(id)), removed: [...before].filter((id) => !after.has(id)) },
		};
	}

	/** 用历史清单当时的全部输入重编译两遍：第二遍换策略，或多放、拿掉几条。给离线评测用，只返回编号与数量 */
	simulate(ctx: Ctx, manifestId: string, change: { baseline?: RoutingPolicy; policy?: RoutingPolicy; extra?: MemoryEntry[]; without?: string[] }): Simulation {
		const r = this.#record(ctx, manifestId);
		const input = this.#replayInput(ctx, r, r.policy);
		const run = (next: CompileInput) => compileContext(next).manifest;
		const base = change.baseline ?? r.policy;
		const before = run({ ...input, policy: base });
		const entries = change.without ? input.entries.filter((e) => !change.without!.includes(e.id)) : input.entries;
		const after = run({ ...input, policy: change.policy ?? base, entries: [...entries, ...(change.extra ?? [])] });
		// 只比装了全文的：目录行几乎人人有份，算进来就看不出两套参数的差别
		const slim = (m: ContextManifest): SimulatedItem[] => m.items.filter((i) => i.form === "full" || i.form === "summary_with_pointer").map((i) => ({ memoryId: i.memoryId, tokens: i.tokens }));
		return {
			manifestId, before: slim(before), after: slim(after), tokensBefore: before.tokensUsed, tokensAfter: after.tokensUsed,
			cited: r.manifest.items.filter((i) => i.usage?.cited).map((i) => i.memoryId),
		};
	}

	/** 「为什么（没）带上」。看不见与不存在给出完全相同的回答 */
	explain(ctx: Ctx, manifestId: string, memoryId: string): Explanation {
		const r = this.#record(ctx, manifestId);
		const current = this.store.get(ctx, memoryId);
		if (!current || !this.#canView(this.#viewer(ctx, r), current)) return { included: false, cause: "permission", detail: HIDDEN_DETAIL };
		const midRun = r.manifest.items.find((i) => i.memoryId === memoryId && i.addedMidRun);
		if (midRun) return { included: true, detail: midRun.reason };
		const d = routeEntries(this.#replayInput(ctx, r, r.policy)).decisions.get(memoryId);
		if (!d && r.scoped && scopedTo([current], r.task.id, r.manifest.runId).length === 0) return { included: false, cause: "permission", detail: HIDDEN_DETAIL };
		if (!d) return { included: false, detail: "编译时该记忆尚不存在" };
		return d.included ? { included: true, detail: d.item.reason } : { included: false, cause: d.cause, detail: d.detail };
	}

	/** 该清理的项目记忆：总被剔除、来源文件改过、装了很多次没有用过的迹象、长期没人用 */
	reviewQueue(ctx: Ctx, project: string): ReviewQueueItem[] {
		if (ctx.actor.kind !== "system" && !(ctx.actor.kind === "human" && this.authority.isProjectOwner(ctx.tenantId, project, ctx.actor.id))) {
			throw new TnaError("forbidden", "只有项目负责人可以查看清理队列");
		}
		const now = this.#db.clock.now();
		const layers: [MemoryLayer, string][] = [["project", `project:${project}`], ["procedural", `procedural:${project}`]];
		return layers.flatMap(([layer, namespace]) => this.list(ctx, { layer, namespace, status: "active" })).flatMap((entry): ReviewQueueItem[] => {
			if (now - (this.store.keptAt(ctx.tenantId, entry.id) ?? -Infinity) < UNUSED_AFTER_MS) return [];
			if (entry.stats.removed >= OFTEN_REMOVED) return [{ entry, reason: "often_removed" }];
			if (this.store.isOutdated(ctx.tenantId, entry.id)) return [{ entry, reason: "source_changed" }];
			const { loaded, cited, opened = 0 } = entry.stats;
			if (loaded >= UNSEEN_MIN_LOADS && cited + opened === 0) return [{ entry, reason: "no_sign_of_use" }];
			if (now - (entry.stats.lastUsedAt ?? entry.confirmedAt ?? entry.createdAt) > UNUSED_AFTER_MS) return [{ entry, reason: "long_unused" }];
			return [];
		});
	}

	notices(ctx: Ctx): MemoryNotice[] {
		return this.store.notices(ctx.tenantId, ctx.actor.id);
	}
}
