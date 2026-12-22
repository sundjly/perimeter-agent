/**
 * 冷启动导入的取材：从仓库 HEAD 里读约定文档与工具配置。只读 git 对象、不碰工作区文件，
 * 也不执行仓库里的任何东西（钩子、fsmonitor、外部 diff 都关掉）。
 */
import { execFile } from "node:child_process";
import { TnaError } from "../db.ts";

export interface RepoSnapshot {
	/** 读的是哪个提交 */
	rev: string;
	files: { path: string; text: string }[];
	/** 认得但没读的（太大、太多、不是文本） */
	skipped: { path: string; reason: string }[];
}
export type ReadRepo = (repo: string) => Promise<RepoSnapshot>;

const MAX_FILES = 200;
const MAX_FILE_BYTES = 256 * 1024;
const MAX_TREE_BYTES = 32 * 1024 * 1024;
const TIMEOUT_MS = 30_000;

const DOCS = [
	/^(?:[^/]+\/){0,2}(?:README|CONTRIBUTING|AGENTS|CLAUDE|STYLEGUIDE|CONVENTIONS|ARCHITECTURE)(?:[._-][\w-]+)?\.(?:md|mdx|markdown)$/i,
	/^\.github\/(?:CONTRIBUTING|copilot-instructions|pull_request_template)\.md$/i,
	/(?:^|\/)(?:adrs?|decisions|rfcs?)\/[^/]+\.(?:md|mdx|markdown)$/i,
	/^docs?\/(?:[^/]+\/){0,2}[^/]*(?:contributing|convention|guideline|style|standard|architecture|design|testing|规范|约定|架构|设计)[^/]*\.(?:md|mdx|markdown)$/i,
];
const CONFIGS = /^(?:[^/]+\/){0,2}(?:package\.json|tsconfig\.json|\.editorconfig|\.prettierrc(?:\.(?:json|ya?ml))?|\.eslintrc(?:\.(?:json|ya?ml|c?js))?|eslint\.config\.[cm]?[jt]s|biome\.jsonc?|(?:vitest|jest)\.config\.[cm]?[jt]s|pyproject\.toml|ruff\.toml|\.golangci\.ya?ml|go\.mod|Makefile)$/;
const VENDORED = /(?:^|\/)(?:node_modules|vendor|third_party|dist|build|\.venv)\//;

export const wantedPath = (path: string): boolean => !VENDORED.test(path) && (CONFIGS.test(path) || DOCS.some((re) => re.test(path)));

function git(args: string[], cwd: string, maxBuffer: number): Promise<Buffer> {
	return new Promise((resolve, reject) => {
		execFile("git", ["-c", "core.hooksPath=/dev/null", "-c", "core.fsmonitor=false", "-c", "protocol.allow=never", ...args], {
			cwd, timeout: TIMEOUT_MS, maxBuffer, encoding: "buffer",
			env: {
				PATH: process.env.PATH ?? "/usr/local/bin:/usr/bin:/bin", LC_ALL: "C", HOME: "/nonexistent",
				GIT_CONFIG_NOSYSTEM: "1", GIT_CONFIG_GLOBAL: "/dev/null", GIT_TERMINAL_PROMPT: "0", GIT_OPTIONAL_LOCKS: "0", GIT_NO_LAZY_FETCH: "1",
				// 仓库目录可能属于别的系统用户；这里只读对象，不受其配置影响
				GIT_CONFIG_COUNT: "1", GIT_CONFIG_KEY_0: "safe.directory", GIT_CONFIG_VALUE_0: "*",
			},
		}, (err, stdout, stderr) => (err ? reject(new TnaError("unavailable", `读不到仓库：git ${args[0]} 失败 ${stderr.toString("utf8").trim().slice(-200)}`)) : resolve(stdout)));
	});
}

export async function scanRepo(source: string): Promise<RepoSnapshot> {
	const rev = (await git(["rev-parse", "--verify", "HEAD^{commit}"], source, 1024 * 1024)).toString("utf8").trim();
	const tree = (await git(["ls-tree", "-r", "-l", "-z", "--full-tree", rev], source, MAX_TREE_BYTES)).toString("utf8");
	const files: RepoSnapshot["files"] = [];
	const skipped: RepoSnapshot["skipped"] = [];
	for (const line of tree.split("\0")) {
		const m = /^(\d+) (\w+) ([0-9a-f]+)\s+(\S+)\t([\s\S]+)$/.exec(line);
		if (!m || !wantedPath(m[5]!)) continue;
		const path = m[5]!;
		// 120000 是符号链接：内容只是一个路径，别跟着它走
		if (m[2] !== "blob" || m[1] === "120000") continue;
		if (Number(m[4]) > MAX_FILE_BYTES) {
			skipped.push({ path, reason: "文件太大" });
			continue;
		}
		if (files.length >= MAX_FILES) {
			skipped.push({ path, reason: "文件太多" });
			continue;
		}
		const bytes = await git(["cat-file", "blob", m[3]!], source, MAX_FILE_BYTES + 1024);
		if (bytes.includes(0)) skipped.push({ path, reason: "不是文本" });
		else files.push({ path, text: bytes.toString("utf8") });
	}
	return { rev, files, skipped };
}
