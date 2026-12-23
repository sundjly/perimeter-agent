/** 端到端加密隧道的电脑这一头：认钥匙、解密、把里面的请求交给只认设备的那个 HTTP 服务（docs/tna/relay.md）。 */
import { randomBytes, webcrypto } from "node:crypto";
import { request, type Server } from "node:http";
import { duplexPair, type Readable } from "node:stream";
import { createGzip } from "node:zlib";
import { acceptTunnel, fromBase64url, type Identity, keyOf, routeOf, type ServerStream, webSuite } from "../../../web/tna/tunnel.js";
import type { Devices } from "./store.ts";

const suite = webSuite(webcrypto as unknown as Crypto);
const EC = { name: "ECDH", namedCurve: "P-256" };
/** 隧道里的请求在 HTTP 服务看来都是同一个站点，与手机实际连的地址无关 */
export const TUNNEL_HOST = "tna.tunnel";
/** 单个请求体；导入历史数据的接口最大也不到这么多 */
const MAX_BODY = 32 << 20;
/** 由这里重新填，或对隧道没有意义 */
const DROP = new Set(["host", "origin", "referer", "connection", "keep-alive", "upgrade", "te", "trailer", "transfer-encoding", "expect", "proxy-authorization", "proxy-connection", "accept-encoding"]);
const HOP = new Set(["connection", "keep-alive", "transfer-encoding", "date"]);
const COMPRESSIBLE = /^(text\/(?!event-stream)|application\/(json|manifest\+json)|image\/svg)/;

export interface Line { receive(data: Uint8Array | string): void; closed(): void }

export class TunnelHost {
	readonly #server: Server;
	readonly #identity: Identity;
	/** 配对链接里带的那把钥匙 */
	readonly key: string;
	readonly route: string;

	private constructor(server: Server, identity: Identity, key: string, route: string) {
		this.#server = server;
		this.#identity = identity;
		this.key = key;
		this.route = route;
	}

	/** 钥匙建一次就不变：换了它，配对过的手机全都要重来 */
	static async open(devices: Devices, server: Server): Promise<TunnelHost> {
		const { subtle } = webcrypto;
		const saved = devices.meta("tunnel");
		if (saved === undefined) {
			const pair = await subtle.generateKey(EC, true, ["deriveBits"]) as webcrypto.CryptoKeyPair;
			devices.setMeta("tunnel", JSON.stringify({ psk: randomBytes(16).toString("base64url"), jwk: await subtle.exportKey("jwk", pair.privateKey) }));
		}
		const { psk, jwk } = JSON.parse(devices.meta("tunnel")!) as { psk: string; jwk: webcrypto.JsonWebKey };
		const pub = new Uint8Array([4, ...fromBase64url(jwk.x!), ...fromBase64url(jwk.y!)]);
		const identity = { psk: fromBase64url(psk), pub, secret: await subtle.importKey("jwk", jwk, EC, false, ["deriveBits"]) };
		const key = await keyOf(suite, identity.psk, pub);
		return new TunnelHost(server, identity, key, await routeOf(suite, key));
	}

	accept(send: (data: Uint8Array | string) => void, close: (reason: string) => void): Line {
		return acceptTunnel({ suite, identity: this.#identity, send, close, onRequest: (head, stream) => this.#forward(head, stream) });
	}

	#forward(head: { method: string; path: string; headers: Record<string, string> }, stream: ServerStream): void {
		if (!/^(GET|HEAD|POST|DELETE)$/.test(head.method) || !/^\/[\x21-\x7e]*$/.test(head.path) || typeof head.headers !== "object") return stream.cancel();
		const headers: Record<string, string> = { host: TUNNEL_HOST, origin: `https://${TUNNEL_HOST}` };
		for (const [name, value] of Object.entries(head.headers)) if (!DROP.has(name) && typeof value === "string") headers[name] = value;
		const gzip = String(head.headers["accept-encoding"] ?? "").includes("gzip");
		const [near, far] = duplexPair();
		far.on("error", () => {});
		// 进程内的一条线，不开端口
		this.#server.emit("connection", far);
		const req = request({ createConnection: () => near as never, method: head.method, path: head.path, headers });
		let body: Readable | undefined;
		let size = 0;
		stream.onbody = (bytes) => {
			size += bytes.length;
			if (size > MAX_BODY) {
				req.destroy();
				stream.cancel();
			} else req.write(bytes);
		};
		stream.onend = () => req.end();
		stream.oncancel = () => req.destroy();
		req.on("error", () => stream.cancel());
		// 只关一头，另一头只会看到对方不写了，还会接着往外写
		req.on("close", () => { near.destroy(); far.destroy(); });
		req.on("response", (res) => {
			const out: Record<string, string | string[]> = {};
			for (const [name, value] of Object.entries(res.headers)) if (value !== undefined && !HOP.has(name)) out[name] = value;
			body = res;
			if (gzip && COMPRESSIBLE.test(String(out["content-type"] ?? "")) && Number(out["content-length"] ?? Infinity) > 1024) {
				delete out["content-length"];
				out["content-encoding"] = "gzip";
				body = res.pipe(createGzip());
				res.on("error", () => body!.destroy());
			}
			stream.head(res.statusCode!, out);
			stream.onroom = () => body!.resume();
			body.on("data", (chunk: Buffer) => { if (!stream.write(chunk)) body!.pause(); });
			body.on("end", () => stream.end());
			body.on("error", () => stream.cancel());
			res.on("aborted", () => stream.cancel());
		});
	}
}
