/** 配置里 github / release / requirements 三段的解析。Node 与 fail 用 server-config 的，错误同样指到字段。 */
import { fail, type Node, url } from "../server-config.ts";
import { GITHUB_API, type GitHubTarget, LINEAR_API, type ReleaseConfig, type RequirementConfig } from "./config.ts";

type Secret = (n: Node, key: string, minLength?: number) => string;

const REPO = /^[A-Za-z0-9][A-Za-z0-9-]{0,38}\/[A-Za-z0-9._-]{1,100}$/;
const LOCAL = new Set(["127.0.0.1", "[::1]", "localhost"]);

/** 请求里带着令牌：除了本机测试，只许 https */
function apiUrl(n: Node, fallback: string): string {
	if (n.raw("apiUrl") === undefined) return fallback;
	const v = url(n, "apiUrl", ["https:", "http:"]);
	const u = new URL(v);
	if (u.protocol === "http:" && !LOCAL.has(u.hostname)) return fail(n.at("apiUrl"), "必须是 https（请求里带着令牌）");
	return v.replace(/\/$/, "");
}
function repoName(n: Node, key: string): string {
	const v = n.str(key);
	return REPO.test(v) && !/\/\.{1,2}$/.test(v) ? v : fail(n.at(key), "格式是 owner/name");
}

export function parseGitHub(n: Node, secret: Secret): GitHubTarget {
	const base = n.optStr("base");
	if (base !== undefined && (!/^[\w][\w./-]{0,200}$/.test(base) || base.includes("..") || base.endsWith("/"))) fail(n.at("base"), "不是合法的分支名");
	const out: GitHubTarget = { repo: repoName(n, "repo"), token: secret(n, "tokenEnv"), apiUrl: apiUrl(n, GITHUB_API), ...(base ? { base } : {}) };
	n.done();
	return out;
}

export function parseRelease(n: Node, env: NodeJS.ProcessEnv): ReleaseConfig {
	const passed: Record<string, string> = {};
	for (const [i, name] of n.strings("passEnv").entries()) {
		if (!/^[A-Za-z_][A-Za-z0-9_]*$/.test(name)) fail(`${n.at("passEnv")}[${i}]`, "必须是环境变量名（不是密钥本身）");
		const value = env[name];
		if (!value) fail(`${n.at("passEnv")}[${i}]`, "指向的环境变量没有设置");
		passed[name] = value!;
	}
	const out: ReleaseConfig = { label: n.str("label"), command: n.str("command"), checks: n.strings("checks"), env: passed, timeoutMs: (n.optInt("timeoutMin", 1, 720) ?? 30) * 60_000 };
	if (out.label.length > 100) fail(n.at("label"), "最长 100 个字符");
	n.done();
	return out;
}

export function parseRequirement(n: Node, at: { tenantId: string; project: string }, secret: Secret): RequirementConfig {
	const provider = n.str("provider");
	if (provider !== "github" && provider !== "linear") return fail(n.at("provider"), "只能是 github 或 linear");
	const label = n.str("label", "tna");
	// 状态标签都以 tna: 开头，拿它当入口会自己触发自己
	if (label.startsWith("tna:")) fail(n.at("label"), "不能以 tna: 开头，那是状态标签用的");
	const s = provider === "linear" ? n.optNode("states") : undefined;
	const states: NonNullable<RequirementConfig["states"]> = {};
	for (const key of ["working", "review", "accepted", "cancelled"] as const) {
		const v = s?.optStr(key);
		if (v) states[key] = v;
	}
	s?.done();
	const out: RequirementConfig = {
		...at, id: n.id("id"), provider, scope: provider === "github" ? repoName(n, "repo") : n.id("team"), token: secret(n, "tokenEnv"),
		apiUrl: apiUrl(n, provider === "github" ? GITHUB_API : LINEAR_API), label, pollMs: (n.optInt("pollMinutes", 1, 1440) ?? 5) * 60_000, ...(s ? { states } : {}),
	};
	n.done();
	return out;
}
