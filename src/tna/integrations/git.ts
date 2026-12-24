/**
 * 把已交付的提交送到代码托管，以及为发布取一份干净的检出。
 * 全部在临时裸库里做，对象借用本机 source：source 自己的配置（钩子、insteadOf、凭据助手）一概不生效，
 * 令牌因此只会去到配置里写的那个地址。令牌只走环境变量，不进 argv、不落盘。
 */
import { execFile } from "node:child_process";
import { mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { TnaError } from "../db.ts";
import { type GitHubTarget, webBase } from "./config.ts";

const TIMEOUT_MS = 120_000;
/** 出网要用的代理与证书设置照旧，其余环境一律不带 */
const NETWORK_ENV = ["HTTPS_PROXY", "https_proxy", "HTTP_PROXY", "http_proxy", "NO_PROXY", "no_proxy", "SSL_CERT_FILE", "SSL_CERT_DIR", "GIT_SSL_CAINFO"];
const GUARDS = [
	"-c", "core.hooksPath=/dev/null", "-c", "core.fsmonitor=false", "-c", "core.autocrlf=false", "-c", "push.gpgsign=false", "-c", "gc.auto=0",
	"-c", "credential.helper=", "-c", "http.followRedirects=false", "-c", "protocol.allow=never", "-c", "protocol.https.allow=always", "-c", "protocol.http.allow=always",
];

interface GitResult { code: number; stdout: string; stderr: string }

export const gitUrl = (target: GitHubTarget): string => `${webBase(target.apiUrl)}/${target.repo}.git`;

/** 令牌经 GIT_CONFIG_* 变成请求头；限定在仓库地址下，别的主机收不到 */
function credentials(target: GitHubTarget): Record<string, string> {
	const basic = Buffer.from(`x-access-token:${target.token}`).toString("base64");
	return { GIT_CONFIG_COUNT: "1", GIT_CONFIG_KEY_0: `http.${gitUrl(target)}.extraHeader`, GIT_CONFIG_VALUE_0: `Authorization: Basic ${basic}` };
}

/** 只给出能帮人定位的一句话；git 的原始输出可能带着地址与服务端回显 */
export function explain(stderr: string): string {
	// 端口、仓库名里碰巧有 403 不算数：去掉地址，状态码只认 git 报状态的写法
	const said = stderr.replace(/https?:\/\/[^\s'"]+/g, "");
	const status = /(?:returned error:|\bHTTP)\s*(\d{3})\b/i.exec(said)?.[1];
	if (/Authentication failed|could not read Username/i.test(said) || status === "401" || status === "403") return "令牌无效或没有推送权限";
	if (/not found/i.test(said) || status === "404") return "找不到仓库，或令牌看不到它";
	if (/protected branch|GH006|GH013|rule violations/i.test(said)) return "被分支保护或仓库规则拦下";
	if (/workflow.*scope|without `workflow`/i.test(said)) return "改动了 .github/workflows，令牌还需要 workflow 权限";
	if (/shallow/i.test(said)) return "本机仓库是浅克隆，历史不全";
	return "网络不通或对方拒绝";
}

export class Checkout {
	readonly dir: string;
	readonly work: string;
	#signal: AbortSignal;

	private constructor(dir: string, signal: AbortSignal) {
		this.dir = dir;
		this.work = join(dir, "work");
		this.#signal = signal;
	}

	/** 用完即删 */
	static async with<T>(source: string, signal: AbortSignal, fn: (c: Checkout) => Promise<T>): Promise<T> {
		const c = new Checkout(await mkdtemp(join(tmpdir(), "tna-git-")), signal);
		try {
			const objects = (await c.#ok(["-C", source, "rev-parse", "--path-format=absolute", "--git-path", "objects"], "本机仓库读不到")).trim();
			await c.#ok(["init", "--quiet", c.work], "建临时仓库失败");
			await writeFile(join(c.work, ".git/objects/info/alternates"), `${objects}\n`);
			return await fn(c);
		} finally {
			await rm(c.dir, { recursive: true, force: true, maxRetries: 3 });
		}
	}

	#run(args: string[], env: Record<string, string> = {}): Promise<GitResult> {
		const network = Object.fromEntries(NETWORK_ENV.flatMap((k) => (process.env[k] ? [[k, process.env[k]!]] : [])));
		return new Promise((done) => {
			execFile("git", [...GUARDS, ...args], {
				cwd: this.dir, timeout: TIMEOUT_MS, maxBuffer: 4 * 1024 * 1024, signal: this.#signal,
				env: {
					PATH: process.env.PATH ?? "/usr/local/bin:/usr/bin:/bin", HOME: this.dir, LC_ALL: "C",
					GIT_CONFIG_NOSYSTEM: "1", GIT_CONFIG_GLOBAL: "/dev/null", GIT_TERMINAL_PROMPT: "0", ...network, ...env,
				},
			}, (err, stdout, stderr) => done({ code: err ? (typeof err.code === "number" ? err.code : 1) : 0, stdout, stderr }));
		});
	}
	async #ok(args: string[], what: string, env?: Record<string, string>): Promise<string> {
		const r = await this.#run(args, env);
		if (r.code !== 0) throw new Error(env ? `${what}：${explain(r.stderr)}` : what);
		return r.stdout;
	}
	#git(args: string[], env?: Record<string, string>): Promise<GitResult> {
		return this.#run(["-C", this.work, ...args], env);
	}

	async head(target: GitHubTarget, branch: string): Promise<string | undefined> {
		const out = await this.#ok(["-C", this.work, "ls-remote", "--", gitUrl(target), `refs/heads/${branch}`], "读 GitHub 上的分支失败", credentials(target));
		return out.split("\t")[0]?.trim() || undefined;
	}

	/** 普通推送，从不 --force。远端已有别的内容按冲突处理 */
	async push(target: GitHubTarget, commit: string, branch: string): Promise<void> {
		const before = await this.head(target, branch);
		if (before === commit) return;
		if (before !== undefined) throw new TnaError("conflict", "GitHub 上的同名分支已有别的内容");
		const r = await this.#git(["push", "--quiet", "--", gitUrl(target), `${commit}:refs/heads/${branch}`], credentials(target));
		if (r.code === 0) return;
		const now = await this.head(target, branch);
		if (now === commit) return;
		if (now !== undefined) throw new TnaError("conflict", "GitHub 上的同名分支已有别的内容");
		throw new Error(`推送到 GitHub 失败：${explain(r.stderr)}`);
	}

	/** 不给分支就取默认分支 */
	async fetch(target: GitHubTarget, branch: string | undefined): Promise<void> {
		await this.#ok(["-C", this.work, "fetch", "--quiet", "--no-tags", "--", gitUrl(target), `+${branch ? `refs/heads/${branch}` : "HEAD"}:refs/tna/base`], "从 GitHub 取代码失败", credentials(target));
	}
	/** source 当前检出的提交；空仓库没有 */
	async sourceHead(source: string): Promise<string | undefined> {
		const r = await this.#run(["-C", source, "rev-parse", "--verify", "--quiet", "HEAD^{commit}"]);
		return r.code === 0 ? r.stdout.trim() : undefined;
	}
	/** candidates 里第一个包含全部 commits 的；没有就是还没合到一起 */
	async containing(candidates: string[], commits: string[]): Promise<string | undefined> {
		for (const c of candidates) {
			const all = await Promise.all(commits.map((x) => this.#git(["merge-base", "--is-ancestor", x, c])));
			if (all.every((r) => r.code === 0)) return c;
		}
		return undefined;
	}
	async checkout(commit: string): Promise<void> {
		await this.#ok(["-C", this.work, "checkout", "--quiet", "--detach", commit, "--"], "检出要发布的提交失败");
	}
}
