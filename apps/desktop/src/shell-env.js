/**
 * 从程序坞或开始菜单启动的应用拿不到终端里的 PATH，也就找不到 claude、codex、git、node。
 * 用本人的登录 shell 跑一遍，把里面设好的环境补进来。
 */
import { execFile } from "node:child_process";
import { delimiter } from "node:path";

const MARK = "__TNA_ENV__";
/** shell 自己的状态，带过来只会添乱 */
const SKIP = /^(_|SHLVL|PWD|OLDPWD|TERM.*|PS\d|ELECTRON_.*|TNA_BACKGROUND)$/;

export function parseEnv(output) {
	const [, body] = output.split(MARK);
	try {
		return Object.fromEntries(Object.entries(JSON.parse(body)).filter(([key, value]) => typeof value === "string" && !SKIP.test(key)));
	} catch {
		return {};
	}
}

/** 已经有的不覆盖；PATH 两边并起来，以 shell 里的顺序为先，最后补上常见目录 */
export function mergeEnv(base, found, usual = []) {
	const path = [...(found.PATH ?? "").split(delimiter), ...(base.PATH ?? "").split(delimiter), ...usual].filter(Boolean);
	return { ...found, ...base, PATH: [...new Set(path)].join(delimiter) };
}

/** 由应用自己把环境打印成 JSON：各家 shell 与 env 命令的写法不一样，这样都认 */
export async function loginEnv({ execPath, base = process.env, platform = process.platform }) {
	if (platform === "win32") return { ...base };
	const shell = base.SHELL || (platform === "darwin" ? "/bin/zsh" : "/bin/bash");
	const script = `'${execPath.replaceAll("'", `'\\''`)}' -p '"${MARK}" + JSON.stringify(process.env) + "${MARK}"'`;
	// 装了 oh-my-zsh 之类的会慢几秒；超时就用现有的
	const output = await new Promise((done) => {
		execFile(shell, ["-ilc", script], { env: { ...base, ELECTRON_RUN_AS_NODE: "1", DISABLE_AUTO_UPDATE: "true" }, timeout: 10_000, killSignal: "SIGKILL", maxBuffer: 4 << 20, encoding: "utf8" }, (_err, stdout) => done(stdout ?? ""));
	});
	const home = base.HOME ? [".local/bin", ".npm-global/bin", ".bun/bin", ".cargo/bin"].map((d) => `${base.HOME}/${d}`) : [];
	return mergeEnv(base, parseEnv(output), ["/opt/homebrew/bin", "/usr/local/bin", "/usr/bin", "/bin", ...home]);
}
