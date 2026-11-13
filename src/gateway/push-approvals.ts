// W22 push 审批 registry（网关侧）：保护路径推送的四眼审批记录存储与裁决。
//
// 语义复用 src/runtime/approvals.ts 的规则（**独立实现**：本 registry 是独立的 Map 状态机，
// 未调用 Approvals 类或共享裁决函数——存储域不同：工具审批绑定会话工作区，本 registry 绑定
// **推送内容**）：同一状态机词表（pending/allow/deny/expired/invalidated + 新增 consumed=已消费）、
// 同一条四眼铁律（requester≠approver、requesterPrincipal≠approverPrincipal、自动化身份禁止代批、
// approver 角色门在命令层、过期即拒、policy/ACL 变化失效）、同一条「allow 先审计成功再落状态」
// 顺序、同一事件协议（approval.request / approval.resolved，前端零改动；SessionView.approvals
// 同形）。
//
// 与工具审批（approvals.ts）的边界（如实，不混同）：
// - 存储域不同：工具审批绑定会话工作区（gitRevision/dirtyHash），本 registry 绑定**推送内容**
//   （repo + 全部 ref 三元组 refname/上游 OID/newOid + policyHash + 命中路径集），由 gitproxy
//   经 internal 通道创建（会话内 agent 无法直接写本存储——沙箱到网关无网络路径）。
// - 不走阻塞等待：push 请求在拒绝时就结束（git 客户端早已收到 403），审批是异步人工动作，
//   不存在 waiter。
// - 持久化取舍（KISS，如实）：内存 Map，网关重启即丢。待审批丢失 → 需重新推送生成；
//   已批未用记录丢失 → 重试匹配不到 → 只会拒绝，**不可能导致误放**。gitproxy 侧无状态，
//   重启无影响。
// - 单次使用：放行依据是网关在单个同步段内完成的「已批 + 匹配 + 标记 consumed」原子操作；
//   重放同一内容拿不到第二份记录。
import { randomUUID } from "node:crypto";
import type { ClientEvent, Role } from "../protocol/types.ts";
import { isSha1 } from "../gitproxy/grants.ts";
import type { PushRefTriple } from "../gitproxy/push-gate.ts";

export type PushApprovalStatus = "pending" | "allow" | "deny" | "expired" | "invalidated" | "consumed";

export interface PushApprovalRecord {
	id: string;
	sessionId: string;
	principal: string;
	tenant: string;
	repo: string;
	/** 请求者 = 会话 owner（网关服务端解析，不接受通道调用方自报） */
	requester: string;
	requesterPrincipal: string;
	/** 创建时登记 aclVersion（decide/consume 时与当前值比对，变化即失效） */
	aclVersion: number;
	policyHash: string;
	refs: PushRefTriple[];
	paths: string[];
	pathsTruncated: boolean;
	createdAt: number;
	expiresAt: number;
	status: PushApprovalStatus;
	approver?: string;
	approverPrincipal?: string;
}

export interface PushApprovalsOpts {
	/** 待审批有效期 ms（缺省 30min，可配 1min..24h） */
	ttlMs?: number;
	/** 记录条数上限（缺省 256；满时先淘汰最旧已终态记录，无终态可淘汰则拒绝创建——拒绝方向安全） */
	maxRecords?: number;
	/** 单租户 pending 上限（缺省 64；一个租户占满自己的配额即拒绝创建，不阻断其他租户/会话） */
	maxPendingPerTenant?: number;
	/** 当前 policy 文本 sha256（decide/consume 时鲜取——policy 文件可被 ConfigMap 原地更换） */
	policyHash: () => string;
	/** 会话事件广播（approval.request / approval.resolved 复用既有协议事件） */
	emit?: (sessionId: string, ev: ClientEvent) => void;
	/** 审计（kind 复用 approval.request/approval.decision；summary 注明推送审批） */
	audit?: (entry: { kind: "approval.request" | "approval.decision"; sessionId: string; actor: string; approver?: string; verdict: string; summary: string; callId?: string }) => void;
	nowImpl?: () => number;
	idImpl?: () => string;
}

export interface PushApprovalFactsInput {
	sessionId: string;
	repo: string;
	policyHash: string;
	refs: PushRefTriple[];
	paths: string[];
}

const ZERO_SHA = "0".repeat(40);
const REFNAME_RE = /^refs\/[A-Za-z0-9._/+-]+$/;
const SESSION_ID_RE = /^[A-Za-z0-9_-]{1,64}$/;
const IDENTITY_MAX = 256;
const PATH_MAX = 512;
export const PUSH_APPROVAL_MAX_REFS = 50; // 与 push-gate MAX_SCANNED_COMMANDS 同数量级
export const PUSH_APPROVAL_MAX_PATHS = 200;
const DEFAULT_TTL_MS = 30 * 60_000;
const DEFAULT_MAX_RECORDS = 256;
const DEFAULT_MAX_PENDING_PER_TENANT = 64;

/** 创建入参形状校验（通道调用方=受信 gitproxy，但仍逐字段验：边界内不信任对端实现细节） */
export function validatePushApprovalFacts(facts: unknown): PushApprovalFactsInput {
	if (facts === null || typeof facts !== "object" || Array.isArray(facts)) throw new Error("推送审批 facts 非对象");
	const f = facts as Record<string, unknown>;
	if (typeof f.sessionId !== "string" || !SESSION_ID_RE.test(f.sessionId)) throw new Error("推送审批 sessionId 非法");
	if (typeof f.repo !== "string" || f.repo.length === 0 || f.repo.length > IDENTITY_MAX) throw new Error("推送审批 repo 非法");
	if (typeof f.policyHash !== "string" || !/^[0-9a-f]{64}$/.test(f.policyHash)) throw new Error("推送审批 policyHash 非法");
	if (!Array.isArray(f.refs) || f.refs.length === 0 || f.refs.length > PUSH_APPROVAL_MAX_REFS) throw new Error("推送审批 refs 数非法");
	const seen = new Set<string>();
	const refs: PushRefTriple[] = [];
	for (const r of f.refs) {
		if (r === null || typeof r !== "object" || Array.isArray(r)) throw new Error("推送审批 ref 条目非法");
		const t = r as Record<string, unknown>;
		if (typeof t.refname !== "string" || !REFNAME_RE.test(t.refname)) throw new Error("推送审批 refname 非法");
		if (typeof t.upstreamOid !== "string" || !(isSha1(t.upstreamOid) || t.upstreamOid === ZERO_SHA)) throw new Error("推送审批 upstreamOid 非法");
		if (typeof t.newOid !== "string" || !(isSha1(t.newOid) || t.newOid === ZERO_SHA)) throw new Error("推送审批 newOid 非法");
		if (seen.has(t.refname)) throw new Error("推送审批 refs 含重复 refname");
		seen.add(t.refname);
		refs.push({ refname: t.refname, upstreamOid: t.upstreamOid, newOid: t.newOid });
	}
	if (!Array.isArray(f.paths) || f.paths.length === 0 || f.paths.length > PUSH_APPROVAL_MAX_PATHS) throw new Error("推送审批 paths 数非法");
	for (const p of f.paths) {
		if (typeof p !== "string" || p.length === 0 || p.length > PATH_MAX) throw new Error("推送审批 path 非法");
	}
	return { sessionId: f.sessionId, repo: f.repo, policyHash: f.policyHash, refs, paths: f.paths as string[] };
}

const refsEqual = (a: PushRefTriple[], b: PushRefTriple[]): boolean =>
	a.length === b.length && a.every((x, i) => x.refname === b[i]?.refname && x.upstreamOid === b[i]?.upstreamOid && x.newOid === b[i]?.newOid);

export class PushApprovals {
	#items = new Map<string, PushApprovalRecord>();
	#ttlMs: number;
	#maxRecords: number;
	#maxPendingPerTenant: number;
	#opts: Pick<PushApprovalsOpts, "policyHash" | "emit" | "audit" | "nowImpl" | "idImpl">;

	constructor(opts: PushApprovalsOpts) {
		const ttl = opts.ttlMs ?? DEFAULT_TTL_MS;
		if (!Number.isSafeInteger(ttl) || ttl < 60_000 || ttl > 24 * 60 * 60_000) {
			throw new Error("pushApprovals.ttlMs 必须为 1min..24h 的正整数");
		}
		this.#ttlMs = ttl;
		this.#maxRecords = opts.maxRecords ?? DEFAULT_MAX_RECORDS;
		if (!Number.isSafeInteger(this.#maxRecords) || this.#maxRecords < 1 || this.#maxRecords > 10_000) {
			throw new Error("pushApprovals.maxRecords 必须为 1..10000 的正整数");
		}
		this.#maxPendingPerTenant = opts.maxPendingPerTenant ?? DEFAULT_MAX_PENDING_PER_TENANT;
		if (!Number.isSafeInteger(this.#maxPendingPerTenant) || this.#maxPendingPerTenant < 1 || this.#maxPendingPerTenant > 10_000) {
			throw new Error("pushApprovals.maxPendingPerTenant 必须为 1..10000 的正整数");
		}
		this.#opts = opts;
	}

	#now(): number {
		return this.#opts.nowImpl?.() ?? Date.now();
	}

	size(): number {
		return this.#items.size;
	}

	has(id: string, sessionId: string): boolean {
		const it = this.#items.get(id);
		return it !== undefined && it.sessionId === sessionId;
	}

	/** 快照视图条目（SessionView.approvals 同形，前端零改动）；已过 TTL 的 pending 不出现（终态化在容量路径回收） */
	listPending(sessionId: string): { approvalId: string; action: { tool: string; command?: string; path?: string }; reason: string; actor?: string; expiresAt: number }[] {
		const out: { approvalId: string; action: { tool: string; command?: string; path?: string }; reason: string; actor?: string; expiresAt: number }[] = [];
		const now = this.#now();
		for (const it of this.#items.values()) {
			if (it.sessionId !== sessionId || it.status !== "pending") continue;
			if (now >= it.expiresAt) continue;
			out.push({
				approvalId: it.id,
				action: { tool: "git.push", path: it.repo, command: it.refs.map((r) => `${r.refname}→${r.newOid === ZERO_SHA ? "(删除)" : r.newOid.slice(0, 8)}`).join("、") },
				reason: `推送包含受保护路径：${it.paths.slice(0, 8).join("、")}${it.paths.length > 8 || it.pathsTruncated ? "（列表截断）" : ""}`,
				actor: it.requester,
				expiresAt: it.expiresAt,
			});
		}
		return out;
	}

	/**
	 * 会话销毁：回收该会话全部记录（待审批先广播 resolved 关闭托盘条目再删除；已终态记录
	 * 随会话死亡一并清除——消费匹配依赖活会话登记，死会话记录不可能再被消费）。
	 */
	dropSession(sessionId: string): void {
		for (const [id, it] of this.#items) {
			if (it.sessionId !== sessionId) continue;
			if (it.status === "pending") this.#emitResolved(id, "deny");
			this.#items.delete(id);
		}
	}

	/** 过期 pending → expired 终态（容量判断前调用：过期记录让出容量并停止出现在去重/快照中） */
	#sweepExpired(): void {
		const now = this.#now();
		for (const [id, it] of this.#items) {
			if (it.status !== "pending" || now < it.expiresAt) continue;
			this.#items.set(id, { ...it, status: "expired" });
			this.#emitResolved(id, "deny");
		}
	}

	/** gitproxy 通道调用：创建待审批记录（会话身份由调用方=网关服务端解析后传入，不在本方法内再查） */
	create(input: PushApprovalFactsInput & { principal: string; tenant: string; requester: string; requesterPrincipal: string; aclVersion: number }): PushApprovalRecord {
		const facts = validatePushApprovalFacts({ sessionId: input.sessionId, repo: input.repo, policyHash: input.policyHash, refs: input.refs, paths: input.paths });
		if (typeof input.principal !== "string" || input.principal.length === 0 || input.principal.length > IDENTITY_MAX) throw new Error("推送审批 principal 非法");
		if (typeof input.tenant !== "string" || input.tenant.length === 0 || input.tenant.length > IDENTITY_MAX) throw new Error("推送审批 tenant 非法");
		if (typeof input.requester !== "string" || input.requester.length === 0 || input.requester.length > IDENTITY_MAX) throw new Error("推送审批 requester 非法");
		if (typeof input.requesterPrincipal !== "string" || input.requesterPrincipal.length === 0 || input.requesterPrincipal.length > IDENTITY_MAX) throw new Error("推送审批 requesterPrincipal 非法");
		if (!Number.isSafeInteger(input.aclVersion) || input.aclVersion < 1) throw new Error("推送审批 aclVersion 非法");
		// 容量与回收（r2，闭合 round-1 P2：单租户可无界堆积耗尽全局配额）：
		// ① 先把过期 pending 转终态（expired 让出容量、退出去重与快照）；
		// ② 同一会话相同待决 facts（repo+policyHash+全部三元组+路径集）去重——返回既有 pending ID，
		//    不新增记录/事件/审计（重复重试不消耗容量）；
		// ③ 单租户 pending 上限（一个租户可开多会话，占满自己的配额即拒绝创建——拒绝方向安全，
		//    不阻断其他租户/会话）；
		// ④ 全局容量：满时先淘汰最旧已终态记录；无终态可淘汰 → 拒绝创建（待审批堆积按异常源 fail-closed）
		this.#sweepExpired();
		for (const it of this.#items.values()) {
			if (it.sessionId !== facts.sessionId || it.repo !== facts.repo || it.status !== "pending") continue;
			if (it.policyHash !== facts.policyHash || !refsEqual(it.refs, facts.refs)) continue;
			if (it.paths.length !== facts.paths.length || it.paths.some((p, i) => p !== facts.paths[i])) continue;
			return { ...it, refs: [...it.refs], paths: [...it.paths] };
		}
		let pendingForTenant = 0;
		for (const it of this.#items.values()) if (it.tenant === input.tenant && it.status === "pending") pendingForTenant++;
		if (pendingForTenant >= this.#maxPendingPerTenant) throw new Error(`推送审批待决已达单租户上限（${this.#maxPendingPerTenant}），拒绝创建（拒绝方向安全）`);
		if (this.#items.size >= this.#maxRecords) {
			const finalized = [...this.#items.entries()].filter(([, it]) => it.status !== "pending").sort((a, b) => a[1].createdAt - b[1].createdAt);
			for (const [id] of finalized.slice(0, this.#items.size - this.#maxRecords + 1)) this.#items.delete(id);
			if (this.#items.size >= this.#maxRecords) throw new Error("推送审批记录已满（拒绝创建，拒绝方向安全）");
		}
		const now = this.#now();
		const record: PushApprovalRecord = {
			id: this.#opts.idImpl?.() ?? randomUUID(),
			sessionId: facts.sessionId,
			principal: input.principal,
			tenant: input.tenant,
			repo: facts.repo,
			requester: input.requester,
			requesterPrincipal: input.requesterPrincipal,
			aclVersion: input.aclVersion,
			policyHash: facts.policyHash,
			refs: facts.refs,
			paths: facts.paths,
			pathsTruncated: false,
			createdAt: now,
			expiresAt: now + this.#ttlMs,
			status: "pending",
		};
		this.#items.set(record.id, record);
		try {
			this.#opts.audit?.({
				kind: "approval.request",
				sessionId: record.sessionId,
				actor: record.requester,
				verdict: "deny",
				summary: `推送审批待决（保护路径 ${record.paths.length} 个，repo ${record.repo}）`,
				callId: record.id,
			});
			this.#opts.emit?.(record.sessionId, {
				type: "approval.request",
				approvalId: record.id,
				action: { tool: "git.push", path: record.repo, command: record.refs.map((r) => `${r.refname}→${r.newOid === ZERO_SHA ? "(删除)" : r.newOid.slice(0, 8)}`).join("、") },
				reason: `推送包含受保护路径：${record.paths.slice(0, 8).join("、")}${record.paths.length > 8 ? "（截断）" : ""}`,
				expiresAt: record.expiresAt,
				actor: record.requester,
			});
		} catch {
			// 事件/审计广播失败不回滚创建（记录仍待批；操作面错过事件还有快照视图兜底）
		}
		return { ...record, refs: [...record.refs], paths: [...record.paths] };
	}

	/**
	 * 四眼裁决（approve 命令层已做 approver 角色门与 isAuthorized 资源门；此处复算与
	 * approvals.ts.decide 同一条铁律）。返回 undefined = 记录不存在/不属于该会话/已被处理。
	 * allow 路径抛错 = 自批违规/角色非法（与 approvals.ts 同语义，调用方转 command_failed）。
	 */
	decide(id: string, decision: "allow" | "deny", actor: string, opts: {
		sessionId: string;
		approverPrincipal?: string;
		approverRole?: Role;
		isAuthorized?: (actor: string) => boolean;
		/** 当前登记 aclVersion（undefined = 会话登记已消失 → allow 判为 invalidated） */
		currentAclVersion?: number;
	}): PushApprovalRecord | undefined {
		const snapshot = this.#items.get(id);
		if (!snapshot || snapshot.sessionId !== opts.sessionId) return undefined;
		if (snapshot.status !== "pending") return undefined;
		const approverPrincipal = opts.approverPrincipal ?? actor;
		const now = this.#now();

		if (decision === "allow") {
			if (opts.approverRole && opts.approverRole !== "approver") {
				throw new Error(`无权审批：角色 ${opts.approverRole} 禁止审批高风险操作`);
			}
			if (actor === snapshot.requester) throw new Error("自批违规：请求高风险操作的 requester 严禁自批");
			if (approverPrincipal === snapshot.requesterPrincipal) throw new Error("自批违规：同一主体 principal 严禁通过不同凭证自批");
			if (actor === "system" || approverPrincipal === "system") throw new Error("自批违规：自动化服务身份禁止代批 allow 操作");
		}

		let finalStatus: PushApprovalStatus;
		let finalApprover: string;
		let invalidated = false;
		if (decision === "allow") {
			// 失效检查（与 approvals.ts.decide 同序：策略 → ACL → 请求者资源门 → 过期）
			let reason = "";
			if (this.#opts.policyHash() !== snapshot.policyHash) reason = "安全策略规则已更新";
			else if (opts.currentAclVersion === undefined || opts.currentAclVersion !== snapshot.aclVersion) reason = "会话登记/权限已变更";
			if (reason) {
				finalStatus = "invalidated";
				finalApprover = "system";
				invalidated = true;
			} else if (opts.isAuthorized && !opts.isAuthorized(snapshot.requester)) {
				finalStatus = "expired";
				finalApprover = "system";
			} else if (now >= snapshot.expiresAt) {
				finalStatus = "expired";
				finalApprover = actor;
			} else {
				finalStatus = "allow";
				finalApprover = actor;
			}
		} else {
			finalStatus = now >= snapshot.expiresAt ? "expired" : "deny";
			finalApprover = actor;
		}

		// allow 先审计成功再落状态（approvals.ts 铁律：审计失败 → 保守失效，绝不留可用 allow）
		if (finalStatus === "allow") {
			try {
				this.#opts.audit?.({
					kind: "approval.decision",
					sessionId: snapshot.sessionId,
					actor: snapshot.requester,
					approver: actor,
					verdict: "allow",
					summary: `推送审批 allow（保护路径推送，repo ${snapshot.repo}）`,
					callId: id,
				});
			} catch (err) {
				snapshot.status = "invalidated";
				snapshot.approver = "system";
				this.#emitResolved(id, "deny");
				throw new Error(`审计日志写入失败，安全阻断审批（fail-closed）：${err instanceof Error ? err.message : String(err)}`);
			}
		}
		const committed: PushApprovalRecord = {
			...snapshot,
			status: finalStatus,
			approver: finalApprover,
			approverPrincipal: finalStatus === "allow" ? approverPrincipal : finalApprover === "system" ? "system" : approverPrincipal,
		};
		this.#items.set(id, committed);
		// 非 allow 决策：成功赢得竞态后再留痕（与 approvals.ts 同序）；allow 已在上方审过，不重复
		if (finalStatus !== "allow") {
			try {
				this.#opts.audit?.({
					kind: "approval.decision",
					sessionId: snapshot.sessionId,
					actor: snapshot.requester,
					approver: committed.approver,
					verdict: committed.status === "allow" ? "allow" : "deny",
					summary: `推送审批 ${committed.status}（repo ${snapshot.repo}）`,
					callId: id,
				});
			} catch { /* 非 allow 决策审计失败不回滚状态机 */ }
		}
		this.#emitResolved(id, committed.status === "allow" ? "allow" : "deny");
		return { ...committed, refs: [...committed.refs], paths: [...committed.paths] };
	}

	/**
	 * 原子「已批且匹配 + 消费」（放行依据，单次使用）。current 传入**当前**权威值：
	 * policy 哈希变化或 aclVersion 变化/登记消失 → 不匹配（拒绝方向）。返回 null = 无匹配。
	 */
	consume(facts: PushApprovalFactsInput, current: { policyHash: string; aclVersion?: number }): PushApprovalRecord | null {
		const now = this.#now();
		if (current.policyHash !== facts.policyHash) return null; // 本次推送与网关当前 policy 已不一致
		let best: PushApprovalRecord | null = null;
		for (const it of this.#items.values()) {
			if (it.sessionId !== facts.sessionId || it.repo !== facts.repo) continue;
			if (it.status !== "allow") continue;
			if (now >= it.expiresAt) continue;
			if (it.aclVersion !== current.aclVersion) continue;
			if (it.policyHash !== facts.policyHash) continue;
			if (!refsEqual(it.refs, facts.refs)) continue;
			if (!facts.paths.every((p) => it.paths.includes(p))) continue;
			if (best === null || it.createdAt > best.createdAt) best = it;
		}
		if (!best) return null;
		best.status = "consumed"; // 单同步段内完成查找+匹配+消费（Node 单线程：无并发窗口）
		try {
			this.#opts.audit?.({
				kind: "approval.decision",
				sessionId: best.sessionId,
				actor: best.requester,
				approver: best.approver,
				verdict: "allow",
				summary: `推送审批已消费（放行一次，repo ${best.repo}）`,
				callId: best.id,
			});
		} catch { /* 消费审计失败不回滚（记录已消费，重试只会拒绝——拒绝方向安全） */ }
		return { ...best, refs: [...best.refs], paths: [...best.paths] };
	}

	#emitResolved(id: string, decision: "allow" | "deny"): void {
		try {
			const it = this.#items.get(id);
			if (!it) return;
			this.#opts.emit?.(it.sessionId, { type: "approval.resolved", approvalId: id, decision, actor: it.approver ?? "system" });
		} catch { /* 广播失败不影响裁决 */ }
	}
}
