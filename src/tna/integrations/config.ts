/** 集成配置（由 server-config.ts 解析得到，密钥已从环境变量取出）。不进 ProjectConfig：那份会经接口返回给界面。 */

export interface GitHubTarget {
	/** owner/name */
	repo: string;
	token: string;
	apiUrl: string;
	/** 缺省用仓库自己的默认分支 */
	base?: string;
}

export interface ReleaseConfig {
	label: string;
	command: string;
	checks: string[];
	/** 传给发布命令的环境变量（含部署密钥）；检查命令拿不到 */
	env: Record<string, string>;
	timeoutMs: number;
}

export interface RepoIntegration {
	tenantId: string;
	project: string;
	repo: string;
	source: string;
	github?: GitHubTarget;
	release?: ReleaseConfig;
}

export interface RequirementConfig {
	id: string;
	tenantId: string;
	project: string;
	provider: "github" | "linear";
	/** GitHub：owner/name；Linear：团队代号 */
	scope: string;
	token: string;
	apiUrl: string;
	label: string;
	pollMs: number;
	/** Linear：各阶段对应的工作流状态名；缺省按状态类型挑 */
	states?: Partial<Record<"working" | "review" | "accepted" | "cancelled", string>>;
}

export interface IntegrationsConfig {
	/** 外部评论和 PR 里的任务链接用它拼；没有就只写任务号 */
	publicUrl?: string;
	repos: RepoIntegration[];
	requirements: RequirementConfig[];
}

export const GITHUB_API = "https://api.github.com";
export const LINEAR_API = "https://api.linear.app/graphql";

/** API 地址 → 网页与 git 的地址：公有云、企业版（/api/v3）、数据驻留（api.<子域>.ghe.com） */
export function webBase(apiUrl: string): string {
	const u = new URL(apiUrl);
	const host = u.host === "api.github.com" || u.host.endsWith(".ghe.com") ? u.host.replace(/^api\./, "") : u.host;
	return `${u.protocol}//${host}${u.pathname.replace(/\/api\/v3\/?$/, "").replace(/\/$/, "")}`;
}
