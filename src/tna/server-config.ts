/**
 * TNA 服务端配置：一个 JSON/YAML 文件描述部署，密钥只写环境变量名、不写值。
 * 启动时一次性严格校验（不认识的字段也算错），错误信息带字段路径。
 */
import { existsSync, readFileSync, statSync } from "node:fs";
import { dirname, join, resolve } from "node:path";
import { parse as parseYaml } from "yaml";
import { PolicyEngine } from "../policy/engine.ts";
import type { HookSource, ScheduleTrigger } from "./api/hooks.ts";
import { INPUT_LIMITS, type ProjectConfig, type TenantConfig } from "./orchestrator/commands.ts";
import type { EvidenceConfig, PerfConfig, PreviewConfig } from "./evidence/ports.ts";
import type { ModelClientConfig } from "./orchestrator/model-client.ts";
import type { PriceTable } from "./orchestrator/ports.ts";
import type { PushConfig } from "./push/service.ts";
import { vapidFrom } from "./push/webpush.ts";
import type { AutonomyLevel } from "./types.ts";

export class ConfigError extends Error {
	constructor(path: string, why: string) {
		super(`配置错误：${path || "（根）"} ${why}`);
		this.name = "ConfigError";
	}
}

export type ServerAuth =
	| { mode: "demo"; token: string; tenantId: string }
	| {
		mode: "production";
		issuer: string;
		audience: string;
		jwksUrl: string;
		algorithms?: string[];
		groupsClaim?: string;
		/** IdP 组 → 租户；按组名排序取第一个命中 */
		groupTenants: Record<string, string>;
	};

export interface ServerConfig {
	listen: { host: string; port: number; allowedOrigins: string[]; allowedHosts?: string[] };
	db: string;
	policy: PolicyEngine;
	auth: ServerAuth;
	gateway: {
		url: string;
		workspaceRoot: string;
		stateDir?: string;
		serviceActor: string;
		/** demo：共享 token（代人批复时自报其名）；production：服务凭证 + 能批复的人各自的凭证 */
		credentials: { mode: "demo"; token: string } | { mode: "production"; bearer: string; approvers: Record<string, string> };
		connectTimeoutMs: number;
		stallTimeoutMs: number;
		prices?: PriceTable;
	};
	executorModel: string;
	models: { drafter?: ModelClientConfig; attribution?: ModelClientConfig; verifier: { same?: ModelClientConfig; different: ModelClientConfig } };
	scheduler: {
		slots?: number; interruptLimit?: number; requireTwoPeople?: boolean;
		checkTimeoutMs?: number; modelTimeoutMs?: number; sweepMs?: number;
	};
	tenants: TenantConfig[];
	/** 仓库 id → 本地 source（全局唯一） */
	repos: Record<string, { source?: string }>;
	webhooks: Record<string, HookSource>;
	schedules: ScheduleTrigger[];
	push?: PushConfig;
	/** 活预览同时最多几个、闲置多久自动停 */
	previews: { max?: number; idleMs?: number };
}

type Obj = Record<string, unknown>;
const LOOPBACK = new Set(["127.0.0.1", "::1", "localhost"]);
const LEVELS: readonly AutonomyLevel[] = ["L0", "L1", "L2", "L3", "L4"];
const ID = /^[A-Za-z0-9_-]{1,64}$/;
/** 常见的把密钥直接写进配置的字段名 */
const INLINE_SECRET = /^(token|secret|apikey|api_key|bearer|password|key)$/i;

const join_ = (path: string, key: string): string => (path ? `${path}.${key}` : key);
const fail = (path: string, why: string): never => { throw new ConfigError(path, why); };

/** 一个对象节点：读过的键记下来，结束时多出来的就是写错的字段 */
class Node {
	readonly path: string;
	#value: Obj;
	#seen = new Set<string>();

	constructor(value: unknown, path: string) {
		if (value === null || typeof value !== "object" || Array.isArray(value)) fail(path, value === undefined ? "缺失" : "必须是对象");
		this.path = path;
		this.#value = value as Obj;
	}

	at(key: string): string {
		return join_(this.path, key);
	}

	raw(key: string): unknown {
		this.#seen.add(key);
		return Object.hasOwn(this.#value, key) ? this.#value[key] ?? undefined : undefined;
	}

	keys(): string[] {
		return Object.keys(this.#value);
	}

	str(key: string, fallback?: string): string {
		const v = this.raw(key) ?? fallback;
		if (v === undefined) return fail(this.at(key), "缺失");
		if (typeof v !== "string" || !v.trim()) return fail(this.at(key), "必须是非空字符串");
		return v;
	}

	optStr(key: string): string | undefined {
		return this.raw(key) === undefined ? undefined : this.str(key);
	}

	id(key: string): string {
		const v = this.str(key);
		return ID.test(v) ? v : fail(this.at(key), "只能含字母、数字、_、-，最长 64");
	}

	num(key: string, fallback: number | undefined, min: number, max = Number.MAX_SAFE_INTEGER): number {
		const v = this.raw(key) ?? fallback;
		if (v === undefined) return fail(this.at(key), "缺失");
		if (typeof v !== "number" || !Number.isFinite(v) || v < min || v > max) return fail(this.at(key), `必须是 ${min} 到 ${max} 之间的数字`);
		return v;
	}

	optInt(key: string, min: number, max?: number): number | undefined {
		if (this.raw(key) === undefined) return undefined;
		const v = this.num(key, undefined, min, max);
		return Number.isInteger(v) ? v : fail(this.at(key), "必须是整数");
	}

	bool(key: string): boolean | undefined {
		const v = this.raw(key);
		if (v !== undefined && typeof v !== "boolean") fail(this.at(key), "必须是 true 或 false");
		return v as boolean | undefined;
	}

	list<T>(key: string, map: (item: unknown, path: string) => T, opts: { required?: boolean } = {}): T[] {
		const v = this.raw(key);
		if (v === undefined) return opts.required ? fail(this.at(key), "缺失") : [];
		if (!Array.isArray(v)) return fail(this.at(key), "必须是数组");
		if (opts.required && v.length === 0) return fail(this.at(key), "至少要有一项");
		return v.map((item, i) => map(item, `${this.at(key)}[${i}]`));
	}

	strings(key: string, opts: { required?: boolean } = {}): string[] {
		return this.list(key, (item, path) => (typeof item === "string" && item.trim() ? item : fail(path, "必须是非空字符串")), opts);
	}

	node(key: string): Node {
		return new Node(this.raw(key), this.at(key));
	}

	optNode(key: string): Node | undefined {
		return this.raw(key) === undefined ? undefined : this.node(key);
	}

	done(): void {
		for (const key of this.keys()) {
			if (this.#seen.has(key)) continue;
			fail(this.at(key), INLINE_SECRET.test(key) ? `密钥不能写在配置里，请改用 ${key}Env 给出环境变量名` : "是不认识的字段");
		}
	}
}

function url(n: Node, key: string, protocols: string[]): string {
	const v = n.str(key);
	if (!URL.canParse(v)) return fail(n.at(key), "不是合法的 URL");
	const u = new URL(v);
	if (!protocols.includes(u.protocol)) return fail(n.at(key), `协议只能是 ${protocols.join(" / ")}`);
	if (u.username || u.password) return fail(n.at(key), "URL 里不能带凭据");
	return v;
}

function prices(n: Node | undefined): PriceTable | undefined {
	if (!n) return undefined;
	const out = { inputPerMTok: n.num("inputPerMTok", undefined, 0), outputPerMTok: n.num("outputPerMTok", undefined, 0), cacheReadPerMTok: n.num("cacheReadPerMTok", 0, 0) };
	n.done();
	return out;
}

/** 仓库的 setup / preview / perf（PRD R-3）；都没写返回 undefined */
function evidenceConfig(n: Node, allow: (at: string, command: string) => void): EvidenceConfig | undefined {
	const command = (from: Node, key: string): string => {
		const v = from.str(key);
		allow(from.at(key), v);
		return v;
	};
	const pagePath = (v: unknown, at: string): string => (typeof v === "string" && /^\/(?![/\\])[^\s]*$/.test(v) && v.length <= 500 ? v : fail(at, "必须是以 / 开头的页面路径"));
	const setup = n.raw("setup") === undefined ? undefined : command(n, "setup");
	const p = n.optNode("preview");
	let preview: PreviewConfig | undefined;
	if (p) {
		const address = p.str("url");
		const probe = address.replaceAll("{port}", "4173");
		if (!URL.canParse(probe)) fail(p.at("url"), "不是合法的 URL");
		const u = new URL(probe);
		if (u.protocol !== "http:" || !LOOPBACK.has(u.hostname.replace(/^\[|\]$/g, "")) || u.username || u.password) fail(p.at("url"), "只能是本机回环的 http 地址，如 http://127.0.0.1:{port}");
		if (u.pathname !== "/" || u.search || u.hash) fail(p.at("url"), "不带路径；页面写在 paths 里");
		const paths = p.list("paths", pagePath, { required: true });
		if (paths.length > 20) fail(p.at("paths"), "最多 20 个页面");
		const viewports = p.list("viewports", (v, at) => {
			const node = new Node(v, at);
			const out = { width: node.optInt("width", 200, 3840) ?? fail(node.at("width"), "缺失"), height: node.optInt("height", 200, 2160) ?? fail(node.at("height"), "缺失") };
			node.done();
			return out;
		});
		if (viewports.length > 4) fail(p.at("viewports"), "最多 4 种视口");
		const readyPath = p.raw("readyPath");
		const waitMs = p.optInt("waitMs", 0, 30_000);
		const readyTimeoutMs = p.optInt("readyTimeoutMs", 1000, 600_000);
		const always = p.bool("always");
		preview = {
			command: command(p, "command"), url: address, paths, ...(viewports.length ? { viewports } : {}),
			...(readyPath === undefined ? {} : { readyPath: pagePath(readyPath, p.at("readyPath")) }),
			...(waitMs === undefined ? {} : { waitMs }), ...(readyTimeoutMs === undefined ? {} : { readyTimeoutMs }), ...(always === undefined ? {} : { always }),
		};
		p.done();
	}
	const ids = new Set<string>();
	const perf = n.list("perf", (item, at): PerfConfig => {
		const c = new Node(item, at);
		const id = c.id("id");
		if (ids.has(id)) fail(c.at("id"), "性能检查 id 重复");
		ids.add(id);
		const size = c.optStr("size");
		if (size !== undefined && (size.startsWith("/") || size.split(/[\\/]/).includes(".."))) fail(c.at("size"), "必须是仓库内的相对目录");
		const run = c.raw("command") === undefined ? undefined : command(c, "command");
		if (size === undefined && run === undefined) fail(at, "command 与 size 至少要有一个");
		const better = c.str("better", "lower");
		if (better !== "lower" && better !== "higher") fail(c.at("better"), "只能是 lower 或 higher");
		const parseNode = c.optNode("parse");
		let parse: PerfConfig["parse"];
		if (parseNode) {
			if (size !== undefined) fail(parseNode.path, "体积检查直接数字节，不需要 parse");
			const regex = parseNode.optStr("regex");
			const json = parseNode.optStr("json");
			if ((regex === undefined) === (json === undefined)) fail(parseNode.path, "regex 与 json 必须且只能给一个");
			if (regex !== undefined) {
				let groups = 0;
				try {
					groups = new RegExp(`${regex}|`, "m").exec("")!.length - 1;
				} catch {
					fail(parseNode.at("regex"), "不是合法的正则表达式");
				}
				if (groups < 1) fail(parseNode.at("regex"), "要用一个括号圈出数值");
				parse = { regex };
			} else parse = { json: json! };
			parseNode.done();
		}
		const out: PerfConfig = {
			id, label: c.str("label", id), unit: size === undefined ? c.str("unit") : c.str("unit", "B"), better: better as PerfConfig["better"], tolerancePct: c.num("tolerancePct", 5, 0, 1000),
			...(run === undefined ? {} : { command: run }), ...(size === undefined ? {} : { size }), ...(parse ? { parse } : {}),
		};
		c.done();
		return out;
	});
	if (perf.length > 10) fail(n.at("perf"), "最多 10 项");
	return setup === undefined && !preview && perf.length === 0 ? undefined : { ...(setup === undefined ? {} : { setup }), ...(preview ? { preview } : {}), ...(perf.length ? { perf } : {}) };
}

export function parseServerConfig(input: unknown, env: NodeJS.ProcessEnv, baseDir: string): ServerConfig {
	const root = new Node(input, "");
	const path = (value: string) => resolve(baseDir, value);
	/** 读 xxxEnv 字段指向的环境变量 */
	const secret = (n: Node, key: string, minLength = 1): string => {
		const name = n.str(key);
		if (!/^[A-Za-z_][A-Za-z0-9_]*$/.test(name)) return fail(n.at(key), "必须是环境变量名（不是密钥本身）");
		const value = env[name];
		// 不回显名字：密钥被误填到这里时，它长得可能就像个变量名
		if (!value) return fail(n.at(key), "指向的环境变量没有设置");
		if (value.length < minLength) return fail(n.at(key), `指向的环境变量至少要 ${minLength} 个字符`);
		return value;
	};

	const listenNode = root.node("server");
	const listen = {
		host: listenNode.str("host", "127.0.0.1"),
		port: listenNode.num("port", 8788, 0, 65535),
		allowedOrigins: listenNode.strings("allowedOrigins"),
		...(listenNode.raw("allowedHosts") === undefined ? {} : { allowedHosts: listenNode.strings("allowedHosts", { required: true }) }),
	};
	listenNode.done();

	const db = path(root.str("db"));
	const policyFile = path(root.str("policyFile", join(import.meta.dirname, "../../config/policy.yaml")));
	let policy: PolicyEngine;
	try {
		policy = PolicyEngine.fromYaml(readFileSync(policyFile, "utf8"));
	} catch (err) {
		return fail("policyFile", `读不到或不合法：${err instanceof Error ? err.message : String(err)}`);
	}

	// ───── 租户与项目 ─────
	const repos: ServerConfig["repos"] = {};
	const unsourced: string[] = [];
	const tenantIds = new Set<string>();
	const tenants: TenantConfig[] = root.list("tenants", (item, at) => {
		const t = new Node(item, at);
		const tenantId = t.id("id");
		if (tenantIds.has(tenantId)) fail(t.at("id"), "租户 id 重复");
		tenantIds.add(tenantId);
		const projectIds = new Set<string>();
		const projects = t.list("projects", (raw, pat): ProjectConfig => {
			const p = new Node(raw, pat);
			const id = p.id("id");
			if (projectIds.has(id)) fail(p.at("id"), "项目 id 重复");
			projectIds.add(id);
			const projectRepos = p.list("repos", (r, rat) => {
				const n = new Node(r, rat);
				const repoId = n.id("id");
				// 执行端按仓库 id 找 source，自主授权按仓库 id 找项目：必须全局唯一
				if (Object.hasOwn(repos, repoId)) fail(n.at("id"), `仓库 id ${repoId} 重复（跨项目、跨租户也不能重名）`);
				const sourceText = n.optStr("source");
				if (sourceText === undefined) {
					unsourced.push(n.at("source"));
					repos[repoId] = {};
				} else {
					const source = path(sourceText);
					if (!existsSync(source) || !statSync(source).isDirectory()) fail(n.at("source"), `目录不存在：${source}`);
					if (!existsSync(join(source, ".git")) && !existsSync(join(source, "HEAD"))) fail(n.at("source"), "不是 git 仓库");
					repos[repoId] = { source };
				}
				const checkIds = new Set<string>();
				const checks = n.list("checks", (c, cat) => {
					const k = new Node(c, cat);
					const check = { id: k.id("id"), label: k.str("label"), command: k.str("command") };
					if (checkIds.has(check.id)) fail(k.at("id"), "检查 id 重复");
					checkIds.add(check.id);
					k.done();
					// 判据命令只有被策略明确放行才会执行，否则永远是「需要人判断」
					const verdict = policy.evaluate({ tool: "bash", command: check.command }, { repo: repoId, team: tenantId });
					if (verdict.decision !== "allow") fail(k.at("command"), `被策略拦截（${verdict.rule}），运行时不会执行`);
					return check;
				});
				const evidence = evidenceConfig(n, (at, command) => {
					const verdict = policy.evaluate({ tool: "bash", command }, { repo: repoId, team: tenantId });
					if (verdict.decision !== "allow") fail(at, `被策略拦截（${verdict.rule}），运行时不会执行`);
				});
				const repo = { id: repoId, name: n.str("name", repoId), checks, ...(evidence ? { evidence } : {}) };
				n.done();
				return repo;
			}, { required: true });
			const d = p.node("defaults");
			const b = d.node("budget");
			const budget = { timeMin: b.num("timeMin", undefined, 1), costUsd: b.num("costUsd", undefined, 0), interrupts: b.num("interrupts", undefined, 0) };
			b.done();
			const level = (n: Node, key: string, fallback?: string): AutonomyLevel => {
				const v = n.str(key, fallback);
				return LEVELS.find((l) => l === v) ?? fail(n.at(key), `只能是 ${LEVELS.join("、")}`);
			};
			const autonomy = level(d, "autonomy", "L2");
			d.done();
			const maxAutonomy = level(p, "maxAutonomy", autonomy);
			if (LEVELS.indexOf(autonomy) > LEVELS.indexOf(maxAutonomy)) fail(d.at("autonomy"), "不能高于项目的 maxAutonomy");
			const project: ProjectConfig = {
				id, name: p.str("name", id), owners: p.strings("owners", { required: true }), members: p.strings("members"),
				aliases: p.strings("aliases"), repos: projectRepos, taskTypes: p.strings("taskTypes", { required: true }),
				defaults: { budget, autonomy }, maxAutonomy,
			};
			p.done();
			return project;
		}, { required: true });
		const tenant = { id: tenantId, admins: t.strings("admins"), projects };
		t.done();
		return tenant;
	}, { required: true });
	// 没有 source 的仓库由网关按它唯一的 PERIMETER_REPO_URL 检出，多个就会拿到同一份代码
	if (unsourced.length > 1) fail(unsourced[1]!, "缺失：最多只有一个仓库可以不配 source（由网关检出）");

	const tenantRef = (n: Node, key: string): string => {
		const v = n.str(key);
		return tenantIds.has(v) ? v : fail(n.at(key), `没有这个租户：${v}`);
	};
	const projectRef = (n: Node, tenantId: string, key: string): string => {
		const v = n.str(key);
		return tenants.find((t) => t.id === tenantId)!.projects.some((p) => p.id === v) ? v : fail(n.at(key), `租户 ${tenantId} 下没有这个项目：${v}`);
	};

	// ───── 鉴权 ─────
	const a = root.node("auth");
	const mode = a.str("mode");
	let auth: ServerAuth;
	if (mode === "demo") {
		if (!LOOPBACK.has(listen.host)) fail("auth.mode", "demo 模式（共享 token + 自报身份）只能监听回环地址，server.host 请改回 127.0.0.1 或改用 production");
		auth = { mode, token: secret(a, "tokenEnv"), tenantId: tenantRef(a, "tenant") };
	} else if (mode === "production") {
		const groups = a.node("groupTenants");
		const groupTenants: Record<string, string> = {};
		for (const group of groups.keys()) groupTenants[group] = tenantRef(groups, group);
		if (Object.keys(groupTenants).length === 0) fail("auth.groupTenants", "至少要映射一个组");
		const algorithms = a.strings("algorithms");
		const groupsClaim = a.optStr("groupsClaim");
		auth = {
			mode, issuer: a.str("issuer"), audience: a.str("audience"), jwksUrl: url(a, "jwksUrl", ["https:"]), groupTenants,
			...(algorithms.length ? { algorithms } : {}), ...(groupsClaim ? { groupsClaim } : {}),
		};
		if (listen.allowedOrigins.length === 0) fail("server.allowedOrigins", "缺失：production 模式必须列出精确的 https origin");
		for (const [i, origin] of listen.allowedOrigins.entries()) {
			if (!URL.canParse(origin) || new URL(origin).origin !== origin || !origin.startsWith("https://") || origin.includes("*")) {
				fail(`server.allowedOrigins[${i}]`, "必须是精确的 https origin（不带路径与通配符）");
			}
		}
	} else return fail("auth.mode", "只能是 demo 或 production");
	a.done();

	// ───── 网关 ─────
	const g = root.node("gateway");
	const backend = g.str("backend");
	if (backend !== "local") fail("gateway.backend", "目前只支持 local（判据命令在 TNA 所在机器上、与网关共享的工作区里执行，没有隔离）");
	const c = g.node("credentials");
	let credentials: ServerConfig["gateway"]["credentials"];
	if (c.raw("tokenEnv") !== undefined) {
		credentials = { mode: "demo", token: secret(c, "tokenEnv") };
	} else {
		const bearer = secret(c, "bearerEnv");
		const approvers: Record<string, string> = {};
		const list = c.optNode("approverBearerEnvs");
		for (const actor of list?.keys() ?? []) approvers[actor] = secret(list!, actor);
		credentials = { mode: "production", bearer, approvers };
	}
	c.done();
	const gatewayPrices = prices(g.optNode("prices"));
	const stateDir = g.optStr("stateDir");
	const gateway: ServerConfig["gateway"] = {
		url: url(g, "url", ["http:", "https:", "ws:", "wss:"]),
		workspaceRoot: path(g.str("workspaceRoot")),
		serviceActor: g.str("serviceActor", "tna-service"),
		credentials,
		connectTimeoutMs: g.num("connectTimeoutMs", 15_000, 100, 600_000),
		stallTimeoutMs: g.num("stallTimeoutMs", 15 * 60_000, 1000, 24 * 3600_000),
		...(stateDir ? { stateDir: path(stateDir) } : {}),
		...(gatewayPrices ? { prices: gatewayPrices } : {}),
	};
	g.done();

	// ───── 模型 ─────
	const m = root.node("models");
	const endpoint = (n: Node): ModelClientConfig => {
		const p = prices(n.optNode("prices"));
		const stream = n.bool("stream");
		const timeoutMs = n.optInt("timeoutMs", 100);
		const out = {
			baseUrl: url(n, "baseUrl", ["http:", "https:"]), token: secret(n, "tokenEnv"), model: n.str("model"),
			...(p ? { prices: p } : {}), ...(stream === undefined ? {} : { stream }), ...(timeoutMs ? { timeoutMs } : {}),
		};
		n.done();
		return out;
	};
	const executor = m.node("executor");
	const executorModel = executor.str("model");
	executor.done();
	const v = m.node("verifier");
	const different = endpoint(v.node("different"));
	if (different.model === executorModel) fail("models.verifier.different.model", "必须与执行模型 models.executor.model 不同，否则高风险任务得不到独立验证");
	const same = v.optNode("same");
	const drafter = m.optNode("drafter");
	const attribution = m.optNode("attribution");
	const models: ServerConfig["models"] = {
		verifier: { different, ...(same ? { same: endpoint(same) } : {}) },
		...(drafter ? { drafter: endpoint(drafter) } : {}),
		...(attribution ? { attribution: endpoint(attribution) } : {}),
	};
	v.done();
	m.done();

	const s = root.optNode("scheduler");
	const scheduler: ServerConfig["scheduler"] = {};
	if (s) {
		const ints = [["slots", 1], ["interruptLimit", 0], ["checkTimeoutMs", 1000], ["modelTimeoutMs", 1000], ["sweepMs", 100]] as const;
		for (const [key, min] of ints) {
			const value = s.optInt(key, min);
			if (value !== undefined) scheduler[key] = value;
		}
		const two = s.bool("requireTwoPeople");
		if (two !== undefined) scheduler.requireTwoPeople = two;
		s.done();
	}

	const webhooks: Record<string, HookSource> = {};
	const hooks = root.optNode("webhooks");
	for (const name of hooks?.keys() ?? []) {
		if (!ID.test(name)) fail(`webhooks.${name}`, "来源名只能含字母、数字、_、-");
		const h = hooks!.node(name);
		const tenantId = tenantRef(h, "tenant");
		webhooks[name] = { secret: secret(h, "secretEnv", 16), tenantId, project: projectRef(h, tenantId, "project") };
		h.done();
	}

	const scheduleIds = new Set<string>();
	const schedules = root.list("schedules", (item, at): ScheduleTrigger => {
		const n = new Node(item, at);
		const tenantId = tenantRef(n, "tenant");
		const id = n.id("id");
		if (scheduleIds.has(`${tenantId}\0${id}`)) fail(n.at("id"), "定时触发 id 重复");
		scheduleIds.add(`${tenantId}\0${id}`);
		const everyMinutes = n.optInt("everyMinutes", 1);
		const daily = n.optStr("daily");
		const timeZone = n.optStr("timeZone");
		if ((everyMinutes === undefined) === (daily === undefined)) fail(at, "everyMinutes 与 daily 必须且只能给一个");
		if (daily !== undefined) {
			if (!/^([01]\d|2[0-3]):[0-5]\d$/.test(daily)) fail(n.at("daily"), "格式是 HH:MM");
			if (!timeZone) fail(n.at("timeZone"), "缺失：daily 必须指定时区");
			try {
				new Intl.DateTimeFormat("en-US", { timeZone });
			} catch {
				fail(n.at("timeZone"), `不认识的时区：${timeZone}`);
			}
		}
		const body = n.optStr("body");
		const title = n.str("title");
		// 与触发时的校验同一上限，否则启动正常、运行时次次失败
		if (title.length > INPUT_LIMITS.title) fail(n.at("title"), `最长 ${INPUT_LIMITS.title} 个字符`);
		if ((body?.length ?? 0) > INPUT_LIMITS.text) fail(n.at("body"), `最长 ${INPUT_LIMITS.text} 个字符`);
		const out: ScheduleTrigger = {
			id, tenantId, project: projectRef(n, tenantId, "project"), title,
			...(body ? { body } : {}), ...(everyMinutes === undefined ? { daily: daily!, timeZone: timeZone! } : { everyMinutes }),
		};
		n.done();
		return out;
	});
	const w = root.optNode("push");
	let push: PushConfig | undefined;
	if (w) {
		const subject = w.str("subject");
		// 推送服务出问题时按它联系你，格式不对有的厂商会直接拒收
		if (!/^mailto:[^\s@]+@[^\s@]+$/.test(subject) && !/^https:\/\/\S+$/.test(subject)) fail(w.at("subject"), "必须是 mailto: 或 https: 地址");
		const key = secret(w, "privateKeyEnv");
		const includeTitle = w.bool("includeTitle");
		try {
			push = { vapid: vapidFrom(key, subject), ...(includeTitle === undefined ? {} : { includeTitle }) };
		} catch {
			fail(w.at("privateKeyEnv"), "指向的环境变量不是合法的 VAPID 私钥；用 node src/tna/push/keygen.ts 生成");
		}
		w.done();
	}

	const l = root.optNode("previews");
	const previews: ServerConfig["previews"] = {};
	if (l) {
		const max = l.optInt("max", 1, 20);
		const idle = l.optInt("idleMinutes", 1, 24 * 60);
		if (max !== undefined) previews.max = max;
		if (idle !== undefined) previews.idleMs = idle * 60_000;
		l.done();
	}
	root.done();

	return { listen, db, policy, auth, gateway, executorModel, models, scheduler, tenants, repos, webhooks, schedules, previews, ...(push ? { push } : {}) };
}

export function loadServerConfig(file: string, env: NodeJS.ProcessEnv = process.env): ServerConfig {
	let data: unknown;
	try {
		// YAML 是 JSON 的超集
		data = parseYaml(readFileSync(file, "utf8"));
	} catch (err) {
		// 解析错误会回显原文片段，只留位置
		const where = err instanceof Error ? /at line \d+, column \d+/.exec(err.message)?.[0] : undefined;
		throw new ConfigError(file, existsSync(file) ? `解析失败${where ? `（${where}）` : ""}` : "文件不存在");
	}
	return parseServerConfig(data, env, dirname(resolve(file)));
}
