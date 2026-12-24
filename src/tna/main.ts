/**
 * TNA 服务端入口：`npm run tna -- <配置文件>`（或环境变量 TNA_CONFIG）。
 * 进程本身不启动网关与模型网关，它们按 docs/tna/README.md 单独部署。
 */
import { mkdirSync } from "node:fs";
import { dirname, join } from "node:path";
import { AuditLog } from "../audit/log.ts";
import { JwtAuthenticator, RemoteJwks } from "../gateway/auth.ts";
import type { RunTool } from "./agents/bridge.ts";
import { AgentExecutor } from "./agents/executor.ts";
import { AgentModelClient } from "./agents/model-client.ts";
import { Boxes } from "./agents/sandbox.ts";
import { type AuthConfig, createDevices, createTnaServer } from "./api/server.ts";
import { TnaDb, TnaError } from "./db.ts";
import { LivePreviews } from "./evidence/live.ts";
import { EvidenceService } from "./evidence/service.ts";
import { Integrations } from "./integrations/service.ts";
import type { TnaApp } from "./orchestrator/app.ts";
import { GitBranchDeliverer } from "./orchestrator/deliverer.ts";
import { OpenAiModelClient } from "./orchestrator/model-client.ts";
import type { Executor } from "./orchestrator/ports.ts";
import { headFile, scanRepo, workFile } from "./orchestrator/repo-scan.ts";
import { createTna } from "./orchestrator/wiring.ts";
import type { WorkspaceGit } from "./orchestrator/workspace-git.ts";
import { PushService } from "./push/service.ts";
import { localVapid } from "./push/webpush.ts";
import { ConfigError, GATEWAY_AGENT, loadServerConfig, type ModelSource, type ServerConfig } from "./server-config.ts";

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
		...(auth.oidc ? {
			sessionMaxMs: auth.oidc.sessionMaxMs!,
			oidc: { ...auth.oidc, issuer: auth.issuer, ...(auth.algorithms ? { algorithms: auth.algorithms } : {}), ...(auth.groupsClaim ? { groupsClaim: auth.groupsClaim } : {}) },
		} : {}),
		...(listen.allowedHosts ? { allowedHosts: listen.allowedHosts } : {}),
	};
}

interface ExecutorPort { port: Executor; git: WorkspaceGit }
/** 网关执行端：独当一面，或作为列表里的一个 agent */
type GatewayPort = Executor & { close(): Promise<void> };

function agentPort(config: ServerConfig, agents: NonNullable<ServerConfig["agents"]>, closers: (() => unknown)[], tools: (runId: string) => RunTool[], boxes: Boxes | undefined, gateway: GatewayPort | undefined): ExecutorPort {
	mkdirSync(dirname(agents.auditFile), { recursive: true });
	const audit = AuditLog.open(agents.auditFile);
	closers.push(() => audit.close());
	const executor = new AgentExecutor({
		agents: agents.list, defaultAgent: agents.default, policy: config.policy, repos: config.repos, audit,
		workspaceRoot: agents.workspaceRoot, approvalTimeoutMs: agents.approvalTimeoutMs, stallTimeoutMs: agents.stallTimeoutMs, web: agents.web,
		tools: (spec) => tools(spec.runId),
		...(agents.stateDir ? { stateDir: agents.stateDir } : {}), ...(boxes ? { boxes } : {}),
		...(gateway ? { remotes: { [GATEWAY_AGENT]: gateway } } : {}),
	});
	closers.push(() => executor.close());
	return { port: executor, git: executor.git };
}

/** 网关的依赖只在用到时加载：本机 agent 模式不需要装它们 */
async function gatewayPort(config: ServerConfig, gateway: NonNullable<ServerConfig["gateway"]>): Promise<{ port: GatewayPort; git: WorkspaceGit }> {
	const [{ GatewayExecutor }, { LocalBackend }] = await Promise.all([import("./orchestrator/gateway-executor.ts"), import("../gateway/execution-backend.ts")]);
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

	// production 下没有某人的网关凭证就没法代他批复；把他列进审批人只会让开跑失败
	const port: GatewayPort = credentials.mode === "demo" ? executor : {
		start: (run, hooks) => executor.start({ ...run, approvers: (run.approvers ?? []).filter((a) => Object.hasOwn(credentials.approvers, a)) }, hooks),
		exec: (ref, command, timeoutMs) => executor.exec(ref, command, timeoutMs),
		diff: (ref) => executor.diff(ref),
		relays: (repo) => executor.relays(repo),
		rebase: (ref, base) => executor.rebase(ref, base),
		release: (ref) => executor.release(ref),
		close: () => executor.close(),
	};
	return { port, git: executor.git };
}

export async function startTna(config: ServerConfig, log: (line: string) => void = (line) => console.error(line)): Promise<TnaRuntime> {
	const db = new TnaDb(config.db);
	const closers: (() => unknown)[] = [() => db.close()];
	const close = async () => {
		// 后登记的先关：HTTP → 编排器 → 执行端 → 数据库
		for (let step = closers.pop(); step; step = closers.pop()) await step();
	};
	try {
		const { agents } = config;
		const boxes = agents?.sandbox ? new Boxes(join(agents.stateDir ?? `${agents.workspaceRoot}.tna-state`, "boxes")) : undefined;
		const gateway = config.gateway && await gatewayPort(config, config.gateway);
		if (gateway) closers.push(() => gateway.port.close());
		const { port, git } = agents ? agentPort(config, agents, closers, (runId) => app.agentMemory.tools(runId), boxes, gateway?.port) : gateway!;
		const client = (source: ModelSource) => {
			if (!("agent" in source)) return new OpenAiModelClient(source);
			return new AgentModelClient(agents!.list.find((a) => a.id === source.agent)!, source.model);
		};
		const evidence = new EvidenceService({ workspaceRoot: (agents ?? config.gateway!).workspaceRoot, repos: config.repos, policy: config.policy, relayObjects: (ref) => git.relayObjects(ref), ...(boxes ? { boxes } : {}) });
		const previews = new LivePreviews(evidence, config.previews);
		closers.push(() => previews.close());
		const { drafter, attribution, approvals, verifier } = config.models;
		const catalog = agents && {
			default: agents.default,
			list: [
				...agents.list.map(({ id, name = id, model, planModel, models }) => ({ id, name, ...(model ? { model } : {}), ...(planModel ? { planModel } : {}), ...(models ? { models } : {}) })).map((a, i) => {
					// 改过设置来源或精简启动的 Claude Code 未必读 CLAUDE.md，当作它什么都不自己读
					const { kind, args } = agents.list[i]!;
					return args.some((x) => x === "--bare" || x.startsWith("--setting-sources")) ? a : { ...a, kind };
				}),
				...(config.gateway ? [{ id: GATEWAY_AGENT, name: config.gateway.name, ...(config.gateway.model ? { model: config.gateway.model } : {}), remote: true }] : []),
			],
		};
		const app: TnaApp = createTna({
			db,
			tenants: config.tenants,
			executor: port,
			executorModel: config.executorModel,
			...(catalog ? { agentTools: true, agents: catalog } : {}),
			deliverer: new GitBranchDeliverer(git),
			...(config.practice ? { practice: true } : {}),
			policy: config.policy,
			evidence,
			models: {
				...(drafter ? { drafter: client(drafter) } : {}),
				...(attribution ? { attribution: client(attribution) } : {}),
				...(approvals ? { triage: client(approvals) } : {}),
				verifier: {
					different: verifier.different.map(client),
					...(verifier.same ? { same: client(verifier.same) } : {}),
				},
			},
			...config.scheduler,
			repoSource: (repo) => config.repos[repo]?.source,
			repoCheckout: (repo, sessionRef) => {
				const source = config.repos[repo]?.source;
				if (!source) return undefined;
				const head = (path: string) => headFile(source, path);
				const workspace = evidence.workspacePath(sessionRef);
				return { head, read: workspace ? (path) => workFile(workspace, path) : head };
			},
			// 没配 source 的仓库由网关检出，这边没有可读的副本
			readRepo: (repo) => {
				const source = config.repos[repo]?.source;
				return source ? scanRepo(source) : Promise.reject(new TnaError("unavailable", "这个仓库没有配置本机 source，无法扫描；可以改为上传文档"));
			},
		});
		const integrations = new Integrations(app, {
			config: config.integrations,
			hooks: Object.entries(config.webhooks).map(([name, h]) => ({ name, kind: h.kind ?? "generic", tenantId: h.tenantId, project: h.project })),
		});
		closers.push(() => {
			const stopped = app.stop();
			integrations.stop();
			return stopped;
		});

		const auth = serverAuth(config);
		const devices = createDevices(db, auth);
		const push = new PushService(db, app, config.push ?? (auth.mode === "demo" ? { vapid: localVapid(devices) } : {}), { log, devices });
		closers.push(() => push.close());

		const server = createTnaServer({
			app, db,
			auth, devices,
			tenants: config.tenants,
			...(config.practice ? { practice: true } : {}),
			webRoot: join(import.meta.dirname, "../../web/tna"),
			hooks: config.webhooks,
			schedules: config.schedules,
			integrations,
			allowedOrigins: config.listen.allowedOrigins,
			enterprise: config.enterprise,
			log,
			review: { workspace: (ctx, id) => app.workspace(ctx, id), workspacePath: (ref) => evidence.workspacePath(ref), previews, push },
		});
		await app.start();
		integrations.start();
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
function gatewayNotice(config: ServerConfig, gateway: NonNullable<ServerConfig["gateway"]>): string {
	return [
		"请确认网关按下面设置启动（TNA 读不到网关的设置，无法代为检查）：",
		`  PERIMETER_WORKSPACES=${gateway.workspaceRoot}`,
		`  PERIMETER_MODEL=${config.agents ? gateway.model ?? "<网关自己的模型>" : config.executorModel}`,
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
		if (config.gateway) console.error(gatewayNotice(config, config.gateway));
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
