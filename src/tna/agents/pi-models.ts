/**
 * pi 用哪个模型、凭什么登录。只在 pi 的宿主进程里加载：它会拉起各家模型的目录与 SDK。
 * 模型写成「服务商/模型」，如 openrouter/anthropic/claude-sonnet-5.6、ollama/qwen3-coder。
 */
import { existsSync, readFileSync } from "node:fs";
import { homedir } from "node:os";
import { join } from "node:path";
import { createModels, createProvider } from "@earendil-works/pi-ai/models";
import { openAICompletionsApi } from "@earendil-works/pi-ai/api/openai-completions.lazy";
import { builtinProviders } from "@earendil-works/pi-ai/providers/all";
import type { Api, Credential, CredentialStore, Model, Models } from "@earendil-works/pi-ai";
import type { PriceTable } from "../orchestrator/ports.ts";
import { LOCAL_SERVERS, localBase } from "./pi-keys.ts";

export interface PiModelOptions {
	/** 服务商/模型；给了 baseUrl 时就是那个服务上的模型名 */
	model: string;
	/** 任何兼容 OpenAI 的接口：公司内的模型网关、vLLM 之类 */
	baseUrl?: string;
	/** baseUrl 用的密钥在 secrets 里叫什么 */
	keyEnv?: string;
	/** `tna key` 存下的密钥 */
	keyFile?: string;
	/** 配置里写的单价；不给就用目录里的 */
	prices?: PriceTable;
	/** 环境变量里的密钥与服务地址；不走本进程的环境，那是命令读得到的地方 */
	secrets: Record<string, string>;
}

/** 只读：密钥由 `tna key` 写，宿主进程不改它 */
function savedKeys(file: string | undefined): CredentialStore {
	const all = (): Record<string, Credential> => {
		try {
			return file ? JSON.parse(readFileSync(file, "utf8")) as Record<string, Credential> : {};
		} catch (err) {
			if ((err as NodeJS.ErrnoException).code === "ENOENT") return {};
			throw err;
		}
	};
	return {
		read: async (id) => all()[id],
		list: async () => Object.entries(all()).map(([providerId, { type }]) => ({ providerId, type })),
		modify: async (id) => all()[id],
		delete: async () => {},
	};
}

/** 按量计费的服务会按这个数预留余额：照模型上限要，余额不多的账户一次都调不动 */
const MAX_OUTPUT = 32_000;

/** 目录里没有的模型：自己的服务，或者比这一版 TNA 更新的型号。没有报价，费用按 0 记 */
const unlisted = (provider: string, id: string, baseUrl: string): Model<"openai-completions"> => ({
	id, name: id, api: "openai-completions", provider, baseUrl, reasoning: false, input: ["text"],
	cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 }, contextWindow: 128_000, maxTokens: 16_384,
	compat: { supportsDeveloperRole: false, supportsStore: false },
});

function server(models: ReturnType<typeof createModels>, provider: string, id: string, baseUrl: string, key: string | undefined, prices: PriceTable | undefined): Model<Api> {
	const model = priced(unlisted(provider, id, baseUrl), prices);
	models.setProvider(createProvider({
		// 本地服务不看密钥，但客户端不许它是空的
		id: provider, name: provider, baseUrl, auth: { apiKey: { name: provider, resolve: async () => ({ auth: { apiKey: key ?? "none" }, source: "config" }) } },
		models: [model], api: openAICompletionsApi(),
	}));
	return model;
}

const priced = <T extends Model<Api>>(model: T, p: PriceTable | undefined): T => (p ? { ...model, cost: { input: p.inputPerMTok, output: p.outputPerMTok, cacheRead: p.cacheReadPerMTok, cacheWrite: p.inputPerMTok } } : model);

export async function openModel(options: PiModelOptions): Promise<{ models: Models; model: Model<Api> }> {
	const env = options.secrets;
	const models = createModels({
		credentials: savedKeys(options.keyFile),
		authContext: { env: async (name) => env[name], fileExists: async (path) => existsSync(path.startsWith("~/") ? join(homedir(), path.slice(2)) : path) },
	});
	if (options.baseUrl) {
		const key = options.keyEnv ? env[options.keyEnv] : undefined;
		if (options.keyEnv && !key) throw new Error(`环境变量 ${options.keyEnv} 是空的`);
		return { models, model: server(models, "custom", options.model, options.baseUrl, key, options.prices) };
	}
	const at = options.model.indexOf("/");
	const [provider, id] = [options.model.slice(0, at), options.model.slice(at + 1)];
	if (at < 1 || !id) throw new Error(`模型要写成「服务商/模型」，如 openrouter/anthropic/claude-sonnet-5.6：${options.model}`);
	if (Object.hasOwn(LOCAL_SERVERS, provider)) return { models, model: server(models, provider, id, localBase(provider, env), undefined, options.prices) };
	// Bedrock 的 SDK 太大，没有带上
	const found = builtinProviders().find((p) => p.id === provider && p.id !== "amazon-bedrock");
	if (!found) throw new Error(`不认识的模型服务商：${provider}`);
	models.setProvider(found);
	if (!await models.getAuth(provider)) throw new Error(`没有 ${found.name} 的密钥：运行 tna key ${provider}，或设好它的环境变量`);
	const use = (model: Model<Api>) => {
		const capped = { ...priced(model, options.prices), maxTokens: Math.min(model.maxTokens, MAX_OUTPUT) };
		models.setProvider({ ...found, getModels: () => [capped] } as typeof found);
		return { models, model: capped };
	};
	const model = models.getModel(provider, id);
	if (model) return use(model);
	const listed = models.getModels(provider);
	// 比这一版 TNA 新的型号：接口、报价、上下文照同系列最新的一个，否则费用记成 0，任务预算就拦不住它
	const family = (name: string) => name.replace(/\d+(?:[.-]\d+)*/g, "#");
	const kin = listed.filter((m) => family(m.id) === family(id)).sort((a, b) => b.id.localeCompare(a.id, "en", { numeric: true }))[0];
	if (kin) return use({ ...kin, id, name: id });
	const sample = listed[0];
	// 同一服务商只有一种接口时，新型号照着已有的调就行
	if (sample && listed.every((m) => m.api === sample.api && m.baseUrl === sample.baseUrl)) {
		return use({ ...unlisted(provider, id, sample.baseUrl), api: sample.api, ...("compat" in sample ? { compat: sample.compat } : {}) } as Model<Api>);
	}
	throw new Error(`${found.name} 没有这个模型：${id}`);
}
