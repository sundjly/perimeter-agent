/**
 * 本机的 TNA 服务。macOS 与 Linux 直接用应用自带的运行时跑；Windows 上在 WSL 里跑，因为 agent 和它们的命令都要 POSIX 环境。
 * 一切都经过 `tna` 命令行，和人在终端里用的是同一套：谁先启动的都能互相认出来。
 */
import { execFile, spawn } from "node:child_process";
import { EventEmitter } from "node:events";
import { t } from "./i18n.js";

const NODE_FLAGS = ["--disable-warning=ExperimentalWarning"];
const READY_MS = 60_000;
const MIN_NODE = [22, 19];

/** wsl.exe 自己的报错是 UTF-16，里面程序的输出是 UTF-8 */
export const decode = (buffer) => (buffer.length > 1 && buffer.indexOf(0) !== -1 ? buffer.toString("utf16le") : buffer.toString("utf8"));

export class LocalError extends Error {
	/** detail 给人看的细节；setup：这台电脑还缺东西，不是出了故障 */
	constructor(message, detail = "", setup = false) {
		super(message);
		this.detail = detail;
		this.setup = setup;
	}
}

export function nativeRunner(execPath, cli) {
	return { command: execPath, args: [...NODE_FLAGS, cli], env: { ELECTRON_RUN_AS_NODE: "1" }, check: async () => {}, path: async (dir) => dir };
}

/** 参数逐个传给 bash，不拼进脚本；登录且交互的 shell 才读得到 nvm 之类设的 PATH */
export function wslRunner(cli, run = capture) {
	const inWsl = (script, ...rest) => ["--exec", "bash", "-lic", script, ...rest];
	const toLinux = async (path) => {
		const share = /^\\\\(?:wsl\$|wsl\.localhost)\\[^\\]+(\\.*)?$/i.exec(path);
		if (share) return (share[1] ?? "\\").replaceAll("\\", "/");
		const out = await run("wsl.exe", ["--exec", "wslpath", "-a", "-u", path]);
		if (out.code !== 0) throw new LocalError(t("要先装好 WSL"), t("Windows 上，本机的 TNA 在 WSL 里运行。以管理员身份打开终端，运行 wsl --install，重启后再试。"), true);
		return out.stdout.trim();
	};
	const runner = {
		command: "wsl.exe", args: [], env: {}, path: toLinux,
		async check() {
			const found = await run("wsl.exe", inWsl("node --version 2>/dev/null || true"));
			if (found.code !== 0) throw new LocalError(t("要先装好 WSL"), t("Windows 上，本机的 TNA 在 WSL 里运行。以管理员身份打开终端，运行 wsl --install，重启后再试。"), true);
			const version = /v(\d+)\.(\d+)\.\d+/.exec(found.stdout);
			const [major, minor] = version ? [Number(version[1]), Number(version[2])] : [0, 0];
			if (major < MIN_NODE[0] || (major === MIN_NODE[0] && minor < MIN_NODE[1])) throw new LocalError(t("WSL 里要有 Node.js 22.19 或更新的版本"), t("在 WSL 里装好 Node.js、git 和你用的 agent，再试一次。现在是：{0}", version?.[0] ?? t("没有")), true);
			runner.args = inWsl(`exec node ${NODE_FLAGS.join(" ")} "$0" "$@"`, await toLinux(cli));
			runner.env = { WSLENV: [process.env.WSLENV, "TNA_BACKGROUND", "TNA_LANG", "TNA_HOME/p"].filter(Boolean).join(":") };
		},
	};
	return runner;
}

/** input 从标准输入给：密钥不能出现在命令行里 */
export function capture(command, args, { input, ...options } = {}) {
	return new Promise((done) => {
		const child = execFile(command, args, { timeout: 60_000, maxBuffer: 16 << 20, windowsHide: true, ...options, encoding: "buffer" }, (err, stdout, stderr) => {
			done({ code: err ? (typeof err.code === "number" ? err.code : 1) : 0, stdout: decode(stdout ?? Buffer.alloc(0)), stderr: decode(stderr ?? Buffer.alloc(0)) || (err && typeof err.code !== "number" ? err.message : "") });
		});
		if (input === undefined) return;
		// 对方先退了也没关系，看退出码就行
		child.stdin.on("error", () => {});
		child.stdin.end(input);
	});
}

/** 交互式 bash 没有终端时必有的两句，不是给人看的 */
const clean = (text) => text.split("\n").filter((l) => !/^bash: (cannot set terminal process group|no job control)/.test(l)).join("\n").replace(/\x1b\[[0-9;]*m/g, "").trim();

export class LocalServer extends EventEmitter {
	#runner;
	#env;
	#version;
	#child;
	#checked = false;
	#tail = [];
	#stopping = false;

	/** version 是应用自带的那份；onLog 收到服务端的每一行输出 */
	constructor({ runner, env, version, onLog = () => {} }) {
		super();
		this.#runner = runner;
		this.#env = env;
		this.#version = version;
		this.onLog = onLog;
	}

	/** 是不是这个应用启动的：不是就不替人停 */
	get owned() {
		return this.#child !== undefined;
	}

	get log() {
		return this.#tail.join("\n");
	}

	async #tna(args, input) {
		if (!this.#checked) {
			await this.#runner.check();
			this.#checked = true;
		}
		return capture(this.#runner.command, [...this.#runner.args, ...args], { env: { ...this.#env, ...this.#runner.env }, ...(input === undefined ? {} : { input }) });
	}

	async status() {
		const out = await this.#tna(["status", "--json"]);
		try {
			// 只看本机这份：命令行可能正登录在团队服务器上
			return JSON.parse(out.stdout.slice(out.stdout.indexOf("{"))).local;
		} catch {
			throw new LocalError(t("TNA 没有启动成功"), clean(out.stderr || out.stdout) || t("没有输出"));
		}
	}

	/** 登记一个仓库；第一次会顺便找出本机的 agent 并生成配置 */
	async add(dir) {
		const { code, stdout, stderr } = await this.#tna(["add", await this.#runner.path(dir)]);
		if (code !== 0) throw new LocalError(t("没有添加成功"), clean(stderr) || clean(stdout));
	}

	/** 给自带的 pi 存一把模型密钥；存之前会真的用它问一句 */
	async key(provider, secret) {
		const { code, stdout, stderr } = await this.#tna(["key", provider, "--token", "-"], `${secret}\n`);
		if (code !== 0) throw new LocalError(t("密钥没有存"), clean(stderr) || clean(stdout));
	}

	async #link() {
		const out = await this.#tna(["link"]);
		const link = /https?:\/\/\S+/.exec(out.stdout)?.[0];
		if (out.code !== 0 || !link) throw new LocalError(t("TNA 没有启动成功"), clean(out.stderr) || this.log);
		return link;
	}

	/** 返回 { link, outdated? }；还没有配置时返回 undefined */
	async start() {
		const state = await this.status();
		if (state.running) return { link: await this.#link(), ...(state.version && state.version !== this.#version ? { outdated: state.version } : {}) };
		if (!state.configured) return undefined;
		await this.#spawn();
		return { link: await this.#link() };
	}

	/** 让新配置生效。别处启动的那个仍留在后台，不变成跟着应用退出 */
	async restart() {
		if (this.owned) await this.stop();
		else {
			const { code, stdout, stderr } = await this.#tna(["restart"]);
			if (code !== 0) throw new LocalError(t("TNA 没有启动成功"), clean(stderr) || clean(stdout));
		}
		return this.start();
	}

	#spawn() {
		this.#stopping = false;
		this.#tail = [];
		const child = spawn(this.#runner.command, [...this.#runner.args, "start", "--no-open"], { env: { ...this.#env, ...this.#runner.env, TNA_BACKGROUND: "1" }, stdio: ["ignore", "pipe", "pipe"], windowsHide: true });
		this.#child = child;
		return new Promise((resolve, reject) => {
			let ready = false;
			const timer = setTimeout(() => {
				child.kill();
				fail();
			}, READY_MS);
			const fail = () => reject(new LocalError(t("TNA 没有启动成功"), clean(this.log) || t("没有输出")));
			const read = (chunk) => {
				for (const line of decode(chunk).split(/\r?\n/).filter(Boolean)) {
					this.#tail = [...this.#tail.slice(-199), line];
					this.onLog(line);
				}
				if (!ready && /https?:\/\//.test(this.log)) {
					ready = true;
					clearTimeout(timer);
					resolve();
				}
			};
			child.stdout.on("data", read);
			child.stderr.on("data", read);
			child.on("error", (err) => {
				this.#tail.push(err.message);
				this.#child = undefined;
				clearTimeout(timer);
				fail();
			});
			child.on("exit", (code) => {
				if (this.#child === child) this.#child = undefined;
				clearTimeout(timer);
				if (!ready) fail();
				else if (!this.#stopping) this.emit("crash", code);
			});
		});
	}

	/** 按命令行的方式停：服务端收尾完再退，没做完的任务下次接着做 */
	async stop() {
		this.#stopping = true;
		const child = this.#child;
		const gone = child && new Promise((done) => (child.exitCode !== null ? done() : child.once("exit", done)));
		await this.#tna(["stop"]);
		if (child) {
			const timer = setTimeout(() => child.kill("SIGKILL"), 5_000);
			await gone;
			clearTimeout(timer);
		}
	}
}
