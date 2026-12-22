/** 技能：从做成的任务里提炼的做法。先评测再发布，发布后进入同类任务的上下文，能回滚。 */
import { h } from "../dom.js";
import { labels, tr, ts } from "../i18n.js";
import { formatTime } from "../model.js";
import { button, checkbox, empty, field, input, section, tag } from "../ui.js";

const STATUS = labels({ candidate: "待发布", published: "在用", retired: "已停用" });
const STATE = labels({ candidate: "待发布", published: "在用", replaced: "被新版取代", discarded: "没有发布", retired: "已停用" });
const VERDICT = labels({ pass: "可以发布", regressed: "不能发布：会挤掉以前用到过的记忆", no_effect: "放进去也不会被装载", not_evaluated: "未评测：样本不够" });

const rate = ({ passed, total }) => (total ? tr`${passed}/${total}` : tr`无样本`);

function evaluationView(e) {
	return h("div", { className: "evaluation", data: { verdict: e.verdict } },
		h("p", null, tag(VERDICT[e.verdict] ?? e.verdict, e.verdict === "pass" ? "accent" : "strong")),
		h("p", null, e.sample < e.needed ? tr`只有 ${e.sample} 个同类历史任务可以回放，至少要 ${e.needed} 个才算评测过。`
			: tr`回放 ${e.sample} 个同类历史任务：${e.loadedIn} 个会装载它，挤掉 ${e.displaced} 条，其中 ${e.displacedCited} 条当时用到过。`),
		h("p", { className: "hint" }, ts(e.method)));
}

function skillRow(ctx, s, owner) {
	const key = `skill:${s.id}`;
	const candidate = s.versions.findLast((v) => v.state === "candidate");
	const live = s.versions.findLast((v) => v.state === "published");
	const evaluation = candidate?.evaluation;
	const base = `/skills/${encodeURIComponent(s.id)}`;
	const run = (rest, body, message) => ctx.act(key, async () => {
		const out = await ctx.api.write(`${base}/${rest}`, body);
		ctx.setOpen(`${key}:revise`, false);
		ctx.clearDraft(`${key}:text`, `${key}:ack`);
		if (message) ctx.say(out.rerun ? tr`已处理，受影响的任务正在重跑。` : message);
		await ctx.reload();
	});
	const risky = evaluation && evaluation.verdict !== "pass";
	const blocked = evaluation?.verdict === "regressed";
	const revising = ctx.isOpen(`${key}:revise`);
	const current = (candidate ?? live)?.content ?? "";
	const version = (v, title) => h("div", { className: "skill-version" },
		h("p", { className: "hint" }, tr`${title} · 第 ${v.version} 版 · 依据 ${v.evidenceTaskIds.length} 个任务：`, v.evidenceTaskIds.slice(0, 5).map((id) => [button(ctx, ctx.titleOf(id), () => ctx.go({ view: "task", id }), { kind: "link" }), " "])),
		h("p", { className: "memory-content" }, v.content ?? tr`（内容已被彻底删除）`));
	return h("li", { className: "kb-card", data: { skill: s.id } },
		h("div", { className: "memory-head" }, h("strong", null, s.name), tag(s.taskType), tag(STATUS[s.status] ?? s.status, s.status === "published" ? "accent" : "")),
		live && version(live, tr`正在用`),
		live && h("p", { className: "hint" }, tr`一次通过：没装载它的任务 ${rate(s.observed.before)}，装载过的 ${rate(s.observed.after)}。只是对照，不说明因果。`),
		candidate && version(candidate, tr`待发布`),
		evaluation && evaluationView(evaluation),
		owner && risky && !blocked && checkbox(ctx, `${key}:ack`, tr`我知道它没有经过有效评测，仍然发布`),
		owner && h("div", { className: "row" },
			candidate && button(ctx, evaluation ? tr`重新评测` : tr`评测`, () => run("evaluate"), { kind: evaluation ? "" : "primary", busyKey: key, key: `${key}:evaluate` }),
			candidate && evaluation && button(ctx, tr`发布`, () => run("publish", { acknowledged: Boolean(risky) }, tr`已发布，之后的同类任务会用到。`), { kind: "primary", busyKey: key, key: `${key}:publish`, disabled: blocked || (risky && !ctx.draft(`${key}:ack`, false)) }),
			current && s.status !== "retired" && button(ctx, tr`改写`, () => ctx.setOpen(`${key}:revise`, !revising), { ariaExpanded: String(revising), key: `${key}:revise` }),
			s.versions.some((v) => v.state === "replaced") && button(ctx, tr`回到上一版`, () => run("rollback", {}, tr`已回滚，历史版本都还在。`), { busyKey: key, key: `${key}:rollback` }),
			s.status !== "retired" && button(ctx, live ? tr`停用` : tr`不要了`, () => run("retire", undefined, tr`已停用`), { kind: "quiet", busyKey: key, key: `${key}:retire` })),
		revising && h("div", { className: "panel" },
			field(tr`新的写法`, input(ctx, `${key}:text`, { tagName: "textarea", rows: 5, maxLength: 8192, initial: current }), tr`存成新版本，要重新评测才能发布。`),
			button(ctx, tr`存成新版本`, () => {
				const content = ctx.draft(`${key}:text`, current).trim();
				if (!content || content === current) return ctx.say(tr`内容没有变化`, "bad");
				return run("revise", { content }, tr`已存成新版本，评测后再发布。`);
			}, { kind: "primary", busyKey: key, key: `${key}:save` })),
		s.versions.length > 1 && h("details", { open: ctx.isOpen(`${key}:versions`), on: { toggle: (e) => e.target.open !== ctx.isOpen(`${key}:versions`) && ctx.setOpen(`${key}:versions`, e.target.open) } },
			h("summary", null, tr`全部版本（${s.versions.length}）`),
			h("ol", { className: "history" }, s.versions.toReversed().map((v) => h("li", null,
				h("strong", null, tr`第 ${v.version} 版`), " ", tag(STATE[v.state] ?? v.state), v.restoredFrom && h("span", { className: "hint" }, tr`由第 ${v.restoredFrom} 版恢复 `), v.content ?? tr`（内容已被彻底删除）`,
				h("span", { className: "hint" }, ` ${v.by} · ${formatTime(v.at)}`))))));
}

export const skillsTab = {
	load: (ctx, { project }) => ctx.api.get(`/projects/${encodeURIComponent(project)}/skills`),
	render(ctx, { skills }, { owner }) {
		const group = (status) => skills.filter((s) => s.status === status);
		const list = (title, items) => items.length > 0 && section(title, h("ul", { className: "plain" }, items.map((s) => skillRow(ctx, s, owner))));
		return h("div", null,
			h("p", { className: "hint" }, tr`一次通过的低风险任务做完后，系统把做法提炼成候选。发布前用历史任务回放一遍，看它装不装得进、会不会挤掉有用的记忆。`),
			skills.length === 0 && empty(owner ? tr`还没有技能。同类任务一次通过后会出现候选。` : tr`还没有发布的技能。`),
			list(tr`等你发布（${group("candidate").length}）`, group("candidate")), list(tr`在用（${group("published").length}）`, group("published")), list(tr`已停用（${group("retired").length}）`, group("retired")));
	},
};
