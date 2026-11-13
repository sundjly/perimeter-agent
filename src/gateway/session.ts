import { initialState, reduce, type ViewState } from "../../web/view-model.js";
import { BACKGROUND_CONTEXT } from "@earendil-works/chord/context";
import { createHash, createHmac, randomBytes, randomUUID, timingSafeEqual } from "node:crypto";
import { spawn } from "node:child_process";
import { chmodSync, existsSync, mkdirSync, mkdtempSync, readFileSync, renameSync, rmSync, unlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, dirname } from "node:path";
import { AuditLog, contentHash, type AuditEntry } from "../audit/log.ts";
import type { ClientCommand, ClientEvent, SessionView, Role, MessageView, ToolView } from "../protocol/types.ts";
import { HISTORY_MAX_ITEM_BYTES, HISTORY_MAX_PAGE_ITEMS } from "../protocol/validate.ts";
import { isSafeScopedIdentityValue, mintScopedToken } from "../modelgw/scoped-token.ts";
import { HarnessHost } from "../runtime/harness-host.ts";
import type { ModelGateway } from "../runtime/models.ts";
import type { EnvironmentHandle } from "../runtime/execution-env.ts";
import type { ApprovalContext } from "../runtime/approvals.ts";
import { type ExecutionBackend, LocalBackend } from "./execution-backend.ts";
import { type SandboxWiring, writeSandboxConfig } from "./sandbox-config.ts";

export interface SessionOptions {
	sessionId: string; actor: string; repo: string; team: string; workspace: string; policyFile: string; audit: AuditLog;
	stateDirectory?: string;
	model?: ModelGateway;
	/**
	 * S4c：模型 scoped 凭证签发密钥（与 modelgw scopedTokenKey 同一密钥，≥32B；网关
	 * 构造期已做强度与凭据域互异校验）。配置后本会话的模型 Authorization 改为按调用
	 * mint 的短期 scoped token：归属三元组取服务端会话归属（owner principal/team/sessionId），
	 * 静态 proxyToken 不再上行模型网关。密钥不进沙箱/客户端/审计/快照。
	 */
	modelScopedKey?: Buffer;
	backend?: ExecutionBackend;
	approvalTimeoutMs?: number;
	wiring?: SandboxWiring;
	sandboxHome?: string;
	repoUrl?: string;
	cloneTimeoutMs?: number;
	send: (event: ClientEvent, seq: number, target?: unknown) => void;
	isAuthorized?: (actor: string) => boolean;
	isProduction?: boolean;
	getRole?: (actor: string) => Role | undefined;
	getPrincipal?: (actor: string) => string | undefined;
	/**
	 * W22：push 审批接线（网关侧注入，绑定本会话）。存在时 approve 命令对本会话的
	 * push 审批 ID 优先路由到 push 审批 registry（工具审批 doc 之外的另一个记录域），
	 * 待审批条目并入快照 approvals 视图；approver 角色门与 isAuthorized 资源门在本层
	 * 与工具审批同一条路径上先验，防自批/角色铁律在 registry 内复算（同 approvals.ts 语义）。
	 */
	pushApprovals?: {
		has(id: string): boolean;
		listPending(): { approvalId: string; action: { tool: string; command?: string; path?: string }; reason: string; actor?: string; expiresAt: number }[];
		decide(id: string, decision: "allow" | "deny", actor: string, opts: { approverPrincipal?: string; approverRole?: Role; isAuthorized?: (actor: string) => boolean }): Promise<unknown>;
	};
	/** B2：会话 dispose 首步回调（签发方先撤 git grant 登记与 jti 再继续 cleanup） */
	onDisposed?: () => void;
	/** B2：aclVersion 变更回调（签发方撤销旧 grant，代理 ≤pollMs 生效） */
	onAclChanged?: (aclVersion: number) => void;
	/** B2（R51 H4）：初始 aclVersion 在 mint/构造时正确建立，只有真实 bump 才触发 revoke */
	aclVersion?: number;
	/** S3c：prompt 幂等账本条目上限。超限固定拒绝新任务（**不淘汰旧键**——淘汰会让同键重复生成
	 * 变成无提示窗口）；默认 10_000，需运维归档轮替。网关构造期校验正整数 */
	promptLedgerMaxEntries?: number;
	/** S5a：初始快照 tail 与每页历史的上限（项数与序列化字节，取更严）。默认 200 项 / 1MiB
	 * （handoff §3.2）。单项校验（S5a：maxBytes ≤ maxFrameBytes-256KiB）与合计校验（S5c：
	 * 与 toolsTail.maxBytes 之和 +256KiB ≤ maxFrameBytes）都在网关构造期 fail-fast，超限启动即报错 */
	historyTail?: { maxItems?: number; maxBytes?: number };
	/** S5b：快照 tools 数组的出口上限（项数与序列化字节，取更严）。默认 200 项 / 512KiB。
	 * 字节预算与 messages 分账：默认帧预算 = messages 1MiB + tools 512KiB + 单项截断余量与
	 * 固定字段（audit/approvals/participants 等） < maxFrameBytes(2MiB)。S5c：网关构造期按
	 * 实际生效值校验两者之和（+256KiB 余量 ≤ maxFrameBytes），合计超限启动即报错 */
	toolsTail?: { maxItems?: number; maxBytes?: number };
}

const DEFAULT_PROMPT_LEDGER_MAX_ENTRIES = 10_000;

/** S5a：初始 tail 与单页的默认上限（handoff §3.2：初始 tail 200 项且 ≤1MiB） */
const DEFAULT_HISTORY_TAIL_ITEMS = 200;
/** S5c：导出默认字节预算，供网关构造期按「实际生效值」做 historyTail+toolsTail 合计校验 */
export const DEFAULT_HISTORY_TAIL_BYTES = 1024 * 1024;
/** S5a：单项展示上限（text/thinking 各自按 UTF-8 字节裁剪，码点边界对齐），超限带 truncated 标记与原始长度。
 * 常量本体在协议层 validate.ts（S11：排队输入可见文本同尺引用）；此处保持既有导出面 */
export { HISTORY_MAX_ITEM_BYTES };
/** S5b：快照 tools 出口的默认上限。字节预算与 messages（1MiB）分账，512KiB + 单项余量
 * （单个工具各展示字段 ≤64KiB）+ 固定字段合计仍留有 < maxFrameBytes(2MiB) 的余量。
 * S5c：导出同上，供网关构造期合计校验 */
const DEFAULT_TOOLS_TAIL_ITEMS = 200;
export const DEFAULT_TOOLS_TAIL_BYTES = 512 * 1024;

/** S5e：重连补发窗口的上限（条数与序列化字节，取更严，与 tail 默认同尺：200 项 / 1MiB）。
 * 补发量受此约束：缺失增量超出窗口 → 一律回退全量快照，服务端不提供无界回放 */
export const RESUME_WINDOW_MAX_ITEMS = 200;
export const RESUME_WINDOW_MAX_BYTES = 1024 * 1024;

/**
 * dirty 指纹单个 exec 的预算（秒级传给 exec）：审批热路径不留无界挂起，超时/失败一律零值占位。
 */
const DIRTY_FINGERPRINT_TIMEOUT_MS = 10_000;

/**
 * S4c：模型 scoped 凭证的短 TTL（10min）—— 被窃凭证的可用窗口有界；tokenProvider
 * 每次模型调用重签，长会话无感。归属只在签发时由网关进程写入，不经任何客户端输入。
 */
const MODEL_SCOPED_TOKEN_TTL_MS = 10 * 60_000;

/**
 * 宿主侧 git（S2 gaps：clone/init 收口，见 #cloneOnHost/#initOnHost）。
 *
 * detached + 整组杀：execFile 的 timeout 只杀直接子进程（handoff 坑表），
 * git 的传输子进程会漏网。环境白名单只给 PATH/HOME/GIT_TERMINAL_PROMPT/
 * GIT_CONFIG_NOSYSTEM（+可选 GIT_TEMPLATE_DIR），不继承网关进程环境 ——
 * 凭据只经沙箱 HOME 的 .gitconfig（insteadOf 重写）进 URL，与容器内 git 同源。
 * 返回退出码；stdout/stderr 丢弃（stderr 可能回显带凭据的重写 URL，不进日志）。
 * 协议面锁死（P2-3 纵深）：容器内 clone 时仓库对象的解析在沙箱，收口后同一解析
 * 面落在网关进程权限上 —— ext::/file:// 传输一律拒绝，宿主 FS/命令执行不因
 * 服务端配置的 repoUrl 形态多开一个口子。
 */
function runHostGit(args: string[], home: string, cwd: string, timeoutMs: number, templateDir?: string): Promise<number> {
	return new Promise((resolve) => {
		const child = spawn("git", ["-c", "protocol.ext.allow=never", "-c", "protocol.file.allow=never", ...args], {
			cwd,
			detached: true,
			stdio: ["ignore", "ignore", "ignore"],
			env: {
				PATH: process.env.PATH ?? "/usr/local/bin:/usr/bin:/bin",
				HOME: home,
				GIT_TERMINAL_PROMPT: "0",
				GIT_CONFIG_NOSYSTEM: "1",
				...(templateDir ? { GIT_TEMPLATE_DIR: templateDir } : {}),
			},
		});
		let done = false;
		const finish = (code: number) => { if (!done) { done = true; resolve(code); } };
		const timer = setTimeout(() => {
			try { if (child.pid) process.kill(-child.pid, "SIGKILL"); } catch { /* 已退出 */ }
			finish(-1);
		}, timeoutMs);
		child.on("error", () => { clearTimeout(timer); finish(-1); });
		child.on("close", (code) => { clearTimeout(timer); finish(code ?? -1); });
	});
}

export class Session {
	#opts: SessionOptions;
	#host?: HarnessHost;
	#env?: EnvironmentHandle;
	#backend: ExecutionBackend;
	#alive = true;
	#seq = 0;
	#lastActivity = Date.now();
	#starting?: Promise<void>;
	#cleaning?: Promise<void>;
	#stream?: Awaited<ReturnType<HarnessHost["watch"]>>;
	#audit: SessionView["audit"] = [];
	#queued: { cmd: ClientCommand; actor: string }[] = [];
	/** S3b：prompt 幂等账本（key=actor+requestId → 内容 hash），随 durable 提交前落盘，跨重启有效 */
	#promptLedger?: Map<string, string>;
	#ledgerFile: string;
	/** S5a：有界 tail/每页上限与游标签发密钥（密钥只在网关进程内存，每会话实例随机） */
	#tailItems: number;
	#tailBytes: number;
	#historyCursorKey: Buffer;
	/** S5b：快照 tools 出口上限（项数/序列化字节，取更严） */
	#toolsItems: number;
	#toolsBytes: number;
	/** S5e：会话 Hub 实例标识（每实例随机）。客户端 attach 回传用于识别 Hub 重建：
	 * 网关重启/会话回收重建后 seq 从头计数，旧 lastSeq 不可比对新实例，必须回退快照 */
	readonly epoch = randomBytes(12).toString("base64url");
	/** S5e：重连补发窗口（只记 #emit 的广播事件）与已淘汰的最大 seq（地板）。 */
	#window: { seq: number; event: ClientEvent; aclVersion: number; bytes: number }[] = [];
	#windowBytes = 0;
	#windowFloor = 0;
	constructor(opts: SessionOptions) {
		this.#opts = opts;
		this.#aclVersion = opts.aclVersion ?? 1;
		this.#backend = opts.backend ?? new LocalBackend();
		// 与 HarnessHost 的 sqlite 默认目录同一推导，保证账本与转录同生命周期
		this.#ledgerFile = join(opts.stateDirectory ?? join(opts.workspace, "..", ".state", opts.sessionId), "prompt-ledger.json");
		// S5a：tail 上限配置构造期 fail-fast（与 promptLedgerMaxEntries 同尺）
		const tail = opts.historyTail;
		if (tail !== undefined) {
			for (const [name, value] of Object.entries(tail)) {
				if (value !== undefined && (!Number.isSafeInteger(value) || value <= 0)) throw new Error(`配置非法：historyTail.${name} 必须为正整数`);
			}
		}
		this.#tailItems = tail?.maxItems ?? DEFAULT_HISTORY_TAIL_ITEMS;
		this.#tailBytes = tail?.maxBytes ?? DEFAULT_HISTORY_TAIL_BYTES;
		// S5b：tools 出口上限同尺 fail-fast
		const toolsTail = opts.toolsTail;
		if (toolsTail !== undefined) {
			for (const [name, value] of Object.entries(toolsTail)) {
				if (value !== undefined && (!Number.isSafeInteger(value) || value <= 0)) throw new Error(`配置非法：toolsTail.${name} 必须为正整数`);
			}
		}
		this.#toolsItems = toolsTail?.maxItems ?? DEFAULT_TOOLS_TAIL_ITEMS;
		this.#toolsBytes = toolsTail?.maxBytes ?? DEFAULT_TOOLS_TAIL_BYTES;
		// S5a/S5a2：游标 HMAC 密钥。签名覆盖 sessionId+idx+锚消息 id：伪造/篡改/跨会话
		// 一律验签失败；权威数组重构（durable 压缩 splice 前缀）由锚点核对检出、固定失效。
		// 网关重启或会话回收后旧游标同样失效（客户端重新 attach 取新尾页），不持久化 —— 导航态不值得密钥管理
		this.#historyCursorKey = randomBytes(32);
		mkdirSync(opts.workspace, { recursive: true });
	}
	get sessionId(): string { return this.#opts.sessionId; }
	get lastSeq(): number { return this.#seq; }
	get alive(): boolean { return this.#alive; }
	get idleMs(): number { return Date.now() - this.#lastActivity; }
	get busy(): boolean { return this.#view?.streaming ?? false; }
	#view?: ViewState;

	start(): Promise<void> {
		return this.#starting ??= this.#start();
	}
	async #start(): Promise<void> {
		const opts = this.#opts;
		try {
		const pendingCalls = new Map<string, AuditEntry>();
		const resolvedCalls = new Set<string>();
		const alreadyFlagged = new Set<string>();
		for await (const entry of AuditLog.replay(opts.audit.path)) if (entry.sessionId === this.sessionId) {
			this.#audit.push({ seq: entry.seq, at: entry.at, kind: entry.kind, summary: entry.summary, verdict: entry.verdict, actor: entry.actor, approver: entry.approver });
			if (this.#audit.length > 100) this.#audit.shift();
			if (!entry.callId) continue;
			if (entry.kind === "tool.call") pendingCalls.set(entry.callId, entry);
			else if (entry.kind === "tool.result" || entry.kind === "approval.request" || entry.kind === "approval.decision") resolvedCalls.add(entry.callId);
			else if (entry.kind === "policy.verdict" && entry.verdict === "deny") resolvedCalls.add(entry.callId);
			else if (entry.kind === "error" && entry.summary.includes("工具结果未知")) alreadyFlagged.add(entry.callId);
		}
		opts.audit.append({ kind: "session.start", sessionId: this.sessionId, actor: opts.actor, repo: opts.repo, team: opts.team, summary: "会话开始" });
		// S3c：崩溃残留的「执行中 unsafe 工具」→ outcome_unknown，对会话成员可见 + 审计留痕。
		// durable 对非 replay:"safe" 工具崩溃后不重跑（恢复时给模型 interrupted 错误结果），
		// 这里只补可见性：tool.call 有而 tool.result 无，且该 callId 无审批/拒绝记录（被拦或
		// 待审批者从未执行）；重复重启不重标。git push 类附「先核对远端 ref」固定提示。
		for (const [callId, call] of pendingCalls) {
			if (resolvedCalls.has(callId) || alreadyFlagged.has(callId)) continue;
			const target = (call.command ?? call.path ?? call.tool ?? "未知工具").slice(0, 80);
			const hint = typeof call.command === "string" && call.command.includes("git push")
				? "push 类：先核对远端 ref，不要直接再推。"
				: "原执行进程可能仍在运行（本层无从判断，不得声称已终止），需人工核对工作区 diff 与残留进程。";
			const summary = `工具结果未知（崩溃打断，不自动重放；阶段=执行中）：callId=${callId} ${target} ${hint}`;
			const actor = call.actor ?? opts.actor;
			try {
				const flagged = opts.audit.append({ kind: "error", sessionId: this.sessionId, actor, callId, argsHash: call.argsHash, summary, verdict: "deny" });
				this.#emit({ type: "audit.entry", entry: { seq: flagged.seq, at: flagged.at, kind: flagged.kind, summary: flagged.summary, verdict: flagged.verdict, actor: flagged.actor } });
			} catch {
				// 审计写入失败时可见性不缺席（seq=0 标识本条仅为会话内视图，未落链）
				this.#emit({ type: "audit.entry", entry: { seq: 0, at: new Date().toISOString(), kind: "error", summary, verdict: "deny", actor } });
			}
		}
			const home = opts.sandboxHome ?? join(opts.workspace, "..", ".homes", opts.sessionId);
			mkdirSync(home, { recursive: true });
			rmSync(join(home, ".pi"), { recursive: true, force: true });
			if (opts.wiring) writeSandboxConfig(home, opts.wiring);
			const ctx = {
				sessionId: opts.sessionId, workspace: opts.workspace, home, extensionPath: "", policyFile: opts.policyFile,
				env: { PERIMETER_REPO: opts.repo, PERIMETER_TEAM: opts.team },
				// 透传给后端：非空表示启动后还有一次容器内 clone，受保护挂载必须让位（git clone 需空目录）
				repoUrl: opts.repoUrl,
			};
			if (this.#backend.kind !== "kubectl") await this.#backend.prepare?.(ctx);
			// S2 gaps 收口：docker/local 会话的 git 工作区创建在执行环境启动**之前**于宿主侧完成。
			// 容器挂载面只能在启动时附加，而容器内 clone/init 必须写 .git/config —— 顺序反过来
			// 两者必然互斥，这正是「clone/init 流形下 .git/config、.git/hooks 裸奔」残余的根源。
			// 先创建后启动，launch 派生挂载时 .git 已就位（与预置仓库流形同一条挂载路径）。
			// kubectl 流形：clone 由 repo-clone init 在受信任 init 阶段完成（W13-r1）——
			// Pod Ready 即全部 init exit 0，agent 容器带着只读 subPath 挂载启动，
			// 保护路径不再因 clone 让位（W13 round-1 审查的 P1 修复）。
			if (this.#backend.kind !== "kubectl" && !existsSync(join(opts.workspace, ".git"))) {
				if (opts.repoUrl) await this.#cloneOnHost(home);
				else await this.#initOnHost(home);
			}
			if (!this.#alive) return;
			
			if (this.#backend.kind !== "local" && !this.#backend.environment) throw new Error("远程后端缺少执行环境，拒绝回退宿主机");
			this.#env = await (this.#backend.environment?.(ctx) ?? new LocalBackend().environment(ctx));
			if (!this.#alive) { await this.#env.close(); return; }
			if (opts.repoUrl && this.#backend.kind === "kubectl") {
				// W13-r2：clone 结果审计只基于**后端返回的已验证结果**（repo-clone init exit 0，
				// EnvironmentHandle.cloneVerified），不再按 backend.kind 推断：标记缺失 = 没有
				// 可核对的成功证据（如外部预建 Pod 流形），fail-closed 拒绝会话启动，不做成功审计。
				if (this.#env?.cloneVerified !== true) {
					throw new Error("clone 结果未经后端验证（缺 repo-clone init 退出 0 的证据），拒绝写成功审计（固定类别 fail-closed）");
				}
				// W16：exit 0 可能来自「复用既有工作区」—— 审计口径三态如实区分（W16-r2）：
				// true = 复用（init terminationMessage=reused，未重新 clone）；false = 真实 clone
				//（=cloned）；undefined = 结果不可确认 —— **不得写「clone 完成」**（e2e 以
				// `grep -c 'repo.clone.*clone 完成'` 计数不变断言未重新 clone）。
				const reused = this.#env?.workspaceReused;
				const cloneSummary = reused === true
					? "工作区复用（repo-clone init terminationMessage=reused，未重新 clone）"
					: reused === false
						? "clone 完成（repo-clone init terminationMessage=cloned，Pod Ready=init exit 0）"
						: "repo-clone init exit 0，但 clone/复用结果不可确认（无 terminationMessage），不记 clone（固定口径）";
				this.#opts.audit.append({ kind: "repo.clone", sessionId: this.sessionId, actor: this.#opts.actor, summary: cloneSummary });
			}
			let model = opts.model;
			if (!model && opts.wiring?.modelGatewayUrl) {
				let baseUrl = opts.wiring.modelGatewayUrl;
				try {
					const u = new URL(baseUrl);
					if (u.hostname.toLowerCase() === "host.docker.internal") {
						u.hostname = "127.0.0.1";
						baseUrl = u.href;
					}
				} catch {}
				model = { baseUrl, token: opts.wiring.proxyToken, model: opts.wiring.model ?? "default" };
			}

			if (!model || !model.token || !model.baseUrl || !model.model) throw new Error("缺少可信网关模型配置");
			// S4c：scoped 模式 —— 归属三元组只取服务端会话归属（owner/team/sessionId），
			// 不取客户端输入；每次模型调用重签。启动期先校验可签发性：坏归属字段在会话
			// 启动就 fail-closed（固定类别），不拖到第一次模型调用才在 resolve 里炸。
			// 未配置 modelScopedKey 时完全不走这支，行为不变。
			if (opts.modelScopedKey) {
				for (const [name, value] of [["tenant", opts.actor], ["team", opts.team], ["sessionId", opts.sessionId]] as const) {
					if (!isSafeScopedIdentityValue(value)) throw new Error(`modelScopedKey 归属字段非法（${name}，固定类别），拒绝会话启动`);
				}
				const scopedKey = opts.modelScopedKey;
				model = {
					...model,
					tokenProvider: () => mintScopedToken(scopedKey, { tenant: opts.actor, team: opts.team, sessionId: opts.sessionId, ttlMs: MODEL_SCOPED_TOKEN_TTL_MS }),
				};
			}
			this.#host = await HarnessHost.open({ sessionId: opts.sessionId, file: join(opts.stateDirectory ?? join(opts.workspace, "..", ".state", opts.sessionId), "session.sqlite"),
				workspace: opts.workspace, repo: opts.repo, team: opts.team, actor: opts.actor, policyFile: opts.policyFile, audit: opts.audit, model,
				env: this.#env.env, guardEnv: this.#env.guardEnv, approvalTimeoutMs: opts.approvalTimeoutMs, emit: (event) => this.#emit(event),
				getContext: () => this.getApprovalContext(),
				getPrincipal: opts.getPrincipal,
				isProduction: opts.isProduction,
			});
			if (!this.#alive) { await this.#host.close(); return; }
			this.#stream = await this.#host.watch();
			this.#view = reduce(initialState(), { type: "session.snapshot", view: this.#stream.snapshot });
			this.#stream.start(async (events) => {
				for (const event of events) this.#emit(event);
			});
			this.#emit({ type: "session.ready", sessionId: opts.sessionId, workspace: opts.workspace, model: model.model });
			this.#emit({ type: "session.snapshot", view: this.snapshot() });
			this.#opts.audit.append({ kind: "session.start", sessionId: this.sessionId, actor: opts.actor, repo: opts.repo, team: opts.team, summary: "会话就绪，策略扩展已确认" });
			for (const item of this.#queued.splice(0)) {
				if (this.#opts.isAuthorized && !this.#opts.isAuthorized(item.actor)) continue;
				this.handle(item.cmd, item.actor);
			}
		} catch (error) {
			try { opts.audit.append({ kind: "error", sessionId: this.sessionId, actor: opts.actor, summary: `会话启动失败：${String(error)}` }); } catch {}
			this.#emit({ type: "error", code: "agent_error", message: `会话启动失败：${String(error)}` });
			this.#alive = false;
			await this.#cleanup("会话启动失败");
		}
	}

	#aclVersion: number;
	setAclVersion(v: number): void {
		// R51 H4：同值重设（attach 重建）不可误撤刚签 grant；只有真实 bump 才触发撤销
		if (v === this.#aclVersion) return;
		this.#aclVersion = v;
		try {
			this.#opts.onAclChanged?.(v);
		} catch {
			// R51 H3：撤销失败不静默——固定类别审计可见，fail-closed（旧 grant 若未被撤销，
			// 签发方在登记侧 aclVersion 未变仍会拒：onAclChanged 抛错时登记未更新）
			try { this.#opts.audit.append({ kind: "error", sessionId: this.sessionId, actor: this.#opts.actor, summary: "git grant acl 变更回调失败（撤销未完成，固定类别）" }); } catch { /* 审计也失败：保留异常可见 */ }
		}
	}
	getAclVersion(): number { return this.#aclVersion; }

	/**
	 * 工作区未提交内容指纹（dirty snapshot）：`git diff HEAD --binary` 输出 + 未跟踪且未忽略
	 * 文件的路径与 blob hash（排序）合并后 SHA-256。与 HEAD 同一执行通道计算；diff/hash-object
	 * 输出只参与摘要，不进模型/事件/审计（deny_reads 文件内容不出沙箱，只出 hash）。
	 * 每次 exec 带预算（path-guard.ts 同规：秒级 timeout），超时/失败统一走零值占位失败路径，
	 * 与 gitRevision/policyHash 零值同语义：demo 兼容，生产 fail-closed。stdout 只收不混 stderr
	 * （exit 0 下的诊断噪声混入会破坏确定性 hash）。
	 */
	async #dirtyFingerprint(): Promise<string> {
		if (!this.#env?.env) return "0".repeat(64);
		const run = async (args: string[]): Promise<{ ok: boolean; out: string }> => {
			let stdout = "";
			const res = await this.#env!.env.exec(args, {
				timeout: Math.max(1, Math.ceil(DIRTY_FINGERPRINT_TIMEOUT_MS / 1000)),
				onOutput: (text, _ctx, info) => { if (info.stream !== "stdout") return; stdout += text; },
			}, BACKGROUND_CONTEXT);
			return { ok: res.ok && res.value.exitCode === 0, out: stdout };
		};
		try {
			const diff = await run(["git", "diff", "HEAD", "--binary"]);
			if (!diff.ok) return "0".repeat(64);
			const others = await run(["git", "ls-files", "--others", "--exclude-standard", "-z"]);
			if (!others.ok) return "0".repeat(64);
			// 未跟踪文件单次 hash-object 覆盖全部路径（argv 直传，路径↔hash 按输入序配对，指纹语义
			// 不变），收敛审批热路径 exec 次数；路径数超出系统 argv 上限时该次失败 → 零值占位，
			// 不静默降级为部分指纹。
			const paths = others.out.split("\0").filter(Boolean);
			const entries: string[] = [];
			if (paths.length > 0) {
				const blobs = await run(["git", "hash-object", "--", ...paths]);
				if (!blobs.ok) return "0".repeat(64);
				const lines = blobs.out.split("\n").filter(Boolean);
				if (lines.length !== paths.length) return "0".repeat(64);
				for (const [i, path] of paths.entries()) entries.push(`${path}\0${lines[i]!.trim()}`);
			}
			entries.sort();
			return createHash("sha256").update(`${diff.out}\0${entries.join("\0")}`, "utf8").digest("hex");
		} catch {
			return "0".repeat(64);
		}
	}

	async getApprovalContext(): Promise<ApprovalContext> {
		const policyContent = existsSync(this.#opts.policyFile) ? readFileSync(this.#opts.policyFile, "utf8") : "";
		const policyHash = contentHash(policyContent);
		let gitRevision = "0".repeat(40);
		let reliable = false;
		if (this.#env?.env) {
			try {
				let stdout = "";
				const res = await this.#env.env.exec(["git", "rev-parse", "HEAD"], {
					onOutput: (text) => { stdout += text; },
				}, BACKGROUND_CONTEXT);
				if (res.ok && res.value.exitCode === 0) {
					const rev = stdout.trim();
					if (rev && /^[a-f0-9]{40}$/.test(rev) && rev !== "0".repeat(40)) {
						gitRevision = rev;
						reliable = true;
					}
				}
			} catch {}
		}
		const isProd = this.#opts.isProduction ?? false;
		if (isProd && (!reliable || !this.#opts.repo)) {
			reliable = false;
		}
		const dirtyHash = await this.#dirtyFingerprint();
		return {
			sessionIdentity: this.sessionId,
			tenantIdentity: this.#opts.team,
			repoIdentity: this.#opts.repo,
			gitRevision,
			dirtyHash,
			policyHash,
			aclVersion: this.#aclVersion,
			reliable,
			isProduction: isProd,
		};
	}

	async expirePending(actor?: string): Promise<void> {
		if (this.#host) {
			if (actor) await this.#host.approvals.expirePendingForActor(actor);
			else await this.#host.approvals.expirePending();
		}
	}

	/** 宿主侧克隆（docker/local）：env 与凭据边界与容器内同一套 —— 只给 PATH/HOME
	 *（沙箱 HOME 的 .gitconfig 承载 insteadOf 重写与 grant，与容器内 git 同源），
	 * GIT_CONFIG_NOSYSTEM 隔离宿主机系统配置；GIT_TERMINAL_PROMPT=0 防交互挂起。
	 * 失败只清 .git（与容器内流形同语义，不碰平台可能预置的其它内容）并抛错由
	 * 会话启动失败路径收尾；stderr 可能含带凭据的重写 URL，不进错误/审计。 */
	async #cloneOnHost(home: string): Promise<void> {
		if (!this.#opts.wiring?.gitProxyUrl) throw new Error("配置 repoUrl 必须有 git 代理");
		const code = await runHostGit(["clone", "-q", "--", this.#opts.repoUrl!, "."], home, this.#opts.workspace, this.#opts.cloneTimeoutMs ?? 30_000);
		if (code !== 0) { rmSync(join(this.#opts.workspace, ".git"), { recursive: true, force: true }); throw new Error("clone 失败"); }
		this.#opts.audit.append({ kind: "repo.clone", sessionId: this.sessionId, actor: this.#opts.actor, summary: "clone 完成（宿主侧，先于执行环境启动）" });
	}

	/**
	 * 宿主侧初始化空仓库（无 repoUrl 流形）：让 .git/config 与 .git/hooks 在 launch 前
	 * 就位并被 RO 挂载。GIT_TEMPLATE_DIR 指向一次性空目录（与容器内 GIT_TEMPLATE_DIR
	 * 语义一致：hooks 无模板可拷，也不受宿主机 init.templateDir 影响）；-b main 固定
	 * 分支名，不依赖宿主机 init.defaultBranch。
	 */
	async #initOnHost(home: string): Promise<void> {
		const template = mkdtempSync(join(tmpdir(), "perimeter-git-tpl-"));
		try {
			const code = await runHostGit(["init", "-q", "-b", "main"], home, this.#opts.workspace, 15_000, template);
			// 失败清残留 .git（与 #cloneOnHost 对称）：半途 .git 留在原地，durable 重启时
			// existsSync(.git) 判真跳过 init，残缺仓库被 stub 补齐 RO 挂载后带病启动。
			if (code !== 0) { rmSync(join(this.#opts.workspace, ".git"), { recursive: true, force: true }); throw new Error("工作区初始化失败"); }
		} finally {
			rmSync(template, { recursive: true, force: true });
		}
	}

	snapshot(): SessionView {
		if (!this.#host) {
			const empty: SessionView = this.#view ?? { sessionId: this.sessionId, model: null, streaming: false, messages: [], tools: [], inbox: [], approvals: [], participants: [],
				usage: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0, cost: 0, cacheHitRate: null }, audit: [], role: "owner" };
			return { ...empty, approvals: [...empty.approvals, ...(this.#opts.pushApprovals?.listPending() ?? [])] };
		}
		// 只快照已发布的状态，避免 durable commit 领先事件回调而重放旧 delta。
		const { errors: _errors, phase: _phase, ...view } = this.#view!;
		// W22：push 审批待决条目并入同一 approvals 视图（前端零改动，同形渲染）
		return { ...view, approvals: [...view.approvals, ...(this.#opts.pushApprovals?.listPending() ?? [])], audit: [...this.#audit] };
	}

	// ── S5a/S5b/S5c：有界快照、历史分页与工具分页（handoff §3.2：初始 tail 200 项且 ≤1MiB，
	// 超限返回分页游标；S5b：tools 数组同一出口裁剪、单项展示字段 ≤64KiB；S5c：被裁旧工具经
	// tools.page+t2 游标回看，合计字节预算构造期校验）──

	/** 单个展示字段按 UTF-8 码点边界确定性截断（≤limit 字节）。未超限原样返回；
	 * originalBytes 是未裁前字节长度（已含在返回值里，调用方按需取用） */
	#clipField(s: string, limit: number): { text: string; originalBytes: number; clipped: boolean } {
		const bytes = Buffer.byteLength(s, "utf8");
		if (bytes <= limit) return { text: s, originalBytes: bytes, clipped: false };
		const buf = Buffer.from(s, "utf8");
		let end = limit;
		while (end > 0 && (buf[end]! & 0xc0) === 0x80) end--;
		return { text: buf.subarray(0, end).toString("utf8"), originalBytes: bytes, clipped: true };
	}

	/** 单条超大消息按确定性规则裁剪（每字段 ≤HISTORY_MAX_ITEM_BYTES），
	 * 带 truncated 标记与原始字节长度 —— 不让单项撑爆 tail 预算与帧上限 */
	#clipMessage(message: MessageView): MessageView {
		const text = this.#clipField(message.text, HISTORY_MAX_ITEM_BYTES);
		const thinking = this.#clipField(message.thinking, HISTORY_MAX_ITEM_BYTES);
		if (!text.clipped && !thinking.clipped) return message;
		return { ...message, text: text.text, thinking: thinking.text,
			truncated: true, originalBytes: text.originalBytes + thinking.originalBytes };
	}

	/** S5b：单个工具展示视图裁剪：output/command/path 各 ≤HISTORY_MAX_ITEM_BYTES，任一超限
	 * 带 truncated/originalBytes（原始字节=各展示字段未裁前之和，与 MessageView 同口径）。
	 * 只裁出口：服务端权威状态与模型上下文不变 */
	#clipTool(tool: ToolView): ToolView {
		const output = this.#clipField(tool.output, HISTORY_MAX_ITEM_BYTES);
		const command = tool.action.command !== undefined ? this.#clipField(tool.action.command, HISTORY_MAX_ITEM_BYTES) : undefined;
		const path = tool.action.path !== undefined ? this.#clipField(tool.action.path, HISTORY_MAX_ITEM_BYTES) : undefined;
		if (!output.clipped && !command?.clipped && !path?.clipped) return tool;
		return { ...tool, output: output.text,
			action: { ...tool.action, ...(command?.clipped ? { command: command.text } : {}), ...(path?.clipped ? { path: path.text } : {}) },
			truncated: true, originalBytes: output.originalBytes + (command?.originalBytes ?? 0) + (path?.originalBytes ?? 0) };
	}

	/** 从数组尾部向前收集：条数与序列化字节双上限（取更严）；最新一项始终保留，
	 * 否则配小上限时空会话没有可渲染内容。返回的 oldestIncluded 是首项在原数组中的下标 */
	#boundedTail(messages: MessageView[], maxItems: number, maxBytes: number): { items: MessageView[]; oldestIncluded: number } {
		const clipped = messages.map((message) => this.#clipMessage(message));
		let start = messages.length;
		let count = 0;
		let bytes = 0;
		for (let i = messages.length - 1; i >= 0; i--) {
			const size = Buffer.byteLength(JSON.stringify(clipped[i]), "utf8");
			if (count > 0 && (count + 1 > maxItems || bytes + size > maxBytes)) break;
			count++;
			bytes += size;
			start = i;
		}
		return { items: clipped.slice(start), oldestIncluded: start };
	}

	/** S5b：tools 数组同一出口裁剪（尾部=最新；进行中的工具以 MAX_SAFE_INTEGER order 排在
	 * 末位，最新一项恒保留，常态下整体随尾页保留）。返回 oldestIncluded 是首项在原数组
	 * 中的下标，供快照元信息 */
	#boundedTools(tools: ToolView[]): { items: ToolView[]; oldestIncluded: number } {
		const clipped = tools.map((tool) => this.#clipTool(tool));
		let start = tools.length;
		let count = 0;
		let bytes = 0;
		for (let i = tools.length - 1; i >= 0; i--) {
			const size = Buffer.byteLength(JSON.stringify(clipped[i]), "utf8");
			if (count > 0 && (count + 1 > this.#toolsItems || bytes + size > this.#toolsBytes)) break;
			count++;
			bytes += size;
			start = i;
		}
		return { items: clipped.slice(start), oldestIncluded: start };
	}

	/** 对外快照视图：内部 #view 保持全量（权威历史留在服务端），只有出口被裁成有界尾页并附
	 * 历史与 tools 元信息。注入形快照（测试/容错）允许缺 messages/tools，按空数组处理 */
	#outboundView(view: SessionView): SessionView {
		const messages = view.messages ?? [];
		const { items, oldestIncluded } = this.#boundedTail(messages, this.#tailItems, this.#tailBytes);
		const tools = this.#boundedTools(view.tools ?? []);
		return { ...view, messages: items, tools: tools.items,
			history: { total: messages.length, oldestIncluded, cursor: oldestIncluded > 0 ? this.#mintCursor(oldestIncluded) : null },
			toolsHistory: { total: (view.tools ?? []).length, oldestIncluded: tools.oldestIncluded,
				// S5c：被裁掉的旧工具可经 tools.page 回看；cursor 与 history 游标同构但按种类区分（t2）
				cursor: tools.oldestIncluded > 0 ? this.#mintToolsCursor(tools.oldestIncluded) : null } };
	}

	/** S5a2：游标 v2 —— 语义是「messages[idx] 之前的全部条目」，签名与锚点绑定：anchor
	 * 取 messages[idx-1].id（被游标覆盖范围的最新一条；idx ≥ 1 时必存在，且不会是生成中的
	 * "live" —— live 恒在数组末尾、只会被包含在尾页内）。常态追加不动该位置；pi-durable
	 * 压缩会 splice 前缀并前置摘要，重构后锚失配 → 验证固定失效。anchor 随游标携带
	 * （本就是客户端可见的 MessageView.id，无新增泄漏），验证时与当前数组核对 */
	#mintCursor(idx: number): string {
		const anchor = this.#view?.messages[idx - 1]?.id ?? "";
		const sig = createHmac("sha256", this.#historyCursorKey).update(`${this.sessionId}\u0000history\u0000${idx}\u0000${anchor}`).digest("hex").slice(0, 32);
		return `v2.${idx}.${anchor}.${sig}`;
	}

	/** S5a2：invalid=形状/签名不通过（伪造/篡改/跨会话）。签名只证「游标出自本会话且未被
	 * 改」；「指向的结构是否还在」（锚点与当前权威数组是否一致）由 #historyPage 核对，
	 * 失配属 stale → 也固定类别、不返回任何数据 */
	#verifyCursor(cursor: string): { state: "ok"; idx: number; anchor: string } | { state: "invalid" } {
		const match = /^v2\.(\d{1,12})\.([A-Za-z0-9_-]{1,64})\.([0-9a-f]{32})$/.exec(cursor);
		if (!match) return { state: "invalid" };
		const idx = Number(match[1]);
		const anchor = match[2]!;
		const expected = createHmac("sha256", this.#historyCursorKey).update(`${this.sessionId}\u0000history\u0000${idx}\u0000${anchor}`).digest("hex").slice(0, 32);
		const got = Buffer.from(match[3]!, "hex");
		const want = Buffer.from(expected, "hex");
		if (got.length !== want.length || !timingSafeEqual(got, want)) return { state: "invalid" };
		return { state: "ok", idx, anchor };
	}

	/** S5c：tools 游标 —— 与 history 游标同一密钥、同一构造（idx+锚），但 HMAC 域分隔为
	 * "tools" 且格式前缀 t2：跨种类游标在形状层（parseCommand 的 v2/t2 互斥）就被拒，
	 * 绕过形状校验也要过域分隔验签这一关。锚取 tools[idx-1].callId（被游标覆盖范围的
	 * 最新一个工具）。常态（尾页容量 ≥ 并发进行中工具数）下：已完结工具 order 单调递增、
	 * 前缀只增不移，进行中工具以 MAX_SAFE_INTEGER order 恒排尾部、只随尾页下发，锚不
	 * 漂移。但这非不变量 —— 尾页容量不足（如 maxItems=1 或字节预算 < 单项）时进行中
	 * 工具可被裁出尾页并成为锚；并行完结（更早 live 工具先完结插入前缀末端）可能使
	 * 锚后移失配（锚工具自身先完结则恰落回原位、游标仍有效）。任何失配由锚点核对
	 * 检出、固定 stale 要求重新接入，无静默错位；durable 压缩等前缀重构同一语义 */
	#mintToolsCursor(idx: number): string {
		const anchor = this.#view?.tools[idx - 1]?.callId ?? "";
		const sig = createHmac("sha256", this.#historyCursorKey).update(`${this.sessionId}\u0000tools\u0000${idx}\u0000${anchor}`).digest("hex").slice(0, 32);
		return `t2.${idx}.${anchor}.${sig}`;
	}

	/** S5c：invalid=形状/签名不通过（伪造/篡改/跨会话/跨种类）。锚点是否仍指向同一结构
	 * 由 #toolsPage 核对，失配属 stale → 固定失效、不返回任何数据 */
	#verifyToolsCursor(cursor: string): { state: "ok"; idx: number; anchor: string } | { state: "invalid" } {
		const match = /^t2\.(\d{1,12})\.([A-Za-z0-9_-]{1,64})\.([0-9a-f]{32})$/.exec(cursor);
		if (!match) return { state: "invalid" };
		const idx = Number(match[1]);
		const anchor = match[2]!;
		const expected = createHmac("sha256", this.#historyCursorKey).update(`${this.sessionId}\u0000tools\u0000${idx}\u0000${anchor}`).digest("hex").slice(0, 32);
		const got = Buffer.from(match[3]!, "hex");
		const want = Buffer.from(expected, "hex");
		if (got.length !== want.length || !timingSafeEqual(got, want)) return { state: "invalid" };
		return { state: "ok", idx, anchor };
	}

	handle(cmd: ClientCommand, actor = this.#opts.actor, _from?: unknown): void {
		this.#lastActivity = Date.now();
		if (!cmd || typeof cmd !== "object" || !["prompt", "steer", "approve", "abort", "history.page", "tools.page"].includes(cmd.type)) {
			this.#emit({ type: "error", code: "command_failed", message: "非法命令" }); return;
		}
		const role = this.#opts.getRole?.(actor);
		if ((cmd.type === "prompt" || cmd.type === "steer" || cmd.type === "abort") && role && role !== "owner" && role !== "editor") {
			this.#emit({ type: "error", code: "command_failed", message: "无权执行命令：只有 owner 与 editor 可发起任务或中止" }); return;
		}
		if (cmd.type === "approve" && role && role !== "approver") {
			this.#emit({ type: "error", code: "command_failed", message: "无权审批：只有 approver 角色可审批" }); return;
		}
		if ((cmd.type === "prompt" || cmd.type === "steer") && (typeof cmd.text !== "string" || !cmd.text.trim()
			|| typeof cmd.requestId !== "string" || !cmd.requestId || cmd.requestId.length > 256)) {
			this.#emit({ type: "error", code: "command_failed", message: "消息与 requestId 必须有效" }); return;
		}
		if (!this.#alive) { this.#emit({ type: "error", code: "agent_error", message: "会话已关闭，请重新接入" }); return; }
		if (this.#opts.isAuthorized && !this.#opts.isAuthorized(actor)) {
			this.#emit({ type: "error", code: "command_failed", message: "资源权限已撤销" }); return;
		}
		if (cmd.type === "history.page" || cmd.type === "tools.page") {
			// S5a/S5c：只读分页（历史/被裁旧工具）—— 任何成员角色（含 viewer）可读；不进队列
			//（排队语义只对写命令有意义），未就绪固定拒绝；错误只定向回发起连接（与分页应答
			// 同一通道，不广播）。授权与 sessionId 核对在网关分支已过，这里只做游标语义
			if (!this.#host) { this.#opts.send({ type: "error", code: "command_failed", message: "会话尚未就绪（固定类别）" }, ++this.#seq, _from); return; }
			if (cmd.type === "history.page") {
				void this.#historyPage(cmd, _from).catch((error: unknown) => {
					// 已知的固定类别拒绝（游标无效/会话不匹配）保留原文；未知异常不透传内部细节
					const known = error instanceof Error && error.message.includes("固定类别");
					this.#opts.send({ type: "error", code: "command_failed",
						message: known ? (error as Error).message : "历史分页失败（固定类别）" }, ++this.#seq, _from);
				});
			} else {
				void this.#toolsPage(cmd, _from).catch((error: unknown) => {
					// 同上：固定类别保留原文；未知异常统一「工具分页失败」
					const known = error instanceof Error && error.message.includes("固定类别");
					this.#opts.send({ type: "error", code: "command_failed",
						message: known ? (error as Error).message : "工具分页失败（固定类别）" }, ++this.#seq, _from);
				});
			}
			return;
		}
		if (!this.#host) {
			if (cmd.type === "abort") this.#queued.length = 0;
			else if (this.#queued.length < 32) this.#queued.push({ cmd, actor });
			else this.#emit({ type: "error", code: "command_failed", message: "排队消息过多" });
			return;
		}
		void this.#command(cmd, actor).catch((error) => this.#emit({ type: "error", code: "command_failed", message: String(error) }));
	}
	async #command(cmd: ClientCommand, actor: string): Promise<void> {
		if (this.#opts.isAuthorized && !this.#opts.isAuthorized(actor)) throw new Error("资源权限已撤销");
		const role = this.#opts.getRole?.(actor);
		if (cmd.type === "abort") {
			if (role && role !== "owner" && role !== "editor") throw new Error("无权执行命令");
			await this.#host!.abort();
		} else if (cmd.type === "approve") {
			if (typeof cmd.approvalId !== "string" || !["allow", "deny"].includes(cmd.decision)) throw new Error("非法审批命令");
			if (role && role !== "approver") throw new Error(`无权审批：角色 ${role} 禁止审批`);
			if (this.#opts.pushApprovals?.has(cmd.approvalId)) {
				// W22：push 审批记录（registry 域，非工具审批 doc）；同一 approver 角色门已在上验，
				// 防自批/过期/策略与 ACL 失效在 registry 内复算（同 approvals.ts 语义）
				await this.#opts.pushApprovals.decide(cmd.approvalId, cmd.decision, actor, {
					approverPrincipal: this.#opts.getPrincipal?.(actor),
					approverRole: role,
					isAuthorized: this.#opts.isAuthorized,
				});
			} else {
				await this.#host!.approvals.decide(cmd.approvalId, cmd.decision, actor, {
					isAuthorized: this.#opts.isAuthorized,
					approverPrincipal: this.#opts.getPrincipal?.(actor),
					approverRole: role,
					getContext: () => this.getApprovalContext(),
					isProduction: this.#opts.isProduction,
				});
			}
		} else if (cmd.type === "prompt" || cmd.type === "steer") {
			if (role && role !== "owner" && role !== "editor") throw new Error(`无权执行命令：角色 ${role} 禁止发起任务`);
			// S3c：审计不可用 → 拒绝新任务（固定类别，不透传底层 IO 错误）；abort/approve 不做此门
			try { this.#opts.audit.checkWritable(); } catch { throw new Error("审计不可用，拒绝新任务（固定类别）"); }
			// S3b 消息幂等：同 actor 同 requestId 不同内容 → 固定类别拒绝；同键同内容重复 →
			// 不再提交，不重复模型生成。账本在 durable 提交前落盘（先记账再副作用），跨重启有效；
			// durable 侧 scopedId 幂等仍是第二道（见 durable-runtime 测试）。
			this.#checkPromptIdempotency(actor, cmd.requestId, contentHash(cmd.text));
			await this.#host!.submit(cmd.text, cmd.requestId, cmd.type === "steer" ? "steer" : "followUp", actor);
		}
	}
	/** S3b：prompt 幂等账本（stateDirectory 下 0600）。损坏即 fail-closed 拒绝新任务，不静默重建 */
	#loadPromptLedger(): Map<string, string> {
		if (this.#promptLedger) return this.#promptLedger;
		if (!existsSync(this.#ledgerFile)) {
			this.#promptLedger = new Map();
			return this.#promptLedger;
		}
		let parsed: unknown;
		try {
			parsed = JSON.parse(readFileSync(this.#ledgerFile, "utf8"));
		} catch {
			throw new Error("prompt 幂等账本损坏，拒绝新任务（固定类别）");
		}
		if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) throw new Error("prompt 幂等账本损坏，拒绝新任务（固定类别）");
		const map = new Map<string, string>();
		for (const [key, value] of Object.entries(parsed as Record<string, unknown>)) {
			if (typeof value !== "string") throw new Error("prompt 幂等账本损坏，拒绝新任务（固定类别）");
			map.set(key, value);
		}
		this.#promptLedger = map;
		return map;
	}

	/** 先记账再提交：同键异内容拒绝、同键同内容不重复提交。账本写入失败回滚内存并拒绝（不留无账本的提交） */
	#checkPromptIdempotency(actor: string, requestId: string, hash: string): void {
		const ledger = this.#loadPromptLedger();
		const key = `${actor}\u0000${requestId}`;
		const prev = ledger.get(key);
		if (prev !== undefined) {
			if (prev !== hash) throw new Error("requestId 已用于不同内容，拒绝重复使用（固定类别）");
			throw new Error("重复请求：同 requestId 同内容已受理，不重复生成（固定类别）");
		}
		// S3c：条目上限——超限拒新不淘汰（淘汰会让同键重复生成变成无提示窗口）
		const configured = this.#opts.promptLedgerMaxEntries;
		const max = configured !== undefined && Number.isSafeInteger(configured) && configured > 0 ? configured : DEFAULT_PROMPT_LEDGER_MAX_ENTRIES;
		if (ledger.size >= max) throw new Error(`prompt 幂等账本已满（上限 ${max} 条），拒绝新任务（固定类别；不淘汰旧键，需运维归档轮替）`);
		ledger.set(key, hash);
		const tmp = `${this.#ledgerFile}.${process.pid}.${randomUUID()}.tmp`;
		try {
			mkdirSync(dirname(this.#ledgerFile), { recursive: true });
			writeFileSync(tmp, JSON.stringify(Object.fromEntries(ledger)), { mode: 0o600 });
			renameSync(tmp, this.#ledgerFile);
			try { chmodSync(this.#ledgerFile, 0o600); } catch { /* 刚以 0600 写入；chmod 兜底失败不影响语义 */ }
		} catch {
			ledger.delete(key);
			try { unlinkSync(tmp); } catch { /* 未写出或已清理 */ }
			throw new Error("prompt 幂等账本写入失败，拒绝新任务（固定类别）");
		}
	}

	/** S5a/S5a2：向更早方向翻一页。游标 HMAC 绑定 sessionId+idx+锚消息 id（timing-safe）。
	 * idx 边界在「常态追加」下稳定：新消息只追加、既有条目只原地更新（message.end 原地
	 * 换 id），分页期间的新消息不会造成重复或跳项；但追加-only 不是不变量 —— pi-durable
	 * 压缩会 splice 权威前缀并前置摘要（vendor view.js:132-138），重构由锚点核对检出，
	 * 旧游标固定类别失效（不静默错位）。页条数/字节上限与初始 tail 同尺 */
	async #historyPage(cmd: Extract<ClientCommand, { type: "history.page" }>, from?: unknown): Promise<void> {
		if (cmd.sessionId !== this.sessionId) throw new Error("会话不匹配（固定类别）");
		const messages = this.#view?.messages ?? [];
		const total = messages.length;
		const verified = this.#verifyCursor(cmd.cursor);
		if (verified.state === "invalid") throw new Error("游标无效（固定类别）");
		// 锚点核对：当前数组 idx-1 位置的 id 必须与签发时一致，且 idx 不越界 —— 不一致
		// 说明权威数组已被重构（如 durable 压缩 splice 前缀），旧游标指向的内容不可再定位
		if (verified.idx > total || (messages[verified.idx - 1]?.id ?? "") !== verified.anchor) {
			throw new Error("游标已失效，请重新接入（固定类别）");
		}
		const idx = verified.idx;
		const limit = Math.min(cmd.limit ?? this.#tailItems, this.#tailItems, HISTORY_MAX_PAGE_ITEMS);
		// 从 idx-1 向更早收集，条数/字节双上限，至少一项（idx>0 时），保证客户端总能前进
		const items: MessageView[] = [];
		let start = idx;
		let bytes = 0;
		for (let i = idx - 1; i >= 0; i--) {
			const item = this.#clipMessage(messages[i]!);
			const size = Buffer.byteLength(JSON.stringify(item), "utf8");
			if (items.length > 0 && (items.length + 1 > limit || bytes + size > this.#tailBytes)) break;
			items.unshift(item);
			bytes += size;
			start = i;
		}
		// 定向应答（只发回发起连接，不广播）：历史对各成员相同，但没必要让所有端都收一份
		this.#opts.send({ type: "history.page", items, total, oldestIncluded: start,
			cursor: start > 0 ? this.#mintCursor(start) : null }, ++this.#seq, from);
	}

	/** S5c：被裁掉的旧工具向更早方向翻一页。与 #historyPage 完全同构：授权与 sessionId
	 * 核对在网关分支已过；游标验签 + 锚点核对（锚=callId，前缀重构或锚失配 → 固定失效
	 * 而非静默错位）；每页项数（toolsTail.maxItems）+ 序列化字节（toolsTail.maxBytes）
	 * 双上限、单项 64KiB 截断，与 history.page 同一把尺；应答与错误都只定向发回发起
	 * 连接。常态下进行中工具（MAX order）只随尾页下发、分页范围为已完结前缀，不漏不重；
	 * 尾页容量不足或并行完结时锚可能移动，失配固定 stale 拒绝并要求重新接入 */
	async #toolsPage(cmd: Extract<ClientCommand, { type: "tools.page" }>, from?: unknown): Promise<void> {
		if (cmd.sessionId !== this.sessionId) throw new Error("会话不匹配（固定类别）");
		const tools = this.#view?.tools ?? [];
		const total = tools.length;
		const verified = this.#verifyToolsCursor(cmd.cursor);
		if (verified.state === "invalid") throw new Error("游标无效（固定类别）");
		// 锚点核对：当前数组 idx-1 位置的 callId 必须与签发时一致，且 idx 不越界 —— 不一致
		// 说明权威数组已被重构（如 durable 压缩清理了工具前缀），旧游标指向的内容不可再定位
		if (verified.idx > total || (tools[verified.idx - 1]?.callId ?? "") !== verified.anchor) {
			throw new Error("游标已失效，请重新接入（固定类别）");
		}
		const idx = verified.idx;
		const limit = Math.min(cmd.limit ?? this.#toolsItems, this.#toolsItems, HISTORY_MAX_PAGE_ITEMS);
		// 从 idx-1 向更早收集，条数/字节双上限，至少一项（idx>0 时），保证客户端总能前进
		const items: ToolView[] = [];
		let start = idx;
		let bytes = 0;
		for (let i = idx - 1; i >= 0; i--) {
			const item = this.#clipTool(tools[i]!);
			const size = Buffer.byteLength(JSON.stringify(item), "utf8");
			if (items.length > 0 && (items.length + 1 > limit || bytes + size > this.#toolsBytes)) break;
			items.unshift(item);
			bytes += size;
			start = i;
		}
		// 定向应答（只发回发起连接，不广播）
		this.#opts.send({ type: "tools.page", items, total, oldestIncluded: start,
			cursor: start > 0 ? this.#mintToolsCursor(start) : null }, ++this.#seq, from);
	}

	#emit(event: ClientEvent): void {
		if (this.#view) this.#view = reduce(this.#view, event);
		if (event.type === "audit.entry") { this.#audit.push(event.entry); if (this.#audit.length > 100) this.#audit.shift(); }
		if (event.type === "session.snapshot") {
			// S5a：内部 #view 吃全量（上面 reduce 已完成），出口换成有界尾页 ——
			// 长会话/慢端不再被整段历史撑爆单帧（maxFrameBytes 超限会 1009 断连）
			const seq = ++this.#seq;
			const outbound: ClientEvent = { type: "session.snapshot", view: this.#outboundView({ ...event.view, audit: [...this.#audit] }) };
			this.#recordBroadcast(seq, outbound);
			this.#opts.send(outbound, seq);
			return;
		}
		// S5b：增量工具事件的单工具大输出按 64KiB 截断 —— progress 是累计快照，一个多 MiB
		// 的 bash 输出会让单帧撞 maxFrameBytes 被 1009 断连。内部 #view 已在上面吃全量，
		// 这里只裁出口；不依赖 vendor 的输出窗口默认值（handoff §3.2 在本层接线）
		if (event.type === "tool.progress" || event.type === "tool.end") {
			const seq = ++this.#seq;
			const clipped = this.#clipToolEvent(event);
			this.#recordBroadcast(seq, clipped);
			this.#opts.send(clipped, seq);
			return;
		}
		const seq = ++this.#seq;
		this.#recordBroadcast(seq, event);
		this.#opts.send(event, seq);
	}

	/** S5e：记入补发窗口。#emit 恒为广播（定向应答 history/tools.page 从 handle 直发、
	 * 不进窗口）——未被点名的连接本就不少数据。窗口有界（条数/字节取更严，淘汰最旧、
	 * 最新一项恒保留），并记下已淘汰的最大 seq 作地板：补发覆盖判定用。
	 * 每事件快照签发时的 aclVersion，供 resume 判定 ACL 世代跳变 */
	#recordBroadcast(seq: number, event: ClientEvent): void {
		const bytes = Buffer.byteLength(JSON.stringify(event), "utf8");
		this.#window.push({ seq, event, aclVersion: this.#aclVersion, bytes });
		this.#windowBytes += bytes;
		while (this.#window.length > 1 && (this.#window.length > RESUME_WINDOW_MAX_ITEMS || this.#windowBytes > RESUME_WINDOW_MAX_BYTES)) {
			const dropped = this.#window.shift()!;
			this.#windowBytes -= dropped.bytes;
			this.#windowFloor = dropped.seq;
		}
	}

	/** S5b：增量工具事件的 output 超 64KiB 时确定性截断并带 truncated/originalBytes；
	 * 未超限原样返回（不添加字段，保持帧内容与既有行为逐字不变）。事件级标记只描述
	 * 本事件被裁的 output 字段；快照 ToolView 级标记覆盖全部展示字段（见 types.ts） */
	#clipToolEvent(event: Extract<ClientEvent, { type: "tool.progress" | "tool.end" }>): ClientEvent {
		const output = this.#clipField(event.output, HISTORY_MAX_ITEM_BYTES);
		if (!output.clipped) return event;
		return { ...event, output: output.text, truncated: true, originalBytes: output.originalBytes };
	}
	publish(event: ClientEvent): void { this.#emit(event); }
	auditCommand(actor: string, summary: string): void {
		this.#lastActivity = Date.now();
		try {
			const entry = this.#opts.audit.append({ kind: "prompt", sessionId: this.sessionId, actor, summary: `命令 ${summary}` });
			this.#emit({ type: "audit.entry", entry: { seq: entry.seq, at: entry.at, kind: entry.kind, summary: entry.summary, actor: entry.actor } });
		} catch { /* S3c：审计不可用不阻断命令面——abort/deny 必须保持可用；缺口由 readyz 503 与拒新任务兜底 */ }
	}
	async snapshotFrame(deliver?: (frame: { seq: number; event: ClientEvent }) => void): Promise<{ seq: number; event: ClientEvent }> {
		for (;;) {
			const seq = this.#seq;
			const view = this.#outboundView(await this.snapshot());
			if (seq === this.#seq) {
				const frame = { seq, event: { type: "session.snapshot" as const, view } };
				deliver?.(frame);
				return frame;
			}
		}
	}

	/** S5e：游标化轻量重连（handoff §10.2.3）。客户端 attach 回传最后确认的 lastSeq（epoch
	 * 比对由调用方完成）。返回 ok 时给出 seq∈(lastSeq, now] 的全部广播增量：客户端把它
	 * 应用在既有状态上，与重新拉全量快照不重不漏。ok=false = 无法保证一致，调用方必须
	 * 回退全量 session.snapshot：窗口溢出（所需增量已淘汰，地板判定）、补发区间跨 ACL
	 * 世代（share/unshare bump 前签发的事件，权限变化永不增量补发）、lastSeq 非法或超出
	 * 当前 seq。不重新引入旧 replay/gap 协议：补不补、补多少全由服务端在窗口内决定，
	 * 客户端不能要求无界回放。同步方法：窗口与 seq 的读取在同一同步段内完成（#emit 不
	 * 可能插入），与快照栅栏同语义 —— 返回值之后的增量走实时广播，正好衔接不重不漏 */
	resumeEvents(lastSeq: number): { ok: true; events: { seq: number; event: ClientEvent }[] } | { ok: false } {
		if (!Number.isSafeInteger(lastSeq) || lastSeq < 0 || lastSeq > this.#seq) return { ok: false };
		// 地板之下可能有已被淘汰的广播事件，客户端未必收到过 → 不能保证覆盖
		if (lastSeq < this.#windowFloor) return { ok: false };
		const range = this.#window.filter((item) => item.seq > lastSeq);
		if (range.some((item) => item.aclVersion !== this.#aclVersion)) return { ok: false };
		return { ok: true, events: range.map(({ seq, event }) => ({ seq, event })) };
	}
	async stop(reason = "会话结束", opts?: { releaseWorkspace?: boolean }): Promise<void> {
		if (!this.#alive && this.#gitGrantRevokedOk) {
			// 已停过：常规清理是幂等复用的 #cleaning；显式的工作区释放仍要在场（W16），
			// 但同样受「停前存活」守卫约束（见下）。
			if (opts?.releaseWorkspace) await this.#releaseWorkspaceOnce();
			return;
		}
		// W16：只在会话**停前还活着**时才执行显式工作区释放。区分两类情形：
		// 健康会话被显式终止 → 释放（「会话显式结束/删除时删除 PVC」的落点）；
		// 启动失败的会话（#alive 已为 false，如 clone 失败/复用核验拒绝）→ 不释放 ——
		// 复用场景下卷里可能是上一生命周期的未推送改动，fail-closed 拒绝后必须
		// 原样保留，交人工按标签清理。新建的空 PVC 由 KubectlBackend 在启动失败时
		// 自行回滚（它知道自己是不是本次新建的）。
		const wasAlive = this.#alive;
		if (wasAlive) this.#stoppedWhileAlive = true;
		this.#alive = false;
		// R-Q52-6：git 能力撤销放在**第一个长 await 之前**；撤销失败**不得逃出 stop**
		//（#reap 已先删 session，逃出后无 cleanup 入口 → 沙箱泄漏）。内存先撤、try 记录
		//（固定类别审计），继续 startup 收束与 #cleanup（#dispose 内独立重试）。
		try {
			this.#revokeGitGrantOnce();
		} catch {
			try { this.#opts.audit.append({ kind: "error", sessionId: this.sessionId, actor: this.#opts.actor, summary: "git grant 停止前撤销失败（内存态已撤销优先；固定类别）" }); } catch { /* 审计也失败：不阻 stop */ }
		}
		await this.#starting?.catch(() => {});
		await this.#cleanup(reason);
		if (opts?.releaseWorkspace && wasAlive) await this.#releaseWorkspaceOnce();
	}

	/**
	 * W16：显式释放 workspace PVC（幂等单飞）。后端未实现（local/docker，工作区
	 * 随宿主目录生命周期）或本会话从未健康运行（停前已死）时是 no-op ——
	 * 后者见 stop 内注释。
	 */
	async #releaseWorkspaceOnce(): Promise<void> {
		if (this.#workspaceReleased || !this.#stoppedWhileAlive) return;
		this.#workspaceReleased = true;
		await this.#backend.releaseWorkspace?.(this.sessionId);
	}

	#workspaceReleased = false;
	#stoppedWhileAlive = false;

	#gitGrantRevokedOk = false;
	/** 幂等单飞：成功一次即不再调；失败保留待重试（异常向调用方传播，不吞） */
	#revokeGitGrantOnce(): void {
		if (this.#gitGrantRevokedOk) return;
		if (!this.#opts.onDisposed) { this.#gitGrantRevokedOk = true; return; }
		this.#opts.onDisposed();
		this.#gitGrantRevokedOk = true;
	}
	async #cleanup(reason: string): Promise<void> {
		return this.#cleaning ??= this.#dispose(reason);
	}
	async #dispose(reason: string): Promise<void> {
		const errors: unknown[] = [];
		// B2：先撤签发方 git grant 登记与 jti（同步持久化），再进入可能很长的 cleanup——
		// 吊销不被 Docker stop 等清理拖住后才发生（合同 C2 顺序要求）。R51 H3：幂等单飞，
		// stop 已撤过则跳过；失败计入 errors 且保留待重试（不置位）。
		try { this.#revokeGitGrantOnce(); } catch (error) { errors.push(error); }
		try { this.#opts.audit.append({ kind: "session.end", sessionId: this.sessionId, actor: this.#opts.actor, summary: reason }); } catch (error) { errors.push(error); }
		try { await this.#host?.abort(); } catch {}
		const withDeadline = async (fn: () => unknown, ms = 5000) => {
			let timer: NodeJS.Timeout;
			try {
				await Promise.race([
					Promise.resolve().then(() => fn()),
					new Promise<void>((_, reject) => {
						timer = setTimeout(() => reject(new Error("cleanup step timeout")), ms);
					}),
				]);
			} finally {
				clearTimeout(timer!);
			}
		};
		for (const cleanup of [() => this.#stream?.stop(), () => this.#host?.close(), () => this.#env?.close(), () => this.#backend.cleanup?.(this.sessionId)]) {
			try { await withDeadline(cleanup, 5000); } catch (error) { errors.push(error); }
		}
		if (errors.length) throw errors[0];
	}
}
