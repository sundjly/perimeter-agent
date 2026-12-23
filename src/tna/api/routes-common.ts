import type { Task } from "../types.ts";
import type { ApiRequest } from "./router.ts";
import { described, invalid, obj, opt, type Schema, str } from "./schema.ts";

export const ID = str(256);
export const AUTONOMY = ["L0", "L1", "L2", "L3", "L4"] as const;
export const EXECUTOR = obj({ agent: ID, model: opt(str(100)) });

/** 查询串里的整数 */
export const intText = (min: number, max: number): Schema<number> => described({ type: "integer", minimum: min, maximum: max }, (v, p) => {
	const n = typeof v === "string" && /^\d{1,16}$/.test(v) ? Number(v) : Number.NaN;
	if (!(n >= min && n <= max)) invalid(p, `必须是 ${min} 到 ${max} 之间的整数`);
	return n;
});

/** 先过可见性（看不见一律 404），再执行命令，返回裁剪过的任务 */
export function onTask(r: ApiRequest<unknown, unknown>, command: (taskId: string) => Task): { task: Task } {
	const id = r.params.id!;
	r.view.task(id);
	return { task: r.view.publicTask(command(id)) };
}
