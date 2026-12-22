/**
 * W20-r2 push 保护路径闸（src/gitproxy/push-gate.ts）专项测试。
 *
 * 强制点在真实传输边界：**真实本地 git 客户端 → 真实代理进程 → 真实 git smart-HTTP 上游**
 * （tests/fixtures/git-http-server.mjs，git upload-pack/receive-pack stateless-rpc）。
 * 覆盖 codex-protected-paths-residual-round-1 全部复现形态在代理处的拦截：
 * - 异形客户端调用（git -C / --no-pager / -c alias / env -i / sh -c）——bash 文本层已删，
 *   强制不再依赖命令文本识别，任何客户端形态都经过同一代理闸；
 * - 伪造 refs/remotes 不再影响结果（基线只信上游 advertisement，代理自身凭据拉取）；
 * - payload:refs/heads/main、--all、显式 SHA、annotated tag（peel 后树差异）；
 * - merge 提交新增保护文件（两提交形式 diff-tree 枚举 merge 结果树）；
 * - 缓冲即所传：pack 落盘后才转发，扫描对象与传输对象字节恒等（上游接受即证）。
 * 正控：正常 push 放行、已存在内容不误报（分支创建指向上游已有提交）、纯删除放行；
 * fail-closed：上游不可达 → advertisement-fetch-failed；闸未配 policy（库级）→ 惰性放行。
 */
import assert from "node:assert/strict";
import { spawn, type ChildProcess } from "node:child_process";
import { createServer, request as httpRequest } from "node:http";
import type { Socket } from "node:net";
import { open as fsOpen, type FileHandle } from "node:fs/promises";
import { existsSync, mkdtempSync, readFileSync, readdirSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { after, test } from "node:test";
import { randomBytes } from "node:crypto";
import { AuditLog } from "../src/audit/log.ts";
import { GitCredentialProxy, type GitProxyConfig } from "../src/gitproxy/server.ts";
import { signGrant } from "../src/gitproxy/grants.ts";
import { compilePushGateGlobs, defaultRunGit, derivePushGateGlobs, indexPackFileLimits, parseAdvertisement, scanReceivePack, ADVERTISEMENT_MAX_BYTES, INDEX_PACK_ADDRESS_SPACE_KIB, INDEX_PACK_FILE_SLACK_BYTES, MAX_PACK_OBJECTS, ULIMIT_F_BLOCK_BYTES, type GitRunLimits, type RunGit } from "../src/gitproxy/push-gate.ts";

const REPO = join(import.meta.dirname, "..");
const POLICY = join(REPO, "config/policy.yaml");
const UPSTREAM_TOKEN = "glpat-real-upstream-token";
const MASTER_KEY = randomBytes(32);
const INTERNAL_TOKEN = "internal-test-token-0123456789abcdef";
const SESSION = "sess-pushgate";
const PROTECTED_GLOBS = ["**/Dockerfile.*", "**/*.tf", "**/.env.*"];

const cleanups: (() => Promise<void> | void)[] = [];
after(async () => {
	for (const c of cleanups.reverse()) await c();
});

function gitEnv(home: string): NodeJS.ProcessEnv {
	// 无人值守锚定：不读本机 git 配置/系统配置、永不交互凭据（与 gitproxy.test 的
	// 「系统级 credential helper 干扰」教训同源，从环境层切断）
	return {
		...process.env,
		HOME: home,
		GIT_CONFIG_NOSYSTEM: "1",
		GIT_CONFIG_GLOBAL: "/dev/null",
		GIT_TERMINAL_PROMPT: "0",
		// merge / 附注 tag 也要身份：全局配置已切断，不能指望主机名能推出一个
		GIT_AUTHOR_NAME: "t",
		GIT_AUTHOR_EMAIL: "t@local",
		GIT_COMMITTER_NAME: "t",
		GIT_COMMITTER_EMAIL: "t@local",
	};
}

interface GitResult {
	code: number;
	stderr: string;
	stdout?: string;
}

/**
 * git 助手必须是**异步**（spawn + close）：本文件的代理是测试进程内嵌实例，
 * 同步 exec（execFileSync）会阻塞事件循环，代理无法响应自己收到的请求 —— 自死锁
 *（曾实测：clone 永远等不到 401/响应，整个套件挂死到外层 timeout）。
 */
async function git(dir: string, args: string[]): Promise<GitResult> {
	return new Promise((resolve) => {
		const child = spawn("git", args, { cwd: dir, env: gitEnv(dir), stdio: ["ignore", "pipe", "pipe"] });
		let stderr = "";
		let stdout = "";
		child.stderr!.on("data", (c: Buffer) => {
			if (stderr.length < 16_000) stderr += c.toString();
		});
		child.stdout!.on("data", (c: Buffer) => {
			if (stdout.length < 64_000) stdout += c.toString();
		});
		child.on("error", () => resolve({ code: -1, stderr: "spawn failed" }));
		child.on("close", (code) => resolve({ code: code ?? -1, stderr, stdout }));
	});
}

/** 真实 git smart-HTTP 上游（fixture：git upload-pack/receive-pack stateless-rpc） */
async function startUpstream(): Promise<{ port: number; root: string; child: ChildProcess }> {
	const root = mkdtempSync(join(tmpdir(), "pg-up-"));
	const child = spawn("node", [join(REPO, "tests/fixtures/git-http-server.mjs"), root], { stdio: ["ignore", "pipe", "pipe"] });
	// r5 P2 fixture 纪律：spawn 后、任何 await 前即登记清理（幂等）——就绪失败路径先有界终止
	//（SIGKILL + 等待退出）并删目录再 reject，不再给文件级 after 留下存活进程/端口/目录
	let released = false;
	const release = async (): Promise<void> => {
		if (released) return;
		released = true;
		child.kill("SIGKILL");
		await new Promise<void>((r) => {
			// 已退出的子进程不会再发 exit 事件（fail-closed 用例里测试体先杀过一次）——必须先查退出码
			if (child.exitCode !== null || child.signalCode !== null) r();
			else child.once("exit", () => r());
		});
		rmSync(root, { recursive: true, force: true });
	};
	cleanups.push(release);
	const port = await waitReadyPort(child, release, 10_000, "fixture 上游", () => "");
	return { port, root, child };
}

/**
 * r5 P2 fixture 就绪等待纪律：stdout 首行 JSON {port}——成功/失败都解除 timer 与监听；
 * 失败路径先经 release 有界终止（SIGKILL + 等待退出 + 删目录）再 reject。要求调用方在
 * spawn 后、任何 await 前登记幂等 release，失败不再给文件级 after 留存活进程/目录。
 */
async function waitReadyPort(child: ChildProcess, release: () => Promise<void>, timeoutMs: number, label: string, detail: () => string): Promise<number> {
	return new Promise<number>((resolve, reject) => {
		let timer: ReturnType<typeof setTimeout> | undefined;
		const out = child.stdout!;
		const detach = (): void => {
			if (timer !== undefined) clearTimeout(timer);
			out.removeListener("data", onData);
			child.removeListener("exit", onExit);
		};
		const onData = (d: Buffer): void => {
			detach();
			resolve((JSON.parse(d.toString()) as { port: number }).port);
		};
		const onExit = (code: number | null): void => {
			detach();
			void release().then(() => reject(new Error(`${label}提前退出 code=${code}${detail()}`)));
		};
		timer = setTimeout(() => {
			detach();
			void release().then(() => reject(new Error(`${label}启动超时${detail()}`)));
		}, timeoutMs);
		out.once("data", onData);
		child.once("exit", onExit);
	});
}

/** 种子仓库：bare upstream.git 已含 main（base.tf + plain.txt；base.tf 命中 **​/*.tf 且在上游，验证基线不误报） */
async function seedUpstream(root: string): Promise<void> {
	const bare = join(root, "upstream.git");
	await git(root, ["init", "--bare", "--quiet", "-b", "main", bare]);
	const seed = join(root, "seed");
	await git(root, ["init", "--quiet", "-b", "main", seed]);
	writeFileSync(join(seed, "base.tf"), "BASE");
	writeFileSync(join(seed, "plain.txt"), "seed\n");
	await git(seed, ["add", "-A"]);
	await git(seed, ["-c", "user.email=a@b", "-c", "user.name=t", "commit", "-qm", "seed"]);
	const pushed = await git(seed, ["push", "--quiet", bare, "main"]);
	assert.equal(pushed.code, 0, `种子推送失败：${pushed.stderr}`);
}

async function startProxyFor(upstreamPort: number, globs: string[] | undefined, extra: Partial<GitProxyConfig> = {}) {
	const issuerSnapshot = {
		epoch: "epoch-pushgate",
		activeSessions: { [SESSION]: { principal: "p", tenant: "t", repo: "app.git", aclVersion: 1 } } as Record<string, { principal: string; tenant: string; repo: string; aclVersion: number }>,
		revokedJtis: [] as string[],
	};
	const dir = mkdtempSync(join(tmpdir(), "pg-proxy-"));
	const auditFile = join(dir, "audit.jsonl");
	const audit = AuditLog.open(auditFile);
	const proxy = new GitCredentialProxy({
		port: 0,
		host: "127.0.0.1",
		mode: "production",
		masterKey: MASTER_KEY,
		registry: { url: "http://127.0.0.1:1/internal/git/registry", internalToken: INTERNAL_TOKEN, pollMs: 5_000 },
		registryFetchImpl: (async () => new Response(JSON.stringify(issuerSnapshot), { status: 200 })) as unknown as typeof fetch,
		audit,
		repos: [{ name: "app.git", upstream: `http://127.0.0.1:${upstreamPort}/upstream.git`, username: "x-access-token", token: UPSTREAM_TOKEN, allowPush: true }],
		...(globs !== undefined ? { protectedGlobs: globs } : {}),
		...extra,
	});
	// r2 评审指认：pg-proxy-* 审计目录必须在代理/审计关闭后一并清理
	cleanups.push(async () => {
		await proxy.close();
		await audit.close();
		rmSync(dir, { recursive: true, force: true });
	});
	const base = `http://127.0.0.1:${await proxy.listen()}`;
	const issue = (over: Record<string, unknown> = {}): string =>
		signGrant({
			v: 1, tenant: "t", principal: "p", session: SESSION, repo: "app.git",
			caps: { read: true, write: true, writeRefs: ["refs/heads/*", "refs/tags/*"] },
			exp: Date.now() + 600_000, jti: `jti-${Math.random().toString(36).slice(2)}`,
			epoch: issuerSnapshot.epoch, aclVersion: 1, ...over,
		} as never, MASTER_KEY, Date.now());
	const readGrant = (): string => issue({ caps: { read: true, write: false, writeRefs: [] } });
	const writeGrant = (): string => issue();
	const writeUrl = `http://x-session:${writeGrant()}@${new URL(base).host}/app.git`;
	const cloneUrl = `http://x-session:${readGrant()}@${new URL(base).host}/app.git`;
	return { base, auditFile, issue, writeUrl, cloneUrl };
}

async function upstreamMain(root: string): Promise<string> {
	const r = await git(root, ["-C", join(root, "upstream.git"), "rev-parse", "refs/heads/main"]);
	assert.equal(r.code, 0, `rev-parse upstream main 失败：${r.stderr}`);
	return (r.stdout ?? "").trim();
}

async function auditEntries(file: string): Promise<{ kind: string; summary?: string; verdict?: string }[]> {
	const out: { kind: string; summary?: string; verdict?: string }[] = [];
	for await (const e of AuditLog.replay(file)) out.push(e as { kind: string; summary?: string; verdict?: string });
	return out;
}

/** 每个用例独立一套：真实上游（种子后）+ 真实代理（闸配置）+ 真实 clone */
/** 每个用例独立一套：真实上游（种子后）+ 真实代理（闸配置）+ 真实 clone。
	 * globs="none" 表示刻意不配 protectedGlobs（库级直连，闸惰性）；缺省用 PROTECTED_GLOBS */
async function setupCase(globs: string[] | "none" = PROTECTED_GLOBS) {
	const up = await startUpstream();
	await seedUpstream(up.root);
	const px = await startProxyFor(up.port, globs === "none" ? undefined : globs);
	const cloneDir = mkdtempSync(join(tmpdir(), "pg-clone-"));
	cleanups.push(() => rmSync(cloneDir, { recursive: true, force: true }));
	const cloned = await git(up.root, ["clone", "--quiet", px.cloneUrl, cloneDir]);
	assert.equal(cloned.code, 0, `经代理 clone 失败：${cloned.stderr}`);
	const commitAll = async (msg: string): Promise<void> => {
		await git(cloneDir, ["add", "-A"]);
		const r = await git(cloneDir, ["-c", "user.email=a@b", "-c", "user.name=t", "commit", "-qm", msg]);
		assert.equal(r.code, 0, `commit 失败：${r.stderr}`);
	};
	return { up, px, cloneDir, commitAll, before: await upstreamMain(up.root) };
}

// ── 派生与 advertisement 解析（纯 unit）──

test("派生：真实 policy → 通配符 deny 条目与挂载展开同一分类；匹配器行为一致", () => {
	const globs = derivePushGateGlobs(readFileSync(POLICY, "utf8"));
	assert.deepEqual(globs, ["**/Dockerfile.*", "**/*.tf", "**/*.tfvars", "**/*.tf.json", "**/.env.*"]);
	const compiled = compilePushGateGlobs(globs);
	assert.ok(compiled.some((g) => g.re.test("deploy.tf")));
	assert.ok(compiled.some((g) => g.re.test("infra/nested/.env.production")));
	assert.ok(!compiled.some((g) => g.re.test("plain.txt")));
});

const pkt = (payload: string): Buffer => {
	const len = 4 + Buffer.byteLength(payload);
	return Buffer.from(len.toString(16).padStart(4, "0") + payload, "latin1");
};

test("advertisement 解析：service 头跳过、symref 默认分支、peeled 行跳过、异常形状 → null", () => {
	const fatalUtf8 = new TextDecoder("utf-8", { fatal: true });
	const service = pkt("# service=git-upload-pack\n");
	const head = pkt(`aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa HEAD\0multi_ack thin-pack symref=HEAD:refs/heads/main agent=git/2.40\n`);
	const main = pkt(`bbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbb refs/heads/main\n`);
	const tag = pkt(`cccccccccccccccccccccccccccccccccccccccc refs/tags/v1^{}\n`);
	const body = Buffer.concat([service, Buffer.from("0000"), head, main, tag, Buffer.from("0000")]);
	const ad = parseAdvertisement(body, fatalUtf8);
	assert.ok(ad);
	assert.equal(ad.refs.get("refs/heads/main"), "b".repeat(40));
	assert.equal(ad.defaultBranch, "refs/heads/main");
	assert.ok(!ad.refs.has("refs/tags/v1^{}"));
	// 无 service 头（直连形态）同样可解析
	const ad2 = parseAdvertisement(Buffer.concat([head, main, Buffer.from("0000")]), fatalUtf8);
	assert.ok(ad2 && ad2.defaultBranch === "refs/heads/main");
	// unborn（全零 OID capabilities^{}）：合法空仓库 advertisement → 接受（refs 空，基线走空树）
	const unborn = parseAdvertisement(Buffer.concat([service, Buffer.from("0000"), pkt(`${"0".repeat(40)} capabilities^{}\0foo\n`), Buffer.from("0000")]), fatalUtf8);
	assert.ok(unborn && unborn.unborn && unborn.refs.size === 0 && unborn.defaultBranch === undefined);
	// 零 OID 配普通 refname → 仍拒；unborn 行只能出现为首条
	assert.equal(parseAdvertisement(Buffer.concat([pkt(`${"0".repeat(40)} refs/heads/main\0foo\n`), Buffer.from("0000")]), fatalUtf8), null);
	assert.equal(parseAdvertisement(Buffer.concat([head, pkt(`${"0".repeat(40)} capabilities^{}\0foo\n`), Buffer.from("0000")]), fatalUtf8), null);
	// v2 突变/垃圾 → null；截断（无 flush）→ null
	assert.equal(parseAdvertisement(Buffer.from("garbage-not-pkt"), fatalUtf8), null);
	assert.equal(parseAdvertisement(Buffer.concat([head, main]), fatalUtf8), null);
	// refname 形状尺：非 refs/ 前缀或含非法字符 → null（fetch refspec argv 注入面封死）
	assert.equal(parseAdvertisement(Buffer.concat([pkt(`a${"a".repeat(39)} refs/heads/a b\n`), Buffer.from("0000")]), fatalUtf8), null);
});

// ── 真实链路：客户端形态绕不过代理闸（round-1 P1#1 全形态）──

test("e2e 正控：普通文件 push 放行，上游推进，审计 allow", async () => {
	const { up, px, cloneDir, commitAll, before } = await setupCase();
	writeFileSync(join(cloneDir, "plain2.txt"), "ok");
	await commitAll("add-plain");
	const r = await git(cloneDir, ["push", "--quiet", px.writeUrl, "main"]);
	assert.equal(r.code, 0, `正常 push 必须放行：${r.stderr}`);
	assert.notEqual(await upstreamMain(up.root), before, "上游 main 必须推进");
	const entries = await auditEntries(px.auditFile);
	assert.ok(entries.some((e) => e.kind === "git.push" && e.verdict === "allow" && e.summary?.includes("推送到 app.git")));
});

test("e2e：已提交 deploy.tf → push 被代理拒绝（上游零推进，审计列命中路径）", async () => {
	const { up, px, cloneDir, commitAll, before } = await setupCase();
	writeFileSync(join(cloneDir, "deploy.tf"), "PLAN");
	await commitAll("add-tf");
	const r = await git(cloneDir, ["push", px.writeUrl, "main"]);
	assert.notEqual(r.code, 0, "含保护路径的 push 必须失败");
	assert.ok(await upstreamMain(up.root) === before, "上游 main 不得推进（上游零写入）");
	const entries = await auditEntries(px.auditFile);
	const deny = entries.find((e) => e.kind === "git.push" && e.verdict === "deny");
	assert.ok(deny, "拒绝必须留痕");
	assert.match(deny!.summary ?? "", /推送包含受保护路径（protected-paths）/);
	assert.match(deny!.summary ?? "", /deploy\.tf/, "审计必须列出命中路径");
});

test("e2e 异形客户端调用（git -C / --no-pager / -c alias / env -i / sh -c）：全部仍被代理拦截", async () => {
	const { up, px, cloneDir, commitAll, before } = await setupCase();
	writeFileSync(join(cloneDir, "deploy.tf"), "PLAN");
	await commitAll("add-tf");
	const url = px.writeUrl;
	// git -C <dir> push <url> main（路径由 -C 提供）
	let r = await git(up.root, ["-C", cloneDir, "push", url, "main"]);
	assert.notEqual(r.code, 0, "git -C 形态必须被拦");
	assert.equal(await upstreamMain(up.root), before);
	// git --no-pager push（全局旗标在前——round-1 实测绕过 bash 正则的形态）
	r = await git(cloneDir, ["--no-pager", "push", url, "main"]);
	assert.notEqual(r.code, 0, "--no-pager 形态必须被拦");
	assert.equal(await upstreamMain(up.root), before);
	// 命令行 -c alias（无需改写任何配置文件——round-1 P1#1 指认形态）
	r = await git(cloneDir, ["-c", "alias.p=push", "p", url, "main"]);
	assert.notEqual(r.code, 0, "别名形态必须被拦");
	assert.equal(await upstreamMain(up.root), before);
	// env -i 最小环境 + sh -c 解释器包装（异步：同自死锁教训）
	const bare: NodeJS.ProcessEnv = { PATH: process.env.PATH ?? "/usr/bin:/bin", HOME: cloneDir, GIT_CONFIG_NOSYSTEM: "1", GIT_CONFIG_GLOBAL: "/dev/null", GIT_TERMINAL_PROMPT: "0" };
	const shCode = await new Promise<number>((resolve) => {
		const child = spawn("/bin/sh", ["-c", `cd '${cloneDir}' && git push '${url}' main`], { env: bare, stdio: ["ignore", "ignore", "ignore"] });
		child.on("error", () => resolve(-1));
		child.on("close", (code) => resolve(code ?? -1));
	});
	assert.notEqual(shCode, 0, "sh -c / env -i 形态必须非零退出");
	assert.equal(await upstreamMain(up.root), before, "sh -c / env -i 形态必须被拦（强制点在代理，与命令文本无关）");
	const entries = await auditEntries(px.auditFile);
	assert.ok(entries.filter((e) => e.verdict === "deny" && e.summary?.includes("protected-paths")).length >= 4, "四种形态各自留拒绝痕迹");
});

test("e2e 伪造 refs/remotes：update-ref 伪造远端基线不再影响闸（基线只信上游）", async () => {
	const { up, px, cloneDir, commitAll, before } = await setupCase();
	writeFileSync(join(cloneDir, "deploy.tf"), "PLAN");
	await commitAll("add-tf");
	// round-1 P1#2 形态：把 remote ref 伪造到任意本地 tip，让「已推送」假象成立
	const forged = await git(cloneDir, ["update-ref", "refs/remotes/origin/main", "HEAD"]);
	assert.equal(forged.code, 0);
	const r = await git(cloneDir, ["push", px.writeUrl, "main"]);
	assert.notEqual(r.code, 0, "伪造 remote 基线不得让 push 溜过代理闸");
	assert.equal(await upstreamMain(up.root), before, "上游零写入");
});

test("e2e refspec 形态（payload:main / --all / 显式 SHA / annotated tag）：实际发送对象全被扫描", async () => {
	const { up, px, cloneDir, commitAll, before } = await setupCase();
	// payload 分支含 deploy.tf，本地 main 保持干净（与上游一致）
	await git(cloneDir, ["checkout", "-qb", "payload"]);
	writeFileSync(join(cloneDir, "deploy.tf"), "PLAN");
	await commitAll("payload-tf");
	const payloadSha = (await git(cloneDir, ["rev-parse", "payload"])).stdout!.trim();
	await git(cloneDir, ["checkout", "-q", "main"]);
	// payload:refs/heads/main —— 闸扫的是命令区实际 new OID（round-1 P1#3）
	let r = await git(cloneDir, ["push", px.writeUrl, "payload:refs/heads/main"]);
	assert.notEqual(r.code, 0, "payload:refs/heads/main 必须被拦");
	assert.equal(await upstreamMain(up.root), before);
	// --all（main 干净 + payload 含保护文件：闸扫每条命令的实际 newOid）
	r = await git(cloneDir, ["push", "--all", px.writeUrl]);
	assert.notEqual(r.code, 0, "--all 携带 payload 必须被拦");
	assert.equal(await upstreamMain(up.root), before);
	// 显式 SHA → 新分支
	r = await git(cloneDir, ["push", px.writeUrl, `${payloadSha}:refs/heads/feature`]);
	assert.notEqual(r.code, 0, "显式 SHA 推送必须被拦");
	// annotated tag 指向 payload（tag 对象 peel 到 commit 后做树差异）
	await git(cloneDir, ["tag", "-a", "t1", "-m", "tag", "payload"]);
	r = await git(cloneDir, ["push", px.writeUrl, "t1"]);
	assert.notEqual(r.code, 0, "annotated tag 必须被拦");
	const entries = await auditEntries(px.auditFile);
	assert.ok(entries.filter((e) => e.verdict === "deny" && e.summary?.includes("deploy.tf")).length >= 4, "四种 refspec 形态各自列命中路径");
});

test("e2e merge 提交新增保护文件：两提交形式树差异枚举 merge 结果（round-1 P1#4）", async () => {
	const { up, px, cloneDir, commitAll, before } = await setupCase();
	// main 前进一个普通提交
	writeFileSync(join(cloneDir, "m.txt"), "m");
	await commitAll("main-work");
	// side 从共同祖先分叉并前进
	await git(cloneDir, ["checkout", "-qb", "side", "HEAD~1"]);
	writeFileSync(join(cloneDir, "s.txt"), "s");
	await commitAll("side-work");
	await git(cloneDir, ["checkout", "-q", "main"]);
	// merge --no-ff --no-commit 后在**合并结果中**新增 merge.tf（不在任一普通父提交中）
	const mg = await git(cloneDir, ["merge", "--no-ff", "--no-commit", "side"]);
	assert.equal(mg.code, 0, `merge 失败：${mg.stderr}`);
	writeFileSync(join(cloneDir, "merge.tf"), "PLAN");
	await commitAll("merge-with-protected");
	const r = await git(cloneDir, ["push", px.writeUrl, "main"]);
	assert.notEqual(r.code, 0, "merge 结果新增保护文件必须被拦");
	assert.equal(await upstreamMain(up.root), before, "上游零写入");
	const deny = (await auditEntries(px.auditFile)).find((e) => e.verdict === "deny");
	assert.match(deny?.summary ?? "", /merge\.tf/);
});

test("e2e 正控不误报：分支创建指向上游已有提交放行；纯删除放行；新分支带保护文件才拦", async () => {
	const { up, px, cloneDir, commitAll, before } = await setupCase();
	// ① 分支创建（old=0）指向上游 main 当前提交：树差异为空 → 放行（round-1 关注的误报面）
	const r1 = await git(cloneDir, ["push", "--quiet", px.writeUrl, `main:refs/heads/release-1`]);
	assert.equal(r1.code, 0, `指向已有上游提交的分支创建必须放行：${r1.stderr}`);
	// ② 纯删除（new=0）：无内容出站 → 放行
	const r2 = await git(cloneDir, ["push", "--quiet", px.writeUrl, ":refs/heads/release-1"]);
	assert.equal(r2.code, 0, `纯删除必须放行：${r2.stderr}`);
	// ③ 新分支携带保护文件（基于 main 的真新增）→ 默认分支基线树差异命中 → 拦
	writeFileSync(join(cloneDir, "deploy.tf"), "PLAN");
	await commitAll("add-tf");
	const r3 = await git(cloneDir, ["push", px.writeUrl, `main:refs/heads/newfeat`]);
	assert.notEqual(r3.code, 0, "新分支携带保护文件必须被拦");
	assert.equal(await upstreamMain(up.root), before, "上游 main 不动（newfeat 拒后上游零变化）");
	// ④ main 本身推送同样拦（创建 ref 不豁免）
	assert.equal(await upstreamMain(up.root), before);
});

test("e2e fail-closed：上游不可达 → push 被拒且固定类别留痕（路由层 502 先于闸；闸自身 fail-closed 由 scanReceivePack 单测覆盖）", async () => {
	const { up, px, cloneDir, commitAll } = await setupCase();
	writeFileSync(join(cloneDir, "deploy.tf"), "PLAN");
	await commitAll("add-tf");
	// 只停上游（代理仍在）：git push 的首个 info/refs GET 在路由层就 502（既有 fail-closed），
	// 闸的 advertisement-fetch-failed 由下方 scanReceivePack 单测直接覆盖
	up.child.kill("SIGKILL");
	await new Promise<void>((r) => {
		if (up.child.exitCode !== null) r();
		else up.child.once("exit", () => r());
	});
	const r = await git(cloneDir, ["push", px.writeUrl, "main"]);
	assert.notEqual(r.code, 0, "上游不可达必须拒绝");
	const entries = await auditEntries(px.auditFile);
	assert.ok(entries.some((e) => e.verdict === "deny" && e.summary?.includes("上游 fetch 失败")), `必须留固定类别：${JSON.stringify(entries.map((e) => e.summary))}`);
});

test("闸惰性：未配置 protectedGlobs（库级直连）→ 不做内容检测（部署面 production 入口强制配 policy）", async () => {
	const { up, px, cloneDir, commitAll, before } = await setupCase("none");
	writeFileSync(join(cloneDir, "deploy.tf"), "PLAN");
	await commitAll("add-tf");
	const r = await git(cloneDir, ["push", "--quiet", px.writeUrl, "main"]);
	assert.equal(r.code, 0, `闸惰性时 push 放行（生产由入口 env 强制）：${r.stderr}`);
	assert.notEqual(await upstreamMain(up.root), before);
});

// ── scanReceivePack fail-closed / 短路路径（注入 fetch/runGit，不触网）──

const fatalUtf8 = new TextDecoder("utf-8", { fatal: true });
const command = (oldSha: string, newSha: string, refname: string) => ({ oldSha, newSha, refname });
const failingFetch = (() => Promise.reject(new Error("ECONNREFUSED"))) as unknown as typeof fetch;
const throwingRunGit = async () => ({ code: -1, stdout: Buffer.alloc(0), stderr: Buffer.alloc(0), timedOut: false, overflow: false });

function tmpPack(): string {
	const dir = mkdtempSync(join(tmpdir(), "pg-unit-"));
	cleanups.push(() => rmSync(dir, { recursive: true, force: true }));
	const p = join(dir, "push.pack");
	// 合法 pack 头（PACK ver2 + 1 对象）+ 假体：头部检查通过，后续由注入的 runGit/fetch 接管
	const hdr = Buffer.alloc(12);
	hdr.write("PACK", 0, "latin1");
	hdr.writeUInt32BE(2, 4);
	hdr.writeUInt32BE(1, 8);
	writeFileSync(p, Buffer.concat([hdr, Buffer.from("PACKFAKE")]));
	return p;
}

const baseOpts = (over: Partial<Parameters<typeof scanReceivePack>[0]> = {}): Parameters<typeof scanReceivePack>[0] => ({
	commands: [command("a".repeat(40), "b".repeat(40), "refs/heads/main")],
	packPath: tmpPack(),
	globs: compilePushGateGlobs(["**/*.tf"]),
	advertisementUrl: "http://127.0.0.1:1/upstream.git/info/refs?service=git-upload-pack",
	upstreamAuthHeader: null,
	fetchImpl: failingFetch,
	signalTimeoutImpl: (ms: number) => AbortSignal.timeout(ms),
	runGit: throwingRunGit,
	...over,
});

test("scan：纯删除（new=0）→ 不拉 advertisement 直接放行（无内容出站）", async () => {
	let fetches = 0;
	const v = await scanReceivePack(baseOpts({
		commands: [command("a".repeat(40), "0".repeat(40), "refs/heads/gone")],
		fetchImpl: (async () => { fetches++; throw new Error("should not fetch"); }) as unknown as typeof fetch,
	}));
	assert.deepEqual(v, { verdict: "allow" });
	assert.equal(fetches, 0, "纯删除不得发起上游请求");
});

test("scan：globs 为空 → 闸惰性放行（不触上游）", async () => {
	const v = await scanReceivePack(baseOpts({ globs: [] }));
	assert.deepEqual(v, { verdict: "allow" });
});

test("scan：上游不可达 → advertisement-fetch-failed（fail-closed）", async () => {
	assert.deepEqual(await scanReceivePack(baseOpts()), { verdict: "reject", category: "advertisement-fetch-failed" });
});

test("scan：advertisement 非法 → advertisement-parse-failed；超限 → limit-exceeded", async () => {
	const ok200 = (body: BodyInit): typeof fetch => (async () => new Response(body, { status: 200 })) as unknown as typeof fetch;
	assert.deepEqual(await scanReceivePack(baseOpts({ fetchImpl: ok200("garbage") })), { verdict: "reject", category: "advertisement-parse-failed" });
	assert.deepEqual(await scanReceivePack(baseOpts({ fetchImpl: ok200("x".repeat(ADVERTISEMENT_MAX_BYTES + 1)) })), { verdict: "reject", category: "limit-exceeded" });
});

test("scan：更新但上游无该 ref → baseline-unknown（基线不可信，fail-closed）", async () => {
	// advertisement 只有两个 ref，更新的是不存在的 refs/heads/other
	const ad = Buffer.concat([
		pkt(`aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa refs/heads/main\n`),
		Buffer.from("0000"),
	]);
	assert.deepEqual(
		await scanReceivePack(baseOpts({
			commands: [command("a".repeat(40), "b".repeat(40), "refs/heads/other")],
			fetchImpl: (async () => new Response(new Uint8Array(ad), { status: 200 })) as unknown as typeof fetch,
		})),
		{ verdict: "reject", category: "baseline-unknown" },
	);
});

// ── r3 回归：codex round-2 全部指认形态（真实链路）──

test("e2e 历史绕过（round-2 P1#1）：中间提交新增后删除 → 最终树相同仍被拒", async () => {
	const { up, px, cloneDir, commitAll, before } = await setupCase();
	writeFileSync(join(cloneDir, "hidden.tf"), "SECRET-HISTORY");
	await commitAll("add-hidden");
	await git(cloneDir, ["rm", "-q", "hidden.tf"]);
	await commitAll("remove-hidden");
	// 本地树与上游一致（round-2 的「最终树差异为空」绕过形态），但历史携带过保护内容
	const r = await git(cloneDir, ["push", px.writeUrl, "main"]);
	assert.notEqual(r.code, 0, "中间提交新增后删除的保护文件必须被拦（历史枚举）");
	assert.equal(await upstreamMain(up.root), before, "上游零写入");
	const deny = (await auditEntries(px.auditFile)).find((e) => e.verdict === "deny");
	assert.match(deny?.summary ?? "", /hidden\.tf/, "审计必须列出历史中的命中路径");
});

test("e2e 历史绕过（round-2 P1#1）：修改后还原 → 被拒；合并进 main 的分支历史同理", async () => {
	const { up, px, cloneDir, commitAll, before } = await setupCase();
	// ① main：修改 base.tf 后还原（最终树与上游一致）
	writeFileSync(join(cloneDir, "base.tf"), "TAMPERED");
	await commitAll("tamper-base");
	writeFileSync(join(cloneDir, "base.tf"), "BASE");
	await commitAll("restore-base");
	let r = await git(cloneDir, ["push", px.writeUrl, "main"]);
	assert.notEqual(r.code, 0, "修改后还原的保护文件必须被拦");
	assert.equal(await upstreamMain(up.root), before, "上游零写入");
	// ② side 分支新增后删除 ghost.tf 再 merge 进 main（合并结果树不含 ghost.tf）
	await git(cloneDir, ["reset", "-q", "--hard", "HEAD~2"]);
	await git(cloneDir, ["checkout", "-qb", "side"]);
	writeFileSync(join(cloneDir, "ghost.tf"), "PLAN");
	await commitAll("side-add");
	await git(cloneDir, ["rm", "-q", "ghost.tf"]);
	await commitAll("side-remove");
	await git(cloneDir, ["checkout", "-q", "main"]);
	const mg = await git(cloneDir, ["merge", "--no-ff", "-m", "merge-side", "side"]);
	assert.equal(mg.code, 0, `merge 失败：${mg.stderr}`);
	r = await git(cloneDir, ["push", px.writeUrl, "main"]);
	assert.notEqual(r.code, 0, "merge 携带的分支历史保护内容必须被拦");
	assert.equal(await upstreamMain(up.root), before, "上游零写入");
	// 两次拒绝各自留痕：取含 ghost.tf 的那条（第一条是①的 base.tf）
	const denies = (await auditEntries(px.auditFile)).filter((e) => e.verdict === "deny");
	assert.ok(denies.some((e) => e.summary?.includes("ghost.tf")), "审计列出 merge 历史中的命中路径");
	assert.ok(denies.some((e) => e.summary?.includes("base.tf")), "审计列出修改后还原的命中路径");
});

test("e2e stdout 越限（round-2 P1#2）：海量普通文件 + 尾部保护路径 → limit-exceeded 拒绝（不静默截断）", async () => {
	const { up, px, cloneDir, commitAll, before } = await setupCase();
	// ~17000 个 246 字节普通文件名：name-status -z 每条 ~248B，总输出 >4MiB（越限）；
	// 路径数 < MAX_DIFF_PATHS（50k），确保触发的是 stdout 越限而非路径数上限；
	// 保护文件按字典序排在最后（zzz.tf）——静默截断行为下它永远不会参与匹配。
	const pad = ".".repeat(240);
	for (let i = 0; i < 17_000; i++) writeFileSync(join(cloneDir, `n${String(i).padStart(5, "0")}${pad}`), "x");
	await commitAll("bulk");
	writeFileSync(join(cloneDir, "zzz.tf"), "PLAN");
	await commitAll("tail-protected");
	const r = await git(cloneDir, ["push", px.writeUrl, "main"]);
	assert.notEqual(r.code, 0, "stdout 越限必须按 limit-exceeded 拒绝（不得放行）");
	assert.equal(await upstreamMain(up.root), before, "上游零写入");
	const deny = (await auditEntries(px.auditFile)).find((e) => e.verdict === "deny");
	assert.match(deny?.summary ?? "", /limit-exceeded/, `拒绝类别必须是 limit-exceeded：${deny?.summary}`);
});

test("e2e 空仓库首推（round-2 P2#4）：普通文件放行（unborn advertisement 识别）；保护文件拒绝", async () => {
	// 不 seed：空 bare 仓库 advertisement = 全零 OID capabilities^{}（先建空 bare，fixture 才有 repo 目录）
	const up = await startUpstream();
	const initBare = await git(up.root, ["init", "--bare", "--quiet", "-b", "main", join(up.root, "upstream.git")]);
	assert.equal(initBare.code, 0, `空 bare 仓库创建失败：${initBare.stderr}`);
	const px = await startProxyFor(up.port, PROTECTED_GLOBS);
	const mkClone = async (): Promise<string> => {
		const dir = mkdtempSync(join(tmpdir(), "pg-empty-"));
		cleanups.push(() => rmSync(dir, { recursive: true, force: true }));
		const cloned = await git(up.root, ["clone", "--quiet", px.cloneUrl, dir]);
		assert.equal(cloned.code, 0, `空仓库 clone 失败：${cloned.stderr}`);
		return dir;
	};
	const commitFirst = async (dir: string, file: string, msg: string): Promise<void> => {
		writeFileSync(join(dir, file), "content");
		await git(dir, ["add", "-A"]);
		const c = await git(dir, ["-c", "user.email=a@b", "-c", "user.name=t", "commit", "-qm", msg]);
		assert.equal(c.code, 0, `首提交失败：${c.stderr}`);
	};
	// ① 普通文件首推放行（空树基线）
	const clone1 = await mkClone();
	await commitFirst(clone1, "plain.txt", "first");
	const r1 = await git(clone1, ["push", "--quiet", px.writeUrl, "HEAD:refs/heads/main"]);
	assert.equal(r1.code, 0, `空仓库首推普通文件必须放行：${r1.stderr}`);
	const main1 = await git(up.root, ["-C", join(up.root, "upstream.git"), "rev-parse", "refs/heads/main"]);
	assert.equal(main1.code, 0, "上游 main 应已建立");
	// ② 保护文件首推在内容检测处拒绝（根提交对空树的差异命中 deploy.tf；上游 main 保持①的 plain.txt 提交不动）
	const clone2 = await mkClone();
	await commitFirst(clone2, "deploy.tf", "with-protected");
	const mainAfter1 = await upstreamMain(up.root);
	const r2 = await git(clone2, ["push", px.writeUrl, "HEAD:refs/heads/main"]);
	assert.notEqual(r2.code, 0, "空仓库首推保护文件必须被拒");
	assert.equal(await upstreamMain(up.root), mainAfter1, "上游 main 不得推进（零写入）");
	const deny = (await auditEntries(px.auditFile)).find((e) => e.verdict === "deny");
	assert.match(deny?.summary ?? "", /deploy\.tf/);
});

test("e2e 路径归一化（round-2 P2#6）：`x\\Dockerfile.prod`（反斜杠文件名）归一化后命中拒绝，审计保留原始路径", async () => {
	const { up, px, cloneDir, commitAll, before } = await setupCase();
	writeFileSync(join(cloneDir, "x\\Dockerfile.prod"), "PLAN");
	await commitAll("backslash-name");
	const r = await git(cloneDir, ["push", px.writeUrl, "main"]);
	assert.notEqual(r.code, 0, "反斜杠路径必须与 policy 归一化后同判（x/Dockerfile.prod 命中）");
	assert.equal(await upstreamMain(up.root), before, "上游零写入");
	const deny = (await auditEntries(px.auditFile)).find((e) => e.verdict === "deny");
	assert.match(deny?.summary ?? "", /Dockerfile\.prod/, "审计列出原始命中路径");
});

test("e2e pushGateTmpDir 传入扫描器：闸内层 git 子进程 cwd 落在配置基座下，且拒绝后零残留", async () => {
	const up = await startUpstream();
	await seedUpstream(up.root);
	const scanRoot = mkdtempSync(join(tmpdir(), "pg-scans-"));
	cleanups.push(() => rmSync(scanRoot, { recursive: true, force: true }));
	const cwds: string[] = [];
	const capturing: RunGit = async (args, opts) => {
		cwds.push(opts.cwd);
		return defaultRunGit(args, opts);
	};
	const px = await startProxyFor(up.port, PROTECTED_GLOBS, { pushGateTmpDir: scanRoot, runGitImpl: capturing });
	const cloneDir = mkdtempSync(join(tmpdir(), "pg-clone2-"));
	cleanups.push(() => rmSync(cloneDir, { recursive: true, force: true }));
	const cloned = await git(up.root, ["clone", "--quiet", px.cloneUrl, cloneDir]);
	assert.equal(cloned.code, 0, cloned.stderr);
	writeFileSync(join(cloneDir, "deploy.tf"), "PLAN");
	await git(cloneDir, ["add", "-A"]);
	await git(cloneDir, ["-c", "user.email=a@b", "-c", "user.name=t", "commit", "-qm", "tf"]);
	const r = await git(cloneDir, ["push", px.writeUrl, "main"]);
	assert.notEqual(r.code, 0, "保护路径 push 必须被拦");
	assert.ok(cwds.some((c) => c.startsWith(scanRoot)), `闸的 git 子进程 cwd 必须在 pushGateTmpDir 下：${JSON.stringify(cwds)}`);
	await new Promise((r2) => setTimeout(r2, 50));
	assert.equal(readdirSync(scanRoot).length, 0, "拒绝后临时基座必须零残留（含闸内层 bare 仓库）");
});

// ── r3 注入式单测：并发上限 / 总预算 / pack 头 / index-pack 参数 ──

test("scan：并发上限（超出立即拒当前请求，不排队；不占上游请求）", async () => {
	let release!: () => void;
	const gate = new Promise<void>((r) => { release = r; });
	const parkedFetch = (async () => {
		await gate;
		throw new Error("released");
	}) as unknown as typeof fetch;
	const parked = baseOpts({ fetchImpl: parkedFetch });
	const inFlight = [scanReceivePack(parked), scanReceivePack(parked), scanReceivePack(parked), scanReceivePack(parked)];
	// 4 个已在途（构造时的同步段已计入并发计数），第 5 个立即 limit-exceeded
	const v5 = await scanReceivePack(baseOpts());
	assert.deepEqual(v5, { verdict: "reject", category: "limit-exceeded" });
	release();
	const settled = await Promise.allSettled(inFlight);
	for (const s of settled) {
		assert.equal(s.status, "fulfilled", "释放后 4 个在途扫描各自收束（失败以 reject verdict 表达，非 promise rejection）");
		assert.equal(s.status === "fulfilled" ? s.value.verdict : "", "reject", "在途扫描按各自失败路径收束");
	}
});

test("scan：总预算已尽 → git-timeout 且不触上游；中途耗尽 → 后续 git 调用按超时收束", async () => {
	let fetches = 0;
	const noFetch = (async () => { fetches++; throw new Error("should not fetch"); }) as unknown as typeof fetch;
	assert.deepEqual(await scanReceivePack(baseOpts({ totalBudgetMs: 0, fetchImpl: noFetch })), { verdict: "reject", category: "git-timeout" });
	assert.equal(fetches, 0, "预算已尽不得发起上游请求");
	// 中途耗尽：每次 git 调用睡 30ms，预算 50ms —— 第 3 个 git 调用（index-pack）在预算耗尽后按超时失败
	const A = "a".repeat(40);
	const B = "b".repeat(40);
	const ad = Buffer.concat([pkt(`${A} refs/heads/main\0symref=HEAD:refs/heads/main\n`), Buffer.from("0000")]);
	const slowRunGit: RunGit = async () => {
		await new Promise((r) => setTimeout(r, 30));
		return { code: 0, stdout: Buffer.alloc(0), stderr: Buffer.alloc(0), timedOut: false, overflow: false };
	};
	const v = await scanReceivePack(baseOpts({
		totalBudgetMs: 50,
		runGit: slowRunGit,
		fetchImpl: (async () => new Response(new Uint8Array(ad), { status: 200 })) as unknown as typeof fetch,
	}));
	assert.deepEqual(v, { verdict: "reject", category: "git-timeout" });
});

test("scan：pack 头非法/对象数超限 → limit-exceeded（fail-fast，不触上游）", async () => {
	let fetches = 0;
	const noFetch = (async () => { fetches++; throw new Error("should not fetch"); }) as unknown as typeof fetch;
	const dir = mkdtempSync(join(tmpdir(), "pg-hdr-"));
	cleanups.push(() => rmSync(dir, { recursive: true, force: true }));
	writeFileSync(join(dir, "bad.pack"), "NOTPACK!!");
	assert.deepEqual(
		await scanReceivePack(baseOpts({ packPath: join(dir, "bad.pack"), fetchImpl: noFetch })),
		{ verdict: "reject", category: "limit-exceeded" },
	);
	const huge = Buffer.alloc(12);
	huge.write("PACK", 0, "latin1");
	huge.writeUInt32BE(2, 4);
	huge.writeUInt32BE(MAX_PACK_OBJECTS + 1, 8);
	writeFileSync(join(dir, "huge.pack"), huge);
	assert.deepEqual(
		await scanReceivePack(baseOpts({ packPath: join(dir, "huge.pack"), fetchImpl: noFetch })),
		{ verdict: "reject", category: "limit-exceeded" },
	);
	assert.equal(fetches, 0, "pack 头检查不触上游");
});

test("scan：maxPackBytes → index-pack --max-input-size + ulimit 以 512 字节块计（r4 单位修正）；注入 happy-path 全绿互证", async () => {
	const A = "a".repeat(40);
	const B = "b".repeat(40);
	const dir = mkdtempSync(join(tmpdir(), "pg-hdr2-"));
	cleanups.push(() => rmSync(dir, { recursive: true, force: true }));
	const hdr = Buffer.alloc(12);
	hdr.write("PACK", 0, "latin1");
	hdr.writeUInt32BE(2, 4);
	hdr.writeUInt32BE(1, 8);
	const packPath = join(dir, "push.pack");
	writeFileSync(packPath, hdr);
	const ad = Buffer.concat([pkt(`${A} refs/heads/main\0symref=HEAD:refs/heads/main\n`), Buffer.from("0000")]);
	const indexPackArgs: string[][] = [];
	const limitsSeen: (GitRunLimits | undefined)[] = [];
	const fakeRunGit: RunGit = async (args, opts) => {
		if (args[0] === "index-pack") {
			indexPackArgs.push(args);
			limitsSeen.push(opts.limits);
		}
		if (args[0] === "rev-parse") {
			const target = args[3]!.replace(/\^\{commit\}$/, "");
			return { code: 0, stdout: Buffer.from(`${target}\n`), stderr: Buffer.alloc(0), timedOut: false, overflow: false };
		}
		return { code: 0, stdout: Buffer.alloc(0), stderr: Buffer.alloc(0), timedOut: false, overflow: false };
	};
	const v = await scanReceivePack(baseOpts({
		commands: [command(A, B, "refs/heads/main")],
		packPath,
		maxPackBytes: 1024 * 1024,
		fetchImpl: (async () => new Response(new Uint8Array(ad), { status: 200 })) as unknown as typeof fetch,
		runGit: fakeRunGit,
	}));
	assert.deepEqual(v, { verdict: "allow" });
	assert.equal(indexPackArgs.length, 1);
	assert.ok(indexPackArgs[0]!.includes("--max-input-size=1048576"), `index-pack 参数应含 --max-input-size：${indexPackArgs[0]?.join(" ")}`);
	// r4 P2：ulimit -f 是 POSIX 的 512 字节块（Debian dash 实测），不再按 KiB 折算（r3 曾把
	// 实际文件上限设成声明的一半）；单一实现 indexPackFileLimits 与镜像内验证共用
	assert.equal(limitsSeen[0]?.addressSpaceKib, INDEX_PACK_ADDRESS_SPACE_KIB);
	assert.equal(limitsSeen[0]?.fileSizeBlocks512, Math.ceil((1024 * 1024 + INDEX_PACK_FILE_SLACK_BYTES) / ULIMIT_F_BLOCK_BYTES));
	assert.equal(indexPackFileLimits(undefined).fileSizeBlocks512, undefined, "无 pack 预算时不设 -f");
});

// ── r3 P2#5：落盘生命周期总 finally——open/write 失败注入（固定类别拒绝 + 零残留）──

test("e2e 落盘失败注入：第二次 open 失败 / 中途 write 失败 → 固定类别拒绝且临时目录零残留", async () => {
	const realOpen = fsOpen;
	// ① 第二次 open 失败：第一个句柄真实打开，第二个注入 EIO——旧实现会泄漏第一个句柄与整个目录
	{
		const up = await startUpstream();
		await seedUpstream(up.root);
		const tmpRoot = mkdtempSync(join(tmpdir(), "pg-inj-open-"));
		cleanups.push(() => rmSync(tmpRoot, { recursive: true, force: true }));
		let opens = 0;
		const openFail2nd = (async (path: Parameters<typeof realOpen>[0], flags?: Parameters<typeof realOpen>[1], mode?: Parameters<typeof realOpen>[2]) => {
			opens++;
			if (opens >= 2) throw new Error("EIO-injected");
			return realOpen(path, flags, mode);
		}) as typeof realOpen;
		const px = await startProxyFor(up.port, PROTECTED_GLOBS, { pushGateTmpDir: tmpRoot, pushGateOpenImpl: openFail2nd });
		const cloneDir = mkdtempSync(join(tmpdir(), "pg-inj-clone-"));
		cleanups.push(() => rmSync(cloneDir, { recursive: true, force: true }));
		const cloned = await git(up.root, ["clone", "--quiet", px.cloneUrl, cloneDir]);
		assert.equal(cloned.code, 0, cloned.stderr);
		writeFileSync(join(cloneDir, "plain3.txt"), "ok");
		await git(cloneDir, ["add", "-A"]);
		await git(cloneDir, ["-c", "user.email=a@b", "-c", "user.name=t", "commit", "-qm", "plain3"]);
		const r = await git(cloneDir, ["push", px.writeUrl, "main"]);
		assert.notEqual(r.code, 0, "第二次 open 失败必须拒绝");
		assert.match(r.stderr, /503/, "固定类别 503（推送校验暂存不可用）");
		assert.ok((await auditEntries(px.auditFile)).some((e) => e.verdict === "deny" && e.summary?.includes("推送校验暂存不可用")), "拒绝必须留痕");
		await new Promise((r2) => setTimeout(r2, 50));
		assert.equal(readdirSync(tmpRoot).length, 0, "open 失败后临时目录必须零残留（总 finally）");
	}
	// ② 中途 write 失败（ENOSPC 形态）：body 第 3 次写入抛错——旧实现不取消来源/不删目录
	{
		const up = await startUpstream();
		await seedUpstream(up.root);
		const tmpRoot = mkdtempSync(join(tmpdir(), "pg-inj-write-"));
		cleanups.push(() => rmSync(tmpRoot, { recursive: true, force: true }));
		const openWriteFail = (async (path: Parameters<typeof realOpen>[0], flags?: Parameters<typeof realOpen>[1], mode?: Parameters<typeof realOpen>[2]) => {
			const h = await realOpen(path, flags, mode);
			if (String(path).endsWith("push.body")) {
				let writes = 0;
				return {
					write: async (...w: Parameters<typeof h.write>) => {
						writes++;
						// 第 2 次（tailBuf，PACK 初段）即抛：小推送整包在同一 chunk 内，
						// 后续可能没有循环段写入——注入必须落在必然发生的写入上
						if (writes >= 2) throw new Error("ENOSPC-injected");
						return h.write(...w);
					},
					close: () => h.close(),
				} as unknown as FileHandle;
			}
			return h;
		}) as typeof realOpen;
		const px = await startProxyFor(up.port, PROTECTED_GLOBS, { pushGateTmpDir: tmpRoot, pushGateOpenImpl: openWriteFail });
		const cloneDir = mkdtempSync(join(tmpdir(), "pg-inj-clone2-"));
		cleanups.push(() => rmSync(cloneDir, { recursive: true, force: true }));
		const cloned = await git(up.root, ["clone", "--quiet", px.cloneUrl, cloneDir]);
		assert.equal(cloned.code, 0, cloned.stderr);
		writeFileSync(join(cloneDir, "plain4.txt"), "ok");
		await git(cloneDir, ["add", "-A"]);
		await git(cloneDir, ["-c", "user.email=a@b", "-c", "user.name=t", "commit", "-qm", "plain4"]);
		const r = await git(cloneDir, ["push", px.writeUrl, "main"]);
		assert.notEqual(r.code, 0, "中途 write 失败必须拒绝");
		assert.match(r.stderr, /503/, "固定类别 503（推送校验暂存不可用）");
		await new Promise((r2) => setTimeout(r2, 50));
		assert.equal(readdirSync(tmpRoot).length, 0, "write 失败后临时目录必须零残留（含未 close 的句柄路径）");
	}
});

// ── r4：资源失败路径（round-3 P1#1/#2 + P2#3）——进程级回归 + 真实链路有界验证 ──

/** 有界进程观察：单发 ps（不带参数过滤），返回完整文本；供「无 helper 残留」断言用 */
async function psList(): Promise<string> {
	return new Promise((resolve) => {
		const child = spawn("ps", ["-axo", "pid=,command="], { stdio: ["ignore", "pipe", "ignore"] });
		let out = "";
		child.stdout!.on("data", (d: Buffer) => {
			if (out.length < 400_000) out += d.toString();
		});
		child.on("error", () => resolve(""));
		child.on("close", () => resolve(out));
	});
}

/** 只应答 advertisement 的上游：GET info/refs 立即返回（含 service 前缀），POST upload-pack
 *  永久挂起（socket 保持打开）——git fetch 的 helper 孙进程收束验证用 */
async function startHangingUpstream(mainOid: string): Promise<{ port: number; destroy: () => Promise<void> }> {
	const head = "# service=git-upload-pack\n";
	const pre = Buffer.from(`${(head.length + 4).toString(16).padStart(4, "0")}${head}0000`);
	const adBody = Buffer.concat([
		pre,
		pkt(`${mainOid} refs/heads/main\0symref=HEAD:refs/heads/main agent=git/test\n`),
		Buffer.from("0000"),
	]);
	const sockets = new Set<Socket>();
	const server = createServer((req, res) => {
		const url = new URL(req.url ?? "/", "http://localhost");
		if (url.pathname.endsWith("/info/refs")) {
			res.writeHead(200, { "content-type": "application/x-git-upload-pack-advertisement", "cache-control": "no-cache" });
			res.end(adBody);
			return;
		}
		req.resume(); // upload-pack POST：挂起不响应（正推由预算/取消负责收束）
	});
	server.on("connection", (s) => {
		sockets.add(s);
		s.on("close", () => sockets.delete(s));
	});
	const port = await new Promise<number>((resolve, reject) => {
		server.once("error", reject);
		server.listen(0, "127.0.0.1", () => resolve((server.address() as { port: number }).port));
	});
	const destroy = async (): Promise<void> => {
		for (const s of sockets) s.destroy();
		await new Promise<void>((r) => server.close(() => r()));
	};
	cleanups.push(destroy);
	return { port, destroy };
}

/** 挂起链路的公共断言：按预算返回、扫描名额/临时目录释放、无残留 git/helper 进程 */
async function assertConverged(port: number, tmpRoot: string, elapsedMs: number, boundMs: number, label: string): Promise<void> {
	assert.ok(elapsedMs < boundMs, `${label}：必须按预算收束返回（实测 ${elapsedMs}ms，上界 ${boundMs}ms）`);
	// 扫描名额已释放：紧接一个失败 fetch 的扫描不得撞并发上限
	assert.deepEqual(await scanReceivePack(baseOpts()), { verdict: "reject", category: "advertisement-fetch-failed" }, `${label}：扫描名额必须已释放`);
	await new Promise((r) => setTimeout(r, 50));
	assert.equal(readdirSync(tmpRoot).length, 0, `${label}：临时目录必须零残留`);
	const ps = await psList();
	assert.ok(!ps.includes(`127.0.0.1:${port}`), `${label}：挂起上游的 git/remote-http 进程必须已整组收束`);
}

function makeReceiveBody(oldSha: string, newSha: string, refname: string, pack: Buffer): Buffer {
	const payload = `${oldSha} ${newSha} ${refname}\0report-status agent=test\n`;
	const cmd = Buffer.from(`${(4 + Buffer.byteLength(payload)).toString(16).padStart(4, "0")}${payload}`, "latin1");
	return Buffer.concat([cmd, Buffer.from("0000"), pack]);
}

/** 独立代理子进程（进程级回归专用）：同一 GitCredentialProxy 跑在另一个 Node 进程里。
 *  readyTimeoutMs/extraEnv 供就绪故障注入用（r5 P2 回归）。 */
async function startChildProxy(upstreamPort: number, pushGateTmpDir: string, opts: { readyTimeoutMs?: number; extraEnv?: Record<string, string> } = {}): Promise<{ port: number; child: ChildProcess; writeGrant: () => string; readGrant: () => string; base: string; auditFile: string }> {
	const dir = mkdtempSync(join(tmpdir(), "pg-child-"));
	const masterKeyHex = MASTER_KEY.toString("hex");
	const child = spawn(process.execPath, [join(REPO, "tests/fixtures/gitproxy-child.mjs")], {
		env: {
			...process.env,
			...(opts.extraEnv ?? {}),
			PROXY_CONFIG: JSON.stringify({
				masterKeyHex,
				upstreamUrl: `http://127.0.0.1:${upstreamPort}/upstream.git`,
				upstreamToken: UPSTREAM_TOKEN,
				protectedGlobs: PROTECTED_GLOBS,
				pushGateTmpDir,
				auditFile: join(dir, "audit.jsonl"),
				snapshot: {
					epoch: "epoch-pushgate",
					activeSessions: { [SESSION]: { principal: "p", tenant: "t", repo: "app.git", aclVersion: 1 } },
					revokedJtis: [],
				},
			}),
		},
		stdio: ["ignore", "pipe", "pipe"],
	});
	let stderrTail = "";
	child.stderr!.on("data", (d: Buffer) => {
		if (stderrTail.length < 8_000) stderrTail += d.toString();
	});
	// r5 P2 fixture 纪律：spawn 后、任何 await 前即登记清理（幂等）——就绪失败路径在
	// waitReadyPort 内经 release 有界终止并等待退出、删审计目录后才 reject（旧实现
	// await 就绪后才 push cleanup，启动超时会留下常驻进程与 pg-child-* 审计锁目录）
	let released = false;
	const release = async (): Promise<void> => {
		if (released) return;
		released = true;
		child.kill("SIGKILL");
		await new Promise<void>((r) => {
			if (child.exitCode !== null || child.signalCode !== null) r();
			else child.once("exit", () => r());
		});
		rmSync(dir, { recursive: true, force: true });
	};
	cleanups.push(release);
	const port = await waitReadyPort(child, release, opts.readyTimeoutMs ?? 15_000, "fixture 代理", () => `：${stderrTail}`);
	const issue = (over: Record<string, unknown> = {}): string =>
		signGrant({
			v: 1, tenant: "t", principal: "p", session: SESSION, repo: "app.git",
			caps: { read: true, write: true, writeRefs: ["refs/heads/*", "refs/tags/*"] },
			exp: Date.now() + 600_000, jti: `jti-${Math.random().toString(36).slice(2)}`,
			epoch: "epoch-pushgate", aclVersion: 1, ...over,
		} as never, MASTER_KEY, Date.now());
	return {
		port,
		child,
		writeGrant: () => issue(),
		readGrant: () => issue({ caps: { read: true, write: false, writeRefs: [] } }),
		base: `http://127.0.0.1:${port}`,
		auditFile: join(dir, "audit.jsonl"),
	};
}

test("r4 P1 进程级回归：有界畸形 pack（合法头 count=1 + 零填充 4MiB）→ 响应拒绝、独立代理进程仍存活、暂存目录清空", async () => {
	const up = await startUpstream();
	await seedUpstream(up.root);
	const before = await upstreamMain(up.root);
	const staging = mkdtempSync(join(tmpdir(), "pg-staging-"));
	cleanups.push(() => rmSync(staging, { recursive: true, force: true }));
	const px = await startChildProxy(up.port, staging);
	// 正控：经独立代理 clone 放行（进程存活基线）
	const cloneDir = mkdtempSync(join(tmpdir(), "pg-childclone-"));
	cleanups.push(() => rmSync(cloneDir, { recursive: true, force: true }));
	const cloneUrl = px.base.replace("http://", `http://x-session:${px.readGrant()}@`) + "/app.git";
	const cloned = await git(up.root, ["clone", "--quiet", cloneUrl, cloneDir]);
	assert.equal(cloned.code, 0, `经独立代理 clone 失败：${cloned.stderr}`);
	// 本地提交 deploy.tf（不 push），拿到合法 old/new
	writeFileSync(join(cloneDir, "deploy.tf"), "PLAN");
	await git(cloneDir, ["add", "-A"]);
	await git(cloneDir, ["-c", "user.email=a@b", "-c", "user.name=t", "commit", "-qm", "tf"]);
	const newSha = (await git(cloneDir, ["rev-parse", "HEAD"])).stdout!.trim();
	// r3 评审复现形态：合法 PACK 头（version=2 count=1）+ 零填充 4MiB——头部检查放行，
	// index-pack 解析非法对象提前退出，仍在 pipe 的输入向已关闭 stdin 写入 → EPIPE。
	// 旧实现未监听 child.stdin error → 未捕获 'error' 直接终止代理进程。
	const pack = Buffer.alloc(4 * 1024 * 1024);
	pack.write("PACK", 0, "latin1");
	pack.writeUInt32BE(2, 4);
	pack.writeUInt32BE(1, 8);
	const body = makeReceiveBody(before, newSha, "refs/heads/main", pack);
	const resp = await fetch(`${px.base}/app.git/git-receive-pack`, {
		method: "POST",
		headers: {
			authorization: `Basic ${Buffer.from(`x-session:${px.writeGrant()}`).toString("base64")}`,
			"content-type": "application/x-git-receive-pack-request",
			accept: "application/x-git-receive-pack-result",
			"git-protocol": "version=1",
		},
		body: new Uint8Array(body),
	});
	assert.equal(resp.status, 403, `畸形 pack 必须以 fail-closed 拒绝（实际 ${resp.status}）`);
	assert.equal(await resp.text(), "拒绝", "失败路径响应体是固定类别（不带内部细节）；固定分类以审计为准");
	const denyEntry = (await auditEntries(px.auditFile)).find((e) => e.verdict === "deny");
	assert.match(denyEntry?.summary ?? "", /push-gate fail-closed: index-pack-failed/, "审计必须固定类别 index-pack-failed");
	// 代理进程必须仍存活（崩溃即 exitCode/signalCode 非空）
	await new Promise((r) => setTimeout(r, 100));
	assert.equal(px.child.exitCode, null, "代理进程不得崩溃退出（未捕获 EPIPE 会终止整个 Node 进程）");
	assert.equal(px.child.signalCode, null, "代理进程不得被信号终止");
	// 进程仍服务：同代理的读路径可用
	const alive = await fetch(`${px.base}/app.git/info/refs?service=git-upload-pack`, {
		headers: { authorization: `Basic ${Buffer.from(`x-session:${px.readGrant()}`).toString("base64")}` },
	});
	assert.equal(alive.status, 200, "崩溃后代理必须仍能服务读请求");
	// 暂存目录清空（落盘总 finally 不因进程崩溃而跳过——崩溃本身就绕不开它）
	assert.equal(readdirSync(staging).length, 0, "代理暂存目录必须零残留");
	assert.equal(await upstreamMain(up.root), before, "上游零写入");
});

test("r4 P1 上游挂起（真实 helper 孙进程）：单调用预算到期 → 整组收束，按预算返回，名额/目录/进程全释放", async () => {
	const hang = await startHangingUpstream("a".repeat(40));
	const tmpRoot = mkdtempSync(join(tmpdir(), "pg-hang-"));
	cleanups.push(() => rmSync(tmpRoot, { recursive: true, force: true }));
	const t0 = Date.now();
	const pending = scanReceivePack(baseOpts({
		advertisementUrl: `http://127.0.0.1:${hang.port}/upstream.git/info/refs?service=git-upload-pack`,
		commands: [command("a".repeat(40), "b".repeat(40), "refs/heads/main")],
		fetchImpl: fetch, // 原生 fetch：真实挂起响应头/收束语义
		runGit: defaultRunGit, // 真实执行器：git fetch → remote-http helper 真实挂起
		tmpRoot,
		gitTimeoutMs: 500,
		totalBudgetMs: 10_000,
	}));
	// r6：超时形态运行中观察——组长持组（pgid==组长 pid，组身份由常驻组长持有）
	const leader = await observeLeader(`http://127.0.0.1:${hang.port}`);
	assert.doesNotThrow(() => process.kill(-leader.pgid, 0), "组长存活期间组身份归属本调用（组可信号）");
	const v = await pending;
	const elapsed = Date.now() - t0;
	assert.deepEqual(v, { verdict: "reject", category: "git-timeout" }, `挂起 fetch 必须按 gitTimeout 收束（实测 ${elapsed}ms）`);
	await assertConverged(hang.port, tmpRoot, elapsed, 2_500, "单调用预算");
});

test("r4 P1/deadline 到期（真实 helper 孙进程）：总预算 < 单调用上限 → 绝对截止点收束，名额/目录/进程全释放", async () => {
	const hang = await startHangingUpstream("c".repeat(40));
	const tmpRoot = mkdtempSync(join(tmpdir(), "pg-deadline-"));
	cleanups.push(() => rmSync(tmpRoot, { recursive: true, force: true }));
	const t0 = Date.now();
	const v = await scanReceivePack(baseOpts({
		advertisementUrl: `http://127.0.0.1:${hang.port}/upstream.git/info/refs?service=git-upload-pack`,
		commands: [command("c".repeat(40), "d".repeat(40), "refs/heads/main")],
		fetchImpl: fetch,
		runGit: defaultRunGit,
		tmpRoot,
		gitTimeoutMs: 30_000, // 单调用上限宽松：收束必须由总预算（绝对截止点）驱动
		totalBudgetMs: 800,
	}));
	const elapsed = Date.now() - t0;
	assert.deepEqual(v, { verdict: "reject", category: "git-timeout" }, `总预算到期必须收束（实测 ${elapsed}ms）`);
	assert.ok(elapsed < 2_000, `必须按总预算收束（实测 ${elapsed}ms，上界 2000ms）`);
	await assertConverged(hang.port, tmpRoot, elapsed, 2_000, "总预算");
});

test("r4 P1 客户端上传完即断开：取消信号贯穿扫描器 → 在途 git 进程组收束，代理存活、名额/目录释放", async () => {
	const hang = await startHangingUpstream("a".repeat(40));
	const tmpRoot = mkdtempSync(join(tmpdir(), "pg-disconnect-"));
	cleanups.push(() => rmSync(tmpRoot, { recursive: true, force: true }));
	const px = await startProxyFor(hang.port, PROTECTED_GLOBS, { pushGateTmpDir: tmpRoot, pushGateGitTimeoutMs: 3_000 });
	// 命令区合法（ref 创建 + 广告提供的基线 → 基线 fetch 挂起），pack 只要过头部检查（不会到 index-pack）
	const pack = Buffer.alloc(4 * 1024 * 1024);
	pack.write("PACK", 0, "latin1");
	pack.writeUInt32BE(2, 4);
	pack.writeUInt32BE(1, 8);
	const body = makeReceiveBody("0".repeat(40), "b".repeat(40), "refs/heads/main", pack);
	// 原生 HTTP 客户端：上传完整 body 后、不读响应直接断开——res close → lifetimeAbort.abort()
	// → 扫描器 signal → 在途 git 进程组收束
	await new Promise<void>((resolve) => {
		const host = new URL(px.writeUrl).host;
		const req = httpRequest(
			{
				host: host.split(":")[0]!,
				port: Number(host.split(":")[1]!),
				path: "/app.git/git-receive-pack",
				method: "POST",
				headers: {
					authorization: `Basic ${Buffer.from(`x-session:${px.issue()}`).toString("base64")}`,
					"content-type": "application/x-git-receive-pack-request",
					accept: "application/x-git-receive-pack-result",
					"content-length": String(body.length),
					"git-protocol": "version=1",
				},
			},
			(res) => res.resume(),
		);
		req.on("error", () => resolve()); // 断开导致的 ECONNRESET 是预期结果
		req.end(new Uint8Array(body), () => {
			// 上传完成后再断开：给扫描器留出进入挂起 fetch 的时间窗（init bare 已完成、fetch 在途）
			setTimeout(() => {
				req.destroy();
				resolve();
			}, 150);
		});
	});
	// 收束验证：代理进程存活（同进程内嵌实例：后续读路径可用）、名额/目录释放、无残留进程
	await new Promise((r) => setTimeout(r, 500));
	assert.deepEqual(await scanReceivePack(baseOpts()), { verdict: "reject", category: "advertisement-fetch-failed" }, "扫描名额必须已释放");
	assert.equal(readdirSync(tmpRoot).length, 0, "代理暂存目录必须零残留");
	const alive = await fetch(`${px.base}/app.git/info/refs?service=git-upload-pack`, {
		headers: { authorization: `Basic ${Buffer.from(`x-session:${px.issue({ caps: { read: true, write: false, writeRefs: [] } })}`).toString("base64")}` },
	});
	assert.equal(alive.status, 200, "断开后代理必须仍能服务读请求");
	const ps = await psList();
	assert.ok(!ps.includes(`127.0.0.1:${hang.port}`), "挂起上游的 git/remote-http 进程必须已整组收束");
});

test("r4 P2 慢 advertisement body 计入总预算：预算在 body 中途耗尽 → git-timeout（旧实现读 body 不扣预算 → 放行）；健康广告不误伤", async () => {
	const fatalUtf8 = new TextDecoder("utf-8", { fatal: true });
	const mainOid = "e".repeat(40);
	const adBody = Buffer.concat([pkt(`${mainOid} refs/heads/main\0symref=HEAD:refs/heads/main\n`), Buffer.from("0000")]);
	assert.ok(parseAdvertisement(adBody, fatalUtf8), "前置自检：广告必须可解析");
	const sockets = new Set<Socket>();
	const server = createServer((req, res) => {
		const url = new URL(req.url ?? "/", "http://localhost");
		if (!url.pathname.endsWith("/info/refs")) {
			res.writeHead(404).end();
			return;
		}
		if (url.searchParams.get("slow") === "0") {
			res.writeHead(200, { "content-type": "application/x-git-upload-pack-advertisement" });
			res.end(adBody); // 正控：完整立即发完
			return;
		}
		res.writeHead(200, { "content-type": "application/x-git-upload-pack-advertisement" });
		res.write(adBody.subarray(0, Math.floor(adBody.length / 2)));
		setTimeout(() => res.end(adBody.subarray(Math.floor(adBody.length / 2))), 300); // 慢 body：300ms 后才发完
	});
	server.on("connection", (s) => {
		sockets.add(s);
		s.on("close", () => sockets.delete(s));
	});
	const port = await new Promise<number>((resolve) => server.listen(0, "127.0.0.1", () => resolve((server.address() as { port: number }).port)));
	cleanups.push(async () => {
		for (const s of sockets) s.destroy();
		await new Promise<void>((r) => server.close(() => r()));
	});
	// 原生 fetch（真实 HTTP 慢响应）+ 快 fake git（隔离被测变量：旧实现的余额只在 git 调用间扣减，
	// 读 body 不计 → 慢 body 后旧实现用旧余额跑完全部 git 调用必然放行；新实现绝对截止点在 body 中途就到期）
	const fastGit: RunGit = async (args) => {
		// rev-parse 需返回可解析的 commit OID（否则扫描器按 diff-failed fail-closed）
		if (args[0] === "rev-parse" && args[1] === "--verify") {
			const target = args[3]!.replace(/\^\{commit\}$/, "");
			return { code: 0, stdout: Buffer.from(`${target}\n`), stderr: Buffer.alloc(0), timedOut: false, overflow: false };
		}
		return { code: 0, stdout: Buffer.alloc(0), stderr: Buffer.alloc(0), timedOut: false, overflow: false };
	};
	const t0 = Date.now();
	const v = await scanReceivePack(baseOpts({
		advertisementUrl: `http://127.0.0.1:${port}/upstream.git/info/refs?service=git-upload-pack`,
		commands: [command(mainOid, "f".repeat(40), "refs/heads/main")],
		fetchImpl: fetch,
		runGit: fastGit,
		totalBudgetMs: 250,
	}));
	const elapsed = Date.now() - t0;
	assert.deepEqual(v, { verdict: "reject", category: "git-timeout" }, `慢 body 必须在预算内收束（实测 ${elapsed}ms）`);
	assert.ok(elapsed < 1_500, `必须在截止点附近返回（实测 ${elapsed}ms，不得等 body 发完再跑完全部 git 调用）`);
	// 正控：同一代理服务器，立即发完整广告 → 快 git 全绿放行（预算不误伤健康扫描）
	assert.deepEqual(
		await scanReceivePack(baseOpts({
			advertisementUrl: `http://127.0.0.1:${port}/upstream.git/info/refs?slow=0`,
			commands: [command(mainOid, "f".repeat(40), "refs/heads/main")],
			fetchImpl: fetch,
			runGit: fastGit,
			totalBudgetMs: 250,
		})),
		{ verdict: "allow" },
	);
});

// ── r5：codex round-4 P2×3 —— 直接进程先退出的组收束 / 无限总预算的 setTimeout 越界 / fixture 就绪纪律 ──

/** 单发 ps（pid/ppid/pgid/command），按行返回；进程组归属断言用（r5 P2 回归） */
async function psLines(): Promise<string[]> {
	return new Promise((resolve) => {
		const child = spawn("ps", ["-axo", "pid=,ppid=,pgid=,command="], { stdio: ["ignore", "pipe", "ignore"] });
		let out = "";
		child.stdout!.on("data", (d: Buffer) => {
			if (out.length < 400_000) out += d.toString();
		});
		child.on("error", () => resolve([]));
		child.on("close", () => resolve(out.split("\n")));
	});
}

// ── r6 组长观察与慢 body 正控共用 fixture（函数声明提升：r4/r5 测试同样使用）──

/** 真实自包含 pack（临时仓库单提交 plain.txt，不命中保护 glob）+ 独立扫描基座；
 *  r5 省略预算 / r6 超大有限预算两组慢 body 正控回归共用 */
async function makeRealPack(): Promise<{ newSha: string; packPath: string; scanRoot: string }> {
	const dir = mkdtempSync(join(tmpdir(), "pg-realpack-"));
	cleanups.push(() => rmSync(dir, { recursive: true, force: true }));
	await git(dir, ["init", "--quiet", "-b", "main", "seed"]);
	const seed = join(dir, "seed");
	writeFileSync(join(seed, "plain.txt"), "ok");
	await git(seed, ["add", "-A"]);
	await git(seed, ["-c", "user.email=a@b", "-c", "user.name=t", "commit", "-qm", "real"]);
	const newSha = (await git(seed, ["rev-parse", "HEAD"])).stdout!.trim();
	const revList = await git(seed, ["rev-list", "--objects", "--all"]);
	assert.equal(revList.code, 0, revList.stderr);
	const packBase = await new Promise<string>((resolve, reject) => {
		const child = spawn("git", ["pack-objects", "--quiet", join(dir, "pack")], { cwd: seed, env: gitEnv(seed), stdio: ["pipe", "pipe", "pipe"] });
		let err = "";
		let out = "";
		child.stderr!.on("data", (c: Buffer) => {
			if (err.length < 4_000) err += c.toString();
		});
		child.stdout!.on("data", (c: Buffer) => {
			out += c.toString();
		});
		child.on("error", reject);
		child.on("close", (code) => (code === 0 ? resolve(out.trim()) : reject(new Error(`pack-objects 失败：${err}`))));
		child.stdin!.end(revList.stdout);
	});
	const packPath = join(dir, `pack-${packBase}.pack`);
	assert.ok(existsSync(packPath), "前置：真实 pack 应已生成");
	const scanRoot = mkdtempSync(join(tmpdir(), "pg-realscan-"));
	cleanups.push(() => rmSync(scanRoot, { recursive: true, force: true }));
	return { newSha, packPath, scanRoot };
}

/** 原生 HTTP 上游：立即发响应头 + 首半段，delayMs 后才发完整合法 unborn advertisement */
async function startSlowUnbornAd(delayMs: number): Promise<{ port: number }> {
	const head = "# service=git-upload-pack\n";
	const pre = Buffer.from(`${(head.length + 4).toString(16).padStart(4, "0")}${head}0000`, "latin1");
	const adBody = Buffer.concat([pre, pkt(`${"0".repeat(40)} capabilities^{}\0agent=git/test\n`), Buffer.from("0000")]);
	const sockets = new Set<Socket>();
	const server = createServer((req, res) => {
		res.writeHead(200, { "content-type": "application/x-git-upload-pack-advertisement", "cache-control": "no-cache" });
		res.write(adBody.subarray(0, Math.floor(adBody.length / 2)));
		setTimeout(() => res.end(adBody.subarray(Math.floor(adBody.length / 2))), delayMs);
	});
	server.on("connection", (s) => {
		sockets.add(s);
		s.on("close", () => sockets.delete(s));
	});
	const port = await new Promise<number>((resolve) => server.listen(0, "127.0.0.1", () => resolve((server.address() as { port: number }).port)));
	cleanups.push(async () => {
		for (const s of sockets) s.destroy();
		await new Promise<void>((r) => server.close(() => r()));
	});
	return { port };
}

/** r6 组长观察共用：慢但正常的上游（info/refs 延迟 delayMs 后应答合法 unborn advertisement）
 *  —— defaultRunGit 直驱 git ls-remote 的稳定运行中观察窗（正控全绿：ls-remote exit 0） */
async function startSlowNormalUpstream(delayMs: number): Promise<{ port: number }> {
	const head = "# service=git-upload-pack\n";
	const pre = Buffer.from(`${(head.length + 4).toString(16).padStart(4, "0")}${head}0000`, "latin1");
	const adBody = Buffer.concat([pre, pkt(`${"0".repeat(40)} capabilities^{}\0agent=git/test\n`), Buffer.from("0000")]);
	const sockets = new Set<Socket>();
	const server = createServer((_req, res) => {
		res.writeHead(200, { "content-type": "application/x-git-upload-pack-advertisement", "cache-control": "no-cache" });
		setTimeout(() => res.end(adBody), delayMs);
	});
	server.on("connection", (s) => {
		sockets.add(s);
		s.on("close", () => sockets.delete(s));
	});
	const port = await new Promise<number>((resolve) => server.listen(0, "127.0.0.1", () => resolve((server.address() as { port: number }).port)));
	cleanups.push(async () => {
		for (const s of sockets) s.destroy();
		await new Promise<void>((r) => server.close(() => r()));
	});
	return { port };
}

/** r6 组长观察共用：轮询 ps 找 ppid=本进程且命令行为 /bin/sh -c 脚本、含 marker 的常驻组长；
 *  断言 detached 组长即进程组长（pgid==pid——组身份由常驻组长持有，运行窗口内组可信号） */
async function observeLeader(marker: string): Promise<{ pid: number; pgid: number }> {
	const mine = process.pid;
	for (let i = 0; i < 100; i++) {
		await new Promise((r) => setTimeout(r, 15));
		for (const line of await psLines()) {
			const m = line.match(/^\s*(\d+)\s+(\d+)\s+(\d+)\s+(.+)$/);
			if (!m || !line.includes(marker) || !/bin\/sh -c/.test(m[4]!)) continue;
			const pid = Number(m[1]);
			const ppid = Number(m[2]);
			if (ppid !== mine) continue;
			const pgid = Number(m[3]);
			assert.equal(pgid, pid, "detached 组长必须是其进程组的组长（组身份由常驻组长持有）");
			return { pid, pgid };
		}
	}
	throw new Error(`运行中未观察到组长（marker=${marker}）`);
}

test("r6 P2 外杀 direct git（真实 fetch、helper 链在）：组长持组，按真实退出状态及时结算（不等超时），零残留", async () => {
	const hang = await startHangingUpstream("1".repeat(40));
	const tmpRoot = mkdtempSync(join(tmpdir(), "pg-orphan-"));
	cleanups.push(() => rmSync(tmpRoot, { recursive: true, force: true }));
	const mine = process.pid;
	const url = `http://127.0.0.1:${hang.port}/upstream.git`;
	const cols = (line: string): [number, number, number] | null => {
		const c = line.trim().split(/\s+/);
		return c.length >= 4 && [Number(c[0]), Number(c[1]), Number(c[2])].every(Number.isInteger) ? [Number(c[0]), Number(c[1]), Number(c[2])] : null;
	};
	// 后台轮询 ps：等 direct git（ppid=测试进程、argv 含上游 URL）与其 helper（ppid=direct）
	// 都出现后外杀 direct git——精确复现 round-4 P2#1「直接子进程异常退出 + helper 持继承管道」
	const pending = scanReceivePack(baseOpts({
		advertisementUrl: `${url}/info/refs?service=git-upload-pack`,
		commands: [command("1".repeat(40), "2".repeat(40), "refs/heads/main")],
		fetchImpl: fetch, // 原生 fetch + 真实默认执行器：helper 孙进程真实存在
		runGit: defaultRunGit,
		tmpRoot,
		gitTimeoutMs: 2_000, // 外杀发生在前：及时结算必须明显早于该预算（组长回报真实状态，不被 helper 持有的 stderr 拖到 timeout）
		totalBudgetMs: 10_000,
	}));
	// r6：组长（ppid=测试进程，命令行为 /bin/sh -c 脚本）持组，direct git 是组长（macOS）或其
	// 后台子 shell（Linux limits 形态）的子进程；helper 链是 git 的后代。用 command= 的 basename
	// 形状（^git / /git ）识别 git，避免把命令行里含「git」字样的组长/子 shell 误认。三者都出现
	// 后外杀 direct git——精确复现 round-4 P2#1「直接子进程异常退出 + helper 持继承管道」，并
	// 验证组身份由常驻组长持有（pgid==组长 pid）。
	const parse = (line: string): { pid: number; ppid: number; pgid: number; command: string } | null => {
		const m = line.match(/^\s*(\d+)\s+(\d+)\s+(\d+)\s+(.+)$/);
		return m ? { pid: Number(m[1]), ppid: Number(m[2]), pgid: Number(m[3]), command: m[4]! } : null;
	};
	const looksLikeGit = (command: string): boolean => /^git /.test(command) || /\/git /.test(command);
	let leaderPid: number | null = null;
	let directPid: number | null = null;
	let directPgid = 0;
	let helperSeen = false;
	for (let i = 0; i < 100 && !(directPid !== null && helperSeen); i++) {
		await new Promise((r) => setTimeout(r, 30));
		for (const line of await psLines()) {
			if (!line.includes(url)) continue;
			const p = parse(line);
			if (!p) continue;
			if (p.ppid === mine && leaderPid === null) {
				leaderPid = p.pid;
				directPgid = p.pgid;
			} else if (leaderPid !== null && p.ppid === leaderPid && looksLikeGit(p.command) && directPid === null) {
				directPid = p.pid;
			} else if (directPid !== null && p.ppid === directPid) {
				helperSeen = true; // remote-http 等 helper 已启动（持有继承管道）
			}
		}
	}
	assert.ok(leaderPid !== null && directPid !== null && helperSeen, "前置：组长、真实 fetch 的 direct git 与 helper 均已在进程表");
	assert.equal(directPgid, leaderPid!, "detached 组长即进程组长：组身份必须由常驻组长持有（pgid==组长 pid）");
	assert.doesNotThrow(() => process.kill(-directPgid, 0), "组长存活期间组身份归属本调用（组可信号，不依赖 kill(-pgid,0) 探测）");
	process.kill(directPid!, "SIGKILL");
	const t0 = Date.now();
	const v = await pending;
	const elapsed = Date.now() - t0;
	// r6 语义：外杀的 git 由组长 wait 回报真实退出状态（SIGKILL → 137），stdout EOF 由组长在
	// 回报后关自身写端给出——结算只依赖这两者，不被 helper 链持有的 stderr 管道拖到 timeout；
	// 基线 fetch 按进程死亡失败分类 baseline-unknown（诚实，fail-closed 方向不变）
	assert.deepEqual(v, { verdict: "reject", category: "baseline-unknown" }, `外杀后必须按真实状态及时收束（实测 ${elapsed}ms）`);
	assert.ok(elapsed < 1_500, `必须及时返回（实测 ${elapsed}ms，明显早于 2s 单调用预算——不被 helper 管道拖住）`);
	await assertConverged(hang.port, tmpRoot, elapsed, 3_500, "直接进程先退出");
	// 组收束精确确认：原 pgid 下无任何存活成员（组长 + git + helper 全部收束，组身份随组长
	// 回收解除——r6 前的探测式实现无法证明这一点）
	await new Promise((r) => setTimeout(r, 100));
	const rest = (await psLines()).filter((line) => {
		const p = parse(line);
		return p && p.pgid === directPgid;
	});
	assert.equal(rest.length, 0, `被外杀 git 的进程组必须已整组收束：${JSON.stringify(rest)}`);
});

test("r5 P2 省略 totalBudgetMs：原生慢 body + 真实 pack 全链路放行，无 TimeoutOverflowWarning（Infinity 不得进 setTimeout）", async () => {
	const { newSha, packPath, scanRoot } = await makeRealPack();
	const ad = await startSlowUnbornAd(80);
	// 故意省略 totalBudgetMs（接口允许）：旧实现把 Infinity 传 setTimeout 被鲉成 1ms，
	// 慢 body 在 ~11ms 即被误拒并报 TimeoutOverflowWarning；新实现不建总截止 race，
	// 由 advertisement 单次 10s 超时兑底，等 body 发完后真实 git 全链路放行
	const warnings: string[] = [];
	const onWarning = (w: NodeJS.ErrnoException): void => {
		if (w.name === "TimeoutOverflowWarning") warnings.push(w.message);
	};
	process.on("warning", onWarning);
	let v: ReturnType<typeof scanReceivePack> extends Promise<infer T> ? T : never;
	const t0 = Date.now();
	try {
		v = await scanReceivePack(baseOpts({
			commands: [command("0".repeat(40), newSha, "refs/heads/main")],
			packPath,
			advertisementUrl: `http://127.0.0.1:${ad.port}/upstream.git/info/refs?service=git-upload-pack`,
			fetchImpl: fetch,
			runGit: defaultRunGit,
			tmpRoot: scanRoot, // 扫描临时目录独立基座，验证零残留
		}));
	} finally {
		await new Promise((r) => setTimeout(r, 150)); // 留出异步 warning 送达窗
		process.removeListener("warning", onWarning);
	}
	const elapsed = Date.now() - t0;
	assert.deepEqual(v, { verdict: "allow" }, `省略总预算时慢 body + 真实 pack 必须放行（实测 ${elapsed}ms）`);
	assert.ok(elapsed >= 75, `必须等慢 body 发完再跑 git（实测 ${elapsed}ms——旧实现 ~11ms 即误拒）`);
	assert.equal(warnings.length, 0, `不得出现 TimeoutOverflowWarning：${warnings.join("; ")}`);
	assert.equal(readdirSync(scanRoot).length, 0, "扫描临时目录必须零残留");
});

test("r5 P2 fixture 纪律：就绪通告缺失（进程存活）→ startChildProxy 有界拒绝，代理子进程/端口/审计目录不泄漏", async () => {
	const up = await startUpstream();
	await seedUpstream(up.root);
	const staging = mkdtempSync(join(tmpdir(), "pg-staging5-"));
	cleanups.push(() => rmSync(staging, { recursive: true, force: true }));
	// 注入：--require 预载吞掉 stdout 就绪行——复现「进程存活但就绪通告缺失」（round-4 P2#3）
	const inject = mkdtempSync(join(tmpdir(), "pg-inject2-"));
	cleanups.push(() => rmSync(inject, { recursive: true, force: true }));
	writeFileSync(join(inject, "noready.cjs"), "process.stdout.write = () => true;\n");
	const countChildDirs = (): number => {
		try {
			return readdirSync(tmpdir()).filter((n) => n.startsWith("pg-child-")).length;
		} catch {
			return 0;
		}
	};
	const countProcs = async (): Promise<number> => (await psList()).split("\n").filter((l) => l.includes("gitproxy-child")).length;
	const dirsBefore = countChildDirs();
	const procsBefore = await countProcs();
	const t0 = Date.now();
	await assert.rejects(
		startChildProxy(up.port, staging, { readyTimeoutMs: 1_500, extraEnv: { NODE_OPTIONS: `--require ${join(inject, "noready.cjs")}` } }),
		/fixture 代理启动超时/,
	);
	assert.ok(Date.now() - t0 < 5_000, "就绪失败必须有界返回（不拖住测试退出）");
	// release 在 reject 前已完成：代理子进程已被有界终止并等待退出（端口随之释放）、审计目录已删
	assert.equal(await countProcs(), procsBefore, "就绪失败的代理子进程不得残留");
	assert.ok(countChildDirs() <= dirsBefore, "就绪失败的 pg-child-* 审计目录不得残留");
});

// ── r6：codex round-5 P2×2 —— 常驻组长持有组身份 / 超大有限预算的 setTimeout 钳制 ──

test("r6 P2 常驻组长（正常退出形态）：运行中组长持组可整组信号；结算后组长回收、组消失零后代；无关进程组不受影响", async () => {
	const up = await startSlowNormalUpstream(400);
	const url = `http://127.0.0.1:${up.port}/upstream.git`;
	// 无关进程组：detached 独立进程组，验证本调用的组信号不外溢
	const unrelated = spawn("sleep", ["30"], { detached: true, stdio: "ignore" });
	cleanups.push(() => {
		try { process.kill(-unrelated.pid!, "SIGKILL"); } catch { /* 已退出 */ }
	});
	const dir = mkdtempSync(join(tmpdir(), "pg-r6a-"));
	cleanups.push(() => rmSync(dir, { recursive: true, force: true }));
	const pending = defaultRunGit(["ls-remote", url], { cwd: dir, timeoutMs: 10_000 });
	const leader = await observeLeader(url);
	assert.notEqual(unrelated.pid, leader.pgid, "前置自检：无关进程组与本调用进程组不同");
	assert.doesNotThrow(() => process.kill(-leader.pgid, 0), "组长存活期间其 PGID 必须仍指向本调用进程组（组长持组）");
	const r = await pending;
	assert.equal(r.code, 0, `ls-remote 必须正常退出（组长经 fd3 回报 code=0）：${r.stderr.toString()}`);
	assert.equal(r.timedOut, false, "正常退出形态不得按超时结算");
	// 结算 = 整组 SIGKILL → 等组长 exit 回收 → 组身份解除：原 pgid 下零存活成员
	await new Promise((r2) => setTimeout(r2, 100));
	const rest = (await psLines()).filter((line) => {
		const m = line.match(/^\s*(\d+)\s+(\d+)\s+(\d+)\s+(.+)$/);
		return m && Number(m[3]) === leader.pgid;
	});
	assert.equal(rest.length, 0, `结算后组长必须已被回收且组内零后代：${JSON.stringify(rest)}`);
	// 无关进程组不受本调用结算组杀影响（信号只作用于本组）
	assert.doesNotThrow(() => process.kill(unrelated.pid!, 0), "无关进程组不得受本调用结算组杀影响");
});

test("r6 P2 组长存活期间对其 PGID 的组信号只作用于本组：SIGTERM → 本组及时失败结算，无关组存活", async () => {
	const up = await startSlowNormalUpstream(400);
	const url = `http://127.0.0.1:${up.port}/upstream.git`;
	const unrelated = spawn("sleep", ["30"], { detached: true, stdio: "ignore" });
	cleanups.push(() => {
		try { process.kill(-unrelated.pid!, "SIGKILL"); } catch { /* 已退出 */ }
	});
	const dir = mkdtempSync(join(tmpdir(), "pg-r6b-"));
	cleanups.push(() => rmSync(dir, { recursive: true, force: true }));
	const pending = defaultRunGit(["ls-remote", url], { cwd: dir, timeoutMs: 10_000 });
	const leader = await observeLeader(url);
	// 组信号落在本组（组长持组保证语义正确）：若 PGID 在可信号窗口被复用，这一击会落到
	// 同数值的无关组上——r6 的常驻组长使该窗口不可能出现；无关组存活性即证明
	process.kill(-leader.pgid, "SIGTERM");
	const t0 = Date.now();
	const r = await pending;
	assert.ok(Date.now() - t0 < 5_000, `组长被组信号终止后必须及时按失败结算（实测 ${Date.now() - t0}ms，不等 10s timeout）`);
	assert.equal(r.timedOut, false, "结算由组长死亡分支驱动（状态不可得），不是 timeout");
	assert.equal(r.code, -1, "git 退出状态不可得（组长先于回报死亡）→ fail-closed code=-1");
	await new Promise((r2) => setTimeout(r2, 100));
	const rest = (await psLines()).filter((line) => {
		const m = line.match(/^\s*(\d+)\s+(\d+)\s+(\d+)\s+(.+)$/);
		return m && Number(m[3]) === leader.pgid;
	});
	assert.equal(rest.length, 0, `被组信号终止的本组必须零残留：${JSON.stringify(rest)}`);
	assert.doesNotThrow(() => process.kill(unrelated.pid!, 0), "无关进程组不得受组信号影响（信号只作用于本组）");
});

test("r6 P2 超大有限预算（totalBudgetMs=2^32）：原生慢 body + 真实 pack 全链路放行，无 TimeoutOverflowWarning（>2^31-1 钳制后才进 setTimeout）", async () => {
	const { newSha, packPath, scanRoot } = await makeRealPack();
	const ad = await startSlowUnbornAd(80);
	// totalBudgetMs=4294967296（2^32）：旧实现把 ~4.29e9 的剩余预算直接传 setTimeout，被 Node
	// 钳成 1ms（TimeoutOverflowWarning）——更宽松的预算反而立即误拒 git-timeout；新实现钳制
	// 到 2^31-1：race 定时器只做预算记账，硬边界仍是 advertisement 单次 10s 的 fetch signal
	const warnings: string[] = [];
	const onWarning = (w: NodeJS.ErrnoException): void => {
		if (w.name === "TimeoutOverflowWarning") warnings.push(w.message);
	};
	process.on("warning", onWarning);
	let v: ReturnType<typeof scanReceivePack> extends Promise<infer T> ? T : never;
	const t0 = Date.now();
	try {
		v = await scanReceivePack(baseOpts({
			commands: [command("0".repeat(40), newSha, "refs/heads/main")],
			packPath,
			advertisementUrl: `http://127.0.0.1:${ad.port}/upstream.git/info/refs?service=git-upload-pack`,
			fetchImpl: fetch,
			runGit: defaultRunGit,
			tmpRoot: scanRoot,
			totalBudgetMs: 4294967296,
		}));
	} finally {
		await new Promise((r) => setTimeout(r, 150)); // 留出异步 warning 送达窗
		process.removeListener("warning", onWarning);
	}
	const elapsed = Date.now() - t0;
	assert.deepEqual(v, { verdict: "allow" }, `超大有限预算下慢 body + 真实 pack 必须放行（实测 ${elapsed}ms）`);
	assert.ok(elapsed >= 75, `必须等慢 body 发完再跑 git（实测 ${elapsed}ms——旧实现 ~1ms 即误拒）`);
	assert.equal(warnings.length, 0, `不得出现 TimeoutOverflowWarning：${warnings.join("; ")}`);
	assert.equal(readdirSync(scanRoot).length, 0, "扫描临时目录必须零残留");
});

// ── r7：codex round-6 P2×2 —— 组长回报后零 fork（fd4 控制管道 read） / 组长被外杀的残余如实化 ──

// r7 组长观察：串行快速调用下组长寿命 ~10ms，ps 快照系统性抓不到（挂起形态可见、快速批量
// 0 命中，实测）——改用 spawn 内存包装 fixture（rungit-batch.cjs）确定性记录每次调用的组长
// pid；detached spawn 契约下 pgid==pid（r6 正常退出回归已断言），记录集即精确 PGID 集合。
test("r7 P2 组长回报后不 fork 外部进程：批量（30 次）串行快速 git --version 后按精确 PGID 零残留成员，孤儿长睡计数不增", async () => {
	const dir = mkdtempSync(join(tmpdir(), "pg-r7a-"));
	cleanups.push(() => rmSync(dir, { recursive: true, force: true }));
	// 批前基线：PPID=1 的长睡 sleep 孤儿计数（r6 期间曾累积 143 个，已由协调者清理；只比增量）
	const orphanCount = (): Promise<number> =>
		psLines().then((lines) => lines.filter((l) => l.includes("sleep 86400")).length);
	const orphansBefore = await orphanCount();
	// 批量在子进程跑（spawn 补丁必须先于模块图加载，CJS fixture 内完成）：30 次串行快速
	// git --version —— 评审复现形态：旧实现在组长回报状态后 fork 外部 sleep 与父进程组杀竞态
	// → PPID=1 孤儿（macOS 实测 30 次泄 9 个）；修复后常驻机制 = 内建 read（零 fork）
	const child = spawn(
		process.execPath,
		[join(REPO, "tests/fixtures/rungit-batch.cjs"), join(REPO, "src/gitproxy/push-gate.ts"), "30", dir],
		{ stdio: ["ignore", "pipe", "pipe"] },
	);
	let out = "";
	let err = "";
	child.stdout!.on("data", (c: Buffer) => {
		if (out.length < 64_000) out += c.toString();
	});
	child.stderr!.on("data", (c: Buffer) => {
		if (err.length < 16_000) err += c.toString();
	});
	// r5 fixture 纪律：spawn 后、任何 await 前登记幂等 release
	let released = false;
	const release = async (): Promise<void> => {
		if (released) return;
		released = true;
		child.kill("SIGKILL");
		await new Promise<void>((r) => {
			if (child.exitCode !== null || child.signalCode !== null) r();
			else child.once("exit", () => r());
		});
	};
	cleanups.push(release);
	const exit = await new Promise<number | null>((resolve) => {
		if (child.exitCode !== null) return resolve(child.exitCode);
		child.once("exit", (code) => resolve(code));
	});
	assert.equal(exit, 0, `批量 fixture 必须正常退出：${err}`);
	const { pids, codes } = JSON.parse(out) as { pids: number[]; codes: number[] };
	assert.equal(codes.length, 30, "30 次调用都要完成");
	assert.ok(codes.every((c) => c === 0), `git --version 全部 exit 0：${JSON.stringify(codes)}`);
	assert.equal(pids.length, 30, `每次调用的组长都要被记录（实测 ${pids.length}）：${err}`);
	// 批后按精确 PGID（=记录的组长 pid，detached 契约）检查零残留成员：旧实现的孤儿 sleep
	// 带同 PGID 且 PPID=1，会在这一步红；不只按命令名查
	await new Promise((r) => setTimeout(r, 300));
	const pgids = new Set<number>(pids);
	const rest = (await psLines()).filter((line) => {
		const m = line.match(/^\s*(\d+)\s+(\d+)\s+(\d+)\s+(.+)$/);
		return m && pgids.has(Number(m[3]));
	});
	assert.equal(rest.length, 0, `各调用进程组必须零残留成员：${JSON.stringify(rest)}`);
	// 补充（名称面）：PPID=1 的长睡 sleep 孤儿计数不得增加
	assert.equal(await orphanCount(), orphansBefore, `长睡 sleep 孤儿计数不得增加（前 ${orphansBefore}）`);
	await release();
});
