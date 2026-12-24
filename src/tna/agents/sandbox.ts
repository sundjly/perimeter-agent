/**
 * Docker Sandboxes（`sbx`）：把 agent 与它写出来的代码关进各自的 microVM。
 *
 * 工作区按同一个绝对路径挂进去，所以路径、差异、策略都不用改；TNA 自己、账本和凭据留在宿主。
 * 模型登录由 sbx 的凭据代理在宿主侧注入，沙箱里拿不到真的密钥。
 */
import { execFile } from "node:child_process";
import { createHash } from "node:crypto";
import { mkdirSync, readFileSync, realpathSync, rmSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { TnaError } from "../db.ts";
import { hostEnv } from "./proc.ts";
import type { AgentConfig } from "./types.ts";

/** 文档按 0.57 核对过；0.48 之前的参数与输出不同 */
export const MIN_SBX = "0.48.0";
/** 沙箱里访问宿主回环服务用的名字 */
export const HOST_ALIAS = "host.docker.internal";
/** 官方镜像里 agent 用户的家目录 */
export const BOX_HOME = "/home/agent";
/** 跑验收命令、预览用的：只有常用工具链，没有编码 agent，也没有它留下的东西 */
const PLAIN_KIT = "shell";

const BUILT_IN = new Set(["claude", "codex", "copilot", "cursor", "devin", "docker-agent", "droid", "kiro", "opencode"]);

/** 这个 agent 用哪个沙箱模板；undefined = 要在配置里写 kit */
export function kitOf(agent: Pick<AgentConfig, "kind" | "command" | "kit">): string | undefined {
	// pi 自己留在宿主上，沙箱里只跑它的命令
	if (agent.kind === "pi") return agent.kit ?? PLAIN_KIT;
	const name = agent.kit ?? (agent.kind === "acp" ? agent.command.split("/").pop()! : agent.kind);
	return agent.kit || BUILT_IN.has(name) ? name : undefined;
}

/** 宿主上实际启动的那个进程 */
export interface Launch { command: string; args: string[]; env: NodeJS.ProcessEnv }

export interface Box {
	readonly name: string;
	/** 宿主写、沙箱里只读的目录（两边路径相同）：放钩子与每次运行的设置 */
	readonly shared: string;
	/** env 只进沙箱里的那个进程；stdin 不接就读到结尾 */
	launch(command: string, args: string[], options: { cwd: string; env: NodeJS.ProcessEnv; stdin?: boolean }): Launch;
	/** 允许沙箱访问宿主回环上的这一个端口，返回沙箱里该用的地址 */
	reach(port: number): Promise<string>;
	/** 把沙箱里的端口发布到宿主回环的同号端口 */
	publish(port: number): Promise<void>;
	/** 停掉里面的全部进程；文件与会话记录还在，下次用到时自动启动 */
	stop(): Promise<void>;
	remove(): Promise<void>;
}

interface Saved { port?: number }

const CREATE_MS = 10 * 60_000;
const CALL_MS = 2 * 60_000;

export class Boxes {
	readonly #dir: string;
	readonly #command: string;

	/** dir：每个沙箱的共享目录与记录放在这里 */
	constructor(dir: string, command = "sbx") {
		mkdirSync(dir, { recursive: true, mode: 0o700 });
		// 挂载按真实路径：macOS 的临时目录是个软链接，沙箱里没有它
		this.#dir = realpathSync(dir);
		this.#command = command;
	}

	#call(args: string[], timeout = CALL_MS): Promise<string> {
		return new Promise((done, fail) => execFile(this.#command, ["--no-input", ...args], { env: hostEnv(), timeout, maxBuffer: 4 * 1024 * 1024 }, (err, stdout, stderr) => {
			if (!err) return done(stdout);
			const missing = (err as NodeJS.ErrnoException).code === "ENOENT";
			fail(new TnaError("unavailable", missing ? "找不到 sbx 命令：先安装 Docker Sandboxes，再运行 tna doctor" : `沙箱命令失败（sbx ${args[0]}）：${(stderr.trim() || err.message).slice(-500)}`));
		}));
	}

	/** 同一个 key 总是同一个沙箱；不同 TNA 数据目录之间不会撞名 */
	#name(key: string): string {
		return `tna-${createHash("sha256").update(`${this.#dir}\0${key}`).digest("hex").slice(0, 20)}`;
	}

	async open(key: string, options: { kit?: string; mounts: string[] }): Promise<{ box: Box; fresh: boolean }> {
		const name = this.#name(key);
		const shared = join(this.#dir, name);
		mkdirSync(shared, { recursive: true, mode: 0o700 });
		const fresh = !(await this.#call(["ls", "--quiet"])).split("\n").map((l) => l.trim()).includes(name);
		if (fresh) {
			rmSync(`${shared}.json`, { force: true });
			// 不接共享技能目录与 MCP 网关：那些工具不经过 TNA 的策略
			await this.#call(["create", "--name", name, "--no-progress", "--skills", "off", "--static-mcp", "none", options.kit ?? PLAIN_KIT, ...options.mounts.map((m) => realpathSync(m)), `${shared}:ro`], CREATE_MS);
		}
		return { box: this.#box(name, shared), fresh };
	}

	/** 不创建、不确认存在，用来停掉或删掉以前开的 */
	existing(key: string): Pick<Box, "stop" | "remove"> {
		const name = this.#name(key);
		return this.#box(name, join(this.#dir, name));
	}

	#box(name: string, shared: string): Box {
		const file = `${shared}.json`;
		const read = (): Saved => {
			try {
				return JSON.parse(readFileSync(file, "utf8")) as Saved;
			} catch {
				return {};
			}
		};
		return {
			name, shared,
			launch: (command, args, { cwd, env, stdin }) => {
				// 写进文件而不是命令行：命令行谁都看得见
				const text = Object.entries(env).flatMap(([k, v]) => (v === undefined ? [] : [`${k}=${v}\n`]));
				if (text.some((l) => l.indexOf("\n") !== l.length - 1)) throw new TnaError("invalid_input", "传给沙箱的环境变量不能换行");
				const file = join(shared, "env");
				writeFileSync(file, text.join(""), { mode: 0o600 });
				return { command: this.#command, args: ["--no-input", "exec", ...(stdin ? ["--interactive"] : []), "--workdir", realpathSync(cwd), "--env-file", file, name, command, ...args], env: hostEnv() };
			},
			reach: async (port) => {
				const { port: last } = read();
				if (last !== port) {
					// 每次启动端口都会变：旧的那条不删，以后别的程序占了那个端口就会露给沙箱
					if (last !== undefined) await this.#call(["policy", "rm", "network", "--sandbox", name, "--resource", `localhost:${last}`, "--force"]).catch(() => {});
					await this.#call(["policy", "allow", "network", "--sandbox", name, `localhost:${port}`]);
					writeFileSync(file, JSON.stringify({ port } satisfies Saved), { mode: 0o600 });
				}
				return `http://${HOST_ALIAS}:${port}`;
			},
			publish: async (port) => void await this.#call(["port", "publish", name, `127.0.0.1:${port}:${port}`]),
			stop: async () => void await this.#call(["stop", name]).catch(() => {}),
			remove: async () => {
				await this.#call(["rm", "--force", name]).catch(() => {});
				rmSync(shared, { recursive: true, force: true });
				rmSync(file, { force: true });
			},
		};
	}
}

export type SandboxState = { state: "missing" } | { state: "old"; version: string } | { state: "ready"; version: string } | { state: "broken"; version: string; reason: string };

/** 装没装、版本够不够、能不能真的列出沙箱（没登录、守护进程起不来都会在这一步露出来） */
export async function probeSandbox(older: (version: string, minimum: string) => boolean, command = "sbx"): Promise<SandboxState> {
	const run = (args: string[]) => new Promise<{ ok: boolean; text: string; missing: boolean }>((done) =>
		execFile(command, ["--no-input", ...args], { env: hostEnv(), timeout: 20_000 }, (err, stdout, stderr) => done({ ok: !err, text: err ? stderr.trim() || err.message : stdout, missing: (err as NodeJS.ErrnoException | null)?.code === "ENOENT" })));
	const shown = await run(["version"]);
	if (shown.missing) return { state: "missing" };
	const version = /\d+\.\d+\.\d+/.exec(shown.text)?.[0] ?? "0.0.0";
	if (shown.ok && older(version, MIN_SBX)) return { state: "old", version };
	const listed = shown.ok ? await run(["ls", "--quiet"]) : shown;
	return listed.ok ? { state: "ready", version } : { state: "broken", version, reason: listed.text.slice(-300) };
}
