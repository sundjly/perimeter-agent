/** 设置：语言、配色、深浅、毛玻璃、提醒、安装。改了立刻生效，存在服务端跟人走（web/ 不写浏览器存储）。 */
import { h } from "./dom.js";
import { labels, LANGS, onLang, resolveLang, setLang, tr } from "./i18n.js";

export const THEMES = labels({ graphite: "石墨", ocean: "海洋", forest: "森林", dusk: "暮光", amber: "琥珀", rose: "玫瑰" });
export const MODES = labels({ auto: "跟随系统", light: "浅色", dark: "深色" });
const DEFAULTS = { theme: "graphite", mode: "auto", glass: true, lang: "auto", notify: true };
const SAVE_DELAY = 400;

/** 存着的值可能来自更新或更旧的版本：不认识的一律用默认 */
export function normalizeAppearance(raw) {
	const oneOf = (table, name) => (Object.hasOwn(table, raw?.[name]) ? raw[name] : DEFAULTS[name]);
	const flag = (name) => (typeof raw?.[name] === "boolean" ? raw[name] : DEFAULTS[name]);
	return { theme: oneOf(THEMES, "theme"), mode: oneOf(MODES, "mode"), glass: flag("glass"), lang: oneOf(LANGS, "lang"), notify: flag("notify") };
}

/**
 * host 提供宿主环境能做的事：reminders（系统提醒，见 notify.js）和 install（装成独立窗口）。
 * 浏览器不支持的那一行不出现。
 */
export function createAppearance(dialog, { api, say, root, preferred = "", reminders, install, push, focus, devices }) {
	let current = { ...DEFAULTS };
	let timer;
	let syncs = [];

	const sync = () => syncs.forEach((fn) => fn());
	function apply() {
		root.dataset.theme = current.theme;
		root.dataset.mode = current.mode;
		root.dataset.glass = current.glass ? "on" : "off";
		const lang = resolveLang(current.lang, preferred);
		root.lang = lang === "zh" ? "zh-CN" : "en";
		setLang(lang);
		sync();
	}
	function save() {
		clearTimeout(timer);
		timer = setTimeout(() => {
			api.write("/me/preferences", current).catch((err) => {
				if (err.status !== 401) say(tr`设置没存上，下次打开会回到之前的样子。`, "bad");
			});
		}, SAVE_DELAY);
	}
	function set(patch) {
		current = normalizeAppearance({ ...current, ...patch });
		apply();
		save();
	}
	function choices(name, title, options, className, decorate) {
		return h("fieldset", { className }, h("legend", null, title), h("div", { className: "choices" }, Object.entries(options).map(([value, text]) => {
			const radio = h("input", { type: "radio", name, value, className: "sr-only", on: { change: () => set({ [name]: value }) } });
			syncs.push(() => (radio.checked = current[name] === value));
			return h("label", { className: "choice" }, radio, decorate?.(value), h("span", null, text));
		})));
	}
	function toggle(name, title, hint, { read, write }) {
		const box = h("input", { type: "checkbox", role: "switch", name, className: "switch", on: { change: () => write(box.checked) } });
		syncs.push(() => (box.checked = read()));
		return h("label", { className: "check switch-row" }, h("span", null, title, h("span", { className: "hint block-hint" }, hint)), box);
	}
	async function remind(on) {
		// 授权框只能由这一下点击触发；没同意就把开关拨回去
		if (on && !(await reminders.request())) {
			build();
			return;
		}
		set({ notify: on });
	}

	async function setPush(on) {
		try {
			if (on) await push.enable();
			else await push.disable();
		} catch (err) {
			say(err.status ? err.message : tr`这台设备没能打开推送。`, "bad");
		}
		build();
	}
	async function tryPush() {
		try {
			say((await push.test()) > 0 ? tr`已发出，几秒内会弹出来。` : tr`没有发出去，请稍后再试。`);
		} catch (err) {
			say(err.message, "bad");
		}
	}

	/** 换语言、授权状态变化时整个重建；焦点留在刚才操作的那一项上 */
	function build() {
		const active = dialog.contains(document.activeElement) ? document.activeElement : undefined;
		const [name, value] = [active?.name, active?.value];
		syncs = [];
		const blocked = reminders?.state() === "denied";
		dialog.replaceChildren(...[
			h("div", { className: "sheet-head" }, h("h2", null, tr`设置`), h("button", { type: "button", className: "btn quiet", on: { click: () => dialog.close() } }, tr`完成`)),
			choices("lang", tr`语言`, LANGS, "segmented"),
			choices("theme", tr`配色`, THEMES, "swatches", (v) => h("span", { className: "swatch", ariaHidden: "true", data: { theme: v } })),
			choices("mode", tr`深浅`, MODES, "segmented"),
			toggle("glass", tr`毛玻璃`, tr`关掉后用不透明的面板，更省电`, { read: () => current.glass, write: (glass) => set({ glass }) }),
			reminders?.state() && toggle("notify", tr`系统提醒`, blocked ? tr`浏览器拦住了这个网站的通知，要先在浏览器的网站设置里允许` : tr`页面在后台时，有新的事等你就弹出通知`, {
				read: () => current.notify && reminders.state() === "granted", write: (on) => void remind(on),
			}),
			push?.ready() && toggle("push", tr`推送到这台设备`, push.blocked() ? tr`浏览器拦住了这个网站的通知，要先在浏览器的网站设置里允许` : tr`页面关着也能收到。推送经过浏览器厂商的服务器，内容只写有哪类事，不写标题`, {
				read: () => push.on(), write: (on) => void setPush(on),
			}),
			push?.ready() && push.on() && h("button", { type: "button", className: "btn", on: { click: () => void tryPush() } }, tr`发一条试试`),
			install?.ready() && h("div", { className: "switch-row" }, h("span", null, install.home() ? tr`添加到主屏幕` : tr`装成独立窗口`, h("span", { className: "hint block-hint" }, install.home() ? tr`像应用一样打开，页面关着也能收到推送` : tr`有自己的图标和窗口，不混在浏览器标签页里`)),
				h("button", { type: "button", className: "btn", on: { click: () => void install.run().then(build, (err) => say(err.message, "bad")) } }, tr`安装`)),
			devices?.render(build),
			focus?.render(build),
		].filter(Boolean));
		if (blocked) dialog.querySelector('[name="notify"]').disabled = true;
		if (push?.ready() && push.blocked()) dialog.querySelector('[name="push"]').disabled = true;
		sync();
		if (name) [...dialog.querySelectorAll(`[name="${name}"]`)].find((el) => el.type === "checkbox" || el.value === value)?.focus();
	}

	dialog.addEventListener("click", (e) => e.target === dialog && dialog.close());
	apply();
	build();
	onLang(build);

	return {
		get current() { return current; },
		set,
		/** 登录前选的语言：只在这一页生效，登录成功后再存 */
		preview(lang) {
			current = normalizeAppearance({ ...current, lang });
			apply();
		},
		/** 读不到就用默认，不挡着人干活。登录前选过语言的，以刚选的为准 */
		async load(chosen) {
			try {
				current = normalizeAppearance((await api.get("/me/preferences")).preferences);
			} catch (err) {
				if (err.status !== 401) console.warn(err.message);
			}
			if (chosen && chosen !== current.lang) set({ lang: chosen });
			else apply();
		},
		open() {
			build();
			void focus?.load(build);
			void devices?.load(build);
			if (!dialog.open) dialog.showModal();
		},
	};
}
