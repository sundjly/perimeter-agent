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
 * - kubectl 流形不再有容器内 clone（W13-r1：clone 由 repo-clone init 在受信任 init
 *   阶段完成）：Session 在 kubectl 流形下不得再向执行环境发 git 命令（fake 后端记录
 *   exec argv，出现任何 git 调用必红），且 clone 成功必须留 repo.clone 审计。
 *   协议锁死旗标随之移到模板 repo-clone init 命令（pod-template 测试钉住）。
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
import { KubectlBackend, LocalBackend, type ExecutionBackend } from "../src/gateway/execution-backend.ts";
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

test("kubectl 流形：clone 由 repo-clone init 完成，Session 不再向执行环境发 git 命令（W13-r1）", async () => {
	const deps = makeDeps("hostgit-kctl-");
	const repoUrl = "https://git.internal/app.git";
	// fake kubectl 后端：exists 报 .git 缺席（旧路径会迫使 #clone 真实发起），
	// exec 只记录 argv 即返回成功。新路径下 Session 不得发起任何 git 调用 ——
	// clone 已由 pod 模板的 repo-clone init 完成（Pod Ready 即 init exit 0），
	// 沙箱内再跑 git 就是在给 agent 环境开第二条例外通道。
	const execArgv: string[][] = [];
	const fakeEnv = {
		exec: (command: string | readonly string[], options: ShellExecOptions | undefined) => {
			execArgv.push([...command]);
			return Promise.resolve({ ok: true, value: { exitCode: 0 } }) as unknown as ReturnType<ExecutionEnv["exec"]>;
		},
		exists: async () => ({ ok: true, value: false }),
	};
	const kubectl: ExecutionBackend = {
		kind: "kubectl",
		launch: () => { throw new Error("测试不触及 launch"); },
		// W13-r2：environment() 返回**已验证**的 clone 结论（真实 KubectlBackend 在等完
		// repo-clone init exit 0 后置位），Session 只依据该标记写成功审计。
		environment: async () => ({ env: fakeEnv as unknown as ExecutionEnv, cloneVerified: true, close: async () => {} }),
	};
	await openSession(deps, {
		sessionId: "hostgit-kctl",
		repoUrl,
		wiring: { proxyToken: "model-tok", gitProxyUrl: "http://127.0.0.1:9", gitProxyToken: "git-tok" },
		backend: kubectl,
	}).start();
	assert.deepEqual(execArgv, [], "kubectl 流形 Session 不得再向执行环境发容器内 clone（删保护回退或双通道都算违规）");
	const clones: string[] = [];
	for await (const e of AuditLog.replay(deps.auditFile)) if (e.kind === "repo.clone") clones.push(e.summary);
	assert.equal(clones.length, 1, "clone 成功必须且只留一条 repo.clone 审计");
	assert.match(clones[0]!, /repo-clone init/, "审计必须如实写明 clone 发生在受信任 init 阶段");
});

test("kubectl 流形：后端未返回已验证 clone 结论时拒绝写成功审计（W13-r2 fail-closed）", async () => {
	const deps = makeDeps("hostgit-kctl-noverify-");
	const fakeEnv = {
		exec: () => { throw new Error("测试不触及执行环境"); },
		exists: async () => ({ ok: true, value: false }),
	};
	// 无 cloneVerified（外部预建 Pod 流形或退化后端）：没有可核对的成功证据，
	// 不得按 backend.kind 推断写「clone 完成」成功审计（round-2 问题 6）。
	const kubectl: ExecutionBackend = {
		kind: "kubectl",
		launch: () => { throw new Error("测试不触及 launch"); },
		environment: async () => ({ env: fakeEnv as unknown as ExecutionEnv, close: async () => {} }),
	};
	await openSession(deps, {
		sessionId: "hostgit-kctl-noverify",
		repoUrl: "https://git.internal/app.git",
		wiring: { proxyToken: "model-tok", gitProxyUrl: "http://127.0.0.1:9", gitProxyToken: "git-tok" },
		backend: kubectl,
	}).start();
	const kinds: string[] = [];
	const summaries: string[] = [];
	for await (const e of AuditLog.replay(deps.auditFile)) {
		kinds.push(e.kind);
		if (e.kind === "error") summaries.push(e.summary);
	}
	assert.ok(!kinds.includes("repo.clone"), "无验证证据时不得出现 repo.clone 成功审计");
	assert.ok(summaries.some((s) => s.includes("clone 结果未经后端验证")), "拒绝原因必须留痕（fail-closed 固定类别）");
});

test("clone 失败日志：先脱敏完整日志再截尾 —— 审计与 WS 事件无凭据及残片（W13-r2）", async () => {
	const deps = makeDeps("hostgit-kctl-leak-");
	// 长代理 token（raw 形态无 URL 特殊字符，与真实 hex/base64 grant 同构）
	const grant = `gt${"9".repeat(118)}`;
	// 两类凭据形态：① insteadOf 重写后的带凭据 URL；② raw token 直接出现在错误文本
	const urlLine = `fatal: unable to access 'https://x-session:${grant}@git-proxy.internal:8080/git.internal/org/app.git/info/refs?service=git-upload-pack'`
		+ `: The requested URL returned error: 403`;
	const rawLine = `error: RPC failed; see ~/.gitconfig credential=${grant}`;
	const log = `${urlLine}\n${rawLine}\n`;
	// 校准（钉住本用例的归因）：整份日志的最后 300 字符窗口必须从 userinfo 中段开始 ——
	// 旧实现（先 slice(-300) 再抹 `//…@`）在这个边界上正则匹配不到，token 残片直接进错误消息
	const cut = log.length - 300;
	const uiStart = log.indexOf("x-session:");
	const uiEnd = log.indexOf("@git-proxy");
	assert.ok(cut > uiStart && cut < uiEnd, `测试自身校准失败：截断点 ${cut} 未落入 userinfo [${uiStart},${uiEnd})`);
	// 假 kubectl：create/等待全部成功推进，但 repo-clone init 在第二轮轮询后带非零码退出，
	// `logs` 回吐上面这份带凭据日志 —— 驱动 #cloneFailureDetail 的真实脱敏路径。
	const shim = join(deps.dir, "bin");
	mkdirSync(shim, { recursive: true });
	const pollFile = join(deps.dir, "init-poll");
	const logFile = join(deps.dir, "init-log.txt");
	writeFileSync(logFile, log);
	writeFileSync(join(shim, "kubectl"), `#!/bin/sh
printf '%s\\n' "$*" >> "${deps.dir}/argv.log"
for a in "$@"; do
  if [ "$a" = "--tail=8" ]; then cat "${logFile}"; exit 0; fi
done
case "$*" in
  *"get pvc"*) echo 'Error from server (NotFound): persistentvolumeclaims "fake" not found' >&2; exit 1 ;;
  *"--ignore-not-found"*) exit 0 ;;
  *"create"*"-f"*) exit 0 ;;
  *"jsonpath={.status.initContainerStatuses}"*)
    n=$(cat "${pollFile}" 2>/dev/null || echo 0); n=$((n+1)); echo "$n" > "${pollFile}"
    if [ "$n" = "1" ]; then
      echo '[{"name":"repo-clone","state":{"running":{"startedAt":"now"}}}]'
    else
      echo '[{"name":"repo-clone","state":{"terminated":{"exitCode":128,"reason":"Error"}}}]'
    fi ;;
  *"cp"*"-c"*"repo-clone"*) exit 0 ;;
  *) exit 0 ;;
esac
`, { mode: 0o755 });
	const realPath = process.env.PATH;
	process.env.PATH = `${shim}:${realPath ?? ""}`;
	const events: unknown[] = [];
	try {
		await new Session({
			sessionId: "hostgit-kctl-leak",
			actor: "t@local",
			repo: "r",
			team: "t",
			workspace: deps.ws,
			sandboxHome: join(deps.dir, "home"),
			policyFile: POLICY,
			audit: AuditLog.open(deps.auditFile),
			backend: new KubectlBackend({
				podTemplate: "perimeter-sandbox-{session}",
				namespace: "e2e-ns",
				templatePath: join(REPO, "deploy", "sandbox.yaml"),
				image: `registry.invalid/customer@sha256:${"0".repeat(64)}`,
				container: "agent",
			}),
			repoUrl: "https://git.internal/app.git",
			wiring: { proxyToken: "model-tok", gitProxyUrl: "http://git-proxy.internal:8080", gitProxyToken: grant, scmHosts: ["git.internal"] },
			send: (event) => events.push(event),
		}).start();
	} finally {
		process.env.PATH = realPath;
	}
	// 残片判定：token 的任意 12 字符窗口都不得出现（覆盖截断边界任意落点）；
	// `x-session:` 协议头本身也不得出现（URL 形态必须被整体抹掉）。
	const fragments = new Set<string>();
	for (let i = 0; i + 12 <= grant.length; i++) fragments.add(grant.slice(i, i + 12));
	const leakIn = (s: string): string | null => {
		if (s.includes("x-session:") && !s.includes("x-session:***")) return `x-session: 残留（原文：${s.slice(0, 300)}）`;
		for (const f of fragments) if (s.includes(f)) return `token 残片 ${f}（原文：${s.slice(0, 300)}）`;
		return null;
	};
	const errors: string[] = [];
	for await (const e of AuditLog.replay(deps.auditFile)) if (e.kind === "error") errors.push(e.summary);
	assert.ok(errors.some((s) => s.includes("clone 会话启动失败")), "clone 失败必须走 error 审计（fail-closed）");
	for (const s of errors) assert.equal(leakIn(s), null, `审计泄漏凭据：${leakIn(s)}`);
	for (const ev of events) {
		const raw = JSON.stringify(ev);
		if (raw.includes("clone 会话启动失败") || raw.includes("init 日志尾部")) {
			assert.equal(leakIn(raw), null, `WS 事件泄漏凭据：${leakIn(raw)}`);
		}
	}
	assert.ok(errors.some((s) => s.includes("//***@")), "脱敏后的日志尾部必须保留在错误审计里（可诊断性不被脱敏吃掉）");
});
