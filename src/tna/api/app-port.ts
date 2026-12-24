import type { MemoryInput } from "../memory/gate.ts";
import type { MemoryService } from "../memory/service.ts";
import type { TnaCommands } from "../orchestrator/commands.ts";
import type { Learning } from "../orchestrator/learning.ts";
import type { SessionInput, SessionMemory } from "../orchestrator/session-memory.ts";
import type { AutonomyService } from "../review/autonomy.ts";
import type { FocusStore } from "../review/focus.ts";
import type { PaceMonitor } from "../review/pace.ts";
import type { TaskService } from "../task/service.ts";
import type { TaskStore } from "../task/store.ts";
import type { TraceStore } from "../trace/store.ts";
import type { Ctx, MemoryEntry } from "../types.ts";

/** API 层依赖的编排器形状；TnaApp 实现它。只声明类型，避免依赖具体实现 */
export interface TnaAppPort extends TnaCommands {
	readonly tasks: TaskService;
	readonly store: TaskStore;
	readonly memory: MemoryService;
	readonly autonomy: AutonomyService;
	readonly pace: PaceMonitor;
	readonly trace: TraceStore;
	readonly focus: FocusStore;
	/** 管理员定的每人每日打断上限 */
	readonly interruptLimit: number;
	/** 没有它就不提供导入、模板、技能、策略与校准那一组接口 */
	readonly learning?: Learning;
	sessionMemory(ctx: Ctx, input: SessionInput): SessionMemory;
	confirmMemory(ctx: Ctx, memoryId: string): { memory: MemoryEntry; superseded?: string; rerun: boolean };
	writeMemory(ctx: Ctx, input: MemoryInput): { memory: MemoryEntry; superseded?: string; rerun: boolean };
}
