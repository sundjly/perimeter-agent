/** 练习剧本做不了的事：说明白要换真的 agent，给出命令。任务页与收件箱共用。 */
import { writeClipboard } from "../browser.js";
import { h } from "../dom.js";
import { tr } from "../i18n.js";
import { button } from "../ui.js";

export const dismissKey = (taskId) => `practice:seen:${taskId}`;

/** open：收件箱里点引用的那句话能回到任务；任务页上不给 */
export function practiceCard(ctx, taskId, goal, open) {
	const copy = () => writeClipboard("npx tna-cli").then(() => ctx.say(tr`已复制`), () => ctx.say(tr`无法自动复制，请选中文字后手动复制。`, "bad"));
	return h("div", { className: "practice-card" },
		h("h2", null, tr`这件事要用真的 agent 来做`),
		h("blockquote", null, open ? h("button", { type: "button", className: "link", data: { key: `practice:${taskId}:open` }, on: { click: open } }, goal) : goal),
		h("p", { className: "hint" }, tr`在你自己的仓库里运行这条命令：`),
		h("pre", null, h("code", null, "npx tna-cli")),
		h("div", { className: "row" },
			button(ctx, tr`复制命令`, copy, { kind: "primary", key: `practice:${taskId}:copy` }),
			h("a", {
				className: "btn", href: "#/inbox", data: { key: `practice:${taskId}:back` },
				// 看过了：收件箱里不再挡着示例任务
				on: { click: () => {
					ctx.setDraft(dismissKey(taskId), "1");
					ctx.render();
				} },
			}, tr`回到示例任务`)));
}
