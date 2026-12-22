/** 决策请求：每个选项带后果，标出推荐，写明超时会怎样。 */
import { h } from "../dom.js";
import { tr, ts } from "../i18n.js";
import { decisionTiming } from "../model.js";
import { button, input, tag } from "../ui.js";
import { optionPreviews } from "./options.js";

export function decisionPanel(ctx, taskId, request) {
	const key = `decision:${taskId}:${request.id}`;
	const resolve = (option) => ctx.act(key, async () => {
		const note = ctx.draft(`${key}:note`, "").trim();
		await ctx.api.write(`/decisions/${encodeURIComponent(taskId)}/${encodeURIComponent(request.id)}/resolve`, { option, ...(note ? { note } : {}) });
		const ms = ctx.attention.take();
		if (ms >= 1000) ctx.api.write("/attention", { taskId, surface: "decision", ms }).catch(() => {});
		ctx.clearDraft(`${key}:note`);
		ctx.say(tr`已决定：${ts(request.options[option].label)}`);
		await ctx.reload();
	});
	return h("div", { className: "decision" },
		optionPreviews(ctx, taskId, request, resolve),
		h("ol", { className: "options" }, request.options.map((o, i) => h("li", null,
			button(ctx, [h("span", { className: "option-no", ariaHidden: "true" }, i + 1), h("span", { className: "option-label" }, ts(o.label), i === request.recommended && tag(tr`推荐`, "accent")), h("span", { className: "option-effect" }, ts(o.consequence))],
				() => resolve(i), { kind: i === request.recommended ? "option recommended" : "option", busyKey: key, key: `${key}:${i}` })))),
		h("div", { className: "decision-foot" },
			h("span", { className: "hint" }, decisionTiming(request, Date.now()), h("span", { className: "keys" }, tr` 按 1–${request.options.length} 选中，回车确定。`)),
			input(ctx, `${key}:note`, { maxLength: 1000, placeholder: tr`附一句备注（可选）`, ariaLabel: tr`备注（可选）`, className: "note" })));
}
