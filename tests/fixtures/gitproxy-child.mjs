/**
 * 独立 git 代理子进程 fixture（r4 P1#1 进程级回归专用）。
 *
 * 存在的理由：进程内嵌代理实例无法区分「代理进程崩溃」与「单请求 fail-closed」——
 * 未捕获的 child.stdin EPIPE 会直接终止整个 Node 进程。用独立子进程跑同一
 * GitCredentialProxy，测试才能断言「响应拒绝 + 代理进程仍存活 + 暂存目录清空」。
 *
 * 用法：PROXY_CONFIG=<json> node gitproxy-child.mjs
 * 配置：{ masterKeyHex, upstreamUrl, upstreamToken, protectedGlobs, pushGateTmpDir,
 *        auditFile, snapshot }（snapshot 与进程内测试同一 issuer 快照形状）。
 * 就绪后向 stdout 打一行 JSON { port }。
 */
import { AuditLog } from "../../src/audit/log.ts";
import { GitCredentialProxy } from "../../src/gitproxy/server.ts";

const cfg = JSON.parse(process.env.PROXY_CONFIG);
const proxy = new GitCredentialProxy({
	port: 0,
	host: "127.0.0.1",
	mode: "production",
	masterKey: Buffer.from(cfg.masterKeyHex, "hex"),
	registry: { url: "http://127.0.0.1:1/internal/git/registry", internalToken: "internal-fixture", pollMs: 5_000 },
	registryFetchImpl: async () => new Response(JSON.stringify(cfg.snapshot), { status: 200 }),
	audit: AuditLog.open(cfg.auditFile),
	repos: [{ name: "app.git", upstream: cfg.upstreamUrl, username: "x-access-token", token: cfg.upstreamToken, allowPush: true }],
	protectedGlobs: cfg.protectedGlobs,
	pushGateTmpDir: cfg.pushGateTmpDir,
});
const port = await proxy.listen();
process.stdout.write(`${JSON.stringify({ port })}\n`);
