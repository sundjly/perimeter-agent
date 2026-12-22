/** 把执行端报上来的步骤整理成链路：一次运行 → 若干轮模型调用与工具调用。 */
import { type Span, spanIdOf, type TraceStore } from "../trace/store.ts";
import type { Task, Usage } from "../types.ts";
import type { ActiveRun } from "./context.ts";
import type { RunOutcome, RunStep } from "./ports.ts";

type ToolStep = Extract<RunStep, { kind: "tool" }>;

/** 命令按空白压成一行；没有命令就用路径 */
const target = (x: { command?: string; path?: string }): string => (x.command ?? x.path ?? "").replace(/\s+/g, " ").trim();

export class RunTrace {
	readonly #trace: TraceStore;
	readonly #run: Span;
	readonly #runId: string;
	readonly #model: string;
	readonly #tools = new Map<string, Span>();
	#turn: Span | undefined;
	/** 上一件事是一轮回复收完：随后的报错说的就是这一轮 */
	#turnJustEnded = false;
	/** 从这一刻起在等模型：运行开始，或上一个工具做完 */
	#waitingSince: number;

	constructor(trace: TraceStore, task: Task, run: ActiveRun, model: string) {
		this.#trace = trace;
		this.#runId = run.runId;
		this.#model = model;
		this.#waitingSince = trace.now();
		const id = spanIdOf("run", run.runId);
		const resumed = trace.find(task.tenantId, id) !== undefined;
		this.#run = trace.begin(task, {
			id, kind: "run", runId: run.runId, name: run.purpose === "plan" ? "出计划" : "执行",
			// session 能和执行端网关、模型网关的审计日志对上
			attrs: { purpose: run.purpose, model, repo: run.repo, session: run.sessionRef, manifest: run.manifestId, ...(resumed ? { resumed: true } : {}) },
		});
	}

	#tool(step: { callId: string; tool: string; command?: string; path?: string; replayed?: boolean }): Span | undefined {
		let span = this.#tools.get(step.callId);
		if (span) return span;
		const id = spanIdOf(this.#runId, step.callId);
		const known = this.#trace.find(this.#run.tenantId, id);
		if (known && known.status !== "lost" && known.status !== "running") return undefined;
		const what = target(step);
		span = this.#run.child({
			id, kind: "tool", name: what ? `${step.tool} ${what}` : step.tool,
			attrs: { tool: step.tool, ...(step.command ? { command: step.command } : {}), ...(step.path ? { path: step.path } : {}), ...(step.replayed && !known ? { replayed: true } : {}) },
		});
		this.#tools.set(step.callId, span);
		return span;
	}

	#onTool(step: ToolStep): void {
		const span = this.#tool(step);
		if (step.phase === "start") return;
		span?.end(step.ok === false ? "error" : "ok");
		this.#waitingSince = this.#trace.now();
	}

	#beginTurn(): Span {
		return this.#turn = this.#run.child({ kind: "model", name: this.#model, startedAt: this.#waitingSince, attrs: { purpose: "agent" } });
	}

	step(step: RunStep): void {
		const turnEnded = this.#turnJustEnded;
		this.#turnJustEnded = false;
		switch (step.kind) {
			case "tool": this.#onTool(step); break;
			case "denied": {
				const { denial } = step;
				const span = this.#tool({ callId: step.callId ?? `${denial.rule}:${target(denial)}`, ...denial });
				span?.end("denied", { rule: denial.rule, reason: denial.reason });
				this.#waitingSince = this.#trace.now();
				break;
			}
			case "model": {
				const now = this.#trace.now();
				if (step.phase === "first") {
					this.#turn?.end("cancelled");
					this.#beginTurn().set({ firstTokenMs: Math.max(0, now - this.#waitingSince) });
				} else if (step.phase === "end") {
					// 接上连接时回复已经在路上：没见过开头，就不编一个时长
					this.#turn?.end("ok");
					this.#turnJustEnded = true;
					this.#waitingSince = now;
				} else {
					if (turnEnded) this.#turn?.amend("error", { error: step.message });
					else (this.#turn?.ended === false ? this.#turn : this.#beginTurn()).end("error", { error: step.message });
					this.#waitingSince = now;
				}
			}
		}
	}

	usage(u: Usage): void {
		const delta = { inputTokens: u.inputTokens, outputTokens: u.outputTokens, cacheReadTokens: u.cacheReadTokens, costUsd: u.costUsd };
		this.#run.add(delta);
		this.#turn?.add(delta);
	}

	end(outcome: RunOutcome): void {
		for (const span of [this.#turn, ...this.#tools.values()]) if (span && !span.ended) span.end("cancelled");
		if (outcome.kind === "completed") this.#run.end("ok");
		else if (outcome.kind === "aborted") this.#run.end("cancelled");
		else this.#run.end("error", { error: outcome.reason, ...(outcome.kind === "lost" ? { lost: true } : {}) });
	}

	/** 执行端没能启动 */
	fail(reason: string): void {
		this.#run.end("error", { error: reason });
	}
}
