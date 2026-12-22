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
		assert.deepEqual(config.models, { verifier: { different: [{ agent: "oc" }], same: { agent: "claude" } }, drafter: { agent: "claude", model: "haiku" }, attribution: { agent: "claude", model: "haiku" } });
		assert.deepEqual(load((c) => { local(c); c.tenants[0].projects[0].executor = { agent: "oc" }; }).tenants[0]!.projects[0]!.executor, { agent: "oc" });
		rejects("agents", /只能配置一个/, (c) => { const { gateway } = c; local(c); c.gateway = gateway; });
		rejects("agents.list[0].kind", /claude/, (c) => { local(c); c.agents.list[0].kind = "x"; });
		rejects("agents.list[1].command", /缺失/, (c) => { local(c); delete c.agents.list[1].command; });
		rejects("agents.default", /没有这个 agent/, (c) => { local(c); c.agents.default = "x"; });
		rejects("tenants[0].projects[0].executor.agent", /没有配置这个 agent/, (c) => { local(c); c.tenants[0].projects[0].executor = { agent: "x" }; });
		rejects("tenants[0].projects[0].repos[0].source", /本地目录/, (c) => { local(c); delete c.tenants[0].projects[0].repos[0].source; });
	});

	test("demo 鉴权不能监听非回环地址", () => {
		rejects("auth.mode", /回环/, (c) => { c.server.host = "0.0.0.0"; });
		assert.equal(load((c) => { production(c); c.server.host = "0.0.0.0"; }).listen.host, "0.0.0.0");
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
