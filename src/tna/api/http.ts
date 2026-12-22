import type { IncomingMessage, ServerResponse } from "node:http";
import { AuthError } from "../../gateway/auth.ts";
import { TnaError, type TnaErrorCode } from "../db.ts";
import { invalid } from "./schema.ts";

export const MAX_BODY_BYTES = 256 * 1024;
const MAX_JSON_DEPTH = 16;

export class HttpError extends Error {
	readonly status: number;
	readonly code: TnaErrorCode | "unauthenticated";
	readonly headers: Record<string, string>;
	constructor(status: number, code: TnaErrorCode | "unauthenticated", message: string, headers: Record<string, string> = {}) {
		super(message);
		this.status = status;
		this.code = code;
		this.headers = headers;
	}
}

/** 处理器返回它表示自己写响应（下载、SSE、Set-Cookie）；返回普通值则按 200 JSON */
export class Reply {
	readonly send: (res: ServerResponse) => void;
	constructor(send: (res: ServerResponse) => void) {
		this.send = send;
	}
}

export function sendJson(res: ServerResponse, status: number, value: unknown, headers: Record<string, string> = {}): void {
	const body = Buffer.from(JSON.stringify(value));
	res.writeHead(status, { "content-type": "application/json; charset=utf-8", "content-length": body.length, ...headers });
	res.end(body);
}

const STATUS: Record<TnaErrorCode, number> = {
	invalid_input: 400, gate_rejected: 400, forbidden: 403, not_found: 404,
	conflict: 409, invalid_transition: 409, idempotency_mismatch: 409, unavailable: 503,
};
/** 不存在与无权查看必须是同一句话，否则文案本身就在泄露存在性 */
const NOT_FOUND = "对象不存在或无权查看";

export function errorBody(err: unknown): { status: number; code: string; message: string; headers: Record<string, string> } | undefined {
	if (err instanceof HttpError) return { status: err.status, code: err.code, message: err.message, headers: err.headers };
	if (err instanceof TnaError) return { status: STATUS[err.code], code: err.code, message: err.code === "not_found" ? NOT_FOUND : err.message, headers: {} };
	if (err instanceof AuthError) return { status: 401, code: "unauthenticated", message: "登录已失效，请重新登录", headers: {} };
	return undefined;
}

export const notFound = (): TnaError => new TnaError("not_found", NOT_FOUND);

export function readBody(req: IncomingMessage, limit = MAX_BODY_BYTES): Promise<Buffer> {
	// 超限后连接上还有没读完的字节，不能复用
	const tooLarge = () => new HttpError(413, "invalid_input", "请求体过大", { connection: "close" });
	return new Promise((resolve, reject) => {
		if (Number(req.headers["content-length"] ?? 0) > limit) {
			req.resume();
			reject(tooLarge());
			return;
		}
		const chunks: Buffer[] = [];
		let size = 0;
		const onData = (chunk: Buffer) => {
			size += chunk.length;
			if (size <= limit) {
				chunks.push(chunk);
				return;
			}
			req.off("data", onData);
			req.resume();
			reject(tooLarge());
		};
		req.on("data", onData);
		req.on("end", () => resolve(Buffer.concat(chunks)));
		req.on("error", reject);
		req.on("close", () => reject(new HttpError(400, "invalid_input", "请求中断")));
	});
}

export function requireJsonType(req: IncomingMessage): void {
	if (!/^application\/json\s*(;\s*charset=("?)utf-8\2\s*)?$/i.test(req.headers["content-type"] ?? "")) {
		throw new HttpError(415, "invalid_input", "请求体必须是 application/json（UTF-8）");
	}
}

export function parseJson(raw: Buffer): unknown {
	let text: string;
	try {
		text = new TextDecoder("utf-8", { fatal: true }).decode(raw);
	} catch {
		invalid("", "不是合法的 UTF-8");
	}
	// 解析前先数嵌套层数：深层嵌套能让后续递归处理爆栈
	let depth = 0;
	let quoted = false;
	for (let i = 0; i < text.length; i++) {
		const c = text[i];
		if (quoted) {
			if (c === "\\") i++;
			else if (c === '"') quoted = false;
		} else if (c === '"') quoted = true;
		else if (c === "{" || c === "[") {
			if (++depth > MAX_JSON_DEPTH) invalid("", "嵌套过深");
		} else if (c === "}" || c === "]") depth--;
	}
	try {
		return JSON.parse(text);
	} catch {
		invalid("", "不是合法的 JSON");
	}
}
