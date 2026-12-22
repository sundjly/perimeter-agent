/** HTTP 客户端。写请求带幂等键：同一个意图在结果不明时重试，复用同一个键和同一份请求体。 */
import { tr, ts } from "./i18n.js";

export class ApiError extends Error {
	/** source 是服务端的原文：程序要认内容时看它，message 是给人看的、已经翻译过 */
	constructor(status, code, message, source = message) {
		super(message);
		this.source = source;
		this.name = "ApiError";
		this.status = status;
		this.code = code;
	}
}

/** 这些字段每次点击都不同，不能让它们把一次重试变成新意图 */
const VOLATILE = ["attentionMs", "tookMs"];

export function createApi({ fetch, auth, uuid, onUnauthenticated = () => {} }) {
	const pending = new Map();

	function headers(write) {
		const { token, actor, csrfToken } = auth();
		const h = {};
		if (token) {
			h.authorization = `Bearer ${token}`;
			// 头只能是 Latin-1，中文名要编码
			if (actor) h["x-actor"] = encodeURIComponent(actor);
		} else if (write && csrfToken) h["x-csrf-token"] = csrfToken;
		return h;
	}

	async function send(path, init) {
		let res;
		try {
			res = await fetch(`/api/v1${path}`, { credentials: "same-origin", cache: "no-store", ...init });
		} catch {
			throw new ApiError(0, "network", tr`连不上服务器，请检查网络后重试。`);
		}
		if (res.ok) return res;
		let error;
		try {
			error = (await res.json()).error;
		} catch {
			error = undefined;
		}
		if (res.status === 401) onUnauthenticated();
		// 服务端的错误日志里是同一个编号，报给管理员就能直接定位
		const id = res.status >= 500 ? res.headers?.get("x-request-id") : undefined;
		const source = error?.message;
		throw new ApiError(res.status, String(error?.code ?? "unknown"), `${ts(source) ?? tr`请求失败（${res.status}）`}${id ? tr`（请求编号 ${id}）` : ""}`, source);
	}

	async function body(res, read) {
		try {
			return await read(res);
		} catch {
			throw new ApiError(0, "network", tr`响应不完整，请重试。`);
		}
	}

	return {
		async get(path) {
			return body(await send(path, { headers: headers(false) }), (r) => r.json());
		},
		async text(path) {
			const res = await send(path, { headers: headers(false) });
			return { text: await body(res, (r) => r.text()), truncated: res.headers.get("x-truncated") === "1" };
		},
		async blob(path) {
			return body(await send(path, { headers: headers(false) }), (r) => r.blob());
		},
		/** 要留痕的下载走 POST，和写请求一样带 CSRF 与幂等键 */
		async download(path, payload) {
			return body(await send(path, { method: "POST", headers: { ...headers(true), "idempotency-key": uuid(), "content-type": "application/json" }, body: JSON.stringify(payload) }), (r) => r.blob());
		},
		stream(since, signal) {
			// 首次订阅不带游标：带 0 会让服务端把全部历史补发一遍或要求整体刷新
			return send(since ? `/stream?since=${encodeURIComponent(since)}` : "/stream", { headers: headers(false), signal });
		},
		/** 用企业凭证换会话 cookie。凭证只在这一次请求头里出现，不保存 */
		async login(credential) {
			await send("/session", { method: "POST", headers: { authorization: `Bearer ${credential}` } });
		},
		/** init 透传给 fetch，例如页面卸载时的 keepalive */
		async write(path, payload, method = "POST", init = {}) {
			const stable = payload === undefined ? "" : JSON.stringify(payload, (k, v) => (VOLATILE.includes(k) ? undefined : v));
			const intent = `${method} ${path} ${stable}`;
			let entry = pending.get(intent);
			if (!entry) {
				entry = { key: uuid(), raw: payload === undefined ? undefined : JSON.stringify(payload) };
				pending.set(intent, entry);
			}
			try {
				const res = await send(path, {
					...init,
					method,
					headers: { ...headers(true), "idempotency-key": entry.key, ...(entry.raw === undefined ? {} : { "content-type": "application/json" }) },
					body: entry.raw,
				});
				const out = await body(res, (r) => r.json());
				pending.delete(intent);
				return out;
			} catch (err) {
				// 网络错误和 5xx 不知道服务端做没做，保留键；明确的拒绝就结束这个意图
				if (err.status > 0 && err.status < 500) pending.delete(intent);
				throw err;
			}
		},
	};
}
