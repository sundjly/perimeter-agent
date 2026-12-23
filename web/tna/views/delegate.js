/** 委派框：说一句话，看到归到了哪里，一步改正。在任务页里默认是对这个任务说。 */
import { h, icon } from "../dom.js";
import { labels, tr, ts } from "../i18n.js";
import { button, field, input, select, tag } from "../ui.js";
import { stopVoice, voiceButton, voiceNotice } from "../voice.js";

const state = { result: undefined, direct: false, moving: false, targets: [], needProject: false };
const HEAD = labels({ attached: "归到已有任务", created: "新建了任务", undone: "已撤销", chat: "没有建任务", ask: "归到哪里？" });

/** 还能收消息的任务；其余的（已验收、已取消）说了也没人处理 */
const LISTENING = ["draft", "clarifying", "ready", "running", "waiting", "verifying", "in_review", "changes_requested", "failed"];

export function delegateBar(ctx) {
	const task = ctx.route.view === "task" && LISTENING.includes(ctx.data?.task?.state) ? ctx.data.task : undefined;
	const toKey = `delegate:to:${task?.id}`;
	const target = () => (task && ctx.draft(toKey, "this") === "this" ? task : undefined);
	const direct = target();
	const fallback = ctx.projects.length === 1 ? ctx.projects[0].id : "";
	const send = () => ctx.act("delegate", async () => {
		const text = ctx.draft("delegate:text", "").trim();
		if (!text) return;
		stopVoice();
		const project = ctx.draft("delegate:project", fallback);
		const kind = ctx.draft("delegate:kind", "");
		// 发送时再认一次对象：刚改完选择、还没重绘就按了回车，也不能发错地方
		const to = target();
		// 判断归到哪要等模型：框先腾出来，人可以接着打下一句
		ctx.clearDraft("delegate:text");
		ctx.render();
		try {
			state.result = await ctx.api.write("/messages", to ? { text, taskId: to.id } : { text, ...(project ? { project } : {}), ...(kind ? { kind } : {}) });
		} catch (err) {
			ctx.setDraft("delegate:text", [text, ctx.draft("delegate:text", "")].filter(Boolean).join("\n"));
			throw err;
		}
		state.direct = Boolean(to);
		state.moving = false;
		state.needProject = false;
		await ctx.reload();
	});
	const form = h("form", {
		className: "delegate",
		ariaLabel: tr`委派`,
		on: {
			submit: (e) => {
				e.preventDefault();
				void send();
			},
		},
	},
		input(ctx, "delegate:text", {
			tagName: "textarea", rows: 1, placeholder: direct ? tr`给这个任务补充一句…` : tr`交给它一件事…`, ariaLabel: direct ? tr`给这个任务的补充` : tr`要委派的事`, className: "delegate-text",
			onKeydown: (e) => {
				// 组字时的回车是选字；229 是部分浏览器在组字结束那一下给的键值
				if (e.key !== "Enter" || e.shiftKey || e.isComposing || e.keyCode === 229) return;
				e.preventDefault();
				e.target.form.requestSubmit();
			},
		}),
		h("div", { className: "delegate-tools" },
			task && select(ctx, toKey, [["this", tr`发给这个任务`], ["auto", tr`交办别的事`]], { initial: "this", ariaLabel: tr`发给谁` }),
			!direct && [
				select(ctx, "delegate:project", [["", tr`项目自动判断`], ...ctx.projects.map((p) => [p.id, p.name])], { initial: fallback, ariaLabel: tr`项目` }),
				select(ctx, "delegate:kind", [["", tr`类型自动`], ["task", tr`单个任务`], ["requirement", tr`需求`]], { ariaLabel: tr`类型` }),
			],
			h("span", { className: "hint keys" }, tr`回车发送，Shift+回车换行`),
			voiceButton(ctx, "delegate:text"),
			h("button", { type: "submit", className: "send", disabled: ctx.isBusy("delegate"), ariaLabel: ctx.isBusy("delegate") ? tr`发送中` : tr`发送`, title: tr`发送` },
				ctx.isBusy("delegate") ? h("span", { className: "spinner" }) : icon("send"))));
	return h("div", { className: "composer" },
		ctx.sheetOpen && h("div", { className: "sheet-head" }, h("strong", null, tr`交办新任务`),
			h("button", { type: "button", className: "icon-btn", ariaLabel: tr`关闭`, title: tr`关闭（Esc）`, on: { click: ctx.closeSheet } }, icon("close"))),
		state.result && resultPanel(ctx, state.result), voiceNotice(ctx, "delegate:text"), form);
}

function resultPanel(ctx, result) {
	const follow = (path, body) => ctx.act("delegate", async () => {
		try {
			state.result = await ctx.api.write(`/messages/${encodeURIComponent(result.messageId)}/${path}`, body);
		} catch (err) {
			// 建任务要有项目；猜不出来时让人选一个再发
			if (!(body?.newTask && err.code === "invalid_input" && err.source.includes("项目"))) throw err;
			state.needProject = true;
			return;
		}
		state.moving = false;
		state.needProject = false;
		state.direct = false;
		await ctx.reload();
	});
	const newTask = () => {
		const project = state.needProject ? ctx.draft("delegate:newproject", ctx.projects[0]?.id ?? "") : "";
		return follow("reassign", { newTask: true, ...(project ? { project } : {}) });
	};
	const open = (task) => ctx.go({ view: task.state === "clarifying" ? "contract" : "task", id: task.id });
	const close = () => {
		state.result = undefined;
		state.moving = false;
		state.needProject = false;
		ctx.render();
	};
	const actions = [];
	if (result.action === "attached" || result.action === "created") {
		actions.push(button(ctx, tr`打开任务`, () => open(result.task)));
		actions.push(button(ctx, tr`改到别的任务`, async () => {
			const { tasks } = await ctx.api.get("/tasks?state=draft,clarifying,ready,running,waiting,verifying,in_review,changes_requested&limit=100");
			state.targets = tasks.filter((t) => t.id !== result.task.id);
			state.moving = true;
			ctx.render();
		}, { busyKey: "delegate" }));
		if (result.action === "attached") actions.push(button(ctx, tr`拆成新任务`, newTask, { busyKey: "delegate" }));
		actions.push(button(ctx, tr`撤销`, () => follow("undo"), { busyKey: "delegate" }));
	}
	// 判断错了也不能丢：原话还在服务端，一步就能建成任务
	if (result.action === "chat") actions.push(button(ctx, tr`仍然建任务`, newTask, { busyKey: "delegate" }));
	if (result.canRecreate) actions.push(button(ctx, tr`另建新任务`, newTask, { busyKey: "delegate" }));
	return h("div", { className: "delegate-result", role: "status" },
		h("div", { className: "delegate-line" },
			tag(state.direct && result.action === "attached" ? tr`已补充给` : HEAD[result.action] ?? String(result.action)),
			result.task && h("strong", null, result.task.title),
			h("span", { className: "hint" }, ts(result.reason)),
			h("button", { type: "button", className: "link close", on: { click: close } }, tr`关闭`)),
		result.action === "ask" && h("ul", { className: "candidates" },
			(result.options ?? []).map((o) => h("li", null,
				button(ctx, o.title, () => follow("reassign", { taskId: o.taskId }), { busyKey: "delegate" }),
				o.confidence > 0 && h("span", { className: "hint" }, `${Math.round(o.confidence * 100)}% · ${ts(o.reason)}`))),
			h("li", null, button(ctx, tr`新任务`, newTask, { kind: "primary", busyKey: "delegate" }))),
		state.needProject && h("div", { className: "row" },
			field(tr`建在哪个项目（选好后再点一次）`, select(ctx, "delegate:newproject", ctx.projects.map((p) => [p.id, p.name]), { initial: ctx.projects[0]?.id }))),
		actions.length > 0 && h("div", { className: "row" }, actions),
		state.moving && h("div", { className: "row" },
			state.targets.length === 0 ? h("span", { className: "hint" }, tr`没有其他进行中的任务。`) : [
				field(tr`目标任务`, select(ctx, "delegate:target", state.targets.map((t) => [t.id, t.title]), { initial: state.targets[0].id })),
				button(ctx, tr`改过去`, () => follow("reassign", { taskId: ctx.draft("delegate:target") }), { busyKey: "delegate" }),
			]));
}
