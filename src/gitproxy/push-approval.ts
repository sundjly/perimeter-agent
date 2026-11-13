// W22 push 审批绑定通道（gitproxy → 网关审批 registry 的最小可信客户端）。
//
// 拓扑与依据（见 docs/implementation/protected-push-approval.md）：
// - gitproxy 与网关是不同 Pod（deploy/control-plane.yaml，均 replicas=1 + Recreate）；
//   两者已有同源 internalToken 的可信通道：gitproxy 轮询 /internal/git/registry（合同 A6）。
//   审批通道完全复用同一认证与方向：gitproxy POST 网关 /internal/git/push-approvals*，
//   internalToken 仅 header；网关是审批状态的唯一权威（gitproxy 无状态、不落盘审批）。
// - 沙箱租户到网关没有任何网络路径（netpol 默认 deny，egress 白名单只有 git-proxy/model-gateway
//   两个 8080 服务），审批存储不可由沙箱写入；审批 ID 只是人工索引——**放行依据是服务端
//   记录与本次推送内容（repo + 全部 ref 三元组 + policyHash + 命中路径 ⊆ 已批路径）的匹配，
//   与原子消费**，客户端提供的任何 ID 都不参与判定。
// - 通道不可用/网关拒绝/响应形状异常 → 一律按「无已批记录」处理（fail-closed 硬拒），
//   绝不因通道失败放行。
//
// 原子性：consume 由网关在同一同步段内完成「查找已批记录 → 匹配 → 标记 consumed」，重放
// （同内容第二次推送）拿到 consumed=false → 走新生成待审批 + 拒绝路径。
import type { PushRefTriple } from "./push-gate.ts";

export interface PushApprovalFacts {
	sessionId: string;
	repo: string;
	/** policy 文本 sha256（与网关同源文件各算各的，双端比对） */
	policyHash: string;
	/** 全部 ref 命令三元组（含删除；push-gate 已按 refname 排序） */
	refs: PushRefTriple[];
	/** 本次命中的保护路径（原始形态，排序后） */
	paths: string[];
}

export interface PushApprovalHandle {
	approvalId: string;
	expiresAt: number;
}

export interface PushApprovalConsumeResult {
	approvalId: string;
	approver: string;
	expiresAt: number;
	/** 已批路径集（重试命中路径 ⊆ 此集合才可能匹配） */
	paths: string[];
}

export interface PushApprovalChannel {
	/** 创建待审批记录；返回 null = 通道不可用/网关拒绝（调用方维持硬拒） */
	requestApproval(facts: PushApprovalFacts): Promise<PushApprovalHandle | null>;
	/** 原子「检查已批且匹配 + 消费」；返回 null = 无匹配（调用方创建新待审批并拒绝） */
	consumeMatching(facts: PushApprovalFacts): Promise<PushApprovalConsumeResult | null>;
}

/** 审批请求/消费响应体上限（refs ≤50 + paths ≤200，远低于此值） */
export const PUSH_APPROVAL_BODY_MAX_BYTES = 256 * 1024;
/** 单次请求通道预算（与 registry 轮询预算同数量级；超时/失败按不可用处理） */
export const PUSH_APPROVAL_BUDGET_MS = 2_000;

const isFiniteStr = (v: unknown, max: number): v is string =>
	typeof v === "string" && v.length > 0 && v.length <= max;

/**
 * 缺省 HTTP 通道实现（真实 fetch + 单次预算 signal）。响应形状异常/非 200/超时 → null。
 * 本客户端对网关响应只做最小形状校验；内容匹配与消费原子性由网关侧保证。
 */
export function httpPushApprovalChannel(opts: {
	url: string;
	internalToken: string;
	fetchImpl?: typeof fetch;
	signalTimeoutImpl?: (ms: number) => AbortSignal;
	budgetMs?: number;
}): PushApprovalChannel {
	const doFetch = opts.fetchImpl ?? fetch;
	const timeout = opts.signalTimeoutImpl ?? ((ms: number) => AbortSignal.timeout(ms));
	const budget = opts.budgetMs ?? PUSH_APPROVAL_BUDGET_MS;
	const post = async (path: string, payload: unknown): Promise<unknown | null> => {
		try {
			const res = await doFetch(new URL(path, opts.url), {
				method: "POST",
				headers: { authorization: `Bearer ${opts.internalToken}`, "content-type": "application/json" },
				body: JSON.stringify(payload),
				redirect: "error",
				signal: timeout(budget),
			});
			if (res.status !== 200) return null;
			const text = await res.text();
			if (text.length > PUSH_APPROVAL_BODY_MAX_BYTES) return null;
			return JSON.parse(text) as unknown;
		} catch {
			return null;
		}
	};
	return {
		async requestApproval(facts) {
			const body = await post(opts.url, { op: "request", facts });
			if (body === null || typeof body !== "object") return null;
			const b = body as Record<string, unknown>;
			if (!isFiniteStr(b.approvalId, 128)) return null;
			if (typeof b.expiresAt !== "number" || !Number.isFinite(b.expiresAt)) return null;
			return { approvalId: b.approvalId, expiresAt: b.expiresAt };
		},
		async consumeMatching(facts) {
			const body = await post(`${opts.url.replace(/\/$/, "")}/consume`, { op: "consume", facts });
			if (body === null || typeof body !== "object") return null;
			const b = body as Record<string, unknown>;
			if (b.consumed !== true) return null;
			if (!isFiniteStr(b.approvalId, 128) || !isFiniteStr(b.approver, 256)) return null;
			if (typeof b.expiresAt !== "number" || !Number.isFinite(b.expiresAt)) return null;
			if (!Array.isArray(b.paths) || b.paths.some((p) => typeof p !== "string")) return null;
			return { approvalId: b.approvalId, approver: b.approver, expiresAt: b.expiresAt, paths: b.paths as string[] };
		},
	};
}
