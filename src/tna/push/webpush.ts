/** Web Push 的协议部分：VAPID 签名（RFC 8292）与消息加密（RFC 8291、8188），只用 node:crypto。 */
import { createCipheriv, createECDH, createPrivateKey, hkdfSync, type KeyObject, randomBytes, sign } from "node:crypto";

export interface PushKeys { p256dh: string; auth: string }
export interface Vapid { publicKey: string; key: KeyObject; subject: string }

const b64 = (b: Uint8Array | ArrayBuffer | string): string => Buffer.from(b as Uint8Array).toString("base64url");

/** 私钥是 32 字节标量的 base64url，与常见 web-push 工具生成的格式一致；公钥由它推出，不必另配 */
export function vapidFrom(privateKey: string, subject: string): Vapid {
	const d = Buffer.from(privateKey, "base64url");
	if (d.length !== 32) throw new Error("VAPID 私钥必须是 32 字节的 base64url");
	const ecdh = createECDH("prime256v1");
	ecdh.setPrivateKey(d);
	const point = ecdh.getPublicKey();
	const key = createPrivateKey({ format: "jwk", key: { kty: "EC", crv: "P-256", d: b64(d), x: b64(point.subarray(1, 33)), y: b64(point.subarray(33)) } });
	return { publicKey: b64(point), key, subject };
}

/** 本机模式不用配置：第一次启动时生成，存在自己的数据库里。subject 是推送服务出问题时的联系地址，用项目主页，不带用户的信息 */
export function localVapid(store: { meta(key: string): string | undefined; setMeta(key: string, value: string): void }): Vapid {
	let key = store.meta("vapid");
	if (!key) store.setMeta("vapid", key = generateVapidKey());
	return vapidFrom(key, "https://github.com/sundjly/perimeter-agent");
}

export function generateVapidKey(): string {
	const ecdh = createECDH("prime256v1");
	ecdh.generateKeys();
	// 前导零会被省掉，补齐到固定长度
	return b64(Buffer.concat([Buffer.alloc(32), ecdh.getPrivateKey()]).subarray(-32));
}

export function vapidHeader(vapid: Vapid, endpoint: string, now: number): string {
	const part = (v: object) => b64(JSON.stringify(v));
	const body = `${part({ typ: "JWT", alg: "ES256" })}.${part({ aud: new URL(endpoint).origin, exp: Math.floor(now / 1000) + 12 * 3600, sub: vapid.subject })}`;
	return `vapid t=${body}.${b64(sign("sha256", Buffer.from(body), { key: vapid.key, dsaEncoding: "ieee-p1363" }))}, k=${vapid.publicKey}`;
}

export function validKeys(keys: PushKeys): boolean {
	const point = Buffer.from(keys.p256dh, "base64url");
	return point.length === 65 && point[0] === 4 && Buffer.from(keys.auth, "base64url").length === 16;
}

const RECORD = 4096;

export function encryptPush(payload: string, keys: PushKeys): Buffer {
	const text = Buffer.from(payload, "utf8");
	if (text.length > RECORD - 103) throw new Error("推送内容过长");
	const theirs = Buffer.from(keys.p256dh, "base64url");
	const ecdh = createECDH("prime256v1");
	const ours = ecdh.generateKeys();
	const salt = randomBytes(16);
	const derive = (secret: Uint8Array, saltIn: Uint8Array, info: Uint8Array, length: number) => Buffer.from(hkdfSync("sha256", secret, saltIn, info, length));
	const ikm = derive(ecdh.computeSecret(theirs), Buffer.from(keys.auth, "base64url"), Buffer.concat([Buffer.from("WebPush: info\0"), theirs, ours]), 32);
	const cipher = createCipheriv("aes-128-gcm", derive(ikm, salt, Buffer.from("Content-Encoding: aes128gcm\0"), 16), derive(ikm, salt, Buffer.from("Content-Encoding: nonce\0"), 12));
	// 0x02 = 最后一条记录
	const sealed = Buffer.concat([cipher.update(Buffer.concat([text, Buffer.from([2])])), cipher.final(), cipher.getAuthTag()]);
	const head = Buffer.alloc(21);
	salt.copy(head);
	head.writeUInt32BE(RECORD, 16);
	head[20] = ours.length;
	return Buffer.concat([head, ours, sealed]);
}

/**
 * 订阅端点是浏览器给的，但经客户端转交，等于用户可控的出站地址：
 * 只放行各浏览器厂商的推送服务，否则登录用户就能让服务端去请求内网。
 */
const HOSTS = [/^fcm\.googleapis\.com$/, /^([a-z0-9-]+\.)*push\.services\.mozilla\.com$/, /^([a-z0-9-]+\.)+notify\.windows\.com$/, /^([a-z0-9-]+\.)*push\.apple\.com$/];

export function allowedEndpoint(endpoint: string): boolean {
	if (endpoint.length > 1024 || !URL.canParse(endpoint)) return false;
	const u = new URL(endpoint);
	return u.protocol === "https:" && u.port === "" && !u.username && !u.password && HOSTS.some((h) => h.test(u.hostname));
}
