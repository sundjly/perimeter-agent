/**
 * 端到端加密的隧道：手机、桌面应用、浏览器经它访问电脑上的 TNA。线上格式见 docs/tna/relay.md。
 * 隧道可以直接连电脑（局域网），也可以经中转；中转只搬运密文，看不到也改不了内容。
 *
 * 配对链接里带一把 32 字节的钥匙：前 16 字节是口令（从不上线），后 16 字节是电脑公钥的指纹。
 * 握手：双方各出一把临时 P-256 公钥；电脑的长期公钥加密后送来，手机核对指纹。会话密钥由
 * 临时×临时、临时×长期两次密钥交换和口令一起推出，所以没有口令进不来、冒充不了电脑、事后也解不开。
 * 每个方向一个从 0 数起的计数器当 AES-256-GCM 的随机数：重放、丢失、换序都会让下一帧解不开，连接随即断开。
 */
const PROTOCOL = "tna-tunnel/1";
const VERSION = 1;
const POINT = 65;
const TAG = 16;
export const FRAME = { READY: 0, REQUEST: 1, BODY: 2, END: 3, CANCEL: 4, HEAD: 5, ACK: 6 };
export const CHUNK = 64 * 1024;
/** 一个请求的响应最多有这么多字节没被确认：下载大文件时别的请求照样快 */
export const WINDOW = 1024 * 1024;
const ACK_EVERY = WINDOW / 4;
const HANDSHAKE_MS = 10_000;
const PING_MS = 25_000;
const IDLE_MS = 30_000;

const encoder = new TextEncoder();
const decoder = new TextDecoder();
export const utf8 = (text) => encoder.encode(text);
export const json = (value) => encoder.encode(JSON.stringify(value));
const parse = (bytes) => JSON.parse(decoder.decode(bytes));
export function concat(...parts) {
	const out = new Uint8Array(parts.reduce((n, p) => n + p.length, 0));
	let at = 0;
	for (const p of parts) {
		out.set(p, at);
		at += p.length;
	}
	return out;
}
const DIGITS = "ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz0123456789-_";
export function toBase64url(bytes) {
	let out = "";
	for (let i = 0; i < bytes.length; i += 3) {
		const n = (bytes[i] << 16) | ((bytes[i + 1] ?? 0) << 8) | (bytes[i + 2] ?? 0);
		const left = bytes.length - i;
		out += DIGITS[n >> 18] + DIGITS[(n >> 12) & 63] + (left > 1 ? DIGITS[(n >> 6) & 63] : "") + (left > 2 ? DIGITS[n & 63] : "");
	}
	return out;
}
export function fromBase64url(text) {
	const out = [];
	let bits = 0;
	let n = 0;
	for (const c of text) {
		const v = DIGITS.indexOf(c);
		if (v < 0) throw new Error("base64url");
		n = (n << 6) | v;
		bits += 6;
		if (bits >= 8) out.push((n >> (bits -= 8)) & 255);
		n &= (1 << bits) - 1;
	}
	return new Uint8Array(out);
}
const same = (a, b) => a.length === b.length && a.reduce((d, x, i) => d | (x ^ b[i]), 0) === 0;

/** 浏览器与 Node 自带的密码学；React Native 没有，那边另给一份同样形状的 */
export function webSuite(crypto = globalThis.crypto) {
	const { subtle } = crypto;
	const EC = { name: "ECDH", namedCurve: "P-256" };
	return {
		random: (n) => crypto.getRandomValues(new Uint8Array(n)),
		sha256: async (data) => new Uint8Array(await subtle.digest("SHA-256", data)),
		async generate() {
			const pair = await subtle.generateKey(EC, true, ["deriveBits"]);
			return { pub: new Uint8Array(await subtle.exportKey("raw", pair.publicKey)), secret: pair.privateKey };
		},
		agree: async (secret, pub) => new Uint8Array(await subtle.deriveBits({ name: "ECDH", public: await subtle.importKey("raw", pub, EC, false, []) }, secret, 256)),
		hkdf: async (ikm, salt, info, length) => new Uint8Array(await subtle.deriveBits({ name: "HKDF", hash: "SHA-256", salt, info }, await subtle.importKey("raw", ikm, "HKDF", false, ["deriveBits"]), length * 8)),
		async cipher(raw) {
			const key = await subtle.importKey("raw", raw, "AES-GCM", false, ["encrypt", "decrypt"]);
			return {
				seal: async (iv, data) => new Uint8Array(await subtle.encrypt({ name: "AES-GCM", iv }, key, data)),
				open: async (iv, data) => new Uint8Array(await subtle.decrypt({ name: "AES-GCM", iv }, key, data)),
			};
		},
	};
}

// ───────────────────────────── 地址 ─────────────────────────────

const KEY = /^[A-Za-z0-9_-]{43}$/;
const ADDRESS = /^(relay|e2e):(https?:\/\/[^/#?@\s]+)#([A-Za-z0-9_-]{43})(\/.*)?$/;
export const validKey = (key) => KEY.test(key);
/** 隧道的地址写成 `relay:https://中转#钥匙`（经中转）或 `e2e:http://电脑#钥匙`（直连） */
export function parseAddress(text) {
	const [, via, origin, key, path = ""] = ADDRESS.exec(text) ?? [];
	return via ? { via, origin, key, path, base: `${via}:${origin}#${key}` } : undefined;
}
/** 界面上不把钥匙显示出来 */
export const shownAddress = (text) => parseAddress(text)?.origin ?? text;

/** 钥匙 = 口令 ‖ 电脑公钥指纹 */
export async function keyOf(suite, psk, pub) {
	return toBase64url(concat(psk, (await suite.sha256(pub)).subarray(0, 16)));
}
/** 在中转上找到这台电脑用的编号，由钥匙单向推出；中转拿着它推不回钥匙 */
export const routeOf = async (suite, key) => toBase64url(await suite.sha256(concat(utf8(`${PROTOCOL} route\0`), fromBase64url(key))));

const socketUrl = async (suite, { via, origin, key }) => `${origin.replace(/^http/, "ws")}${via === "relay" ? `/c/${await routeOf(suite, key)}` : ""}/tunnel`;

// ───────────────────────────── 加密的一条线 ─────────────────────────────

class Channel {
	#send;
	#out;
	#in;
	#sent = 0;
	#received = 0;
	#writes = Promise.resolve();

	constructor(send, out, incoming) {
		this.#send = send;
		this.#out = out;
		this.#in = incoming;
	}
	static #iv(n) {
		const iv = new Uint8Array(12);
		const view = new DataView(iv.buffer);
		view.setUint32(4, Math.floor(n / 2 ** 32));
		view.setUint32(8, n >>> 0);
		return iv;
	}
	/** 按调用顺序加密并发出。计数器在这里就占住，先叫的先走 */
	write(type, id, payload = new Uint8Array(0)) {
		const plain = new Uint8Array(5 + payload.length);
		plain[0] = type;
		new DataView(plain.buffer).setUint32(1, id);
		plain.set(payload, 5);
		const sealed = this.#out.seal(Channel.#iv(this.#sent++), plain);
		return this.#writes = this.#writes.then(async () => this.#send(await sealed));
	}
	/** 必须一帧接一帧地调用 */
	async read(data) {
		const plain = await this.#in.open(Channel.#iv(this.#received++), data);
		if (plain.length < 5) throw new Error("frame");
		return { type: plain[0], id: new DataView(plain.buffer, plain.byteOffset).getUint32(1), payload: plain.subarray(5) };
	}
}

const handshakeKey = async (suite, psk, ee, h) => suite.cipher(await suite.hkdf(ee, psk, concat(utf8(`${PROTOCOL} hello\0`), h), 32));
async function sessionKeys(suite, psk, ee, es, h) {
	const raw = await suite.hkdf(concat(ee, es), psk, concat(utf8(`${PROTOCOL} keys\0`), h), 64);
	return [await suite.cipher(raw.subarray(0, 32)), await suite.cipher(raw.subarray(32))];
}

/** 收到的帧排队处理：解密是异步的，次序不能乱 */
function inOrder(handle, fail) {
	let last = Promise.resolve();
	let dead = false;
	return (data) => {
		last = last.then(() => (dead ? undefined : handle(data))).catch((err) => {
			if (dead) return;
			dead = true;
			fail(err);
		});
	};
}

// ───────────────────────────── 手机这一头 ─────────────────────────────

class Headers {
	#map = new Map();
	constructor(init = {}) {
		for (const [name, value] of Object.entries(init)) this.#map.set(name.toLowerCase(), value);
	}
	get(name) {
		const v = this.#map.get(name.toLowerCase());
		return v === undefined ? null : String(v);
	}
	/** set-cookie 可能有好几条 */
	list(name) {
		const v = this.#map.get(name.toLowerCase());
		return v === undefined ? [] : [v].flat();
	}
	entries() {
		return [...this.#map];
	}
}

/** 够用的 Response：React Native 自带的那个不支持流 */
class TunnelResponse {
	#body;
	constructor(status, headers, body) {
		this.status = status;
		this.ok = status >= 200 && status < 300;
		this.headers = new Headers(headers);
		this.#body = body;
	}
	/** 原样的字节流；压缩过的不解 */
	get body() {
		return { getReader: () => this.#body };
	}
	async #bytes() {
		const parts = [];
		for (;;) {
			const { done, value } = await this.#body.read();
			if (done) break;
			parts.push(value);
		}
		const bytes = concat(...parts);
		if (this.headers.get("content-encoding") !== "gzip") return bytes;
		return new Uint8Array(await new Response(new Blob([bytes]).stream().pipeThrough(new DecompressionStream("gzip"))).arrayBuffer());
	}
	async arrayBuffer() {
		const bytes = await this.#bytes();
		return bytes.buffer.slice(bytes.byteOffset, bytes.byteOffset + bytes.length);
	}
	text = async () => decoder.decode(await this.#bytes());
	json = async () => JSON.parse(await this.text());
	blob = async () => new Blob([await this.#bytes()], { type: this.headers.get("content-type") ?? "" });
}

/** 一条响应体：到了就放着，读的人来取 */
class Incoming {
	#chunks = [];
	#waiting = [];
	#ended = false;
	#error;
	push(chunk) {
		const next = this.#waiting.shift();
		if (next) next.resolve({ done: false, value: chunk });
		else this.#chunks.push(chunk);
	}
	end(error) {
		if (this.#ended) return;
		this.#ended = true;
		this.#error = error;
		for (const { resolve, reject } of this.#waiting.splice(0)) error ? reject(error) : resolve({ done: true, value: undefined });
	}
	read() {
		if (this.#chunks.length) return Promise.resolve({ done: false, value: this.#chunks.shift() });
		if (this.#ended) return this.#error ? Promise.reject(this.#error) : Promise.resolve({ done: true, value: undefined });
		return new Promise((resolve, reject) => this.#waiting.push({ resolve, reject }));
	}
	cancel() {
		this.#chunks = [];
		this.abort?.();
		return Promise.resolve();
	}
	releaseLock() {}
}

export class TunnelError extends Error {
	name = "TunnelError";
}
const aborted = () => Object.assign(new Error("aborted"), { name: "AbortError" });

class Tunnel {
	#socket;
	#channel;
	#streams = new Map();
	#next = 1;
	#ping;
	#idle;
	#heard = Date.now();
	closed = false;
	onclose = () => {};

	constructor(socket) {
		this.#socket = socket;
	}

	static open({ address, suite, WebSocket = globalThis.WebSocket, timeoutMs = HANDSHAKE_MS }) {
		const target = parseAddress(address);
		if (!target) return Promise.reject(new TunnelError("address"));
		return new Promise((resolve, reject) => {
			let tunnel;
			let done = false;
			const fail = (why) => {
				clearTimeout(timer);
				if (!done) reject(new TunnelError(why));
				done = true;
				tunnel?.close(why);
			};
			const timer = setTimeout(() => fail("timeout"), timeoutMs);
			(async () => {
				const secret = fromBase64url(target.key);
				const psk = secret.subarray(0, 16);
				const url = await socketUrl(suite, target);
				const mine = await suite.generate();
				if (done) return;
				const socket = new WebSocket(url);
				socket.binaryType = "arraybuffer";
				tunnel = new Tunnel(socket);
				const hello = concat(new Uint8Array([VERSION]), mine.pub);
				let step = 0;
				const handle = inOrder(async (data) => {
					if (step === 0) {
						if (data.length !== 1 + POINT + POINT + TAG || data[0] !== VERSION) throw new Error("hello");
						const theirs = data.subarray(1, 1 + POINT);
						const sealed = data.subarray(1 + POINT);
						const h1 = await suite.sha256(concat(utf8(PROTOCOL), hello, theirs));
						const ee = await suite.agree(mine.secret, theirs);
						const pub = await (await handshakeKey(suite, psk, ee, h1)).open(new Uint8Array(12), sealed);
						// 指纹对不上就不是配对的那台电脑
						if (!same((await suite.sha256(pub)).subarray(0, 16), secret.subarray(16))) throw new Error("identity");
						const [out, incoming] = await sessionKeys(suite, psk, ee, await suite.agree(mine.secret, pub), await suite.sha256(concat(h1, sealed)));
						tunnel.#channel = new Channel((bytes) => socket.readyState === 1 && socket.send(bytes), out, incoming);
						step = 1;
						return;
					}
					const frame = await tunnel.#channel.read(data);
					if (step === 1) {
						if (frame.type !== FRAME.READY) throw new Error("ready");
						step = 2;
						clearTimeout(timer);
						done = true;
						tunnel.#start();
						return resolve(tunnel);
					}
					tunnel.#receive(frame);
				}, (err) => fail(err.message));
				socket.onopen = () => socket.send(hello);
				socket.onmessage = ({ data }) => {
					tunnel.#heard = Date.now();
					if (typeof data !== "string") handle(new Uint8Array(data));
				};
				socket.onerror = () => fail("network");
				socket.onclose = () => fail("closed");
			})().catch((err) => fail(err.message));
		});
	}

	#start() {
		// 中转自己回答 ping，不惊动电脑；两次没动静就当断了，手机换网时系统常常不报
		this.#ping = setInterval(() => {
			if (Date.now() - this.#heard > PING_MS * 2.5) return this.close("silent");
			if (this.#socket.readyState === 1) this.#socket.send("ping");
		}, PING_MS);
		this.#settle();
	}
	/** 没有在用的请求了，过一会儿就挂断 */
	#settle() {
		clearTimeout(this.#idle);
		if (this.#streams.size === 0) this.#idle = setTimeout(() => this.close("idle"), IDLE_MS);
	}
	#finish(id) {
		this.#streams.delete(id);
		if (!this.closed) this.#settle();
	}

	#receive({ type, id, payload }) {
		const stream = this.#streams.get(id);
		if (!stream) return;
		if (type === FRAME.HEAD) {
			const { status, headers } = parse(payload);
			stream.head(new TunnelResponse(status, headers, stream.body));
		} else if (type === FRAME.BODY) {
			stream.body.push(payload);
			stream.unacked += payload.length;
			if (stream.unacked >= ACK_EVERY) {
				const n = new Uint8Array(4);
				new DataView(n.buffer).setUint32(0, stream.unacked);
				stream.unacked = 0;
				void this.#channel.write(FRAME.ACK, id, n);
			}
		} else if (type === FRAME.END) {
			stream.body.end();
			this.#finish(id);
		} else if (type === FRAME.CANCEL) {
			const err = new TunnelError("cancelled");
			stream.fail(err);
			this.#finish(id);
		}
	}

	/** 和 fetch 一样用；body 只收字符串或字节 */
	fetch(path, { method = "GET", headers = {}, body, signal } = {}) {
		return new Promise((resolve, reject) => {
			if (signal?.aborted) return reject(aborted());
			if (this.closed) return reject(new TunnelError("closed"));
			const id = this.#next++;
			const incoming = new Incoming();
			const stop = () => {
				if (!this.#streams.has(id)) return;
				void this.#channel.write(FRAME.CANCEL, id);
				fail(aborted());
				this.#finish(id);
			};
			const fail = (err) => {
				signal?.removeEventListener("abort", stop);
				incoming.end(err);
				reject(err);
			};
			incoming.abort = stop;
			signal?.addEventListener("abort", stop, { once: true });
			this.#streams.set(id, { body: incoming, unacked: 0, head: resolve, fail });
			clearTimeout(this.#idle);
			const bytes = typeof body === "string" ? utf8(body) : body;
			const send = {};
			for (const [name, value] of Object.entries(headers)) if (value !== undefined) send[name.toLowerCase()] = value;
			if (bytes || !/^(GET|HEAD)$/.test(method)) send["content-length"] = String(bytes?.length ?? 0);
			void this.#channel.write(FRAME.REQUEST, id, json({ method, path, headers: send }));
			for (let at = 0; bytes && at < bytes.length; at += CHUNK) void this.#channel.write(FRAME.BODY, id, bytes.subarray(at, at + CHUNK));
			void this.#channel.write(FRAME.END, id);
		});
	}

	close(reason = "closed") {
		if (this.closed) return;
		this.closed = true;
		clearInterval(this.#ping);
		clearTimeout(this.#idle);
		for (const stream of this.#streams.values()) stream.fail(new TunnelError(reason));
		this.#streams.clear();
		try {
			this.#socket.close();
		} catch {
			// 还没连上就关：有的实现会抛
		}
		this.onclose(reason);
	}
}
export const openTunnel = (options) => Tunnel.open(options);

/** 网页的登录靠 cookie；页面不在电脑的域名下，所以隧道自己替它存着 */
export function createJar(saved = {}, onChange = () => {}) {
	const values = new Map(Object.entries(saved));
	return {
		header: () => [...values].map(([k, v]) => `${k}=${v}`).join("; "),
		take(lines) {
			for (const line of lines) {
				const [pair, ...rest] = line.split(";");
				const at = pair.indexOf("=");
				if (at < 1) continue;
				if (rest.some((a) => /^\s*max-age=0\s*$/i.test(a))) values.delete(pair.slice(0, at).trim());
				else values.set(pair.slice(0, at).trim(), pair.slice(at + 1).trim());
			}
			if (lines.length) onChange(Object.fromEntries(values));
		},
	};
}

/** 按地址共用隧道，断了下一次请求再连。返回的函数收 `${地址}${路径}` */
export function createTunnelFetch({ suite, WebSocket, jar }) {
	const open = new Map();
	const get = (base) => {
		const known = open.get(base);
		if (known) return known;
		const opening = openTunnel({ address: base, suite, WebSocket }).then((tunnel) => {
			tunnel.onclose = () => open.get(base) === opening && open.delete(base);
			return tunnel;
		});
		open.set(base, opening);
		opening.catch(() => open.get(base) === opening && open.delete(base));
		return opening;
	};
	const send = async (url, init = {}) => {
		const target = parseAddress(url);
		if (!target) throw new TunnelError("address");
		const abort = new Promise((_, reject) => init.signal?.addEventListener("abort", () => reject(aborted()), { once: true }));
		const tunnel = await Promise.race([get(target.base), abort]);
		const cookie = jar?.header();
		const res = await tunnel.fetch(target.path || "/", { ...init, headers: { ...init.headers, ...(cookie ? { cookie } : {}) } });
		jar?.take(res.headers.list("set-cookie"));
		return res;
	};
	send.close = () => {
		for (const opening of open.values()) opening.then((t) => t.close(), () => {});
		open.clear();
	};
	return send;
}

// ───────────────────────────── 电脑这一头 ─────────────────────────────

/**
 * 接一条线。identity = { psk, pub, secret }；onRequest({ method, path, headers }, stream) 处理一个请求，
 * stream 上有 head/write/end/cancel 可以回话，onbody/onend/oncancel/onroom 由处理方填。
 * 返回 { receive(data), closed() }，由拿着 socket 的人把收到的东西喂进来。
 */
export function acceptTunnel({ suite, identity, send, close, onReady = () => {}, onRequest, maxStreams = 64 }) {
	const streams = new Map();
	let channel;
	let ready = false;
	const timer = setTimeout(() => close("handshake"), HANDSHAKE_MS);
	timer.unref?.();

	async function shake(hello) {
		if (hello.length !== 1 + POINT || hello[0] !== VERSION) throw new Error("hello");
		const theirs = hello.subarray(1);
		const mine = await suite.generate();
		const h1 = await suite.sha256(concat(utf8(PROTOCOL), hello, mine.pub));
		const ee = await suite.agree(mine.secret, theirs);
		const sealed = await (await handshakeKey(suite, identity.psk, ee, h1)).seal(new Uint8Array(12), identity.pub);
		const [incoming, out] = await sessionKeys(suite, identity.psk, ee, await suite.agree(identity.secret, theirs), await suite.sha256(concat(h1, sealed)));
		send(concat(new Uint8Array([VERSION]), mine.pub, sealed));
		channel = new Channel(send, out, incoming);
		await channel.write(FRAME.READY, 0, json({ version: VERSION }));
	}

	function begin(id, head) {
		if (streams.has(id)) throw new Error("stream");
		if (streams.size >= maxStreams) return void channel.write(FRAME.CANCEL, id);
		let unacked = 0;
		const live = () => streams.get(id) === stream;
		const stream = {
			onbody: () => {}, onend: () => {}, oncancel: () => {}, onroom: () => {},
			head: (status, headers) => live() && void channel.write(FRAME.HEAD, id, json({ status, headers })),
			/** 返回 false：对方还没跟上，等 onroom 再写 */
			write(bytes) {
				if (!live()) return false;
				for (let at = 0; at < bytes.length; at += CHUNK) void channel.write(FRAME.BODY, id, bytes.subarray(at, at + CHUNK));
				unacked += bytes.length;
				return unacked < WINDOW;
			},
			acked(n) {
				const full = unacked >= WINDOW;
				unacked = Math.max(0, unacked - n);
				if (full && unacked < WINDOW) stream.onroom();
			},
			end() {
				if (!live()) return;
				streams.delete(id);
				void channel.write(FRAME.END, id);
			},
			cancel() {
				if (!live()) return;
				streams.delete(id);
				void channel.write(FRAME.CANCEL, id);
			},
		};
		streams.set(id, stream);
		onRequest(head, stream);
	}

	const receive = inOrder(async (data) => {
		if (!channel) return shake(data);
		const { type, id, payload } = await channel.read(data);
		if (!ready) {
			// 第一帧解得开，说明对方知道口令
			ready = true;
			clearTimeout(timer);
			onReady();
		}
		if (type === FRAME.REQUEST) return begin(id, parse(payload));
		const stream = streams.get(id);
		if (!stream) return;
		if (type === FRAME.BODY) stream.onbody(payload);
		else if (type === FRAME.END) stream.onend();
		else if (type === FRAME.ACK) stream.acked(new DataView(payload.buffer, payload.byteOffset).getUint32(0));
		else if (type === FRAME.CANCEL) {
			streams.delete(id);
			stream.oncancel();
		}
	}, (err) => close(err.message));

	return {
		receive: (data) => {
			if (typeof data === "string") return void (data === "ping" && send("pong"));
			receive(data);
		},
		closed() {
			clearTimeout(timer);
			for (const stream of streams.values()) stream.oncancel();
			streams.clear();
		},
	};
}
