/** 隧道要用的密码学，React Native 里没有 WebCrypto，用 noble 的纯 JS 实现。形状与 web/tna/tunnel.js 的 webSuite 一致。 */
import { gcm } from "@noble/ciphers/aes.js";
import { p256 } from "@noble/curves/nist.js";
import { hkdf } from "@noble/hashes/hkdf.js";
import { sha256 } from "@noble/hashes/sha2.js";
import type { Suite } from "../../../../web/tna/tunnel.js";

export function nobleSuite(random: (n: number) => Uint8Array): Suite {
	return {
		random,
		sha256: async (data) => sha256(data),
		async generate() {
			const secret = p256.utils.randomSecretKey(random(48));
			return { pub: p256.getPublicKey(secret, false), secret };
		},
		// 与 WebCrypto 一样只取横坐标；点不在曲线上会抛出
		agree: async (secret, pub) => p256.getSharedSecret(secret as Uint8Array, pub, true).slice(1),
		hkdf: async (ikm, salt, info, length) => hkdf(sha256, ikm, salt, info, length),
		cipher: async (key) => ({ seal: async (iv, data) => gcm(key, iv).encrypt(data), open: async (iv, data) => gcm(key, iv).decrypt(data) }),
	};
}
