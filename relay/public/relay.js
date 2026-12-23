/**
 * 中转上的网页版。这里只有一个壳：记着是哪台电脑，连上加密隧道，把界面从那台电脑取来。
 * 钥匙和登录都留在这个浏览器里；中转收到的只有密文。
 */
import { openApp } from "./tna/shell.js";
import { createJar, validKey } from "./tna/tunnel.js";

const STORE = "tna.relay";
const zh = /^zh/i.test(navigator.language);
const t = zh ? {
	none: "连接你的电脑", ask: "在电脑上打开 TNA →「设置 → 手机与设备」，用手机相机扫二维码。也可以把配对链接粘贴到这里。", go: "连接", bad: "这不是配对链接。",
	home: "添加到主屏幕", steps: "点浏览器的「分享」按钮，再选「添加到主屏幕」。10 分钟内从新图标打开，就已经登录好了；在里面打开「推送到这台设备」，有事等你时手机会响。",
	busy: "正在连接你的电脑…", away: "连不上你的电脑", sleep: "它可能睡着了、断网了，或者没有在运行 TNA。连上后会自动打开。", other: "连接另一台电脑",
} : {
	none: "Connect your computer", ask: "On your computer, open TNA → Settings → Phones and devices, then scan the QR code with this phone's camera. You can also paste the pairing link here.", go: "Connect", bad: "That is not a pairing link.",
	home: "Add to Home Screen", steps: "Tap the Share button, then Add to Home Screen. Open the new icon within 10 minutes and you are already signed in. Turn on push notifications there to hear when something needs you.",
	busy: "Connecting to your computer…", away: "Can't reach your computer", sleep: "It may be asleep, offline, or not running TNA. This page opens by itself once it is back.", other: "Connect another computer",
};
document.documentElement.lang = zh ? "zh-CN" : "en";
const $ = (id) => document.getElementById(id);

function load() {
	try {
		const saved = JSON.parse(localStorage.getItem(STORE) ?? "{}");
		return validKey(saved.key ?? "") ? saved : {};
	} catch {
		return {};
	}
}
let saved = load();
const save = (patch) => localStorage.setItem(STORE, JSON.stringify(saved = { ...saved, ...patch }));

function show(title, text, form = false) {
	$("title").textContent = title;
	$("text").textContent = text;
	$("form").hidden = !form;
	$("go").textContent = t.go;
	$("link").placeholder = `${location.origin}/pair#…`;
	$("other").hidden = form || !saved.key;
	$("other").textContent = t.other;
}

/** 链接 # 后面带着哪台电脑：k 钥匙，w 是「添加到主屏幕」带过来的一次性登录 */
function take(hash) {
	const params = new URLSearchParams(hash.replace(/^#/, ""));
	const key = params.get("k") ?? "";
	if (!validKey(key)) return undefined;
	if (key !== saved.key) save({ key, cookies: {} });
	return { code: params.get("c"), web: params.get("w") };
}

const ios = /iPhone|iPad/.test(navigator.userAgent) || (/Macintosh/.test(navigator.userAgent) && navigator.maxTouchPoints > 1);
const standalone = () => navigator.standalone === true || matchMedia("(display-mode: standalone)").matches;
function manifest(href) {
	const link = document.createElement("link");
	link.rel = "manifest";
	link.href = href;
	document.head.append(link);
}
/**
 * iPhone 上主屏幕的网页另有一份存储，不带着浏览器里的登录：把钥匙和一次性的登录写进图标打开的地址。
 * 地址只在 # 后面带它们，不会发给中转；清单读不出来时，主屏幕记的是这一页本身的地址，一样能用。
 */
function homeScreen() {
	const start = `${location.origin}/install${location.hash}`;
	const icons = ["192", "512"].map((n) => ({ src: `${location.origin}/tna/icon-${n}.png`, sizes: `${n}x${n}`, type: "image/png" }));
	manifest(`data:application/manifest+json,${encodeURIComponent(JSON.stringify({ id: `${location.origin}/`, name: "TNA", short_name: "TNA", start_url: start, scope: `${location.origin}/`, display: "standalone", theme_color: "#1b1b1f", background_color: "#1b1b1f", icons }))}`);
	show(t.home, t.steps);
}

const cache = {
	get: async () => (await (await caches.open("tna-app")).match(`/app/${saved.key.slice(0, 8)}`))?.json(),
	set: async (value) => (await caches.open("tna-app")).put(`/app/${saved.key.slice(0, 8)}`, new Response(JSON.stringify(value))),
};

async function start() {
	const given = take(location.hash);
	if (given && location.pathname === "/install" && !standalone()) return homeScreen();
	if (!saved.key) return show(t.none, t.ask, true);
	const pairing = location.pathname === "/pair";
	// 从主屏幕打开时地址里总带着这一段；登录过就用不上了
	if (given && !pairing) history.replaceState(null, "", "/tna/");
	show(t.busy, "");
	globalThis.tnaShell = { address: `relay:${location.origin}#${saved.key}`, key: saved.key, ...(ios && !standalone() ? { install: (code) => {
		location.href = `/install#${new URLSearchParams({ k: saved.key, w: code })}`;
	} } : {}) };
	for (let wait = 1_000; ; wait = Math.min(wait * 2, 10_000)) {
		try {
			await openApp({
				address: globalThis.tnaShell.address, cache, page: pairing ? "pair" : "index",
				jar: createJar(saved.cookies, (cookies) => save({ cookies })),
				before: async (fetch) => {
					if (given?.web && !Object.keys(saved.cookies ?? {}).length) await fetch(`/auth/web?code=${encodeURIComponent(given.web)}`);
				},
			});
			// 界面在听安装提示之后才给清单，提示不会漏掉
			if (!ios) manifest("/tna/manifest.webmanifest");
			return;
		} catch (err) {
			console.info(err);
			show(t.away, t.sleep);
			await new Promise((r) => setTimeout(r, wait));
		}
	}
}

$("form").addEventListener("submit", (e) => {
	e.preventDefault();
	const text = $("link").value.trim();
	if (!URL.canParse(text) || !take(new URL(text).hash)) return void ($("text").textContent = t.bad);
	location.href = `/pair${new URL(text).hash}`;
});
$("other").addEventListener("click", () => {
	localStorage.removeItem(STORE);
	location.href = "/";
});
void start();
