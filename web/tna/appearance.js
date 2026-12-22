/** 外观：配色 × 深浅 × 毛玻璃。改了立刻生效，存在服务端跟人走（web/ 不写浏览器存储）。 */
import { h } from "./dom.js";

export const THEMES = { graphite: "石墨", ocean: "海洋", forest: "森林", dusk: "暮光", amber: "琥珀", rose: "玫瑰" };
export const MODES = { auto: "跟随系统", light: "浅色", dark: "深色" };
const DEFAULTS = { theme: "graphite", mode: "auto", glass: true };
const SAVE_DELAY = 400;

/** 存着的值可能来自更新或更旧的版本：不认识的一律用默认 */
export function normalizeAppearance(raw) {
	return {
		theme: Object.hasOwn(THEMES, raw?.theme) ? raw.theme : DEFAULTS.theme,
		mode: Object.hasOwn(MODES, raw?.mode) ? raw.mode : DEFAULTS.mode,
		glass: typeof raw?.glass === "boolean" ? raw.glass : DEFAULTS.glass,
	};
}

export function createAppearance(dialog, { api, say, root }) {
	let current = { ...DEFAULTS };
	let timer;
	const syncs = [];

	function apply() {
		root.dataset.theme = current.theme;
		root.dataset.mode = current.mode;
		root.dataset.glass = current.glass ? "on" : "off";
		for (const sync of syncs) sync();
	}
	function set(patch) {
		current = normalizeAppearance({ ...current, ...patch });
		apply();
		clearTimeout(timer);
		timer = setTimeout(() => {
			api.write("/me/preferences", current).catch((err) => {
				if (err.status !== 401) say("外观没存上，下次打开会回到之前的样子。", "bad");
			});
		}, SAVE_DELAY);
	}
	function choices(name, title, options, className, decorate) {
		return h("fieldset", { className }, h("legend", null, title), h("div", { className: "choices" }, Object.entries(options).map(([value, text]) => {
			const radio = h("input", { type: "radio", name, value, className: "sr-only", on: { change: () => set({ [name]: value }) } });
			syncs.push(() => (radio.checked = current[name] === value));
			return h("label", { className: "choice" }, radio, decorate?.(value), h("span", null, text));
		})));
	}
	const glass = h("input", { type: "checkbox", role: "switch", className: "switch", on: { change: () => set({ glass: glass.checked }) } });
	syncs.push(() => (glass.checked = current.glass));

	dialog.append(
		h("div", { className: "sheet-head" }, h("h2", null, "外观"), h("button", { type: "button", className: "btn quiet", on: { click: () => dialog.close() } }, "完成")),
		choices("theme", "配色", THEMES, "swatches", (value) => h("span", { className: "swatch", ariaHidden: "true", data: { theme: value } })),
		choices("mode", "深浅", MODES, "segmented"),
		h("label", { className: "check switch-row" }, h("span", null, "毛玻璃", h("span", { className: "hint block-hint" }, "关掉后用不透明的面板，更省电")), glass));
	dialog.addEventListener("click", (e) => e.target === dialog && dialog.close());
	apply();

	return {
		get current() { return current; },
		set,
		/** 读不到就用默认，不挡着人干活 */
		async load() {
			try {
				current = normalizeAppearance((await api.get("/me/preferences")).preferences);
				apply();
			} catch (err) {
				if (err.status !== 401) console.warn(err.message);
			}
		},
		open() {
			if (!dialog.open) dialog.showModal();
		},
	};
}
