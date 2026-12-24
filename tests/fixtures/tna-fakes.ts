/**
 * 编排器测试用的内存执行端、交付端与时钟。执行端与交付端独立于应用实例存活：
 * 崩溃恢复测试里新的 TnaApp 面对的是同一个「外部世界」。
 */
import assert from "node:assert/strict";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { TnaDb, TnaError, sha256 } from "../../src/tna/db.ts";
import { TnaApp } from "../../src/tna/orchestrator/app.ts";
import type { ProjectConfig, TenantConfig } from "../../src/tna/orchestrator/commands.ts";
import type { Fork } from "../../src/tna/evidence/counter.ts";
import type { DeliverInput, Deliverer, ExecResult, Executor, ReconcileResult, RunHandle, RunHooks, RunOutcome, RunSpec, WorkBase, WorkspaceDiff } from "../../src/tna/orchestrator/ports.ts";
import type { DraftRequest, RouteFn, TnaAppOptions, VerifyRequest } from "../../src/tna/orchestrator/settings.ts";
import type { ContractDraft, Ctx, Task, VerifierReport } from "../../src/tna/types.ts";

export function latch() {
	let open = () => {};
	const opened = new Promise<void>((r) => { open = r; });
	return { open, opened };
}

export const hang = <T>(): Promise<T> => new Promise<T>(() => {});

/** 故障点：armed 时走到这里就永远不返回，并通知测试「可以杀进程了」 */
export class Faults {
	#armed = new Map<string, () => void>();
	#hung: ((err: Error) => void)[] = [];
	/** 「进程已死」：让所有卡住的调用以错误结束，旧实例的后台任务得以收尾 */
	kill(): void {
		for (const reject of this.#hung.splice(0)) reject(new Error("进程已退出"));
	}
	arm(point: string): Promise<void> {
		return new Promise((resolve) => this.#armed.set(point, resolve));
	}
	trip(point: string): boolean {
		const reached = this.#armed.get(point);
		if (!reached) return false;
		this.#armed.delete(point);
		reached();
		return true;
	}
	async hit(point: string): Promise<void> {
		if (this.trip(point)) await new Promise<never>((_, reject) => this.#hung.push(reject));
	}
}

export const reportText = (report: Record<string, unknown>): string => `做完了。\n\n\`\`\`tna-report\n${JSON.stringify({ status: "done", summary: "完成", tradeoffs: ["无"], ...report })}\n\`\`\``;

export interface FakeRun {
	spec: RunSpec;
	/** 总是最新一次 start 给的回调：接回运行后旧实例的回调作废 */
	hooks: RunHooks;
	aborted: boolean;
	onAbort: Promise<void>;
	approvals: { id: string; allow: boolean; actor: string }[];
	waitApproval(id: string, extra?: Partial<Parameters<RunHooks["onApproval"]>[0]>): Promise<boolean>;
	write(path: string, content: string): void;
	complete(report?: Record<string, unknown>): RunOutcome;
}
export type Script = (run: FakeRun) => Promise<RunOutcome>;

const defaultScript: Script = async (run) => {
	const file = `src/${run.spec.taskId}.ts`;
	run.write(file, `export const run = "${run.spec.runId}";`);
	run.hooks.onUsage({ inputTokens: 100, outputTokens: 50, cacheReadTokens: 0, costUsd: 0.1, activeMs: 1000 });
	return run.complete({ changeGroups: [{ intent: "实现", summary: "改动", files: [file] }] });
};

export class FakeExecutor implements Executor {
	script: Script = defaultScript;
	execResult: (command: string, sessionRef: string) => ExecResult = () => ({ code: 0, stdout: "ok", stderr: "", timedOut: false });
	faults: Faults;
	workspaces = new Map<string, Map<string, string>>();
	/** 每个 runId 只真正开跑一次 */
	runs = new Map<string, { run: FakeRun; handle: RunHandle }>();
	pending = new Map<string, Parameters<RunHooks["onApproval"]>[0]>();
	starts: string[] = [];
	released: string[] = [];
	execs: string[] = [];
	lost = new Set<string>();
	truncated = false;
	/** 哪些仓库能接力 */
	relay = (_repo: string): boolean => true;
	rebases: { sessionRef: string; tree: string | null }[] = [];
	conflicts: string[] = [];
	/** 给了才做反证 */
	fork?: Executor["fork"];
	/** 审批在网关侧已经过期 */
	approvalsGone = false;
	active = 0;
	maxActive = 0;

	constructor(faults: Faults) {
		this.faults = faults;
	}

	get specs(): RunSpec[] {
		return [...this.runs.values()].map((r) => r.run.spec);
	}

	start(spec: RunSpec, hooks: RunHooks): RunHandle {
		this.starts.push(spec.runId);
		assert.match(spec.sessionRef, /^[A-Za-z0-9_-]{1,64}$/);
		const existing = this.runs.get(spec.runId);
		if (existing) {
			assert.equal(spec.prompt, existing.run.spec.prompt, "同一 runId 的提示词必须一致");
			if (this.lost.has(spec.runId)) return { result: Promise.resolve({ kind: "lost", reason: "会话丢了" }), resolveApproval: async () => {}, abort: async () => {} };
			existing.run.hooks = hooks;
			for (const [id, request] of this.pending) if (id.startsWith(`${spec.runId}/`)) queueMicrotask(() => hooks.onApproval(request));
			return existing.handle;
		}
		const workspace = this.workspaces.get(spec.sessionRef) ?? new Map<string, string>();
		this.workspaces.set(spec.sessionRef, workspace);
		let abort = () => {};
		const onAbort = new Promise<void>((r) => { abort = r; });
		const waiting = new Map<string, (allow: boolean) => void>();
		const run: FakeRun = {
			spec, hooks, aborted: false, onAbort, approvals: [],
			write: (path, content) => workspace.set(path, content),
			complete: (report = {}) => ({ kind: "completed", finalText: reportText(report) }),
			waitApproval: (id, extra = {}) => new Promise((resolve) => {
				waiting.set(id, resolve);
				const request = { approvalId: id, summary: `bash: rm ${id}`, reason: "危险命令", expiresAt: 10 ** 13, ...extra };
				this.pending.set(`${spec.runId}/${id}`, request);
				run.hooks.onApproval(request);
			}),
		};
		this.active++;
		this.maxActive = Math.max(this.maxActive, this.active);
		const result = Promise.race([
			Promise.resolve().then(() => this.script(run)),
			onAbort.then((): RunOutcome => ({ kind: "aborted" })),
		]).catch((err): RunOutcome => ({ kind: "failed", reason: String(err) })).finally(() => this.active--);
		const handle: RunHandle = {
			result,
			resolveApproval: async (id, allow, actor) => {
				const resolve = waiting.get(id);
				if (!resolve) throw new TnaError("conflict", "审批不存在或已经处理");
				waiting.delete(id);
				this.pending.delete(`${spec.runId}/${id}`);
				if (this.approvalsGone) {
					resolve(false);
					throw new TnaError("conflict", "审批不存在或已经处理");
				}
				run.approvals.push({ id, allow, actor });
				resolve(allow);
			},
			abort: async () => {
				run.aborted = true;
				abort();
				await result;
			},
		};
		this.runs.set(spec.runId, { run, handle });
		return handle;
	}

	async exec(sessionRef: string, command: string): Promise<ExecResult> {
		await this.faults.hit("exec");
		this.execs.push(command);
		return this.execResult(command, sessionRef);
	}

	async diff(sessionRef: string): Promise<WorkspaceDiff> {
		await this.faults.hit("diff");
		const workspace = this.workspaces.get(sessionRef);
		if (!workspace) throw new Error("没有工作区");
		const files = [...workspace.keys()].sort();
		const text = files.map((f) => {
			const lines = workspace.get(f)!.split("\n");
			return `diff --git a/${f} b/${f}\nnew file mode 100644\n--- /dev/null\n+++ b/${f}\n@@ -0,0 +1,${lines.length} @@\n${lines.map((l) => `+${l}`).join("\n")}\n`;
		}).join("");
		return { text, files, baseCommit: "base", headCommit: "head", tree: sha256(text), truncated: this.truncated };
	}

	/** 内存里的副本：passes 看着文件内容决定检查过不过 */
	forkWith(passes: (read: (path: string) => string) => boolean): void {
		this.fork = async (sessionRef) => {
			const files = new Map(this.workspaces.get(sessionRef));
			const fork: Fork = {
				sandboxed: true,
				read: async (p) => files.get(p) ?? null,
				write: async (p, text) => { if (text === null) files.delete(p); else files.set(p, text); },
				exec: async () => ({ code: passes((p) => files.get(p) ?? "") ? 0 : 1, stdout: "", stderr: "", timedOut: false }),
				close: async () => {},
			};
			return fork;
		};
	}
	/** R0 要正面证据：写一行改得坏的代码，副本里改坏它检查就挂 */
	proven(): void {
		const code = "export const over = (n: number) => n > 1;";
		this.script = async (run) => {
			const file = `src/${run.spec.taskId}.ts`;
			run.write(file, code);
			run.hooks.onUsage({ inputTokens: 100, outputTokens: 50, cacheReadTokens: 0, costUsd: 0.1, activeMs: 1000 });
			return run.complete({ changeGroups: [{ intent: "实现", summary: "改动", files: [file] }] });
		};
		this.fork = async (sessionRef) => {
			const files = new Map(this.workspaces.get(sessionRef));
			const before = new Map(files);
			return {
				sandboxed: true,
				read: async (p) => files.get(p) ?? null,
				write: async (p, text) => { if (text === null) files.delete(p); else files.set(p, text); },
				exec: async () => ({ code: [...before].every(([p, text]) => files.get(p) === text) ? 0 : 1, stdout: "", stderr: "", timedOut: false }),
				close: async () => {},
			};
		};
	}
	relays(repo: string): boolean {
		return this.relay(repo);
	}
	async rebase(sessionRef: string, base: WorkBase | null): Promise<string[]> {
		this.rebases.push({ sessionRef, tree: base?.tree ?? null });
		return this.conflicts;
	}
	async release(sessionRef: string): Promise<void> {
		await this.faults.hit("release");
		this.released.push(sessionRef);
	}
}

export class FakeDeliverer implements Deliverer {
	faults: Faults;
	pushed = new Map<string, string>();
	pushes: DeliverInput[] = [];
	fail: Error | undefined;
	unknown = false;
	attempts = 0;

	constructor(faults: Faults) {
		this.faults = faults;
	}
	#key = (i: DeliverInput) => `${i.taskId}/${i.repo}/${i.expectedTree}`;

	async deliver(input: DeliverInput): Promise<string> {
		this.attempts++;
		await this.faults.hit("deliver:before");
		if (this.fail) throw this.fail;
		this.pushes.push(input);
		const commit = sha256(this.#key(input)).slice(0, 12);
		this.pushed.set(this.#key(input), commit);
		await this.faults.hit("deliver:after");
		return commit;
	}
	async reconcile(input: DeliverInput): Promise<ReconcileResult> {
		if (this.unknown) return { happened: "unknown" };
		const commit = this.pushed.get(this.#key(input));
		return commit ? { happened: true, result: commit } : { happened: false };
	}
}

const project = (id: string, repos: string[]): ProjectConfig => ({
	id, name: id, owners: ["olivia"], members: ["alice", "bob", "wendy"], aliases: [],
	repos: repos.map((r) => ({ id: r, name: r, checks: [{ id: "test", label: "单测", command: "npm test" }] })),
	taskTypes: ["bug-fix", "feature"],
	defaults: { budget: { timeMin: 60, costUsd: 5, interrupts: 20 }, autonomy: "L3" },
	maxAutonomy: "L4",
});

export const tenants: TenantConfig[] = [
	{ id: "t1", admins: ["root"], projects: [project("web", ["site"]), project("multi", ["a", "b", "c"]), { ...project("secret", ["vault"]), members: ["mallory"] }] },
	{ id: "t2", admins: [], projects: [project("web", ["site"])] },
];

export const as = (name: string, tenantId = "t1", key?: string): Ctx => ({ tenantId, actor: { kind: "human", id: name }, ...(key ? { idempotencyKey: key } : {}) });
export const alice = as("alice");
const probe: Ctx = { tenantId: "t1", actor: { kind: "system", id: "test" } };

export interface HarnessOptions extends Partial<TnaAppOptions> {
	/** 缺省 L3 */
	autonomy?: ContractDraft["contract"]["autonomy"];
}

type Delegation = { project?: string; kind?: Task["kind"]; actor?: string };

export function harness(options: HarnessOptions = {}) {
	const dir = mkdtempSync(join(tmpdir(), "tna-orch-"));
	const faults = new Faults();
	const executor = new FakeExecutor(faults);
	const deliverer = new FakeDeliverer(faults);
	const clock = { at: 1_700_000_000_000, now() { return this.at; } };
	let ids = 0;
	const verifications: VerifyRequest[] = [];
	const { autonomy = "L3", ...overrides } = options;
	const h = {
		faults, executor, deliverer, clock, verifications,
		route: (async () => ({ action: "new", reason: "新任务" })) as RouteFn,
		verifyResult: (): Partial<VerifierReport> => ({}),
		verifyGate: undefined as Promise<void> | undefined,
		draft: async (r: DraftRequest): Promise<ContractDraft> => ({
			contract: {
				criteria: r.project.repos.map((repo, i) => ({ id: `c${i + 1}`, text: `${repo.id} 单测通过`, check: "machine", command: "npm test", ...(r.project.repos.length > 1 ? { repo: repo.id } : {}), status: "pending", evidenceRefs: [] })),
				constraints: [], budget: r.project.defaults.budget, autonomy,
			},
			scope: {
				resources: r.project.repos.map((repo) => ({ kind: "repo", id: repo.id, access: "write" })),
				memoryNamespaces: ["org", `project:${r.project.id}`], effects: ["repo_write", "branch_push"], credentialTtlMin: 60,
			},
			subtasks: [], origin: { kind: "template" }, openQuestions: [],
		}),
		db: undefined as unknown as TnaDb,
		app: undefined as unknown as TnaApp,
		/** 应用的构造参数；单独拿出来供装配测试用 */
		options(): TnaAppOptions {
			h.db = new TnaDb(join(dir, "tna.db"), { clock, newId: (p) => `${p}_${++ids}` });
			return {
				db: h.db, tenants, executor, executorModel: "exec-model", deliverer, sweepMs: 5,
				draft: async (r) => {
					await faults.hit("draft");
					return h.draft(r);
				},
				route: (...args) => h.route(...args),
				verify: async (r) => {
					await faults.hit("verify");
					verifications.push(r);
					await h.verifyGate;
					return { id: `vr_${++ids}`, model: "other-model", independentModel: true, conclusion: "pass", findings: [], at: clock.now(), ...h.verifyResult() };
				},
				policy: { evaluate: (a) => (a.command?.includes("forbidden") ? { decision: "deny", rule: "no", reason: "不行" } : { decision: "allow" }) },
				...overrides,
			};
		},
		open(): TnaApp {
			h.app = new TnaApp(h.options());
			return h.app;
		},
		/** 模拟进程被杀：库先关掉（此后什么都写不进去），stop 只为清掉定时器 */
		async crash(): Promise<void> {
			h.db.close();
			const stopping = h.app.stop();
			faults.kill();
			await stopping;
		},
		async restart(): Promise<TnaApp> {
			const app = h.open();
			await app.start();
			return app;
		},
		async close(): Promise<void> {
			await h.app.stop();
			h.db.close();
			rmSync(dir, { recursive: true, force: true });
		},
		task: (id: string): Task => h.app.store.get(probe, id),
		events: (id: string) => h.app.store.events(probe, id),
		types: (id: string) => h.events(id).map((e) => e.body.type),
		idle: () => h.app.idle(10_000),
		/** 轮询到条件成立（用于运行挂着不结束的场景，idle 等不到） */
		async until(predicate: () => boolean, what = "条件"): Promise<void> {
			const deadline = Date.now() + 5000;
			while (!predicate()) {
				assert.ok(Date.now() < deadline, `等待超时：${what}`);
				await new Promise((r) => setTimeout(r, 2));
			}
		},
		/** 发一条消息建任务（不确认） */
		async delegate(text = "修复登录超时", extra: Delegation = {}): Promise<string> {
			const result = await h.app.postMessage(as(extra.actor ?? "alice"), { text, project: extra.project ?? "web", ...(extra.kind ? { kind: extra.kind } : {}) });
			assert.equal(result.action, "created");
			return result.taskId!;
		},
		confirm(id: string, extra: Record<string, unknown> = {}): Task {
			const t = h.task(id);
			return h.app.confirmContract(as(t.ownership.delegator), id, { expectedVersion: t.version, ...(t.kind === "requirement" ? { size: "M" as const } : {}), ...extra });
		},
		async run(text?: string, extra: Delegation = {}, confirm: Record<string, unknown> = {}): Promise<string> {
			const id = await h.delegate(text, extra);
			h.confirm(id, confirm);
			await h.idle();
			return id;
		},
		accept(id: string, actor = "alice") {
			const { card, version } = h.app.card(as(actor), id);
			// 真的过了这么久：服务端只认打开到决定之间的时长
			h.clock.at += 60_000;
			return h.app.accept(as(actor), id, { expectedVersion: version, inspected: card.mustInspect, attentionMs: 60_000 });
		},
		openRequest(id: string) {
			const request = h.task(id).decisionRequests.find((r) => r.status === "open");
			assert.ok(request, `没有待决策项：${h.task(id).state} ${h.task(id).failure?.reason ?? ""}`);
			return request;
		},
	};
	h.open();
	return h;
}
export type Harness = ReturnType<typeof harness>;
