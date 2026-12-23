/**
 * 二维码（ISO/IEC 18004）：只做字节模式、纠错等级 L 与 M、版本 1 到 20，配对链接用得到的就这些。
 * 浏览器画在画布上，命令行用半格字符打印，两边共用这一份。
 */

/** 每个版本：[纠错字数/块, 块数] × [L, M] */
const EC = {
	L: [[7, 1], [10, 1], [15, 1], [20, 1], [26, 1], [18, 2], [20, 2], [24, 2], [30, 2], [18, 4], [20, 4], [24, 4], [26, 4], [30, 4], [22, 6], [24, 6], [28, 6], [30, 6], [28, 7], [28, 8]],
	M: [[10, 1], [16, 1], [26, 1], [18, 2], [24, 2], [16, 4], [18, 4], [22, 4], [22, 5], [26, 5], [30, 5], [22, 8], [22, 9], [24, 9], [24, 10], [28, 10], [28, 11], [26, 13], [26, 14], [26, 16]],
};
const LEVEL_BITS = { L: 1, M: 0 };

const EXP = new Uint8Array(512);
const LOG = new Uint8Array(256);
for (let i = 0, x = 1; i < 255; i++) {
	EXP[i] = EXP[i + 255] = x;
	LOG[x] = i;
	x = (x << 1) ^ (x & 0x80 ? 0x11d : 0);
}
const mul = (a, b) => (a && b ? EXP[LOG[a] + LOG[b]] : 0);

function generator(degree) {
	let poly = [1];
	for (let i = 0; i < degree; i++) {
		const next = new Array(poly.length + 1).fill(0);
		poly.forEach((c, j) => {
			next[j] ^= c;
			next[j + 1] ^= mul(c, EXP[i]);
		});
		poly = next;
	}
	return poly.slice(1);
}
function remainder(data, gen) {
	const out = new Array(gen.length).fill(0);
	for (const byte of data) {
		const factor = byte ^ out.shift();
		out.push(0);
		gen.forEach((g, i) => (out[i] ^= mul(g, factor)));
	}
	return out;
}

/** 数据区能放的模块数，再换成字节 */
function rawBytes(version) {
	let bits = (16 * version + 128) * version + 64;
	if (version >= 2) {
		const n = Math.floor(version / 7) + 2;
		bits -= (25 * n - 10) * n - 55;
		if (version >= 7) bits -= 36;
	}
	return Math.floor(bits / 8);
}
function alignment(version) {
	if (version === 1) return [];
	const n = Math.floor(version / 7) + 2;
	const step = Math.ceil((version * 4 + 4) / (n * 2 - 2)) * 2;
	const out = [6];
	for (let pos = version * 4 + 10; out.length < n; pos -= step) out.splice(1, 0, pos);
	return out;
}

const MASKS = [
	(r, c) => (r + c) % 2 === 0, (r) => r % 2 === 0, (_, c) => c % 3 === 0, (r, c) => (r + c) % 3 === 0,
	(r, c) => (Math.floor(r / 2) + Math.floor(c / 3)) % 2 === 0, (r, c) => ((r * c) % 2) + ((r * c) % 3) === 0,
	(r, c) => (((r * c) % 2) + ((r * c) % 3)) % 2 === 0, (r, c) => (((r + c) % 2) + ((r * c) % 3)) % 2 === 0,
];

function codewords(bytes, version, level) {
	const [ec, blocks] = EC[level][version - 1];
	const total = rawBytes(version);
	const capacity = total - ec * blocks;
	const bits = [];
	const put = (value, n) => {
		for (let i = n - 1; i >= 0; i--) bits.push((value >>> i) & 1);
	};
	put(4, 4);
	put(bytes.length, version < 10 ? 8 : 16);
	for (const b of bytes) put(b, 8);
	put(0, Math.min(4, capacity * 8 - bits.length));
	put(0, (8 - (bits.length % 8)) % 8);
	const data = [];
	for (let i = 0; i < bits.length; i += 8) data.push(parseInt(bits.slice(i, i + 8).join(""), 2));
	for (let pad = 0xec; data.length < capacity; pad ^= 0xec ^ 0x11) data.push(pad);

	const short = Math.floor(total / blocks) - ec;
	const longFrom = blocks - (total % blocks);
	const gen = generator(ec);
	const parts = [];
	for (let i = 0, at = 0; i < blocks; i++) {
		const len = short + (i >= longFrom ? 1 : 0);
		const chunk = data.slice(at, (at += len));
		parts.push({ chunk, ecc: remainder(chunk, gen) });
	}
	const out = [];
	for (let i = 0; i <= short; i++) for (const { chunk } of parts) if (i < chunk.length) out.push(chunk[i]);
	for (let i = 0; i < ec; i++) for (const { ecc } of parts) out.push(ecc[i]);
	return out;
}

function penalty(m) {
	const n = m.length;
	let score = 0;
	const lines = (at) => {
		for (let i = 0; i < n; i++) {
			let run = 1;
			let text = at(i, 0) ? "1" : "0";
			for (let j = 1; j < n; j++) {
				text += at(i, j) ? "1" : "0";
				if (at(i, j) === at(i, j - 1)) {
					run++;
					if (run === 5) score += 3;
					else if (run > 5) score++;
				} else run = 1;
			}
			for (let k = text.indexOf("1011101"); k >= 0; k = text.indexOf("1011101", k + 1)) {
				if (text.slice(Math.max(0, k - 4), k).endsWith("0000") || text.slice(k + 7, k + 11) === "0000") score += 40;
			}
		}
	};
	lines((r, c) => m[r][c]);
	lines((c, r) => m[r][c]);
	let dark = 0;
	for (let r = 0; r < n; r++) {
		for (let c = 0; c < n; c++) {
			if (m[r][c]) dark++;
			if (r && c && m[r][c] === m[r - 1][c] && m[r][c] === m[r][c - 1] && m[r][c] === m[r - 1][c - 1]) score += 3;
		}
	}
	return score + Math.floor(Math.abs((dark * 20) / (n * n) - 10)) * 10;
}

/** 返回布尔方阵（真 = 深色），不含留白 */
export function qrMatrix(text, level = "M") {
	const bytes = new TextEncoder().encode(text);
	let version = 1;
	while (version <= 20) {
		const [ec, blocks] = EC[level][version - 1];
		if (bytes.length * 8 + 4 + (version < 10 ? 8 : 16) <= (rawBytes(version) - ec * blocks) * 8) break;
		version++;
	}
	if (version > 20) throw new RangeError("QR content too long");

	const size = version * 4 + 17;
	const base = Array.from({ length: size }, () => new Array(size).fill(undefined));
	const set = (r, c, dark) => {
		if (r >= 0 && c >= 0 && r < size && c < size) base[r][c] = dark;
	};
	for (let i = 0; i < size; i++) base[6][i] = base[i][6] = i % 2 === 0;
	for (const [r, c] of [[3, 3], [3, size - 4], [size - 4, 3]]) {
		for (let dr = -4; dr <= 4; dr++) for (let dc = -4; dc <= 4; dc++) {
			const ring = Math.max(Math.abs(dr), Math.abs(dc));
			set(r + dr, c + dc, ring !== 2 && ring !== 4);
		}
	}
	const centers = alignment(version);
	const last = centers.length - 1;
	centers.forEach((r, i) => centers.forEach((c, j) => {
		if ((i === 0 && j === 0) || (i === 0 && j === last) || (i === last && j === 0)) return;
		for (let dr = -2; dr <= 2; dr++) for (let dc = -2; dc <= 2; dc++) set(r + dr, c + dc, Math.max(Math.abs(dr), Math.abs(dc)) !== 1);
	}));
	if (version >= 7) {
		let rem = version;
		for (let i = 0; i < 12; i++) rem = (rem << 1) ^ ((rem >>> 11) * 0x1f25);
		const bits = (version << 12) | rem;
		for (let i = 0; i < 18; i++) {
			const [a, b] = [size - 11 + (i % 3), Math.floor(i / 3)];
			base[a][b] = base[b][a] = ((bits >>> i) & 1) === 1;
		}
	}
	const format = (m, mask) => {
		const data = (LEVEL_BITS[level] << 3) | mask;
		let rem = data;
		for (let i = 0; i < 10; i++) rem = (rem << 1) ^ ((rem >>> 9) * 0x537);
		const bits = ((data << 10) | rem) ^ 0x5412;
		const bit = (i) => ((bits >>> i) & 1) === 1;
		for (let i = 0; i <= 5; i++) m[i][8] = bit(i);
		m[7][8] = bit(6);
		m[8][8] = bit(7);
		m[8][7] = bit(8);
		for (let i = 9; i < 15; i++) m[8][14 - i] = bit(i);
		for (let i = 0; i < 8; i++) m[8][size - 1 - i] = bit(i);
		for (let i = 8; i < 15; i++) m[size - 15 + i][8] = bit(i);
		m[size - 8][8] = true;
	};
	format(base, 0);

	// 从右下角起，两列一组蛇形填入
	const path = [];
	for (let right = size - 1; right >= 1; right -= 2) {
		if (right === 6) right = 5;
		const upward = ((right + 1) & 2) === 0;
		for (let v = 0; v < size; v++) for (let j = 0; j < 2; j++) {
			const [r, c] = [upward ? size - 1 - v : v, right - j];
			if (base[r][c] === undefined) path.push([r, c]);
		}
	}
	const words = codewords(bytes, version, level);
	let best;
	for (let mask = 0; mask < 8; mask++) {
		const m = base.map((row) => row.slice());
		path.forEach(([r, c], i) => (m[r][c] = (((words[i >>> 3] ?? 0) >>> (7 - (i & 7))) & 1) === 1 !== MASKS[mask](r, c)));
		format(m, mask);
		const score = penalty(m);
		if (!best || score < best.score) best = { m, score };
	}
	return best.m;
}

/** 终端里两行并一行；深色模块留空，所以要在浅色块上印 —— 用反色保证深色终端也扫得出来 */
export function qrText(text, level = "L") {
	const m = qrMatrix(text, level);
	const at = (r, c) => m[r]?.[c] === true;
	const out = [];
	for (let r = -2; r < m.length + 2; r += 2) {
		let line = "";
		for (let c = -2; c < m.length + 2; c++) line += at(r, c) ? (at(r + 1, c) ? " " : "▄") : at(r + 1, c) ? "▀" : "█";
		out.push(line);
	}
	return out.join("\n");
}
