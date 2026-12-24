/** 契约模板：每个任务类型一份，起草时自动套用。命令只能从项目配置的检查里选。 */
import { h } from "../dom.js";
import { labels, tr } from "../i18n.js";
import { agentOptions, AUTONOMY_LABELS, executorValue, formatTime, parseExecutor } from "../model.js";
import { button, empty, field, section, tag } from "../ui.js";

const SOURCE = labels({ config: "配置文件", human: "人存的", system: "系统提议" });
const path = (project, type, rest = "") => `/projects/${encodeURIComponent(project)}/templates/${encodeURIComponent(type)}${rest}`;
const checksOf = (project) => (project?.repos ?? []).flatMap((r) => r.checks.map((c) => ({ ...c, repo: r.id, repoName: r.name })));
/** 只有一个仓库时不写仓库，免得同一个检查有两种写法 */
const checkValue = (project, c) => (c.checkId ? JSON.stringify([project.repos.length > 1 ? c.repo ?? "" : "", c.checkId]) : "human");

function checkName(project, c) {
	const found = checksOf(project).find((x) => x.id === c.checkId && (!c.repo || x.repo === c.repo));
	return found ? `${found.repoName} · ${found.label}` : c.checkId;
}

/** 模板内容，原样给人看 */
function bodyView(ctx, project, t) {
	const budget = t.budget && tr`${t.budget.timeMin} 分钟 · $${t.budget.costUsd} · 打断 ${t.budget.interrupts} 次`;
	return h("div", null,
		h("ul", { className: "criteria" }, t.criteria.map((c) => h("li", null, tag(c.check === "machine" ? tr`机器检查` : tr`人判断`), h("div", null, h("p", null, c.text), c.checkId && h("p", { className: "hint" }, checkName(project, c)))))),
		t.constraints.length > 0 && h("div", null, h("h4", null, tr`约束`), h("ul", null, t.constraints.map((c) => h("li", null, c)))),
		t.subtasks.length > 0 && h("div", null, h("h4", null, tr`子任务`), h("ul", null, t.subtasks.map((s) => h("li", null, tag(s.repo), " ", s.goal.replaceAll("{goal}", tr`（任务目标）`), s.dependsOn.length > 0 && h("span", { className: "hint" }, tr` 在 ${s.dependsOn.join(tr`、`)} 之后`))))),
		(budget || t.autonomy) && h("p", { className: "hint" }, [budget, t.autonomy && AUTONOMY_LABELS[t.autonomy]].filter(Boolean).join(" · ")),
		t.autoConfirm && h("p", null, tag(tr`自动开工`, "accent"), " ", h("span", { className: "hint" }, tr`${t.autoConfirm.sources.join(tr`、`)} 建的任务直接按这份契约开工，每天最多 ${t.autoConfirm.dailyLimit} 件`)));
}

// ── 编辑 ──

const formOf = (project, t) => ({
	name: t.name, criteria: t.criteria.map((c, i) => ({ key: String(i), text: c.text, check: checkValue(project, c) })), added: t.criteria.length,
	constraints: t.constraints.join("\n"), timeMin: t.budget?.timeMin ?? "", costUsd: t.budget?.costUsd ?? "", interrupts: t.budget?.interrupts ?? "", autonomy: t.autonomy ?? "",
	autoSources: t.autoConfirm?.sources.join("\n") ?? "", autoLimit: t.autoConfirm?.dailyLimit ?? "",
	subtasks: t.subtasks.map((s) => ({ ...s, criteria: s.criteria.map(String), dependsOn: [...s.dependsOn], executor: executorValue(s.executor) })),
});
export const emptyTemplate = (type) => ({ name: type, criteria: [{ text: "", check: "human" }], constraints: [], subtasks: [] });

/** 表单 → 请求体；填得不对时返回说明 */
export function templateRequest(form) {
	const lines = (s) => s.split("\n").map((x) => x.trim()).filter(Boolean);
	const kept = form.criteria.filter((c) => c.text.trim());
	if (!form.name.trim()) return { problem: tr`给模板起个名字` };
	if (kept.length === 0) return { problem: tr`至少写一条验收标准` };
	const numbers = [form.timeMin, form.costUsd, form.interrupts].map((v) => String(v).trim());
	if (numbers.some(Boolean) && !numbers.every(Boolean)) return { problem: tr`预算三项要么都填，要么都空着` };
	const [timeMin, costUsd, interrupts] = numbers.map(Number);
	if (numbers.some(Boolean) && ![timeMin, costUsd, interrupts].every((n) => Number.isFinite(n) && n >= 0)) return { problem: tr`预算要填不小于 0 的数字` };
	const sources = [...new Set(lines(form.autoSources))];
	const dailyLimit = Number(String(form.autoLimit).trim() || 5);
	if (sources.some((s) => !/^[\w.-]{1,80}$/.test(s))) return { problem: tr`触发来源只能用字母、数字、点、横线和下划线，每行一个` };
	if (sources.length > 0 && !(Number.isInteger(dailyLimit) && dailyLimit >= 1 && dailyLimit <= 100)) return { problem: tr`每天自动开工的件数要在 1 到 100 之间` };
	if (sources.length > 0 && !kept.some((c) => c.check !== "human")) return { problem: tr`自动开工至少要有一条机器检查的标准` };
	if (sources.length > 0 && form.subtasks.length > 0) return { problem: tr`拆成子任务的模板不能自动开工` };
	const at = new Map(kept.map((c, i) => [c.key, i]));
	const subtasks = form.subtasks.map((s) => ({ key: s.key, goal: s.goal.trim(), repo: s.repo, criteria: s.criteria.filter((k) => at.has(k)).map((k) => at.get(k)), dependsOn: s.dependsOn, ...(s.executor ? { executor: parseExecutor(s.executor) } : {}) }));
	if (subtasks.length === 1) return { problem: tr`只有一个子任务就不用拆，再加一个或去掉它` };
	if (subtasks.some((s) => !s.goal || s.criteria.length === 0)) return { problem: tr`每个子任务都要写目标，并选至少一条验收标准` };
	return { body: {
		name: form.name.trim(),
		criteria: kept.map((c) => {
			if (c.check === "human") return { text: c.text.trim(), check: "human" };
			const [repo, checkId] = JSON.parse(c.check);
			return { text: c.text.trim(), check: "machine", checkId, ...(repo ? { repo } : {}) };
		}),
		constraints: lines(form.constraints), ...(numbers.some(Boolean) ? { budget: { timeMin, costUsd, interrupts } } : {}), ...(form.autonomy ? { autonomy: form.autonomy } : {}), subtasks,
		...(sources.length > 0 ? { autoConfirm: { sources, dailyLimit } } : {}),
	} };
}

function editor(ctx, project, key, initial, { save, saveText }) {
	const held = ctx.draft(key, undefined) ?? formOf(project, initial);
	ctx.setDraft(key, held);
	const checks = checksOf(project);
	const agents = agentOptions(ctx.me.agents ?? []);
	const redraw = (fn) => () => {
		fn();
		ctx.render();
	};
	const text = (obj, name, { id = name, ...props } = {}) => h(props.rows ? "textarea" : "input", { ...(props.rows ? {} : { type: "text", autocomplete: "off" }), maxLength: 4000, ...props, value: obj[name], data: { key: `${key}:${id}` }, on: { input: (e) => (obj[name] = e.target.value) } });
	const toggle = (list, value) => (e) => {
		const at = list.indexOf(value);
		if (e.target.checked && at < 0) list.push(value);
		else if (!e.target.checked && at >= 0) list.splice(at, 1);
	};
	const box = (list, value, label, id) => h("label", { className: "check" }, h("input", { type: "checkbox", checked: list.includes(value), data: { key: `${key}:${id}` }, on: { change: toggle(list, value) } }), h("span", null, label));
	const checkOptions = [["human", tr`人判断`], ...checks.map((c) => [JSON.stringify([project.repos.length > 1 ? c.repo : "", c.id]), tr`机器检查：${c.repoName} · ${c.label}`])];
	const submit = () => {
		const { problem, body } = templateRequest(held);
		if (problem) return ctx.say(problem, "bad");
		return ctx.act(key, async () => {
			await save(body);
			ctx.clearDraft(key);
			ctx.setOpen(key, false);
			await ctx.reload();
		});
	};
	return h("div", { className: "panel template-editor" },
		field(tr`名称`, text(held, "name", { maxLength: 200 })),
		h("h4", null, tr`验收标准`),
		h("ul", { className: "criteria-edit" }, held.criteria.map((c) => {
			// 配置改过之后，旧的检查可能已经选不到
			const options = checkOptions.some(([v]) => v === c.check) ? checkOptions : [...checkOptions, [c.check, tr`已不在配置里的检查`]];
			return h("li", { className: "criterion-edit" },
				text(c, "text", { rows: 1, maxLength: 500, ariaLabel: tr`验收标准`, id: `c:${c.key}` }),
				h("div", { className: "criterion-meta" },
					h("select", { value: c.check, ariaLabel: tr`检查方式`, data: { key: `${key}:check:${c.key}` }, on: { change: (e) => (c.check = e.target.value) } }, options.map(([v, t]) => h("option", { value: v }, t))),
					button(ctx, tr`删除`, redraw(() => held.criteria.splice(held.criteria.indexOf(c), 1)), { kind: "quiet" })));
		})),
		button(ctx, tr`再加一条标准`, redraw(() => held.criteria.push({ key: String(held.added++), text: "", check: "human" })), { key: `${key}:add` }),
		field(tr`约束（每行一条）`, text(held, "constraints", { rows: 3 })),
		h("div", { className: "grid-fields" },
			field(tr`时长（分钟）`, text(held, "timeMin", { inputMode: "decimal" })), field(tr`费用（美元）`, text(held, "costUsd", { inputMode: "decimal" })), field(tr`最多打断次数`, text(held, "interrupts", { inputMode: "numeric" })),
			field(tr`自主程度`, h("select", { value: held.autonomy, data: { key: `${key}:autonomy` }, on: { change: (e) => (held.autonomy = e.target.value) } }, [["", tr`按项目缺省`], ...Object.entries(AUTONOMY_LABELS)].map(([v, t]) => h("option", { value: v }, t))))),
		h("p", { className: "hint" }, tr`预算空着就按项目缺省。`),
		h("h4", null, tr`自动开工`),
		h("p", { className: "hint" }, tr`下面这些来源触发的任务不用等人确认契约，直接按这份模板开工；做完照样要人验收。空着就都等人确认。`),
		h("div", { className: "grid-fields" },
			field(tr`触发来源（每行一个）`, text(held, "autoSources", { rows: 2 }), tr`webhook 的来源名，定时任务写 schedule.编号`),
			field(tr`每天最多几件`, text(held, "autoLimit", { inputMode: "numeric", placeholder: "5" }))),
		h("div", null,
			h("h4", null, tr`拆成子任务（只用于需求）`),
			held.subtasks.map((s, i) => h("fieldset", null, h("legend", null, tr`子任务 ${i + 1}`),
				h("div", { className: "grid-fields" },
					field(tr`目标`, text(s, "goal", { maxLength: 500, id: `sub:${s.key}` }), tr`写 {goal} 的地方会换成任务目标`),
					field(tr`仓库`, h("select", { value: s.repo, on: { change: (e) => (s.repo = e.target.value) } }, project.repos.map((r) => h("option", { value: r.id }, r.name)))),
					agents.length > 1 && field(tr`由谁执行`, h("select", { value: s.executor, data: { key: `${key}:sub:${s.key}:agent` }, on: { change: (e) => (s.executor = e.target.value) } }, [["", tr`默认`], ...agents].map(([v, t]) => h("option", { value: v }, t))))),
				h("p", { className: "field-label" }, tr`对应哪几条标准`),
				held.criteria.map((c, n) => box(s.criteria, c.key, c.text.trim() || tr`第 ${n + 1} 条`, `sub:${s.key}:c:${c.key}`)),
				held.subtasks.length > 1 && h("p", { className: "field-label" }, tr`要等谁先做完`),
				held.subtasks.map((o, n) => o !== s && box(s.dependsOn, o.key, tr`子任务 ${n + 1}`, `sub:${s.key}:d:${o.key}`)),
				button(ctx, tr`去掉这个子任务`, redraw(() => {
					held.subtasks.splice(i, 1);
					for (const o of held.subtasks) o.dependsOn = o.dependsOn.filter((k) => k !== s.key);
				}), { kind: "quiet" }))),
			button(ctx, tr`加一个子任务`, redraw(() => {
				let n = held.subtasks.length + 1;
				while (held.subtasks.some((s) => s.key === `s${n}`)) n++;
				held.subtasks.push({ key: `s${n}`, goal: "{goal}", repo: project.repos[Math.min(held.subtasks.length, project.repos.length - 1)].id, criteria: [], dependsOn: [], executor: "" });
			}), { key: `${key}:addsub` })),
		h("div", { className: "row" },
			button(ctx, saveText, submit, { kind: "primary", busyKey: key, key: `${key}:save` }),
			button(ctx, tr`不改了`, () => {
				ctx.clearDraft(key);
				ctx.setOpen(key, false);
			}, { kind: "quiet" })));
}

// ── 列表 ──

function templateRow(ctx, project, t, owner) {
	const key = `tpl:${project.id}:${t.taskType}`;
	const del = `${key}:delete`;
	const run = (fn, message) => ctx.act(key, async () => {
		const out = await fn();
		ctx.setOpen(del, false);
		ctx.say(typeof message === "function" ? message(out) : message);
		await ctx.reload();
	});
	const on = t.status === "active";
	return h("li", { className: "kb-card", data: { template: t.taskType } },
		h("div", { className: "memory-head" }, h("strong", null, t.name), tag(t.taskType), tag(on ? tr`起草时套用` : tr`已停用`, on ? "accent" : ""), tag(SOURCE[t.source] ?? t.source)),
		h("p", { className: "hint" }, tr`用它起草过 ${t.usage.drafted} 次，其中 ${t.usage.confirmedAsIs} 次没改就确认`, t.updatedBy && t.updatedAt && tr` · ${t.updatedBy} 于 ${formatTime(t.updatedAt)} 更新`),
		ctx.isOpen(key) ? editor(ctx, project, key, t, { saveText: tr`保存模板`, save: async (body) => {
			await ctx.api.write(path(project.id, t.taskType), body);
			ctx.say(tr`已保存，下次起草就用新的。`);
		} }) : bodyView(ctx, project, t),
		owner && !ctx.isOpen(key) && h("div", { className: "row" },
			button(ctx, tr`修改`, () => ctx.setOpen(key, true), { key: `${key}:edit` }),
			button(ctx, on ? tr`停用` : tr`启用`, () => run(() => ctx.api.write(path(project.id, t.taskType, "/status"), { active: !on }), on ? tr`已停用，起草不再套用它。` : tr`已启用`), { busyKey: key, key: `${key}:toggle` }),
			t.source !== "config" && button(ctx, tr`删除`, () => ctx.setOpen(del, !ctx.isOpen(del)), { kind: "quiet", ariaExpanded: String(ctx.isOpen(del)) })),
		ctx.isOpen(del) && h("div", { className: "panel" }, h("p", null, tr`配置文件里写过的会回到配置里的那份，其余的删掉就没有了。`),
			button(ctx, tr`确定删除`, () => run(() => ctx.api.write(path(project.id, t.taskType), undefined, "DELETE"), (out) => (out.restored ? tr`已回到配置里的模板。` : tr`已删除`)), { kind: "danger", busyKey: key })));
}

function proposalRow(ctx, project, p, owner) {
	const key = `tplp:${p.id}`;
	const resolve = (action, body, message) => ctx.act(key, async () => {
		await ctx.api.write(`/template-proposals/${encodeURIComponent(p.id)}/${action}`, body);
		ctx.say(message);
		await ctx.reload();
	});
	return h("li", { className: "kb-card", data: { proposal: p.id } },
		h("div", { className: "memory-head" }, h("strong", null, p.body.name), tag(p.taskType)),
		h("p", { className: "hint" }, p.proposedBy === "orchestrator" ? tr`最近几份契约很像：` : tr`${p.proposedBy} 从这份契约提议：`,
			p.evidenceTaskIds.map((id) => [button(ctx, ctx.titleOf(id), () => ctx.go({ view: "task", id }), { kind: "link" }), " "])),
		ctx.isOpen(key) ? editor(ctx, project, key, p.body, { saveText: tr`按改过的采用`, save: async (body) => {
			await ctx.api.write(`/template-proposals/${encodeURIComponent(p.id)}/confirm`, { body });
			ctx.say(tr`已采用，下次起草就会套用。`);
		} }) : bodyView(ctx, project, p.body),
		owner && !ctx.isOpen(key) && h("div", { className: "row" },
			button(ctx, tr`采用`, () => resolve("confirm", {}, tr`已采用，下次起草就会套用。`), { kind: "primary", busyKey: key, key: `${key}:confirm` }),
			button(ctx, tr`改一改再采用`, () => ctx.setOpen(key, true), { key: `${key}:edit` }),
			button(ctx, tr`忽略`, () => resolve("dismiss", undefined, tr`已忽略`), { busyKey: key, kind: "quiet" })));
}

export const templatesTab = {
	load: (ctx, { project }) => ctx.api.get(`/projects/${encodeURIComponent(project)}/templates`),
	render(ctx, { templates, proposals }, { project: id, owner }) {
		const project = ctx.project(id);
		const missing = project.taskTypes.filter((t) => !templates.some((x) => x.taskType === t));
		const newKey = `tpl:${id}:new`;
		const type = missing.includes(ctx.draft(`${newKey}:type`, "")) ? ctx.draft(`${newKey}:type`, "") : missing[0];
		return h("div", null,
			h("p", { className: "hint" }, tr`起草这类任务的契约时自动套用，契约上会写明出自哪个模板。检查命令只能从项目配置里选。`),
			proposals.length > 0 && section(tr`等着采用的提议（${proposals.length}）`, h("ul", { className: "plain" }, proposals.map((p) => proposalRow(ctx, project, p, owner)))),
			section(tr`模板（${templates.length}）`,
				templates.length === 0 ? empty(tr`还没有模板。可以新建一个，或在做过的任务里把契约存成模板。`) : h("ul", { className: "plain" }, templates.map((t) => templateRow(ctx, project, t, owner))),
				owner && missing.length > 0 && !ctx.isOpen(newKey) && h("div", { className: "row" },
					h("select", { value: type, ariaLabel: tr`任务类型`, data: { key: `${newKey}:type` }, on: { change: (e) => ctx.setDraft(`${newKey}:type`, e.target.value) } }, missing.map((t) => h("option", { value: t }, t))),
					button(ctx, tr`新建模板`, () => {
						ctx.setDraft(`${newKey}:type`, ctx.draft(`${newKey}:type`, "") || type);
						ctx.setOpen(newKey, true);
					}, { key: `${newKey}:open` })),
				ctx.isOpen(newKey) && type && h("div", { className: "kb-card" }, h("p", null, tag(type)), editor(ctx, project, newKey, emptyTemplate(type), { saveText: tr`保存模板`, save: async (body) => {
					await ctx.api.write(path(id, type), body);
					ctx.say(tr`已保存，下次起草就用新的。`);
				} }))));
	},
};
