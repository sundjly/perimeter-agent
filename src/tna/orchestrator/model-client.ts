/**
 * 模型网关上的 OpenAI 兼容 chat completions 客户端：起草、归属判断、独立验证用。
 */
import { activeSpan } from "../trace/store.ts";
import type { ModelClient, ModelRequest, PriceTable, Usage } from "./ports.ts";

export interface ModelClientConfig {
	baseUrl: string;
	token: string;
	model: string;
	prices?: PriceTable;
	/** 缺省 true：非流式要等生成完才有响应头，会撞上模型网关的连接时限 */
	stream?: boolean;
	/** 单次请求（含重试等待）的总时限 */
	timeoutMs?: number;
	maxResponseBytes?: number;
}

export class ModelError extends Error {
	readonly code: "timeout" | "aborted" | "http" | "too_large" | "bad_response" | "network";
	/** 回答不能用，但供应商已经计费的用量 */
	readonly usage: Usage | undefined;
	constructor(code: ModelError["code"], message: string, usage?: Usage) {
		super(message);
		this.name = "ModelError";
		this.code = code;
		this.usage = usage;
	}
}

const DEFAULT_TIMEOUT_MS = 120_000;
const DEFAULT_MAX_BYTES = 2 * 1024 * 1024;

export function costOf(prices: PriceTable | undefined, input: number, output: number, cacheRead: number): number {
	if (!prices) return 0;
	return (input * prices.inputPerMTok + output * prices.outputPerMTok + cacheRead * prices.cacheReadPerMTok) / 1_000_000;
}

const count = (v: unknown): number => (typeof v === "number" && Number.isFinite(v) && v > 0 ? v : 0);

/** Retry-After：秒数或 HTTP 日期；看不懂按 1 秒 */
function retryAfterMs(header: string | null): number {
	if (header === null) return 1000;
	const seconds = Number(header);
	if (Number.isFinite(seconds)) return Math.max(0, seconds * 1000);
	const at = Date.parse(header);
	return Number.isFinite(at) ? Math.max(0, at - Date.now()) : 1000;
}

function sleep(ms: number, signal: AbortSignal): Promise<void> {
	return new Promise((resolve, reject) => {
		const onAbort = () => { clearTimeout(timer); reject(signal.reason); };
		const timer = setTimeout(() => { signal.removeEventListener("abort", onAbort); resolve(); }, ms);
		signal.addEventListener("abort", onAbort, { once: true });
	});
}

async function readBounded(response: Response, max: number): Promise<string> {
	if (!response.body) throw new ModelError("bad_response", "模型响应没有正文");
	const decoder = new TextDecoder();
	let size = 0;
	let text = "";
	for await (const chunk of response.body) {
		size += chunk.byteLength;
		if (size > max) throw new ModelError("too_large", "模型响应超过大小上限");
		text += decoder.decode(chunk, { stream: true });
	}
	return text + decoder.decode();
}

/** problem：回答不能用的原因。用量照样带出来 */
interface Completion { text: string; usage: Record<string, unknown> | undefined; problem?: string }
const CUT = "模型输出达到长度上限被截断";

function fromJson(body: string): Completion {
	const data = JSON.parse(body) as { choices?: { message?: { content?: unknown }; finish_reason?: unknown }[]; usage?: Record<string, unknown> } | null;
	const usage = data?.usage;
	if (data?.choices?.[0]?.finish_reason === "length") return { text: "", usage, problem: CUT };
	const content = data?.choices?.[0]?.message?.content;
	if (typeof content !== "string") return { text: "", usage, problem: "模型响应缺少文本内容" };
	return { text: content, usage };
}

function fromSse(body: string): Completion {
	let text = "";
	let done = false;
	let problem: string | undefined;
	let usage: Record<string, unknown> | undefined;
	for (const line of body.split("\n")) {
		if (!line.startsWith("data:")) continue;
		const payload = line.slice(5).trim();
		if (payload === "[DONE]") { done = true; continue; }
		const data = JSON.parse(payload) as { choices?: { delta?: { content?: unknown }; finish_reason?: unknown }[]; usage?: Record<string, unknown> | null; error?: unknown };
		if (data.error) problem ??= "模型流返回错误";
		if (data.choices?.[0]?.finish_reason === "length") problem ??= CUT;
		const delta = data.choices?.[0]?.delta?.content;
		if (typeof delta === "string") text += delta;
		if (data.usage) usage = data.usage;
	}
	// 没有结束标记 = 流被截断，半截答案不能当答案用
	if (!done) problem ??= "模型流提前结束";
	return { text, usage, ...(problem ? { problem } : {}) };
}

export class OpenAiModelClient implements ModelClient {
	readonly id: string;
	#config: ModelClientConfig;
	/** 上限参数各家叫法不同，被 400 拒绝后换另一个并记住 */
	#limitField: "max_tokens" | "max_completion_tokens" = "max_tokens";

	constructor(config: ModelClientConfig) {
		this.#config = config;
		this.id = config.model;
	}

	async complete(request: ModelRequest): Promise<{ text: string; usage: Usage }> {
		const config = this.#config;
		const started = Date.now();
		const timeoutMs = request.timeoutMs ?? config.timeoutMs ?? DEFAULT_TIMEOUT_MS;
		const deadline = AbortSignal.timeout(timeoutMs);
		const signal = request.signal ? AbortSignal.any([request.signal, deadline]) : deadline;
		const stream = config.stream !== false;
		let limitField = this.#limitField;
		const encode = () => JSON.stringify({
			model: config.model,
			messages: [{ role: "system", content: request.system }, { role: "user", content: request.user }],
			...(request.maxTokens ? { [limitField]: request.maxTokens } : {}),
			...(stream ? { stream: true, stream_options: { include_usage: true } } : {}),
		});
		let swapped = false;
		const parent = activeSpan()?.traceparent;
		try {
			for (let attempt = 0; ; attempt++) {
				const response = await fetch(`${config.baseUrl.replace(/\/+$/, "")}/chat/completions`, {
					method: "POST",
					headers: { "content-type": "application/json", authorization: `Bearer ${config.token}`, ...(parent ? { traceparent: parent } : {}) },
					body: encode(),
					redirect: "error",
					signal,
				});
				if (!response.ok) {
					await response.body?.cancel();
					if (response.status === 400 && request.maxTokens && !swapped) {
						swapped = true;
						limitField = limitField === "max_tokens" ? "max_completion_tokens" : "max_tokens";
						attempt--;
						continue;
					}
					const wait = retryAfterMs(response.headers.get("retry-after"));
					// 只在输出开始之前重试一次，且等待不能超过剩余时限
					if (attempt === 0 && (response.status === 429 || response.status === 503) && Date.now() - started + wait < timeoutMs) {
						await sleep(wait, signal);
						continue;
					}
					// 不带响应正文：上游错误页可能回显请求内容
					throw new ModelError("http", `模型网关返回 ${response.status}`);
				}
				this.#limitField = limitField;
				const raw = await readBounded(response, config.maxResponseBytes ?? DEFAULT_MAX_BYTES);
				// 有的上游不支持流式，照样回一整个 JSON
				const completion = stream && !raw.trimStart().startsWith("{") ? fromSse(raw) : fromJson(raw);
				const usage = this.#usage(completion.usage, Date.now() - started);
				if (completion.problem) throw new ModelError("bad_response", completion.problem, usage);
				return { text: completion.text, usage };
			}
		} catch (err) {
			if (err instanceof ModelError) throw err;
			if (request.signal?.aborted) throw new ModelError("aborted", "模型请求已取消");
			if (deadline.aborted) throw new ModelError("timeout", "模型请求超时");
			if (err instanceof SyntaxError) throw new ModelError("bad_response", "模型响应不是合法 JSON");
			throw new ModelError("network", "模型网关请求失败");
		}
	}

	#usage(raw: Record<string, unknown> | undefined, activeMs: number): Usage {
		const details = raw?.prompt_tokens_details as { cached_tokens?: unknown } | undefined;
		const cacheReadTokens = count(details?.cached_tokens);
		const inputTokens = Math.max(0, count(raw?.prompt_tokens) - cacheReadTokens);
		const outputTokens = count(raw?.completion_tokens);
		return { inputTokens, outputTokens, cacheReadTokens, costUsd: costOf(this.#config.prices, inputTokens, outputTokens, cacheReadTokens), activeMs };
	}
}

/** 允许整段 JSON 外面套一层代码围栏，除此之外必须是严格的 JSON 对象 */
export function parseJsonObject(text: string): Record<string, unknown> | undefined {
	const trimmed = text.trim();
	const fenced = /^```(?:json)?[ \t]*\r?\n([\s\S]*?)\r?\n```$/.exec(trimmed);
	try {
		const value: unknown = JSON.parse(fenced ? fenced[1]! : trimmed);
		return value !== null && typeof value === "object" && !Array.isArray(value) ? value as Record<string, unknown> : undefined;
	} catch {
		return undefined;
	}
}
