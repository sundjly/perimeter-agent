/**
 * TNA 中转，Cloudflare Workers 版。每台电脑一个 Durable Object，两边的 WebSocket 都用休眠接口：
 * 没有消息时不占用、不计费。线上格式与 Node 版（src/tna/relay/server.ts）相同，见 docs/tna/relay.md。
 */
import { DurableObject } from "cloudflare:workers";

const HASH = /^[0-9a-f]{64}$/;
const CLIENT = /^\/c\/([A-Za-z0-9_-]{16,128})\/tunnel$/;
const KIND = { bytes: 3, text: 4 };
const MAX_PHONES = 32;
const CSP = "default-src 'none'; script-src 'self' blob:; style-src 'self' blob: 'unsafe-inline'; img-src 'self' blob: data:; media-src blob:; connect-src 'self' wss:; manifest-src 'self' data:; worker-src 'self'; form-action 'none'; base-uri 'none'; frame-ancestors 'none'";
const HEADERS = { "content-security-policy": CSP, "x-content-type-options": "nosniff", "referrer-policy": "no-referrer", "strict-transport-security": "max-age=31536000", "cache-control": "no-cache" };
const PAGES = new Set(["/", "/pair", "/install", "/tna", "/tna/", "/tna/index.html"]);

const hex = async (text) => [...new Uint8Array(await crypto.subtle.digest("SHA-256", new TextEncoder().encode(text)))].map((b) => b.toString(16).padStart(2, "0")).join("");

export default {
	async fetch(request, env) {
		const url = new URL(request.url);
		if (url.pathname === "/healthz") return Response.json({ ok: true, edition: "tna-cloudflare", protocol: 2 });
		const upgrade = request.headers.get("upgrade") === "websocket";
		const token = CLIENT.exec(url.pathname)?.[1];
		const hash = url.pathname === "/agent" ? url.searchParams.get("th") : token && await hex(token);
		if (hash) {
			if (!upgrade) return new Response("websocket only", { status: 426 });
			if (!HASH.test(hash)) return new Response("bad request", { status: 400 });
			return env.TUNNEL.get(env.TUNNEL.idFromName(hash)).fetch(new Request(`https://tunnel/${token ? "phone" : "agent"}?th=${hash}`, request));
		}
		if (request.method !== "GET" && request.method !== "HEAD") return new Response("method not allowed", { status: 405 });
		if (PAGES.has(url.pathname)) url.pathname = "/";
		const asset = await env.ASSETS.fetch(new Request(url, request));
		const res = new Response(asset.body, asset);
		for (const [name, value] of Object.entries(HEADERS)) res.headers.set(name, value);
		return res;
	},
};

export class Tunnel extends DurableObject {
	constructor(ctx, env) {
		super(ctx, env);
		// 保活由运行时代答，不唤醒
		ctx.setWebSocketAutoResponse(new WebSocketRequestResponsePair("ping", "pong"));
	}
	#agent() {
		return this.ctx.getWebSockets("agent").find((ws) => ws.deserializeAttachment()?.registered && ws.readyState === 1);
	}
	#phone(id) {
		return this.ctx.getWebSockets(`phone:${id}`)[0];
	}

	async fetch(request) {
		const url = new URL(request.url);
		const [client, server] = Object.values(new WebSocketPair());
		if (url.pathname === "/agent") {
			this.ctx.acceptWebSocket(server, ["agent"]);
			server.serializeAttachment({ role: "agent", hash: url.searchParams.get("th") });
			return new Response(null, { status: 101, webSocket: client });
		}
		const agent = this.#agent();
		if (!agent) return new Response("offline", { status: 502 });
		if (this.ctx.getWebSockets("phone").length >= MAX_PHONES) return new Response("busy", { status: 503 });
		const id = crypto.randomUUID().slice(0, 13);
		this.ctx.acceptWebSocket(server, ["phone", `phone:${id}`]);
		server.serializeAttachment({ role: "phone", id });
		agent.send(JSON.stringify({ t: "wopen", id, path: "/tunnel" }));
		return new Response(null, { status: 101, webSocket: client });
	}

	webSocketMessage(ws, data) {
		const me = ws.deserializeAttachment();
		if (me.role === "phone") {
			const agent = this.#agent();
			if (!agent) return ws.close(1012, "offline");
			const payload = typeof data === "string" ? new TextEncoder().encode(data) : new Uint8Array(data);
			const id = new TextEncoder().encode(me.id);
			const frame = new Uint8Array(2 + id.length + payload.length);
			frame.set([typeof data === "string" ? KIND.text : KIND.bytes, id.length]);
			frame.set(id, 2);
			frame.set(payload, 2 + id.length);
			return agent.send(frame);
		}
		if (typeof data !== "string") {
			if (!me.registered) return ws.close(4002, "register first");
			const frame = new Uint8Array(data);
			const end = 2 + frame[1];
			const phone = this.#phone(new TextDecoder().decode(frame.subarray(2, end)));
			if (phone?.readyState === 1) phone.send(frame[0] === KIND.text ? new TextDecoder().decode(frame.subarray(end)) : frame.slice(end));
			return;
		}
		let frame;
		try {
			frame = JSON.parse(data);
		} catch {
			return ws.close(4002, "bad frame");
		}
		if (frame.t === "register") return this.#register(ws, me, frame);
		if (!me.registered) return ws.close(4002, "register first");
		if (frame.t === "wclose" || frame.t === "werr") this.#phone(String(frame.id))?.close(1011, "closed");
	}

	#register(ws, me, { tokenHash, key }) {
		if (tokenHash !== me.hash) return ws.close(4002, "bad hash");
		if (this.env.RELAY_KEY && key !== this.env.RELAY_KEY) {
			ws.send(JSON.stringify({ t: "error", message: "bad key" }));
			return ws.close(4003, "bad key");
		}
		for (const other of this.ctx.getWebSockets("agent")) if (other !== ws) other.close(4000, "replaced");
		this.#dropPhones();
		ws.serializeAttachment({ ...me, registered: true });
		ws.send(JSON.stringify({ t: "registered", proto: 2, web: true }));
	}
	#dropPhones() {
		for (const phone of this.ctx.getWebSockets("phone")) phone.close(1012, "offline");
	}

	webSocketClose(ws) {
		const me = ws.deserializeAttachment();
		if (me.role === "phone") this.#agent()?.send(JSON.stringify({ t: "wclose", id: me.id }));
		// 被新的一条顶掉时，手机已经换到新的那条上了
		else if (me.registered && !this.ctx.getWebSockets("agent").some((other) => other !== ws && other.deserializeAttachment()?.registered)) this.#dropPhones();
		ws.close();
	}
	webSocketError(ws) {
		this.webSocketClose(ws);
	}
}
