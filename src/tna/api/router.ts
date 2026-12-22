import type { IncomingMessage } from "node:http";
import type { Ctx } from "../types.ts";
import type { Caller } from "./auth.ts";
import type { Infer, Schema } from "./schema.ts";
import type { View } from "./views.ts";

export type Method = "GET" | "POST" | "DELETE";

export interface ApiRequest<B = unknown, Q = Record<string, unknown>> {
	req: IncomingMessage;
	caller: Caller;
	ctx: Ctx;
	view: View;
	params: Record<string, string>;
	query: Q;
	body: B;
}

/** 路由表里的每一项都由服务器先鉴权再调用；处理器拿不到未鉴权的请求 */
export interface Route {
	method: Method;
	path: string;
	/** 缺省 = 不接受请求体（允许空对象） */
	body?: Schema<unknown>;
	query?: Record<string, Schema<unknown>>;
	handler: (request: ApiRequest) => unknown;
	/** 编排器命令自带幂等；不经它们（或它们会把记忆正文缓存下来）的写接口在路由层记账 */
	idem?: Idempotent;
	/** 配置性操作：执行成功后在同一个事务里记一条管理审计 */
	audit?: (request: ApiRequest, out: unknown) => { action: string; target: string; detail?: Record<string, unknown> };
	/** 缺省 256 KiB；只有导入类接口放宽 */
	maxBytes?: number;
}

export interface Idempotent {
	/** 从响应里取出要记下的部分 */
	keep(out: unknown): unknown;
	/** 用记下的部分重建响应 */
	restore(request: ApiRequest, kept: unknown): unknown;
}

type Shape = Record<string, Schema<unknown>>;

export function route<B = undefined, Q extends Shape = Record<never, never>>(
	method: Method,
	path: string,
	spec: { body?: Schema<B>; query?: Q; maxBytes?: number },
	handler: (request: ApiRequest<B, Infer<Q>>) => unknown,
): Route {
	return { method, path, ...spec, handler: handler as Route["handler"] };
}

/** 字面段优先于参数段：/memories/export 不会被 /memories/:id 抢走 */
export function matchPath(routes: readonly Route[], pathname: string): { routes: Route[]; params: Record<string, string> } | undefined {
	const parts = pathname.split("/");
	let best: { routes: Route[]; params: Record<string, string>; wild: number } | undefined;
	for (const candidate of routes) {
		const pattern = candidate.path.split("/");
		if (pattern.length !== parts.length) continue;
		const params: Record<string, string> = {};
		let wild = 0;
		const ok = pattern.every((segment, i) => {
			const part = parts[i]!;
			if (!segment.startsWith(":")) return segment === part;
			wild++;
			try {
				params[segment.slice(1)] = decodeURIComponent(part);
			} catch {
				return false;
			}
			return part.length > 0 && part.length <= 256;
		});
		if (!ok) continue;
		if (!best || wild < best.wild) best = { routes: [candidate], params, wild };
		else if (wild === best.wild) best.routes.push(candidate);
	}
	return best;
}
