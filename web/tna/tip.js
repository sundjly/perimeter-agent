/** 图上的浮层提示：全站一个，跟着指针或焦点走。内容写在元素的 data-tip 里，一行一条。 */
import { h } from "./dom.js";

export function createTip(box) {
	let owner;
	function hide() {
		owner = undefined;
		box.hidden = true;
	}
	function show(target, x, y) {
		if (target !== owner) {
			owner = target;
			box.replaceChildren(...target.dataset.tip.split("\n").map((line, i) => h(i === 0 ? "strong" : "span", null, line)));
			box.hidden = false;
		}
		// 靠边时翻到另一侧，不超出窗口
		const { offsetWidth: w, offsetHeight: hgt } = box;
		box.style.setProperty("--x", `${Math.max(8, Math.min(window.innerWidth - w - 8, x + 12))}px`);
		box.style.setProperty("--y", `${y + 18 + hgt > window.innerHeight ? Math.max(8, y - hgt - 12) : y + 18}px`);
	}
	document.addEventListener("pointermove", (e) => {
		const target = e.pointerType === "touch" ? undefined : e.target.closest?.("[data-tip]");
		if (target) show(target, e.clientX, e.clientY);
		else if (owner) hide();
	}, { passive: true });
	document.addEventListener("focusin", (e) => {
		if (!e.target.matches?.("[data-tip]:focus-visible")) return hide();
		const r = e.target.getBoundingClientRect();
		show(e.target, r.left, r.bottom - 12);
	});
	document.addEventListener("scroll", hide, { passive: true, capture: true });
	return {
		/** 重绘换掉了元素，提示也就过时了 */
		refresh() {
			if (owner && !owner.isConnected) hide();
		},
	};
}
