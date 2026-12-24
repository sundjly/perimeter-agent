import { h, icon } from "../dom.js";
import { labels, tr, ts } from "../i18n.js";
import { formatSpan, KIND_LABELS, liveSteps, SPAN_STATUS_LABELS, spanFailed, stepLabel } from "../trace-model.js";
import { agentOptions, AUTONOMY_LABELS, describeChanges, describeEvent, doneCount, executorName, foldEvents, formatDuration, formatTime, formatUsd, parseExecutor, progressText, stateLabel, STATE_LABELS, toneOf } from "../model.js";
import { button, copyable, field, heading, input, lazyBlock, riskChip, section, select, tag } from "../ui.js";
import { decisionPanel } from "./decision.js";
import { practiceCard } from "./practice.js";
import { originSection, pullsSection, releasePanel } from "./release.js";
import { holding, takeoverPanel } from "./takeover.js";

const path = (id, action) => `/tasks/${encodeURIComponent(id)}${action ? `/${action}` : ""}`;
const BALL = labels({ agent: "Agent 在做", human: "等人处理", system: "系统处理中", external: "等外部" });
const ENDED = ["accepted", "cancelled"];
const PLAN = labels({ pending: "未开始", active: "进行中", done: "完成", skipped: "跳过" });
const MOVING = ["draft", "ready", "running", "verifying", "changes_requested"];
/** 这两种状态下列出正在做的步骤 */
const LIVE = ["running", "verifying"];
/** 单个步骤不发任务事件，推送叫不醒页面，这期间自己重读 */
const POLL = 1000;
const STEP_ICONS = { model: "model", tool: "tool", check: "review", diff: "changes" };
/** 默认只展开最近这些节点 */
const RECENT = 14;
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
			button(ctx, tr`确定${title}`, () => {
				const values = Object.fromEntries(fields.map(([name, , , initial]) => [name, String(ctx.draft(`${key}:${name}`, initial ?? "")).trim()]));
				const missing = fields.find(([name]) => !values[name]);
				if (missing) return ctx.say(tr`请填写：${missing[1]}`, "bad");
				return ctx.act(busyKey, async () => {
					await run(values);
					ctx.clearDraft(...fields.map(([name]) => `${key}:${name}`));
					ctx.setOpen(key, false);
					ctx.say(tr`已${title}`);
					await ctx.reload();
				});
			}, { kind: "primary", busyKey })),
	};
}

/** 可并入的目标：同一项目、还没结束的其他任务 */
function mergeTargets(ctx, task, key) {
	const res = ctx.lazy(`merge:${task.id}:${task.version}`, () => ctx.api.get(`/tasks?project=${encodeURIComponent(task.project)}&limit=200`));
	return lazyBlock(res, ({ tasks }) => select(ctx, key, [["", tr`选一个任务`],
		...tasks.filter((t) => t.id !== task.id && !ENDED.includes(t.state)).map((t) => [t.id, tr`${t.title}（${stateLabel(t.state)}）`])]));
}

function actions(ctx, task) {
	const post = (action, body) => ctx.api.write(path(task.id, action), body);
	const open = OPEN_STATES.includes(task.state);
	const mine = task.ownership.executor === `human:${ctx.me.actor}`;
	const list = [
		task.state === "failed" && formAction(ctx, task, "retry", tr`重试`, [["reason", tr`重试原因`]], (v) => post("retry", v)),
		holding(ctx, task) && formAction(ctx, task, "submit", tr`提交结果`, [["summary", tr`做了什么`]], (v) => post("submit", v)),
		open && formAction(ctx, task, "handoff", tr`移交`, [["to", tr`交给谁`], ["note", tr`交接说明`]], (v) => post("handoff", v)),
		!ENDED.includes(task.state) && !task.relations.parent && task.relations.children.length === 0
			&& formAction(ctx, task, "merge", tr`并入另一个任务`, [["into", tr`并入哪个任务`, (k) => mergeTargets(ctx, task, k)]], (v) => post("merge", v)),
		task.state === "accepted" && formAction(ctx, task, "defect", tr`报告缺陷`, [["description", tr`验收后发现了什么问题`]], (v) => post("defects", v)),
		(open || task.state === "failed") && formAction(ctx, task, "cancel", tr`取消任务`, [["reason", tr`取消原因`]], (v) => post("cancel", v)),
		open && task.contract && formAction(ctx, task, "autonomy", tr`改自主程度`, [
			["level", tr`自主程度`, (k) => select(ctx, k, Object.entries(AUTONOMY_LABELS), { initial: task.contract.autonomy }), task.contract.autonomy],
			["reason", tr`原因`],
		], (v) => post("autonomy", v)),
		(open || task.state === "failed") && task.contract && !mine && (ctx.me.agents ?? []).length > 0 && formAction(ctx, task, "executor", tr`换 agent`, [
			["executor", tr`由谁接着做`, (k) => select(ctx, k, agentOptions(ctx.me.agents), { initial: task.ownership.executor.replace(/^agent:/, "") }), task.ownership.executor.replace(/^agent:/, "")],
			["reason", tr`原因`],
		], (v) => post("executor", { executor: parseExecutor(v.executor), reason: v.reason })),
	].filter(Boolean);
	return h("div", null,
		h("div", { className: "row" },
			["clarifying", "ready", "running", "waiting", "verifying", "changes_requested"].includes(task.state) && !mine && button(ctx, tr`接管`, () => ctx.act(`task:${task.id}`, async () => {
				await post("takeover");
				ctx.say(tr`已接管，自动运行停止。做完后在这里提交。`);
				await ctx.reload();
			}), { busyKey: `task:${task.id}` }),
			task.manifests.length > 0 && button(ctx, tr`上下文清单`, () => ctx.go({ view: "context", id: task.manifests.at(-1), task: task.id })),
			list.map((a) => a.toggle)),
		list.map((a) => a.form));
}

function spotCheck(ctx, task) {
	if (!task.acceptedBy?.policyId) return null;
	const noteKey = `spot:${task.id}`;
	const send = (pass) => ctx.act(`task:${task.id}`, async () => {
		const note = ctx.draft(noteKey, "").trim();
		if (!pass && !note) return ctx.say(tr`不通过要写明问题`, "bad");
		await ctx.api.write(`/spot-checks/${encodeURIComponent(task.id)}`, { pass, ...(note ? { note } : {}) });
		ctx.clearDraft(noteKey);
		ctx.say(pass ? tr`抽检通过` : tr`抽检未通过，这类任务会降级`);
		await ctx.reload();
	});
	return section(tr`抽检`,
		h("p", null, tr`这个任务是按策略自动验收的。看一下结果是否没问题。`),
		field(tr`说明`, input(ctx, noteKey)),
		h("div", { className: "row" },
			button(ctx, tr`没问题`, () => send(true), { busyKey: `task:${task.id}` }),
			button(ctx, tr`有问题`, () => send(false), { busyKey: `task:${task.id}` })));
}

function usage(task, { activeMs, costUsd, interruptsUsed }) {
	const budget = task.contract?.budget;
	const rows = [
		[tr`时长`, activeMs / 60_000, budget?.timeMin, (v) => (v > 0 && v < 1 ? tr`不到 1 分钟` : tr`${Math.round(v)} 分钟`)],
		[tr`费用`, costUsd, budget?.costUsd, formatUsd],
		[tr`打断`, interruptsUsed, budget?.interrupts, (v) => tr`${v} 次`],
	];
	return section(tr`用量与预算`, h("dl", { className: "usage" }, rows.map(([name, used, limit, format]) => [
		h("dt", null, name),
		h("dd", null, format(used), limit === undefined ? "" : ` / ${format(limit)}`,
			limit !== undefined && h("progress", { max: limit || 1, value: Math.min(used, limit || 1), ariaLabel: tr`${name}用量` })),
	])));
}

/** 这份契约以后还用得上：负责人存了就生效，别人存的等负责人采用 */
function saveTemplate(ctx, task) {
	const key = `save-tpl:${task.id}`;
	const open = ctx.isOpen(key);
	return [
		button(ctx, tr`存为模板`, () => ctx.setOpen(key, !open), { ariaExpanded: String(open), key }),
		open && h("div", { className: "panel" },
			field(tr`模板名称`, input(ctx, `${key}:name`, { initial: task.taskType, maxLength: 200 }), tr`存下验收标准、约束、预算和拆法；以后「${task.taskType}」类任务起草时自动套用。`),
			button(ctx, tr`存下`, () => ctx.act(key, async () => {
				const name = ctx.draft(`${key}:name`, task.taskType).trim();
				const { template } = await ctx.api.write(path(task.id, "template"), name ? { name } : {});
				ctx.setOpen(key, false);
				ctx.say(template ? tr`已存成模板，下次起草就会套用。` : tr`已提交给项目负责人，采用后才会生效。`);
			}), { kind: "primary", busyKey: key, key: `${key}:go` })),
	];
}

/** 过程：从交办的那句话开始，关键节点单列，中间步骤折成一行；太早的先收着 */
function timeline(ctx, task, events) {
	// 创建那条的内容就是开头的原话，不再重复一行
	const created = events.find((e) => e.body?.type === "task.created");
	const items = foldEvents(events.filter((e) => e !== created));
	const allKey = `timeline:${task.id}:all`;
	const from = ctx.isOpen(allKey) ? 0 : Math.max(0, items.length - RECENT);
	const line = (e) => {
		const item = describeEvent(e);
		return h("li", null, h("span", null, item.who && `${item.who} `, item.text), h("time", null, formatTime(item.at)));
	};
	const birth = created && describeEvent(created);
	return h("ol", { className: "timeline" },
		h("li", { className: "origin-line" }, h("p", { className: "goal bubble" }, task.intent.goal),
			birth && h("span", null, tr`${birth.who} 创建任务 · ${formatTime(birth.at)}`)),
		from > 0 && h("li", null, button(ctx, tr`更早的 ${from} 条`, () => ctx.setOpen(allKey, true), { kind: "quiet", key: allKey })),
		items.slice(from).map((item) => {
			if (item.kind === "event") {
				return h("li", { className: item.human ? "event by-human" : "event" },
					h("span", { className: "event-text" }, item.who && h("strong", null, `${item.who} `), item.text), h("time", null, formatTime(item.at)));
			}
			const key = `steps:${task.id}:${item.seq}`;
			const open = ctx.isOpen(key);
			return h("li", { className: "steps" },
				h("button", { type: "button", className: "steps-head", ariaExpanded: String(open), data: { key }, on: { click: () => ctx.setOpen(key, !open) } }, item.label, icon("forward")),
				open && h("ol", { className: "steps-body" }, item.events.map(line)));
		}));
}

/** 服务端时钟减本机时钟：步骤的时间戳是服务端打的 */
let skew = 0;
let polling = false;
/** 步骤第一次出现的时刻：页面整块重画时，只有新来的行才滑进来 */
const firstSeen = new Map();

const elapsed = (ms) => (ms < 60_000 ? tr`${Math.max(0, Math.floor(ms / 1000))} 秒` : formatSpan(ms));

/** 挂在页面上时每秒走一次时间、重读一次；数据没变就不重画，下拉框和选中的文字不受打扰 */
function watch(ctx, el) {
	ctx.afterRender(() => {
		const timer = setInterval(() => {
			if (!el.isConnected) return clearInterval(timer);
			for (const t of el.querySelectorAll("[data-since]")) {
				const ms = Date.now() + skew - Number(t.dataset.since);
				t.textContent = t.dataset.head ? tr`已用 ${elapsed(ms)}` : formatSpan(ms);
			}
			if (polling || document.visibilityState !== "visible") return;
			polling = true;
			void ctx.reload().finally(() => (polling = false));
		}, POLL);
	});
	return el;
}

function liveList(ctx, task, title, spans) {
	const trace = button(ctx, tr`看链路`, () => ctx.go({ view: "trace", id: task.id }), { kind: "link", key: "live:trace" });
	const { steps, since } = liveSteps(spans);
	if (steps.length === 0) return watch(ctx, h("p", { className: "now" }, h("span", { className: "spinner" }), title, " ", trace));
	const at = Date.now();
	const row = (span) => {
		if (!firstSeen.has(span.id)) firstSeen.set(span.id, at);
		const age = at - firstSeen.get(span.id);
		const running = span.status === "running";
		const label = stepLabel(span);
		const took = span.attrs?.replayed ? "—" : formatSpan((span.endedAt ?? at + skew) - span.startedAt);
		return h("li", {
			className: `activity-step${running ? " running" : ""}${age < 300 ? " enter" : ""}`,
			// 重画后动画从原来的位置接着走
			vars: { "--age": `${-age}ms`, "--phase": `${-(at % 1600)}ms` },
		},
		h("span", { className: "activity-icon" }, icon(STEP_ICONS[span.kind])),
		h("span", { className: "sr-only" }, KIND_LABELS[span.kind], running ? ` ${SPAN_STATUS_LABELS.running}` : ""),
		h("code", { className: "activity-label", title: label }, label),
		spanFailed(span) && h("span", { className: `span-status ${span.status === "denied" ? "warn" : "bad"}` }, SPAN_STATUS_LABELS[span.status]),
		h("span", { className: "activity-took", data: running ? { since: String(span.startedAt) } : {} }, took));
	};
	return watch(ctx, h("section", { className: "panel-card activity", ariaLabel: tr`最近的步骤` },
		h("div", { className: "activity-head" }, h("span", { className: "activity-dot", ariaHidden: "true", vars: { "--phase": `${-(at % 1600)}ms` } }),
			h("strong", null, title), h("span", { className: "hint", data: { since: String(since), head: "1" } }, tr`已用 ${elapsed(at + skew - since)}`), trace),
		h("ol", null, steps.map(row))));
}

/** 最后一行说清现在怎样：在做哪一步、在等什么、为什么失败、或者一共做了多久 */
function nowLine(ctx, task, total, spans) {
	if (task.failure) return h("p", { className: "notice bad" }, tr`失败原因：${ts(task.failure.reason)}`);
	if (task.waitingOn) return h("p", { className: "now" }, h("span", { className: "needs-dot" }), tr`在等：${ts(task.waitingOn.reason)}`);
	// 接管人自己在做，不转圈
	if (holding(ctx, task)) return null;
	if (MOVING.includes(task.state)) {
		const step = task.plan.find((p) => p.status === "active");
		const title = step && task.state === "running" ? tr`正在做：${step.text}` : stateLabel(task.state);
		if (LIVE.includes(task.state)) return liveList(ctx, task, title, spans);
		return h("p", { className: "now" }, h("span", { className: "spinner" }), title, " ", button(ctx, tr`看链路`, () => ctx.go({ view: "trace", id: task.id }), { kind: "link" }));
	}
	return total.activeMs >= 60_000 && h("p", { className: "now" }, icon("work"), tr`一共工作了 ${formatDuration(total.activeMs)}`, " ", button(ctx, tr`看链路`, () => ctx.go({ view: "trace", id: task.id }), { kind: "link" }));
}

/** 要人做的事停靠在底部，滚到哪里都看得见 */
function askDock(ctx, task) {
	const open = task.decisionRequests.filter((r) => r.status === "open");
	const view = (name) => () => ctx.go({ view: name, id: task.id });
	const retry = () => {
		ctx.setOpen(`task:${task.id}:retry`, true);
		ctx.afterRender(() => document.querySelector(`[data-key="${CSS.escape(`task:${task.id}:retry:reason`)}"]`)?.focus());
	};
	const next = task.state === "in_review" ? [tr`结果已经准备好，等你审阅。`, tr`去审阅`, view("review")]
		: task.state === "clarifying" ? [tr`契约草案写好了，确认后开始执行。`, tr`确认契约`, view("contract")]
			: task.state === "failed" ? [tr`它停在这里了，重试还是放弃由你定。`, tr`写明原因再试`, retry] : undefined;
	if (open.length === 0 && !next && !task.practiceOnly) return null;
	return h("section", { className: "ask-dock", ariaLabel: task.practiceOnly ? tr`这件事要用真的 agent 来做` : tr`需要你决定` },
		task.practiceOnly && h("div", { className: "ask-card" }, practiceCard(ctx, task.id, task.intent.goal)),
		open.map((r) => h("div", { className: "ask-card" }, h("h2", null, ts(r.question)), decisionPanel(ctx, task.id, r))),
		next && h("div", { className: "ask-card ask-next" }, h("p", null, next[0]), button(ctx, next[1], next[2], { kind: "primary" })));
}

export const taskView = {
	async load(ctx, route) {
		const [detail, events] = await Promise.all([ctx.api.get(path(route.id)), ctx.api.get(path(route.id, "events"))]);
		let spans = [];
		if (LIVE.includes(detail.task.state) && !holding(ctx, detail.task)) {
			// 链路只是诊断数据，读不到就退回转圈
			const trace = await ctx.api.get(path(route.id, "trace")).catch(() => undefined);
			if (trace) {
				spans = trace.spans;
				skew = trace.now - Date.now();
			}
		}
		return { ...detail, events: events.events, spans, version: detail.task.version };
	},
	snapshot: (data) => data?.task,
	describe: describeChanges,
	render(ctx, { task, progress, children, rollup, events, spans }) {
		const briefKey = `brief:${task.id}`;
		const brief = ctx.isOpen(briefKey) && ctx.lazy(`${briefKey}:${task.version}`, () => ctx.api.get(path(task.id, "brief")));
		// 有子任务时看合计：预算是分下去花的，决定也多半在子任务里做
		const total = rollup ?? { ...task.usage, interruptsUsed: task.interruptsUsed, decisions: task.decisions };
		const links = (title, ids) => ids.length > 0 && h("p", null, tr`${title}：`, ids.map((id) => button(ctx, ctx.titleOf(id), () => ctx.go({ view: "task", id }), { kind: "link" })));
		const relations = [links(tr`依赖`, task.relations.dependsOn), links(tr`父任务`, task.relations.parent ? [task.relations.parent] : []), links(tr`相关`, task.relations.related), links(tr`已并入`, task.relations.duplicateOf ? [task.relations.duplicateOf] : [])].filter(Boolean);
		return h("div", { className: "task" },
			h("div", { className: "page-head" }, heading(ctx, task.project, task.title),
				h("span", { className: "item-meta" }, tag(stateLabel(task.state), "accent"), task.risk && riskChip(task.risk.level), h("span", null, BALL[task.ball] ?? task.ball), h("span", null, tr`委派人 ${task.ownership.delegator}`))),
			h("div", { className: "task-grid" },
				h("div", { className: "thread" },
					takeoverPanel(ctx, task),
					timeline(ctx, task, events),
					nowLine(ctx, task, total, spans),
					spotCheck(ctx, task),
					releasePanel(ctx, task),
					askDock(ctx, task)),
				h("aside", { className: "facts-col", ariaLabel: tr`任务信息` },
					originSection(task),
					pullsSection(task, children),
					task.plan.length > 0 && section(tr`计划`, h("ol", { className: "plan" }, task.plan.map((p) => h("li", { className: `step-${toneOf(p.status, Object.keys(PLAN))}` },
						h("span", { className: "step-mark", ariaHidden: "true" }), h("span", null, p.text), h("span", { className: "hint" }, PLAN[p.status] ?? p.status))))),
					children.length > 0 && section(tr`子任务`,
						progress && h("p", null, `${progressText(progress)} · `,
							Object.entries(progress.byState).map(([s, n]) => `${STATE_LABELS[s] ?? s} ${n}`).join(tr`，`)),
						progress && h("progress", { max: progress.total || 1, value: doneCount(progress), ariaLabel: tr`子任务完成进度` }),
						h("ul", { className: "plain" }, children.map((c) => h("li", null,
							button(ctx, c.title, () => ctx.go({ view: "task", id: c.id }), { kind: "link" }), " ", tag(stateLabel(c.state)),
							(ctx.me.agents ?? []).length > 1 && h("span", { className: "hint" }, ` ${executorName(ctx.me.agents, c.executor)}`),
							progress?.blocked.filter((b) => b.taskId === c.id).map((b) => h("span", { className: "hint" }, ` ${ts(b.reason)}`)))))),
					usage(task, total),
					total.decisions.length > 0 && section(tr`决定记录`, h("ul", { className: "plain" }, total.decisions.map((d) => h("li", null,
						h("strong", null, ts(d.question)), ` → ${ts(d.choice)}`, h("span", { className: "hint" }, tr` ${ts(d.rationale)}（${d.by.id}，${formatTime(d.at)}）`))))),
					relations.length > 0 && section(tr`关联`, relations),
					section(tr`任务简报`,
						button(ctx, ctx.isOpen(briefKey) ? tr`收起简报` : tr`查看简报`, () => ctx.setOpen(briefKey, !ctx.isOpen(briefKey)), { key: briefKey }),
						brief && lazyBlock(brief, (v) => copyable(ctx, v.markdown.split("\n").map(ts).join("\n"), `${briefKey}:text`))),
					task.contractConfirmed && !task.relations.parent && section(tr`契约模板`, saveTemplate(ctx, task)),
					section(tr`操作`, actions(ctx, task)))));
	},
};
