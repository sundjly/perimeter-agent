/** 本机模式：识别项目、生成与追加配置、命令行的出错提示。完整启动由 scripts/package-smoke.ts 覆盖。 */
import assert from "node:assert/strict";
import { execFileSync, spawnSync } from "node:child_process";
import { mkdirSync, mkdtempSync, readFileSync, rmSync, statSync, writeFileSync } from "node:fs";
import { once } from "node:events";
import { createServer } from "node:http";
import type { AddressInfo } from "node:net";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { after, before, describe, test } from "node:test";
import { PolicyEngine } from "../src/policy/engine.ts";
import { type DetectedAgent, KNOWN_AGENTS, olderThan } from "../src/tna/agents/detect.ts";
import { findPi, type PiAccess, saveKey } from "../src/tna/agents/pi-keys.ts";
import { agentEnv } from "../src/tna/agents/proc.ts";
import { addAgents, addPiModels, addProject, createConfig, localToken, openHome, TOKEN_ENV } from "../src/tna/cli/home.ts";
import { detectProject } from "../src/tna/cli/project.ts";
import { loadServerConfig } from "../src/tna/server-config.ts";

const ROOT = resolve(import.meta.dirname, "..");
const policy = PolicyEngine.fromYaml(readFileSync(join(ROOT, "config/policy.yaml"), "utf8"));
const agent = (id: string): DetectedAgent => ({ ...KNOWN_AGENTS.find((a) => a.id === id)!, path: `/bin/${id}`, outdated: false, signedIn: true });

describe("本机模式", () => {
	let dir: string;
	before(() => { dir = mkdtempSync(join(tmpdir(), "tna-cli-")); });
	after(() => rmSync(dir, { recursive: true, force: true }));
	const repo = (name: string, files: Record<string, string>, commit = true) => {
		const path = join(dir, name);
		mkdirSync(path, { recursive: true });
		for (const [file, text] of Object.entries(files)) writeFileSync(join(path, file), text);
		execFileSync("git", ["init", "-q", path]);
		if (commit) execFileSync("git", ["-C", path, "-c", "user.name=t", "-c", "user.email=t@t", "commit", "--allow-empty", "-qm", "i"]);
		return path;
	};

	test("按锁文件认包管理器；占位的测试脚本不算；策略不放行的命令不写进配置", () => {
		const node = repo("node", { "package.json": JSON.stringify({ scripts: { test: "vitest", lint: "eslint .", "type-check": "tsc" }, devDependencies: { vitest: "1" } }), "pnpm-lock.yaml": "" });
		const found = detectProject(node, policy);
		assert.deepEqual(found.checks.map((c) => c.command), ["pnpm test", "pnpm run type-check", "pnpm run lint"]);
		assert.equal(found.setup, "pnpm install --frozen-lockfile");
		const empty = detectProject(repo("empty", { "package.json": JSON.stringify({ scripts: { test: 'echo "Error: no test specified" && exit 1' } }) }), policy);
		assert.deepEqual([empty.checks, empty.setup], [[], undefined]);
		assert.deepEqual(detectProject(repo("go", { "go.mod": "module x" }), policy).checks.map((c) => c.command), ["go test ./..."]);
		const strict = PolicyEngine.fromYaml('version: 1\nrules:\n  - name: no-make\n    tool: bash\n    deny_patterns: ["make *"]\n');
		assert.deepEqual(detectProject(repo("make", { Makefile: "test:\n\ttrue\n" }), strict).checks, []);
	});

	test("生成的配置能直接加载；再登记仓库只追加，不动人写的内容", () => {
		const home = openHome({ TNA_HOME: join(dir, "home") });
		const token = localToken(home);
		assert.equal(localToken(home), token, "重启后令牌不变");
		assert.equal(statSync(home.token).mode & 0o777, 0o600);
		const shop = detectProject(repo("shop.web", { "package.json": '{"scripts":{"test":"x"}}' }), policy);
		createConfig(home, [agent("claude")], shop);
		const load = () => loadServerConfig(home.config, { [TOKEN_ENV]: token });
		assert.equal(load().tenants[0]!.projects[0]!.id, "shop-web");
		assert.deepEqual(load().models.verifier.different, [{ agent: "claude", model: "opus" }], "只有一家时换模型验证");

		writeFileSync(home.config, readFileSync(home.config, "utf8").replace("  port: 8788", "  port: 9999 # 我改的"));
		assert.equal(addProject(home, shop), false, "同一个目录不重复登记");
		assert.equal(addProject(home, { ...shop, source: repo("other", {}) }), true);
		assert.match(readFileSync(home.config, "utf8"), /port: 9999 # 我改的/);
		assert.deepEqual(load().tenants[0]!.projects.map((p) => p.id), ["shop-web", "shop-web-2"]);

		assert.deepEqual(addAgents(home, [agent("claude"), agent("codex")]), ["Codex"]);
		assert.deepEqual(load().models.verifier.different, [{ agent: "codex" }], "有了第二家就交给它验证");
		assert.deepEqual(addAgents(home, [agent("codex")]), []);
	});

	test("自带的 pi：只有它也能开工，写的和查的用不同模型；环境里碰巧有的密钥不主动花", async () => {
		const shop = detectProject(repo("pi-shop", { "package.json": '{"scripts":{"test":"x"}}' }), policy);
		const start = (name: string, agents: DetectedAgent[]) => {
			const home = openHome({ TNA_HOME: join(dir, name) });
			createConfig(home, agents, shop);
			return { home, load: () => loadServerConfig(home.config, { [TOKEN_ENV]: localToken(home) }) };
		};
		const pi = (access: PiAccess | undefined): DetectedAgent => ({ id: "pi", name: "pi", kind: "pi", command: "pi", args: [], loginHint: "", path: "", outdated: false, signedIn: true, pi: access! });
		const keys = join(dir, "keys.json");
		assert.equal(await findPi(keys, {}), undefined, "没有密钥也没有本机模型");
		const ambient = pi(await findPi(keys, { OPENAI_API_KEY: "sk" }));
		saveKey(keys, "openrouter", "or-key");
		assert.equal(statSync(keys).mode & 0o777, 0o600);
		const chosen = pi(await findPi(keys, { OPENAI_API_KEY: "sk" }));
		assert.deepEqual([ambient.pi!.source, ambient.pi!.ambient, chosen.pi!.source, chosen.pi!.ambient], ["OPENAI_API_KEY", true, "tna key", false]);

		const alone = start("pi-only", [chosen]).load();
		assert.equal(alone.executorModel, "pi/openrouter/anthropic/claude-sonnet-5.6");
		assert.deepEqual(alone.models.verifier.different, [{ agent: "pi", model: "openrouter/openai/gpt-6-sol" }]);
		assert.deepEqual(start("pi-claude", [agent("claude"), chosen]).load().models.verifier.different, [{ agent: "pi", model: "openrouter/openai/gpt-6-sol" }], "专门存的密钥拿来复核");
		assert.deepEqual(start("pi-ambient", [agent("claude"), ambient]).load().models.verifier.different, [{ agent: "claude", model: "opus" }]);

		const late = start("pi-late", [agent("claude")]);
		assert.deepEqual(addAgents(late.home, [ambient]), ["pi"]);
		assert.deepEqual(late.load().models.verifier.different, [{ agent: "claude", model: "opus" }]);
		assert.equal(addPiModels(late.home, chosen.pi!.tuning), true);
		const added = late.load().agents!.list[1]!;
		assert.equal(added.model, "openai/gpt-6-sol", "原来默认的模型不动");
		assert.ok(added.models!.includes("openrouter/anthropic/claude-sonnet-5.6"));
		saveKey(keys, "openrouter", undefined);
		assert.equal(await findPi(keys, {}), undefined);
	});

	test("本机模型：Ollama 开着就用它，不要密钥；写代码的模型优先，不拿嵌入模型", async () => {
		const server = createServer((_req, res) => res.end(JSON.stringify({ data: [{ id: "nomic-embed-text" }, { id: "llama4" }, { id: "qwen3-coder" }] }))).listen(0, "127.0.0.1");
		await once(server, "listening");
		try {
			const found = await findPi(undefined, { OLLAMA_HOST: `127.0.0.1:${(server.address() as AddressInfo).port}` });
			assert.deepEqual([found!.provider, found!.ambient, found!.tuning], ["Ollama", false, { model: "ollama/qwen3-coder", models: ["ollama/llama4"], verifier: "ollama/llama4" }]);
		} finally {
			server.close();
		}
	});

	const cli = (args: string[], cwd: string, extra: NodeJS.ProcessEnv = {}) => {
		const bin = join(dir, "bin");
		mkdirSync(bin, { recursive: true });
		for (const name of ["git", "sh"]) try { execFileSync("ln", ["-s", execFileSync("which", [name], { encoding: "utf8" }).trim(), join(bin, name)], { stdio: "ignore" }); } catch { /* 已经有了 */ }
		const r = spawnSync(process.execPath, ["--disable-warning=ExperimentalWarning", join(ROOT, "src/tna/cli.ts"), ...args], { cwd, encoding: "utf8", env: { PATH: bin, HOME: join(dir, "nohome"), TNA_HOME: join(dir, "home-cli"), TNA_LANG: "zh", ...extra } });
		return { code: r.status, text: r.stdout + r.stderr };
	};

	test("出错时说清楚下一步，不甩堆栈；跟随系统语言", () => {
		assert.match(cli(["--no-open"], dir).text, /请在一个 git 仓库的目录里运行 tna/);
		assert.match(cli(["--no-open"], repo("nocommit", {}, false)).text, /还没有任何提交/);
		const none = cli(["--no-open"], join(dir, "node"));
		assert.equal(none.code, 1);
		assert.match(none.text, /没有找到能用的编码 agent/);
		assert.doesNotMatch(none.text, /\bat .*\.ts:/);
		assert.doesNotMatch(cli(["--no-open"], join(dir, "node"), { TNA_LANG: "en" }).text, /[\u4e00-\u9fff]/);
		assert.doesNotMatch(cli(["--help"], dir, { TNA_LANG: "en" }).text, /[\u4e00-\u9fff]/);
		assert.equal(cli(["--port", "x"], dir).code, 2);
		assert.equal(cli(["--version"], dir).text.trim(), JSON.parse(readFileSync(join(ROOT, "package.json"), "utf8")).version);
	});

	test("给 agent 的环境：滤掉密钥与嵌套标记，保留它自己的登录与限额", () => {
		const base = { PATH: "/bin", GITHUB_TOKEN: "x", DB_PASSWORD: "x", ANTHROPIC_API_KEY: "a", OPENAI_API_KEY: "o", CLAUDE_CODE_SESSION_ID: "s", CLAUDE_CODE_MAX_OUTPUT_TOKENS: "3000", MAX_THINKING_TOKENS: "0", MY_TOKEN: "m" };
		const env = agentEnv("claude", { base, passEnv: ["MY_TOKEN"] });
		assert.deepEqual(["PATH", "ANTHROPIC_API_KEY", "CLAUDE_CODE_MAX_OUTPUT_TOKENS", "MAX_THINKING_TOKENS", "MY_TOKEN"].filter((k) => !env[k]), []);
		assert.deepEqual(["GITHUB_TOKEN", "DB_PASSWORD", "OPENAI_API_KEY", "CLAUDE_CODE_SESSION_ID"].filter((k) => env[k]), []);
	});

	test("版本比较按数字", () => {
		assert.equal(olderThan("2.0.9", "2.1.0"), true);
		assert.equal(olderThan("2.10.0", "2.9.9"), false);
		assert.equal(olderThan("2.1.0", "2.1.0"), false);
	});
});

test("还没有提交的仓库：tonight 用一句话说清楚，不甩出 git 原文", () => {
	const empty = mkdtempSync(join(tmpdir(), "tna-empty-"));
	try {
		execFileSync("git", ["init", "-q", empty]);
		const r = spawnSync(process.execPath, ["--disable-warning=ExperimentalWarning", join(ROOT, "src/tna/cli.ts"), "tonight", empty], { encoding: "utf8", env: { ...process.env, TNA_LANG: "zh" } });
		assert.equal(r.status, 2);
		assert.match(r.stderr + r.stdout, /还没有提交/);
		assert.doesNotMatch(r.stderr + r.stdout, /fatal/);
	} finally {
		rmSync(empty, { recursive: true, force: true });
	}
});
