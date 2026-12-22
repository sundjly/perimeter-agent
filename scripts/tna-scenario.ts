/**
 * `npm run tna:demo` 与端到端测试共用的场景与装配：几个带真实测试的小仓库、mock 模型的回答规则、
 * 「mock 模型 → 模型网关 → 网关」三段链路，以及对应的 TNA 配置。这里不往 TNA 的库里写任何东西。
 */
import { type ChildProcess, execFileSync, spawn } from "node:child_process";
import { existsSync, mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { dirname, join, resolve } from "node:path";
import { LocalBackend } from "../src/gateway/execution-backend.ts";
import { Gateway } from "../src/gateway/server.ts";
import { ModelGateway } from "../src/modelgw/server.ts";

export const ROOT = resolve(import.meta.dirname, "..");
export const EXECUTOR_MODEL = "mock-model";
export const VERIFIER_MODEL = "mock-verifier";
export const OWNER = "lin";
export const MEMBER = "zhao";
export const REQUIREMENT = "把商城、管理台、帮助中心、旧版活动页的登录页接入新验证码组件，先灰度";
export const BUG = "修复网关里登录会话 5 秒就过期的 bug";

// ───────────────────────────── 仓库 ─────────────────────────────

export const SITES = [
	{ id: "web-shop", name: "商城" },
	{ id: "web-admin", name: "管理台" },
	{ id: "web-help", name: "帮助中心" },
	{ id: "web-legacy", name: "旧版活动页" },
] as const;
export const SERVICE_REPO = "api-gateway";

const lines = (...l: string[]): string => `${l.join("\n")}\n`;

const siteFiles = (name: string): Record<string, string> => ({
	"package.json": lines(`{ "name": "site", "private": true, "type": "module" }`),
	"README.md": lines(`# ${name}`, "", "登录页在 src/login/。"),
	"CHANGES.md": lines("# 变更记录"),
	"src/analytics.js": lines("export const events = [];", "export const track = (name) => events.push(name);"),
	"src/login/login.js": lines("export function login(user, password) {", "\treturn { ok: Boolean(user && password) };", "}"),
	"test/login.test.js": lines(
		`import assert from "node:assert/strict";`,
		`import { existsSync } from "node:fs";`,
		`import { test } from "node:test";`,
		`import { login } from "../src/login/login.js";`,
		"",
		`const wired = existsSync(new URL("../src/login/captcha.js", import.meta.url));`,
		"",
		`test("账号密码登录", () => assert.equal(login("a", "b").ok, true));`,
		`test("灰度开启后必须通过验证码", { skip: !wired }, () => {`,
		`\tassert.equal(login("a", "b", { captcha: true }).ok, false);`,
		`\tassert.equal(login("a", "b", { captcha: true, token: "ok" }).ok, true);`,
		"});",
	),
});

const serviceFiles: Record<string, string> = {
	"package.json": lines(`{ "name": "api-gateway", "private": true, "type": "module" }`),
	"README.md": lines("# 接口网关", "", "登录会话有效期 30 分钟。"),
	"CHANGES.md": lines("# 变更记录"),
	"src/timeout.js": lines("export const TTL_MS = 5_000;", "export const expired = (startedAt, now) => now - startedAt > TTL_MS;"),
	"test/timeout.test.js": lines(
		`import assert from "node:assert/strict";`,
		`import { test } from "node:test";`,
		`import { expired } from "../src/timeout.js";`,
		"",
		`test("刚登录的会话不过期", () => assert.equal(expired(0, 1_000), false));`,
	),
};

export function git(cwd: string, ...args: string[]): string {
	return execFileSync("git", ["-c", "user.name=seed", "-c", "user.email=seed@localhost", "-c", "commit.gpgsign=false", "-c", "push.negotiate=false", "-c", "core.hooksPath=/dev/null", ...args], {
		cwd, encoding: "utf8", stdio: ["ignore", "pipe", "pipe"],
		env: { PATH: process.env.PATH ?? "", HOME: cwd, GIT_CONFIG_NOSYSTEM: "1", GIT_CONFIG_GLOBAL: "/dev/null" },
	}).trim();
}

/** 返回仓库 id → 目录 */
export function seedRepos(dir: string): Record<string, string> {
	const out: Record<string, string> = {};
	const all = [...SITES.map((s) => ({ id: s.id as string, files: siteFiles(s.name) })), { id: SERVICE_REPO, files: serviceFiles }];
	for (const { id, files } of all) {
		const repo = join(dir, id);
		for (const [name, body] of Object.entries(files)) {
			mkdirSync(dirname(join(repo, name)), { recursive: true });
			writeFileSync(join(repo, name), body);
		}
		git(repo, "init", "--quiet", "-b", "main");
		git(repo, "add", "-A");
		git(repo, "commit", "--quiet", "-m", "初始提交");
		out[id] = repo;
	}
	return out;
}

// ───────────────────────────── mock 模型的规则 ─────────────────────

const captchaJs = lines("export const verifyCaptcha = (token) => token === \"ok\";");
/** 只有商城这次要打点：event 为空时不带埋点 */
const loginJs = (event: string, extraImport = "", guard = "options.captcha && ") => lines(
	...(event ? [`import { track } from "../analytics.js";`] : []),
	`import { verifyCaptcha } from "./captcha.js";`,
	...(extraImport ? [extraImport] : []),
	"",
	"export function login(user, password, options = {}) {",
	`\tif (${guard}!verifyCaptcha(options.token)) return { ok: false, reason: "captcha" };`,
	...(event ? [`\ttrack("${event}");`] : []),
	"\treturn { ok: Boolean(user && password) };",
	"}",
);

const write = (path: string, content: string) => ({ tool: "write", args: { path, content } });
/** 网关要求改已有文件前先读过它（src/runtime/edit-cas.ts） */
const read = (path: string) => ({ tool: "read", args: { path } });
const bash = (command: string) => ({ tool: "bash", args: { command } });
const done = (summary: string, extra: Record<string, unknown> = {}) => ({ report: { status: "done", summary, ...extra }, text: summary });
const goal = (text: string) => `目标：${text}`;

export const childGoal = (site: string): string => `${site}登录页接入验证码组件`;
/** 只出现在执行者自述里：验证者的请求里不该有它 */
export const NOTE_MARK = "取舍备忘-仅执行者可见";

const CRITERIA = [
	...SITES.map((s, i) => ({ id: `c${i + 1}`, text: `${s.name}：登录测试通过，灰度开启时验证码生效`, check: "machine", checkId: "test", repo: s.id })),
	{ id: "c5", text: "验证码组件加载失败时仍可登录", check: "human" },
];

export function mockRules(delayMs: number): unknown {
	const paused = <T extends object>(step: T) => ({ ...step, delayMs });
	const feature = (event: string, extra: Record<string, unknown> = {}) => [
		paused(write("src/login/captcha.js", captchaJs)),
		read("src/login/login.js"),
		write("src/login/login.js", loginJs(event)),
		done("登录页接入了新验证码组件，默认关闭，按灰度开关启用。", {
			changeGroups: [{ intent: "接入验证码", summary: "新增组件并在登录前校验", files: ["src/login/captcha.js", "src/login/login.js"] }],
			tradeoffs: [`${NOTE_MARK}：开关放在调用参数里，没有接配置中心`],
			...extra,
		}),
	];
	return {
		rules: [
			{ matchLast: "本轮只做计划", steps: [done("已给出计划", { plan: ["阅读相关代码", "做最小改动", "运行测试"] })] },
			{ match: goal(childGoal("商城")), matchLast: "人纠正了上下文", steps: [
				paused(read("src/login/login.js")),
				write("src/login/login.js", loginJs("login_submit_v2")),
				done("按新版埋点规范改了事件名。", { changeGroups: [{ intent: "埋点改为新版", summary: "事件名 login_submit_v2", files: ["src/login/captcha.js", "src/login/login.js"] }] }),
			] },
			{ matchLast: "审阅要求修改", steps: [
				paused(bash("printf -- '- 按审阅意见调整\\n' >> CHANGES.md")),
				done("按审阅意见做了调整。", { changeGroups: [{ intent: "按意见返工", summary: "记录并调整", files: ["CHANGES.md"] }] }),
			] },
			{ match: goal(childGoal("管理台")), matchLast: "人的决定", steps: [
				paused(write("src/login/captcha.js", captchaJs)),
				write("src/login/compat.js", lines("// 旧版 ui-kit 的适配层，统一升级后删除", "export const asLegacyEvent = (name) => name;")),
				read("src/login/login.js"),
				write("src/login/login.js", loginJs("", `export { asLegacyEvent } from "./compat.js";`)),
				done("按决定加了兼容层，没有升级依赖。", { changeGroups: [{ intent: "兼容层接入", summary: "适配旧版组件库", files: ["src/login/captcha.js", "src/login/compat.js", "src/login/login.js"] }] }),
			] },
			{ match: goal(childGoal("帮助中心")), matchLast: "系统运行判据未通过", steps: [
				read("src/login/login.js"),
				write("src/login/login.js", loginJs("")),
				done("修复：验证码只在灰度开启时校验。", { changeGroups: [{ intent: "接入验证码", summary: "加上灰度判断", files: ["src/login/captcha.js", "src/login/login.js"] }] }),
			] },
			{ match: goal(childGoal("商城")), steps: feature("login_submit_v1", { cited: [{ cite: "M1", step: "按埋点规范打点" }] }) },
			{ match: goal(childGoal("管理台")), steps: [
				paused(bash("cat package.json")),
				{ report: {
					status: "decision", summary: "管理台锁着旧版组件库，新验证码组件直接装会冲突。",
					decision: {
						question: "管理台的组件库是旧版，和新验证码组件版本冲突，怎么处理？",
						options: [
							{ label: "加兼容层", consequence: "只在管理台多一个适配文件，以后统一升级时删掉" },
							{ label: "升级依赖", consequence: "改依赖清单与锁文件，管理台其他页面要一起回归" },
						],
						recommended: 0,
					},
					learned: [{ content: "管理台的组件库仍是旧版，接新组件需要兼容层", subject: "admin-ui-kit" }],
				}, text: "需要你拿个主意。" },
			] },
			// 第一次漏了灰度判断：判据会真的失败，再由系统打回
			{ match: goal(childGoal("帮助中心")), steps: [
				paused(write("src/login/captcha.js", captchaJs)),
				read("src/login/login.js"),
				write("src/login/login.js", loginJs("", "", "")),
				done("接入了验证码组件。"),
			] },
			{ match: goal(childGoal("旧版活动页")), steps: feature("") },
			{ match: "会话 5 秒就过期", steps: [
				paused(read("src/timeout.js")),
				write("src/timeout.js", lines("export const TTL_MS = 30 * 60_000;", "export const expired = (startedAt, now) => now - startedAt > TTL_MS;")),
				write("test/regression.test.js", lines(
					`import assert from "node:assert/strict";`,
					`import { test } from "node:test";`,
					`import { expired } from "../src/timeout.js";`,
					"",
					`test("20 分钟内不过期", () => assert.equal(expired(0, 20 * 60_000), false));`,
				)),
				done("会话有效期从 5 秒改为 30 分钟，并补了回归测试。", { changeGroups: [{ intent: "修复过期时间", summary: "单位写错", files: ["src/timeout.js", "test/regression.test.js"] }] }),
			] },
			// 依赖清单是敏感路径：网关会停下来等人批准
			{ match: "依赖版本升级", steps: [
				paused(read("package.json")),
				write("package.json", lines(`{ "name": "site", "private": true, "type": "module", "version": "2.0.0" }`)),
				done("升级了依赖版本。", { changeGroups: [{ intent: "升级依赖", summary: "版本号", files: ["package.json"] }] }),
			] },
			{ match: "按钮文案", steps: [
				paused(write("src/login/copy.js", lines("export const SUBMIT_LABEL = \"安全登录\";"))),
				done("改了登录按钮文案。", { changeGroups: [{ intent: "改文案", summary: "登录按钮", files: ["src/login/copy.js"] }] }),
			] },
			{ match: "", steps: [
				paused(bash("printf -- '- 处理了一个请求（mock 模型）\\n' >> CHANGES.md")),
				done("演示用的 mock 模型只在 CHANGES.md 记了一笔；接真实模型才会按内容改代码。", { changeGroups: [{ intent: "记录请求", summary: "mock 模型的占位改动", files: ["CHANGES.md"] }] }),
			] },
		],
		drafter: [
			{ match: "验证码组件", response: {
				criteria: CRITERIA, constraints: ["默认关闭，按灰度开关启用"], size: "L", autonomy: "L3",
				openQuestions: ["旧版活动页下月下线，还要改吗？不改就在下面点「不做」"],
				repos: SITES.map((s) => s.id),
				subtasks: SITES.map((s, i) => ({ key: s.id, goal: childGoal(s.name), repo: s.id, criteriaIds: [`c${i + 1}`, "c5"], dependsOn: [] })),
			} },
			{ match: "会话 5 秒就过期", response: {
				criteria: [
					{ id: "c1", text: "现有测试与回归测试通过", check: "machine", checkId: "test", repo: SERVICE_REPO },
					{ id: "c2", text: "30 分钟内的会话不被登出", check: "human", repo: SERVICE_REPO },
				],
				autonomy: "L3",
			} },
		],
		verifier: [{ match: "", delayMs: Math.min(delayMs, 1500), response: { conclusion: "pass", findings: [{ severity: "info", text: "改动与判据一致，没有发现超范围修改" }] } }],
		attribution: [],
	};
}

// ───────────────────────────── 链路 ─────────────────────────────

export interface Stack {
	dir: string;
	repos: Record<string, string>;
	workspaceRoot: string;
	gatewayUrl: string;
	gatewayToken: string;
	modelUrl: string;
	modelToken: string;
	modelLog: string;
	/** 模型端点收到的请求 */
	requests(): { kind: string; rule: number; step: number; user: string; body: { messages: unknown[] } }[];
	/** 网关里活着的会话数（网关不在本进程时恒为 0） */
	sessionCount(): number;
	close(): Promise<void>;
}

export async function startMockModel(dir: string, delayMs: number, track: (child: ChildProcess) => void = () => {}): Promise<{ child: ChildProcess; url: string; log: string }> {
	const rules = join(dir, "rules.json");
	const log = join(dir, "model.jsonl");
	writeFileSync(rules, JSON.stringify(mockRules(delayMs)));
	const child = spawn(process.execPath, [join(ROOT, "tests/fixtures/tna-mock-model.mjs"), "0", rules, log], { stdio: ["ignore", "pipe", "inherit"] });
	// 先交出子进程再等端口：等的过程中失败也能收掉它
	track(child);
	const port = await new Promise<number>((done, fail) => {
		const timer = setTimeout(() => fail(new Error("mock 模型启动超时")), 10_000);
		child.once("exit", () => { clearTimeout(timer); fail(new Error("mock 模型启动失败")); });
		child.stdout!.once("data", (d) => { clearTimeout(timer); done(JSON.parse(String(d)).port); });
	});
	return { child, url: `http://127.0.0.1:${port}/v1`, log };
}

export interface StackOptions {
	delayMs?: number;
	/** 不在本进程里起网关（由调用方另起进程） */
	noGateway?: boolean;
	approvalTimeoutMs?: number;
	idleTimeoutMs?: number;
	maxSessions?: number;
}

export async function startStack(dir: string, options: StackOptions = {}): Promise<Stack> {
	const closers: (() => unknown)[] = [];
	const close = async () => {
		for (let step = closers.pop(); step; step = closers.pop()) await step();
	};
	try {
		const repos = seedRepos(join(dir, "repos"));
		const workspaceRoot = join(dir, "ws");
		const gatewayToken = "tna-demo-gateway-token";
		const modelToken = "tna-demo-model-token";
		const mock = await startMockModel(dir, options.delayMs ?? 0, (child) => closers.push(() => child.kill("SIGKILL")));
		const modelGw = new ModelGateway({
			port: 0, host: "127.0.0.1", token: modelToken,
			upstreams: [{ id: "mock", baseUrl: mock.url, apiKey: "upstream-key-stays-here" }],
			egressAllowlist: ["127.0.0.1"],
		});
		closers.push(() => modelGw.close());
		const modelUrl = `http://127.0.0.1:${await modelGw.listen()}/v1`;
		let gatewayUrl = "";
		let sessions = () => 0;
		if (!options.noGateway) {
			const gateway = new Gateway({
				mode: "demo", port: 0, host: "127.0.0.1", token: gatewayToken,
				policyFile: join(ROOT, "config/policy.yaml"), auditFile: join(dir, "audit.jsonl"),
				workspaceRoot, stateRoot: join(dir, "gateway-state"), webRoot: join(ROOT, "web"),
				model: { baseUrl: modelUrl, token: modelToken, model: EXECUTOR_MODEL },
				// 网关默认审批 120 秒过期；部署值见 docs/tna/README.md
				backend: new LocalBackend(), approvalTimeoutMs: options.approvalTimeoutMs ?? 10 * 60_000,
				...(options.idleTimeoutMs ? { idleTimeoutMs: options.idleTimeoutMs } : {}),
				...(options.maxSessions ? { maxSessions: options.maxSessions } : {}),
			});
			closers.push(() => gateway.close());
			sessions = () => gateway.sessionCount;
			gatewayUrl = `http://127.0.0.1:${await gateway.listen()}`;
		}
		return {
			dir, repos, workspaceRoot, gatewayUrl, gatewayToken, modelUrl, modelToken, modelLog: mock.log,
			sessionCount: () => sessions(),
			requests: () => (existsSync(mock.log) ? readFileSync(mock.log, "utf8").trim().split("\n").filter(Boolean).map((l) => JSON.parse(l)) : []),
			close,
		};
	} catch (err) {
		await close();
		throw err;
	}
}

// ───────────────────────────── TNA 配置 ─────────────────────────────

export interface ConfigOptions {
	token: string;
	port?: number;
	real?: { executor: string; verifier: string; prices?: { inputPerMTok: number; outputPerMTok: number; cacheReadPerMTok: number } };
}

/** 返回配置对象与它引用的环境变量；密钥不进配置文件 */
export function tnaConfig(stack: Stack, options: ConfigOptions): { config: Record<string, unknown>; env: Record<string, string> } {
	const executor = options.real?.executor ?? EXECUTOR_MODEL;
	const prices = options.real?.prices ?? { inputPerMTok: 3, outputPerMTok: 15, cacheReadPerMTok: 0.3 };
	const endpoint = (model: string) => ({ baseUrl: stack.modelUrl, tokenEnv: "TNA_MODEL_TOKEN", model, prices });
	const repo = (id: string, name: string) => ({ id, name, source: stack.repos[id], checks: [{ id: "test", label: `${name}测试`, command: "node --test" }] });
	const project = (id: string, name: string, aliases: string[], repos: unknown[], taskTypes: string[]) => ({
		id, name, aliases, repos, taskTypes, owners: [OWNER], members: [MEMBER],
		defaults: { budget: { timeMin: 180, costUsd: 10, interrupts: 6 }, autonomy: "L3" }, maxAutonomy: "L3",
	});
	return {
		config: {
			server: { host: "127.0.0.1", port: options.port ?? 0 },
			db: join(stack.dir, "tna.sqlite"),
			auth: { mode: "demo", tokenEnv: "TNA_TOKEN", tenant: "demo" },
			gateway: {
				url: stack.gatewayUrl, workspaceRoot: stack.workspaceRoot, backend: "local", serviceActor: "tna-service",
				credentials: { tokenEnv: "TNA_GATEWAY_TOKEN" }, stallTimeoutMs: 120_000,
				prices,
			},
			models: {
				executor: { model: executor },
				drafter: endpoint(executor),
				attribution: endpoint(executor),
				verifier: { different: endpoint(options.real?.verifier ?? VERIFIER_MODEL) },
			},
			scheduler: { slots: 8, sweepMs: 1000 },
			tenants: [{
				id: "demo", admins: [OWNER],
				projects: [
					project("account", "账户体系", ["账户", "登录页", ...SITES.map((s) => s.name)], SITES.map((s) => repo(s.id, s.name)), ["改动", "修 bug"]),
					project("platform", "平台服务", ["网关", "接口网关"], [repo(SERVICE_REPO, "接口网关")], ["改动", "修 bug"]),
				],
			}],
		},
		env: { TNA_TOKEN: options.token, TNA_GATEWAY_TOKEN: stack.gatewayToken, TNA_MODEL_TOKEN: stack.modelToken },
	};
}

// ───────────────────────────── 子进程 ───────────────────────────────

export interface Proc { child: ChildProcess; url: string; output(): string; kill9(): Promise<void> }

/** 起仓库里的一个 node 入口，等它打印监听地址（ready 的第 1 个捕获组） */
export async function launch(args: string[], env: Record<string, string>, ready: RegExp, track: (child: ChildProcess) => void): Promise<Proc> {
	const child = spawn(process.execPath, args, { cwd: ROOT, env: { PATH: process.env.PATH!, HOME: process.env.HOME ?? "/tmp", ...env }, stdio: ["ignore", "pipe", "pipe"] });
	track(child);
	let text = "";
	child.stdout!.on("data", (d) => (text += d));
	child.stderr!.on("data", (d) => (text += d));
	const exited = new Promise<void>((r) => child.once("exit", () => r()));
	const deadline = Date.now() + 15_000;
	let hit: RegExpExecArray | null;
	while (!(hit = ready.exec(text))) {
		if (child.exitCode !== null || Date.now() > deadline) throw new Error(`子进程 ${args[0]} 没有就绪：${text}`);
		await new Promise((r) => setTimeout(r, 30));
	}
	return { child, url: hit[1]!, output: () => text, kill9: async () => { child.kill("SIGKILL"); await exited; } };
}

/** 与 docs/tna/README.md 一致地启动网关命令行 */
export function launchGateway(stack: Stack, port: number, track: (child: ChildProcess) => void, extra: Record<string, string> = {}): Promise<Proc> {
	return launch(["src/gateway/server.ts"], {
		PERIMETER_MODE: "demo", PERIMETER_TOKEN: stack.gatewayToken, PORT: String(port),
		PERIMETER_WORKSPACES: stack.workspaceRoot, PERIMETER_AUDIT_FILE: join(stack.dir, "audit.jsonl"),
		PERIMETER_MODEL_GATEWAY_URL: stack.modelUrl, PERIMETER_MODEL_PROXY_TOKEN: stack.modelToken, PERIMETER_MODEL: EXECUTOR_MODEL,
		...extra,
	}, /(http:\/\/127\.0\.0\.1:\d+)\//, track);
}

// ───────────────────────────── 公开接口 ─────────────────────────────

export type Api = <T = any>(method: string, path: string, body?: unknown, actor?: string) => Promise<T>;

export function apiClient(url: string, token: string, defaultActor = OWNER): Api {
	return async (method, path, body, actor = defaultActor) => {
		const res = await fetch(`${url}/api/v1${path}`, {
			method,
			headers: { authorization: `Bearer ${token}`, "x-actor": encodeURIComponent(actor), ...(body === undefined ? {} : { "content-type": "application/json" }) },
			...(body === undefined ? {} : { body: JSON.stringify(body) }),
			signal: AbortSignal.timeout(30_000),
		});
		const data: any = await res.json();
		if (!res.ok) throw new Error(`${method} ${path} → ${res.status} ${data.error?.code} ${data.error?.message}`);
		return data;
	};
}

/** 像人一样经接口写记忆。返回旧版埋点规范那一条的 id */
export async function seedMemories(api: Api): Promise<string> {
	const old = await api("POST", "/memories", { layer: "org", namespace: "org", content: "埋点规范 v1：登录页提交时打点 login_submit_v1", tags: ["改动"] });
	await api("POST", "/memories", { layer: "user", namespace: `user:${OWNER}`, content: "登录页这类改动我偏好先灰度，再全量", tags: ["改动"] });
	await api("POST", "/memories", { layer: "project", namespace: "project:account", content: "验证码组件接入规范：登录前校验，token 不落日志", tags: ["改动"] });
	await api("POST", "/memories", { layer: "project", namespace: "project:account", content: "上次登录页迁移踩坑：帮助中心没有单独的灰度配置，容易漏掉开关", tags: ["改动"] });
	return old.memory.id;
}
