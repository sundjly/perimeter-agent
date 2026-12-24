/** 服务端配置的启动期校验：错误要指到字段；密钥只能来自环境变量。 */
import assert from "node:assert/strict";
import { execFileSync, spawnSync } from "node:child_process";
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { after, before, describe, test } from "node:test";
import { parse } from "yaml";
import { ConfigError, loadServerConfig, parseServerConfig } from "../src/tna/server-config.ts";

const ROOT = resolve(import.meta.dirname, "..");
const ENV = { TNA_TOKEN: "t", TNA_GATEWAY_TOKEN: "g", TNA_MODEL_TOKEN: "m", BEARER: "b", ALICE: "a", HOOK: "0123456789abcdef", SHORT: "x" };

describe("TNA 服务端配置", () => {
	let dir: string;
	before(() => {
		dir = mkdtempSync(join(tmpdir(), "tna-config-"));
		execFileSync("git", ["init", "--quiet", join(dir, "repo")]);
	});
	after(() => rmSync(dir, { recursive: true, force: true }));

	/** 示例文件本身就是基准配置：它坏了这里会先失败 */
	const example = (): any => {
		const config = parse(readFileSync(join(ROOT, "config/tna.example.yaml"), "utf8"));
		config.tenants[0].projects[0].repos[0].source = "repo";
		return config;
	};
	const load = (change: (c: any) => void = () => {}, env: NodeJS.ProcessEnv = ENV) => {
		const config = example();
		change(config);
		return parseServerConfig(config, env, dir);
	};
	const rejects = (field: string, pattern: RegExp, change: (c: any) => void, env?: NodeJS.ProcessEnv) => {
		assert.throws(() => load(change, env), (err: unknown) => {
			assert.ok(err instanceof ConfigError, String(err));
			assert.ok(err.message.startsWith(`配置错误：${field} `), err.message);
			assert.match(err.message, pattern);
			return true;
		}, field);
	};
	const production = (c: any) => {
		c.auth = { mode: "production", issuer: "https://idp.test", audience: "tna", jwksUrl: "https://idp.test/jwks", groupTenants: { eng: "acme" } };
		c.server.allowedOrigins = ["https://tna.test"];
		c.gateway.credentials = { bearerEnv: "BEARER", approverBearerEnvs: { "https://idp.test|alice": "ALICE" } };
	};

	test("示例配置可用：密钥从环境变量取，相对路径按配置目录解析", () => {
		const config = load();
		assert.deepEqual(config.auth, { mode: "demo", token: "t", tenantId: "acme" });
		const [verifier] = config.models.verifier.different;
		assert.ok(verifier && "token" in verifier);
		assert.equal(verifier.token, "m");
		assert.equal(config.repos["web-shop"]!.source, join(dir, "repo"));
		assert.equal(config.tenants[0]!.projects[0]!.defaults.autonomy, "L2");
	});

	test("production：JWT、组到租户的映射与审批人凭证", () => {
		const config = load(production);
		assert.equal(config.auth.mode, "production");
		assert.deepEqual(config.gateway!.credentials, { mode: "production", bearer: "b", approvers: { "https://idp.test|alice": "a" } });
		rejects("server.allowedOrigins", /https/, (c) => { production(c); c.server.allowedOrigins = []; });
		rejects("server.allowedOrigins[0]", /精确/, (c) => { production(c); c.server.allowedOrigins = ["http://tna.test"]; });
		rejects("auth.jwksUrl", /https/, (c) => { production(c); c.auth.jwksUrl = "http://idp.test/jwks"; });
		rejects("auth.groupTenants.eng", /没有这个租户/, (c) => { production(c); c.auth.groupTenants.eng = "nobody"; });
	});

	const local = (c: any) => {
		delete c.gateway;
		delete c.models;
		c.agents = { workspaceRoot: "ws", list: [{ id: "claude", kind: "claude", model: "sonnet", fastModel: "haiku" }, { id: "oc", name: "OpenCode", kind: "acp", command: "opencode", args: ["acp"] }] };
	};

	test("本机 agent：不用网关也不用 API key，独立验证默认交给另一个 agent", () => {
		const config = load(local, { TNA_TOKEN: "t" });
		assert.equal(config.gateway, undefined);
		assert.equal(config.executorModel, "claude/sonnet");
		assert.deepEqual(config.agents!.list[0], { id: "claude", kind: "claude", command: "claude", args: [], passEnv: [], env: {}, model: "sonnet", fastModel: "haiku" });
		assert.equal(config.agents!.default, "claude");
		assert.equal(config.agents!.workspaceRoot, join(dir, "ws"));
		assert.deepEqual(config.models, { verifier: { different: [{ agent: "oc" }], same: { agent: "claude" } }, drafter: { agent: "claude", model: "haiku" }, attribution: { agent: "claude" }, approvals: { agent: "claude", model: "haiku" } });
		assert.equal(load((c) => { local(c); c.models = { ...c.models, approvals: "off" }; }, { TNA_TOKEN: "t" }).models.approvals, undefined, "写 off 关掉过滤 agent");
		assert.deepEqual(load((c) => { local(c); c.models = { ...c.models, approvals: { agent: "oc" } }; }, { TNA_TOKEN: "t" }).models.approvals, { agent: "oc" });
		assert.equal(load((c) => { local(c); delete c.agents.list[0].fastModel; }, { TNA_TOKEN: "t" }).models.approvals, undefined, "没有便宜的模型就不默认开");
		assert.deepEqual(load((c) => { local(c); c.tenants[0].projects[0].executor = { agent: "oc" }; }).tenants[0]!.projects[0]!.executor, { agent: "oc" });
		rejects("agents.list[0].kind", /claude/, (c) => { local(c); c.agents.list[0].kind = "x"; });
		rejects("agents.list[1].command", /缺失/, (c) => { local(c); delete c.agents.list[1].command; });
		rejects("agents.default", /没有这个 agent/, (c) => { local(c); c.agents.default = "x"; });
		rejects("tenants[0].projects[0].executor.agent", /没有配置这个 agent/, (c) => { local(c); c.tenants[0].projects[0].executor = { agent: "x" }; });
		rejects("tenants[0].projects[0].repos[0].source", /本地目录/, (c) => { local(c); delete c.tenants[0].projects[0].repos[0].source; });
	});

	test("网关与本机 agent 一起配置：网关是列表里的又一个 agent，共用同一份工作区", () => {
		const both = (c: any) => {
			const { url, backend, credentials } = c.gateway;
			local(c);
			c.gateway = { url, backend, credentials, model: "glm" };
		};
		const env = { ...ENV, TNA_TOKEN: "t" };
		const config = load(both, env);
		assert.equal(config.gateway!.workspaceRoot, config.agents!.workspaceRoot);
		assert.deepEqual(config.models.verifier.different, [{ agent: "oc" }], "网关不接一问一答，不拿来复核");
		assert.deepEqual(load((c) => { both(c); c.tenants[0].projects[0].executor = { agent: "gateway" }; }, env).tenants[0]!.projects[0]!.executor, { agent: "gateway" });
		const first = load((c) => { both(c); c.agents.default = "gateway"; }, env);
		assert.equal(first.executorModel, "gateway/glm");
		assert.deepEqual(first.models.verifier.different, [{ agent: "claude" }, { agent: "oc" }]);
		assert.deepEqual(first.models.drafter, { agent: "claude", model: "haiku" }, "起草借用列表里的第一个");
		rejects("gateway.workspaceRoot", /相同/, (c) => { both(c); c.gateway.workspaceRoot = "elsewhere"; });
		rejects("gateway.stateDir", /共用/, (c) => { both(c); c.gateway.stateDir = "x"; });
		rejects("agents.list", /留给了/, (c) => { both(c); c.agents.list[0].id = "gateway"; });
	});

	test("自带的 pi：要写明模型；密钥文件跟着数据库走；接口地址与密钥名可配", () => {
		const pi = (c: any) => { local(c); c.agents.list = [{ id: "pi", kind: "pi", model: "ollama/qwen", baseUrl: "http://127.0.0.1:1/v1", keyEnv: "MY_KEY" }]; };
		const [agent] = load(pi, { TNA_TOKEN: "t" }).agents!.list;
		assert.deepEqual([agent!.model, agent!.baseUrl, agent!.keyEnv], ["ollama/qwen", "http://127.0.0.1:1/v1", "MY_KEY"]);
		assert.equal(agent!.keyFile, "/var/lib/tna/keys.json");
		rejects("agents.list[0].model", /服务商\/模型/, (c) => { pi(c); delete c.agents.list[0].model; });
		rejects("agents.list[0].baseUrl", /./, (c) => { pi(c); c.agents.list[0].baseUrl = "file:///x"; });
	});

	test("demo 鉴权不能监听非回环地址", () => {
		rejects("auth.mode", /回环/, (c) => { c.server.host = "0.0.0.0"; });
		assert.equal(load((c) => { production(c); c.server.host = "0.0.0.0"; }).listen.host, "0.0.0.0");
	});

	test("集成：GitHub、发布、需求来源与 webhook 类型；密钥与命令只留在服务端配置里", () => {
		const env = { ...ENV, GH: "ghp_0123456789", LINEAR: "lin_api_1", DEPLOY: "deploy-secret" };
		const project = (c: any) => c.tenants[0].projects[0];
		const full = (c: any) => {
			c.server.publicUrl = "https://tna.test";
			project(c).repos[0].github = { repo: "acme/web", tokenEnv: "GH", base: "main" };
			project(c).release = { label: "正式", command: "./deploy", checks: ["npm test"], passEnv: ["DEPLOY"], timeoutMin: 5 };
			project(c).requirements = [{ id: "issues", provider: "github", repo: "acme/web", tokenEnv: "GH" }, { id: "eng", provider: "linear", team: "ENG", tokenEnv: "LINEAR", label: "ai", pollMinutes: 10, states: { review: "In Review" } }];
			c.webhooks = { gh: { kind: "github", secretEnv: "HOOK", tenant: "acme", project: "account" }, plain: { secretEnv: "HOOK", tenant: "acme", project: "account" } };
		};
		const config = load(full, env);
		assert.deepEqual(config.integrations, {
			publicUrl: "https://tna.test",
			repos: [{
				tenantId: "acme", project: "account", repo: "web-shop", source: join(dir, "repo"), github: { repo: "acme/web", token: "ghp_0123456789", apiUrl: "https://api.github.com", base: "main" },
				release: { label: "正式", command: "./deploy", checks: ["npm test"], env: { DEPLOY: "deploy-secret" }, timeoutMs: 300_000 },
			}],
			requirements: [
				{ tenantId: "acme", project: "account", id: "issues", provider: "github", scope: "acme/web", token: "ghp_0123456789", apiUrl: "https://api.github.com", label: "tna", pollMs: 300_000 },
				{ tenantId: "acme", project: "account", id: "eng", provider: "linear", scope: "ENG", token: "lin_api_1", apiUrl: "https://api.linear.app/graphql", label: "ai", pollMs: 600_000, states: { review: "In Review" } },
			],
		});
		assert.ok(!/ghp_|deploy|lin_api/.test(JSON.stringify(config.tenants)), "项目配置会给前端用");
		assert.deepEqual([config.webhooks.gh!.kind, config.webhooks.plain!.kind], ["github", undefined]);

		const at = "tenants[0].projects[0]";
		const bad = (field: string, pattern: RegExp, change: (c: any) => void) => rejects(field, pattern, (c) => { full(c); change(c); }, env);
		bad(`${at}.repos[0].github.repo`, /owner\/name/, (c) => { project(c).repos[0].github.repo = "../etc"; });
		bad(`${at}.repos[0].github.apiUrl`, /https/, (c) => { project(c).repos[0].github.apiUrl = "http://ghe.test/api/v3"; });
		bad(`${at}.repos[0].github.tokenEnv`, /没有设置/, (c) => { project(c).repos[0].github.tokenEnv = "NOPE"; });
		bad(`${at}.repos[0].source`, /必须有本机 source/, (c) => { delete project(c).repos[0].source; });
		bad(`${at}.release.passEnv[0]`, /没有设置/, (c) => { project(c).release.passEnv = ["NOPE"]; });
		bad(`${at}.requirements[1].provider`, /github 或 linear/, (c) => { project(c).requirements[1].provider = "jira"; });
		bad(`${at}.requirements[1].id`, /重复/, (c) => { project(c).requirements[1].id = "issues"; });
		bad(`${at}.requirements[0].label`, /tna:/, (c) => { project(c).requirements[0].label = "tna:confirm"; });
		bad("webhooks.gh.kind", /只能是/, (c) => { c.webhooks.gh.kind = "gitlab"; });
		assert.equal(load((c) => { full(c); project(c).repos[0].github.apiUrl = "http://127.0.0.1:9/"; }, env).integrations.repos[0]!.github!.apiUrl, "http://127.0.0.1:9");
	});

	test("契约模板：命令只能引用 checks，写错的地方指得出来；示例里注释掉的那段本身可用", () => {
		const project = (c: any) => c.tenants[0].projects[0];
		const template = (over: object = {}) => ({ taskType: "修 bug", criteria: [{ text: "单元测试通过", checkId: "test" }, { text: "有回归测试" }], constraints: ["不改动对外接口"], autonomy: "L3", ...over });
		const parsed = load((c) => { project(c).templates = [template()]; }).tenants[0]!.projects[0]!.templates!;
		assert.deepEqual(parsed, [{ taskType: "修 bug", name: "修 bug", criteria: [{ text: "单元测试通过", check: "machine", checkId: "test" }, { text: "有回归测试", check: "human" }], constraints: ["不改动对外接口"], subtasks: [], autonomy: "L3" }]);
		const at = "tenants[0].projects[0].templates[0]";
		const bad = (over: object) => (c: any) => { project(c).templates = [template(over)]; };
		rejects(`${at}.taskType`, /taskTypes/, bad({ taskType: "别的" }));
		rejects(`${at}.criteria[0].checkId`, /没有这个检查/, bad({ criteria: [{ text: "x", checkId: "deploy" }] }));
		rejects(`${at}.criteria[0].command`, /不认识/, bad({ criteria: [{ text: "x", command: "rm -rf /" }] }));
		rejects(`${at}.autonomy`, /maxAutonomy/, bad({ autonomy: "L4" }));
		rejects(`${at}.subtasks[0].criteria[0]`, /序号/, bad({ subtasks: [{ key: "a", repo: "web-shop", criteria: [9] }] }));

		const text = readFileSync(join(ROOT, "config/tna.example.yaml"), "utf8");
		const block = /^ {8}# templates:\n(?: {8}# {3}.*\n)+/m.exec(text)![0];
		const shown = parse(block.replaceAll(/^ {8}# /gm, "")) as any;
		assert.equal(load((c) => { project(c).templates = shown.templates; }).tenants[0]!.projects[0]!.templates!.length, 1);
	});

	test("密钥写在配置里、环境变量缺失", () => {
		rejects("auth.token", /tokenEnv/, (c) => { c.auth.token = "abc"; });
		rejects("models.drafter.apiKey", /apiKeyEnv/, (c) => { c.models.drafter.apiKey = "abc"; });
		rejects("auth.tokenEnv", /环境变量名/, (c) => { c.auth.tokenEnv = "sk-abc.def"; });
		rejects("auth.tokenEnv", /指向的环境变量没有设置/, () => {}, { ...ENV, TNA_TOKEN: "" });
		rejects("gateway.url", /凭据/, (c) => { c.gateway.url = "http://u:p@127.0.0.1:8787"; });
		rejects("webhooks.alerts.secretEnv", /16/, (c) => { c.webhooks = { alerts: { secretEnv: "SHORT", tenant: "acme", project: "account" } }; });
	});

	test("验证模型必须与执行模型不同", () => {
		rejects("models.verifier.different.model", /不同/, (c) => { c.models.verifier.different.model = "default"; });
		rejects("models.verifier.different", /缺失/, (c) => { delete c.models.verifier.different; });
	});

	test("字段名写错、类型不对、引用不存在都指到字段", () => {
		rejects("scheduler.slot", /不认识/, (c) => { c.scheduler.slot = 3; });
		rejects("scheduler.slots", /数字/, (c) => { c.scheduler.slots = "8"; });
		rejects("gateway.backend", /local/, (c) => { c.gateway.backend = "docker"; });
		rejects("tenants", /至少/, (c) => { c.tenants = []; });
		rejects("tenants[0].projects[0].repos[0].source", /目录不存在/, (c) => { c.tenants[0].projects[0].repos[0].source = "nope"; });
		rejects("tenants[0].projects[0].repos[1].id", /重复/, (c) => { const r = c.tenants[0].projects[0].repos; r.push({ ...r[0] }); });
		rejects("tenants[0].projects[0].repos[0].checks[0].command", /策略拦截/, (c) => { c.tenants[0].projects[0].repos[0].checks[0].command = "git push origin main"; });
		rejects("tenants[0].projects[0].defaults.autonomy", /maxAutonomy/, (c) => { c.tenants[0].projects[0].defaults.autonomy = "L4"; });
		rejects("schedules[0]", /只能给一个/, (c) => { c.schedules = [{ id: "a", tenant: "acme", project: "account", title: "t" }]; });
		rejects("schedules[0].timeZone", /时区/, (c) => { c.schedules = [{ id: "a", tenant: "acme", project: "account", title: "t", daily: "09:00", timeZone: "Mars/Base" }]; });
		rejects("schedules[0].project", /没有这个项目/, (c) => { c.schedules = [{ id: "a", tenant: "acme", project: "x", title: "t", everyMinutes: 5 }]; });
	});

	test("OIDC 登录：回跳地址必须是本站的，密钥只写环境变量名", () => {
		const oidc = (change: (o: any) => void = () => {}) => (c: any) => {
			production(c);
			c.auth.oidc = { clientId: "tna", clientSecretEnv: "ALICE", redirectUri: "https://tna.test/auth/oidc/callback" };
			change(c.auth.oidc);
		};
		const { auth } = load(oidc());
		assert.deepEqual(auth.mode === "production" && auth.oidc, { clientId: "tna", clientSecret: "a", redirectUri: "https://tna.test/auth/oidc/callback", sessionMaxMs: 12 * 3600_000 });
		const plain = load(production).auth;
		assert.equal(plain.mode === "production" && plain.oidc, undefined);
		rejects("auth.oidc.redirectUri", /allowedOrigins/, oidc((o) => (o.redirectUri = "https://evil.test/auth/oidc/callback")));
		rejects("auth.oidc.redirectUri", /callback/, oidc((o) => (o.redirectUri = "https://tna.test/")));
		rejects("auth.oidc.clientSecretEnv", /环境变量没有设置/, oidc((o) => (o.clientSecretEnv = "NOPE")));
		rejects("auth.oidc.clientSecret", /./, oidc((o) => (o.clientSecret = "明文")));
	});
	test("计费、出站与提问上限：缺省关闭；主机名不收通配符", () => {
		const plain = load();
		assert.deepEqual(plain.enterprise, {});
		assert.equal(plain.scheduler.askLimit, 5);
		const env = { ...ENV, OUT: "k".repeat(32) };
		const on = load((c) => {
			c.billing = { seatPrice: 30, pointPrice: 12, monthlyBudget: 500, alertAt: [0.8, 1], hourlyRateUsd: 60 };
			c.outbound = { hosts: ["hooks.test"], signingKeyEnv: "OUT" };
		}, env).enterprise;
		assert.deepEqual(on, { billing: { currency: "USD", seatPrice: 30, pointPrice: 12, monthlyBudget: 500, alertAt: [0.8, 1] }, hourlyRateUsd: 60, outbound: { hosts: ["hooks.test"], signingKey: env.OUT } });
		for (const host of ["*.test", "https://hooks.test", "HOOKS.test", "hooks.test/x"]) rejects("outbound.hosts[0]", /主机名/, (c) => (c.outbound = { hosts: [host], signingKeyEnv: "OUT" }), env);
		rejects("outbound.signingKeyEnv", /32/, (c) => (c.outbound = { hosts: ["hooks.test"], signingKeyEnv: "SHORT" }), env);
		rejects("billing.currency", /大写/, (c) => (c.billing = { currency: "usd" }));
	});
	test("证据包：预览只能在回环上，命令先过策略，性能取数的写法要能用", () => {
		const at = "tenants[0].projects[0].repos[0]";
		const repo = (c: any) => c.tenants[0].projects[0].repos[0];
		const preview = { command: "npm run dev -- --port {port}", url: "http://127.0.0.1:{port}", paths: ["/", "/login"], viewports: [{ width: 390, height: 844 }], waitMs: 200 };
		const perf = [{ id: "size", size: "dist" }, { id: "p99", label: "延迟", command: "node bench.mjs", parse: { regex: "p99 (\\d+)" }, unit: "ms", tolerancePct: 10 }];
		const config = load((c) => Object.assign(repo(c), { setup: "npm ci", preview, perf }));
		assert.deepEqual(config.tenants[0]!.projects[0]!.repos[0]!.evidence, {
			setup: "npm ci", preview,
			perf: [{ id: "size", label: "size", unit: "B", better: "lower", tolerancePct: 5, size: "dist" }, { id: "p99", label: "延迟", unit: "ms", better: "lower", tolerancePct: 10, command: "node bench.mjs", parse: { regex: "p99 (\\d+)" } }],
		});
		assert.equal(load().tenants[0]!.projects[0]!.repos[0]!.evidence, undefined);
		for (const [field, pattern, change] of [
			["url", /回环/, { url: "http://10.0.0.1:{port}" }], ["url", /回环/, { url: "https://127.0.0.1:{port}" }], ["url", /paths/, { url: "http://127.0.0.1:{port}/app" }],
			["command", /策略拦截/, { command: "git push origin main" }], ["paths[0]", /以 \/ 开头/, { paths: ["//evil.example"] }], ["paths", /至少/, { paths: [] }], ["viewports[0].height", /缺失/, { viewports: [{ width: 390 }] }],
		] as const) rejects(`${at}.preview.${field}`, pattern, (c) => { repo(c).preview = { ...preview, ...change }; });
		for (const [field, pattern, item] of [
			["", /至少要有一个/, { id: "a", unit: "ms" }], [".size", /相对目录/, { id: "a", size: "../x" }], [".better", /lower/, { id: "a", size: "dist", better: "less" }],
			[".parse.regex", /括号/, { id: "a", command: "ls", unit: "ms", parse: { regex: "\\d+" } }], [".parse.regex", /正则/, { id: "a", command: "ls", unit: "ms", parse: { regex: "(" } }],
			[".command", /策略拦截/, { id: "a", command: "git push origin main", unit: "ms" }],
		] as const) rejects(`${at}.perf[0]${field}`, pattern, (c) => { repo(c).perf = [item]; });
	});

	test("推送：私钥只从环境变量来，格式不对就不启动", () => {
		const push = { subject: "mailto:ops@example.internal", privateKeyEnv: "PUSH" };
		const PUSH = Buffer.alloc(32, 7).toString("base64url");
		const config = load((c) => { c.push = { ...push, includeTitle: true }; c.previews = { max: 2, idleMinutes: 5 }; }, { ...ENV, PUSH });
		assert.equal(config.push!.includeTitle, true);
		assert.equal(Buffer.from(config.push!.vapid!.publicKey, "base64url").length, 65);
		assert.deepEqual(config.previews, { max: 2, idleMs: 300_000 });
		assert.deepEqual(load((c) => { c.push = { mobileApp: false }; }).push, { expo: false }, "只管手机应用时不用配密钥");
		rejects("push.subject", /缺失/, (c) => { c.push = { privateKeyEnv: "PUSH" }; }, { ...ENV, PUSH });
		rejects("push.privateKeyEnv", /VAPID/, (c) => { c.push = push; }, { ...ENV, PUSH: "短" });
		rejects("push.subject", /mailto/, (c) => { c.push = { ...push, subject: "ops" }; }, { ...ENV, PUSH });
		rejects("push.privateKey", /./, (c) => { c.push = { ...push, privateKey: "x" }; }, { ...ENV, PUSH });
	});

	test("文件缺失、解析失败时不回显原文；入口以非零码退出", () => {
		assert.throws(() => loadServerConfig(join(dir, "none.yaml"), ENV), /文件不存在/);
		const broken = join(dir, "broken.yaml");
		writeFileSync(broken, "auth:\n  token: super-secret\n bad: [\n");
		assert.throws(() => loadServerConfig(broken, ENV), (err: Error) => /解析失败/.test(err.message) && !err.message.includes("super-secret"));
		const run = spawnSync(process.execPath, [join(ROOT, "src/tna/main.ts"), broken], { encoding: "utf8", timeout: 20_000 });
		assert.equal(run.status, 1);
		assert.match(run.stderr, /配置错误/);
	});
});
