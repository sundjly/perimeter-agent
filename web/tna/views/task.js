import { h } from "../dom.js";
import { AUTONOMY_LABELS, describeChanges, describeEvent, doneCount, formatDuration, formatTime, formatUsd, progressText, stateLabel, STATE_LABELS } from "../model.js";
import { button, copyable, empty, field, input, lazyBlock, riskChip, section, select, tag } from "../ui.js";
import { decisionPanel } from "./decision.js";

const path = (id, action) => `/tasks/${encodeURIComponent(id)}${action ? `/${action}` : ""}`;
const BALL = { agent: "Agent 在做", human: "等人处理", system: "系统处理中", external: "等外部" };
const ENDED = ["accepted", "cancelled"];
const PLAN = { pending: "未开始", active: "进行中", done: "完成", skipped: "跳过" };
const OPEN_STATES = ["draft", "clarifying", "ready", "running", "waiting", "verifying", "in_review", "changes_requested"];

/** 需要一两个字段的操作：点开 → 填 → 确定 */
function formAction(ctx, task, id, title, fields, run) {
	const key = `task:${task.id}:${id}`;
	const busyKey = `task:${task.id}`;
	const open = ctx.isOpen(key);
	return {
		toggle: button(ctx, title, () => ctx.setOpen(key, !open), { ariaExpanded: String(open), key }),
		form: open && h("div", { className: "panel" },
			fields.map(([name, text, control]) => field(text, control ? control(`${key}:${name}`) : input(ctx, `${key}:${name}`, { tagName: "textarea", rows: 2 }))),
			button(ctx, `确定${title}`, () => {
				const values = Object.fromEntries(fields.map(([name, , , initial]) => [name, String(ctx.draft(`${key}:${name}`, initial ?? "")).trim()]));
				const missing = fields.find(([name]) => !values[name]);
				if (missing) return ctx.say(`请填写：${missing[1]}`, "bad");
				return ctx.act(busyKey, async () => {
					await run(values);
					ctx.clearDraft(...fields.map(([name]) => `${key}:${name}`));
					ctx.setOpen(key, false);
					ctx.say(`已${title}`);
					await ctx.reload();
				});
			}, { kind: "primary", busyKey })),
	};
}

/** 可并入的目标：同一项目、还没结束的其他任务 */
function mergeTargets(ctx, task, key) {
	const res = ctx.lazy(`merge:${task.id}:${task.version}`, () => ctx.api.get(`/tasks?project=${encodeURIComponent(task.project)}&limit=200`));
	return lazyBlock(res, ({ tasks }) => select(ctx, key, [["", "选一个任务"],
		...tasks.filter((t) => t.id !== task.id && !ENDED.includes(t.state)).map((t) => [t.id, `${t.title}（${stateLabel(t.state)}）`])]));
}

function actions(ctx, task) {
	const post = (action, body) => ctx.api.write(path(task.id, action), body);
	const open = OPEN_STATES.includes(task.state);
	const mine = task.ownership.executor === `human:${ctx.me.actor}`;
	const list = [
		task.state === "failed" && formAction(ctx, task, "retry", "重试", [["reason", "重试原因"]], (v) => post("retry", v)),
		mine && task.state === "running" && formAction(ctx, task, "submit", "提交结果", [["summary", "做了什么"]], (v) => post("submit", v)),
		open && formAction(ctx, task, "handoff", "移交", [["to", "交给谁"], ["note", "交接说明"]], (v) => post("handoff", v)),
		!ENDED.includes(task.state) && !task.relations.parent && task.relations.children.length === 0
			&& formAction(ctx, task, "merge", "并入另一个任务", [["into", "并入哪个任务", (k) => mergeTargets(ctx, task, k)]], (v) => post("merge", v)),
		task.state === "accepted" && formAction(ctx, task, "defect", "报告缺陷", [["description", "验收后发现了什么问题"]], (v) => post("defects", v)),
		(open || task.state === "failed") && formAction(ctx, task, "cancel", "取消任务", [["reason", "取消原因"]], (v) => post("cancel", v)),
		open && task.contract && formAction(ctx, task, "autonomy", "改自主程度", [
			["level", "自主程度", (k) => select(ctx, k, Object.entries(AUTONOMY_LABELS), { initial: task.contract.autonomy }), task.contract.autonomy],
			["reason", "原因"],
		], (v) => post("autonomy", v)),
	].filter(Boolean);
	return h("div", null,
		h("div", { className: "row" },
			task.state === "in_review" && button(ctx, "去审阅", () => ctx.go({ view: "review", id: task.id }), { kind: "primary" }),
			task.state === "clarifying" && button(ctx, "确认契约", () => ctx.go({ view: "contract", id: task.id }), { kind: "primary" }),
			["clarifying", "ready", "running", "waiting", "verifying", "changes_requested"].includes(task.state) && !mine && button(ctx, "接管", () => ctx.act(`task:${task.id}`, async () => {
				await post("takeover");
				ctx.say("已接管，自动运行停止。做完后在这里提交。");
				await ctx.reload();
			}), { busyKey: `task:${task.id}` }),
			task.manifests.length > 0 && button(ctx, "上下文清单", () => ctx.go({ view: "context", id: task.manifests.at(-1), task: task.id })),
			list.map((a) => a.toggle)),
		list.map((a) => a.form));
}

function spotCheck(ctx, task) {
	if (!task.acceptedBy?.policyId) return null;
	const noteKey = `spot:${task.id}`;
	const send = (pass) => ctx.act(`task:${task.id}`, async () => {
		const note = ctx.draft(noteKey, "").trim();
		if (!pass && !note) return ctx.say("不通过要写明问题", "bad");
		await ctx.api.write(`/spot-checks/${encodeURIComponent(task.id)}`, { pass, ...(note ? { note } : {}) });
		ctx.clearDraft(noteKey);
		ctx.say(pass ? "抽检通过" : "抽检未通过，这类任务会降级");
		await ctx.reload();
	});
	return section("抽检",
		h("p", null, "这个任务是按策略自动验收的。看一下结果是否没问题。"),
		field("说明", input(ctx, noteKey)),
		h("div", { className: "row" },
			button(ctx, "没问题", () => send(true), { busyKey: `task:${task.id}` }),
			button(ctx, "有问题", () => send(false), { kind: "danger", busyKey: `task:${task.id}` })));
}

function usage(task, { activeMs, costUsd, interruptsUsed }) {
	const budget = task.contract?.budget;
	const rows = [
		["时长", activeMs / 60_000, budget?.timeMin, (v) => (v > 0 && v < 1 ? "不到 1 分钟" : `${Math.round(v)} 分钟`)],
		["费用", costUsd, budget?.costUsd, formatUsd],
		["打断", interruptsUsed, budget?.interrupts, (v) => `${v} 次`],
	];
	return section("用量与预算", h("dl", { className: "usage" }, rows.map(([name, used, limit, format]) => [
		h("dt", null, name),
		h("dd", null, format(used), limit === undefined ? "" : ` / ${format(limit)}`,
			limit !== undefined && h("progress", { max: limit || 1, value: Math.min(used, limit || 1), ariaLabel: `${name}用量` })),
	])));
}

export const taskView = {
	async load(ctx, route) {
		const [detail, events] = await Promise.all([ctx.api.get(path(route.id)), ctx.api.get(path(route.id, "events"))]);
		return { ...detail, events: events.events, version: detail.task.version };
	},
	snapshot: (data) => data?.task,
	describe: describeChanges,
	render(ctx, { task, progress, children, rollup, events }) {
		const briefKey = `brief:${task.id}`;
		const brief = ctx.isOpen(briefKey) && ctx.lazy(`${briefKey}:${task.version}`, () => ctx.api.get(path(task.id, "brief")));
		const open = task.decisionRequests.filter((r) => r.status === "open");
		// 有子任务时看合计：预算是分下去花的，决定也多半在子任务里做
		const total = rollup ?? { ...task.usage, interruptsUsed: task.interruptsUsed, decisions: task.decisions };
		const links = (title, ids) => ids.length > 0 && h("p", null, `${title}：`, ids.map((id) => button(ctx, id, () => ctx.go({ view: "task", id }), { kind: "link" })));
		const relations = [links("依赖", task.relations.dependsOn), links("父任务", task.relations.parent ? [task.relations.parent] : []), links("相关", task.relations.related), links("已并入", task.relations.duplicateOf ? [task.relations.duplicateOf] : [])].filter(Boolean);
		return h("div", { className: "task" },
			h("div", { className: "page-head" }, h("h1", null, task.title),
				h("span", { className: "item-meta" }, tag(stateLabel(task.state), "accent"), task.risk && riskChip(task.risk.level), h("span", null, BALL[task.ball] ?? task.ball), h("span", null, ctx.project(task.project)?.name ?? task.project), h("span", null, `委派人 ${task.ownership.delegator}`))),
			h("p", { className: "goal" }, task.intent.goal),
			task.waitingOn && h("p", { className: "notice warn" }, `在等：${task.waitingOn.reason}`),
			task.failure && h("p", { className: "notice bad" }, `失败原因：${task.failure.reason}`),
			actions(ctx, task),
			open.map((r) => section("需要你决定", h("p", null, r.question), decisionPanel(ctx, task.id, r))),
			spotCheck(ctx, task),
			h("div", { className: "task-grid" },
				h("div", null,
					task.plan.length > 0 && section("计划", h("ol", { className: "plan" }, task.plan.map((p) => h("li", { className: p.status === "done" ? "done" : "" }, p.text, " ", tag(PLAN[p.status] ?? p.status))))),
					children.length > 0 && section("子任务",
						progress && h("p", null, `${progressText(progress)} · `,
							Object.entries(progress.byState).map(([s, n]) => `${STATE_LABELS[s] ?? s} ${n}`).join("，")),
						progress && h("progress", { max: progress.total || 1, value: doneCount(progress), ariaLabel: "子任务完成进度" }),
						h("ul", { className: "plain" }, children.map((c) => h("li", null,
							button(ctx, c.title, () => ctx.go({ view: "task", id: c.id }), { kind: "link" }), " ", tag(stateLabel(c.state)),
							progress?.blocked.filter((b) => b.taskId === c.id).map((b) => h("span", { className: "hint" }, ` ${b.reason}`)))))),
					relations.length > 0 && section("关联", relations),
					section("决定记录", total.decisions.length === 0 ? empty("还没有记录。") : h("ul", { className: "plain" }, total.decisions.map((d) => h("li", null,
						h("strong", null, d.question), ` → ${d.choice}`, h("span", { className: "hint" }, ` ${d.rationale}（${d.by.id}，${formatTime(d.at)}）`))))),
					usage(task, total),
					section("任务简报",
						button(ctx, ctx.isOpen(briefKey) ? "收起简报" : "查看简报", () => ctx.setOpen(briefKey, !ctx.isOpen(briefKey)), { key: briefKey }),
						brief && lazyBlock(brief, (v) => copyable(ctx, v.markdown, `${briefKey}:text`)))),
				h("div", null, section("时间线", h("ol", { className: "timeline" }, [...events].reverse().map((e) => {
					const item = describeEvent(e);
					return h("li", null, h("time", null, formatTime(item.at)), h("span", null, item.who && h("strong", null, `${item.who} `), item.text));
				}))), h("p", { className: "hint" }, `创建于 ${formatDuration(Date.now() - task.createdAt)}前`))));
	},
};
