/** 契约确认：先看待澄清的问题，再看验收标准，一个主按钮确认。 */
import { h } from "../dom.js";
import { tr, ts } from "../i18n.js";
import { parseConstraint } from "../constraints.js";
import { addSubtask, agentOptions, AUTONOMY_LABELS, confirmRequest, contractEdited, contractForm, contractProblem, describeChanges, droppedRepos, dropSubtask, EFFECT_LABELS, formatTime, orderOptions, rebaseContract, restoreSubtask, rivalOptions, splitTask, stateLabel } from "../model.js";
import { button, empty, field, heading, input, section, select, tag } from "../ui.js";

const openedAt = new Map();

/** 开工前就看得出哪几条系统会对着改动核对、哪几条只是嘱咐 agent；边改边更新，不重绘整页 */
function constraintsField(form) {
	const kinds = h("ul", { className: "plain constraint-kinds" });
	const paint = () => kinds.replaceChildren(...form.constraints.split("\n").map((line) => line.trim()).filter(Boolean).map((line) => {
		const checked = Boolean(parseConstraint(line));
		return h("li", null, tag(checked ? tr`会核对` : tr`不核对`, checked ? "accent" : "quiet"), " ", line, " ",
			h("span", { className: "hint" }, checked ? tr`提交时系统对照改动核对，越过了会在审阅卡上标出来` : tr`只写给 agent 看，系统不核对`));
	}));
	paint();
	return h("div", null,
		field(tr`约束（每行一条）`, h("textarea", { rows: 3, value: form.constraints, data: { key: "constraints" }, on: { input: (e) => { form.constraints = e.target.value; paint(); } } })),
		kinds);
}
const MAX_RIVALS = 3;
/** 校验没过时该看哪一栏；按提示里的词找，顺序有意义（子任务在前，免得被别的词抢走） */
const PLACES = [[/子任务|subtask/i, ".subtasks-edit"], [/标准|criteri/i, ".criteria-edit"], [/预算|budget/i, ".grid-fields"], [/规模|size/i, ".sizes"]];
const path = (id, action) => `/tasks/${encodeURIComponent(id)}${action ? `/${action}` : ""}`;

const stampOf = (task) => JSON.stringify([task.intent.goal, task.intent.background, task.draft]);
const fresh = (task) => ({ stamp: stampOf(task), base: contractForm(task), form: contractForm(task) });

/**
 * 编辑中的表单跟着草案走：人没改过就直接换成新的；改过就标记过期，让人选了才能确认。
 */
function formFor(ctx, task) {
	const key = `contract:${task.id}`;
	let held = ctx.draft(key, undefined) ?? fresh(task);
	if (held.stamp !== stampOf(task) && !contractEdited(held.base, held.form)) held = { ...fresh(task), replaced: true };
	ctx.setDraft(key, held);
	return { key, held, outdated: held.stamp !== stampOf(task) };
}

function criterionRow(ctx, form, c, repoChecks) {
	const check = repoChecks.find((x) => x.id === c.checkId && x.repo === c.repo);
	return h("li", { className: "criterion-edit" },
		h("textarea", {
			rows: 1, maxLength: 4000, value: c.text, ariaLabel: tr`验收标准`, data: { key: `crit:${c.key}` },
			on: { input: (e) => (c.text = e.target.value) },
		}),
		h("div", { className: "criterion-meta" },
			tag(c.check === "machine" ? tr`机器检查` : tr`人判断`),
			c.repo && tag(c.repo),
			check && h("span", { className: "hint" }, check.label),
			c.command && h("details", null, h("summary", null, tr`查看命令`), h("code", null, c.command)),
			button(ctx, tr`删除`, () => {
				form.criteria.splice(form.criteria.indexOf(c), 1);
				ctx.render();
			}, { kind: "quiet", ariaLabel: tr`删除验收标准：${c.text}` })));
}

function addRow(ctx, task, form, repoChecks) {
	const textKey = `contract:${task.id}:new`;
	const typeKey = `contract:${task.id}:newType`;
	const add = () => {
		const text = ctx.draft(textKey, "").trim();
		if (!text) return ctx.say(tr`先写下这条标准`, "bad");
		const chosen = ctx.draft(typeKey, "human");
		const check = repoChecks[Number(chosen)];
		form.added += 1;
		form.criteria.push({ key: `new-${form.added}`, text, ...(chosen !== "human" && check ? { check: "machine", checkId: check.id, repo: check.repo } : { check: "human" }) });
		ctx.clearDraft(textKey);
		ctx.render();
	};
	return h("div", { className: "add-row" },
		input(ctx, textKey, { placeholder: tr`再加一条标准`, ariaLabel: tr`新的验收标准` }),
		select(ctx, typeKey, [["human", tr`人判断`], ...repoChecks.map((c, i) => [String(i), tr`机器检查：${c.repoName} · ${c.label}`])], { initial: "human", ariaLabel: tr`检查方式` }),
		button(ctx, tr`添加`, add));
}

/** 每一步：做什么、谁来做、排在谁后面 */
function steps(ctx, task, form) {
	const agents = agentOptions(ctx.me.agents ?? []);
	const main = form.executor || ctx.me.agents?.find((a) => a.default)?.id;
	const inherit = agents.find(([v]) => v === main)?.[1];
	const repos = task.draft.scope.resources.filter((r) => r.kind === "repo" && r.access === "write").map((r) => r.id);
	const pick = (s, name, label, value, options, set) => options.length > 1 && h("select", {
		value, ariaLabel: label, data: { key: `sub:${s.key}:${name}` },
		on: {
			change: (e) => {
				set(e.target.value);
				ctx.render();
			},
		},
	}, options.map(([v, t]) => h("option", { value: v }, t)));
	return h("ol", { className: "subtasks-edit" }, form.subtasks.map((s, i) => h("li", null,
		h("span", { className: "step-no", ariaHidden: "true" }, String(i + 1)),
		h("input", { type: "text", value: s.goal, placeholder: i === 0 ? tr`比如：写后端接口` : tr`比如：接上接口，做前端页面`, ariaLabel: tr`子任务 ${s.key} 的目标`, data: { key: `sub:${s.key}` }, on: { input: (e) => (s.goal = e.target.value) } }),
		h("div", { className: "step-meta" },
			s.mine && repos.length > 1 ? pick(s, "repo", tr`子任务 ${s.key} 改哪个仓库`, s.repo, repos.map((r) => [r, r]), (v) => (s.repo = v)) : repos.length > 1 && tag(s.repo),
			pick(s, "agent", tr`子任务 ${s.key} 由谁做`, s.executor, agents.length > 1 ? [["", inherit ? tr`默认（${inherit}）` : tr`默认`], ...agents] : [], (v) => (s.executor = v)),
			pick(s, "after", tr`子任务 ${s.key} 排在谁后面`, s.dependsOn.filter((k) => form.subtasks.some((x) => x.key === k)).join("\n"), orderOptions(form, s), (v) => (s.dependsOn = v ? v.split("\n") : [])),
			button(ctx, tr`不做`, () => {
				dropSubtask(form, s);
				ctx.render();
			}, { kind: "quiet", key: `sub:${s.key}:drop` })))));
}

function renderForm(ctx, task) {
	const { key, held, outdated } = formFor(ctx, task);
	const form = held.form;
	const project = ctx.project(task.project);
	const repoChecks = (project?.repos ?? []).flatMap((r) => r.checks.map((c) => ({ ...c, repo: r.id, repoName: r.name })));
	const draft = task.draft;
	const gone = droppedRepos(draft, form);
	const resources = draft.scope.resources.filter((r) => !(r.kind === "repo" && r.access === "write" && gone.has(r.id)));
	const busyKey = `confirm:${task.id}`;
	const others = rivalOptions(ctx.me.agents ?? [], task, form);
	form.rivals = form.rivals.filter((v) => others.some(([value]) => value === v));
	const confirm = () => {
		const problem = contractProblem(task, form);
		if (problem) {
			// 缺的那一栏多半在屏幕外：带过去，不让人自己找
			const [, where] = PLACES.find(([word]) => word.test(problem)) ?? [];
			const el = where && document.querySelector(`#view ${where}`);
			el?.scrollIntoView({ block: "center" });
			el?.querySelector("input, textarea")?.focus({ preventScroll: true });
			return ctx.say(problem, "bad");
		}
		return ctx.act(busyKey, async () => {
			await ctx.api.write(path(task.id, "confirm"), confirmRequest(task, form, Date.now() - openedAt.get(task.id)));
			ctx.attention.take();
			ctx.clearDraft(key);
			ctx.say(tr`契约已确认，开始执行。`);
			// 提交期间人可能已经走开，不把他拽回来
			if (ctx.route.view === "contract" && ctx.route.id === task.id) ctx.go({ view: "task", id: task.id });
		});
	};
	const budgetInput = (name, text) => field(text, h("input", {
		type: "number", min: "0", step: "any", inputMode: "decimal", value: form.budget[name], data: { key: `budget:${name}` },
		on: { input: (e) => (form.budget[name] = e.target.value) },
	}));

	return h("div", { className: "contract" },
		outdated && h("div", { className: "notice warn", role: "alert" },
			h("strong", null, tr`草案在你编辑时更新了。`),
			h("div", { className: "row" },
				button(ctx, tr`换成新草案（丢掉我的修改）`, () => {
					ctx.clearDraft(key);
					ctx.render();
				}),
				button(ctx, tr`保留我的修改`, () => {
					ctx.setDraft(key, { ...fresh(task), form: rebaseContract(held.base, form, task), rebased: true });
					ctx.render();
				}))),
		!outdated && held.replaced && h("div", { className: "notice warn", role: "status" }, tr`草案刚刚更新了，下面已经是新内容，请重新看一遍。`),
		!outdated && held.rebased && h("div", { className: "notice warn", role: "status" }, tr`你的修改已套到新草案上；草案里已经换掉的条目以新草案为准。请核对后再确认。`),
		draft.origin.templateId && h("p", { className: "hint from-template" }, tr`按模板「${draft.origin.templateName ?? draft.origin.templateId}」起草。`,
			button(ctx, tr`看模板`, () => ctx.go({ view: "knowledge", id: "templates", task: task.project }), { kind: "link" })),
		draft.openQuestions.length > 0 && h("div", { className: "questions" },
			h("h2", null, tr`先看这几个问题`),
			h("ul", null, draft.openQuestions.map((q) => h("li", null, ts(q)))),
			field(tr`补充说明`, input(ctx, `${key}:background`, { tagName: "textarea", rows: 2 }), tr`写下答案后让它重新起草；不影响结果的问题可以直接确认。`),
			button(ctx, tr`带着补充重新起草`, () => ctx.act(busyKey, async () => {
				const background = ctx.draft(`${key}:background`, "").trim();
				if (!background) return ctx.say(tr`先写补充说明`, "bad");
				await ctx.api.write(path(task.id, "redraft"), { background });
				ctx.clearDraft(key, `${key}:background`);
				await ctx.reload();
			}), { busyKey })),
		section(tr`验收标准（${form.criteria.length}）`,
			form.criteria.length ? h("ul", { className: "criteria-edit" }, form.criteria.map((c) => criterionRow(ctx, form, c, repoChecks))) : empty(tr`没有验收标准就没法判断做得对不对，至少加一条。`),
			addRow(ctx, task, form, repoChecks.filter((c) => !gone.has(c.repo)))),
		task.kind === "requirement" && h("fieldset", { className: "sizes" },
			h("legend", null, tr`需求规模（你来定）`),
			["S", "M", "L"].map((s) => h("label", { className: "check" },
				h("input", {
					type: "radio", name: "size", checked: form.size === s, data: { key: `size:${s}` },
					on: {
						change: () => {
							form.size = s;
							ctx.render();
						},
					},
				}),
				h("span", null, `${s}${draft.suggestedSize === s ? tr`（Agent 建议）` : ""}`)))),
		(draft.subtasks.length > 0 || form.subtasks.length > 0) && section(tr`拆成 ${form.subtasks.length} 个子任务`,
			steps(ctx, task, form),
			h("div", { className: "row" }, button(ctx, tr`再加一步`, () => {
				addSubtask(form, draft);
				ctx.render();
			}, { kind: "quiet", key: "sub:add" })),
			h("p", { className: "hint" }, tr`每一步都是单独的任务：各自检查、各自看改动、各自一个分支。同一个仓库里排在后面的，从前一步做完的代码接着做。`),
			form.dropped.length > 0 && h("ul", { className: "dropped" }, form.dropped.map((d) => h("li", null,
				h("span", { className: "hint" }, tr`不做：${d.subtask.goal}${d.criteria.length ? tr`（连同 ${d.subtask.repo} 的 ${d.criteria.length} 条机器检查）` : ""}`),
				button(ctx, tr`撤销不做`, () => {
					restoreSubtask(form, d);
					ctx.render();
				}, { kind: "link", key: `undrop:${d.subtask.key}` }))))),
		draft.subtasks.length === 0 && form.subtasks.length === 0 && !task.origin && section(tr`分工`,
			h("p", { className: "hint" }, tr`现在是一个 agent 从头做到尾。也可以拆成几步，比如一个写后端、一个写前端、一个补测试。`),
			button(ctx, tr`拆成几步，分给不同的 agent`, () => {
				splitTask(form, draft);
				ctx.render();
			}, { key: "sub:split" })),
		section(tr`预算和自主程度`,
			(draft.contract.grants ?? []).map((g) => h("p", { className: "hint" }, tr`${g.repo}：${g.confirmedBy} 于 ${formatTime(g.confirmedAt)} 授权这类任务自动验收。改动有检查盯着、风险为 R0 才会自动通过。`)),
			h("div", { className: "grid-fields" },
				budgetInput("timeMin", tr`时长（分钟）`), budgetInput("costUsd", tr`费用（美元）`), budgetInput("interrupts", tr`最多打断次数`),
				field(tr`自主程度`, h("select", {
					value: form.autonomy, data: { key: "autonomy" },
					on: { change: (e) => (form.autonomy = e.target.value) },
				}, Object.entries(AUTONOMY_LABELS).map(([v, t]) => h("option", { value: v }, t)))),
				(ctx.me.agents ?? []).length > 1 && field(tr`由谁执行`, h("select", {
					value: form.executor, data: { key: "executor" },
					on: {
						change: (e) => {
							form.executor = e.target.value;
							ctx.render();
						},
					},
				}, [["", tr`默认`], ...agentOptions(ctx.me.agents)].map(([v, t]) => h("option", { value: v }, t))))),
			others.length > 0 && h("fieldset", { className: "rivals-pick" },
				h("legend", null, tr`再找几个各做一份（可选）`),
				others.map(([value, name]) => h("label", { className: "check" },
					h("input", {
						type: "checkbox", checked: form.rivals.includes(value), disabled: !form.rivals.includes(value) && form.rivals.length >= MAX_RIVALS, data: { key: `rival:${value}` },
						on: {
							change: (e) => {
								form.rivals = e.target.checked ? [...form.rivals, value] : form.rivals.filter((v) => v !== value);
								ctx.render();
							},
						},
					}),
					h("span", null, name))),
				h("p", { className: "hint" }, tr`同一份契约，互相看不见，各自检查、各自独立验证。你接受其中一份，其余的自动取消。每多一份，预算多用一份。`)),
			constraintsField(form)),
		section(tr`它能碰什么`,
			h("p", { className: "scope" },
				resources.map((r) => tag(`${r.access === "write" ? tr`可改` : tr`只读`} ${r.id}`)),
				draft.scope.effects.map((e) => tag(EFFECT_LABELS[e] ?? e, ["prod_deploy", "data_delete", "external_send", "payment"].includes(e) ? "strong" : "")))),
		h("div", { className: "action-bar" },
			button(ctx, ctx.isBusy(busyKey) ? tr`提交中` : form.rivals.length > 0 ? tr`确认，${form.rivals.length + 1} 份一起开工` : tr`确认并开始`, confirm, { kind: "primary", busyKey, key: "confirm", disabled: outdated }),
			button(ctx, tr`取消任务`, () => ctx.setOpen(`${key}:cancel`, !ctx.isOpen(`${key}:cancel`)), { kind: "quiet" }),
			ctx.isOpen(`${key}:cancel`) && h("div", { className: "add-row wide" },
				input(ctx, `${key}:reason`, { placeholder: tr`为什么取消`, ariaLabel: tr`取消原因` }),
				button(ctx, tr`确定取消`, () => ctx.act(busyKey, async () => {
					const reason = ctx.draft(`${key}:reason`, "").trim();
					if (!reason) return ctx.say(tr`写一下原因`, "bad");
					await ctx.api.write(path(task.id, "cancel"), { reason });
					if (ctx.route.view === "contract" && ctx.route.id === task.id) ctx.go({ view: "inbox" });
				}), { kind: "danger", busyKey }))));
}

export const contractView = {
	async load(ctx, route) {
		const out = await ctx.api.get(path(route.id));
		return { task: { ...out.task, draftHash: out.draftHash }, version: out.task.version };
	},
	snapshot: (data) => data?.task,
	describe: describeChanges,
	render(ctx, { task }) {
		if (!openedAt.has(task.id)) openedAt.set(task.id, Date.now());
		return h("div", { className: "contract-page" },
			h("div", { className: "page-head" }, heading(ctx, task.project, task.title)),
			h("p", { className: "goal bubble" }, task.intent.goal),
			task.state === "clarifying" && task.draft
				? renderForm(ctx, task)
				: h("div", { className: "empty" }, h("p", null, tr`现在不需要确认契约（${stateLabel(task.state)}）。`), button(ctx, tr`查看任务`, () => ctx.go({ view: "task", id: task.id }))));
	},
};
