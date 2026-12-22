import type { ContextManifest, Ctx, ExclusionCause, ManifestItem, MemoryEntry, MemoryLayer, RoutingPolicy } from "../types.ts";
import { TnaError, hashOf, type TnaDb } from "../db.ts";
import { scanSecrets } from "../../modelgw/secrets.ts";
import { cleanText, gateWrite, hasAuthority, namespaceOwner, type MemoryAuthority, type MemoryInput } from "./gate.ts";
import {
	DEFAULT_POLICY, compileContext, estimateTokens, fenceData, isData, isPenalized, loadForm, neutralize, ngramVectorizer, permissionBlock,
	renderItem, routeEntries, tokenize, type CompileInput, type CompileResult, type CompileTask, type Vectorizer,
} from "./compiler.ts";
import { MemoryStore, type ManifestRecord, type MemoryFilter, type MemoryNotice, type PromptInUse } from "./store.ts";

export const HIDDEN = "[无权查看]";
const HIDDEN_DETAIL = "无权限查看或条目不存在";
const UNUSED_AFTER_MS = 90 * 86_400_000;
const OFTEN_REMOVED = 2;
const MID_RUN_LIMIT = 5;
const MAX_STEPS = 20;

export interface WriteResult {
	entry: MemoryEntry;
	/** 被本次写入取代的条目 id */
	superseded?: string;
	/** 全部被取代的条目（superseded 只是第一个） */
	replaced?: string[];
	notice?: MemoryNotice;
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
	reason: "long_unused" | "often_removed";
}

export interface ExpandResult {
	cite: string;
	memoryId: string;
	version: number;
	content: string;
	/** 可直接放进提示词的渲染结果；data 类带围栏 */
	rendered: string;
}

const normalizeForDedupe = (s: string): string => s.normalize("NFKC").toLowerCase().replace(/\s+/g, " ").replace(/[\s.。!！;；,，]+$/u, "").trim();

/** 取代不能顺带丢掉置顶，否则纠正一条置顶规则后新旧两条都不在上下文里 */
const mergedPins = (entry: MemoryEntry, victims: MemoryEntry[]): string[] => [...new Set([entry, ...victims].flatMap((e) => e.pinnedFor))];

export class MemoryService {
	readonly store: MemoryStore;
	readonly authority: MemoryAuthority;
	readonly #db: TnaDb;
	readonly #vectorizer: Vectorizer;
	readonly #policy: RoutingPolicy;

	constructor(db: TnaDb, opts: { authority: MemoryAuthority; vectorizer?: Vectorizer; policy?: RoutingPolicy; promptInUse?: PromptInUse }) {
		this.#db = db;
		this.store = new MemoryStore(db, opts.promptInUse);
		this.authority = opts.authority;
		this.#vectorizer = opts.vectorizer ?? ngramVectorizer;
		this.#policy = opts.policy ?? DEFAULT_POLICY;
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

			const wanted = normalizeForDedupe(n.content);
			const duplicate = supersedes ? undefined : this.store.list(ctx, { namespace: n.namespace }).find((e) =>
				(e.status === "active" || e.status === "proposed")
				&& (n.subject === undefined || e.subject === n.subject)
				&& normalizeForDedupe(e.content) === wanted
				&& hashOf([...e.visibleTo].sort()) === hashOf([...n.visibleTo].sort())
				&& this.#canView({ tenantId: ctx.tenantId, actor: { kind: "human", id: proposedBy } }, e));
			if (duplicate) {
				// 有权者重述一条待确认的提议，等于确认它
				if (duplicate.status === "proposed" && verdict === "active" && n.source.kind === "human_stated") return done(this.#activate(ctx, duplicate));
				return done({ entry: duplicate });
			}

			const now = this.#db.clock.now();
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
				return done({ entry, superseded: victims[0]!.id, replaced: victims.map((v) => v.id), ...(notice ? { notice } : {}) });
			}
			return done({ entry: this.store.save(draft, ctx.actor) });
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
		return { entry, ...(victims[0] ? { superseded: victims[0].id, replaced: victims.map((v) => v.id) } : {}), ...(notice ? { notice } : {}) };
	}

	#requireAuthority(ctx: Ctx, e: MemoryEntry): void {
		if (!this.#authorityOver(ctx, e)) throw new TnaError("forbidden", "无权对该层记忆做此操作");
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
			return this.#write(ctx, {
				namespace: old.namespace, layer: old.layer, content: newContent, subject: old.subject, tags: old.tags, visibleTo: old.visibleTo,
				source: { kind: "human_stated", ref: `correction:${old.id}@v${old.version}`, author: ctx.actor.id, quote: newContent },
			}, false, old.id);
		});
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
			if (!admin && !ownDraft && !layerOwner) throw new TnaError("forbidden", "无权删除该记忆");
			this.store.erase(ctx, id);
		});
	}

	/** 某个用户自己的记忆：个人层，加上他提议的条目（含历史版本） */
	exportAll(ctx: Ctx, opts: { owner: string }): { owner: string; entries: MemoryEntry[]; history: Record<string, MemoryEntry[]> } {
		if (ctx.actor.kind !== "system" && !(ctx.actor.kind === "human" && ctx.actor.id === opts.owner)) throw new TnaError("forbidden", "只能导出自己的记忆");
		const self: Ctx = { tenantId: ctx.tenantId, actor: { kind: "human", id: opts.owner } };
		const entries = this.list(self).filter((e) => e.namespace === `user:${opts.owner}` || e.proposedBy === opts.owner);
		return { owner: opts.owner, entries, history: Object.fromEntries(entries.map((e) => [e.id, this.history(self, e.id)])) };
	}

	/** 删掉已 erase 条目的提示词里、此刻不再被运行需要的那些 */
	purgePrompts(tenantId: string): void {
		this.store.purgePrompts(tenantId);
	}

	// ───────────── 编译与清单 ─────────────

	compileFor(ctx: Ctx, task: CompileTask, run: { runId: string; model?: string }): CompileResult {
		const { kind, id } = ctx.actor;
		if (kind === "verifier" || (kind === "human" && id !== task.delegator)) throw new TnaError("forbidden", "不能为他人的任务编译记忆");
		return this.#db.tx(() => {
			const entries = this.store.snapshot(ctx.tenantId);
			const input: CompileInput = {
				tenantId: ctx.tenantId, manifestId: this.#db.newId("ctx"), task: structuredClone(task), run: { ...run }, entries,
				removed: this.store.removals(ctx.tenantId, task.id), policy: this.#policy, now: this.#db.clock.now(),
				snapshot: this.store.head(ctx.tenantId), vectorizer: this.#vectorizer,
			};
			const result = compileContext(input);
			this.store.putManifest({
				manifest: result.manifest, task: input.task, removed: [...input.removed], policy: this.#policy,
				penalized: entries.filter(isPenalized).map((e) => e.id), vectorizerId: this.#vectorizer.id,
				...(run.model === undefined ? {} : { model: run.model }),
			});
			for (const item of result.manifest.items) this.store.bumpStats(ctx.tenantId, item.memoryId, { loaded: 1 });
			return result;
		});
	}

	#record(ctx: Ctx, manifestId: string): ManifestRecord {
		const r = this.store.getManifest(ctx.tenantId, manifestId);
		const actor = ctx.actor;
		if (!r || (actor.kind === "human" && !this.#canReadProject(ctx.tenantId, r.task.project, actor.id))) throw new TnaError("not_found", "清单不存在");
		return r;
	}

	/** agent 以任务委派人的身份阅读清单 */
	#viewer(ctx: Ctx, record: ManifestRecord): Ctx {
		return ctx.actor.kind === "agent" ? { tenantId: ctx.tenantId, actor: { kind: "human", id: record.task.delegator } } : ctx;
	}

	#redact(ctx: Ctx, record: ManifestRecord, manifest: ContextManifest): ContextManifest {
		const viewer = this.#viewer(ctx, record);
		return {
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
		const r = this.#record(ctx, manifestId);
		const item = r.manifest.items.find((i) => i.cite === cite);
		const current = item && this.store.get(ctx, item.memoryId);
		const loaded = item && this.store.version(ctx.tenantId, item.memoryId, item.version);
		if (!item || !current || !loaded || !this.#readableForRun(ctx, r, current) || this.store.removals(ctx.tenantId, r.task.id).includes(item.memoryId)) {
			throw new TnaError("not_found", "引用不存在或已不可读");
		}
		const line = renderItem({ cite, layer: loaded.layer, content: loaded.content });
		return { cite, memoryId: item.memoryId, version: item.version, content: neutralize(loaded.content), rendered: isData(loaded) ? fenceData(line) : line };
	}

	/** 运行中按查询增量装载，记入同一清单并标记 addedMidRun */
	loadMore(ctx: Ctx, manifestId: string, query: string): { items: ManifestItem[]; sections: CompileResult["sections"] } {
		return this.#db.tx(() => {
			const r = this.#record(ctx, manifestId);
			if (ctx.actor.kind === "verifier" || (ctx.actor.kind === "human" && ctx.actor.id !== r.task.delegator)) throw new TnaError("forbidden", "只有执行端与委派人可以增量装载");
			const manifest = r.manifest;
			const wanted = tokenize(query);
			const present = new Set([...manifest.items.map((i) => i.memoryId), ...this.store.removals(ctx.tenantId, r.task.id)]);
			const ranked = this.store.snapshot(ctx.tenantId)
				.filter((e) => !present.has(e.id) && !e.supersededBy && (e.status === "active" || e.status === "proposed") && this.#readableForRun(ctx, r, e))
				.map((e) => ({ e, hits: [...tokenize(`${e.content}\n${e.subject ?? ""}\n${e.tags.join(" ")}`)].filter((t) => wanted.has(t)).length }))
				.filter((x) => x.hits > 0)
				.sort((a, b) => b.hits - a.hits || (a.e.id < b.e.id ? -1 : 1));

			// 即使首次编译用满了预算，也给运行中装载留四分之一
			let budget = Math.max(manifest.tokenBudget - manifest.tokensUsed, Math.floor(manifest.tokenBudget / 4));
			const added: ManifestItem[] = [];
			const instructions: string[] = [];
			const data: string[] = [];
			for (const { e, hits } of ranked) {
				if (added.length >= MID_RUN_LIMIT) break;
				const { content, form } = loadForm(e, r.policy);
				const cite = `M${manifest.items.length + 1}`;
				const line = renderItem({ cite, layer: e.layer, content });
				const tokens = estimateTokens(line);
				if (tokens > budget) continue;
				budget -= tokens;
				const item: ManifestItem = {
					memoryId: e.id, version: e.version, cite, layer: e.layer, namespace: e.namespace, content, source: e.source,
					reason: `运行中查询命中 ${hits} 个词`, tokens, form, pinned: false, addedMidRun: true,
					...(e.confirmedAt === undefined ? {} : { confirmedAt: e.confirmedAt }),
				};
				manifest.items.push(item);
				manifest.tokensUsed += tokens;
				added.push(item);
				(isData(e) ? data : instructions).push(line);
				this.store.bumpStats(ctx.tenantId, e.id, { loaded: 1 });
			}
			if (added.length > 0) this.store.putManifest(r);
			return { items: added, sections: { instructions: instructions.join("\n"), data: data.length ? fenceData(data.join("\n")) : "" } };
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
		return {
			tenantId: ctx.tenantId, manifestId: m.id, task: r.task, run: { runId: m.runId, ...(r.model === undefined ? {} : { model: r.model }) },
			entries: this.store.snapshot(ctx.tenantId, m.memorySnapshot).map((e) => ({ ...e, stats: { loaded: penalized.has(e.id) ? Number.MAX_SAFE_INTEGER : 0, cited: 0, removed: 0 } })),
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

	/** 「为什么（没）带上」。看不见与不存在给出完全相同的回答 */
	explain(ctx: Ctx, manifestId: string, memoryId: string): Explanation {
		const r = this.#record(ctx, manifestId);
		const current = this.store.get(ctx, memoryId);
		if (!current || !this.#canView(this.#viewer(ctx, r), current)) return { included: false, cause: "permission", detail: HIDDEN_DETAIL };
		const midRun = r.manifest.items.find((i) => i.memoryId === memoryId && i.addedMidRun);
		if (midRun) return { included: true, detail: midRun.reason };
		const d = routeEntries(this.#replayInput(ctx, r, r.policy)).decisions.get(memoryId);
		if (!d) return { included: false, detail: "编译时该记忆尚不存在" };
		return d.included ? { included: true, detail: d.item.reason } : { included: false, cause: d.cause, detail: d.detail };
	}

	/** 该清理的项目记忆：长期没人用，或总被剔除 */
	reviewQueue(ctx: Ctx, project: string): ReviewQueueItem[] {
		if (ctx.actor.kind !== "system" && !(ctx.actor.kind === "human" && this.authority.isProjectOwner(ctx.tenantId, project, ctx.actor.id))) {
			throw new TnaError("forbidden", "只有项目负责人可以查看清理队列");
		}
		const now = this.#db.clock.now();
		const layers: [MemoryLayer, string][] = [["project", `project:${project}`], ["procedural", `procedural:${project}`]];
		return layers.flatMap(([layer, namespace]) => this.list(ctx, { layer, namespace, status: "active" })).flatMap((entry): ReviewQueueItem[] => {
			if (entry.stats.removed >= OFTEN_REMOVED) return [{ entry, reason: "often_removed" }];
			if (now - (entry.stats.lastUsedAt ?? entry.confirmedAt ?? entry.createdAt) > UNUSED_AFTER_MS) return [{ entry, reason: "long_unused" }];
			return [];
		});
	}

	notices(ctx: Ctx): MemoryNotice[] {
		return this.store.notices(ctx.tenantId, ctx.actor.id);
	}
}
