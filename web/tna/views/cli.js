/** `tna login`：在浏览器里确认，把登录交给这台电脑上的命令行。 */
import { h, visitLocal } from "../dom.js";
import { tr } from "../i18n.js";
import { button } from "../ui.js";

export const cliView = {
	load: () => ({}),
	render(ctx) {
		const { id: challenge, task: target = "" } = ctx.route;
		const [port, state] = target.split(".");
		const allow = () => ctx.act("cli", async () => {
			const { code } = await ctx.api.write("/session/cli", { challenge });
			if (!visitLocal(port, { code, state: state ?? "" })) ctx.say(tr`这个链接不完整，请重新运行 tna login。`, "bad");
		});
		return h("div", null,
			h("div", { className: "page-head" }, h("h1", null, tr`登录命令行`)),
			h("p", null, tr`这台电脑上的 tna 命令要以 ${ctx.me.actor} 的身份登录，之后能做你在界面上能做的所有事，包括验收。`),
			h("p", { className: "hint" }, tr`只有你自己刚刚运行了 tna login 才点确认；链接是别人发来的，请直接关掉。`),
			h("div", { className: "row" }, button(ctx, tr`确认登录`, allow, { kind: "primary", busyKey: "cli" }), button(ctx, tr`取消`, () => ctx.go({ view: "inbox" }), { kind: "quiet" })));
	},
};
