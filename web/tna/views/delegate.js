/** 顶部常驻的委派框：说一句话，看到归到了哪里，一步改正。 */
import { h } from "../dom.js";
import { button, field, input, select, tag } from "../ui.js";

const state = { result: undefined, moving: false, targets: [], needProject: false };
const HEAD = { attached: "归到已有任务", created: "新建了任务", undone: "已撤销", chat: "没有建任务", ask: "归到哪里？" };

export function delegateBar(ctx) {
	const fallback = ctx.projects.length === 1 ? ctx.projects[0].id : "";
	const send = () => ctx.act("delegate", async () => {
		const text = ctx.draft("delegate:text", "").trim();
		if (!text) return;
		const project = ctx.draft("delegate:project", fallback);
		const kind = ctx.draft("delegate:kind", "");
		state.result = await ctx.api.write("/messages", { text, ...(project ? { project } : {}), ...(kind ? { kind } : {}) });
		state.moving = false;
		state.needProject = false;
		ctx.clearDraft("delegate:text");
		await ctx.reload();
	});
	const form = h("form", {
		className: "delegate",
		ariaLabel: "委派",
		on: {
			submit: (e) => {
				e.preventDefault();
				void send();
			},
		},
	},
		input(ctx, "delegate:text", { placeholder: "交给它一件事…", ariaLabel: "要委派的事", className: "delegate-text" }),
		select(ctx, "delegate:project", [["", "项目自动判断"], ...ctx.projects.map((p) => [p.id, p.name])], { initial: fallback, ariaLabel: "项目" }),
		select(ctx, "delegate:kind", [["", "类型自动"], ["task", "任务"], ["requirement", "需求"]], { ariaLabel: "类型" }),
		h("button", { type: "submit", className: "btn primary", disabled: ctx.isBusy("delegate") }, ctx.isBusy("delegate") ? "发送中" : "发送"));
	return h("div", null, form, state.result && resultPanel(ctx, state.result));
}

function resultPanel(ctx, result) {
	const follow = (path, body) => ctx.act("delegate", async () => {
		try {
			state.result = await ctx.api.write(`/messages/${encodeURIComponent(result.messageId)}/${path}`, body);
		} catch (err) {
			// 建任务要有项目；猜不出来时让人选一个再发
			if (!(body?.newTask && err.code === "invalid_input" && err.message.includes("项目"))) throw err;
			state.needProject = true;
			return;
		}
		state.moving = false;
		state.needProject = false;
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
		actions.push(button(ctx, "打开任务", () => open(result.task)));
		actions.push(button(ctx, "改到别的任务", async () => {
			const { tasks } = await ctx.api.get("/tasks?state=draft,clarifying,ready,running,waiting,verifying,in_review,changes_requested&limit=100");
			state.targets = tasks.filter((t) => t.id !== result.task.id);
			state.moving = true;
			ctx.render();
		}, { busyKey: "delegate" }));
		if (result.action === "attached") actions.push(button(ctx, "拆成新任务", newTask, { busyKey: "delegate" }));
		actions.push(button(ctx, "撤销", () => follow("undo"), { busyKey: "delegate" }));
	}
	// 判断错了也不能丢：原话还在服务端，一步就能建成任务
	if (result.action === "chat") actions.push(button(ctx, "仍然建任务", newTask, { busyKey: "delegate" }));
	return h("div", { className: "delegate-result", role: "status" },
		h("div", { className: "delegate-line" },
			tag(HEAD[result.action] ?? String(result.action)),
			result.task && h("strong", null, result.task.title),
			h("span", { className: "hint" }, result.reason),
			h("button", { type: "button", className: "link close", on: { click: close } }, "关闭")),
		result.action === "ask" && h("ul", { className: "candidates" },
			(result.options ?? []).map((o) => h("li", null,
				button(ctx, o.title, () => follow("reassign", { taskId: o.taskId }), { busyKey: "delegate" }),
				h("span", { className: "hint" }, `${Math.round(o.confidence * 100)}% · ${o.reason}`))),
			h("li", null, button(ctx, "新任务", newTask, { kind: "primary", busyKey: "delegate" }))),
		state.needProject && h("div", { className: "row" },
			field("建在哪个项目（选好后再点一次）", select(ctx, "delegate:newproject", ctx.projects.map((p) => [p.id, p.name]), { initial: ctx.projects[0]?.id }))),
		actions.length > 0 && h("div", { className: "row" }, actions),
		state.moving && h("div", { className: "row" },
			state.targets.length === 0 ? h("span", { className: "hint" }, "没有其他进行中的任务。") : [
				field("目标任务", select(ctx, "delegate:target", state.targets.map((t) => [t.id, t.title]), { initial: state.targets[0].id })),
				button(ctx, "改过去", () => follow("reassign", { taskId: ctx.draft("delegate:target") }), { busyKey: "delegate" }),
			]));
}
