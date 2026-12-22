import type { MemoryService } from "../memory/service.ts";
import type { TnaCommands } from "../orchestrator/commands.ts";
import type { AutonomyService } from "../review/autonomy.ts";
import type { PaceMonitor } from "../review/pace.ts";
import type { TaskService } from "../task/service.ts";
import type { TaskStore } from "../task/store.ts";

/** API 层依赖的编排器形状；TnaApp 实现它。只声明类型，避免依赖具体实现 */
export interface TnaAppPort extends TnaCommands {
	readonly tasks: TaskService;
	readonly store: TaskStore;
	readonly memory: MemoryService;
	readonly autonomy: AutonomyService;
	readonly pace: PaceMonitor;
}
