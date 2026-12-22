import { mkdirSync, readFileSync } from "node:fs";
import { dirname } from "node:path";
import { BACKGROUND_CONTEXT } from "@earendil-works/chord/context";
import { Harness, InboxDoc, LiveDoc, createRegistry, type AgentEvent, type Conversation, type HarnessSettings, type Storage, type SnapshotEvent, watchEvents } from "@earendil-works/pi-durable";
import { openNodeSqliteStorage } from "@earendil-works/pi-durable/storage/sqlite/node";
import { CodingTools } from "@earendil-works/pi-durable/tools";
import { localEnvironment } from "./execution-env.ts";
import { createPathGuardResolver } from "./path-guard.ts";
import { EditCas, casEnv } from "./edit-cas.ts";
import type { ExecutionEnv } from "@earendil-works/pi-durable/env";
import type { AuditLog } from "../audit/log.ts";
import { contentHash } from "../audit/log.ts";
import type { ClientEvent, QueuedInputView } from "../protocol/types.ts";
import { PolicyEngine } from "../policy/engine.ts";
import { queuedInputText, snapshotView, newTranslateState, toClientEvent } from "../protocol/translate.ts";
import { AuthorsDoc } from "./authors.ts";
import { Approvals, ApprovalsDoc, type ApprovalContext } from "./approvals.ts";
import { gatewayModels, type ModelGateway } from "./models.ts";
import { perimeterExtension } from "./perimeter-extension.ts";

export interface HostOptions {
	sessionId: string;
	file: string;
	workspace: string;
	repo: string;
	team: string;
	actor: string;
	policyFile: string;
	audit: AuditLog;
	model: ModelGateway;
	env?: ExecutionEnv;
	approvalTimeoutMs?: number;
	emit: (event: ClientEvent) => void;
	getContext?: () => Promise<ApprovalContext> | ApprovalContext;
	getPrincipal?: (actor: string) => string | undefined;
	isProduction?: boolean;
	/** 路径守卫单阶段（一次受控 exec helper）的总预算；审批人工等待不计入，获批后复检是新一次阶段 */
	guardTimeoutMs?: number;
	/** 远端会话的守卫专用 pinned env（同一 Connection/sessionPin；openEnvironment 提供，缺省=本地走 localEnvironment） */
	guardEnv?: ExecutionEnv;
	/** 编辑 CAS（乐观并发，见 edit-cas.ts）：默认开启；仅测试/演示在无 read 流程时显式 false */
	editCas?: boolean;
}

export const RUNTIME_SETTINGS: HarnessSettings = { toolExecution: "sequential", compaction: { backgroundTokens: 32768 } };

/**
 * 路径守卫的单阶段总预算（一次受控 exec helper，覆盖 helper 启动与全部解析，不按层拆分）。
 * 方案B：Slice A 的不可取消 canonicalPath RPC + awaitWithContext 早返回包装已整体移除——
 * 守卫改走同一 ExecutionEnv.exec 的受控 helper，deadline/abort 真实杀 helper 进程组并 await 真实收尾。
 * 边界（如实）：远端 exec 取消=daemon 内杀进程组（协议保证，本地容器已验证）；
 * Pod 场景真实集群 kill/close 未验证，保持 unknown；主动 setsid 逃逸出组的后代不在覆盖范围。
 */
const DEFAULT_GUARD_TIMEOUT_MS = 3_000;

/** S11 r1（P1 出口预算）：排队文本只作预览下发。单项 2KiB + 每次下发前 8 项 → inbox
 * 预览文本部分 ≤ 8×2KiB×6（JSON 最坏转义：控制字符每字节膨胀成 \u00XX 六字节）≈ 96KiB；
 * 其余条目的 {id,mode} 元数据随成员数 O(n) 增长，整体快照的绝对帧界尚未建立。33 条 64KiB
 * 最坏转义输入下实时/attach/resume 实测不撞 1009（预算测试见 tests/restart-echo.test.ts）。快照（#view）、实时 inbox.update 与 durable
 * overflow/resume 快照（watch 的 snapshot 分支走 #view）共用同一出口 */
export const QUEUED_PREVIEW_BYTES = 2048;
/** 每次下发带 text/actor 的最大条数（按队列顺序前 N 项，write 类条目本就不带 text、
 * 占位不补齐）；其余只给 {id,mode}，前端显示「另有 N 条排队」 */
export const QUEUED_PREVIEW_ITEMS = 8;

/** 排队成员（durable 快照/事件里的 inbox 条目形状，QueuedItem 未导出，按结构声明） */
export interface QueuedMember { id: unknown; mode: "steer" | "followUp" | "write"; }

/** S11 r1（P2 快照一致性）：排队输入可见视图的单一出口。成员与顺序以传入的 members 为准
 * （快照或 inbox_update 事件的同一提交版本），只按 id 反查补齐 text/actor，绝不增删成员 ——
 * 快照捕获与补齐之间的并发放置/新入队不改变输出成员集，查不到回退 {id,mode}。
 * 反查只对前 QUEUED_PREVIEW_ITEMS 项逐 id 调 storage.submission（单键查询），不再全量
 * 扫描 submission 历史（r1 前每次 inbox_update 批全量 scanSubmissions，复杂度随会话
 * 历史线性增长） */
export async function queuedInputView(
	members: readonly QueuedMember[],
	deps: { lookup: (id: string) => Promise<{ content: unknown; requestId?: string } | undefined>; authors?: { requests: Readonly<Record<string, string | undefined>> } | undefined },
): Promise<QueuedInputView[]> {
	return Promise.all(members.map(async (member, index): Promise<QueuedInputView> => {
		const id = String(member.id);
		if (member.mode === "write" || index >= QUEUED_PREVIEW_ITEMS) return { id, mode: member.mode };
		const found = await deps.lookup(id);
		if (!found) return { id, mode: member.mode };
		const clip = queuedInputText(found.content, QUEUED_PREVIEW_BYTES);
		const actor = found.requestId ? deps.authors?.requests[found.requestId] : undefined;
		return { id, mode: member.mode, ...(clip.text ? { text: clip.text } : {}), ...(actor ? { actor } : {}),
			...(clip.truncated ? { truncated: true, originalBytes: clip.originalBytes } : {}) };
	}));
}

export interface RuntimeStream {
	snapshot: Awaited<ReturnType<HarnessHost["view"]>>;
	start(listener: (events: ClientEvent[]) => Promise<void>): void;
	stop(): Promise<unknown>;
}

export class HarnessHost {
	readonly harness: Harness;
	readonly root: Conversation;
	readonly approvals: Approvals;
	#opts: HostOptions;
	#actor: string;
	#storage: Storage;
	private constructor(harness: Harness, root: Conversation, approvals: Approvals, opts: HostOptions, actor: { value: string }, storage: Storage) {
		this.harness = harness;
		this.root = root;
		this.approvals = approvals;
		this.#opts = opts;
		this.#actor = actor.value;
		this.#storage = storage;
	}

	static async open(opts: HostOptions): Promise<HarnessHost> {
		mkdirSync(dirname(opts.file), { recursive: true });
		mkdirSync(opts.workspace, { recursive: true });
		const registry = createRegistry();
		registry.install(CodingTools);
		let approvals: Approvals;
		let harness: Harness | undefined;
		const actor = { value: opts.actor };
		const baseEnvFactory = () => opts.env ?? localEnvironment(opts.workspace);
		// 编辑 CAS：基线读/哈希走 pinned guardEnv（远端）或本地 env；工具用的 env 另包一层原子比较写
		const cas = opts.editCas === false ? undefined : new EditCas(opts.guardEnv ? () => opts.guardEnv! : baseEnvFactory);
		const envFactory = cas ? () => casEnv(baseEnvFactory(), cas) : baseEnvFactory;
		// 守卫专用 pinned env（远端）；捕获为局部常量以便类型收窄。绝不回退到 unpinned 远端 env。
		const guardEnv = opts.guardEnv;
		const guardEnvFactory = guardEnv ? () => guardEnv : baseEnvFactory;
		registry.install(perimeterExtension({
			repo: opts.repo, team: opts.team, actor: async (api) => {
				const live = await api.snapshot(LiveDoc, api.conversationId, BACKGROUND_CONTEXT);
				const input = live?.run?.inputs.at(-1);
				const record = input ? await (await harness?.submission(input, BACKGROUND_CONTEXT))?.status(BACKGROUND_CONTEXT) : undefined;
				const authors = await api.snapshot(AuthorsDoc, api.conversationId, BACKGROUND_CONTEXT);
				return record?.requestId ? authors?.requests[record.requestId] ?? opts.actor : opts.actor;
			},
			actorPrincipal: async (api) => {
				const live = await api.snapshot(LiveDoc, api.conversationId, BACKGROUND_CONTEXT);
				const input = live?.run?.inputs.at(-1);
				const record = input ? await (await harness?.submission(input, BACKGROUND_CONTEXT))?.status(BACKGROUND_CONTEXT) : undefined;
				const authors = await api.snapshot(AuthorsDoc, api.conversationId, BACKGROUND_CONTEXT);
				const act = record?.requestId ? authors?.requests[record.requestId] ?? opts.actor : opts.actor;
				return opts.getPrincipal?.(act) ?? act;
			},
			getContext: opts.getContext,
			isProduction: opts.isProduction,
			// S3c：审计健康探针 → 执行面 fail-closed（含重启恢复后的续跑与审批后执行）
			auditHealthy: () => opts.audit.healthy,
			// 守卫解析器绑定 pinned guardEnv（远端）；本地沿用 envFactory。绝不回退到 unpinned 远端 env。
			resolveGuardPath: createPathGuardResolver(guardEnvFactory, opts.guardTimeoutMs ?? DEFAULT_GUARD_TIMEOUT_MS),
			guardTimeoutMs: opts.guardTimeoutMs,
			cas,
			policy: PolicyEngine.fromYaml(readFileSync(opts.policyFile, "utf8")),
			approvals: () => approvals, approvalTimeoutMs: opts.approvalTimeoutMs ?? 120_000, emit: opts.emit,
			audit: (input) => {
				const entry = opts.audit.append({ ...input, sessionId: opts.sessionId, repo: opts.repo, team: opts.team });
				opts.emit({ type: "audit.entry", entry: {
					seq: entry.seq, at: entry.at, kind: entry.kind, summary: entry.summary,
					verdict: entry.verdict, actor: entry.actor, approver: entry.approver,
				} });
			},
		}));
		const storage = await openNodeSqliteStorage(opts.file);
		try {
			harness = await Harness.open(storage, {
				models: gatewayModels(opts.model), registry,
				env: envFactory,
				settings: { ...RUNTIME_SETTINGS, stream: { headers: { "x-perimeter-team": opts.team, "x-perimeter-session": opts.sessionId } } },
			}, BACKGROUND_CONTEXT);
			const root = await harness.root(BACKGROUND_CONTEXT, { agent: { model: { provider: "perimeter", modelId: opts.model.model }, cwd: opts.workspace } });
			const agent = await root.agent(BACKGROUND_CONTEXT);
			if (agent.model?.modelId !== opts.model.model) await root.configure({ model: { provider: "perimeter", modelId: opts.model.model } }, BACKGROUND_CONTEXT);
			approvals = new Approvals(root, opts.emit, (item) => {
				const entry = opts.audit.append({
					kind: "approval.decision", sessionId: opts.sessionId, actor: item.actor, approver: item.approver,
					callId: item.callId, rule: item.rule, verdict: item.status === "allow" ? "allow" : "deny", summary: `审批 ${item.status}`,
				});
				opts.emit({ type: "audit.entry", entry: {
					seq: entry.seq, at: entry.at, kind: entry.kind, summary: entry.summary,
					verdict: entry.verdict, actor: entry.actor, approver: entry.approver,
				} });
			});
			await approvals.expirePending();
			const host = new HarnessHost(harness, root, approvals, opts, actor, storage);
			await host.assertGuard();
			harness.resume();
			return host;
		} catch (error) {
			if (harness) await harness.close(BACKGROUND_CONTEXT);
			else await storage.close(BACKGROUND_CONTEXT);
			throw error;
		}
	}

	async assertGuard(): Promise<void> {
		const agent = await this.root.agent(BACKGROUND_CONTEXT);
		if (!agent.extensions.some((extension) => extension.name === "perimeter" && extension.hooks?.some((hook) =>
			hook.task === "pi.tool" && typeof (hook.handlers as Partial<{ beforeTool: unknown }>).beforeTool === "function"))) {
			throw new Error("策略扩展未选中，拒绝运行");
		}
	}

	async submit(text: string, requestId: string, whenBusy: "followUp" | "steer" = "followUp", actor = this.#actor) {
		await this.assertGuard();
		const entry = this.#opts.audit.append({ kind: "prompt", sessionId: this.#opts.sessionId, actor, summary: `prompt（${text.length} 字符）`, argsHash: contentHash(text) });
		this.#opts.emit({ type: "audit.entry", entry: { seq: entry.seq, at: entry.at, kind: entry.kind, summary: entry.summary, actor: entry.actor } });
		const scopedId = JSON.stringify([actor, requestId]);
		await this.root.commit(async (tx) => { (await tx.doc(AuthorsDoc, this.root.id)).requests[scopedId] ??= actor; }, BACKGROUND_CONTEXT);
		return this.root.submit({ type: "input", content: text, requestId: scopedId, whenBusy }, BACKGROUND_CONTEXT);
	}

	async view() {
		const stream = await watchEvents(this.harness, this.root.id, BACKGROUND_CONTEXT);
		try { return await this.#view(stream.snapshot); } finally { await stream.stop(); }
	}

	async #view(snapshot: SnapshotEvent) {
		const view = snapshotView(snapshot, this.#opts.sessionId);
		const approvals = await this.harness.snapshot(ApprovalsDoc, this.root.id, BACKGROUND_CONTEXT);
		view.approvals = (approvals?.items ?? []).filter((item) => item.status === "pending").map((item) => ({
			approvalId: item.id, action: item.action, reason: item.reason, actor: item.requester ?? item.actor, expiresAt: item.expiresAt, argsHash: item.argsHash,
		}));
		// S11（W11）：排队输入带 text/actor —— 受理即可见的回显，不等 placed（见 queuedInputView）。
		// r1（P2）：以传入快照的 inbox 成员与顺序为准，仅按 id 补齐，绝不增删成员 —— 快照捕获
		// 与补齐之间的并发放置/入队不改变快照内容（交错测试见 tests/restart-echo.test.ts）
		view.inbox = await this.queuedView(snapshot.inbox);
		const authors = await this.harness.snapshot(AuthorsDoc, this.root.id, BACKGROUND_CONTEXT);
		const messages = new Map(view.messages.map((message) => [message.id, message]));
		let submissions = await this.#storage.scanSubmissions({ conversationId: this.root.id }, 1000, undefined, BACKGROUND_CONTEXT);
		for (;;) {
			for (const record of submissions.items) if (record.entry !== undefined && record.requestId) {
				const message = messages.get(String(record.entry));
				if (message) message.actor = authors?.requests[record.requestId];
			}
			if (!submissions.next) break;
			submissions = await this.#storage.scanSubmissions({ conversationId: this.root.id }, 1000, submissions.next, BACKGROUND_CONTEXT);
		}
		return view;
	}

	/** S11（W11）：排队中输入的可见视图（r1 起单一出口，见 queuedInputView）。members 由
	 * 调用方传入：#view 传快照的 inbox，watch 传批内最新 inbox_update 事件的 items。补齐
	 * 按 id 反查当前 InboxDoc 的 content + storage.submission 的 requestId（AuthorsDoc 归属）；
	 * placed/撤回后查不到自动回退 {id,mode}。数据都在 durable 存储，重启恢复后仍然成立。
	 * 公开仅为供测试驱动同一出口（交错测试） */
	async queuedView(members: readonly QueuedMember[]): Promise<QueuedInputView[]> {
		const [inbox, authors] = await Promise.all([
			this.harness.snapshot(InboxDoc, this.root.id, BACKGROUND_CONTEXT),
			this.harness.snapshot(AuthorsDoc, this.root.id, BACKGROUND_CONTEXT),
		]);
		const contents = new Map((inbox?.items ?? []).map((item) => [String(item.id), item]));
		return queuedInputView(members, {
			lookup: async (id) => {
				const item = contents.get(id);
				if (!item || item.mode === "write") return undefined;
				const record = await this.#storage.submission(item.id, BACKGROUND_CONTEXT);
				return { content: item.content, requestId: record?.requestId };
			},
			authors,
		});
	}

	async watch(): Promise<RuntimeStream> {
		const stream = await watchEvents(this.harness, this.root.id, BACKGROUND_CONTEXT);
		let state = newTranslateState(stream.snapshot);
		return {
			snapshot: await this.#view(stream.snapshot),
			start: (listener) => stream.start(async (events) => {
				const authors = events.some((event) => event.type === "submission")
					? await this.harness.snapshot(AuthorsDoc, this.root.id, BACKGROUND_CONTEXT) : undefined;
				// S11：排队输入变化时补 text/actor（受理即可见；读不到对应项时回退 id+mode，
				// 与并发放置竞态下自愈）。r1：成员以批内最新 inbox_update 事件的 items 为准，
				// 仅按 id 补齐（同一提交版本的成员，见 queuedInputView）
				const inboxUpdates = events.filter((event): event is Extract<AgentEvent, { type: "inbox_update" }> => event.type === "inbox_update");
				const queued = inboxUpdates.length
					? new Map((await this.queuedView(inboxUpdates.at(-1)!.items)).map((item) => [item.id, item])) : undefined;
				const actors = new Map(events.flatMap((event) => event.type === "submission" && event.record.entry !== undefined && event.record.requestId
					? [[String(event.record.entry), authors?.requests[event.record.requestId]] as const] : []));
				const converted: ClientEvent[] = [];
				for (let i = 0; i < events.length; i++) {
					const event = events[i]!;
					// durable 自身的队列溢出才用快照恢复。
					if (event.type === "snapshot") {
						state = newTranslateState(event);
						converted.push({ type: "session.snapshot", view: await this.#view(event) });
						continue;
					}
					const batch = toClientEvent(event, state);
					if (event.type === "message_start" && event.message.role === "user") {
						const end = events.slice(i + 1).find((item) => item.type === "message_end");
						const start = batch[0];
						if (start?.type === "message.start" && end?.type === "message_end") start.actor = actors.get(String(end.entry.id));
					}
					converted.push(...batch);
				}
				if (queued) for (const event of converted) if (event.type === "inbox.update") {
					event.items = event.items.map((item) => queued.get(item.id) ?? item);
				}
				await listener(converted);
			}),
			stop: () => stream.stop(),
		};
	}
	abort(): Promise<void> { return this.root.abort(BACKGROUND_CONTEXT); }
	close(): Promise<void> { return this.harness.close(BACKGROUND_CONTEXT); }
}
