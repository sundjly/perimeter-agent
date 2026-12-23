/**
 * 不在电脑的域名下打开网页版：页面的代码、样式和数据全部经加密隧道从电脑取来，在这里拼成原来的样子。
 * 两处在用：中转上的网页（relay/public），和手机应用里嵌的网页（apps/mobile/src/platform/Frame.tsx）。
 */
import { createTunnelFetch, webSuite } from "./tunnel.js";

const IMPORT = /(\bfrom\s*|\bimport\s*)"(\.{1,2}\/[^"]+)"/g;

/** 模块之间用相对路径引用；放进 blob: 之后相对路径不成立，所以从最底层的开始换成 blob 地址 */
export function linkModules(files, toUrl) {
	const done = new Map();
	const link = (path) => {
		const known = done.get(path);
		if (known) return known;
		if (known === "") throw new Error(`circular import: ${path}`);
		if (!Object.hasOwn(files, path)) throw new Error(`missing module: ${path}`);
		done.set(path, "");
		const url = toUrl(files[path].replace(IMPORT, (_, keyword, to) => `${keyword}"${link(new URL(to, `https://tna.invalid${path}`).pathname)}"`), "text/javascript");
		done.set(path, url);
		return url;
	};
	return link;
}

/** 同源的路径走隧道，别的（blob:、https:）照旧。页面里的代码都用 fetch，不用另外改 */
export function tunnelled(address, tunnelFetch, plain = window.fetch.bind(window)) {
	return (input, init = {}) => (typeof input === "string" && /^\/(?!\/)/.test(input) ? tunnelFetch(`${address}${input}`, { ...init, headers: { "accept-encoding": "gzip", ...init.headers } }) : plain(input, init));
}

/** 电脑没换版本就用上次存下的；开头那一下省几百 KB */
async function loadApp(fetch, cache) {
	const saved = await cache?.get().catch(() => undefined);
	const res = await fetch("/tna/app.json", { headers: saved ? { "if-none-match": saved.etag } : {} });
	if (res.status === 304) return saved.app;
	if (!res.ok) throw new Error(`HTTP ${res.status}`);
	const app = await res.json();
	await cache?.set({ etag: res.headers.get("etag"), app }).catch(() => {});
	return app;
}

export async function openApp({ address, jar, cache, page = "index", app, before }) {
	const fetch = tunnelled(address, createTunnelFetch({ suite: webSuite(), jar }));
	await before?.(fetch);
	const { files } = app ?? await loadApp(fetch, cache);
	window.fetch = fetch;
	const url = (text, type) => URL.createObjectURL(new Blob([text], { type }));
	const doc = new DOMParser().parseFromString(files[`/tna/${page}.html`], "text/html");
	const scripts = [...doc.querySelectorAll("script[src]")].map((el) => el.getAttribute("src"));
	for (const { name, value } of doc.documentElement.attributes) document.documentElement.setAttribute(name, value);
	document.title = doc.title;
	const styles = [...doc.querySelectorAll('link[rel="stylesheet"]')].map((el) => new Promise((done) => {
		const link = document.createElement("link");
		link.rel = "stylesheet";
		link.onload = link.onerror = done;
		link.href = url(files[el.getAttribute("href")], "text/css");
		document.head.append(link);
	}));
	await Promise.all(styles);
	for (const el of doc.querySelectorAll("script")) el.remove();
	for (const el of document.querySelectorAll("[data-shell]")) el.remove();
	document.body.replaceChildren(...doc.body.childNodes);
	const link = linkModules(files, url);
	for (const src of scripts) await import(link(src));
}
