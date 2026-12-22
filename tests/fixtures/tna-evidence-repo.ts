/** 证据采集测试用的真实小仓库：起点提交、改过的工作区、送审的树。 */
import { execFileSync } from "node:child_process";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import type { WorkspaceDiff } from "../../src/tna/orchestrator/ports.ts";

const git = (cwd: string, args: string[], env: Record<string, string> = {}): string => execFileSync("git", [
	"-c", "user.name=t", "-c", "user.email=t@localhost", "-c", "commit.gpgsign=false", "-c", "core.hooksPath=/dev/null", ...args,
], { cwd, encoding: "utf8", stdio: ["ignore", "pipe", "pipe"], env: { PATH: process.env.PATH ?? "", HOME: cwd, GIT_CONFIG_NOSYSTEM: "1", GIT_CONFIG_GLOBAL: "/dev/null", ...env } }).trim();

const put = (root: string, files: Record<string, string | null>) => {
	for (const [name, body] of Object.entries(files)) {
		if (body === null) {
			rmSync(join(root, name));
			continue;
		}
		mkdirSync(dirname(join(root, name)), { recursive: true });
		writeFileSync(join(root, name), body);
	}
};

/** 按 PORT 起一个只绑回环的静态小站；/ 与 /help 各是一个文件 */
export const SITE_SERVER = `
import { readFileSync } from "node:fs";
import { createServer } from "node:http";
createServer((req, res) => {
	const page = req.url === "/" ? "index.html" : req.url.slice(1) + ".html";
	try {
		const body = readFileSync(page);
		res.writeHead(200, { "content-type": "text/html; charset=utf-8" }).end(body);
	} catch {
		res.writeHead(404).end("没有这个页面");
	}
}).listen(Number(process.env.PORT), "127.0.0.1");
`;
export const page = (body: string, extra = "") => `<!doctype html><meta charset="utf-8"><style>body{margin:0;font:16px sans-serif}.box{width:200px;height:100px;background:#246}</style>${extra}${body}`;

export function evidenceRepo(before: Record<string, string>, change: Record<string, string | null>) {
	const dir = mkdtempSync(join(tmpdir(), "tna-ev-test-"));
	const source = join(dir, "source");
	const workspaceRoot = join(dir, "ws");
	const workspace = join(workspaceRoot, "s1");
	mkdirSync(source);
	mkdirSync(workspaceRoot);
	put(source, before);
	git(source, ["init", "--quiet", "-b", "main"]);
	git(source, ["add", "-A"]);
	git(source, ["commit", "--quiet", "-m", "起点"]);
	git(dir, ["clone", "--quiet", "--no-hardlinks", source, workspace]);
	put(workspace, change);
	const snapshot = (): WorkspaceDiff => {
		const index = { GIT_INDEX_FILE: join(dir, "index") };
		git(workspace, ["read-tree", "HEAD"], index);
		git(workspace, ["add", "-A"], index);
		const tree = git(workspace, ["write-tree"], index);
		const files = git(workspace, ["diff-tree", "-r", "--name-only", "HEAD", tree]).split("\n").filter(Boolean);
		return { text: git(workspace, ["diff-tree", "-r", "-p", "HEAD", tree]), files, baseCommit: git(workspace, ["rev-parse", "HEAD"]), headCommit: "", tree, truncated: false };
	};
	return { dir, source, workspaceRoot, workspace, snapshot, edit: (files: Record<string, string | null>) => put(workspace, files), close: () => rmSync(dir, { recursive: true, force: true }) };
}
