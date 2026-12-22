/** 右侧图标条：同一个任务的几个视图之间一步切换；审阅页另外给出各区块的快速跳转。 */
import { h, icon } from "./dom.js";
import { tr } from "./i18n.js";
import { BLOCK_LABELS } from "./model.js";

const HAS_CARD = ["in_review", "accepted"];
const JUMPS = [["risk", "risk"], ["criteria", "criteria"], ["changes", "changes"]];

export function railItems(ctx, data) {
	const task = data?.task;
	if (!task) return [];
	const here = ctx.route.view;
	const link = (view, name, text, route) => h("button", {
		type: "button", role: "link", className: "icon-btn", title: text, ariaLabel: text, ariaCurrent: here === view ? "page" : undefined,
		on: { click: () => ctx.go(route) },
	}, icon(name));
	const id = task.id;
	const jumps = here !== "review" ? [] : JUMPS.map(([block, name]) => h("button", {
		type: "button", className: "icon-btn", title: tr`跳到${BLOCK_LABELS[block]}`, ariaLabel: tr`跳到${BLOCK_LABELS[block]}`,
		on: { click: () => document.querySelector(`[data-block="${block}"]`)?.scrollIntoView({ block: "start", behavior: "smooth" }) },
	}, icon(name)));
	const links = [
		link("task", "task", tr`任务过程`, { view: "task", id }),
		task.state === "clarifying" && link("contract", "contract", tr`契约`, { view: "contract", id }),
		HAS_CARD.includes(task.state) && link("review", "review", tr`审阅`, { view: "review", id }),
		link("trace", "trace", tr`链路`, { view: "trace", id }),
		task.manifests?.length > 0 && link("context", "context", tr`带了哪些上下文`, { view: "context", id: task.manifests.at(-1), task: id }),
	].filter(Boolean);
	// 只有当前这一页时没有可切换的
	if (links.length + jumps.length < 2) return [];
	return jumps.length > 0 ? [...links, h("span", { className: "rail-line" }), ...jumps] : links;
}
