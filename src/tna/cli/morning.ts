/** `tna morning`：昨晚修好的一件件摆在浏览器里，留或扔。只听本机，网址里带一次性的钥匙。 */
import { randomBytes, timingSafeEqual } from "node:crypto";
import { existsSync, readFileSync } from "node:fs";
import { createServer, type IncomingMessage } from "node:http";
import type { AddressInfo } from "node:net";
import { join } from "node:path";
import { currentLang } from "../../../web/tna/i18n.js";
import { drop, keep, type Night, nightsDir } from "./tonight.ts";

const PAGE = join(import.meta.dirname, "morning.html");

export function morningPage(root: string, night: Night, live: string, nonce: string): string {
	const shelf = join(nightsDir(root), night.id);
	const show = (id: string, file: string | undefined, side: string): Record<string, string> => {
		if (!file) return {};
		return file.endsWith(".png") ? { [`${side}Src`]: `pic/${id}/${file}` } : { [`${side}Text`]: existsSync(join(shelf, id, file)) ? readFileSync(join(shelf, id, file), "utf8").slice(0, 20_000) : "" };
	};
	const data = {
		id: night.id, lang: currentLang(), live, people: night.people, snagCount: night.snags.length,
		cards: night.cards.map((c) => ({ ...c, ...show(c.id, c.before, "before"), ...show(c.id, c.after, "after") })),
	};
	// 内容来自 agent，不能让它提前结束这段脚本
	return readFileSync(PAGE, "utf8").replaceAll("NONCE", nonce).replace('{"cards":[]}', () => JSON.stringify(data).replaceAll("<", "\\u003c"));
}

const body = async (req: IncomingMessage): Promise<Record<string, unknown>> => {
	let text = "";
	for await (const chunk of req) if ((text += String(chunk)).length > 4096) throw new Error("too long");
	return JSON.parse(text) as Record<string, unknown>;
};

export interface Morning { url: string; /** 每一件都有了答案 */ done: Promise<void>; close(): void }

export async function serveMorning(root: string, night: Night): Promise<Morning> {
	const key = randomBytes(18).toString("base64url");
	const same = (given: string) => given.length === key.length && timingSafeEqual(Buffer.from(given), Buffer.from(key));
	let finish = () => {};
	const done = new Promise<void>((r) => { finish = r; });
	const nonce = randomBytes(16).toString("base64");
	const server = createServer((req, res) => {
		const send = (status: number, type: string, content: string | Buffer) => void res.writeHead(status, {
			"content-type": type, "cache-control": "no-store", "x-content-type-options": "nosniff", "referrer-policy": "no-referrer",
			"content-security-policy": `default-src 'none'; img-src 'self'; style-src 'nonce-${nonce}'; script-src 'nonce-${nonce}'; connect-src 'self'; frame-ancestors 'none'`,
		}).end(content);
		void (async () => {
			const [, given = "", ...rest] = (req.url ?? "").split("?")[0]!.split("/");
			if (!same(given)) return send(404, "text/plain", "");
			const path = rest.join("/");
			if (req.method === "GET" && path === "") return send(200, "text/html; charset=utf-8", morningPage(root, night, key, nonce));
			const pic = /^pic\/(\d+)\/(before|after)\.png$/.exec(path);
			if (req.method === "GET" && pic) {
				const file = join(nightsDir(root), night.id, pic[1]!, `${pic[2]}.png`);
				return existsSync(file) ? send(200, "image/png", readFileSync(file)) : send(404, "text/plain", "");
			}
			if (req.method === "POST" && path === "act" && req.headers["x-tna"] === key) {
				const { id, state, why } = await body(req);
				const card = night.cards.find((c) => c.id === id && c.state === "new");
				if (!card || (state !== "kept" && state !== "dropped")) return send(400, "application/json", '{"ok":false,"why":""}');
				const said = state === "kept" ? keep(root, night, card.id) : (drop(root, night, card.id, String(why ?? "")), { ok: true });
				answered.add(card.id);
				send(200, "application/json", JSON.stringify(said));
				if (night.cards.every((c) => c.state !== "new" || answered.has(c.id))) finish();
				return;
			}
			send(404, "text/plain", "");
		})().catch(() => send(400, "text/plain", ""));
	});
	const answered = new Set<string>();
	await new Promise<void>((r) => server.listen(0, "127.0.0.1", r));
	return { url: `http://127.0.0.1:${(server.address() as AddressInfo).port}/${key}/`, done, close: () => { server.close(); server.closeAllConnections(); } };
}
