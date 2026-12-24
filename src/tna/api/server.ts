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
import { isPrivate, machineName, remoteHostOk } from "../devices/network.ts";
import { RemoteAccess } from "../devices/remote.ts";
import { Devices, PLATFORMS } from "../devices/store.ts";
import { type AuthConfig, type Caller, type Channel, Gate, NATIVE, sessionCookie } from "./auth.ts";
import { type HookSource, Scheduler, type ScheduleTrigger, Webhooks } from "./hooks.ts";
import { AdminAudit } from "../enterprise/audit.ts";
import { Enterprise, type EnterpriseOptions } from "../enterprise/index.ts";
import { looksLikeToken, TOKEN_ROUTES } from "../enterprise/tokens.ts";
import { handleRpc, SUPPORTED_PROTOCOLS, ToolError } from "../mcp/server.ts";
import { errorBody, HttpError, notFound, parseJson, readBody, Reply, requireJsonType, sendJson } from "./http.ts";
import { type ApiRequest, type Idempotent, matchPath, type Route } from "./router.ts";
import { memoryQuality } from "./metrics/collect.ts";
import { governanceRoutes } from "./routes-governance.ts";
import { enterpriseRoutes } from "./routes-enterprise.ts";
import { deviceRoutes } from "./routes-devices.ts";
import { type IntegrationsPort, integrationRoutes } from "./routes-integrations.ts";
import { withCalibration } from "./calibration-routes.ts";
import { learningRoutes } from "./routes-learning.ts";
import { memoryRoutes } from "./routes-memory.ts";
import { reviewRoutes, type ReviewServices, SANDBOX_PREFIX, SandboxPages } from "./routes-review.ts";
import { sessionRoutes, taskRoutes } from "./routes-tasks.ts";
import { traceRoutes } from "./routes-trace.ts";
import { RequestStats } from "./request-stats.ts";
import { invalid, obj, oneOf, str } from "./schema.ts";
import { STREAM_LIMITS, StreamHub, type StreamLimits } from "./sse.ts";
import { serveStatic } from "./static.ts";
import { View } from "./views.ts";

export type { AuthConfig } from "./auth.ts";
export type { HookSource, ScheduleTrigger } from "./hooks.ts";
export type { TnaAppPort } from "./app-port.ts";

export const API_PREFIX = "/api/v1";
const LOOPBACK = new Set(["127.0.0.1", "::1", "localhost"]);
const EMPTY = obj({});
const PAIR = obj({ code: str(40), name: str(60), platform: oneOf(PLATFORMS) });
/** 打开网页时直接去哪一页；只收本站的 hash 路由 */
const PAGE = /^#\/[\w\-./%~]{0,300}$/;
const NONCE = /^[A-Za-z0-9_-]{16,128}$/;
/** 设备通道上能到的地址；webhook、MCP 和命令行登录都不从这里走 */
const REMOTE_AUTH = new Set(["/auth/config", "/auth/device", "/auth/hello", "/auth/web"]);
/** 生产部署里再常用的设备也要隔这么久重新配对 */
const DEVICE_MAX_MS = 90 * 86_400_000;
const REDEEM = obj({ code: str(64), verifier: str(128) });

export interface TnaServerOptions {
	app: TnaAppPort;
	db: TnaDb;
	auth: AuthConfig;
	/** 授权作用域按「仓库 → 全部所属项目」判断，只看调用者可见的项目不够 */
	tenants: readonly TenantConfig[];
	webRoot: string;
	/** `tna try`：示例仓库加照剧本走的 agent */
	practice?: boolean;
	hooks?: Record<string, HookSource>;
	schedules?: readonly ScheduleTrigger[];
	/** 代码托管、需求工具与发布；不给就没有这些接口 */
	integrations?: IntegrationsPort;
	/** production 必填：精确 https origin */
	allowedOrigins?: readonly string[];
	timeouts?: { headersMs?: number; requestMs?: number; handlerMs?: number; scheduleTickMs?: number };
	stream?: Partial<StreamLimits>;
	/** 计费、出站 webhook 等企业能力 */
	enterprise?: EnterpriseOptions;
	log?: (line: string) => void;
	/** 活预览、接管路径与推送；不给就没有这些能力 */
	review?: ReviewServices;
	/** 与推送共用一份；缺省自建 */
	devices?: Devices;
}

export interface TnaServer {
	listen(port?: number, host?: string): Promise<void>;
	close(): Promise<void>;
	readonly port: number;
	/** 路由表（路径不含 /api/v1） */
	readonly routes: readonly Route[];
	readonly enterprise: Enterprise;
	/** 立即检查一次定时触发 */
	runSchedules(): Promise<void>;
}

/** 服务端与推送要用同一份，所以装配处可以先建好传进来 */
export function createDevices(db: TnaDb, auth: Pick<AuthConfig, "mode">): Devices {
	return new Devices(db, new AdminAudit(db), auth.mode === "production" ? { maxAgeMs: DEVICE_MAX_MS } : {});
}

export function createTnaServer(options: TnaServerOptions): TnaServer {
	const { app, db } = options;
	const log = options.log ?? ((line: string) => console.error(line));
	const now = () => db.clock.now();
	const enterprise = new Enterprise(db, app.store, options.tenants, options.enterprise, log);
	const devices = options.devices ?? createDevices(db, options.auth);
	const gate = new Gate(options.auth, options.allowedOrigins, enterprise.tokens, devices);
	const remote = new RemoteAccess(devices, () => serve("remote"), () => serve("tunnel"), { log, ...(options.auth.mode === "production" ? { origins: options.allowedOrigins ?? [] } : {}) });
	const webhooks = new Webhooks(app, options.hooks ?? {}, now, options.integrations);
	const scheduler = new Scheduler(db, app, options.schedules ?? [], log);
	const stream = new StreamHub(app, { ...STREAM_LIMITS, ...options.stream }, log);
	const stats = new RequestStats(now());
	const handlerMs = options.timeouts?.handlerMs ?? 60_000;
	const { learning } = app;
	const pages = new SandboxPages(db);
	const base: Route[] = [
		...taskRoutes(app, db, Math.min(10_000, handlerMs / 2), (r) => (app.isAdmin(r.ctx) ? enterprise.alert(r.ctx.tenantId) : undefined), options.practice),
		...memoryRoutes(app),
		...governanceRoutes(app, options.tenants, stream, now, {
			db, baselines: enterprise.baselines, sizes: enterprise.sizes,
			...(options.enterprise?.hourlyRateUsd === undefined ? {} : { hourlyRateUsd: options.enterprise.hourlyRateUsd }),
			memoryQuality: memoryQuality(db),
		}),
		...enterpriseRoutes(app, db, enterprise, options.tenants, now, log, () => routes, API_PREFIX),
		...traceRoutes(app, db, stats, now),
		...(learning ? learningRoutes(app, learning) : []),
		...integrationRoutes(options.integrations),
		...reviewRoutes(app, db, options.review, pages),
		...deviceRoutes(app, devices, remote),
		...sessionRoutes((r) => gate.login(r.req, r.caller), (r) => gate.logout(r.caller), (r) => (r.caller.sid === undefined ? undefined : gate.oidc?.logoutUrl(r.caller.sid)), (r, challenge) => gate.grantCli(r.caller, challenge)),
	];
	const routes = learning ? withCalibration(base, learning.calibration, now) : base;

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

	/** 只列出来的接口能用令牌调；没列的（确认、验收、授权……）说清楚要本人来做 */
	function requireScope(route: Route, caller: Caller): void {
		if (!caller.access) return;
		const scope = TOKEN_ROUTES[`${route.method} ${route.path}`];
		if (scope === undefined) throw new HttpError(403, "forbidden", "访问令牌不能做这件事，需要本人在界面上操作");
		if (!caller.access.scopes.includes(scope)) throw new HttpError(403, "forbidden", `访问令牌缺少 ${scope} 作用域`);
	}

	interface Call { method: string; path: string; search: URLSearchParams; key: string | string[] | undefined; body: (route: Route) => Promise<unknown> }

	/** 路由匹配、校验、幂等、执行：HTTP 与 MCP 共用同一条路，权限规则只有一份 */
	async function invoke(req: IncomingMessage, caller: Caller, call: Call, label: { route: string }): Promise<unknown> {
		const match = matchPath(routes, call.path);
		if (!match) throw notFound();
		const route = match.routes.find((r) => r.method === call.method);
		if (!route) throw new HttpError(405, "invalid_input", "不支持的请求方法", { allow: match.routes.map((r) => r.method).join(", ") });
		label.route = route.path;
		requireScope(route, caller);

		const query: Record<string, unknown> = {};
		for (const key of new Set(call.search.keys())) {
			const values = call.search.getAll(key);
			if (!route.query || !Object.hasOwn(route.query, key) || values.length > 1) invalid("查询参数", "不认识或重复");
			query[key] = values[0];
		}
		const parsedQuery = obj(route.query ?? {})(query, "");

		let body: unknown;
		if (call.method === "POST") {
			const value = await call.body(route);
			body = route.body ? route.body(value, "") : void (value === undefined || EMPTY(value, ""));
		}

		const ctx = { ...caller.ctx };
		const { key } = call;
		if (call.method !== "GET" && call.method !== "HEAD" && key !== undefined) {
			if (typeof key !== "string" || !/^[\x21-\x7e]{1,128}$/.test(key)) invalid("Idempotency-Key", "必须是 1 到 128 个可见字符");
			// 幂等记录按操作者（含经手的令牌）与端点隔开，别人用同一个键碰不到
			ctx.idempotencyKey = `api:${sha256(`${ctx.actor.via ?? ctx.actor.id}\0${call.method}\0${call.path}\0${key}`)}`;
		}

		const { idem } = route;
		const ledgerKey = idem ? ctx.idempotencyKey : undefined;
		// 路由层记账的请求不再把键传下去，下层就不会另存一份完整结果
		if (idem) delete ctx.idempotencyKey;
		const request = { req, caller, ctx, view: new View(app, ctx), params: match.params, query: parsedQuery, body };
		const { audit } = route;
		const run = audit ? () => db.tx(() => {
			const out = route.handler(request);
			const { action, target, detail } = audit(request, out);
			enterprise.audit.record(ctx, action, target, detail);
			return out;
		}) : () => route.handler(request);
		return withDeadline(idem && ledgerKey !== undefined ? once(idem, { ...request, handler: run }, ledgerKey) : run());
	}

	async function api(req: IncomingMessage, res: ServerResponse, url: URL, label: { route: string }, channel: Channel): Promise<void> {
		const caller = await gate.authenticate(req, req.method !== "GET" && req.method !== "HEAD", channel);
		// 网页会话一直在用就一直续，不用每 30 天重新扫码
		if (caller.device && caller.sid !== undefined && url.pathname === `${API_PREFIX}/me`) res.setHeader("set-cookie", gate.deviceCookie(caller.device.id, secure()));
		const out = await invoke(req, caller, {
			method: req.method!, path: url.pathname.slice(API_PREFIX.length), search: url.searchParams, key: req.headers["idempotency-key"],
			body: async (route) => {
				const raw = await readBody(req, route.maxBytes);
				if (raw.length === 0) return undefined;
				requireJsonType(req);
				return parseJson(raw);
			},
		}, label);
		if (out instanceof Reply) out.send(res);
		else sendJson(res, 200, out);
	}

	/** MCP 的 streamable HTTP：无状态，一问一答，不开服务端推送流 */
	async function mcp(req: IncomingMessage, res: ServerResponse, label: { route: string }): Promise<void> {
		if (req.method !== "POST") throw new HttpError(405, "invalid_input", "不支持的请求方法", { allow: "POST" });
		label.route = "/mcp";
		// 只认访问令牌：人的登录凭证交给 agent，等于让它能替人验收
		if (!looksLikeToken((req.headers.authorization ?? "").replace(/^Bearer /, ""))) throw new HttpError(401, "unauthenticated", "请用访问令牌连接", { "www-authenticate": "Bearer" });
		// 规范要求校验 Origin，防浏览器里的恶意网页借 DNS 重绑定来调
		if (!gate.originAllowed(req)) throw new HttpError(403, "forbidden", "来源不被允许");
		const version = req.headers["mcp-protocol-version"];
		if (version !== undefined && !SUPPORTED_PROTOCOLS.has(String(version))) throw new HttpError(400, "invalid_input", "不支持的 MCP 协议版本");
		const caller = await gate.authenticate(req, true);
		requireJsonType(req);
		const message = parseJson(await readBody(req));
		const out = await handleRpc(message, {
			call: async (method, target, body) => {
				const url = new URL(`http://tna${target}`);
				try {
					// 走一遍 JSON，和 HTTP 客户端拿到的完全一样
					return JSON.parse(JSON.stringify(await invoke(req, caller, { method, path: url.pathname, search: url.searchParams, key: undefined, body: () => Promise.resolve(body) }, { route: "" }))) as unknown;
				} catch (err) {
					const known = errorBody(err);
					if (known) throw new ToolError(known.message);
					log(`[tna-mcp] ${err instanceof Error ? err.name : typeof err}`);
					throw err;
				}
			},
		});
		if (out) sendJson(res, 200, out);
		else res.writeHead(202).end();
	}

	/** 登录前就要能访问的三个地址；没配 OIDC 时后两个不存在 */
	async function login(req: IncomingMessage, res: ServerResponse, url: URL, label: { route: string }, channel: Channel): Promise<void> {
		if (req.method !== "GET") throw new HttpError(405, "invalid_input", "不支持的请求方法", { allow: "GET" });
		label.route = url.pathname;
		if (url.pathname === "/auth/config") return sendJson(res, 200, { oidc: gate.oidc !== undefined, ...(channel === "main" ? {} : { pairing: true }) });
		if (!gate.oidc) throw notFound();
		const { location, cookies } = url.pathname === "/auth/oidc/login" ? await gate.oidc.begin(url.searchParams.get("return")) : await gate.oidc.finish(req, url.searchParams, sessionCookie);
		res.writeHead(303, { location, "set-cookie": cookies }).end();
	}

	const secure = (): boolean => options.auth.mode === "production" || remote.proxied;
	const identity = () => ({ id: devices.serverId, name: machineName(), urls: remote.status().addresses });

	/** 配对、认人、给内嵌网页登录：都发生在设备有会话之前 */
	async function deviceAuth(req: IncomingMessage, res: ServerResponse, url: URL, label: { route: string }): Promise<void> {
		label.route = url.pathname;
		const method = url.pathname === "/auth/device" ? "POST" : "GET";
		if (req.method !== method) throw new HttpError(405, "invalid_input", "不支持的请求方法", { allow: method });
		if (url.pathname === "/auth/hello") {
			const [device = "", nonce = ""] = [url.searchParams.get("device") ?? "", url.searchParams.get("nonce") ?? ""];
			if (!NONCE.test(nonce) || device.length > 64) invalid("查询参数", "不合法");
			return sendJson(res, 200, { server: devices.serverId, proof: devices.prove(device, nonce) });
		}
		if (url.pathname === "/auth/device") {
			if (!gate.sameOrigin(req)) throw new HttpError(403, "forbidden", "来源不被允许");
			requireJsonType(req);
			const { device, credential } = devices.redeem(PAIR(parseJson(await readBody(req)), ""));
			// 浏览器里不留凭证，只给页面读不到的 cookie
			if (!NATIVE.has(device.platform)) return sendJson(res, 200, { device, server: identity() }, { "set-cookie": gate.deviceCookie(device.id, secure()) });
			return sendJson(res, 200, { device, credential, server: identity() });
		}
		// 别的网站不能把人带进来登录成另一个身份；应用打开内嵌网页时没有来源页
		const site = req.headers["sec-fetch-site"];
		if (site !== undefined && site !== "none" && site !== "same-origin") throw new HttpError(403, "forbidden", "来源不被允许");
		const to = url.searchParams.get("to") ?? "";
		const deviceId = devices.redeemWeb(url.searchParams.get("code") ?? "");
		// 过期的 code 也送到页面：那里会说清楚要重新登录，应用收到后换一个新的
		res.writeHead(303, { location: `/tna/${PAGE.test(to) ? to : ""}`, ...(deviceId ? { "set-cookie": gate.deviceCookie(deviceId, secure()) } : {}) }).end();
	}

	async function dispatch(req: IncomingMessage, res: ServerResponse, label: { route: string }, channel: Channel): Promise<void> {
		res.setHeader("cache-control", "no-store");
		res.setHeader("x-content-type-options", "nosniff");
		res.setHeader("referrer-policy", "no-referrer");
		res.setHeader("x-frame-options", "DENY");
		res.setHeader("content-security-policy", "default-src 'none'; frame-ancestors 'none'");
		// 路由器把端口映射到公网、或手机流量绕回来的，到这里为止
		if (channel === "remote" && !isPrivate(req.socket.remoteAddress ?? "")) throw new HttpError(403, "forbidden", "只接受同一网络里的设备");
		// 隧道里的 Host 是解密的那一段填的
		if (channel !== "tunnel" && !(channel === "remote" ? remoteHostOk(req.headers.host, remote.hosts) : gate.hostOk(req))) throw new HttpError(421, "forbidden", "请求的 Host 不被接受");
		// 拼接而不是相对解析："//x/y" 不能被当成另一个主机
		if (!req.url?.startsWith("/") || !URL.canParse(`http://tna${req.url}`)) invalid("请求路径", "不合法");
		const url = new URL(`http://tna${req.url}`);
		const path = url.pathname;

		if (path === API_PREFIX || path.startsWith(`${API_PREFIX}/`)) return api(req, res, url, label, channel);
		if (REMOTE_AUTH.has(path) && path !== "/auth/config") return deviceAuth(req, res, url, label);
		if (channel !== "main" && !REMOTE_AUTH.has(path) && /^\/(hooks|mcp|auth)(\/|$)/.test(path)) throw notFound();
		const hook = /^\/hooks\/([^/]+)$/.exec(path);
		if (hook) {
			if (req.method !== "POST") throw new HttpError(405, "invalid_input", "不支持的请求方法", { allow: "POST" });
			label.route = "/hooks/:source";
			return sendJson(res, 202, await withDeadline(webhooks.handle(hook[1]!, req)));
		}
		if (path === "/mcp") return mcp(req, res, label);
		if (path === "/auth/cli") {
			if (req.method !== "POST") throw new HttpError(405, "invalid_input", "不支持的请求方法", { allow: "POST" });
			label.route = path;
			// 命令行不带 Origin；带了就是网页，哪怕是本站的也不该来这里
			if (req.headers.origin !== undefined) throw new HttpError(403, "forbidden", "来源不被允许");
			requireJsonType(req);
			const { code, verifier } = REDEEM(parseJson(await readBody(req)), "");
			return sendJson(res, 200, { session: gate.redeemCli(code, verifier) });
		}
		if (path === "/auth/config" || path === "/auth/oidc/login" || path === "/auth/oidc/callback") return login(req, res, url, label, channel);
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

	const serve = (channel: Channel) => {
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
			void dispatch(req, res, label, channel).catch((err: unknown) => fail(req, res, err, label));
		});
		server.maxConnections = channel === "remote" ? 200 : 1_000;
		server.maxHeadersCount = 100;
		return server;
	};
	const server = serve("main");

	return {
		routes,
		enterprise,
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
			enterprise.start();
			await remote.start((server.address() as AddressInfo).port);
		},
		runSchedules: () => scheduler.tick(),
		async close() {
			await scheduler.stop();
			await enterprise.stop();
			stream.close();
			await remote.close();
			if (!server.listening) return;
			const closed = new Promise<void>((resolve) => server.close(() => resolve()));
			server.closeIdleConnections();
			const force = setTimeout(() => server.closeAllConnections(), 1_000);
			await closed;
			clearTimeout(force);
		},
	};
}
