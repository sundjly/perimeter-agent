/**
 * S2 gaps 修复轮：Session 宿主侧 git（#cloneOnHost/#initOnHost）失败语义与协议面钉子。
 *
 * 直接构造 Session（同 session-guard.test.ts 的做法，不经真实 Gateway）：
 * - init 失败必须清掉残留 .git（与 clone 失败对称）——用 PATH shim 的假 git 迫使
 *   #initOnHost 在造出部分 .git 后退出 1；不清的话 durable 重启时 existsSync(.git)
 *   判真跳过 init，残缺仓库被 stub 补齐 RO 挂载后带病启动。
 * - repoUrl 为 file:// 形态必须被宿主 git 拒绝（runHostGit 的 -c protocol.file.allow=never）。
 *   本机 git 2.54 默认 file 直传克隆是**成功**的，删掉该 -c 此用例必红。
 * - repoUrl 为 ext:: 形态 payload 不得执行（-c protocol.ext.allow=never）。本 git 版本
 *   默认已拒 ext，此用例钉的是「未来 git 默认放开」的回归，纵深断言。
 * - kubectl 流形保留的容器内 #clone 同样必须前置同款协议锁死旗标（P2-5 对称；
 *   fake kubectl 后端记录 exec argv，删旗标则 deepEqual 必红），且必须带正 timeout
 *   （followups round-1 P2-1：无预算可在会话启动期无界挂起，删 timeout 必红）。
 */
import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { existsSync, mkdirSync, mkdtempSync, readdirSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { after, test } from "node:test";
import { fileURLToPath } from "node:url";
import type { ExecutionEnv, ShellExecOptions } from "@earendil-works/pi-durable/env";
import { AuditLog } from "../src/audit/log.ts";
import { LocalBackend, type ExecutionBackend } from "../src/gateway/execution-backend.ts";
import { Session } from "../src/gateway/session.ts";

const REPO = fileURLToPath(new URL("..", import.meta.url));
const POLICY = join(REPO, "config/policy.yaml");

const cleanups: (() => void)[] = [];
after(() => {
	for (const c of cleanups) c();
});

async function errorSummaries(auditFile: string): Promise<string[]> {
	const out: string[] = [];
	for await (const e of AuditLog.replay(auditFile)) if (e.kind === "error") out.push(e.summary);
	return out;
}

function makeDeps(prefix: string): { dir: string; ws: string; auditFile: string } {
	const dir = mkdtempSync(join(tmpdir(), prefix));
	cleanups.push(() => rmSync(dir, { recursive: true, force: true }));
	const ws = join(dir, "ws");
	mkdirSync(ws, { recursive: true });
	return { dir, ws, auditFile: join(dir, "audit.jsonl") };
}

function openSession(deps: { dir: string; ws: string; auditFile: string }, opts: { sessionId: string; repoUrl?: string; wiring?: ConstructorParameters<typeof Session>[0]["wiring"]; backend?: ExecutionBackend }): Session {
	return new Session({
		sessionId: opts.sessionId,
		actor: "t@local",
		repo: "r",
		team: "t",
		workspace: deps.ws,
		sandboxHome: join(deps.dir, "home"),
		policyFile: POLICY,
		audit: AuditLog.open(deps.auditFile),
		backend: opts.backend ?? new LocalBackend({ PATH: process.env.PATH }),
		...(opts.repoUrl ? { repoUrl: opts.repoUrl } : {}),
		...(opts.wiring ? { wiring: opts.wiring } : {}),
		send: () => {},
	});
}

test("init 失败必须清掉残留 .git（与 clone 失败语义对称）", async () => {
	const deps = makeDeps("hostgit-init-");
	// PATH shim：init 调用造出部分 .git 再退出 1 —— 迫使 #initOnHost 走真实失败路径且留残
	const shim = join(deps.dir, "shim");
	mkdirSync(shim, { recursive: true });
	writeFileSync(join(shim, "git"), `#!/bin/sh\nis_init=0\nfor a in "$@"; do [ "$a" = init ] && is_init=1; done\n[ "$is_init" = 1 ] || exit 127\nmkdir -p .git\necho "ref: refs/heads/main" > .git/HEAD\nexit 1\n`, { mode: 0o755 });
	const realPath = process.env.PATH;
	process.env.PATH = `${shim}:${realPath ?? ""}`;
	try {
		await openSession(deps, { sessionId: "hostgit-init" }).start();
	} finally {
		process.env.PATH = realPath;
	}
	assert.ok(!existsSync(join(deps.ws, ".git")), "init 失败后不得残留 .git");
	assert.ok((await errorSummaries(deps.auditFile)).some((s) => s.includes("工作区初始化失败")), "失败原因必须留痕");
});

test("repoUrl 为 file:// 必须被宿主 git 拒绝且工作区保持为空（protocol.file.allow=never）", async () => {
	const deps = makeDeps("hostgit-file-");
	// 真实本地上游：不做这个，克隆失败就只是「仓库不存在」，钉不住协议面
	const src = join(deps.dir, "src");
	mkdirSync(src, { recursive: true });
	execFileSync("git", ["init", "-q", "-b", "main", src]);
	writeFileSync(join(src, "a.txt"), "upstream\n");
	execFileSync("git", ["-C", src, "add", "."]);
	execFileSync("git", ["-C", src, "-c", "user.name=t", "-c", "user.email=t@l", "commit", "-qm", "x"]);
	await openSession(deps, {
		sessionId: "hostgit-file",
		repoUrl: `file://${src}`,
		// #cloneOnHost 的流形门：配置 repoUrl 必须有 git 代理（这里只借道，不真连）
		wiring: { proxyToken: "model-tok", gitProxyUrl: "http://127.0.0.1:9", gitProxyToken: "git-tok" },
	}).start();
	assert.ok(!existsSync(join(deps.ws, ".git")), "file:// clone 被拒后不得残留 .git");
	assert.deepEqual(readdirSync(deps.ws).sort(), [], "宿主文件不得经 file:// 拷进 workspace");
	assert.ok((await errorSummaries(deps.auditFile)).some((s) => s.includes("clone 失败")), "拒绝原因必须留痕");
});

test("repoUrl 为 ext:: 形态 payload 不得以网关权限执行", async () => {
	const deps = makeDeps("hostgit-ext-");
	const marker = join(deps.dir, "ext-marker");
	await openSession(deps, {
		sessionId: "hostgit-ext",
		repoUrl: `ext::sh -c touch ${marker}`,
		wiring: { proxyToken: "model-tok", gitProxyUrl: "http://127.0.0.1:9", gitProxyToken: "git-tok" },
	}).start();
	assert.ok(!existsSync(marker), "ext:: payload 不得执行");
	assert.ok(!existsSync(join(deps.ws, ".git")), "clone 失败不得残留 .git");
	assert.ok((await errorSummaries(deps.auditFile)).some((s) => s.includes("clone 失败")), "拒绝原因必须留痕");
});

test("kubectl 流形：容器内 #clone 必须前置与 runHostGit 同款协议锁死旗标（P2-5 对称）", async () => {
	const deps = makeDeps("hostgit-kctl-");
	const repoUrl = "https://git.internal/app.git";
	// fake kubectl 后端：exists 报 .git 缺席迫使 #clone 真实发起，exec 只记录 argv 与 timeout 即返回成功；
	// clone 成功后 start 因缺模型配置走启动失败收尾，不影响 argv 断言
	const execArgv: string[][] = [];
	const execTimeouts: unknown[] = [];
	const fakeEnv = {
		exec: (command: string | readonly string[], options: ShellExecOptions | undefined) => {
			execArgv.push([...command]);
			execTimeouts.push(options?.timeout);
			return Promise.resolve({ ok: true, value: { exitCode: 0 } }) as unknown as ReturnType<ExecutionEnv["exec"]>;
		},
		exists: async () => ({ ok: true, value: false }),
	};
	const kubectl: ExecutionBackend = {
		kind: "kubectl",
		launch: () => { throw new Error("测试不触及 launch"); },
		environment: async () => ({ env: fakeEnv as unknown as ExecutionEnv, close: async () => {} }),
	};
	await openSession(deps, {
		sessionId: "hostgit-kctl",
		repoUrl,
		wiring: { proxyToken: "model-tok", gitProxyUrl: "http://127.0.0.1:9", gitProxyToken: "git-tok" },
		backend: kubectl,
	}).start();
	assert.deepEqual(execArgv, [["git", "-c", "protocol.ext.allow=never", "-c", "protocol.file.allow=never", "clone", "-q", "--", repoUrl, "."]],
		"容器内 clone 必须且只此一次 exec，并前置同款协议锁死旗标（删旗标或挪到 clone 之后必红）");
	assert.ok(typeof execTimeouts[0] === "number" && Number.isFinite(execTimeouts[0]) && execTimeouts[0] > 0,
		`容器内 clone 必须带正 timeout（session.ts 默认 30_000，可经 cloneTimeoutMs 覆盖），实际：${JSON.stringify(execTimeouts)}`);
	const kinds: string[] = [];
	for await (const e of AuditLog.replay(deps.auditFile)) kinds.push(e.kind);
	assert.ok(kinds.includes("repo.clone"), "exit 0 必须走 clone 成功路径（而非失败清 .git）");
});
