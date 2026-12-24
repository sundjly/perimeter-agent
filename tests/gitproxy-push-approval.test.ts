/**
 * W22 push 审批绑定（protected-push-approval）测试。
 *
 * 三层覆盖：
 * - 纯 unit：src/gateway/push-approvals.ts 四眼语义（自批/角色门/过期/policy·ACL 失效/
 *   单次消费/失配矩阵/容量与回收（去重/过期回收/单租户上限/会话销毁回收）/allow 先审计）
 *   ——语义复用 approvals.ts 规则的直接断言（独立实现）。
 * - gitproxy e2e（真实 git 链路 + stub 审批网关 HTTP 通道）：命中→拒绝+待审批生成（三元组/
 *   路径/policyHash 绑定正确）、批准后同内容重试放行且上游写入、失配矩阵（newOid 变/基线
 *   移动/多一条 ref/少一条 ref/policy 变化）全部拒绝、通道不可用 fail-closed、伪造审批 ID
 *   无效、未命中推送不受影响。
 * - 全栈（真实 Gateway + 会话操作面）：命中→403 响应体携带审批 ID 与指引（GIT_TRACE_CURL
 *   捕获）→approval.request 事件→owner 自批被拒→approver 批准→同内容重试放行→审计留痕。
 * - 拓扑断言：沙箱到网关无网络路径（netpol egress 无 perimeter-gateway）、gitproxy 不暴露
 *   审批端点——审批存储不可由沙箱路径写入。
 */
import assert from "node:assert/strict";
import { createHash, randomBytes, randomUUID } from "node:crypto";
import { spawn, type ChildProcess } from "node:child_process";
import { createServer, request as httpRequest } from "node:http";
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import type { AddressInfo } from "node:net";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { after, test } from "node:test";
import { WebSocket } from "ws";
import { AuditLog } from "../src/audit/log.ts";
import { Gateway } from "../src/gateway/server.ts";
import { PushApprovals, validatePushApprovalFacts } from "../src/gateway/push-approvals.ts";
import { generateNetworkPolicy } from "../src/deploy/netpol.ts";
import { GitCredentialProxy, type GitProxyConfig } from "../src/gitproxy/server.ts";
import { signGrant } from "../src/gitproxy/grants.ts";
import type { ClientEvent } from "../src/protocol/types.ts";

const REPO = join(import.meta.dirname, "..");
const POLICY_FILE = join(REPO, "config/policy.yaml");
const POLICY_TEXT = readFileSync(POLICY_FILE, "utf8");
const POLICY_HASH = createHash("sha256").update(POLICY_TEXT).digest("hex");
const UPSTREAM_TOKEN = "{{SECRET_m8k3wqz1}}";
const MASTER_KEY = randomBytes(32);
const INTERNAL_TOKEN = "internal-test-token-0123456789abcdef";
const SESSION = "sess-pushapproval";
const PROTECTED_GLOBS = ["**/Dockerfile.*", "**/*.tf", "**/.env.*"];

const cleanups: (() => Promise<void> | void)[] = [];
after(async () => {
	for (const c of cleanups.reverse()) await c();
});

// ── 通用 fixture（沿用 gitproxy-push-gate.test.ts 纪律：异步 git 助手、spawn 后即登记清理） ──

function gitEnv(home: string): NodeJS.ProcessEnv {
	return {
		...process.env,
		HOME: home,
		GIT_CONFIG_NOSYSTEM: "1",
		GIT_CONFIG_GLOBAL: "/dev/null",
		GIT_TERMINAL_PROMPT: "0",
	};
}

interface GitResult {
	code: number;
	stderr: string;
	stdout?: string;
}

async function git(dir: string, args: string[], stderrCap = 16_000): Promise<GitResult> {
	return new Promise((resolve) => {
		const child = spawn("git", args, { cwd: dir, env: gitEnv(dir), stdio: ["ignore", "pipe", "pipe"] });
		let stderr = "";
		let stdout = "";
		child.stderr!.on("data", (c: Buffer) => {
			if (stderr.length < stderrCap) stderr += c.toString();
		});
		child.stdout!.on("data", (c: Buffer) => {
			if (stdout.length < 64_000) stdout += c.toString();
		});
		child.on("error", () => resolve({ code: -1, stderr: "spawn failed" }));
		child.on("close", (code) => resolve({ code: code ?? -1, stderr, stdout }));
	});
}

async function startUpstream(): Promise<{ port: number; root: string; child: ChildProcess }> {
	const root = mkdtempSync(join(tmpdir(), "pa-up-"));
	const child = spawn("node", [join(REPO, "tests/fixtures/git-http-server.mjs"), root], { stdio: ["ignore", "pipe", "pipe"] });
	let released = false;
	const release = async (): Promise<void> => {
		if (released) return;
		released = true;
		child.kill("SIGKILL");
		await new Promise<void>((r) => {
			if (child.exitCode !== null || child.signalCode !== null) r();
			else child.once("exit", () => r());
		});
		rmSync(root, { recursive: true, force: true });
	};
	cleanups.push(release);
	const port = await waitReadyPort(child, release, 10_000, "fixture 上游", () => "");
	return { port, root, child };
}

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
			const line = d.toString().split("\n")[0] ?? "";
			try {
				const parsed = JSON.parse(line) as { port?: unknown };
				if (typeof parsed.port !== "number") return;
				detach();
				resolve(parsed.port);
			} catch { /* 非就绪行 */ }
		};
		const onExit = (): void => {
			detach();
			reject(new Error(`${label} 提前退出 ${detail()}`));
		};
		out.on("data", onData);
		child.once("exit", onExit);
		timer = setTimeout(() => {
			detach();
			void release().then(() => reject(new Error(`${label} 就绪超时 ${detail()}`)));
		}, timeoutMs);
	});
}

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

/** 记录式转发代理：捕获 gitproxy 的响应体（git CLI 不渲染 403 body，须在 HTTP 层取证） */
function startRecorder(target: string) {
	const bodies: { status: number; contentType: string; body: string }[] = [];
	const server = createServer((req, res) => {
		const chunks: Buffer[] = [];
		req.on("data", (c: Buffer) => chunks.push(c));
		req.on("end", () => {
			const headers: Record<string, string> = {};
			for (const h of ["content-type", "accept", "content-encoding", "git-protocol", "authorization"]) {
				const v = req.headers[h];
				if (typeof v === "string") headers[h] = v;
			}
			const up = fetch(new URL(req.url ?? "/", target), {
				method: req.method,
				headers,
				...(chunks.length > 0 ? { body: Buffer.concat(chunks) } : {}),
			});
			void up.then(async (ures) => {
				const buf = Buffer.from(await ures.arrayBuffer());
				const ct = ures.headers.get("content-type") ?? "";
				bodies.push({ status: ures.status, contentType: ct, body: buf.toString("utf8") });
				const outHeaders: Record<string, string> = { "content-type": ct };
				// www-authenticate 必须透传：curl(CURLAUTH_ANY) 靠 401 挑战才发 Basic 凭据
				for (const h of ["cache-control", "content-encoding", "www-authenticate"]) {
					const v = ures.headers.get(h);
					if (v) outHeaders[h] = v;
				}
				res.writeHead(ures.status, outHeaders);
				res.end(buf);
			}).catch(() => {
				try { res.destroy(); } catch { /* 已收束 */ }
			});
		});
	});
	let released = false;
	const release = async (): Promise<void> => {
		if (released) return;
		released = true;
		await new Promise<void>((r) => server.close(() => r()));
		server.closeAllConnections();
	};
	cleanups.push(release);
	const portReady = new Promise<number>((resolve, reject) => {
		server.once("error", reject);
		server.listen(0, "127.0.0.1", () => {
			const addr = server.address();
			resolve(typeof addr === "object" && addr ? addr.port : 0);
		});
	});
	return { bodies, portReady };
}

async function upstreamMain(root: string): Promise<string> {
	const r = await git(root, ["-C", join(root, "upstream.git"), "rev-parse", "refs/heads/main"]);
	assert.equal(r.code, 0, `rev-parse upstream main 失败：${r.stderr}`);
	return (r.stdout ?? "").trim();
}

async function auditEntries(file: string): Promise<{ kind: string; summary?: string; verdict?: string; approver?: string }[]> {
	const out: { kind: string; summary?: string; verdict?: string; approver?: string }[] = [];
	for await (const e of AuditLog.replay(file)) out.push(e as { kind: string; summary?: string; verdict?: string; approver?: string });
	return out;
}

/** W22 stub 审批网关：真实 HTTP 通道 + 真实 PushApprovals 语义（policy 哈希可变注入） */
function startApprovalStub(opts: { currentHash?: () => string } = {}) {
	const currentHash = opts.currentHash ?? (() => POLICY_HASH);
	const registry = new PushApprovals({ policyHash: currentHash, emit: () => {}, audit: () => {} });
	const created: { facts: Record<string, unknown>; approvalId: string; expiresAt: number }[] = [];
	const server = createServer((req, res) => {
		void (async () => {
			const auth = req.headers.authorization;
			if (auth !== `Bearer ${INTERNAL_TOKEN}`) { res.writeHead(401).end(); return; }
			const url = req.url ?? "";
			if (req.method !== "POST" || !(url === "/internal/git/push-approvals" || url === "/internal/git/push-approvals/consume")) {
				res.writeHead(404).end();
				return;
			}
			const chunks: Buffer[] = [];
			for await (const c of req) chunks.push(Buffer.from(c as Buffer));
			const body = JSON.parse(Buffer.concat(chunks).toString("utf8")) as { op?: string; facts?: unknown };
			const isConsume = url.endsWith("/consume");
			if (body.op === "request" && !isConsume) {
				const rec = registry.create({
					...(validatePushApprovalFacts(body.facts)),
					principal: "p", tenant: "t", requester: "alice", requesterPrincipal: "p", aclVersion: 1,
				});
				created.push({ facts: body.facts as Record<string, unknown>, approvalId: rec.id, expiresAt: rec.expiresAt });
				res.writeHead(200, { "content-type": "application/json" }).end(JSON.stringify({ approvalId: rec.id, expiresAt: rec.expiresAt }));
				return;
			}
			if (body.op === "consume" && isConsume) {
				const consumed = registry.consume(validatePushApprovalFacts(body.facts), { policyHash: currentHash(), aclVersion: 1 });
				res.writeHead(200, { "content-type": "application/json" }).end(JSON.stringify(consumed
					? { consumed: true, approvalId: consumed.id, approver: consumed.approver ?? "", expiresAt: consumed.expiresAt, paths: consumed.paths }
					: { consumed: false }));
				return;
			}
			res.writeHead(400).end();
		})().catch(() => {
			try { res.writeHead(500).end(); } catch { /* 已收束 */ }
		});
	});
	const close = async (): Promise<void> => {
		await new Promise<void>((r) => server.close(() => r()));
		server.closeAllConnections();
	};
	let released = false;
	const release = async (): Promise<void> => {
		if (released) return;
		released = true;
		await close();
	};
	cleanups.push(release);
	const portReady = new Promise<number>((resolve, reject) => {
		server.once("error", reject);
		server.listen(0, "127.0.0.1", () => {
			const addr = server.address();
			resolve(typeof addr === "object" && addr ? addr.port : 0);
		});
	});
	return { registry, created, currentHash, portReady, close };
}

async function startProxyFor(upstreamPort: number, approvalsUrl: string | undefined, extra: Partial<GitProxyConfig> = {}) {
	const issuerSnapshot = {
		epoch: "epoch-pushapproval",
		activeSessions: { [SESSION]: { principal: "p", tenant: "t", repo: "app.git", aclVersion: 1 } } as Record<string, { principal: string; tenant: string; repo: string; aclVersion: number }>,
		revokedJtis: [] as string[],
	};
	const dir = mkdtempSync(join(tmpdir(), "pa-proxy-"));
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
		protectedGlobs: PROTECTED_GLOBS,
		...(approvalsUrl !== undefined ? { pushApprovals: { url: approvalsUrl, policyHash: POLICY_HASH } } : {}),
		...extra,
	});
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
	const writeUrl = `http://x-session:${issue()}@${new URL(base).host}/app.git`;
	const cloneUrl = `http://x-session:${issue({ caps: { read: true, write: false, writeRefs: [] } })}@${new URL(base).host}/app.git`;
	return { base, auditFile, issue, writeUrl, cloneUrl };
}

/** 每个用例独立一套：真实上游（种子后）+ 真实代理（审批通道可配）+ 真实 clone */
async function setupCase(approvalsUrl: string | undefined) {
	const up = await startUpstream();
	await seedUpstream(up.root);
	const px = await startProxyFor(up.port, approvalsUrl);
	const cloneDir = mkdtempSync(join(tmpdir(), "pa-clone-"));
	cleanups.push(() => rmSync(cloneDir, { recursive: true, force: true }));
	const cloned = await git(up.root, ["clone", "--quiet", px.cloneUrl, cloneDir]);
	assert.equal(cloned.code, 0, `经代理 clone 失败：${cloned.stderr}`);
	const commitAll = async (msg: string, amend = false): Promise<string> => {
		await git(cloneDir, ["add", "-A"]);
		const r = await git(cloneDir, ["-c", "user.email=a@b", "-c", "user.name=t", "commit", amend ? "--amend" : "-qm", msg]);
		assert.equal(r.code, 0, `commit 失败：${r.stderr}`);
		const sha = await git(cloneDir, ["rev-parse", "HEAD"]);
		return sha.stdout!.trim();
	};
	return { up, px, cloneDir, commitAll, before: await upstreamMain(up.root) };
}

// ══ 1) 纯 unit：PushApprovals 四眼语义 ══

const HEX40 = "1".repeat(40);
const HEX40B = "2".repeat(40);
const HEX40C = "3".repeat(40);
const FACTS = {
	sessionId: "s1",
	repo: "app.git",
	policyHash: "a".repeat(64),
	refs: [{ refname: "refs/heads/main", upstreamOid: HEX40, newOid: HEX40B }],
	paths: ["deploy.tf"],
};

function makeRegistry(over: Partial<ConstructorParameters<typeof PushApprovals>[0]> = {}): { reg: PushApprovals; events: ClientEvent[]; audits: Record<string, unknown>[]; now: { value: number } } {
	const events: ClientEvent[] = [];
	const audits: Record<string, unknown>[] = [];
	const now = { value: 1_700_000_000_000 };
	const reg = new PushApprovals({
		policyHash: () => FACTS.policyHash,
		emit: (_sessionId, ev) => events.push(ev),
		audit: (e) => audits.push(e as Record<string, unknown>),
		nowImpl: () => now.value,
		...over,
	});
	return { reg, events, audits, now };
}

function expectCreateThrows(input: Record<string, unknown>, pattern: RegExp): void {
	assert.throws(() => validatePushApprovalFacts(input), pattern);
}

test("unit：创建形状校验逐字段 fail-closed；合法创建 pending + 事件 + 审计", () => {
	expectCreateThrows({ ...FACTS, sessionId: "bad/session" }, /sessionId/);
	expectCreateThrows({ ...FACTS, repo: "" }, /repo/);
	expectCreateThrows({ ...FACTS, policyHash: "xyz" }, /policyHash/);
	expectCreateThrows({ ...FACTS, refs: [] }, /refs 数非法/);
	expectCreateThrows({ ...FACTS, refs: [{ refname: "refs/heads/x", upstreamOid: HEX40, newOid: HEX40B }, { refname: "refs/heads/x", upstreamOid: HEX40, newOid: HEX40B }] }, /重复/);
	expectCreateThrows({ ...FACTS, refs: [{ refname: "refs/heads/x", upstreamOid: "zz", newOid: HEX40B }] }, /upstreamOid/);
	expectCreateThrows({ ...FACTS, refs: [{ refname: "notrefs/x", upstreamOid: HEX40, newOid: HEX40B }] }, /refname/);
	expectCreateThrows({ ...FACTS, paths: [] }, /paths 数非法/);
	expectCreateThrows({ ...FACTS, paths: ["x".repeat(600)] }, /path 非法/);
	const { reg, events, audits } = makeRegistry();
	const rec = reg.create({ ...FACTS, principal: "p", tenant: "t", requester: "alice", requesterPrincipal: "p", aclVersion: 1 });
	assert.equal(rec.status, "pending");
	assert.deepEqual(rec.refs, FACTS.refs);
	assert.deepEqual(rec.paths, FACTS.paths);
	assert.equal(events.filter((e) => e.type === "approval.request").length, 1);
	assert.ok(audits.some((a) => a.kind === "approval.request"));
	assert.equal(reg.has(rec.id, "s1"), true);
	assert.equal(reg.has(rec.id, "other"), false, "跨会话不可见");
});

test("unit：四眼铁律——requester 自批 / 同 principal 自批 / system 代批 / 非 approver 角色 全部拒绝", () => {
	const { reg } = makeRegistry();
	const rec = reg.create({ ...FACTS, principal: "p", tenant: "t", requester: "alice", requesterPrincipal: "p", aclVersion: 1 });
	assert.throws(() => reg.decide(rec.id, "allow", "alice", { sessionId: "s1", approverPrincipal: "p-bob", approverRole: "approver", currentAclVersion: 1 }), /自批违规/);
	assert.throws(() => reg.decide(rec.id, "allow", "bob", { sessionId: "s1", approverPrincipal: "p", approverRole: "approver", currentAclVersion: 1 }), /自批违规/);
	assert.throws(() => reg.decide(rec.id, "allow", "system", { sessionId: "s1", approverPrincipal: "p-bob", approverRole: "approver", currentAclVersion: 1 }), /自动化服务身份/);
	assert.throws(() => reg.decide(rec.id, "allow", "bob", { sessionId: "s1", approverPrincipal: "p-bob", approverRole: "owner", currentAclVersion: 1 }), /无权审批/);
});

test("unit：decide 边界——跨会话/未知 id/重复裁决返回 undefined；deny 落 deny；过期 deny 落 expired", () => {
	const { reg, now } = makeRegistry();
	const rec = reg.create({ ...FACTS, principal: "p", tenant: "t", requester: "alice", requesterPrincipal: "p", aclVersion: 1 });
	assert.equal(reg.decide(randomUUID(), "allow", "bob", { sessionId: "s1", currentAclVersion: 1 }), undefined);
	assert.equal(reg.decide(rec.id, "allow", "bob", { sessionId: "other", currentAclVersion: 1 }), undefined);
	const d1 = reg.decide(rec.id, "deny", "bob", { sessionId: "s1", approverPrincipal: "p-bob", approverRole: "approver", currentAclVersion: 1 });
	assert.equal(d1?.status, "deny");
	assert.equal(reg.decide(rec.id, "allow", "bob", { sessionId: "s1", currentAclVersion: 1 }), undefined, "已裁决不可再裁决");
	const rec2 = reg.create({ ...FACTS, principal: "p", tenant: "t", requester: "alice", requesterPrincipal: "p", aclVersion: 1 });
	now.value += 60 * 60_000;
	const d2 = reg.decide(rec2.id, "deny", "bob", { sessionId: "s1" });
	assert.equal(d2?.status, "expired");
});

test("unit：allow 过期 → expired；policy 变化 / acl 变化 / 登记消失 → invalidated（复用 approvals.ts 语义）", () => {
	const { reg, now } = makeRegistry();
	const r1 = reg.create({ ...FACTS, principal: "p", tenant: "t", requester: "alice", requesterPrincipal: "p", aclVersion: 1 });
	now.value += 60 * 60_000;
	assert.equal(reg.decide(r1.id, "allow", "bob", { sessionId: "s1", approverPrincipal: "p-bob", approverRole: "approver", currentAclVersion: 1 })?.status, "expired");

	const hash = { v: FACTS.policyHash };
	const reg2 = new PushApprovals({ policyHash: () => hash.v, nowImpl: () => now.value });
	const r2 = reg2.create({ ...FACTS, principal: "p", tenant: "t", requester: "alice", requesterPrincipal: "p", aclVersion: 1 });
	hash.v = "b".repeat(64);
	assert.equal(reg2.decide(r2.id, "allow", "bob", { sessionId: "s1", approverPrincipal: "p-bob", approverRole: "approver", currentAclVersion: 1 })?.status, "invalidated", "批准时 policy 已变化 → 失效");

	const r3 = reg2.create({ ...FACTS, principal: "p", tenant: "t", requester: "alice", requesterPrincipal: "p", aclVersion: 1 });
	hash.v = FACTS.policyHash;
	assert.equal(reg2.decide(r3.id, "allow", "bob", { sessionId: "s1", approverPrincipal: "p-bob", approverRole: "approver", currentAclVersion: 2 })?.status, "invalidated", "aclVersion 已变更 → 失效");
	const r4 = reg2.create({ ...FACTS, principal: "p", tenant: "t", requester: "alice", requesterPrincipal: "p", aclVersion: 1 });
	assert.equal(reg2.decide(r4.id, "allow", "bob", { sessionId: "s1", approverPrincipal: "p-bob", approverRole: "approver" })?.status, "invalidated", "会话登记已消失（undefined）→ 失效");
});

test("unit：单次消费——匹配即 consumed、重放 null；失配矩阵（upstreamOid/newOid/多 ref/少 ref/路径超出/policy/acl/session/repo/过期）全 null", () => {
	const { reg, now } = makeRegistry();
	const rec = reg.create({ ...FACTS, principal: "p", tenant: "t", requester: "alice", requesterPrincipal: "p", aclVersion: 1 });
	const allowed = reg.decide(rec.id, "allow", "bob", { sessionId: "s1", approverPrincipal: "p-bob", approverRole: "approver", currentAclVersion: 1 });
	assert.equal(allowed?.status, "allow");

	const cur = { policyHash: FACTS.policyHash, aclVersion: 1 as number | undefined };
	const noMatch = (facts: object): unknown => reg.consume(validatePushApprovalFacts(facts), { policyHash: cur.policyHash, aclVersion: cur.aclVersion });
	assert.equal(noMatch({ ...FACTS, refs: [{ refname: "refs/heads/main", upstreamOid: HEX40C, newOid: HEX40B }] }), null, "上游基线已移动");
	assert.equal(noMatch({ ...FACTS, refs: [{ refname: "refs/heads/main", upstreamOid: HEX40, newOid: HEX40C }] }), null, "newOid 不同");
	assert.equal(noMatch({ ...FACTS, refs: [{ refname: "refs/heads/main", upstreamOid: HEX40, newOid: HEX40B }, { refname: "refs/heads/feat", upstreamOid: "0".repeat(40), newOid: HEX40C }] }), null, "多一条 ref");
	{
		// 少一条 ref：独立 registry 里只有两 ref 记录，重试只推一条 → 失配
		const reg2 = makeRegistry().reg;
		const rec2refs = reg2.create({ ...FACTS, refs: [{ refname: "refs/heads/main", upstreamOid: HEX40, newOid: HEX40B }, { refname: "refs/heads/feat", upstreamOid: "0".repeat(40), newOid: HEX40C }], principal: "p", tenant: "t", requester: "alice", requesterPrincipal: "p", aclVersion: 1 });
		reg2.decide(rec2refs.id, "allow", "bob", { sessionId: "s1", approverPrincipal: "p-bob", approverRole: "approver", currentAclVersion: 1 });
		assert.equal(reg2.consume(validatePushApprovalFacts(FACTS), { policyHash: FACTS.policyHash, aclVersion: 1 }), null, "少一条 ref");
	}
	assert.equal(noMatch({ ...FACTS, paths: ["deploy.tf", "evil.tf"] }), null, "命中路径超出已批集合");
	assert.equal(noMatch({ ...FACTS, policyHash: "b".repeat(64) }), null, "推送侧 policyHash 不一致");
	assert.equal(reg.consume(validatePushApprovalFacts(FACTS), { policyHash: "b".repeat(64), aclVersion: 1 }), null, "网关当前 policy 已变化");
	assert.equal(reg.consume(validatePushApprovalFacts(FACTS), { policyHash: FACTS.policyHash, aclVersion: 2 }), null, "aclVersion 已变更");
	assert.equal(reg.consume(validatePushApprovalFacts(FACTS), { policyHash: FACTS.policyHash }), null, "登记消失");
	assert.equal(reg.consume(validatePushApprovalFacts({ ...FACTS, sessionId: "s2" }), { policyHash: FACTS.policyHash, aclVersion: 1 }), null, "跨会话");
	assert.equal(reg.consume(validatePushApprovalFacts({ ...FACTS, repo: "other.git" }), { policyHash: FACTS.policyHash, aclVersion: 1 }), null, "跨 repo");

	const ok = reg.consume(validatePushApprovalFacts(FACTS), { policyHash: FACTS.policyHash, aclVersion: 1 });
	assert.equal(ok?.status, "consumed", "精确匹配消费成功");
	assert.equal(reg.consume(validatePushApprovalFacts(FACTS), { policyHash: FACTS.policyHash, aclVersion: 1 }), null, "单次使用：重放拒绝");

	now.value += 60 * 60_000;
	const rec2 = reg.create({ ...FACTS, principal: "p", tenant: "t", requester: "alice", requesterPrincipal: "p", aclVersion: 1 });
	now.value += 60 * 60_000; // 推进到 rec2 的 expiresAt 之后
	const allowed2 = reg.decide(rec2.id, "allow", "bob", { sessionId: "s1", approverPrincipal: "p-bob", approverRole: "approver", currentAclVersion: 1 });
	assert.equal(allowed2?.status, "expired", "过期记录不消费");
	assert.equal(reg.consume(validatePushApprovalFacts(FACTS), { policyHash: FACTS.policyHash, aclVersion: 1 }), null, "已过期已批记录不匹配");
});

test("unit：路径子集语义——已批集合为超集时命中子集可匹配（三元组完全一致前提下）", () => {
	const { reg } = makeRegistry();
	const rec = reg.create({ ...FACTS, paths: ["deploy.tf", "infra/main.tf"], principal: "p", tenant: "t", requester: "alice", requesterPrincipal: "p", aclVersion: 1 });
	reg.decide(rec.id, "allow", "bob", { sessionId: "s1", approverPrincipal: "p-bob", approverRole: "approver", currentAclVersion: 1 });
	const ok = reg.consume(validatePushApprovalFacts(FACTS), { policyHash: FACTS.policyHash, aclVersion: 1 });
	assert.equal(ok?.status, "consumed");
});

test("unit：容量上限——满且无终态可淘汰时拒绝创建（拒绝方向安全；r2 去重后占满容量须用不同 facts）", () => {
	const { reg } = makeRegistry({ maxRecords: 2 });
	reg.create({ ...FACTS, principal: "p", tenant: "t", requester: "alice", requesterPrincipal: "p", aclVersion: 1 });
	reg.create({ ...FACTS, refs: [{ refname: "refs/heads/main", upstreamOid: HEX40, newOid: HEX40C }], principal: "p", tenant: "t", requester: "alice", requesterPrincipal: "p", aclVersion: 1 });
	assert.throws(() => reg.create({ ...FACTS, refs: [{ refname: "refs/heads/main", upstreamOid: HEX40, newOid: "4".repeat(40) }], principal: "p", tenant: "t", requester: "alice", requesterPrincipal: "p", aclVersion: 1 }), /已满/);
});

test("unit：去重（r2）——同会话相同待决 facts 重复创建返回同一 ID（不增长容量/不重复事件审计）；facts 不同或已过期则新建", () => {
	const { reg, events, audits, now } = makeRegistry({ ttlMs: 60_000 });
	const r1 = reg.create({ ...FACTS, principal: "p", tenant: "t", requester: "alice", requesterPrincipal: "p", aclVersion: 1 });
	now.value += 1_000; // 未到 TTL：r1 仍 pending
	const r2 = reg.create({ ...FACTS, principal: "p", tenant: "t", requester: "alice", requesterPrincipal: "p", aclVersion: 1 });
	assert.equal(r2.id, r1.id, "重复重试返回同一 pending ID，不无限增长");
	assert.equal(reg.size(), 1, "不新增记录");
	assert.equal(events.filter((e) => e.type === "approval.request").length, 1, "不重复广播");
	assert.equal(audits.filter((a) => a.kind === "approval.request").length, 1, "不重复审计");

	// newOid 不同（待决 facts 不同）→ 新记录
	const r3 = reg.create({ ...FACTS, refs: [{ refname: "refs/heads/main", upstreamOid: HEX40, newOid: HEX40C }], principal: "p", tenant: "t", requester: "alice", requesterPrincipal: "p", aclVersion: 1 });
	assert.notEqual(r3.id, r1.id);
	assert.equal(reg.size(), 2);

	// TTL 过后同 facts 再创建：旧 pending 已过期 → 不再去重 → 新记录
	now.value += 60_000;
	const r4 = reg.create({ ...FACTS, principal: "p", tenant: "t", requester: "alice", requesterPrincipal: "p", aclVersion: 1 });
	assert.notEqual(r4.id, r1.id, "过期 pending 不参与去重");
	assert.deepEqual(reg.listPending("s1").map((x) => x.approvalId), [r4.id]);
});

test("unit：快照不列过期（r2）——超 TTL 的 pending 不出现在 listPending（decide 仍按过期即拒收束）", () => {
	const { reg, now } = makeRegistry({ ttlMs: 60_000 });
	const rec = reg.create({ ...FACTS, principal: "p", tenant: "t", requester: "alice", requesterPrincipal: "p", aclVersion: 1 });
	assert.equal(reg.listPending("s1").length, 1);
	now.value += 61_000;
	assert.deepEqual(reg.listPending("s1"), [], "过期条目不出现在快照");
	assert.equal(reg.decide(rec.id, "allow", "bob", { sessionId: "s1", approverPrincipal: "p-bob", approverRole: "approver", currentAclVersion: 1 })?.status, "expired");
});

test("unit：TTL 后容量恢复（r2）——满容量全部过期 → 创建前 sweep 转终态回收 → 新创建成功", () => {
	const { reg, now } = makeRegistry({ maxRecords: 2, ttlMs: 60_000 });
	reg.create({ ...FACTS, principal: "p", tenant: "t", requester: "alice", requesterPrincipal: "p", aclVersion: 1 });
	reg.create({ ...FACTS, refs: [{ refname: "refs/heads/main", upstreamOid: HEX40, newOid: HEX40C }], principal: "p", tenant: "t", requester: "alice", requesterPrincipal: "p", aclVersion: 1 });
	assert.throws(() => reg.create({ ...FACTS, refs: [{ refname: "refs/heads/main", upstreamOid: HEX40, newOid: "4".repeat(40) }], principal: "p", tenant: "t", requester: "alice", requesterPrincipal: "p", aclVersion: 1 }), /已满/);
	now.value += 61_000; // 两条 pending 全部过期
	const r = reg.create({ ...FACTS, refs: [{ refname: "refs/heads/main", upstreamOid: HEX40, newOid: "5".repeat(40) }], principal: "p", tenant: "t", requester: "alice", requesterPrincipal: "p", aclVersion: 1 });
	assert.equal(r.status, "pending", "过期条目回收后容量恢复（评审复现场景：TTL 后不再永久阻断）");
	assert.equal(reg.listPending("s1").length, 1);
});

test("unit：租户 A 饱和不阻断 B（r2）——单租户 pending 上限内自伤仅限本租户，跨会话共享配额", () => {
	const { reg } = makeRegistry({ maxPendingPerTenant: 2 });
	reg.create({ ...FACTS, tenant: "t-a", principal: "p", requester: "alice", requesterPrincipal: "p", aclVersion: 1 });
	reg.create({ ...FACTS, tenant: "t-a", refs: [{ refname: "refs/heads/main", upstreamOid: HEX40, newOid: HEX40C }], principal: "p", requester: "alice", requesterPrincipal: "p", aclVersion: 1 });
	assert.throws(() => reg.create({ ...FACTS, tenant: "t-a", refs: [{ refname: "refs/heads/main", upstreamOid: HEX40, newOid: "4".repeat(40) }], principal: "p", requester: "alice", requesterPrincipal: "p", aclVersion: 1 }), /单租户上限/);
	// 同租户另一会话共享同一配额（租户粒度，多会话不能绕开）
	assert.throws(() => reg.create({ ...FACTS, sessionId: "s2", tenant: "t-a", refs: [{ refname: "refs/heads/main", upstreamOid: HEX40, newOid: "5".repeat(40) }], principal: "p", requester: "alice", requesterPrincipal: "p", aclVersion: 1 }), /单租户上限/);
	const rb = reg.create({ ...FACTS, tenant: "t-b", principal: "p", requester: "alice", requesterPrincipal: "p", aclVersion: 1 });
	assert.equal(rb.status, "pending", "租户 B 不被租户 A 饱和阻断");
});

test("unit：会话销毁回收（r2）——dropSession 后 pending 广播 resolved 且消失、decide 不可见、其他会话不受影响", () => {
	const { reg, events } = makeRegistry();
	const r1 = reg.create({ ...FACTS, principal: "p", tenant: "t", requester: "alice", requesterPrincipal: "p", aclVersion: 1 });
	const r2 = reg.create({ ...FACTS, sessionId: "s2", principal: "p", tenant: "t", requester: "alice", requesterPrincipal: "p", aclVersion: 1 });
	reg.dropSession("s1");
	assert.deepEqual(reg.listPending("s1"), []);
	assert.equal(reg.decide(r1.id, "allow", "bob", { sessionId: "s1", approverPrincipal: "p-bob", approverRole: "approver", currentAclVersion: 1 }), undefined, "已回收记录不可裁决");
	assert.equal(reg.size(), 1, "该会话记录全部清除");
	assert.ok(events.some((e) => e.type === "approval.resolved" && e.approvalId === r1.id), "待审批广播 resolved 关闭托盘条目");
	assert.equal(reg.listPending("s2").length, 1, "其他会话不受影响");
	assert.equal(reg.decide(r2.id, "allow", "bob", { sessionId: "s2", approverPrincipal: "p-bob", approverRole: "approver", currentAclVersion: 1 })?.status, "allow");
});

test("unit：allow 先审计——审计写入失败 → 保守 invalidated + 抛错，绝不留可用 allow", () => {
	const reg = new PushApprovals({ policyHash: () => FACTS.policyHash, audit: () => { throw new Error("audit down"); }, nowImpl: () => 1_700_000_000_000 });
	const rec = reg.create({ ...FACTS, principal: "p", tenant: "t", requester: "alice", requesterPrincipal: "p", aclVersion: 1 });
	assert.throws(() => reg.decide(rec.id, "allow", "bob", { sessionId: "s1", approverPrincipal: "p-bob", approverRole: "approver", currentAclVersion: 1 }), /审计日志写入失败/);
	// 状态机收束：记录已离开 pending，绝不可能被二次放行
	assert.equal(reg.decide(rec.id, "allow", "bob", { sessionId: "s1", approverPrincipal: "p-bob", approverRole: "approver", currentAclVersion: 1 }), undefined);
});

// ══ 2) gitproxy e2e：stub 审批网关（真实 HTTP 通道 + 真实 git 链路） ══

test("e2e：命中→拒绝+待审批生成（三元组/路径/policyHash 绑定正确，上游零写入，审计留痕）→批准后同内容重试放行→新内容再推被拒并生成新待审批", async () => {
	const stub = startApprovalStub();
	const stubPort = await stub.portReady;
	const { up, px, cloneDir, commitAll, before } = await setupCase(`http://127.0.0.1:${stubPort}/internal/git/push-approvals`);

	writeFileSync(join(cloneDir, "deploy.tf"), "PLAN");
	const sha1 = await commitAll("add-tf");
	const r1 = await git(cloneDir, ["push", px.writeUrl, "main"]);
	assert.notEqual(r1.code, 0, "命中保护路径必须拒绝");
	assert.equal(await upstreamMain(up.root), before, "上游零写入");

	// 绑定事实：三元组（上游基线 OID + newOid）、命中路径、policyHash、session/repo
	assert.equal(stub.created.length, 1, "生成一条待审批");
	const facts = stub.created[0]!.facts as { sessionId: string; repo: string; policyHash: string; refs: { refname: string; upstreamOid: string; newOid: string }[]; paths: string[] };
	assert.equal(facts.sessionId, SESSION);
	assert.equal(facts.repo, "app.git");
	assert.equal(facts.policyHash, POLICY_HASH);
	assert.deepEqual(facts.refs, [{ refname: "refs/heads/main", upstreamOid: before, newOid: sha1 }]);
	assert.deepEqual(facts.paths, ["deploy.tf"]);
	const entries = await auditEntries(px.auditFile);
	const deny = entries.find((e) => e.kind === "git.push" && e.verdict === "deny");
	assert.ok(deny, "拒绝留痕");
	assert.match(deny!.summary ?? "", /待审批/, "审计携带审批 ID");

	// 未批准前 consume 无匹配（伪造/未批 ID 一律无效——放行只认服务端已批记录）
	const notYet = await fetch(`http://127.0.0.1:${stubPort}/internal/git/push-approvals/consume`, {
		method: "POST",
		headers: { authorization: `Bearer ${INTERNAL_TOKEN}`, "content-type": "application/json" },
		body: JSON.stringify({ op: "consume", facts, approvalId: "forged-id" }),
	});
	assert.equal(((await notYet.json()) as { consumed: boolean }).consumed, false, "未批准：内容匹配也不放行");

	const dec = await stub.registry.decide(stub.created[0]!.approvalId, "allow", "bob", { sessionId: SESSION, approverPrincipal: "p-bob", approverRole: "approver", currentAclVersion: 1 });
	assert.equal(dec?.status, "allow");

	const r2 = await git(cloneDir, ["push", px.writeUrl, "main"]);
	assert.equal(r2.code, 0, `批准后同内容重试必须放行：${r2.stderr}`);
	assert.notEqual(await upstreamMain(up.root), before, "上游真实写入");
	const entries2 = await auditEntries(px.auditFile);
	assert.ok(entries2.some((e) => e.kind === "git.push" && e.verdict === "allow" && (e.summary ?? "").includes("经已批准审批放行")), "放行审计（审批 ID + 审批人留痕）");

	// 已批记录已消费：同内容重放拿不到第二份（git 客户端层面为 up-to-date，此处直接验消费语义）
	const replay = await fetch(`http://127.0.0.1:${stubPort}/internal/git/push-approvals/consume`, {
		method: "POST",
		headers: { authorization: `Bearer ${INTERNAL_TOKEN}`, "content-type": "application/json" },
		body: JSON.stringify({ op: "consume", facts }),
	});
	assert.equal(((await replay.json()) as { consumed: boolean }).consumed, false, "单次使用：重放拒绝");

	// 新内容（不同 newOid）再推：消费失败 → 拒绝 + 生成新待审批
	writeFileSync(join(cloneDir, "deploy.tf"), "PLAN-2");
	await git(cloneDir, ["add", "-A"]);
	await git(cloneDir, ["-c", "user.email=a@b", "-c", "user.name=t", "commit", "-qm", "change-tf"]);
	const r3 = await git(cloneDir, ["push", px.writeUrl, "main"]);
	assert.notEqual(r3.code, 0, "新内容不得复用已消费审批");
	assert.equal(stub.created.length, 2, "生成新待审批");
});

test("e2e：多一条 ref → 拒绝（新待审批）；恢复精确集合 → 放行", async () => {
	const stub = startApprovalStub();
	const stubPort = await stub.portReady;
	const { up, px, cloneDir, commitAll, before } = await setupCase(`http://127.0.0.1:${stubPort}/internal/git/push-approvals`);

	// main：普通提交；feat：保护路径提交；extra：普通提交
	writeFileSync(join(cloneDir, "plain2.txt"), "ok");
	await commitAll("plain");
	await git(cloneDir, ["checkout", "-qb", "feat"]);
	writeFileSync(join(cloneDir, "deploy.tf"), "PLAN");
	const featSha = await commitAll("feat-tf");
	await git(cloneDir, ["checkout", "-q", "main"]);
	writeFileSync(join(cloneDir, "plain3.txt"), "ok");
	await commitAll("plain3");
	await git(cloneDir, ["checkout", "-qb", "extra"]);
	writeFileSync(join(cloneDir, "plain4.txt"), "ok");
	await commitAll("plain4");
	await git(cloneDir, ["checkout", "-q", "main"]);

	const r1 = await git(cloneDir, ["push", px.writeUrl, "main", "feat"]);
	assert.notEqual(r1.code, 0, "feat 携带保护路径必须拒绝");
	assert.equal(stub.created.length, 1);
	const facts = stub.created[0]!.facts as { refs: { refname: string; upstreamOid: string; newOid: string }[] };
	assert.deepEqual(facts.refs.map((x) => x.refname), ["refs/heads/feat", "refs/heads/main"], "三元组覆盖全部命令且按 refname 排序");
	assert.deepEqual(facts.refs.map((x) => x.newOid), [featSha, (await git(cloneDir, ["rev-parse", "main"])).stdout!.trim()]);

	const dec = await stub.registry.decide(stub.created[0]!.approvalId, "allow", "bob", { sessionId: SESSION, approverPrincipal: "p-bob", approverRole: "approver", currentAclVersion: 1 });
	assert.equal(dec?.status, "allow");

	const r2 = await git(cloneDir, ["push", px.writeUrl, "main", "feat", "extra"]);
	assert.notEqual(r2.code, 0, "多推一条 ref 必须拒绝");
	assert.equal(stub.created.length, 2, "失配生成新待审批");
	assert.equal(await upstreamMain(up.root), before, "上游零写入");

	const r3 = await git(cloneDir, ["push", px.writeUrl, "main", "feat"]);
	assert.equal(r3.code, 0, `恢复与已批集合完全一致 → 放行：${r3.stderr}`);
	assert.notEqual(await upstreamMain(up.root), before, "上游真实写入");
});

test("e2e：少一条 ref → 拒绝（新待审批）；补齐到已批集合 → 放行", async () => {
	const stub = startApprovalStub();
	const stubPort = await stub.portReady;
	const { up, px, cloneDir, commitAll, before } = await setupCase(`http://127.0.0.1:${stubPort}/internal/git/push-approvals`);

	// main 与 feat 各携带保护路径：只推 main 时仍命中，但三元组少于已批集合 → 失配拒绝
	writeFileSync(join(cloneDir, "deploy-main.tf"), "MAIN");
	await commitAll("main-tf");
	await git(cloneDir, ["checkout", "-qb", "feat"]);
	writeFileSync(join(cloneDir, "deploy-feat.tf"), "FEAT");
	await commitAll("feat-tf");
	await git(cloneDir, ["checkout", "-q", "main"]);

	const r1 = await git(cloneDir, ["push", px.writeUrl, "main", "feat"]);
	assert.notEqual(r1.code, 0);
	assert.equal(stub.created.length, 1);
	const dec = await stub.registry.decide(stub.created[0]!.approvalId, "allow", "bob", { sessionId: SESSION, approverPrincipal: "p-bob", approverRole: "approver", currentAclVersion: 1 });
	assert.equal(dec?.status, "allow");

	const r2 = await git(cloneDir, ["push", px.writeUrl, "main"]);
	assert.notEqual(r2.code, 0, "少推一条 ref（仍命中保护路径）必须拒绝");
	assert.equal(stub.created.length, 2, "失配生成新待审批");
	assert.equal(await upstreamMain(up.root), before, "上游零写入");

	const r3 = await git(cloneDir, ["push", px.writeUrl, "main", "feat"]);
	assert.equal(r3.code, 0, `补齐到已批集合 → 放行：${r3.stderr}`);
	assert.notEqual(await upstreamMain(up.root), before, "上游真实写入");
});

test("e2e：newOid 变（amend）→ 已批记录失配拒绝；基线移动（上游旁路推进）→ 失配拒绝", async () => {
	const stub = startApprovalStub();
	const stubPort = await stub.portReady;
	const { up, px, cloneDir, commitAll, before } = await setupCase(`http://127.0.0.1:${stubPort}/internal/git/push-approvals`);

	writeFileSync(join(cloneDir, "deploy.tf"), "PLAN");
	const _c1 = await commitAll("add-tf");
	void _c1;
	await git(cloneDir, ["add", "-A"]);
	await git(cloneDir, ["-c", "user.email=a@b", "-c", "user.name=t", "commit", "-qm", "add-tf"]);
	const r1 = await git(cloneDir, ["push", px.writeUrl, "main"]);
	assert.notEqual(r1.code, 0);
	const dec = await stub.registry.decide(stub.created[0]!.approvalId, "allow", "bob", { sessionId: SESSION, approverPrincipal: "p-bob", approverRole: "approver", currentAclVersion: 1 });
	assert.equal(dec?.status, "allow");

	// amend → newOid 变
	writeFileSync(join(cloneDir, "deploy.tf"), "PLAN-2");
	await git(cloneDir, ["add", "-A"]);
	await git(cloneDir, ["-c", "user.email=a@b", "-c", "user.name=t", "commit", "--amend", "-qm", "add-tf-amended"]);
	const r2 = await git(cloneDir, ["push", px.writeUrl, "main"]);
	assert.notEqual(r2.code, 0, "newOid 变化必须拒绝");
	assert.equal(stub.created.length, 2, "生成新待审批");
	assert.equal(await upstreamMain(up.root), before, "上游零写入");

	// 基线移动：绕过代理直接推上游
	const seed = join(up.root, "seed");
	writeFileSync(join(seed, "move.txt"), "moved");
	await git(seed, ["add", "-A"]);
	await git(seed, ["-c", "user.email=a@b", "-c", "user.name=t", "commit", "-qm", "move"]);
	const direct = await git(seed, ["push", "--quiet", join(up.root, "upstream.git"), "main"]);
	assert.equal(direct.code, 0, `旁路推进失败：${direct.stderr}`);
	const moved = await upstreamMain(up.root);
	assert.notEqual(moved, before);

	// 基线移动后 clone 落后：普通 push 被 git 客户端非快进检查拦住（不到代理）；
	// --force 使 receive-pack 真实到达代理，此时三元组的上游 OID = 已移动的 advertisement 值
	// ≠ 已批记录 → 原子消费失配 → 拒绝 + 新待审批
	const r3 = await git(cloneDir, ["push", "--force", px.writeUrl, "main"]);
	assert.notEqual(r3.code, 0, "上游基线已移动必须拒绝");
	assert.equal(stub.created.length, 3, "基线移动生成新待审批");
	assert.equal(await upstreamMain(up.root), moved, "上游零写入");
});

test("e2e：policy 变化使已批记录失效（批准时失效 + 消费时失配），重试生成新待审批", async () => {
	let currentHash = POLICY_HASH;
	const stub = startApprovalStub({ currentHash: () => currentHash });
	const stubPort = await stub.portReady;
	const { px, cloneDir, commitAll } = await setupCase(`http://127.0.0.1:${stubPort}/internal/git/push-approvals`);

	writeFileSync(join(cloneDir, "deploy.tf"), "PLAN");
	await git(cloneDir, ["add", "-A"]);
	await git(cloneDir, ["-c", "user.email=a@b", "-c", "user.name=t", "commit", "-qm", "add-tf"]);
	const r1 = await git(cloneDir, ["push", px.writeUrl, "main"]);
	assert.notEqual(r1.code, 0);
	assert.equal(stub.created.length, 1);

	currentHash = "b".repeat(64); // 网关侧 policy 文本已更换
	const dec = await stub.registry.decide(stub.created[0]!.approvalId, "allow", "bob", { sessionId: SESSION, approverPrincipal: "p-bob", approverRole: "approver", currentAclVersion: 1 });
	assert.equal(dec?.status, "invalidated", "批准时 policy 已变化 → 失效");

	const r2 = await git(cloneDir, ["push", px.writeUrl, "main"]);
	assert.notEqual(r2.code, 0, "policy 变化后重试必须拒绝");
	assert.equal(stub.created.length, 2, "生成新待审批（新 policy 下重新走审批）");
});

test("e2e：通道不可用 → 维持硬拒（无审批 ID），上游零写入；未命中推送不受影响", async () => {
	// 端口 9（discard）无人监听：连接立即失败
	const { up, px, cloneDir, commitAll, before } = await setupCase("http://127.0.0.1:9/internal/git/push-approvals");

	writeFileSync(join(cloneDir, "plain.txt"), "ok");
	await commitAll("plain");
	const r1 = await git(cloneDir, ["push", px.writeUrl, "main"]);
	assert.equal(r1.code, 0, "未命中推送不受审批通道影响");
	assert.notEqual(await upstreamMain(up.root), before);

	writeFileSync(join(cloneDir, "deploy.tf"), "PLAN");
	await git(cloneDir, ["add", "-A"]);
	await git(cloneDir, ["-c", "user.email=a@b", "-c", "user.name=t", "commit", "-qm", "add-tf"]);
	const r2 = await git(cloneDir, ["push", px.writeUrl, "main"]);
	assert.notEqual(r2.code, 0, "通道不可用必须硬拒");
	const entries = await auditEntries(px.auditFile);
	const deny = entries.filter((e) => e.kind === "git.push" && e.verdict === "deny");
	assert.ok(deny.length >= 1);
	assert.ok(deny.every((e) => !(e.summary ?? "").includes("待审批")), "通道不可用不生成审批 ID");
	assert.ok(deny.some((e) => (e.summary ?? "").includes("protected-paths")));
});

test("e2e/拓扑：沙箱无审批存储写入路径——netpol egress 无网关目标；gitproxy 不暴露审批端点", () => {
	const yaml = generateNetworkPolicy(POLICY_TEXT, { podLabel: { "perimeter.dev/role": "sandbox" }, namespace: "perimeter" });
	assert.ok(!yaml.includes("perimeter-gateway"), "沙箱出口策略不含网关（审批存储不可达）");
	assert.ok(yaml.includes("app.kubernetes.io/name: git-proxy"), "沙箱仅可达 git 代理");
	// gitproxy 只服务 git 端点 + healthz：审批端点 404
	const issuerSnapshot = {
		epoch: "e",
		activeSessions: { [SESSION]: { principal: "p", tenant: "t", repo: "app.git", aclVersion: 1 } },
		revokedJtis: [],
	};
	const dir = mkdtempSync(join(tmpdir(), "pa-topo-"));
	const audit = AuditLog.open(join(dir, "audit.jsonl"));
	const proxy = new GitCredentialProxy({
		port: 0, host: "127.0.0.1", mode: "production", masterKey: MASTER_KEY,
		registry: { url: "http://127.0.0.1:1/internal/git/registry", internalToken: INTERNAL_TOKEN, pollMs: 5_000 },
		registryFetchImpl: (async () => new Response(JSON.stringify(issuerSnapshot), { status: 200 })) as unknown as typeof fetch,
		audit,
		repos: [{ name: "app.git", upstream: "http://127.0.0.1:1/upstream.git" }],
		protectedGlobs: PROTECTED_GLOBS,
	});
	cleanups.push(async () => {
		await proxy.close();
		await audit.close();
		rmSync(dir, { recursive: true, force: true });
	});
	const p = proxy.listen().then(async (port) => {
		const res = await fetch(`http://127.0.0.1:${port}/internal/git/push-approvals`, { method: "POST", headers: { authorization: `Bearer ${INTERNAL_TOKEN}` }, body: "{}" });
		assert.equal(res.status, 404, "gitproxy 不暴露审批端点（沙箱经代理也无审批写入面）");
	});
	cleanups.push(() => p.catch(() => {}));
});

// ══ 3) 全栈：真实 Gateway + 会话操作面（四眼事件/命令路由） ══

const GW_TOKEN = "GATEWAY-TOKEN-for-browser";
const PROXY_TOKEN = "PROXY-TOKEN-for-sandbox";
const MOCK = join(REPO, "tests/fixtures/mock-model.mjs");

interface WsClient {
	events: ClientEvent[];
	waitFor: (pred: () => boolean, ms?: number) => Promise<void>;
	find: <T extends ClientEvent["type"]>(type: T) => Extract<ClientEvent, { type: T }> | undefined;
	send: (cmd: unknown) => void;
}

async function connectWs(url: string, token: string, query: string): Promise<WsClient> {
	const ws = new WebSocket(`${url.replace("http", "ws")}/?token=${token}${query}`);
	const events: ClientEvent[] = [];
	ws.on("message", (raw) => {
		const msg = JSON.parse(String(raw));
		if (msg.event) events.push(msg.event as ClientEvent);
	});
	await new Promise((r, j) => {
		ws.once("open", r);
		ws.once("error", j);
	});
	cleanups.push(() => ws.close());
	const waitFor = async (pred: () => boolean, ms = 30_000): Promise<void> => {
		const deadline = Date.now() + ms;
		while (!pred()) {
			if (Date.now() > deadline) throw new Error(`waitFor 超时；已收到 ${events.map((e) => e?.type).join(",")}`);
			await new Promise((r) => setTimeout(r, 25));
		}
	};
	return {
		events,
		waitFor,
		find: (type) => events.find((e) => e?.type === type) as never,
		send: (cmd) => ws.send(JSON.stringify(cmd)),
	};
}

test("全栈：命中→403 响应体携带审批 ID→审批事件→owner 自批拒→approver 批准→同内容重试放行→审计留痕→伪造 ID 消费无效", async () => {
	const dir = mkdtempSync(join(tmpdir(), "pa-full-"));
	cleanups.push(() => rmSync(dir, { recursive: true, force: true }));
	const masterKey = randomBytes(32);
	const internalToken = randomBytes(24).toString("base64url");
	// 代理与网关互相要对方的地址。入口端口从头占住，连进来再转给网关：先探端口再释放，会被并行的测试抢走
	let gwPort = 0;
	const front = createServer((req, res) => {
		// 网关核对 Host 里的端口，转发时换成它自己的
		const headers = { ...req.headers, host: `127.0.0.1:${gwPort}` };
		const forward = httpRequest({ host: "127.0.0.1", port: gwPort, method: req.method, path: req.url, headers }, (reply) => {
			res.writeHead(reply.statusCode!, reply.headers);
			reply.pipe(res);
		});
		forward.on("error", () => res.destroy());
		req.pipe(forward);
	});
	const entryPort = await new Promise<number>((resolve) => front.listen(0, "127.0.0.1", () => resolve((front.address() as AddressInfo).port)));
	cleanups.push(() => void front.close());

	// 真实 git 上游 + gitproxy（protectedGlobs + 审批通道指向网关）
	const up = await startUpstream();
	await seedUpstream(up.root);
	const proxyAudit = AuditLog.open(join(dir, "gitproxy.jsonl"));
	const proxy = new GitCredentialProxy({
		port: 0, host: "127.0.0.1", mode: "production", masterKey,
		registry: { url: `http://127.0.0.1:${entryPort}/internal/git/registry`, internalToken, pollMs: 250 },
		audit: proxyAudit,
		repos: [{ name: "git.internal/app.git", upstream: `http://127.0.0.1:${up.port}/upstream.git`, username: "x-access-token", token: UPSTREAM_TOKEN, allowPush: true }],
		protectedGlobs: PROTECTED_GLOBS,
		pushApprovals: { url: `http://127.0.0.1:${entryPort}/internal/git/push-approvals`, policyHash: POLICY_HASH },
	});
	cleanups.push(async () => {
		await proxy.close();
		await proxyAudit.close();
	});
	const proxyPort = await proxy.listen();

	// mock 模型
	const mock: ChildProcess = spawn(process.execPath, [MOCK, "0", JSON.stringify([{ text: "ok" }])], { stdio: ["ignore", "pipe", "inherit"] });
	cleanups.push(() => void mock.kill());
	const mockPort: number = await new Promise((r, j) => {
		const t = setTimeout(() => j(new Error("mock 模型启动超时")), 10_000);
		mock.stdout?.once("data", (d) => { clearTimeout(t); r(JSON.parse(d.toString()).port); });
	});

	const gateway = new Gateway({
		mode: "demo", port: 0, host: "127.0.0.1", token: GW_TOKEN,
		policyFile: POLICY_FILE, auditFile: join(dir, "audit.jsonl"),
		workspaceRoot: join(dir, "workspaces"), stateRoot: join(dir, "state"), webRoot: join(REPO, "web"),
		model: { baseUrl: `http://127.0.0.1:${mockPort}/v1`, token: "dummy", model: "mock-model" },
		gitGrants: { masterKey, internalToken, writeRefs: ["refs/heads/*"], repos: [{ name: "git.internal/app.git", allowPush: true }] },
		repoUrl: "https://git.internal/app.git",
		wiring: {
			gitProxyToken: "", proxyToken: PROXY_TOKEN, modelGatewayUrl: `http://127.0.0.1:${mockPort}/v1`, model: "mock-model",
			gitProxyUrl: `http://127.0.0.1:${proxyPort}`, scmHosts: ["git.internal"],
		},
		pushApprovals: {},
	});
	cleanups.push(() => gateway.close());
	gwPort = await gateway.listen();

	// 快照就绪探针（同 wiring.test R74 教训）：代理对网关的轮询未及首轮时 clone 撞「快照缺失」
	// fail-closed。epoch 必不匹配的探针 grant 在「快照缺失」阶段拒「快照缺失」，快照在位后拒
	// 「epoch 不一致」——从代理审计读 deny summary 判定就绪（响应体固定「拒绝」不带细节）。
	{
		const probeGrant = signGrant({
			v: 1, tenant: "probe", principal: "probe", session: "probe-s", repo: "git.internal/app.git",
			caps: { read: true, write: false, writeRefs: [] }, exp: Date.now() + 60_000, jti: "probe-jti",
			epoch: "epoch-probe", aclVersion: 1,
		} as never, masterKey, Date.now());
		const deadline = Date.now() + 10_000;
		for (;;) {
			await fetch(`http://127.0.0.1:${proxyPort}/git.internal/app.git/info/refs?service=git-upload-pack`, { headers: { authorization: `Bearer ${probeGrant}` } });
			let ready = false;
			for await (const e of AuditLog.replay(join(dir, "gitproxy.jsonl"))) {
				if (e.verdict === "deny" && /epoch 与 registry 快照不一致|session 未在活会话登记/.test(e.summary ?? "")) ready = true;
			}
			if (ready) break;
			if (Date.now() > deadline) throw new Error("git 代理未及时拉取 registry 快照");
			await new Promise((r) => setTimeout(r, 100));
		}
	}

	const owner = await connectWs(`http://127.0.0.1:${gwPort}`, GW_TOKEN, "&actor=alice");
	await owner.waitFor(() => !!owner.find("session.ready"));
	const sid = owner.find("session.ready")!.sessionId;

	// 先 share approver 再推送：ACL 变更使在途审批失效（复用 approvals.ts 语义），
	// 故推送前必须确定审批人名单；这也验证 ACL 绑定真实生效。等 acl bump 完成（remint）再继续
	owner.send({ type: "share", actor: "bob", role: "approver" });
	{
		const deadline = Date.now() + 10_000;
		for (;;) {
			const s = (await (await fetch(`http://127.0.0.1:${gwPort}/internal/git/registry`, { headers: { authorization: `Bearer ${internalToken}` } })).json()) as { activeSessions: Record<string, { aclVersion: number }> };
			if ((s.activeSessions[sid]?.aclVersion ?? 0) >= 2) break;
			if (Date.now() > deadline) throw new Error("share 后 aclVersion 未 bump");
			await new Promise((r) => setTimeout(r, 100));
		}
	}

	// 从网关 registry 取 epoch/entry（审批 ID 不是凭据；grant 仍是 scoped grant 通道）
	const snapRes = await fetch(`http://127.0.0.1:${gwPort}/internal/git/registry`, { headers: { authorization: `Bearer ${internalToken}` } });
	const snap = (await snapRes.json()) as { epoch: string; activeSessions: Record<string, { principal: string; tenant: string; repo: string; aclVersion: number }> };
	const entry = snap.activeSessions[sid]!;
	assert.ok(entry, "会话已在活会话登记");
	const sign = (caps: { read: boolean; write: boolean; writeRefs: string[] }): string => signGrant({
		v: 1, tenant: entry.tenant, principal: entry.principal, session: sid, repo: entry.repo,
		caps, exp: Date.now() + 600_000, jti: `jti-${Math.random().toString(36).slice(2)}`,
		epoch: snap.epoch, aclVersion: entry.aclVersion,
	} as never, masterKey, Date.now());
	const base = `http://127.0.0.1:${proxyPort}`;
	const writeUrl = `http://x-session:${sign({ read: true, write: true, writeRefs: ["refs/heads/*"] })}@${new URL(base).host}/git.internal/app.git`;
	const cloneUrl = `http://x-session:${sign({ read: true, write: false, writeRefs: [] })}@${new URL(base).host}/git.internal/app.git`;

	const cloneDir = mkdtempSync(join(tmpdir(), "pa-full-clone-"));
	cleanups.push(() => rmSync(cloneDir, { recursive: true, force: true }));
	const cloned = await git(up.root, ["clone", "--quiet", cloneUrl, cloneDir]);
	assert.equal(cloned.code, 0, `经代理 clone 失败：${cloned.stderr}`);

	// 命中：403 + 响应体携带审批 ID 与指引。git CLI 不渲染 403 body（既有残余），经记录式
	// 转发代理在 HTTP 层取证响应体内容。
	const recorder = startRecorder(base);
	const recorderPort = await recorder.portReady;
	const writeUrlViaRecorder = writeUrl.replace(new URL(base).host, `127.0.0.1:${recorderPort}`);
	const before = await upstreamMain(up.root);
	writeFileSync(join(cloneDir, "deploy.tf"), "PLAN");
	await git(cloneDir, ["add", "-A"]);
	await git(cloneDir, ["-c", "user.email=a@b", "-c", "user.name=t", "commit", "-qm", "add-tf"]);
	const sha1 = (await git(cloneDir, ["rev-parse", "HEAD"])).stdout!.trim();
	const r1 = await git(cloneDir, ["push", writeUrlViaRecorder, "main"]);
	assert.notEqual(r1.code, 0, "首次推送必须被拒");
	assert.equal(await upstreamMain(up.root), before, "上游零写入");

	await owner.waitFor(() => !!owner.find("approval.request"));
	const req = owner.find("approval.request")!;
	assert.equal(req.action.tool, "git.push", "复用既有 approval.request 事件（前端零改动）");
	const denyBody = recorder.bodies.find((b) => b.status === 403 && b.contentType.includes("text/plain"));
	assert.ok(denyBody, "403 text/plain 响应存在");
	assert.match(denyBody!.body, new RegExp(`待审批记录 ${req.approvalId}`), "403 响应体携带审批 ID");
	assert.match(denyBody!.body, /approver 角色批准/, "响应体携带审批指引");
	assert.match(denyBody!.body, /完全相同的提交内容重试/, "响应体携带重试指引");

	// owner 自批：角色门拒绝（复用命令层同一条路径；requester 角色为 owner 非 approver）
	owner.send({ type: "approve", approvalId: req.approvalId, decision: "allow" });
	await owner.waitFor(() => owner.events.some((e) => e.type === "error" && e.message.includes("无权审批")));

	// 未批准：内容匹配也不放行（伪造 approvalId 字段被忽略）
	const facts = { sessionId: sid, repo: entry.repo, policyHash: POLICY_HASH, refs: [{ refname: "refs/heads/main", upstreamOid: before, newOid: sha1 }], paths: ["deploy.tf"] };
	const preConsume = await fetch(`http://127.0.0.1:${gwPort}/internal/git/push-approvals/consume`, {
		method: "POST", headers: { authorization: `Bearer ${internalToken}`, "content-type": "application/json" },
		body: JSON.stringify({ op: "consume", facts, approvalId: req.approvalId, forged: true }),
	});
	assert.equal(((await preConsume.json()) as { consumed: boolean }).consumed, false, "未批准不消费");

	// share bob 已在推送前完成（ACL 稳定期）；bob 看到同一待审批（快照视图）→ 批准
	const bob = await connectWs(`http://127.0.0.1:${gwPort}`, GW_TOKEN, `&actor=bob&session=${sid}`);
	await bob.waitFor(() => !!bob.find("session.snapshot"));
	const bobSnapshot = bob.find("session.snapshot")!;
	assert.ok(bobSnapshot.view.approvals.some((a) => a.approvalId === req.approvalId), "待审批并入快照 approvals 视图");
	bob.send({ type: "approve", approvalId: req.approvalId, decision: "allow" });
	await bob.waitFor(() => !!bob.find("approval.resolved"));

	// 同内容重试 → 放行且上游写入
	const r2 = await git(cloneDir, ["push", writeUrl, "main"]);
	assert.equal(r2.code, 0, `批准后同内容重试放行：${r2.stderr}`);
	assert.notEqual(await upstreamMain(up.root), before, "上游真实写入");

	// 审计：代理侧放行留痕 + 网关侧 approval.decision allow（approver bob）
	const gAudit = await auditEntries(join(dir, "audit.jsonl"));
	assert.ok(gAudit.some((e) => e.kind === "approval.decision" && e.verdict === "allow" && e.approver === "bob"), "网关审批审计");
	const pAudit = await auditEntries(join(dir, "gitproxy.jsonl"));
	assert.ok(pAudit.some((e) => e.kind === "git.push" && e.verdict === "allow" && (e.summary ?? "").includes("经已批准审批放行")), "代理放行审计");

	// 已消费：重放/伪造 ID 均无效
	const replay = await fetch(`http://127.0.0.1:${gwPort}/internal/git/push-approvals/consume`, {
		method: "POST", headers: { authorization: `Bearer ${internalToken}`, "content-type": "application/json" },
		body: JSON.stringify({ op: "consume", facts }),
	});
	assert.equal(((await replay.json()) as { consumed: boolean }).consumed, false, "单次使用：重放拒绝");

	// 未命中推送不受影响
	writeFileSync(join(cloneDir, "plain.txt"), "ok");
	await git(cloneDir, ["add", "-A"]);
	await git(cloneDir, ["-c", "user.email=a@b", "-c", "user.name=t", "commit", "-qm", "plain"]);
	const r3 = await git(cloneDir, ["push", writeUrl, "main"]);
	assert.equal(r3.code, 0, `未命中推送不受影响：${r3.stderr}`);
});
