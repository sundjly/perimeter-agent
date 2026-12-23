/**
 * 放大查看：独立于主视图的对话框，后台刷新时不会被重画打断。
 * HTML 方案稿只在这里、只在没有任何权限的 sandbox iframe 里打开。
 */
import { append, h, icon } from "../dom.js";
import { tr } from "../i18n.js";

let dialog;

export function openViewer({ title, body, foot, prev, next }) {
	if (!dialog) {
		dialog = h("dialog", { className: "viewer" });
		dialog.addEventListener("click", (e) => e.target === dialog && dialog.close());
		dialog.addEventListener("close", () => dialog.replaceChildren());
		dialog.addEventListener("keydown", (e) => {
			// 不让主视图的快捷键在底下跟着动
			e.stopPropagation();
			if (e.target.matches("input, textarea")) return;
			const step = { ArrowLeft: "prev", ArrowRight: "next" }[e.key];
			if (step) dialog.querySelector(`[data-step="${step}"]`)?.click();
		});
		document.body.append(dialog);
	}
	const step = (name, text, glyph, run) => h("button", { type: "button", className: "icon-btn", disabled: !run, ariaLabel: text, title: text, data: { step: name }, on: { click: () => run?.() } }, icon(glyph));
	dialog.ariaLabel = title;
	dialog.replaceChildren();
	append(dialog, [
		h("div", { className: "sheet-head" }, h("strong", null, title),
			h("span", { className: "row" }, (prev || next) && [step("prev", tr`上一个`, "back", prev), step("next", tr`下一个`, "forward", next)],
				h("button", { type: "button", className: "icon-btn", ariaLabel: tr`关闭`, title: tr`关闭（Esc）`, on: { click: () => dialog.close() } }, icon("close")))),
		h("div", { className: "viewer-body" }, body()),
		foot && h("div", { className: "viewer-foot" }, foot(() => dialog.close())),
	]);
	if (!dialog.open) dialog.showModal();
}

/** 地址由服务端一次发一个；再核对一遍前缀，别的地址一律不放进框里 */
export function sandboxFrame(url, title) {
	if (!/^\/tna-sandbox\/[\w-]{43}$/.test(url)) return h("p", { className: "error-text" }, tr`方案稿打不开。`);
	// 空的 sandbox：没有脚本、没有表单、没有同源身份。h 按顺序赋值，必须写在地址前面
	const locked = { title, className: "mock", referrerPolicy: "no-referrer", sandbox: "" };
	if (!globalThis.tnaShell) return h("iframe", { ...locked, src: url });
	// 经中转打开时，iframe 自己走不了隧道，由页面取来内容再放进去；权限照样一样没有
	const frame = h("iframe", locked);
	void fetch(url).then((r) => r.text()).then((text) => (frame.srcdoc = text));
	return frame;
}
