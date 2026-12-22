/**
 * 一条命令起 TNA 演示环境：mock 模型 → 模型网关 → 网关 → TNA。不需要 Docker、网络与任何凭据。
 *
 * 接真实模型：PERIMETER_DEMO_REAL=1，给 PERIMETER_MODEL 与用于独立验证的另一个模型 PERIMETER_VERIFIER_MODEL，再二选一：
 * - TNA_DEMO_UPSTREAM_URL、TNA_DEMO_UPSTREAM_KEY：任一 OpenAI 兼容端点（到 /v1 为止），模型网关在本进程里起；
 * - PERIMETER_MODEL_GATEWAY_URL、PERIMETER_MODEL_PROXY_TOKEN：已有的模型网关。
 * agent 会在本机直接执行命令，没有隔离：请在一次性的机器或容器里跑。
 * PORT 指定 TNA 端口（默认 8788），PERIMETER_TOKEN 指定访问令牌。
 */
import { randomBytes } from "node:crypto";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { LocalBackend } from "../src/gateway/execution-backend.ts";
import { Gateway } from "../src/gateway/server.ts";
import { ModelGateway } from "../src/modelgw/server.ts";
import { startTna, type TnaRuntime } from "../src/tna/main.ts";
import { loadServerConfig } from "../src/tna/server-config.ts";
import { apiClient, BUG, OWNER, REQUIREMENT, ROOT, seedMemories, seedRepos, type Stack, startStack, tnaConfig } from "./tna-scenario.ts";

const real = process.env.PERIMETER_DEMO_REAL === "1";
const need = (name: string): string => {
	const value = process.env[name];
	if (!value) throw new Error(`接真实模型时必须设置 ${name}`);
	return value;
};

/** 每百万 token 的美元价：输入,输出,缓存读。只用于显示与预算，不填按 3,15,0.3 */
const [inputPerMTok, outputPerMTok, cacheReadPerMTok] = (process.env.TNA_DEMO_PRICES ?? "").split(",").map(Number);
const prices = [inputPerMTok, outputPerMTok, cacheReadPerMTok].every((n) => Number.isFinite(n)) ? { inputPerMTok: inputPerMTok!, outputPerMTok: outputPerMTok!, cacheReadPerMTok: cacheReadPerMTok! } : undefined;

const dir = mkdtempSync(join(tmpdir(), "tna-demo-"));
const closers: (() => unknown)[] = [() => rmSync(dir, { recursive: true, force: true })];
let closing: Promise<void> | undefined;
const close = (): Promise<void> => closing ??= (async () => {
	for (let step = closers.pop(); step; step = closers.pop()) {
		try {
			await step();
		} catch (err) {
			console.error("清理失败:", err instanceof Error ? err.message : err);
		}
	}
})();
const exit = (code: number) => {
	setTimeout(() => process.exit(code), 15_000).unref();
	void close().then(() => process.exit(code));
};
process.on("SIGINT", () => exit(0));
process.on("SIGTERM", () => exit(0));

/** 真实模型：不需要 mock 与本地模型网关，网关直接指向给定端点 */
async function startRealStack(): Promise<Stack> {
	const repos = seedRepos(join(dir, "repos"));
	const workspaceRoot = join(dir, "ws");
	const gatewayToken = randomBytes(18).toString("base64url");
	const upstream = process.env.TNA_DEMO_UPSTREAM_URL;
	let modelUrl: string;
	let modelToken: string;
	if (upstream) {
		modelToken = randomBytes(18).toString("base64url");
		const modelGw = new ModelGateway({
			port: 0, host: "127.0.0.1", token: modelToken,
			upstreams: [{ id: "real", baseUrl: upstream.replace(/\/+$/, ""), apiKey: need("TNA_DEMO_UPSTREAM_KEY") }],
			egressAllowlist: [new URL(upstream).hostname],
			// 推理型模型首个 token 可能很慢
			deadlines: { connectMs: 60_000, firstTokenMs: 180_000 },
		});
		closers.push(() => modelGw.close());
		modelUrl = `http://127.0.0.1:${await modelGw.listen()}/v1`;
	} else {
		modelUrl = need("PERIMETER_MODEL_GATEWAY_URL");
		modelToken = need("PERIMETER_MODEL_PROXY_TOKEN");
	}
	const gateway = new Gateway({
		mode: "demo", port: 0, host: "127.0.0.1", token: gatewayToken,
		policyFile: join(ROOT, "config/policy.yaml"), auditFile: join(dir, "audit.jsonl"),
		workspaceRoot, stateRoot: join(dir, "gateway-state"), webRoot: join(ROOT, "web"),
		model: { baseUrl: modelUrl, token: modelToken, model: need("PERIMETER_MODEL") },
		backend: new LocalBackend(), approvalTimeoutMs: 24 * 3600_000, maxSessions: 500,
	});
	const gatewayUrl = `http://127.0.0.1:${await gateway.listen()}`;
	return { dir, repos, workspaceRoot, gatewayUrl, gatewayToken, modelUrl, modelToken, modelLog: "", requests: () => [], sessionCount: () => gateway.sessionCount, close: () => gateway.close() };
}

async function main(): Promise<void> {
	const stack = real ? await startRealStack() : await startStack(dir, { delayMs: Number(process.env.TNA_DEMO_DELAY_MS ?? 3000) });
	closers.push(() => stack.close());

	const token = process.env.PERIMETER_TOKEN ?? randomBytes(12).toString("base64url");
	const { config, env } = tnaConfig(stack, {
		token, port: Number(process.env.PORT ?? 8788),
		...(real ? { real: { executor: need("PERIMETER_MODEL"), verifier: need("PERIMETER_VERIFIER_MODEL"), ...(prices ? { prices } : {}) } } : {}),
	});
	const file = join(dir, "tna.json");
	writeFileSync(file, JSON.stringify(config, null, 2));
	const runtime: TnaRuntime = await startTna(loadServerConfig(file, env));
	closers.push(() => runtime.close());

	// 演示数据全部经公开接口产生，和人操作一样
	const api = apiClient(runtime.url, token);
	await seedMemories(api);
	await api("POST", "/messages", { text: REQUIREMENT, project: "account", kind: "requirement" });
	await api("POST", "/messages", { text: BUG, project: "platform" });

	console.log(`
TNA 演示环境就绪（${real ? "真实模型" : "mock 模型，无需凭据"}）

  打开：     ${runtime.url}/
  访问令牌： ${token}
  你的名字： ${OWNER}

收件箱里有两件事在等你：
  1. 「${REQUIREMENT}」—— 看契约，「旧版活动页」点「不做」，确认。
     子任务并行执行；管理台那个会来问一个决策；帮助中心那个第一次测试不过会自己返工。
     聚合审阅卡出来后，在任务的上下文清单里把「埋点规范 v1」标为过期（或直接纠正成 v2），
     只有用过它的商城子任务会重跑。看完接受。
  2. 「${BUG}」—— 单仓库的小修复。
也可以在底部输入框随便交代一件事（mock 模型只会记一笔变更记录）。

  仓库（验收后多出 tna/<任务号> 分支，不自动合并）：${join(dir, "repos")}
  配置文件：${file}
  Ctrl-C 结束并删除全部临时目录。
`);
}

main().catch((err: unknown) => {
	console.error("演示环境启动失败:", err instanceof Error ? err.message : err);
	exit(1);
});
