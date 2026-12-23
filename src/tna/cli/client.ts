/** 命令行怎么连上 TNA：环境变量里的访问令牌 > `tna login` 的团队地址 > 本机。 */
import { randomUUID } from "node:crypto";
import { chmodSync, existsSync, readFileSync, renameSync, rmSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { SESSION_COOKIE } from "../api/auth.ts";
import { type Home, localActor, localToken } from "./home.ts";

/** 请求没成；status 0 = 没连上 */
export class ApiError extends Error {
	readonly status: number;
	readonly code: string;
	constructor(status: number, code: string, message: string) {
		super(message);
		this.status = status;
		this.code = code;
	}
}

export interface Remote { url: string; kind: "bearer" | "session"; credential: string }
export interface Target { url: string; where: "env" | "team" | "local"; remote?: Remote }

const LOOPBACK = new Set(["127.0.0.1", "localhost", "[::1]"]);
/** 凭证不能明文过网络；本机除外 */
export function checkUrl(text: string): string {
	const url = URL.canParse(text) ? new URL(text) : undefined;
	if (!url || !(url.protocol === "https:" || (url.protocol === "http:" && LOOPBACK.has(url.hostname)))) throw new ApiError(0, "invalid_input", `地址必须是 https（本机地址除外）：${text}`);
	return url.origin;
}

const remoteFile = (home: Home): string => join(home.dir, "remote.json");
export function saveRemote(home: Home, remote: Remote): void {
	const temp = `${remoteFile(home)}.${process.pid}`;
	writeFileSync(temp, JSON.stringify(remote), { mode: 0o600 });
	chmodSync(temp, 0o600);
	renameSync(temp, remoteFile(home));
}
export const forgetRemote = (home: Home): void => rmSync(remoteFile(home), { force: true });

export function targetOf(home: Home, env: NodeJS.ProcessEnv, localUrl: () => string): Target {
	if (env.TNA_ACCESS_TOKEN) return { url: env.TNA_URL ? checkUrl(env.TNA_URL) : localUrl(), where: "env", remote: { url: "", kind: "bearer", credential: env.TNA_ACCESS_TOKEN } };
	if (existsSync(remoteFile(home))) {
		const remote = JSON.parse(readFileSync(remoteFile(home), "utf8")) as Remote;
		return { url: checkUrl(remote.url), where: "team", remote };
	}
	return { url: localUrl(), where: "local" };
}

export interface Sent { query?: Record<string, string>; body?: unknown; signal?: AbortSignal }

export class Client {
	readonly target: Target;
	readonly #home: Home;
	#csrf: string | undefined;

	constructor(target: Target, home: Home) {
		this.target = target;
		this.#home = home;
	}

	async #auth(write: boolean): Promise<Record<string, string>> {
		const { remote, url } = this.target;
		if (!remote) return { authorization: `Bearer ${localToken(this.#home)}`, "x-actor": encodeURIComponent(localActor()) };
		if (remote.kind === "bearer") return { authorization: `Bearer ${remote.credential}` };
		const cookie = `${SESSION_COOKIE}=${remote.credential}`;
		if (!write) return { cookie };
		this.#csrf ??= ((await this.json("GET", "/me")) as { csrfToken?: string }).csrfToken ?? "";
		return { cookie, origin: url, "x-csrf-token": this.#csrf };
	}

	async send(method: string, path: string, { query, body, signal }: Sent = {}): Promise<Response> {
		const write = method !== "GET";
		const url = new URL(`${this.target.url}/api/v1${path}`);
		for (const [key, value] of Object.entries(query ?? {})) url.searchParams.set(key, value);
		const headers = { ...await this.#auth(write), ...(write ? { "idempotency-key": randomUUID() } : {}), ...(body === undefined ? {} : { "content-type": "application/json" }) };
		const init: RequestInit = { method, headers, redirect: "error", signal: signal ?? AbortSignal.timeout(10 * 60_000), ...(body === undefined ? {} : { body: JSON.stringify(body) }) };
		// 写请求带着幂等键，断线后原样再发一次不会做两遍
		const res = await fetch(url, init).catch((err: unknown) => {
			if (init.signal!.aborted) throw err;
			return fetch(url, init);
		}).catch((err: unknown) => {
			if (signal?.aborted) throw err;
			throw new ApiError(0, "unavailable", `连不上 ${this.target.url}`);
		});
		if (res.ok) return res;
		const error = ((await res.json().catch(() => ({}))) as { error?: { code?: string; message?: string } }).error;
		if (res.status === 401 && this.target.where === "team") throw new ApiError(401, "unauthenticated", `登录已过期，请再运行一次 tna login ${this.target.url}`);
		throw new ApiError(res.status, error?.code ?? "unavailable", error?.message ?? `HTTP ${res.status}`);
	}

	async json(method: string, path: string, sent: Sent = {}): Promise<any> {
		return (await this.send(method, path, sent)).json();
	}
}
