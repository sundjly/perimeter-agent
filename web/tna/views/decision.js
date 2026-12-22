/** 决策请求：每个选项带后果，标出推荐，写明超时会怎样。 */
import { h } from "../dom.js";
import { decisionTiming } from "../model.js";
import { button, field, input, tag } from "../ui.js";

export function decisionPanel(ctx, taskId, request) {
	const key = `decision:${taskId}:${request.id}`;
	const resolve = (option) => ctx.act(key, async () => {
		const note = ctx.draft(`${key}:note`, "").trim();
		await ctx.api.write(`/decisions/${encodeURIComponent(taskId)}/${encodeURIComponent(request.id)}/resolve`, { option, ...(note ? { note } : {}) });
		const ms = ctx.attention.take();
		if (ms >= 1000) ctx.api.write("/attention", { taskId, surface: "decision", ms }).catch(() => {});
		ctx.clearDraft(`${key}:note`);
		ctx.say(`已决定：${request.options[option].label}`);
		await ctx.reload();
	});
	return h("div", { className: "decision" },
		h("ol", { className: "options" }, request.options.map((o, i) => h("li", null,
			button(ctx, [h("span", { className: "option-label" }, o.label, i === request.recommended && tag("推荐", "accent")), h("span", { className: "option-effect" }, o.consequence)],
				() => resolve(i), { kind: i === request.recommended ? "option recommended" : "option", busyKey: key, key: `${key}:${i}` })))),
		h("div", { className: "decision-foot" },
			h("span", { className: "hint" }, decisionTiming(request, Date.now())),
			field("备注（可选）", input(ctx, `${key}:note`, { maxLength: 1000 }))));
}
