/**
 * TNA 的 HTTP 入口（docs/tna/http-api.md、技术方案 §8）。
 * /api/v1 下的每个请求都在路由匹配之前完成鉴权；例外只有 /hooks/:source（认签名）、静态页面与 /healthz。
 */
import { randomBytes } from "node:crypto";
import { createServer, type IncomingMessage, type ServerResponse } from "node:http";
import type { AddressInfo } from "node:net";
import { hashOf, sha256, TnaError, type TnaDb } from "../db.ts";
import type { TenantConfig } from "../orchestrator/commands.ts";
import type { TnaAppPort } from "./app-port.ts";
import { type AuthConfig, Gate } from "./auth.ts";
import { type HookSource, Scheduler, type ScheduleTrigger, Webhooks } from "./hooks.ts";
import { errorBody, HttpError, notFound, parseJson, readBody, Reply, requireJsonType, sendJson } from "./http.ts";
import { type ApiRequest, type Idempotent, matchPath, type Route } from "./router.ts";
import { governanceRoutes } from "./routes-governance.ts";
import { memoryRoutes } from "./routes-memory.ts";
import { reviewRoutes, type ReviewServices, SANDBOX_PREFIX, SandboxPages } from "./routes-review.ts";
import { sessionRoutes, taskRoutes } from "./routes-tasks.ts";
import { traceRoutes } from "./routes-trace.ts";
import { RequestStats } from "./request-stats.ts";
import { invalid, obj } from "./schema.ts";
import { STREAM_LIMITS, StreamHub, type StreamLimits } from "./sse.ts";
import { serveStatic } from "./static.ts";
import { View } from "./views.ts";

export type { AuthConfig } from "./auth.ts";
export type { HookSource, ScheduleTrigger } from "./hooks.ts";
export type { TnaAppPort } from "./app-port.ts";

export const API_PREFIX = "/api/v1";
const LOOPBACK = new Set(["127.0.0.1", "::1", "localhost"]);
const EMPTY = obj({});

export interface TnaServerOptions {
	app: TnaAppPort;
	db: TnaDb;
	auth: AuthConfig;
	/** 授权作用域按「仓库 → 全部所属项目」判断，只看调用者可见的项目不够 */
	tenants: readonly TenantConfig[];
	webRoot: string;
	hooks?: Record<string, HookSource>;
	schedules?: readonly ScheduleTrigger[];
	/** production 必填：精确 https origin */
	allowedOrigins?: readonly string[];
	timeouts?: { headersMs?: number; requestMs?: number; handlerMs?: number; scheduleTickMs?: number };
	stream?: Partial<StreamLimits>;
	log?: (line: string) => void;
	/** 活预览、接管路径与推送；不给就没有这些能力 */
	review?: ReviewServices;
}

export interface TnaServer {
	listen(port?: number, host?: string): Promise<void>;
	close(): Promise<void>;
	readonly port: number;
	/** 路由表（路径不含 /api/v1） */
	readonly routes: readonly Route[];
	/** 立即检查一次定时触发 */
	runSchedules(): Promise<void>;
}

export function createTnaServer(options: TnaServerOptions): TnaServer {
	const { app, db } = options;
	const log = options.log ?? ((line: string) => console.error(line));
	const now = () => db.clock.now();
	const gate = new Gate(options.auth, options.allowedOrigins);
	const webhooks = new Webhooks(app, options.hooks ?? {}, now);
	const scheduler = new Scheduler(db, app, options.schedules ?? [], log);
	const stream = new StreamHub(app, { ...STREAM_LIMITS, ...options.stream }, log);
	const stats = new RequestStats(now());
	const handlerMs = options.timeouts?.handlerMs ?? 60_000;
	const pages = new SandboxPages(db);
	const routes: Route[] = [
		...taskRoutes(app, db, Math.min(10_000, handlerMs / 2)),
		...memoryRoutes(app),
		...governanceRoutes(app, options.tenants, stream, now),
		...traceRoutes(app, db, stats, now),
		...reviewRoutes(app, db, options.review, pages),
		...(options.auth.mode === "production" ? sessionRoutes((r) => gate.login(r.req, r.caller), (r) => gate.logout(r.caller)) : []),
	];

	db.migrate([{
		id: "api-idem-1",
		sql: "CREATE TABLE tna_api_idem (tenant_id TEXT NOT NULL, key TEXT NOT NULL, hash TEXT NOT NULL, subject TEXT, result TEXT NOT NULL, PRIMARY KEY (tenant_id, key)) STRICT;",
	}]);
	/** 查账、执行、记账在同一个事务里；处理器必须是同步的 */
	const once = (idem: Idempotent, request: ApiRequest & { handler: () => unknown }, key: string): unknown => db.tx(() => {
		const { tenantId } = request.ctx;
		const hash = hashOf(request.body ?? null);
		const seen = db.get<{ hash: string; result: string }>("SELECT hash, result FROM tna_api_idem WHERE tenant_id=? AND key=?", tenantId, key);
		if (seen) {
			if (seen.hash !== hash) throw new TnaError("idempotency_mismatch", "同一幂等键对应了不同的内容");
			return idem.restore(request, JSON.parse(seen.result));
		}
		const out = request.handler();
		// 异步处理器会在提交之后才出错，还会把空对象记成结果：宁可当场失败
		if (out instanceof Promise) throw new Error("路由层记账只支持同步处理器");
		const subject = request.params.id ?? null;
		// 合规删除要删干净：连这条记忆上记过的请求指纹一起去掉
		if (request.req.method === "DELETE" && subject !== null) db.run("DELETE FROM tna_api_idem WHERE tenant_id=? AND (subject=? OR json_extract(result, '$.memoryId')=?)", tenantId, subject, subject);
		db.run("INSERT INTO tna_api_idem (tenant_id, key, hash, subject, result) VALUES (?,?,?,?,?)", tenantId, key, hash, subject, JSON.stringify(idem.keep(out)));
		return out;
	});

	/** 模型调用可能很慢：超时只结束响应，客户端凭同一幂等键重试 */
	const withDeadline = async (work: unknown): Promise<unknown> => {
		if (!(work instanceof Promise)) return work;
		let timer: NodeJS.Timeout | undefined;
		try {
			return await Promise.race([work, new Promise<never>((_, reject) => {
				timer = setTimeout(() => reject(new HttpError(503, "unavailable", "处理超时，请稍后重试")), handlerMs);
			})]);
		} finally {
			clearTimeout(timer);
		}
	};

	async function api(req: IncomingMessage, res: ServerResponse, url: URL, label: { route: string }): Promise<void> {
		const write = req.method !== "GET" && req.method !== "HEAD";
		const caller = await gate.authenticate(req, write);
		const match = matchPath(routes, url.pathname.slice(API_PREFIX.length));
		if (!match) throw notFound();
		const route = match.routes.find((r) => r.method === req.method);
		if (!route) throw new HttpError(405, "invalid_input", "不支持的请求方法", { allow: match.routes.map((r) => r.method).join(", ") });
		label.route = route.path;

		const query: Record<string, unknown> = {};
		for (const key of new Set(url.searchParams.keys())) {
			const values = url.searchParams.getAll(key);
			if (!route.query || !Object.hasOwn(route.query, key) || values.length > 1) invalid("查询参数", "不认识或重复");
			query[key] = values[0];
		}
		const parsedQuery = obj(route.query ?? {})(query, "");

		let body: unknown;
		if (req.method === "POST") {
			const raw = await readBody(req);
			if (raw.length > 0) requireJsonType(req);
			const value = raw.length > 0 ? parseJson(raw) : undefined;
			body = route.body ? route.body(value, "") : void (value === undefined || EMPTY(value, ""));
		}

		const ctx = { ...caller.ctx };
		const key = req.headers["idempotency-key"];
		if (write && key !== undefined) {
			if (typeof key !== "string" || !/^[\x21-\x7e]{1,128}$/.test(key)) invalid("Idempotency-Key", "必须是 1 到 128 个可见字符");
			// 幂等记录按操作者与端点隔开，别人用同一个键碰不到
			ctx.idempotencyKey = `api:${sha256(`${ctx.actor.id}\0${req.method}\0${url.pathname}\0${key}`)}`;
		}

		const { idem } = route;
		const ledgerKey = idem ? ctx.idempotencyKey : undefined;
		// 路由层记账的请求不再把键传下去，下层就不会另存一份完整结果
		if (idem) delete ctx.idempotencyKey;
		const request = { req, caller, ctx, view: new View(app, ctx), params: match.params, query: parsedQuery, body };
		const out = await withDeadline(idem && ledgerKey !== undefined
			? once(idem, { ...request, handler: () => route.handler(request) }, ledgerKey)
			: route.handler(request));
		if (out instanceof Reply) out.send(res);
		else sendJson(res, 200, out);
	}

	async function dispatch(req: IncomingMessage, res: ServerResponse, label: { route: string }): Promise<void> {
		res.setHeader("cache-control", "no-store");
		res.setHeader("x-content-type-options", "nosniff");
		res.setHeader("referrer-policy", "no-referrer");
		res.setHeader("x-frame-options", "DENY");
		res.setHeader("content-security-policy", "default-src 'none'; frame-ancestors 'none'");
		if (!gate.hostOk(req)) throw new HttpError(421, "forbidden", "请求的 Host 不被接受");
		// 拼接而不是相对解析："//x/y" 不能被当成另一个主机
		if (!req.url?.startsWith("/") || !URL.canParse(`http://tna${req.url}`)) invalid("请求路径", "不合法");
		const url = new URL(`http://tna${req.url}`);
		const path = url.pathname;

		if (path === API_PREFIX || path.startsWith(`${API_PREFIX}/`)) return api(req, res, url, label);
		const hook = /^\/hooks\/([^/]+)$/.exec(path);
		if (hook) {
			if (req.method !== "POST") throw new HttpError(405, "invalid_input", "不支持的请求方法", { allow: "POST" });
			label.route = "/hooks/:source";
			return sendJson(res, 202, await withDeadline(webhooks.handle(hook[1]!, req)));
		}
		if (req.method !== "GET" && req.method !== "HEAD") throw new HttpError(405, "invalid_input", "不支持的请求方法", { allow: "GET, HEAD" });
		if (path === "/healthz") {
			res.writeHead(200, { "content-type": "text/plain; charset=utf-8" }).end("ok");
			return;
		}
		if (path.startsWith(SANDBOX_PREFIX)) return pages.serve(res, path);
		serveStatic(options.webRoot, req, res, path);
	}

	function fail(req: IncomingMessage, res: ServerResponse, err: unknown, label: { route: string }): void {
		let known = errorBody(err);
		if (!known) {
			// 只记类型和调用栈位置：错误消息里可能带着请求体、凭据或记忆内容
			const frames = err instanceof Error ? (err.stack ?? "").split("\n").filter((l) => l.startsWith("    at ")).join("\n") : "";
			log(`[tna-api] 500 ${req.method} ${label.route} ${err instanceof Error ? err.name : typeof err} 请求 ${res.getHeader("x-request-id")}\n${frames}`);
			known = { status: 500, code: "unavailable", message: "服务器内部错误", headers: {} };
		}
		if (res.headersSent) {
			res.destroy();
			return;
		}
		// 拒绝时请求体可能还没读
		req.resume();
		sendJson(res, known.status, { error: { code: known.code, message: known.message } }, known.headers);
	}

	const server = createServer({
		headersTimeout: options.timeouts?.headersMs ?? 10_000,
		requestTimeout: options.timeouts?.requestMs ?? 15_000,
		keepAliveTimeout: 5_000,
		// 默认 30s 才扫一次超时，慢速连接会多占这么久
		connectionsCheckingInterval: Math.min(1_000, options.timeouts?.headersMs ?? 1_000),
		maxHeaderSize: 16 * 1024,
	}, (req, res) => {
		const label = { route: "-" };
		const started = performance.now();
		// 界面报错时带上它，就能在服务端日志里找到同一次请求
		res.setHeader("x-request-id", randomBytes(6).toString("hex"));
		// 事件流一直开着，它的「耗时」没有意义；没匹配到路由的不记，免得被扫描灌满
		res.on("finish", () => {
			if (label.route.startsWith("/") && label.route !== "/stream") stats.record(`${req.method} ${label.route}`, performance.now() - started, res.statusCode);
		});
		void dispatch(req, res, label).catch((err: unknown) => fail(req, res, err, label));
	});
	server.maxConnections = 1_000;
	server.maxHeadersCount = 100;

	return {
		routes,
		get port() {
			return (server.address() as AddressInfo | null)?.port ?? 0;
		},
		async listen(port = 0, host = "127.0.0.1") {
			if (options.auth.mode === "demo" && !LOOPBACK.has(host)) throw new Error("demo 模式（共享 token + 自报 actor）只能绑定回环地址");
			await new Promise<void>((resolve, reject) => {
				server.once("error", reject);
				server.listen(port, host, () => {
					server.off("error", reject);
					resolve();
				});
			});
			scheduler.start(options.timeouts?.scheduleTickMs ?? 30_000);
		},
		runSchedules: () => scheduler.tick(),
		async close() {
			await scheduler.stop();
			stream.close();
			if (!server.listening) return;
			const closed = new Promise<void>((resolve) => server.close(() => resolve()));
			server.closeIdleConnections();
			const force = setTimeout(() => server.closeAllConnections(), 1_000);
			await closed;
			clearTimeout(force);
		},
	};
}
