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
		assert.equal(config.models.verifier.different.token, "m");
		assert.equal(config.repos["web-shop"]!.source, join(dir, "repo"));
		assert.equal(config.tenants[0]!.projects[0]!.defaults.autonomy, "L2");
	});

	test("production：JWT、组到租户的映射与审批人凭证", () => {
		const config = load(production);
		assert.equal(config.auth.mode, "production");
		assert.deepEqual(config.gateway.credentials, { mode: "production", bearer: "b", approvers: { "https://idp.test|alice": "a" } });
		rejects("server.allowedOrigins", /https/, (c) => { production(c); c.server.allowedOrigins = []; });
		rejects("server.allowedOrigins[0]", /精确/, (c) => { production(c); c.server.allowedOrigins = ["http://tna.test"]; });
		rejects("auth.jwksUrl", /https/, (c) => { production(c); c.auth.jwksUrl = "http://idp.test/jwks"; });
		rejects("auth.groupTenants.eng", /没有这个租户/, (c) => { production(c); c.auth.groupTenants.eng = "nobody"; });
	});

	test("demo 鉴权不能监听非回环地址", () => {
		rejects("auth.mode", /回环/, (c) => { c.server.host = "0.0.0.0"; });
		assert.equal(load((c) => { production(c); c.server.host = "0.0.0.0"; }).listen.host, "0.0.0.0");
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
		const shown = parse(text.replaceAll(/^ {8}# (?!契约模板)/gm, " ".repeat(8))) as any;
		assert.equal(load((c) => { project(c).templates = shown.tenants[0].projects[0].templates; }).tenants[0]!.projects[0]!.templates!.length, 1);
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
