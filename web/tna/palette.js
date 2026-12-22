/** ⌘K：跳到任意任务或页面。只有页面、动作和本人看得见的任务，不另发请求。 */
import { h } from "./dom.js";
import { searchEntries } from "./model.js";

const MAX_SHOWN = 40;

export function createPalette(dialog, entries) {
	let shown = [];
	let at = 0;
	const list = h("div", { className: "palette-list", role: "listbox", ariaLabel: "结果" });
	const input = h("input", {
		type: "text", autocomplete: "off", spellcheck: false, placeholder: "搜任务、页面或操作", role: "combobox", ariaLabel: "搜任务、页面或操作", ariaExpanded: "true", className: "palette-input",
		on: {
			input: () => {
				at = 0;
				fill();
			},
		},
	});
	dialog.append(input, list, h("p", { className: "palette-foot" }, "↑↓ 选择 · 回车打开 · Esc 关闭 · J/K 在列表里移动 · 数字键选决策选项"));

	function mark() {
		for (const [i, el] of [...list.querySelectorAll(".palette-item")].entries()) {
			el.ariaSelected = String(i === at);
			if (i !== at) continue;
			el.scrollIntoView({ block: "nearest" });
			if ("ariaActiveDescendantElement" in input) input.ariaActiveDescendantElement = el;
		}
	}
	function fill() {
		shown = searchEntries(input.value, entries()).slice(0, MAX_SHOWN);
		let group = "";
		list.replaceChildren(...shown.flatMap((e, i) => {
			const item = h("div", {
				className: "palette-item", role: "option", on: {
					click: () => open(i),
					pointermove: () => {
						if (at === i) return;
						at = i;
						mark();
					},
				},
			}, h("span", { className: "palette-title" }, e.title), e.hint && h("span", { className: "hint" }, e.hint));
			const head = e.group !== group && h("p", { className: "palette-group" }, e.group);
			group = e.group;
			return head ? [head, item] : [item];
		}));
		if (shown.length === 0) list.replaceChildren(h("p", { className: "palette-group" }, "没有匹配的结果。"));
		mark();
	}
	function open(i) {
		const entry = shown[i];
		if (!entry) return;
		dialog.close();
		entry.run();
	}
	dialog.addEventListener("keydown", (e) => {
		// 组字时的回车和方向键属于输入法
		if (e.isComposing) return;
		if (e.key === "ArrowDown" || e.key === "ArrowUp") {
			if (shown.length) at = (at + (e.key === "ArrowDown" ? 1 : -1) + shown.length) % shown.length;
			mark();
		} else if (e.key === "Enter") open(at);
		else return;
		e.preventDefault();
	});
	// 点到对话框本体（遮罩）就关
	dialog.addEventListener("click", (e) => e.target === dialog && dialog.close());

	return {
		toggle() {
			if (dialog.open) return dialog.close();
			input.value = "";
			at = 0;
			dialog.showModal();
			fill();
			input.focus();
		},
	};
}
