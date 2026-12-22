#!/usr/bin/env -S node --disable-warning=ExperimentalWarning
/** `tna`：在仓库目录里运行，几秒后浏览器里就能交办任务。 */
import { execFile } from "node:child_process";
import { existsSync, readFileSync, realpathSync } from "node:fs";
import { join, resolve } from "node:path";
import { parseArgs } from "node:util";
import { resolveLang, setLang, ts } from "../../web/tna/i18n.js";
import { canScrub } from "./agents/claude.ts";
import { AgentModelClient } from "./agents/model-client.ts";
import { type DetectedAgent, detectAgents, KNOWN_AGENTS } from "./agents/detect.ts";
import { addAgents, addProject, createConfig, DEFAULT_PORT, type Home, localActor, localToken, openHome, TOKEN_ENV } from "./cli/home.ts";
import { detectProject, gitRoot, hasCommits } from "./cli/project.ts";
import type { TnaRuntime } from "./main.ts";
import type { ServerConfig } from "./server-config.ts";

const ROOT = join(import.meta.dirname, "../..");
const env = process.env;
setLang(resolveLang(env.TNA_LANG, env.LC_ALL || env.LC_MESSAGES || env.LANG || Intl.DateTimeFormat().resolvedOptions().locale));

const say = (line: string): void => console.log(ts(line));
const tint = (code: number, text: string): string => (process.stdout.isTTY && !env.NO_COLOR ? `\x1b[${code}m${text}\x1b[0m` : text);

/** 说清楚就行，不要堆栈 */
class Stop extends Error {
	readonly code: number;
	constructor(message: string, code = 1) {
		super(message);
		this.code = code;
	}
}

const HELP = `用法：tna [命令] [仓库目录] [选项]
命令：
  tna               启动；当前目录是 git 仓库就登记进来，然后打开浏览器
  tna add [目录]    只登记仓库，不启动
  tna doctor        检查这台机器能不能用；--probe 会真的问每个 agent 一句话，--fix 把新装的 agent 加进配置
  tna serve <配置>  按配置文件启动服务端（团队部署）
  tna mcp           让别的 agent 通过 MCP 委派：读环境变量 TNA_URL 与 TNA_ACCESS_TOKEN
  tna verify-export <文件>  离线校验一份整租户导出
  tna push-key      生成手机推送用的私钥
选项：
  --port <端口>     第一次生成配置时用的端口，缺省 8788
  --no-open         不自动打开浏览器
  --version         版本号
配置、数据库和工作区都在 ~/.tna（可用 TNA_HOME 改）。`;

export const version = (): string => (JSON.parse(readFileSync(join(ROOT, "package.json"), "utf8")) as { version: string }).version;

async function loadConfig(home: Home): Promise<ServerConfig> {
	const { ConfigError, loadServerConfig } = await import("./server-config.ts");
	try {
		return loadServerConfig(home.config, { ...env, [TOKEN_ENV]: localToken(home) });
	} catch (err) {
		if (err instanceof ConfigError) throw new Stop(`${err.message}\n（${home.config}）`);
		throw err;
	}
}

const usable = (a: DetectedAgent): boolean => !a.outdated && a.signedIn !== false;

function noAgentHelp(found: DetectedAgent[]): string {
	const lines = found.map((a) => (a.outdated ? `${a.name} ${a.version} 太旧，至少要 ${a.minVersion}` : `${a.name} 还没登录：${ts(a.loginHint)}`));
	return ["没有找到能用的编码 agent。装好并登录下面任意一个，再运行一次 tna：", `  ${KNOWN_AGENTS.map((a) => a.name).join("、")}`, ...lines].map((l) => ts(l)).join("\n");
}

/** 登记目录里的仓库；返回配置是否新建或改动 */
async function register(home: Home, dir: string | undefined, port: number): Promise<void> {
	const root = gitRoot(resolve(dir ?? "."));
	if (dir !== undefined && !root) throw new Stop(`不是 git 仓库：${resolve(dir)}`);
	const fresh = !existsSync(home.config);
	if (!root) {
		if (fresh) throw new Stop("请在一个 git 仓库的目录里运行 tna，或者用 tna <仓库目录>");
		return;
	}
	if (!hasCommits(root)) throw new Stop("这个仓库还没有任何提交；先提交一次，agent 才有起点");
	const { PolicyEngine } = await import("../policy/engine.ts");
	const project = detectProject(root, PolicyEngine.fromYaml(readFileSync(join(ROOT, "config/policy.yaml"), "utf8")));
	if (fresh) {
		const found = await detectAgents();
		const agents = found.filter(usable);
		if (!agents.length) throw new Stop(noAgentHelp(found));
		createConfig(home, agents, project, port);
		say(`已生成配置：${home.config}`);
		say(`可用的 agent：${agents.map((a) => a.name).join("、")}`);
	} else if (!addProject(home, project)) return;
	say(`已登记仓库：${project.name}`);
	say(project.checks.length ? `自动验收命令：${project.checks.map((c) => c.command).join("、")}` : "没有认出测试命令：机器判据需要你在配置的 checks 里补上");
	if (project.setup) say(`每个任务的新工作区会先运行：${project.setup}`);
}

function openBrowser(url: string): void {
	const [command, ...args] = process.platform === "darwin" ? ["open", url] : process.platform === "win32" ? ["cmd", "/c", "start", "", url] : ["xdg-open", url];
	execFile(command!, args, () => {});
}

/** 同一个端口上已经有一个本机 TNA：直接用它 */
async function alreadyRunning(url: string, token: string): Promise<boolean> {
	try {
		const res = await fetch(`${url}/api/v1/me`, { headers: { authorization: `Bearer ${token}`, "x-actor": encodeURIComponent(localActor()) }, signal: AbortSignal.timeout(1500) });
		return res.ok;
	} catch {
		return false;
	}
}

function untilSignal(runtime: TnaRuntime): void {
	let stopping = false;
	const stop = () => {
		if (stopping) process.exit(1);
		stopping = true;
		say("正在停止；没做完的任务下次启动会接着做（再按一次 Ctrl-C 强制退出）");
		setTimeout(() => process.exit(1), 15_000).unref();
		void runtime.close().then(() => process.exit(0), (err: unknown) => {
			console.error(ts(`关闭失败：${err instanceof Error ? err.message : String(err)}`));
			process.exit(1);
		});
	};
	process.on("SIGTERM", stop);
	process.on("SIGINT", stop);
}

async function start(home: Home, dir: string | undefined, port: number, open: boolean): Promise<void> {
	const before = existsSync(home.config) ? readFileSync(home.config, "utf8") : undefined;
	await register(home, dir, port);
	const config = await loadConfig(home);
	const token = localToken(home);
	// 令牌放在 # 后面：浏览器不会把它发给服务器，也就不会进访问日志
	const link = (url: string) => `${url}/#login=${token}&actor=${encodeURIComponent(localActor())}`;
	const known = `http://${config.listen.host}:${config.listen.port}`;
	if (config.listen.port && await alreadyRunning(known, token)) {
		say(`TNA 已经在运行：${known}`);
		if (readFileSync(home.config, "utf8") !== before) say("配置刚改过，要重启那个 TNA 才会生效");
		console.log(link(known));
		if (open) openBrowser(link(known));
		return;
	}
	const { startTna } = await import("./main.ts");
	let runtime: TnaRuntime;
	try {
		runtime = await startTna(config, () => {});
	} catch (err) {
		if ((err as NodeJS.ErrnoException).code === "EADDRINUSE") throw new Stop(`端口 ${config.listen.port} 被别的程序占用：在 ${home.config} 里换一个 server.port`);
		throw err;
	}
	untilSignal(runtime);
	console.log(tint(1, `\n  TNA ${version()}`));
	console.log(`  ${tint(36, link(runtime.url))}\n`);
	say("在浏览器里交办任务。agent 只在自己的工作区里改，你验收后才会推出分支。按 Ctrl-C 停止。");
	if (open) openBrowser(link(runtime.url));
}

async function serve(file: string): Promise<void> {
	const { ConfigError, loadServerConfig } = await import("./server-config.ts");
	const { startTna } = await import("./main.ts");
	try {
		const runtime = await startTna(loadServerConfig(file));
		say(`TNA 已启动：${runtime.url}`);
		untilSignal(runtime);
	} catch (err) {
		if (err instanceof ConfigError) throw new Stop(err.message);
		throw err;
	}
}

async function doctor(home: Home, options: { probe: boolean; fix: boolean }): Promise<boolean> {
	let ok = true;
	const line = (state: "ok" | "warn" | "bad", text: string) => {
		if (state === "bad") ok = false;
		console.log(`${state === "ok" ? tint(32, "✓") : state === "warn" ? tint(33, "!") : tint(31, "✗")} ${ts(text)}`);
	};
	const [major = 0, minor = 0] = process.versions.node.split(".").map(Number);
	line(major > 22 || (major === 22 && minor >= 19) ? "ok" : "bad", `Node.js ${process.versions.node}（至少要 22.19）`);
	const git = await new Promise<string | undefined>((done) => execFile("git", ["--version"], (err, out) => done(err ? undefined : out.trim())));
	line(git ? "ok" : "bad", git ?? "没有找到 git");
	const found = await detectAgents();
	for (const a of found) {
		if (a.outdated) line("warn", `${a.name} ${a.version} 太旧，至少要 ${a.minVersion}`);
		else if (a.signedIn === false) line("warn", `${a.name} 还没登录：${ts(a.loginHint)}`);
		else line("ok", `${a.name} ${a.version ?? ""}`.trim());
	}
	if (!found.some(usable)) line("bad", "没有能用的编码 agent");
	if (!existsSync(home.config)) {
		line("warn", "还没有配置：在仓库目录里运行 tna 就会生成");
		return ok;
	}
	if (options.fix) {
		const added = addAgents(home, found.filter(usable));
		if (added.length) line("ok", `加进配置：${added.join("、")}`);
	}
	try {
		const config = await loadConfig(home);
		line("ok", `配置可用：${home.config}`);
		const projects = config.tenants.flatMap((t) => t.projects);
		for (const p of projects) for (const r of p.repos) line(r.checks.length ? "ok" : "warn", r.checks.length ? `仓库 ${r.name}：${r.checks.map((c) => c.command).join("、")}` : `仓库 ${r.name} 没有自动验收命令，每次都要你自己判断`);
		const keyed = ["ANTHROPIC_API_KEY", "ANTHROPIC_AUTH_TOKEN"].find((name) => env[name]);
		if (keyed && !canScrub() && config.agents?.list.some((a) => a.kind === "claude")) line("warn", `agent 执行的命令读得到环境变量 ${keyed}：改用 claude 的 /login，或在 Linux 上安装 bubblewrap`);
		if (options.probe) {
			await Promise.all((config.agents?.list ?? []).map(async (agent) => {
				const started = Date.now();
				try {
					const model = agent.fastModel ?? agent.model;
					await new AgentModelClient(agent, model).complete({ system: "Reply with exactly: ok", user: "ping", maxTokens: 16, timeoutMs: 90_000 });
					line("ok", `${agent.name ?? agent.id} 答复正常（${((Date.now() - started) / 1000).toFixed(1)} 秒）`);
				} catch (err) {
					line("bad", `${agent.name ?? agent.id} 用不了：${err instanceof Error ? err.message : String(err)}`);
				}
			}));
		}
	} catch (err) {
		line("bad", err instanceof Error ? err.message : String(err));
	}
	return ok;
}

export async function main(argv: string[]): Promise<number> {
	let parsed;
	try {
		parsed = parseArgs({
			args: argv, allowPositionals: true,
			options: { port: { type: "string" }, "no-open": { type: "boolean" }, version: { type: "boolean", short: "v" }, help: { type: "boolean", short: "h" }, probe: { type: "boolean" }, fix: { type: "boolean" } },
		});
	} catch (err) {
		console.error(err instanceof Error ? err.message : String(err));
		return 2;
	}
	const { values, positionals } = parsed;
	if (values.version) return console.log(version()), 0;
	if (values.help || positionals[0] === "help") return say(HELP), 0;
	const port = values.port === undefined ? DEFAULT_PORT : Number(values.port);
	if (!Number.isInteger(port) || port < 0 || port > 65535) return console.error(ts("端口不合法")), 2;
	const [command, target] = positionals;
	try {
		if (command === "serve") {
			const file = target ?? env.TNA_CONFIG;
			if (!file) throw new Stop("用法：tna serve <配置文件.yaml>");
			await serve(file);
			return 0;
		}
		if (command === "mcp") {
			const { McpSetupError, runMcp } = await import("./cli/mcp.ts");
			await runMcp(env).catch((err) => { throw err instanceof McpSetupError ? new Stop(err.message, 2) : err; });
			return 0;
		}
		if (command === "verify-export") {
			if (!target) throw new Stop("用法：tna verify-export <导出文件.ndjson>");
			return await (await import("./cli/verify-export.ts")).verifyExportFile(target, say);
		}
		if (command === "push-key") {
			console.log((await import("./push/webpush.ts")).generateVapidKey());
			return 0;
		}
		const home = openHome();
		if (command === "doctor") return (await doctor(home, { probe: values.probe === true, fix: values.fix === true })) ? 0 : 1;
		if (command === "add") {
			await register(home, target ?? ".", port);
			return 0;
		}
		await start(home, command === "start" ? target : command, port, !values["no-open"]);
		return 0;
	} catch (err) {
		console.error(err instanceof Stop ? ts(err.message) : ts(`启动失败：${err instanceof Error ? err.message : String(err)}`));
		return err instanceof Stop ? err.code : 1;
	}
}

// npm 装的命令是软链接，要比真实路径
if (process.argv[1] && existsSync(process.argv[1]) && realpathSync(process.argv[1]) === import.meta.filename) {
	const code = await main(process.argv.slice(2));
	// 服务还开着时不能退；出错或一次性命令直接结束
	if (code !== 0) process.exit(code);
}
