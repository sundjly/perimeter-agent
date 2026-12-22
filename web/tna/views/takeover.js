/** 接管之后：工作区在哪、怎么用自己的编辑器打开、做完怎么交回来走同样的验证。 */
import { h } from "../dom.js";
import { tr } from "../i18n.js";
import { editorLinks, shellQuote } from "../review-model.js";
import { button, lazyBlock } from "../ui.js";
import { copyText } from "./proof.js";

export const holding = (ctx, task) => task.ownership.executor === `human:${ctx.me.actor}` && ["running", "changes_requested"].includes(task.state);

const WHY = () => ({
	remote: tr`工作区在服务器上，这里不显示路径：请登录到服务器，或在交付分支上继续。`,
	missing: tr`还没有工作区：接管时它还没开始做。`,
	not_yours: tr`只有接管人能看到工作区。`,
});

export function takeoverPanel(ctx, task) {
	if (!holding(ctx, task)) return null;
	const res = ctx.lazy(`workspace:${task.id}`, () => ctx.api.get(`/tasks/${encodeURIComponent(task.id)}/workspace`));
	const submit = () => {
		ctx.setOpen(`task:${task.id}:submit`, true);
		ctx.afterRender(() => {
			const box = document.querySelector(`[data-key="${CSS.escape(`task:${task.id}:submit:summary`)}"]`);
			box?.scrollIntoView({ block: "center" });
			box?.focus({ preventScroll: true });
		});
	};
	return h("section", { className: "takeover", ariaLabel: tr`你接管了这个任务` },
		h("h2", null, tr`你接管了这个任务`),
		h("p", { className: "hint" }, task.state === "changes_requested" ? tr`审阅人要求再改改。改完提交，会再走一遍同样的检查和审阅。` : tr`直接在工作区里改，不用提交代码。交上来以后，会走和 Agent 一样的检查和审阅。`),
		lazyBlock(res, (w) => (w.available ? [
			h("div", { className: "command-line" }, h("pre", null, w.path), button(ctx, tr`复制 cd 命令`, () => copyText(ctx, `cd ${shellQuote(w.path)}`), { key: `cd:${task.id}` })),
			h("div", { className: "row" }, h("span", { className: "hint" }, tr`用编辑器打开：`), editorLinks(w.path).map(([name, href]) => h("a", { className: "btn", href }, name))),
		] : h("p", null, WHY()[w.reason] ?? tr`工作区现在打不开。`))),
		h("div", { className: "row" }, button(ctx, tr`改完了，提交结果`, submit, { kind: "primary", key: `takeover:${task.id}` })));
}
