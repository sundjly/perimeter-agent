/** 视图共用的小部件。 */
import { writeClipboard } from "./browser.js";
import { h } from "./dom.js";
import { tr } from "./i18n.js";
import { riskInfo } from "./model.js";

/** 在途时禁用的按钮。busyKey 相同的按钮一起禁用 */
export function button(ctx, text, onClick, { kind = "", busyKey, disabled, key, ...rest } = {}) {
	return h("button", {
		type: "button",
		className: kind ? `btn ${kind}` : "btn",
		disabled: disabled || (busyKey !== undefined && ctx.isBusy(busyKey)),
		data: key ? { key } : undefined,
		on: {
			click: (e) => {
				// 双击的第二下不算数：确认类操作必须是两次独立的决定
				if (e.detail > 1) return;
				onClick(e);
			},
		},
		...rest,
	}, text);
}

export const riskChip = (level) => {
	const r = riskInfo(level);
	return h("span", { className: `risk risk-${r.tone}` }, r.label);
};
export const tag = (text, kind = "") => h("span", { className: kind ? `tag ${kind}` : "tag" }, text);

export function field(labelText, control, hint) {
	return h("label", { className: "field" }, h("span", { className: "field-label" }, labelText), control, hint && h("span", { className: "hint" }, hint));
}

/** 输入框绑定到草稿：重绘、刷新、409 之后文字都还在 */
export function input(ctx, key, { tagName = "input", initial = "", onInput, onKeydown, ...props } = {}) {
	return h(tagName, {
		...(tagName === "input" ? { type: "text", autocomplete: "off" } : {}),
		maxLength: 4000,
		...props,
		data: { key },
		value: ctx.draft(key, initial),
		on: {
			input: (e) => {
				ctx.setDraft(key, e.target.value);
				onInput?.(e.target.value);
			},
			...(onKeydown ? { keydown: onKeydown } : {}),
		},
	});
}

export function select(ctx, key, options, { initial = "", onChange, ...props } = {}) {
	return h("select", {
		...props,
		data: { key },
		value: ctx.draft(key, initial),
		on: {
			change: (e) => {
				ctx.setDraft(key, e.target.value);
				onChange?.(e.target.value);
				ctx.render();
			},
		},
	}, options.map(([value, text]) => h("option", { value }, text)));
}

export function checkbox(ctx, key, text, initial = false) {
	const box = h("input", {
		type: "checkbox", checked: ctx.draft(key, initial), data: { key },
		on: {
			change: (e) => {
				ctx.setDraft(key, e.target.checked);
				ctx.render();
			},
		},
	});
	return h("label", { className: "check" }, box, h("span", null, text));
}

/** 标题前带上所在项目，像路径一样读 */
export const heading = (ctx, project, title) => [h("span", { className: "crumb" }, ctx.project(project)?.name ?? project), h("h1", null, title)];

export const section = (title, ...children) => h("section", { className: "section" }, h("h2", null, title), children);
export const empty = (text) => h("p", { className: "empty" }, text);

/** 折叠块：开合记在状态里，后台刷新重绘不会把正在看的收起来 */
export function fold(ctx, key, title, body, props = {}) {
	return h("details", {
		...props, open: ctx.isOpen(key),
		on: { toggle: (e) => e.target.open !== ctx.isOpen(key) && ctx.setOpen(key, e.target.open) },
	}, h("summary", null, title), ctx.isOpen(key) && body());
}

/** 长文本（日志、简报、导出）：只读、可复制 */
export function copyable(ctx, text, key) {
	return h("div", { className: "copyable" },
		h("textarea", { readOnly: true, value: text, rows: 10, ariaLabel: tr`可复制的内容`, data: { key } }),
		button(ctx, tr`复制`, async () => {
			try {
				await writeClipboard(text);
				ctx.say(tr`已复制`);
			} catch {
				ctx.say(tr`无法自动复制，请选中文字后手动复制。`, "bad");
			}
		}));
}

export function lazyBlock(res, render) {
	if (res.state === "loading") return h("p", { className: "hint" }, tr`读取中…`);
	if (res.state === "error") return h("p", { className: "error-text" }, res.error, " ", h("button", { type: "button", className: "link", on: { click: res.retry } }, tr`重试`));
	return render(res.value);
}

/** 纠正或作废一条记忆时要说清是哪一种：只有「原来就错」会追查已经做完的任务 */
export const wasChoice = (ctx, key) => field(tr`原来就错了，还是从今以后不适用？`, select(ctx, `${key}:was`, [["", tr`请选一个`], ["wrong", tr`原来就是错的：追查用过它的任务`], ["outdated", tr`以后不适用：过去做完的不动`]]));
export const wasOf = (ctx, key) => ctx.draft(`${key}:was`, "");
export const pickWas = () => tr`先选一下：原来就错，还是以后不适用`;
