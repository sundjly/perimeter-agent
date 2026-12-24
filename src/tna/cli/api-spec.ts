/** 命令行要的只是每条接口的参数结构：直接建一遍路由表，处理器永远不会被调用，所以依赖都给占位的。 */
import type { Route } from "../api/router.ts";
import { enterpriseRoutes } from "../api/routes-enterprise.ts";
import { governanceRoutes } from "../api/routes-governance.ts";
import { integrationRoutes } from "../api/routes-integrations.ts";
import { learningRoutes } from "../api/routes-learning.ts";
import { memoryRoutes } from "../api/routes-memory.ts";
import { reviewRoutes } from "../api/routes-review.ts";
import { sessionRoutes, taskRoutes } from "../api/routes-tasks.ts";
import { deviceRoutes } from "../api/routes-devices.ts";
import { traceRoutes } from "../api/routes-trace.ts";

const stub: never = new Proxy(() => {}, { get: () => stub, apply: () => stub }) as never;

let table: Map<string, Route> | undefined;
export function apiRoutes(): Map<string, Route> {
	return table ??= new Map([
		...taskRoutes(stub, stub, 0), ...memoryRoutes(stub), ...governanceRoutes(stub, [], stub, Date.now, stub), ...enterpriseRoutes(stub, stub, stub, [], Date.now, stub, () => [], ""),
		...traceRoutes(stub, stub, stub, Date.now), ...learningRoutes(stub, stub), ...integrationRoutes(undefined), ...reviewRoutes(stub, stub, undefined, stub), ...deviceRoutes(stub, stub, stub), ...sessionRoutes(stub, stub),
	].map((r) => [`${r.method} ${r.path}`, r]));
}
