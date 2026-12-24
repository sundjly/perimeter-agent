/**
 * TNA 服务端配置：一个 JSON/YAML 文件描述部署，密钥只写环境变量名、不写值。
 * 启动时一次性严格校验（不认识的字段也算错），错误信息带字段路径。
 */
import { existsSync, readFileSync, statSync } from "node:fs";
import { dirname, join, resolve } from "node:path";
import { parse as parseYaml } from "yaml";
import { PolicyEngine } from "../policy/engine.ts";
import type { AgentConfig, AgentKind } from "./agents/types.ts";
import { PROVIDER_KINDS } from "./api/hook-providers.ts";
import type { HookSource, ScheduleTrigger } from "./api/hooks.ts";
import { kitOf } from "./agents/sandbox.ts";
import { agentModelId } from "./agents/model-client.ts";
import type { OidcConfig } from "./api/oidc.ts";
import type { EnterpriseOptions } from "./enterprise/index.ts";
import { type IntegrationsConfig } from "./integrations/config.ts";
import { parseGitHub, parseRelease, parseRequirement } from "./integrations/server-config.ts";
import { INPUT_LIMITS, type ProjectConfig, type TenantConfig } from "./orchestrator/commands.ts";
import type { EvidenceConfig, PerfConfig, PreviewConfig } from "./evidence/ports.ts";
import type { ModelClientConfig } from "./orchestrator/model-client.ts";
import type { PriceTable } from "./orchestrator/ports.ts";
import type { TemplateConfig, TemplateSubtask } from "./orchestrator/templates.ts";
import type { PushConfig } from "./push/service.ts";
import { vapidFrom } from "./push/webpush.ts";
import type { AutonomyLevel, ExecutorChoice } from "./types.ts";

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
		/** 设了就有「用公司账号登录」；issuer 与上面相同 */
		oidc?: Pick<OidcConfig, "clientId" | "clientSecret" | "redirectUri" | "endpoints" | "scopes" | "sessionMaxMs">;
	};

/** 一个模型端点，或借用本机某个 agent 的登录 */
export type ModelSource = ModelClientConfig | { agent: string; model?: string };

export interface ServerConfig {
	listen: { host: string; port: number; allowedOrigins: string[]; allowedHosts?: string[] };
	db: string;
	policy: PolicyEngine;
	auth: ServerAuth;
	/** 在独立网关里跑的 pi。与 agents 一起配置时，它就是列表里的又一个 agent */
	gateway?: {
		name: string;
		/** 网关用的模型，只作展示与「是否同一个模型」的判断 */
		model?: string;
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
	agents?: {
		list: AgentConfig[];
		default: string;
		workspaceRoot: string;
		stateDir?: string;
		auditFile: string;
		approvalTimeoutMs: number;
		stallTimeoutMs: number;
		web: boolean;
		/** sbx = 每个任务在自己的 Docker Sandbox 里跑；缺省直接在本机跑 */
		sandbox?: "sbx";
	};
	executorModel: string;
	models: { drafter?: ModelSource; attribution?: ModelSource; approvals?: ModelSource; verifier: { same?: ModelSource; different: ModelSource[] } };
	scheduler: {
		slots?: number; interruptLimit?: number; askLimit?: number; requireTwoPeople?: boolean;
		checkTimeoutMs?: number; modelTimeoutMs?: number; counterMs?: number; sweepMs?: number;
	};
	tenants: TenantConfig[];
	/** 仓库 id → 本地 source（全局唯一） */
	repos: Record<string, { source?: string; setup?: string }>;
	webhooks: Record<string, HookSource>;
	schedules: ScheduleTrigger[];
	enterprise: Pick<EnterpriseOptions, "billing" | "hourlyRateUsd" | "outbound">;
	integrations: IntegrationsConfig;
	push?: PushConfig;
	/** 活预览同时最多几个、闲置多久自动停 */
	previews: { max?: number; idleMs?: number };
	/** `tna try` 的练习：界面要说清楚 agent 是照剧本走的 */
	practice?: boolean;
}

type Obj = Record<string, unknown>;
const LOOPBACK = new Set(["127.0.0.1", "::1", "localhost"]);
const AGENT_KINDS: readonly AgentKind[] = ["claude", "codex", "acp", "pi"];
/** 网关与本机 agent 一起配置时，它在列表里的 id */
export const GATEWAY_AGENT = "gateway";
const LEVELS: readonly AutonomyLevel[] = ["L0", "L1", "L2", "L3", "L4"];
const ID = /^[A-Za-z0-9_-]{1,64}$/;
/** 常见的把密钥直接写进配置的字段名 */
const INLINE_SECRET = /^(token|secret|apikey|api_key|bearer|password|key)$/i;

const join_ = (path: string, key: string): string => (path ? `${path}.${key}` : key);
export const fail = (path: string, why: string): never => { throw new ConfigError(path, why); };

/** 一个对象节点：读过的键记下来，结束时多出来的就是写错的字段 */
export class Node {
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

export function url(n: Node, key: string, protocols: string[]): string {
	const v = n.str(key);
	if (!URL.canParse(v)) return fail(n.at(key), "不是合法的 URL");
	const u = new URL(v);
	if (!protocols.includes(u.protocol)) return fail(n.at(key), `协议只能是 ${protocols.join(" / ")}`);
	if (u.username || u.password) return fail(n.at(key), "URL 里不能带凭据");
	return v;
}

function optionals<K extends string>(n: Node, keys: readonly K[]): Partial<Record<K, string>> {
	return Object.fromEntries(keys.flatMap((k) => { const v = n.optStr(k); return v === undefined ? [] : [[k, v]]; })) as Partial<Record<K, string>>;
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
	const publicUrl = listenNode.raw("publicUrl") === undefined ? undefined : url(listenNode, "publicUrl", ["http:", "https:"]);
	listenNode.done();
	const integrations: IntegrationsConfig = { ...(publicUrl ? { publicUrl } : {}), repos: [], requirements: [] };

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
	/** agent 清单在后面才读到，先记下来 */
	const projectExecutors: { node: Node; set(executor: ExecutorChoice): void }[] = [];
	const tenantIds = new Set<string>();
	const requirementIds = new Set<string>();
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
				// 同一条准备命令也用在本机 agent 的新工作区里
				if (evidence?.setup) repos[repoId]!.setup = evidence.setup;
				const repo = { id: repoId, name: n.str("name", repoId), checks, ...(evidence ? { evidence } : {}) };
				const github = n.optNode("github");
				const release = n.optNode("release");
				const { source } = repos[repoId]!;
				// 推到 GitHub 和发布都要从本机 source 取已交付的提交
				if ((github || release) && !source) fail(n.at("source"), "缺失：配了 github 或 release 的仓库必须有本机 source");
				if (source) integrations.repos.push({
					tenantId, project: id, repo: repoId, source,
					...(github ? { github: parseGitHub(github, secret) } : {}), ...(release ? { release: parseRelease(release, env) } : {}),
				});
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
			const taskTypes = p.strings("taskTypes", { required: true });
			const typed = new Set<string>();
			const templates = p.list("templates", (raw, tat): TemplateConfig => {
				const n = new Node(raw, tat);
				const taskType = n.str("taskType");
				if (!taskTypes.includes(taskType)) fail(n.at("taskType"), "不在项目的 taskTypes 里");
				if (typed.has(taskType)) fail(n.at("taskType"), "每种任务类型只能有一个模板");
				typed.add(taskType);
				const repoRef = (x: Node): string => {
					const v = x.str("repo");
					return projectRepos.some((r) => r.id === v) ? v : fail(x.at("repo"), `项目里没有这个仓库：${v}`);
				};
				const criteria = n.list("criteria", (raw, cat) => {
					const c = new Node(raw, cat);
					const checkId = c.optStr("checkId");
					const repo = c.raw("repo") === undefined ? undefined : repoRef(c);
					// 命令只写在 checks 里，这里引用编号
					if (checkId !== undefined && !projectRepos.some((r) => (repo === undefined || r.id === repo) && r.checks.some((k) => k.id === checkId))) fail(c.at("checkId"), "没有这个检查");
					const out = { text: c.str("text"), check: checkId === undefined ? "human" as const : "machine" as const, ...(checkId === undefined ? {} : { checkId }), ...(repo === undefined ? {} : { repo }) };
					c.done();
					return out;
				}, { required: true });
				const subtasks = n.list("subtasks", (raw, sat): TemplateSubtask => {
					const s = new Node(raw, sat);
					const out: TemplateSubtask = {
						key: s.id("key"), goal: s.str("goal", "{goal}"), repo: repoRef(s), dependsOn: s.strings("dependsOn"),
						// 配置里从 1 数起
						criteria: s.list("criteria", (v, vat) => (typeof v === "number" && Number.isInteger(v) && v >= 1 && v <= criteria.length ? v - 1 : fail(vat, `必须是 1 到 ${criteria.length} 之间的判据序号`)), { required: true }),
					};
					const chosen = s.optNode("executor");
					if (chosen) projectExecutors.push({ node: chosen, set: (executor) => { out.executor = executor; } });
					s.done();
					return out;
				});
				const keys = new Set(subtasks.map((s) => s.key));
				if (subtasks.length === 1 || keys.size !== subtasks.length) fail(n.at("subtasks"), "至少两项，且 key 不能重复");
				if (subtasks.some((s) => s.dependsOn.some((k) => !keys.has(k) || k === s.key))) fail(n.at("subtasks"), "dependsOn 引用了不存在的 key");
				const tb = n.optNode("budget");
				const templateBudget = tb && { timeMin: tb.num("timeMin", undefined, 1), costUsd: tb.num("costUsd", undefined, 0), interrupts: tb.num("interrupts", undefined, 0) };
				tb?.done();
				const wanted = n.raw("autonomy") === undefined ? undefined : level(n, "autonomy");
				if (wanted && LEVELS.indexOf(wanted) > LEVELS.indexOf(maxAutonomy)) fail(n.at("autonomy"), "不能高于项目的 maxAutonomy");
				const template: TemplateConfig = {
					taskType, name: n.str("name", taskType), criteria, constraints: n.strings("constraints"), subtasks,
					...(templateBudget ? { budget: templateBudget } : {}), ...(wanted ? { autonomy: wanted } : {}),
				};
				n.done();
				return template;
			});
			const project: ProjectConfig = {
				id, name: p.str("name", id), owners: p.strings("owners", { required: true }), members: p.strings("members"),
				aliases: p.strings("aliases"), repos: projectRepos, taskTypes,
				defaults: { budget, autonomy }, maxAutonomy, ...(templates.length ? { templates } : {}),
			};
			const chosen = p.optNode("executor");
			if (chosen) projectExecutors.push({ node: chosen, set: (executor) => { project.executor = executor; } });
			const release = p.optNode("release");
			if (release) {
				const shared = parseRelease(release, env);
				for (const r of integrations.repos) if (r.tenantId === tenantId && r.project === id) r.release ??= shared;
			}
			integrations.requirements.push(...p.list("requirements", (r, rat) => {
				const parsed = parseRequirement(new Node(r, rat), { tenantId, project: id }, secret);
				if (requirementIds.has(`${tenantId}\0${parsed.id}`)) fail(`${rat}.id`, "需求来源 id 重复");
				requirementIds.add(`${tenantId}\0${parsed.id}`);
				return parsed;
			}));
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
		const o = a.optNode("oidc");
		if (o) {
			const redirectUri = url(o, "redirectUri", ["https:"]);
			const { origin, pathname, search, hash } = new URL(redirectUri);
			if (pathname !== "/auth/oidc/callback" || search || hash) fail(o.at("redirectUri"), "路径必须是 /auth/oidc/callback");
			if (!listen.allowedOrigins.includes(origin)) fail(o.at("redirectUri"), "它的 origin 必须在 server.allowedOrigins 里");
			const e = o.optNode("endpoints");
			const endSession = e?.raw("endSession") === undefined ? undefined : url(e, "endSession", ["https:"]);
			const endpoints = e && { authorization: url(e, "authorization", ["https:"]), token: url(e, "token", ["https:"]), jwks: url(e, "jwks", ["https:"]), ...(endSession ? { endSession } : {}) };
			e?.done();
			const scopes = o.strings("scopes");
			const hours = o.num("sessionHours", 12, 0.25, 168);
			auth.oidc = {
				clientId: o.str("clientId"), redirectUri, sessionMaxMs: hours * 3600_000,
				...(o.raw("clientSecretEnv") === undefined ? {} : { clientSecret: secret(o, "clientSecretEnv") }),
				...(endpoints ? { endpoints } : {}), ...(scopes.length ? { scopes } : {}),
			};
			o.done();
			if (!URL.canParse(auth.issuer) || new URL(auth.issuer).protocol !== "https:") fail("auth.issuer", "用 OIDC 登录时必须是 https 地址");
		}
		if (listen.allowedOrigins.length === 0) fail("server.allowedOrigins", "缺失：production 模式必须列出精确的 https origin");
		for (const [i, origin] of listen.allowedOrigins.entries()) {
			if (!URL.canParse(origin) || new URL(origin).origin !== origin || !origin.startsWith("https://") || origin.includes("*")) {
				fail(`server.allowedOrigins[${i}]`, "必须是精确的 https origin（不带路径与通配符）");
			}
		}
	} else return fail("auth.mode", "只能是 demo 或 production");
	a.done();

	// ───── 执行端 ─────
	type Gateway = NonNullable<ServerConfig["gateway"]>;
	const parseGateway = (g: Node, shared?: NonNullable<ServerConfig["agents"]>): Gateway => {
		const backend = g.str("backend");
		if (backend !== "local") fail("gateway.backend", "目前只支持 local（判据命令在 TNA 所在机器上、与网关共享的工作区里执行，没有隔离）");
		const c = g.node("credentials");
		let credentials: Gateway["credentials"];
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
		const own = g.optStr("stateDir");
		if (shared && own !== undefined) fail("gateway.stateDir", "与 agents 一起配置时共用 agents.stateDir，不要单独写");
		const stateDir = shared ? shared.stateDir : own && path(own);
		const workspaceRoot = path(g.str("workspaceRoot", shared?.workspaceRoot));
		// 同一个任务要能在两边接力，只能是同一份检出
		if (shared && workspaceRoot !== shared.workspaceRoot) fail("gateway.workspaceRoot", "必须与 agents.workspaceRoot 相同，任务才能在它们之间换手");
		const model = shared && g.optStr("model");
		const gateway: Gateway = {
			name: g.str("name", "pi（隔离网关）"), ...(model ? { model } : {}),
			url: url(g, "url", ["http:", "https:", "ws:", "wss:"]),
			workspaceRoot,
			serviceActor: g.str("serviceActor", "tna-service"),
			credentials,
			connectTimeoutMs: g.num("connectTimeoutMs", 15_000, 100, 600_000),
			stallTimeoutMs: g.num("stallTimeoutMs", 15 * 60_000, 1000, 24 * 3600_000),
			...(stateDir ? { stateDir } : {}),
			...(gatewayPrices ? { prices: gatewayPrices } : {}),
		};
		g.done();
		return gateway;
	};
	const parseAgents = (a: Node): NonNullable<ServerConfig["agents"]> => {
		const list = a.list("list", (item, at): AgentConfig => {
			const n = new Node(item, at);
			const kind = AGENT_KINDS.find((k) => k === n.str("kind")) ?? fail(n.at("kind"), `只能是 ${AGENT_KINDS.join(" / ")}`);
			const id = n.id("id");
			const env: Record<string, string> = {};
			const envNode = n.optNode("env");
			for (const key of envNode?.keys() ?? []) env[key] = envNode!.str(key);
			const p = prices(n.optNode("prices"));
			const agent: AgentConfig = {
				id, kind, command: n.str("command", kind === "acp" ? undefined : kind), args: n.strings("args"), passEnv: n.strings("passEnv"), env,
				...optionals(n, ["name", "model", "fastModel", "planModel", "kit"]),
				...(kind === "pi" ? { keyFile: join(dirname(db), "keys.json"), ...optionals(n, ["baseUrl", "keyEnv"]) } : {}),
				...(n.raw("models") === undefined ? {} : { models: n.strings("models") }),
				...(p ? { prices: p } : {}),
			};
			if (kind === "pi") {
				if (!agent.model) fail(n.at("model"), "缺失：写成「服务商/模型」，如 openrouter/anthropic/claude-sonnet-5.6");
				if (agent.baseUrl) url(n, "baseUrl", ["http:", "https:"]);
			}
			n.done();
			return agent;
		}, { required: true });
		if (new Set(list.map((x) => x.id)).size !== list.length) fail(a.at("list"), "agent id 重复");
		const fallback = a.str("default", list[0]!.id);
		const gated = root.raw("gateway") !== undefined;
		if (gated && list.some((x) => x.id === GATEWAY_AGENT)) fail(a.at("list"), `id ${GATEWAY_AGENT} 留给了下面配置的网关`);
		if (!list.some((x) => x.id === fallback) && !(gated && fallback === GATEWAY_AGENT)) fail(a.at("default"), `没有这个 agent：${fallback}`);
		const stateDir = a.optStr("stateDir");
		const sandbox = a.optStr("sandbox");
		if (sandbox !== undefined && sandbox !== "sbx" && sandbox !== "none") fail(a.at("sandbox"), "只能是 sbx 或 none");
		if (sandbox === "sbx") for (const [i, x] of list.entries()) if (!kitOf(x)) fail(`${a.at("list")}[${i}].kit`, `缺失：Docker Sandboxes 没有 ${x.command} 的官方模板，请写上要用的 kit，或把它从列表里去掉`);
		const out = {
			...(sandbox === "sbx" ? { sandbox: "sbx" as const } : {}),
			list, default: fallback,
			workspaceRoot: path(a.str("workspaceRoot")),
			auditFile: path(a.str("auditFile", join(dirname(db), "agent-audit.jsonl"))),
			approvalTimeoutMs: a.num("approvalTimeoutMs", 24 * 3600_000, 1000, 7 * 24 * 3600_000),
			stallTimeoutMs: a.num("stallTimeoutMs", 15 * 60_000, 1000, 24 * 3600_000),
			web: a.bool("web") ?? false,
			...(stateDir ? { stateDir: path(stateDir) } : {}),
		};
		a.done();
		return out;
	};
	const agentsNode = root.optNode("agents");
	const agents = agentsNode && parseAgents(agentsNode);
	if (agents && unsourced.length) fail(unsourced[0]!, "缺失：用本机 agent 执行时，每个仓库都要给出本地目录");
	const gatewayNode = agents ? root.optNode("gateway") : root.node("gateway");
	const gateway = gatewayNode && parseGateway(gatewayNode, agents);
	const agentNamed = (n: Node, key: string): AgentConfig => {
		const id = n.str(key);
		return agents?.list.find((x) => x.id === id) ?? fail(n.at(key), `没有配置这个 agent：${id}`);
	};
	for (const { node, set } of projectExecutors) {
		const model = node.optStr("model");
		const agent = gateway && agents && node.str("agent") === GATEWAY_AGENT ? GATEWAY_AGENT : agentNamed(node, "agent").id;
		set({ agent, ...(model ? { model } : {}) });
		node.done();
	}

	// ───── 模型 ─────
	const m = agents ? root.optNode("models") : root.node("models");
	const endpoint = (n: Node): ModelSource => {
		if (n.raw("agent") !== undefined) {
			const model = n.optStr("model");
			const out = { agent: agentNamed(n, "agent").id, ...(model ? { model } : {}) };
			n.done();
			return out;
		}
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
	/** 没写就用默认 agent；短调用优先用它便宜的模型 */
	const gated = agents?.default === GATEWAY_AGENT;
	// 网关只会干活，不接一问一答：它是默认时，起草与归属借用列表里的第一个
	const main = gated ? agents.list[0] : agents?.list.find((x) => x.id === agents.default);
	const borrowed = main && { agent: main.id, ...(main.fastModel ? { model: main.fastModel } : {}) };
	const v = agents ? m?.optNode("verifier") : m!.node("verifier");
	let executorModel: string;
	let different: ModelSource[];
	if (main) {
		executorModel = gated ? [GATEWAY_AGENT, gateway!.model].filter(Boolean).join("/") : agentModelId(main);
		const listed = v?.raw("different");
		different = listed === undefined ? agents!.list.filter((x) => gated || x !== main).map((x) => ({ agent: x.id }))
			: Array.isArray(listed) ? v!.list("different", (item, at) => endpoint(new Node(item, at))) : [endpoint(v!.node("different"))];
	} else {
		const executor = m!.node("executor");
		executorModel = executor.str("model");
		executor.done();
		const only = endpoint(v!.node("different"));
		if (only.model === executorModel) fail("models.verifier.different.model", "必须与执行模型 models.executor.model 不同，否则高风险任务得不到独立验证");
		different = [only];
	}
	const same = v?.optNode("same");
	const optional = (key: string, fallback: ModelSource | undefined): ModelSource | undefined => {
		const n = m?.optNode(key);
		return n ? endpoint(n) : fallback;
	};
	const drafter = optional("drafter", borrowed);
	// 归错一次要人来收拾，比模型贵得多：不用便宜的那个
	const attribution = optional("attribution", main && { agent: main.id });
	// 每次命令都可能等它：没写 fastModel 就不默认开，免得又慢又贵。写 off 关掉，只按策略名单办
	const off = ["off", false].includes(m?.raw("approvals") as string | boolean);
	const approvals = off ? undefined : optional("approvals", borrowed?.model ? borrowed : undefined);
	const models: ServerConfig["models"] = {
		verifier: { different, ...(same ? { same: endpoint(same) } : main ? { same: { agent: main.id } } : {}) },
		...(drafter ? { drafter } : {}),
		...(attribution ? { attribution } : {}),
		...(approvals ? { approvals } : {}),
	};
	v?.done();
	m?.done();

	const s = root.optNode("scheduler");
	const scheduler: ServerConfig["scheduler"] = {};
	if (s) {
		const ints = [["slots", 1], ["interruptLimit", 0], ["askLimit", 0], ["checkTimeoutMs", 1000], ["modelTimeoutMs", 1000], ["counterMs", 0], ["sweepMs", 100]] as const;
		for (const [key, min] of ints) {
			const value = s.optInt(key, min);
			if (value !== undefined) scheduler[key] = value;
		}
		const two = s.bool("requireTwoPeople");
		if (two !== undefined) scheduler.requireTwoPeople = two;
		s.done();
	}

	// ───── 计费与出站 ─────
	const enterprise: ServerConfig["enterprise"] = {};
	const bn = root.optNode("billing");
	if (bn) {
		const currency = bn.str("currency", "USD");
		if (!/^[A-Z]{3}$/.test(currency)) fail(bn.at("currency"), "要写成三个大写字母，如 USD");
		const alertAt = bn.list("alertAt", (item, at) => (typeof item === "number" && item > 0 && item <= 10 ? item : fail(at, "必须是大于 0、不超过 10 的数，1 表示用满预算")));
		enterprise.billing = {
			currency, seatPrice: bn.num("seatPrice", 0, 0), pointPrice: bn.num("pointPrice", 0, 0),
			...(bn.raw("monthlyBudget") === undefined ? {} : { monthlyBudget: bn.num("monthlyBudget", undefined, 0) }), ...(alertAt.length ? { alertAt } : {}),
		};
		if (bn.raw("hourlyRateUsd") !== undefined) enterprise.hourlyRateUsd = bn.num("hourlyRateUsd", undefined, 0.01);
		bn.done();
	}
	const out = root.optNode("outbound");
	if (out) {
		const hosts = out.list("hosts", (item, at) => {
			const text = String(item);
			return /^[a-z0-9.-]+(:\d{1,5})?$/.test(text) && URL.canParse(`https://${text}`) && new URL(`https://${text}`).host === text ? text : fail(at, "必须是精确的主机名（小写，可带端口，不带协议、路径与通配符）");
		}, { required: true });
		const allowPrivate = out.bool("allowPrivate");
		enterprise.outbound = { hosts, signingKey: secret(out, "signingKeyEnv", 32), ...(allowPrivate === undefined ? {} : { allowPrivate }) };
		out.done();
	}

	const webhooks: Record<string, HookSource> = {};
	const hooks = root.optNode("webhooks");
	for (const name of hooks?.keys() ?? []) {
		if (!ID.test(name)) fail(`webhooks.${name}`, "来源名只能含字母、数字、_、-");
		const h = hooks!.node(name);
		const tenantId = tenantRef(h, "tenant");
		const kind = h.str("kind", "generic");
		if (kind !== "generic" && !PROVIDER_KINDS.some((k) => k === kind)) fail(h.at("kind"), `只能是 generic、${PROVIDER_KINDS.join("、")}`);
		webhooks[name] = { secret: secret(h, "secretEnv", 16), tenantId, project: projectRef(h, tenantId, "project"), ...(kind === "generic" ? {} : { kind: kind as NonNullable<HookSource["kind"]> }) };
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
		const expo = w.bool("mobileApp");
		const includeTitle = w.bool("includeTitle");
		push = { ...(expo === undefined ? {} : { expo }), ...(includeTitle === undefined ? {} : { includeTitle }) };
		// 只调手机应用那条路时不用配浏览器推送的密钥
		const subject = w.raw("subject") !== undefined || w.raw("privateKeyEnv") !== undefined ? w.str("subject") : undefined;
		// 推送服务出问题时按它联系你，格式不对有的厂商会直接拒收
		if (subject !== undefined && !/^mailto:[^\s@]+@[^\s@]+$/.test(subject) && !/^https:\/\/\S+$/.test(subject)) fail(w.at("subject"), "必须是 mailto: 或 https: 地址");
		const key = subject === undefined ? undefined : secret(w, "privateKeyEnv");
		try {
			if (key !== undefined) push.vapid = vapidFrom(key, subject!);
		} catch {
			fail(w.at("privateKeyEnv"), "指向的环境变量不是合法的 VAPID 私钥；用 tna push-key 生成");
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

	return { listen, db, policy, auth, ...(gateway ? { gateway } : {}), ...(agents ? { agents } : {}), executorModel, models, scheduler, tenants, repos, webhooks, schedules, enterprise, integrations, previews, ...(push ? { push } : {}) };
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
