/**
 * 连别的电脑时的加密隧道（web/tna/tunnel.js）。窗口打开的是本机回环上的一个端口，这里把请求经隧道转过去：
 * 能直连就直连，连不上走中转，网页那边不用知道。这个端口不多给任何权限，登录还是靠那台电脑发的 cookie。
 */
import { createServer } from "node:http";
import { isRelay, preferred } from "./links.js";

const MAX_BODY = 32 << 20;
const PROBE_MS = 6_000;
/** 走着中转时隔一阵看看能不能换回直连 */
const RECHECK_MS = 60_000;
/** 直连比中转慢半拍也等一等 */
const GRACE_MS = 600;
const HOP = new Set(["host", "origin", "referer", "connection", "keep-alive", "transfer-encoding", "content-length", "upgrade", "te", "trailer", "proxy-connection", "expect"]);

/** urls 按 preferred 排；tunnelFetch 见 createTunnelFetch。返回最好的那个通的地址 */
export async function findPath(urls, tunnelFetch) {
	const order = preferred(urls);
	return new Promise((done) => {
		const up = new Map();
		let timer;
		const finish = () => {
			clearTimeout(timer);
			done(order.find((u) => up.get(u)));
		};
		if (order.length === 0) return finish();
		for (const url of order) {
			void tunnelFetch(`${url}/auth/config`, { signal: AbortSignal.timeout(PROBE_MS) }).then((r) => r.ok, () => false).then((ok) => {
				up.set(url, ok);
				const first = order.find((u) => up.get(u) !== false);
				if (up.size === order.length || (first && up.get(first))) finish();
				else if (ok) timer ??= setTimeout(finish, GRACE_MS);
			});
		}
	});
}

export class Bridge {
	#fetch;
	#urls;
	#server;
	#path;
	#checkedAt = 0;
	#finding;
	#now;

	constructor(urls, tunnelFetch, { now = Date.now } = {}) {
		this.#urls = urls;
		this.#fetch = tunnelFetch;
		this.#now = now;
	}

	/** 端口存下来重用：网页存在浏览器里的东西跟着地址走。被占了就换一个 */
	async listen(port = 0) {
		const attempt = (p) => new Promise((resolve, reject) => {
			const server = createServer((req, res) => void this.#serve(req, res));
			server.once("error", reject);
			server.listen(p, "127.0.0.1", () => resolve(server));
		});
		this.#server = await attempt(port).catch((err) => (port === 0 ? Promise.reject(err) : attempt(0)));
		return this.port;
	}
	get port() {
		return this.#server.address().port;
	}
	/** 正在走的地址 */
	get path() {
		return this.#path;
	}

	/** 电脑多了或换了地址 */
	update(urls) {
		this.#urls = urls;
		if (!urls.includes(this.#path)) this.#path = undefined;
	}
	/** 换了网、刚从睡眠里醒来：重新找一条 */
	reset() {
		this.#path = undefined;
		this.#finding = undefined;
		this.#fetch.close?.();
	}
	close() {
		this.#fetch.close?.();
		this.#server?.closeAllConnections();
		this.#server?.close();
	}

	#find() {
		if (this.#finding) return this.#finding;
		const finding = this.#finding = findPath(this.#urls, this.#fetch).then((path) => {
			// 找的时候换了网：那是旧网络的结果，跟新的那次走
			if (this.#finding !== finding) return this.#find();
			this.#finding = undefined;
			this.#path = path;
			this.#checkedAt = this.#now();
			return path;
		});
		return finding;
	}
	async #choose() {
		if (!this.#path) return this.#find();
		if (isRelay(this.#path) && this.#now() - this.#checkedAt > RECHECK_MS) void this.#find();
		return this.#path;
	}

	/** 只给这个窗口用：别的网站借浏览器发来的、换了域名指过来的都不接 */
	#own(req) {
		const host = `127.0.0.1:${this.port}`;
		const { origin } = req.headers;
		return req.headers.host === host && (origin === undefined || origin === `http://${host}`) && req.headers["sec-fetch-site"] !== "cross-site";
	}

	async #serve(req, res) {
		if (!this.#own(req)) return void res.writeHead(403).end();
		const gone = new AbortController();
		res.on("close", () => gone.abort());
		res.on("error", () => {});
		try {
			const body = await read(req);
			const headers = Object.fromEntries(Object.entries(req.headers).filter(([k, v]) => typeof v === "string" && !HOP.has(k)));
			const send = async () => {
				const base = await this.#choose();
				if (!base) throw new Error("unreachable");
				return this.#fetch(`${base}${req.url}`, { method: req.method, headers, ...(body.length ? { body } : {}), signal: gone.signal }).catch((err) => {
					if (this.#path === base) this.#path = undefined;
					throw err;
				});
			};
			// 路断了就换一条再试；写请求只有带着幂等键才能重发
			const again = (req.method === "GET" || req.headers["idempotency-key"] !== undefined) && this.#path !== undefined;
			const back = await send().catch((err) => (again && !gone.signal.aborted ? send() : Promise.reject(err)));
			res.writeHead(back.status, Object.fromEntries(back.headers.entries().filter(([name]) => !HOP.has(name))));
			res.flushHeaders();
			const reader = back.body.getReader();
			for (;;) {
				const { done, value } = await reader.read();
				if (done) break;
				if (!res.write(value)) await new Promise((next) => { res.once("drain", next); res.once("close", next); });
			}
			res.end();
		} catch {
			// 直接断开，窗口就知道是连不上，不会把一页错误当成内容
			res.destroy();
		}
	}
}

function read(req) {
	return new Promise((done, fail) => {
		const parts = [];
		let size = 0;
		req.on("data", (chunk) => {
			size += chunk.length;
			if (size > MAX_BODY) return req.destroy();
			parts.push(chunk);
		});
		req.on("end", () => done(Buffer.concat(parts)));
		req.on("error", fail);
		req.on("close", () => fail(new Error("closed")));
	});
}
