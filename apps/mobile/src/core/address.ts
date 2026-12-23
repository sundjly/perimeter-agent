/**
 * 一台服务器有好几个地址（局域网、Tailscale、域名），哪个通用哪个。
 * 局域网地址会换主人：换到一个地址时先让对方证明它认得这台设备，证明对了才把凭证发过去。
 */
import { hmac } from "@noble/hashes/hmac.js";
import { sha256 } from "@noble/hashes/sha2.js";
import { concatBytes, utf8ToBytes } from "@noble/hashes/utils.js";
import { preferred, privateHost } from "../../../desktop/src/links.js";
import type { Server } from "./types.ts";

const TIMEOUT_MS = 6_000;
/** 有地址先通了，再等这么久，看有没有更合适的 */
const GRACE_MS = 400;

const ALPHABET = "ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz0123456789-_";
export function base64url(bytes: Uint8Array): string {
	let out = "";
	for (let i = 0; i < bytes.length; i += 3) {
		const n = (bytes[i]! << 16) | ((bytes[i + 1] ?? 0) << 8) | (bytes[i + 2] ?? 0);
		const left = bytes.length - i;
		out += ALPHABET[n >> 18]! + ALPHABET[(n >> 12) & 63]! + (left > 1 ? ALPHABET[(n >> 6) & 63]! : "") + (left > 2 ? ALPHABET[n & 63]! : "");
	}
	return out;
}

export const proofOf = (credential: string, device: string, nonce: string): string =>
	base64url(hmac(sha256, sha256(utf8ToBytes(credential)), concatBytes(utf8ToBytes("tna-hello\0"), utf8ToBytes(`${device}\0${nonce}`))));

/** 公网上只走 https */
export const allowed = (url: string): boolean => URL.canParse(url) && (new URL(url).protocol === "https:" || (new URL(url).protocol === "http:" && privateHost(new URL(url).hostname)));

export type Fetch = (url: string, init?: RequestInit) => Promise<Response>;

export async function within<T>(ms: number, work: (signal: AbortSignal) => Promise<T>): Promise<T> {
	const controller = new AbortController();
	const timer = setTimeout(() => controller.abort(), ms);
	try {
		return await work(controller.signal);
	} finally {
		clearTimeout(timer);
	}
}

/** ok：是本人；removed：编号对得上却证明不了，多半是电脑上移除了这台设备；其余算不通 */
type Answer = "ok" | "removed" | "none";
async function ask(url: string, server: Server, credential: string, fetch: Fetch, nonce: string): Promise<Answer> {
	try {
		return await within(TIMEOUT_MS, async (signal) => {
			const res = await fetch(`${url}/auth/hello?device=${encodeURIComponent(server.device)}&nonce=${nonce}`, { signal });
			if (!res.ok) return "none";
			const body = await res.json() as { server?: string; proof?: string };
			if (body.server !== server.id) return "none";
			return body.proof === proofOf(credential, server.device, nonce) ? "ok" : "removed";
		});
	} catch {
		return "none";
	}
}

export function findAddress(server: Server, credential: string, fetch: Fetch, nonce: () => string): Promise<{ url?: string; removed: boolean }> {
	const urls = preferred(server.urls.filter(allowed));
	return new Promise((done) => {
		const answers = new Map<string, Answer>();
		let timer: ReturnType<typeof setTimeout> | undefined;
		const finish = () => {
			clearTimeout(timer);
			const url = urls.find((u) => answers.get(u) === "ok");
			done(url ? { url, removed: false } : { removed: [...answers.values()].includes("removed") });
		};
		if (urls.length === 0) return finish();
		for (const url of urls) {
			void ask(url, server, credential, fetch, nonce()).then((answer) => {
				answers.set(url, answer);
				// 排在它前面的都已经有结论，或全问完了：不用再等
				const best = urls.find((u) => answers.get(u) !== "none" && answers.get(u) !== "removed");
				if (answers.size === urls.length || (best !== undefined && answers.get(best) === "ok")) finish();
				else if (answer === "ok") timer ??= setTimeout(finish, GRACE_MS);
			});
		}
	});
}
