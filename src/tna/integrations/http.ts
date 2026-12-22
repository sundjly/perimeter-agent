/** 集成用的出站 JSON 请求：不跟随重定向（令牌会被带去别处）、有时限与大小上限，错误里不带响应正文。 */

export class RemoteError extends Error {
	/** 0 = 没拿到响应 */
	readonly status: number;
	/** 对方要求的最早重试时刻 */
	readonly retryAt: number | undefined;
	/** 对方拒绝的原因码，只取短的机器可读串 */
	readonly reason: string | undefined;
	constructor(status: number, message: string, opts: { retryAt?: number | undefined; reason?: string | undefined } = {}) {
		super(message);
		this.name = "RemoteError";
		this.status = status;
		this.retryAt = opts.retryAt;
		this.reason = opts.reason;
	}
}

export interface RemoteResponse<T = any> {
	status: number;
	/** 304 时没有 */
	body: T | undefined;
	etag: string | undefined;
}

export interface RemoteOptions {
	/** 出现在错误信息里的名字，如 GitHub */
	name: string;
	baseUrl: string;
	headers: () => Record<string, string>;
	signal: AbortSignal;
	now: () => number;
	timeoutMs?: number;
	maxBytes?: number;
}

const TIMEOUT_MS = 20_000;
const MAX_BYTES = 8 * 1024 * 1024;

/** 限流：Retry-After 是秒数；GitHub 的 reset 是 epoch 秒，Linear 的是毫秒 */
function retryAt(headers: Headers, now: number): number | undefined {
	const after = Number(headers.get("retry-after"));
	if (headers.has("retry-after") && Number.isFinite(after)) return now + Math.max(1, after) * 1000;
	if (headers.get("x-ratelimit-remaining") === "0") {
		const reset = Number(headers.get("x-ratelimit-reset"));
		if (reset > 0) return Math.max(now + 1000, reset * 1000);
	}
	const requests = Number(headers.get("x-ratelimit-requests-reset"));
	return headers.get("x-ratelimit-requests-remaining") === "0" && requests > 0 ? Math.max(now + 1000, requests) : undefined;
}

async function readCapped(res: Response, max: number): Promise<string> {
	const chunks: Uint8Array[] = [];
	let size = 0;
	for await (const chunk of res.body ?? []) {
		size += chunk.length;
		if (size > max) throw new RangeError("too large");
		chunks.push(chunk);
	}
	return Buffer.concat(chunks).toString("utf8");
}

const REASONS: Record<number, string> = {
	401: "令牌无效或已过期", 403: "令牌没有权限", 404: "找不到，或令牌看不到它", 409: "与现有内容冲突", 410: "已经不存在", 422: "内容不被接受",
};

export class Remote {
	readonly #o: RemoteOptions;

	constructor(options: RemoteOptions) {
		this.#o = options;
	}

	async request<T = any>(method: string, path: string, opts: { body?: unknown; etag?: string | undefined; allow?: number[] } = {}): Promise<RemoteResponse<T>> {
		const { name, baseUrl, now } = this.#o;
		let res: Response;
		let text: string;
		try {
			res = await fetch(`${baseUrl}${path}`, {
				method, redirect: "error",
				headers: {
					"user-agent": "tna", accept: "application/json", ...this.#o.headers(),
					...(opts.body === undefined ? {} : { "content-type": "application/json" }), ...(opts.etag ? { "if-none-match": opts.etag } : {}),
				},
				...(opts.body === undefined ? {} : { body: JSON.stringify(opts.body) }),
				signal: AbortSignal.any([this.#o.signal, AbortSignal.timeout(this.#o.timeoutMs ?? TIMEOUT_MS)]),
			});
			text = await readCapped(res, this.#o.maxBytes ?? MAX_BYTES);
		} catch (err) {
			if (err instanceof RangeError) throw new RemoteError(0, `${name} 的响应过大`);
			// 底层错误可能带着完整 URL；只留类别
			throw new RemoteError(0, err instanceof DOMException && err.name === "TimeoutError" ? `${name} 没有在时限内回应` : `连不上 ${name}`);
		}
		const etag = res.headers.get("etag") ?? undefined;
		if (res.status === 304) return { status: 304, body: undefined, etag: etag ?? opts.etag };
		let body: any;
		try {
			body = text ? JSON.parse(text) : undefined;
		} catch {
			throw new RemoteError(res.status, `${name} 返回的不是 JSON（${res.status}）`);
		}
		if (res.ok || opts.allow?.includes(res.status)) return { status: res.status, body, etag };
		const limited = retryAt(res.headers, now());
		if (limited !== undefined && (res.status === 403 || res.status === 429 || res.status === 400)) throw new RemoteError(429, `${name} 限流，稍后自动再试`, { retryAt: limited });
		const why = REASONS[res.status] ?? (res.status === 429 ? "请求太频繁" : res.status >= 500 ? "对方服务出错" : "请求被拒绝");
		const code = body?.errors?.[0]?.code;
		throw new RemoteError(res.status, `${name}：${why}（${res.status}）`, { ...(res.status === 429 ? { retryAt: now() + 60_000 } : {}), reason: typeof code === "string" ? code.slice(0, 40) : undefined });
	}
}
