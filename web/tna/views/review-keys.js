/**
 * 审阅页的键盘流：a 接受、r 要求修改、j/k 换一件、e 展开或收起证据。
 * 接受撤不回来，所以 a 只走到按钮跟前，回车才算数；还有没看的，就带去下一处没看的。
 */
import { tr } from "../i18n.js";
import { reviewQueue } from "../review-model.js";

const find = (selector) => document.querySelector(`#view ${selector}`);

function accept(ctx) {
	const need = find(".missing .link");
	if (need) return need.click();
	const target = find(".second-step input") ?? find(".btn.accept:not(:disabled)");
	if (!target) return;
	target.focus();
	ctx.say(target.matches("input") ? tr`核对后按空格勾选，再按 Tab 到确认` : tr`按回车接受`);
}

function changes(ctx) {
	const toggle = find('[data-key="do-changes"]');
	if (!toggle) return;
	if (toggle.ariaExpanded !== "true") toggle.click();
	ctx.afterRender(() => find(".panel textarea")?.focus());
	ctx.render();
}

function evidence(ctx) {
	const list = (selector) => [...document.querySelectorAll(`#view ${selector}`)];
	const heads = list(".block-head[aria-expanded]");
	const open = heads.some((el) => el.ariaExpanded === "false");
	for (const el of heads) ctx.setOpen(el.dataset.key, open);
	if (open) ctx.afterRender(() => list(".evidence-line [data-key][aria-expanded=false]").forEach((el) => ctx.setOpen(el.dataset.key, true)));
}

/** 焦点不在任何控件上时，回车也走完成卡的主按钮；控件上的回车归控件自己 */
function enter(ctx) {
	// 点一下空白处，焦点落在 #view 上
	const idle = [document.body, document.getElementById("view")].includes(document.activeElement);
	const primary = idle ? find(".done-card .btn.primary") : null;
	primary?.click();
	return Boolean(primary);
}

export function reviewKey(ctx, key) {
	if (key === "Enter") return enter(ctx);
	const { prev, next } = reviewQueue(ctx.inbox, ctx.route.id);
	const go = (id) => (id ? ctx.go({ view: "review", id }) : ctx.say(tr`没有别的待审阅了`));
	const run = { a: () => accept(ctx), r: () => changes(ctx), e: () => evidence(ctx), j: () => go(next), k: () => go(prev) }[key];
	run?.();
	return Boolean(run);
}
