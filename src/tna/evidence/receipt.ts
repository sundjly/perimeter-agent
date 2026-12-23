/**
 * 收据：一次检查查了哪一份内容、结论是什么。开放格式，见 docs/receipt.md。
 * id 是其余内容的哈希：事后改了一处看得出来。它不是签名，证明不了是谁跑的；真正的证明是在同一棵树上再跑一遍。
 */
import { existsSync, readdirSync, readFileSync, statSync } from "node:fs";
import { dirname, join, resolve } from "node:path";
import { canonicalJson, sha256 } from "../db.ts";
import { tnaDir, writeAtomic } from "./local.ts";

export interface Claim { what: string; command?: string; result: "proven" | "disproven" | "unproven"; detail?: string; at?: { file: string; line: number }[] }
export interface Receipt {
	format: "tna-receipt";
	v: 1;
	id: string;
	prev: string | null;
	at: string;
	tool: { name: string; version: string };
	subject: { base: string; tree: string };
	/** 默认不写：原话里可能有密钥，而收据是拿来给别人看的 */
	asked?: string;
	claims: Claim[];
	approved: { finding: string; by: string; at: string; why: string }[];
	verdict: "ok" | "unwatched" | "bent" | "not_run";
}

export const idOf = ({ id: _, ...body }: Partial<Receipt>): string => sha256(canonicalJson(body));
export const intact = (receipt: Receipt): boolean => receipt.id === idOf(receipt);

const HEX = /^[0-9a-f]{40,64}$/;
/** 别人给的文件：先认清形状，里面的值才拿去用 */
export function parse(text: string): Receipt | undefined {
	try {
		const r = JSON.parse(text) as Receipt;
		const ok = r !== null && typeof r === "object" && r.format === "tna-receipt" && r.v === 1 && typeof r.id === "string" && (r.prev === null || HEX.test(r.prev)) && typeof r.at === "string"
			&& typeof r.tool?.name === "string" && typeof r.tool.version === "string" && HEX.test(r.subject?.base) && HEX.test(r.subject.tree) && typeof r.verdict === "string"
			&& Array.isArray(r.claims) && r.claims.every((c) => typeof c?.what === "string" && typeof c.result === "string" && (c.command === undefined || typeof c.command === "string") && (c.detail === undefined || typeof c.detail === "string") && (c.at === undefined || Array.isArray(c.at)))
			&& Array.isArray(r.approved) && r.approved.every((a) => typeof a?.by === "string" && typeof a.why === "string");
		return ok ? r : undefined;
	} catch {
		return undefined;
	}
}

const store = (root: string): string => join(tnaDir(root), "receipts");
const read = (path: string): Receipt | undefined => {
	try {
		return parse(readFileSync(path, "utf8"));
	} catch {
		return undefined;
	}
};

export function save(root: string, body: Omit<Receipt, "id" | "prev">): Receipt {
	const dir = store(root);
	let last: string | null = null;
	try {
		const text = readFileSync(join(dir, "last"), "utf8").trim();
		if (HEX.test(text)) last = text;
	} catch {
		// 第一张
	}
	const rest = { ...body, prev: last };
	const receipt = { ...rest, id: idOf(rest) } as Receipt;
	writeAtomic(join(dir, `${receipt.id}.json`), `${JSON.stringify(receipt, null, 2)}\n`);
	writeAtomic(join(dir, "last"), `${receipt.id}\n`);
	return receipt;
}

/** ref：空着 = 最近一张；本机的编号开头几位；或者一个文件。ours = 是本机记下的 */
export function find(root: string, ref?: string): { receipt: Receipt; path: string; ours: boolean } | string {
	const dir = store(root);
	let path: string;
	if (ref !== undefined && existsSync(ref) && statSync(ref).isFile()) path = resolve(ref);
	else {
		let name = ref;
		if (name === undefined) {
			try {
				name = readFileSync(join(dir, "last"), "utf8").trim();
			} catch {
				return "还没有收据：先运行一次 tna check";
			}
		}
		const hits = /^[0-9a-f]{4,64}$/.test(name) && existsSync(dir) ? readdirSync(dir).filter((f) => f.startsWith(name) && f.endsWith(".json")) : [];
		if (hits.length !== 1) return hits.length ? `不止一张收据以 ${name} 开头，请多写几位` : `找不到这张收据：${name}`;
		path = join(dir, hits[0]!);
	}
	const receipt = read(path);
	return receipt ? { receipt, path, ours: dirname(path) === dir } : `读不了这张收据：${path}`;
}

/** 顺着 prev 往回核对。别处来的收据，这里没有它前面的那些，只能说没法核对 */
export function chain(root: string, receipt: Receipt, ours: boolean): { length: number; broken?: string; unknown?: true } {
	const seen = new Set<string>();
	let prev = receipt.prev;
	while (prev !== null) {
		const path = join(store(root), `${prev}.json`);
		if (!existsSync(path)) return ours ? { length: seen.size, broken: prev } : { length: seen.size, unknown: true };
		const before = read(path);
		if (!before || before.id !== prev || !intact(before) || seen.has(prev)) return { length: seen.size, broken: prev };
		seen.add(prev);
		prev = before.prev;
	}
	return { length: seen.size };
}
