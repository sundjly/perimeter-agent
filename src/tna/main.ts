/**
 * TNA 服务端入口：`npm run tna -- <配置文件>`（或环境变量 TNA_CONFIG）。
 * 进程本身不启动网关与模型网关，它们按 docs/tna/README.md 单独部署。
 */
import { join } from "node:path";
import { JwtAuthenticator, RemoteJwks } from "../gateway/auth.ts";
import { LocalBackend } from "../gateway/execution-backend.ts";
import { type AuthConfig, createTnaServer } from "./api/server.ts";
import { TnaDb } from "./db.ts";
import { LivePreviews } from "./evidence/live.ts";
import { EvidenceService } from "./evidence/service.ts";
import { GitBranchDeliverer } from "./orchestrator/deliverer.ts";
import { GatewayExecutor } from "./orchestrator/gateway-executor.ts";
import { OpenAiModelClient } from "./orchestrator/model-client.ts";
import type { Executor } from "./orchestrator/ports.ts";
import { createTna } from "./orchestrator/wiring.ts";
import { PushService } from "./push/service.ts";
import { ConfigError, loadServerConfig, type ServerConfig } from "./server-config.ts";

export interface TnaRuntime {
	url: string;
	port: number;
	close(): Promise<void>;
}

function serverAuth(config: ServerConfig): AuthConfig {
	const { auth, listen } = config;
	if (auth.mode === "demo") return { mode: "demo", token: auth.token, tenantId: auth.tenantId };
	return {
		mode: "production",
		authenticator: new JwtAuthenticator({
			issuer: auth.issuer, audience: auth.audience, jwks: new RemoteJwks({ url: auth.jwksUrl }),
			...(auth.algorithms ? { algorithms: auth.algorithms } : {}), ...(auth.groupsClaim ? { groupsClaim: auth.groupsClaim } : {}),
		}),
		tenantOf: (principal) => [...principal.groups].sort().map((g) => (Object.hasOwn(auth.groupTenants, g) ? auth.groupTenants[g] : undefined)).find((t) => t !== undefined),
		...(listen.allowedHosts ? { allowedHosts: listen.allowedHosts } : {}),
	};
}

export async function startTna(config: ServerConfig, log: (line: string) => void = (line) => console.error(line)): Promise<TnaRuntime> {
	const db = new TnaDb(config.db);
	const closers: (() => unknown)[] = [() => db.close()];
	const close = async () => {
		// 后登记的先关：HTTP → 编排器 → 执行端 → 数据库
		for (let step = closers.pop(); step; step = closers.pop()) await step();
	};
	try {
		const { gateway } = config;
		const { credentials } = gateway;
		const executor = new GatewayExecutor({
			url: gateway.url,
			serviceActor: gateway.serviceActor,
			credentials: (actor) => {
				if (credentials.mode === "demo") return { token: credentials.token, actor: actor ?? gateway.serviceActor };
				if (actor === undefined) return { bearer: credentials.bearer };
				const env = Object.hasOwn(credentials.approvers, actor) ? credentials.approvers[actor] : undefined;
				return env ? { bearer: env } : {};
			},
			backend: new LocalBackend(),
			workspaceRoot: gateway.workspaceRoot,
			repos: config.repos,
			connectTimeoutMs: gateway.connectTimeoutMs,
			stallTimeoutMs: gateway.stallTimeoutMs,
			...(gateway.stateDir ? { stateDir: gateway.stateDir } : {}),
			...(gateway.prices ? { prices: gateway.prices } : {}),
		});
		closers.push(() => executor.close());

		// production 下没有某人的网关凭证就没法代他批复；把他列进审批人只会让开跑失败
		const port: Executor = credentials.mode === "demo" ? executor : {
			start: (run, hooks) => executor.start({ ...run, approvers: (run.approvers ?? []).filter((a) => Object.hasOwn(credentials.approvers, a)) }, hooks),
			exec: (ref, command, timeoutMs) => executor.exec(ref, command, timeoutMs),
			diff: (ref) => executor.diff(ref),
			release: (ref) => executor.release(ref),
		};

		const evidence = new EvidenceService({ workspaceRoot: gateway.workspaceRoot, repos: config.repos, policy: config.policy });
		const previews = new LivePreviews(evidence, config.previews);
		closers.push(() => previews.close());

		const { drafter, attribution, verifier } = config.models;
		const app = createTna({
			db,
			tenants: config.tenants,
			executor: port,
			executorModel: config.executorModel,
			deliverer: new GitBranchDeliverer(executor.git),
			policy: config.policy,
			evidence,
			models: {
				...(drafter ? { drafter: new OpenAiModelClient(drafter) } : {}),
				...(attribution ? { attribution: new OpenAiModelClient(attribution) } : {}),
				verifier: {
					different: new OpenAiModelClient(verifier.different),
					...(verifier.same ? { same: new OpenAiModelClient(verifier.same) } : {}),
				},
			},
			...config.scheduler,
		});
		closers.push(() => app.stop());

		const push = config.push && new PushService(db, app, config.push, { log });
		if (push) closers.push(() => push.close());

		const server = createTnaServer({
			app, db,
			auth: serverAuth(config),
			tenants: config.tenants,
			webRoot: join(import.meta.dirname, "../../web/tna"),
			hooks: config.webhooks,
			schedules: config.schedules,
			allowedOrigins: config.listen.allowedOrigins,
			log,
			review: { workspace: (ctx, id) => app.workspace(ctx, id), workspacePath: (ref) => evidence.workspacePath(ref), previews, ...(push ? { push } : {}) },
		});
		await app.start();
		closers.push(() => server.close());
		await server.listen(config.listen.port, config.listen.host);
		const host = config.listen.host.includes(":") ? `[${config.listen.host}]` : config.listen.host;
		return { url: `http://${host}:${server.port}`, port: server.port, close };
	} catch (err) {
		await close();
		throw err;
	}
}

/** 网关的设置 TNA 读不到，配错了要到运行中途才暴露，启动时直接说清要设什么 */
function gatewayNotice(config: ServerConfig): string {
	return [
		"请确认网关按下面设置启动（TNA 读不到网关的设置，无法代为检查）：",
		`  PERIMETER_WORKSPACES=${config.gateway.workspaceRoot}`,
		`  PERIMETER_MODEL=${config.executorModel}`,
		"  PERIMETER_APPROVAL_TIMEOUT_MS=86400000   不设则 120 秒没人批就按拒绝处理，这一步不执行，跑完会来问你",
		"  PERIMETER_MAX_SESSIONS=500               不设则只有 50 个会话，未结束的任务多了新的运行会失败",
	].join("\n");
}

if (process.argv[1] && import.meta.filename === process.argv[1]) {
	const file = process.argv[2] ?? process.env.TNA_CONFIG;
	if (!file) {
		console.error("用法：npm run tna -- <配置文件.yaml>（或设置 TNA_CONFIG）；示例见 config/tna.example.yaml");
		process.exit(2);
	}
	try {
		const config = loadServerConfig(file);
		const runtime = await startTna(config);
		console.log(`TNA 已启动：${runtime.url}`);
		console.error(gatewayNotice(config));
		let stopping = false;
		const stop = () => {
			if (stopping) return;
			stopping = true;
			// 收尾卡住也要退出；没做完的事重启后会接着做
			setTimeout(() => process.exit(1), 15_000).unref();
			void runtime.close().then(() => process.exit(0), (err: unknown) => {
				console.error("关闭失败:", err instanceof Error ? err.message : err);
				process.exit(1);
			});
		};
		process.on("SIGTERM", stop);
		process.on("SIGINT", stop);
	} catch (err) {
		console.error(err instanceof ConfigError ? err.message : `启动失败：${err instanceof Error ? err.message : String(err)}`);
		process.exit(1);
	}
}
