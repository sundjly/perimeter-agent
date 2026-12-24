/** 设置里的「手机与设备」：打开访问、扫码配对、移除设备。 */
import { writeClipboard } from "./browser.js";
import { h } from "./dom.js";
import { hostKind } from "./native.js";
import { labels, tr, ts } from "./i18n.js";
import { qrMatrix } from "./qr.js";

const PLATFORMS = labels({ ios: "iPhone 或 iPad", android: "安卓手机", macos: "Mac", windows: "Windows 电脑", linux: "Linux 电脑", web: "手机浏览器" });
const ROUTES = labels({ lan: "局域网", tailscale: "Tailscale", url: "公开地址", relay: "中转" });
const DEPLOY = "npx tna-cli relay deploy";
const POLL_MS = 2_000;
const MODULE = 6;

/** 深色主题下也用白底黑码，扫码的软件才认得稳 */
export function qrCanvas(text, label) {
	const m = qrMatrix(text);
	const side = (m.length + 8) * MODULE;
	const canvas = h("canvas", { className: "qr", width: side, height: side, role: "img", ariaLabel: label });
	const g = canvas.getContext("2d");
	g.fillStyle = "#fff";
	g.fillRect(0, 0, side, side);
	g.fillStyle = "#000";
	m.forEach((row, r) => row.forEach((dark, c) => dark && g.fillRect((c + 4) * MODULE, (r + 4) * MODULE, MODULE, MODULE)));
	return canvas;
}

export function createDevices({ api, say, me, isOpen }) {
	let remote;
	let devices = [];
	let pairing;
	let error = "";
	let busy = false;
	let timer;
	let settling;
	/** 正在填的公开地址 */
	let url;
	/** 正在填的中转 */
	let relay = { url: "", key: "" };

	async function run(redraw, work) {
		busy = true;
		error = "";
		redraw();
		try {
			await work();
		} catch (err) {
			if (err.status !== 401) error = err.message;
		}
		busy = false;
		redraw();
	}

	async function refresh() {
		({ devices } = await api.get("/devices"));
	}

	/** 中转在后台重连：面板开着时隔一会儿看一眼 */
	function follow(redraw) {
		clearTimeout(settling);
		if (remote?.relay?.state === "online" || !remote?.relay || !isOpen()) return;
		settling = setTimeout(async () => {
			if (!busy && !pairing) {
				remote = await api.get("/remote").catch(() => remote);
				redraw();
			}
			follow(redraw);
		}, POLL_MS);
	}

	/** 二维码亮着时看有没有新设备进来；面板关掉或过期就停 */
	function watch(redraw) {
		clearTimeout(timer);
		timer = setTimeout(async () => {
			if (!pairing || !isOpen()) {
				pairing = undefined;
				return;
			}
			const known = new Set(devices.map((d) => d.id));
			await refresh().catch(() => {});
			const added = devices.find((d) => !known.has(d.id));
			if (added) {
				pairing = undefined;
				say(tr`已配对 ${added.name}`);
			} else if (pairing.expiresAt <= Date.now()) {
				pairing = undefined;
				error = tr`二维码过期了，再点一次重新生成。`;
			} else {
				watch(redraw);
				return;
			}
			redraw();
		}, POLL_MS);
	}

	const setMode = (redraw, mode) => run(redraw, async () => {
		remote = await api.write("/remote", { mode, ...(url?.trim() ? { url: url.trim() } : {}) });
		url = remote.url;
		pairing = undefined;
	});
	const setRelay = (redraw, on) => run(redraw, async () => {
		remote = await api.write("/remote/relay", on ? { url: relay.url.trim(), ...(relay.key.trim() ? { key: relay.key.trim() } : {}) } : {});
		if (!on || remote.relay?.state === "online") relay = { url: "", key: "" };
		pairing = undefined;
		follow(redraw);
	});
	const pair = (redraw) => run(redraw, async () => {
		pairing = await api.write("/devices/pairings");
		watch(redraw);
	});
	const revoke = (redraw, device) => run(redraw, async () => {
		await api.write(`/devices/${encodeURIComponent(device.id)}/revoke`);
		await refresh();
		say(tr`已移除 ${device.name}，它不能再连上来了`);
	});

	function access(redraw) {
		const on = remote.mode !== "off";
		return [
			h("label", { className: "check switch-row" }, h("span", null, tr`让手机连到这台电脑`, h("span", { className: "hint block-hint" }, tr`只接受配对过的设备。这台电脑睡着时连不上`)),
				h("input", { type: "checkbox", role: "switch", name: "remote", className: "switch", checked: on, disabled: busy, on: { change: (e) => void setMode(redraw, e.target.checked ? "network" : "off") } })),
			on && h("details", { open: remote.mode !== "network" || Boolean(remote.relay), name: "outside" }, h("summary", null, tr`在外面也要用`), viaRelay(redraw), ownAddress(redraw)),
		];
	}

	/** 中转：手机不在同一网络时自动走它 */
	function viaRelay(redraw) {
		const now = remote.relay;
		if (now) {
			return h("div", { className: "relay", data: { state: now.state } },
				h("p", null, now.state === "online" ? tr`已连上中转 ${now.url.replace(/^https?:\/\//, "")}。手机在同一网络时直连，不在时自动走它。` : now.state === "connecting" ? tr`正在连接中转 ${now.url.replace(/^https?:\/\//, "")}…` : tr`中转没有连上：${ts(now.error)}`),
				h("p", { className: "hint" }, tr`内容端到端加密，中转看不到。`, " ", now.state === "online" && now.web && tr`手机不装应用也能用：扫码后在浏览器里打开。`),
				h("div", { className: "row" }, h("button", { type: "button", name: "relay-off", className: "btn quiet", disabled: busy, on: { click: () => void setRelay(redraw, false) } }, tr`不用中转了`)));
		}
		return h("div", { className: "relay" },
			h("p", null, tr`电脑主动连到一个中转，手机在哪都能连回来。内容端到端加密，中转看不到。`),
			h("p", { className: "hint" }, tr`在这台电脑的终端里运行下面这条命令，它会把中转放进你自己的 Cloudflare 账号（免费套餐就够），并自动连上：`),
			h("div", { className: "row" }, h("code", null, DEPLOY), h("button", { type: "button", name: "relay-copy", className: "btn quiet", on: { click: () => void writeClipboard(DEPLOY).then(() => say(tr`已复制`), () => say(tr`无法自动复制，请选中文字后手动复制。`, "bad")) } }, tr`复制`)),
			h("details", null, h("summary", null, tr`已经有中转了`),
				h("label", { className: "field" }, h("span", { className: "field-label" }, tr`中转地址`), h("input", { type: "url", name: "relay-url", placeholder: "https://tna-relay.example.workers.dev", value: relay.url, on: { input: (e) => (relay.url = e.target.value) } })),
				h("label", { className: "field" }, h("span", { className: "field-label" }, tr`登记口令（中转设了才要填）`), h("input", { type: "password", name: "relay-key", autocomplete: "off", value: relay.key, on: { input: (e) => (relay.key = e.target.value) } })),
				h("div", { className: "row" }, h("button", { type: "button", name: "relay-save", className: "btn", disabled: busy, on: { click: () => void setRelay(redraw, true) } }, tr`用这个中转`))));
	}

	function ownAddress(redraw) {
		return h("details", { open: remote.mode === "proxy" || Boolean(remote.url) }, h("summary", null, tr`用 Tailscale 或自己的域名`),
			h("p", { className: "hint" }, tr`两边都装上 Tailscale 就行，同一条配对在家里和外面都能用。`),
			h("p", { className: "hint" }, tr`有自己的 https 地址（反向代理或 tailscale serve），把它转到本机的 ${remote.port ?? "—"} 端口，再填在这里。`),
			h("label", { className: "field" }, h("span", { className: "field-label" }, tr`公开地址`), h("input", { type: "url", name: "remote-url", placeholder: "https://tna.example.com", value: url ?? "", on: { input: (e) => (url = e.target.value) } })),
			h("div", { className: "row" },
				h("button", { type: "button", name: "remote-save", className: "btn", disabled: busy, on: { click: () => void setMode(redraw, "network") } }, tr`保存`),
				h("button", { type: "button", name: "remote-proxy", className: "btn quiet", disabled: busy, on: { click: () => void setMode(redraw, "proxy") } }, tr`只走这个地址，不对局域网开放`)));
	}

	function code(redraw) {
		return h("div", { className: "pairing" },
			qrCanvas(pairing.link, tr`配对二维码`),
			h("div", null,
				h("p", null, tr`用手机相机或 TNA 应用扫一扫。10 分钟内有效，只能用一次。`),
				remote.relay && remote.relay.state !== "online" && h("p", { className: "error-text" }, tr`中转还没连上，这个二维码现在只能在同一网络里用。`),
				pairing.urls[0] ? h("p", null, tr`应用里手动输入：`, h("br"), h("code", null, pairing.urls[0]), h("br"), h("code", { className: "pair-code" }, pairing.code))
					: h("p", null, tr`扫不了就复制链接，粘贴到应用里。`),
				h("p", { className: "hint" }, tr`谁扫到都会以你的身份登录，别把它发出去。`),
				h("div", { className: "row" },
					h("button", { type: "button", name: "pair-copy", className: "btn", on: { click: () => void writeClipboard(pairing.link).then(() => say(tr`已复制`), () => say(tr`无法自动复制，请选中文字后手动复制。`, "bad")) } }, tr`复制链接`),
					h("button", { type: "button", name: "pair-done", className: "btn quiet", on: { click: () => { pairing = undefined; redraw(); } } }, tr`收起`))));
	}

	return {
		async load(redraw) {
			// 装在手机里时，配对和开关都要回电脑上做
			try {
				[remote] = await Promise.all([api.get("/remote"), refresh()]);
				url = remote.url;
				error = "";
				follow(redraw);
			} catch (err) {
				if (err.status !== 401) error = err.message;
			}
			redraw();
		},
		render(redraw) {
			if (!remote) return error ? h("p", { className: "error-text" }, error) : null;
			const here = me().device !== undefined || hostKind === "phone";
			const usable = remote.routes.length > 0;
			return h("fieldset", { className: "focus devices" }, h("legend", null, tr`手机与设备`),
				!here && remote.configurable && me().admin && access(redraw),
				remote.error && h("p", { className: "error-text", role: "alert" }, tr`手机访问没有开起来：`, ts(remote.error)),
				!here && remote.mode !== "off" && remote.listening && remote.routes.length === 0 && h("p", { className: "hint" }, tr`这台电脑现在没有连上任何网络。`),
				!here && usable && (pairing ? code(redraw) : h("div", { className: "row" },
					h("button", { type: "button", name: "pair", className: "btn primary", disabled: busy, on: { click: () => void pair(redraw) } }, tr`配对手机`),
					h("span", { className: "hint" }, remote.routes.map((r) => `${ROUTES[r.kind]} ${r.url.replace(/^https?:\/\//, "")}`).join(" · ")))),
				error && h("p", { className: "error-text", role: "alert" }, error),
				devices.length > 0 && h("ul", { className: "device-list" }, devices.map((d) => h("li", null,
					h("span", null, h("strong", null, d.name), h("span", { className: "hint block-hint" }, `${PLATFORMS[d.platform]} · ${d.current ? tr`就是这台` : tr`最近使用 ${new Date(d.lastSeenAt).toLocaleString()}`}${d.push ? ` · ${tr`推送已开`}` : ""}`)),
					h("button", { type: "button", name: `revoke-${d.id}`, className: "btn quiet", disabled: busy, on: { click: () => void revoke(redraw, d) } }, tr`移除`)))));
		},
	};
}
