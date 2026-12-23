/**
 * 团队登录：浏览器里已登录的人点确认，把同一份会话交给这台机器上的命令行。
 * 一次性 code 只送到本机回环端口，换会话还要出示只有本进程知道的 verifier（同 RFC 8252 的做法）。
 */
import { createHash, randomBytes, timingSafeEqual } from "node:crypto";
import { createServer } from "node:http";
import type { AddressInfo } from "node:net";
import { ts } from "../../../web/tna/i18n.js";
import { ApiError, type Remote } from "./client.ts";

const WAIT_MS = 5 * 60_000;
const same = (a: string, b: string): boolean => a.length === b.length && timingSafeEqual(Buffer.from(a), Buffer.from(b));

export async function browserLogin(url: string, open: (link: string) => void, waitMs = WAIT_MS): Promise<Remote> {
	const verifier = randomBytes(32).toString("base64url");
	const state = randomBytes(16).toString("base64url");
	let resolve!: (code: string) => void;
	let reject!: (err: Error) => void;
	const promise = new Promise<string>((ok, no) => { resolve = ok; reject = no; });
	const server = createServer((req, res) => {
		const query = new URL(req.url ?? "/", "http://localhost").searchParams;
		const code = query.get("code");
		if (!code || !same(query.get("state") ?? "", state)) return void res.writeHead(404).end();
		res.writeHead(200, { "content-type": "text/plain; charset=utf-8", "cache-control": "no-store", "referrer-policy": "no-referrer", connection: "close" }).end(ts("已登录，可以关掉这个页面，回到终端。"));
		resolve(code);
	});
	await new Promise<void>((done) => server.listen(0, "127.0.0.1", done));
	const timer = setTimeout(() => reject(new ApiError(0, "unavailable", "等了 5 分钟没有人确认，请再运行一次")), waitMs);
	try {
		const challenge = createHash("sha256").update(verifier).digest("base64url");
		open(`${url}/#/cli/${challenge}/${(server.address() as AddressInfo).port}.${state}`);
		const code = await promise;
		const res = await fetch(`${url}/auth/cli`, { method: "POST", redirect: "error", signal: AbortSignal.timeout(15_000), headers: { "content-type": "application/json" }, body: JSON.stringify({ code, verifier }) });
		const body = await res.json().catch(() => ({})) as { session?: string; error?: { message?: string } };
		if (!res.ok || !body.session) throw new ApiError(res.status, "unauthenticated", body.error?.message ?? "登录没有成功");
		return { url, kind: "session", credential: body.session };
	} finally {
		clearTimeout(timer);
		server.close();
	}
}
