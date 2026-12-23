/** 手机相机扫了电脑上的二维码会打开这一页：装了应用就去应用里，没装就在浏览器里用。 */
import { uuid } from "./browser.js";
import { createApi } from "./api.js";
import { h } from "./dom.js";
import { hostKind } from "./native.js";
import { resolveLang, setLang, tr, ts } from "./i18n.js";

const lang = resolveLang("auto", navigator.language);
setLang(lang);
document.documentElement.lang = lang === "zh" ? "zh-CN" : "en";

const params = new URLSearchParams(location.hash.slice(1));
// 一次性的配对码不留在地址栏和历史里
history.replaceState(null, "", location.pathname);
let code = params.get("c") ?? "";
const server = params.get("n") ?? "";
let error = "";
let busy = false;

const guess = () => {
	const ua = navigator.userAgent;
	const kind = /iPhone/.test(ua) ? "iPhone" : /iPad/.test(ua) ? "iPad" : /Android/.test(ua) ? "Android" : /Macintosh/.test(ua) ? "Mac" : /Windows/.test(ua) ? "Windows" : "Linux";
	const browser = /EdgA?\//.test(ua) ? "Edge" : /Firefox|FxiOS/.test(ua) ? "Firefox" : /CriOS|Chrome/.test(ua) ? "Chrome" : /Safari/.test(ua) ? "Safari" : "";
	return `${kind} ${browser}`.trim();
};
let name = guess();
/** 桌面应用的窗口也走这一页，登记成电脑而不是浏览器 */
const PLATFORM = (hostKind === "desktop" && { darwin: "macos", win32: "windows", linux: "linux" }[globalThis.tnaHost.platform]) || "web";

/** 应用里用带加密的走法：内网地址和中转都配上同一把钥匙 */
function addresses() {
	const key = params.get("k");
	const direct = [...(globalThis.tnaShell ? [] : [location.origin]), ...params.getAll("u")];
	if (!key) return direct;
	const relay = params.get("r") || (globalThis.tnaShell ? location.origin : "");
	return [...direct.map((u) => (u.startsWith("http:") ? `e2e:${u}#${key}` : u)), ...(relay ? [`relay:${relay}#${key}`] : [])];
}
function appLink() {
	const query = new URLSearchParams([...addresses().map((u) => ["url", u]), ["code", code], ...(server ? [["name", server]] : [])]);
	return `tna://pair?${query}`;
}

// 只换路径：换不走别的地址或协议
const open = () => void (location.pathname = "/tna/");

/** iPhone 上装到主屏幕才收得到推送，趁刚连上时问 */
function done() {
	let me;
	const api = createApi({ fetch: (...args) => fetch(...args), auth: () => ({ csrfToken: me?.csrfToken }), uuid });
	const add = async () => {
		try {
			me ??= await api.get("/me");
			globalThis.tnaShell.install((await api.write("/session/web?for=home-screen")).code);
		} catch (err) {
			document.querySelector("#pair .error-text").textContent = err.message;
		}
	};
	document.getElementById("pair").replaceChildren(
		h("div", { className: "login-head" }, h("h1", null, tr`连上了`)),
		h("p", { className: "error-text", role: "alert" }),
		h("p", null, tr`添加到主屏幕后，它像应用一样打开，有事等你时手机会响。`),
		h("button", { type: "button", className: "btn primary", on: { click: () => void add() } }, tr`添加到主屏幕`),
		h("button", { type: "button", className: "btn", on: { click: open } }, tr`先在浏览器里用`));
}

async function pair() {
	busy = true;
	error = "";
	render();
	try {
		const res = await fetch("/auth/device", { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify({ code, name, platform: PLATFORM }) });
		if (res.ok) {
			if (globalThis.tnaShell?.install) return done();
			return open();
		}
		error = ts((await res.json()).error?.message) ?? tr`请求失败（${res.status}）`;
	} catch {
		error = tr`连不上服务器，请检查网络后重试。`;
	}
	busy = false;
	render();
}

function render() {
	const phone = /iPhone|iPad|Android/.test(navigator.userAgent);
	document.getElementById("pair").replaceChildren(
		h("div", { className: "login-head" }, h("h1", null, server ? tr`连接到 ${server}` : tr`连接到 TNA`)),
		h("p", { className: "error-text", role: "alert" }, error),
		...(phone && params.get("c") ? [h("a", { className: "btn primary", href: appLink() }, tr`在 TNA 应用里打开`)] : []),
		h("form", { on: { submit: (e) => { e.preventDefault(); void pair(); } } },
			!params.get("c") && h("label", { className: "field" }, h("span", { className: "field-label" }, tr`配对码（电脑上「设置 → 手机与设备」里）`),
				h("input", { type: "text", name: "code", required: true, autocomplete: "off", autocapitalize: "characters", value: code, on: { input: (e) => (code = e.target.value) } })),
			h("label", { className: "field" }, h("span", { className: "field-label" }, tr`这台设备叫什么`), h("input", { type: "text", name: "name", required: true, maxLength: 60, value: name, on: { input: (e) => (name = e.target.value) } })),
			h("button", { type: "submit", className: "btn", disabled: busy }, hostKind ? tr`连接` : tr`在浏览器里使用`)),
		h("p", { className: "hint" }, tr`配对后这台设备会以你的身份登录，能审阅和验收。在电脑上随时可以移除它。`));
}
render();
