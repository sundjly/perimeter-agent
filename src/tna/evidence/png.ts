/** 只为比对截图而写的 PNG 解码：8 位、非隔行。图来自浏览器，但内容由页面决定，尺寸要先核对再解压。 */
import { inflateSync } from "node:zlib";
import type { Region } from "./ports.ts";

const SIGNATURE = Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]);
const MAX_PIXELS = 40_000_000;
/** 颜色类型 → 每像素字节数 */
const CHANNELS: Readonly<Record<number, number>> = { 0: 1, 2: 3, 4: 2, 6: 4 };
/** 抗锯齿与编码误差内的差别不算变化 */
const TOLERANCE = 8;

export interface Image { width: number; height: number; channels: number; pixels: Buffer }

export function decodePng(input: Uint8Array): Image {
	const buf = Buffer.from(input.buffer, input.byteOffset, input.byteLength);
	if (!buf.subarray(0, 8).equals(SIGNATURE)) throw new Error("不是 PNG");
	let width = 0;
	let height = 0;
	let channels = 0;
	const data: Buffer[] = [];
	for (let at = 8; at + 8 <= buf.length;) {
		const length = buf.readUInt32BE(at);
		const type = buf.toString("latin1", at + 4, at + 8);
		const body = buf.subarray(at + 8, at + 8 + length);
		if (type === "IHDR") {
			width = body.readUInt32BE(0);
			height = body.readUInt32BE(4);
			channels = CHANNELS[body[9]!] ?? 0;
			if (body[8] !== 8 || !channels || body[12] !== 0) throw new Error("不支持的 PNG 格式");
			if (!width || !height || width * height > MAX_PIXELS) throw new Error("图片尺寸超出上限");
		} else if (type === "IDAT") data.push(body);
		else if (type === "IEND") break;
		at += 12 + length;
	}
	if (!width) throw new Error("PNG 不完整");
	const stride = width * channels;
	const raw = inflateSync(Buffer.concat(data), { maxOutputLength: (stride + 1) * height });
	if (raw.length !== (stride + 1) * height) throw new Error("PNG 不完整");
	const pixels = Buffer.allocUnsafe(stride * height);
	for (let y = 0; y < height; y++) {
		const filter = raw[y * (stride + 1)]!;
		const from = y * (stride + 1) + 1;
		const to = y * stride;
		for (let x = 0; x < stride; x++) {
			const left = x >= channels ? pixels[to + x - channels]! : 0;
			const up = y > 0 ? pixels[to + x - stride]! : 0;
			let add = 0;
			if (filter === 1) add = left;
			else if (filter === 2) add = up;
			else if (filter === 3) add = (left + up) >> 1;
			else if (filter === 4) {
				const corner = x >= channels && y > 0 ? pixels[to + x - stride - channels]! : 0;
				const p = left + up - corner;
				const a = Math.abs(p - left);
				const b = Math.abs(p - up);
				const c = Math.abs(p - corner);
				add = a <= b && a <= c ? left : b <= c ? up : corner;
			} else if (filter !== 0) throw new Error("PNG 不完整");
			pixels[to + x] = raw[from + x]! + add;
		}
	}
	return { width, height, channels, pixels };
}

const round = (n: number) => Math.round(n * 1e4) / 1e4;

/** 变了的像素占比与所在范围。尺寸不同时，多出来的部分全算变化；范围相对改动后的图 */
export function comparePng(before: Uint8Array, after: Uint8Array): { ratio: number; changed?: Region } {
	const a = decodePng(before);
	const b = decodePng(after);
	const width = Math.max(a.width, b.width);
	const height = Math.max(a.height, b.height);
	const colour = (image: Image) => Math.min(3, image.channels);
	const [ca, cb] = [colour(a), colour(b)];
	let count = 0;
	let left = width;
	let top = height;
	let right = -1;
	let bottom = -1;
	for (let y = 0; y < height; y++) {
		for (let x = 0; x < width; x++) {
			let same = x < a.width && x < b.width && y < a.height && y < b.height;
			if (same) {
				const i = (y * a.width + x) * a.channels;
				const j = (y * b.width + x) * b.channels;
				for (let c = 0; c < 3 && same; c++) {
					same = Math.abs(a.pixels[i + (ca === 3 ? c : 0)]! - b.pixels[j + (cb === 3 ? c : 0)]!) <= TOLERANCE;
				}
			}
			if (same) continue;
			count++;
			if (x < left) left = x;
			if (x > right) right = x;
			if (y < top) top = y;
			if (y > bottom) bottom = y;
		}
	}
	if (count === 0) return { ratio: 0 };
	// 变化极小也不能四舍五入成「没有变化」
	const ratio = Math.max(count / (width * height), 1e-6);
	const clamp = (n: number, max: number) => Math.min(n, max);
	return {
		ratio,
		changed: {
			x: round(clamp(left, b.width) / b.width), y: round(clamp(top, b.height) / b.height),
			w: round((clamp(right + 1, b.width) - clamp(left, b.width)) / b.width), h: round((clamp(bottom + 1, b.height) - clamp(top, b.height)) / b.height),
		},
	};
}
