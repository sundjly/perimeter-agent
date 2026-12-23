/**
 * TNA 中转，Node 版：`tna relay serve`。只认识谁连着谁，搬运的都是密文；不落盘，不记内容。
 * 线上格式与 Cloudflare 版（relay/worker.js）相同，见 docs/tna/relay.md。
 */
import { createHash, randomBytes, timingSafeEqual } from "node:crypto";
import { readFileSync } from "node:fs";
import { createServer, type IncomingMessage, type Server, type ServerResponse } from "node:http";
import { join, normalize } from "node:path";
import type { Duplex } from "node:stream";
import { type RawData, type WebSocket, WebSocketServer } from "ws";
import { pack, unpack } from "../devices/relay.ts";
import { RELAY_HEADERS } from "./headers.ts";

const CLIENT = /^\/c\/([A-Za-z0-9_-]{16,128})\/tunnel$/;
const HASH = /^[0-9a-f]{64}$/;
const PAGES = new Set(["/", "/pair", "/install", "/tna", "/tna/", "/tna/index.html"]);
const TYPES: Readonly<Record<string, string>> = { html: "text/html; charset=utf-8", js: "text/javascript; charset=utf-8", css: "text/css; charset=utf-8", svg: "image/svg+xml", png: "image/png", webmanifest: "application/manifest+json" };
const MAX_PHONES = 32;
const REGISTER_MS = 10_000;
/** 比手机自己的 25 秒一次宽松；两次没有动静就当断了 */
const SWEEP_MS = 40_000;
/** 一头收得慢，就先不读另一头，不把内容攒在中转里 */
const HIGH_WATER = 8 << 20;

interface Computer { socket: WebSocket; phones: Map<string, WebSocket> }
export interface RelayOptions { key?: string; webRoot: string; maxComputers?: number; log?: (line: string) => void }

const digest = (text: string): Buffer => createHash("sha256").update(text).digest();

export function createRelay({ key, webRoot, maxComputers = 10_000, log = () => {} }: RelayOptions): Server {
	const computers = new Map<string, Computer>();
	const sockets = new WebSocketServer({ noServer: true, perMessageDeflate: false, maxPayload: 32 << 20 });
	const alive = new WeakSet<WebSocket>();

	const forward = (from: WebSocket, to: WebSocket, data: Buffer | string): void => {
		if (to.readyState !== to.OPEN) return;
		to.send(data, () => { if (from.isPaused && to.bufferedAmount < HIGH_WATER / 8) from.resume(); });
		if (to.bufferedAmount > HIGH_WATER) from.pause();
	};

	function computer(ws: WebSocket, hash: string): void {
		let mine: Computer | undefined;
		const late = setTimeout(() => ws.close(4002, "register first"), REGISTER_MS);
		ws.on("message", (data: RawData, binary: boolean) => {
			if (binary) {
				const frame = mine && unpack(data as Buffer);
				const phone = frame && mine!.phones.get(frame.id);
				if (phone) forward(ws, phone, frame.kind === 4 ? frame.payload.toString("utf8") : frame.payload);
				return;
			}
			let frame: { t?: string; tokenHash?: string; key?: string; id?: string };
			try {
				frame = JSON.parse(String(data)) as typeof frame;
			} catch {
				return ws.close(4002, "bad frame");
			}
			if (mine) {
				if (frame.t === "wclose" || frame.t === "werr") mine.phones.get(String(frame.id))?.close(1011, "closed");
				return;
			}
			if (frame.t !== "register" || frame.tokenHash !== hash) return ws.close(4002, "bad hash");
			if (key !== undefined && !timingSafeEqual(digest(key), digest(String(frame.key ?? "")))) {
				ws.send(JSON.stringify({ t: "error", message: "bad key" }));
				return ws.close(4003, "bad key");
			}
			const old = computers.get(hash);
			if (!old && computers.size >= maxComputers) return ws.close(1013, "full");
			clearTimeout(late);
			mine = { socket: ws, phones: new Map() };
			computers.set(hash, mine);
			if (old) {
				drop(old);
				old.socket.close(4000, "replaced");
			}
			ws.send(JSON.stringify({ t: "registered", proto: 2, web: true }));
			log(`computers: ${computers.size}`);
		});
		ws.on("close", () => {
			clearTimeout(late);
			if (!mine) return;
			drop(mine);
			if (computers.get(hash) === mine) computers.delete(hash);
		});
	}
	const drop = ({ phones }: Computer): void => {
		for (const phone of phones.values()) phone.close(1012, "offline");
		phones.clear();
	};

	function phone(ws: WebSocket, target: Computer): void {
		const id = randomBytes(8).toString("base64url");
		target.phones.set(id, ws);
		target.socket.send(JSON.stringify({ t: "wopen", id, path: "/tunnel" }));
		ws.on("message", (data: RawData, binary: boolean) => {
			if (!binary && String(data) === "ping") return ws.send("pong");
			forward(ws, target.socket, pack(binary ? 3 : 4, id, data as Buffer));
		});
		ws.on("close", () => {
			if (target.phones.delete(id) && target.socket.readyState === target.socket.OPEN) target.socket.send(JSON.stringify({ t: "wclose", id }));
		});
	}

	function page(req: IncomingMessage, res: ServerResponse): void {
		const { pathname } = new URL(req.url ?? "/", "http://relay");
		for (const [name, value] of Object.entries(RELAY_HEADERS)) res.setHeader(name, value);
		if (pathname === "/healthz") return void res.writeHead(200, { "content-type": "application/json" }).end(JSON.stringify({ ok: true, edition: "tna-node", protocol: 2 }));
		if (req.method !== "GET" && req.method !== "HEAD") return void res.writeHead(405).end();
		const file = PAGES.has(pathname) ? "index.html" : pathname.slice(1);
		const type = TYPES[file.split(".").at(-1)!];
		// 只有字母数字的路径：没有 .. 也没有隐藏文件
		if (!type || !/^[\w-]+(\/[\w-]+)*\.[a-z]+$/.test(file)) return void res.writeHead(404).end("not found");
		try {
			const body = readFileSync(join(webRoot, normalize(file)));
			res.writeHead(200, { "content-type": type, "content-length": body.length }).end(req.method === "HEAD" ? undefined : body);
		} catch {
			res.writeHead(404).end("not found");
		}
	}

	const server = createServer({ headersTimeout: 10_000, requestTimeout: 15_000, maxHeaderSize: 16 * 1024 }, page);
	server.on("upgrade", (req: IncomingMessage, socket: Duplex, head: Buffer) => {
		socket.on("error", () => {});
		const refuse = (status: string) => socket.end(`HTTP/1.1 ${status}\r\nConnection: close\r\nContent-Length: 0\r\n\r\n`);
		if (!URL.canParse(req.url ?? "", "http://relay")) return refuse("400 Bad Request");
		const url = new URL(req.url!, "http://relay");
		const token = CLIENT.exec(url.pathname)?.[1];
		const hash = url.pathname === "/agent" ? url.searchParams.get("th") ?? "" : token ? digest(token).toString("hex") : "";
		if (!HASH.test(hash)) return refuse("404 Not Found");
		const target = token ? computers.get(hash) : undefined;
		if (token && !target) return refuse("502 Bad Gateway");
		if (target && target.phones.size >= MAX_PHONES) return refuse("503 Service Unavailable");
		sockets.handleUpgrade(req, socket, head, (ws) => {
			alive.add(ws);
			ws.on("error", () => {});
			ws.on("pong", () => alive.add(ws));
			ws.on("message", () => alive.add(ws));
			if (target) phone(ws, target);
			else computer(ws, hash);
		});
	});
	const sweep = setInterval(() => {
		for (const ws of sockets.clients) {
			if (!alive.delete(ws)) ws.terminate();
			else ws.ping();
		}
	}, SWEEP_MS);
	sweep.unref();
	server.on("close", () => clearInterval(sweep));
	const { close } = server;
	server.close = (done) => {
		for (const ws of sockets.clients) ws.terminate();
		return close.call(server, done);
	};
	return server;
}
