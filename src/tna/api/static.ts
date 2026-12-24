import { createHash } from "node:crypto";
import { readdirSync, readFileSync, realpathSync, statSync } from "node:fs";
import type { IncomingMessage, ServerResponse } from "node:http";
import { extname, join, resolve, sep } from "node:path";

const MIME: Readonly<Record<string, string>> = {
	".html": "text/html; charset=utf-8", ".js": "text/javascript; charset=utf-8", ".css": "text/css; charset=utf-8",
	".json": "application/json; charset=utf-8", ".svg": "image/svg+xml", ".png": "image/png", ".ico": "image/x-icon",
	".webmanifest": "application/manifest+json",
};

const CSP = "default-src 'self'; form-action 'none'; base-uri 'none'; frame-ancestors 'none'";

function locate(root: string, pathname: string): string | undefined {
	let rel: string;
	if (pathname === "/" || pathname === "/tna" || pathname === "/tna/") rel = "index.html";
	else if (pathname === "/pair") rel = "pair.html";
	else if (pathname.startsWith("/tna/")) {
		try {
			rel = decodeURIComponent(pathname.slice(5));
		} catch {
			return undefined;
		}
	} else return undefined;
	// 点开头的段同时挡掉 ".."、"." 与隐藏文件
	if (rel.split("/").some((s) => s === "" || s.startsWith(".") || s.includes("\\") || s.includes("\0"))) return undefined;
	try {
		const realRoot = realpathSync(root);
		const file = realpathSync(resolve(join(realRoot, rel)));
		return file.startsWith(realRoot + sep) && statSync(file).isFile() && Object.hasOwn(MIME, extname(file)) ? file : undefined;
	} catch {
		return undefined;
	}
}

/** 界面的全部文本文件装成一份：经中转打开时一次取完，不用一个文件一个来回（web/tna/shell.js） */
function bundle(root: string): Buffer {
	const names = readdirSync(root, { recursive: true, encoding: "utf8" }).map((f) => f.split(sep).join("/")).filter((f) => /\.(html|js|css)$/.test(f) && f !== "sw.js").sort();
	return Buffer.from(JSON.stringify({ files: Object.fromEntries(names.map((f) => [`/tna/${f}`, readFileSync(join(root, f), "utf8")])) }));
}

export function serveStatic(root: string, req: IncomingMessage, res: ServerResponse, pathname: string): void {
	const whole = pathname === "/tna/app.json";
	const file = whole ? "app.json" : locate(root, pathname);
	if (!file) {
		res.writeHead(404, { "content-type": "text/plain; charset=utf-8" }).end("not found");
		return;
	}
	const body = whole ? bundle(root) : readFileSync(file);
	const etag = `"${createHash("sha256").update(body).digest("base64url").slice(0, 27)}"`;
	const headers = { "content-security-policy": CSP, "cache-control": "no-cache", etag };
	if (req.headers["if-none-match"] === etag) {
		res.writeHead(304, headers).end();
		return;
	}
	res.writeHead(200, { ...headers, "content-type": MIME[extname(file)]!, "content-length": body.length });
	res.end(req.method === "HEAD" ? undefined : body);
}
