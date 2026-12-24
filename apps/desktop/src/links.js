/** 地址与链接的判断：配对链接、tna:// 深链、哪些页面能留在窗口里。都是纯函数。 */

const v4 = (host) => {
	const parts = /^(\d{1,3})\.(\d{1,3})\.(\d{1,3})\.(\d{1,3})$/.exec(host)?.slice(1).map(Number);
	return parts?.every((n) => n <= 255) ? parts : undefined;
};
/** 自己网络里的地址才允许明文 http：回环、内网、Tailscale、.local 与单段主机名 */
export function privateHost(hostname) {
	const host = hostname.toLowerCase().replace(/^\[|\]$/g, "");
	const ip = v4(host);
	if (ip) {
		const [a, b] = ip;
		return a === 10 || a === 127 || (a === 172 && b >= 16 && b <= 31) || (a === 192 && b === 168) || (a === 100 && b >= 64 && b <= 127) || (a === 169 && b === 254);
	}
	if (host.includes(":")) return host === "::1" || /^f[cd]/.test(host) || /^fe[89ab]/.test(host);
	return /^[a-z0-9-]+(\.local|(\.[a-z0-9-]+)+\.ts\.net)?$/.test(host);
}

function origin(text) {
	const url = URL.canParse(text) ? new URL(text) : undefined;
	if (!url || !/^https?:$/.test(url.protocol) || url.username || url.password) return undefined;
	return url;
}

/** 端到端加密的地址：`relay:` 经中转，`e2e:` 直接连电脑；# 后面是钥匙（web/tna/tunnel.js） */
const TUNNEL = /^(relay|e2e):(https?:\/\/[^/#?@\s]+)#([A-Za-z0-9_-]{43})$/;
export const isTunnel = (text) => TUNNEL.test(text);
export const isRelay = (text) => isTunnel(text) && text.startsWith("relay:");
/** 给人看的：不带钥匙 */
export const shown = (text) => TUNNEL.exec(text)?.[2] ?? text;
/** 有了加密的走法，同一个地址的明文写法就不要了 */
export const tidy = (urls) => [...new Set(urls)].filter((u, _, all) => isTunnel(u) || !all.some((o) => o.startsWith("e2e:") && shown(o) === u));

/**
 * 认三种写法：二维码里的 http(s) 链接、tna://pair、光一个地址。
 * 返回 { urls, code?, name? }；看不懂返回 undefined；公网明文地址抛 insecure。
 * 链接里有 k（钥匙）时，内网地址换成加密的走法；r 是中转，空着表示链接自己的域名就是中转。
 */
export function parseTarget(input) {
	let text = input.trim();
	if (!text) return undefined;
	let urls;
	let code;
	let name;
	if (/^tna:/i.test(text)) {
		const url = URL.canParse(text) ? new URL(text) : undefined;
		if (!url || (url.hostname || url.pathname.replace(/^\/+/, "")) !== "pair") return undefined;
		urls = url.searchParams.getAll("url");
		code = url.searchParams.get("code") ?? undefined;
		name = url.searchParams.get("name") ?? undefined;
	} else {
		// 只写了主机：内网默认 http，其余默认 https
		if (!/^[a-z]+:\/\//i.test(text)) {
			const guess = origin(`http://${text}`);
			text = `${guess && privateHost(guess.hostname) ? "http" : "https"}://${text}`;
		}
		const url = origin(text);
		if (!url) return undefined;
		const params = new URLSearchParams(url.hash.slice(1));
		const key = /^[A-Za-z0-9_-]{43}$/.test(params.get("k") ?? "") ? params.get("k") : undefined;
		const relay = key && params.has("r") ? origin(params.get("r") || url.origin)?.origin : undefined;
		urls = [url.origin, ...params.getAll("u")].map((u) => origin(u)?.origin).filter((u) => u && u !== relay);
		if (key) urls = urls.map((u) => (u.startsWith("http:") ? `e2e:${u}#${key}` : u));
		if (relay) urls.push(`relay:${relay}#${key}`);
		code = params.get("c") ?? undefined;
		name = params.get("n") ?? undefined;
	}
	const origins = [...new Set(urls.map((u) => (isTunnel(u) ? u : origin(u)?.origin)).filter(Boolean))].slice(0, 6);
	if (origins.length === 0) return undefined;
	const safe = origins.filter((o) => isTunnel(o) || o.startsWith("https:") || privateHost(new URL(o).hostname));
	if (safe.length === 0) throw Object.assign(new Error("insecure"), { code: "insecure" });
	if (code !== undefined && !/^[0-9A-Za-z-]{8,20}$/.test(code)) code = undefined;
	return { urls: safe, ...(code ? { code } : {}), ...(name ? { name: name.slice(0, 60) } : {}) };
}

/** 走到哪都通的地址优先：https 与 Tailscale 在前，出门就断的内网地址在后。中转最后：能直连就不绕路 */
export function preferred(urls) {
	const rank = (text) => {
		if (isRelay(text)) return 3;
		const { protocol, hostname } = new URL(shown(text));
		return protocol === "https:" ? 0 : hostname.endsWith(".ts.net") || (/^100\./.test(hostname) && privateHost(hostname)) ? 1 : 2;
	};
	return [...urls].sort((a, b) => rank(a) - rank(b));
}

/** 配对码只放在 # 后面，不会进访问日志 */
export const pairUrl = (url, { code, name }) => `${url}/pair#${new URLSearchParams([["c", code], ...(name ? [["n", name]] : [])])}`;

const PAGE = /^#\/[\w\-./%~]{0,300}$/;
/** tna://open?to=%23%2Freview%2Ftask_1 → #/review/task_1 */
export function parseOpen(input) {
	const url = URL.canParse(input) ? new URL(input) : undefined;
	if (url?.protocol !== "tna:" || (url.hostname || url.pathname.replace(/^\/+/, "")) !== "open") return undefined;
	const to = url.searchParams.get("to") ?? "#/inbox";
	return PAGE.test(to) ? to : undefined;
}

/**
 * 窗口里只留这台服务器的页面。公司账号登录要跳去身份提供方再跳回来：
 * 从本站 /auth/oidc/login 出发的那一程放行 https，回到本站就结束。
 */
export function createNavigation(base) {
	let away = false;
	return {
		allow(target) {
			const url = URL.canParse(target) ? new URL(target) : undefined;
			if (!url) return false;
			if (url.origin === base) {
				away = url.pathname === "/auth/oidc/login";
				return true;
			}
			return away && url.protocol === "https:";
		},
	};
}
