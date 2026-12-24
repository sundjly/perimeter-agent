/** pi 的登录：哪些服务商有密钥、各自默认用什么模型。不依赖 pi 的包，命令行启动时就要用。 */
import { chmodSync, existsSync, readFileSync, renameSync, writeFileSync } from "node:fs";

/** 本机上跑的模型，不要密钥 */
export const LOCAL_SERVERS: Record<string, { name: string; env?: string; url: string }> = {
	ollama: { name: "Ollama", env: "OLLAMA_HOST", url: "http://127.0.0.1:11434" },
	lmstudio: { name: "LM Studio", url: "http://127.0.0.1:1234" },
};

export function localBase(id: string, env: NodeJS.ProcessEnv = process.env): string {
	const known = LOCAL_SERVERS[id]!;
	const set = known.env ? env[known.env] : undefined;
	if (!set) return `${known.url}/v1`;
	const url = new URL(/^https?:\/\//.test(set) ? set : `http://${set}`);
	// Ollama 自己监听时写的是 0.0.0.0；不写端口就是它的默认端口
	if (url.hostname === "0.0.0.0") url.hostname = "127.0.0.1";
	if (!url.port && !/^https?:\/\//.test(set)) url.port = "11434";
	return `${url.origin}/v1`;
}

export interface Tuning {
	model: string;
	fastModel?: string;
	models?: string[];
	/** 复核用的另一个模型；聚合服务上能选另一家的 */
	verifier?: string;
}

export interface KeyProvider { id: string; name: string; env: string[]; tuning: Tuning }

/** 顺序即优先级：一把密钥能用多家模型的排在前面 */
export const KEY_PROVIDERS: readonly KeyProvider[] = [
	{ id: "openrouter", name: "OpenRouter", env: ["OPENROUTER_API_KEY"], tuning: { model: "anthropic/claude-sonnet-5.6", fastModel: "anthropic/claude-haiku-5.5", models: ["anthropic/claude-opus-5.6", "openai/gpt-6-sol", "google/gemini-3.8-flash", "moonshotai/kimi-k3"], verifier: "openai/gpt-6-sol" } },
	{ id: "anthropic", name: "Anthropic", env: ["ANTHROPIC_API_KEY"], tuning: { model: "claude-sonnet-5-6", fastModel: "claude-haiku-5-5", models: ["claude-opus-5-6"], verifier: "claude-opus-5-6" } },
	{ id: "openai", name: "OpenAI", env: ["OPENAI_API_KEY"], tuning: { model: "gpt-6-sol", fastModel: "gpt-6-luna", models: ["gpt-6-astra"], verifier: "gpt-6-astra" } },
	{ id: "google", name: "Google Gemini", env: ["GEMINI_API_KEY"], tuning: { model: "gemini-3.8-flash", fastModel: "gemini-3.5-flash-lite", models: ["gemini-3.1-pro-preview"], verifier: "gemini-3.1-pro-preview" } },
	{ id: "deepseek", name: "DeepSeek", env: ["DEEPSEEK_API_KEY"], tuning: { model: "deepseek-v4-pro", fastModel: "deepseek-flash", verifier: "deepseek-flash" } },
	{ id: "moonshotai", name: "Moonshot AI", env: ["MOONSHOT_API_KEY"], tuning: { model: "kimi-k3", fastModel: "kimi-k2.7-code-highspeed", models: ["kimi-k2.7-code"], verifier: "kimi-k2.7-code" } },
	{ id: "zai", name: "Z.ai", env: ["ZAI_API_KEY"], tuning: { model: "glm-5.3", fastModel: "glm-5.3-flash", models: ["glm-5.2"], verifier: "glm-5.2" } },
	{ id: "xai", name: "xAI", env: ["XAI_API_KEY"], tuning: { model: "grok-4.7", models: ["grok-4.6"], verifier: "grok-4.6" } },
];

type Saved = Record<string, { type: "api_key"; key: string }>;

export function savedKeys(file: string | undefined): Saved {
	return file && existsSync(file) ? JSON.parse(readFileSync(file, "utf8")) as Saved : {};
}

/** 只有本人读得到；写临时文件再改名 */
export function saveKey(file: string, provider: string, key: string | undefined): void {
	const all = savedKeys(file);
	if (key === undefined) delete all[provider];
	else all[provider] = { type: "api_key", key };
	const temp = `${file}.${process.pid}`;
	writeFileSync(temp, `${JSON.stringify(all, null, 2)}\n`, { mode: 0o600 });
	chmodSync(temp, 0o600);
	renameSync(temp, file);
}

export interface PiAccess {
	/** 从哪来的：环境变量名、tna key、本机服务 */
	source: string;
	provider: string;
	/** 环境里恰好有的密钥，不一定是给 TNA 准备的：不主动花它的钱 */
	ambient: boolean;
	tuning: Tuning;
}

export const qualified = (id: string, t: Tuning): Tuning => ({
	model: `${id}/${t.model}`,
	...(t.fastModel ? { fastModel: `${id}/${t.fastModel}` } : {}),
	...(t.models ? { models: t.models.map((m) => `${id}/${m}`) } : {}),
	...(t.verifier ? { verifier: `${id}/${t.verifier}` } : {}),
});

/** 本机服务上装了哪些模型；没开就是空 */
async function localModels(id: string, env: NodeJS.ProcessEnv): Promise<string[]> {
	try {
		const res = await fetch(`${localBase(id, env)}/models`, { signal: AbortSignal.timeout(800) });
		const body = await res.json() as { data?: { id?: unknown }[] };
		return res.ok ? (body.data ?? []).flatMap((m) => (typeof m.id === "string" && !/embed|rerank/i.test(m.id) ? [m.id] : [])) : [];
	} catch {
		return [];
	}
}

/** 先看存下的与环境变量里的密钥，再看本机有没有模型在跑 */
export async function findPi(file: string | undefined, env: NodeJS.ProcessEnv = process.env): Promise<PiAccess | undefined> {
	const saved = savedKeys(file);
	for (const p of KEY_PROVIDERS) if (saved[p.id]) return { source: "tna key", provider: p.name, ambient: false, tuning: qualified(p.id, p.tuning) };
	for (const p of KEY_PROVIDERS) {
		const name = p.env.find((e) => env[e]);
		if (name) return { source: name, provider: p.name, ambient: true, tuning: qualified(p.id, p.tuning) };
	}
	for (const [id, { name }] of Object.entries(LOCAL_SERVERS)) {
		const list = await localModels(id, env);
		// 名字里写着 code 的优先
		const [first, ...rest] = [...list].sort((a, b) => Number(/cod/i.test(b)) - Number(/cod/i.test(a)));
		if (first) return { source: localBase(id, env), provider: name, ambient: false, tuning: qualified(id, { model: first, ...(rest.length ? { models: rest.slice(0, 8), verifier: rest[0]! } : {}) }) };
	}
	return undefined;
}
