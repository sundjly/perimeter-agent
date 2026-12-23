/** 手机相机扫了电脑上的二维码会打开这一页：装了应用就去应用里，没装就在浏览器里用。 */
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

function appLink() {
	const query = new URLSearchParams([["url", location.origin], ...params.getAll("u").map((u) => ["url", u]), ["code", code], ...(server ? [["name", server]] : [])]);
	return `tna://pair?${query}`;
}

async function pair() {
	busy = true;
	error = "";
	render();
	try {
		const res = await fetch("/auth/device", { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify({ code, name, platform: PLATFORM }) });
		if (res.ok) {
			// 只换路径：换不走别的地址或协议
			location.pathname = "/tna/";
			return;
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
