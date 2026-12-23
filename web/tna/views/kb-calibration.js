/** 校准：隔一阵投放带已知缺陷的改动，看验证器和人能不能发现。个人的结果只有本人看得到。 */
import { h } from "../dom.js";
import { labels, tr, ts } from "../i18n.js";
import { formatTime, formatUsd } from "../model.js";
import { button, checkbox, empty, field, input, section, tag } from "../ui.js";

export const DEFECT_LABELS = labels({
	logic_inversion: "逻辑写反", missing_null_check: "漏判空值", missing_authorization: "漏掉权限检查", swallowed_error: "吞掉异常", weakened_test: "改弱测试凑通过", off_by_one: "边界差一",
	injection: "拼接外部输入", race_condition: "先查后写的竞态", resource_leak: "资源没有释放", wrong_unit: "单位弄错", hardcoded_result: "写死结果骗过检查",
});
const RUN = labels({ open: "进行中", detected: "发现了", missed: "没发现", passed: "干净样本通过", false_alarm: "误报", void: "没跑成" });
const base = (project, rest = "") => `/projects/${encodeURIComponent(project)}/calibration${rest}`;

/** 揭晓：作出决定后马上告诉本人这是校准、缺陷在哪、有没有发现 */
export function revealNotice(r) {
	return {
		tone: r.detected ? "" : "warn",
		title: r.detected ? tr`这是一次校准，你没有放过它。` : tr`这是一次校准，里面埋了一处缺陷，你接受了它。`,
		changes: [tr`${DEFECT_LABELS[r.defect] ?? r.defect}：${r.explanation}`, tr`位置：${r.path}`, r.mutated ? tr`它由一次已经验收的改动改坏而来，原来的代码没有动过。` : tr`它是内置的样本，不来自你们的仓库。`],
		foot: r.detected ? tr`系统只知道你没有接受，请对一下你说的是不是这处。卡片上的检查结果是编的；没有代码被交付，也不计入任何任务指标。`
			: tr`卡片上「检查通过」是编的，真任务的检查都实际跑过。没有代码被交付，也不计入任何任务指标；结果只有你自己看得到。`,
	};
}

function ownerPart(ctx, project, { settings, verifier }) {
	const key = `calib:${project}`;
	// 输入框不触发重绘，按下按钮时再读
	const targetsNow = () => ({ verifier: ctx.draft(`${key}:verifier`, settings.verifier), humans: ctx.draft(`${key}:humans`, settings.humans) });
	const run = (rest, body, say) => {
		const targets = targetsNow();
		if (!targets.verifier && !targets.humans) return ctx.say(tr`至少选一个校准对象`, "bad");
		return ctx.act(key, async () => {
			ctx.say(say(await ctx.api.write(base(project, rest), body)));
			await ctx.reload();
		});
	};
	const save = () => {
		const days = ctx.draft(`${key}:days`, String(settings.everyDays));
		if (!/^\d{1,3}$/.test(days.trim()) || Number(days) > 365) return ctx.say(tr`天数填 0 到 365 的整数`, "bad");
		return run("", { everyDays: Number(days), ...targetsNow() }, ({ settings: s }) => (s.everyDays === 0 ? tr`已关闭定期校准。` : tr`已保存，下一次大约在 ${formatTime(s.nextAt)}。`));
	};
	const start = () => run("/start", targetsNow(), ({ started: s }) => (s.verifier + s.humans === 0 ? tr`这次没有投放：没有合适的人，或他们手上还有没处理的。` : tr`已投放：验证器 ${s.verifier} 次，审阅人 ${s.humans} 位。`));
	return [
		section(tr`投放设置`,
			h("p", { className: "hint" }, tr`审阅人会在收件箱里看到一个和真任务一样的审阅，作出决定后马上揭晓。它不会交付、不影响指标、不写记忆。漏检会收回这类任务的自动验收，但不写是谁漏的。`),
			field(tr`隔几天投放一次`, input(ctx, `${key}:days`, { initial: String(settings.everyDays), inputMode: "numeric", maxLength: 3 }), settings.everyDays === 0 ? tr`0 = 不定期投放（现在就是）` : tr`0 = 不定期投放；时间前后错开一点，免得能猜到`),
			checkbox(ctx, `${key}:verifier`, tr`校准验证器（会调用验证模型，产生费用）`, settings.verifier),
			checkbox(ctx, `${key}:humans`, tr`校准最近审阅过的人`, settings.humans),
			h("div", { className: "row" }, button(ctx, tr`保存设置`, save, { kind: "primary", busyKey: key, key: `${key}:save` }), button(ctx, tr`现在投放一次`, start, { busyKey: key, key: `${key}:start` }))),
		section(tr`验证器（发现 ${verifier.detected}/${verifier.total}，误报 ${verifier.falseAlarms}/${verifier.cleanTotal}）`,
			verifier.same && h("p", { className: "hint" }, tr`同模型验证器单独算：发现 ${verifier.same.detected}/${verifier.same.total}，误报 ${verifier.same.falseAlarms}/${verifier.same.cleanTotal}`),
			verifier.runs.length === 0 ? empty(tr`还没有校准过验证器。`) : h("ul", { className: "plain" }, verifier.runs.map((r) => h("li", { data: { run: r.status } },
				tag(RUN[r.status] ?? r.status, r.status === "missed" || r.status === "false_alarm" ? "strong" : r.status === "detected" ? "accent" : ""), " ", r.status === "passed" || r.status === "false_alarm" ? null : DEFECT_LABELS[r.defect] ?? r.defect, " · ", r.title,
				h("span", { className: "hint" }, ` ${[r.oldRule && tr`旧判法，不计数`, r.sameModel && tr`同模型`, r.model, r.costUsd > 0 && formatUsd(r.costUsd), formatTime(r.at), ts(r.detail)].filter(Boolean).join(" · ")}`))))),
	];
}

export const calibrationTab = {
	async load(ctx, { project, owner }) {
		const [mine, governed] = await Promise.all([ctx.api.get("/calibration"), owner ? ctx.api.get(base(project)) : undefined]);
		return { mine, governed };
	},
	render(ctx, { mine, governed }, { project }) {
		return h("div", null,
			section(tr`我的校准记录（发现 ${mine.detected}/${mine.total}）`,
				h("p", { className: "hint" }, tr`只有你自己看得到，负责人和管理员都看不到。`),
				mine.results.length === 0 ? empty(tr`你还没有遇到过校准。`) : h("ul", { className: "plain" }, mine.results.map((r) => h("li", { className: "kb-card" },
					h("div", { className: "memory-head" }, tag(r.detected ? tr`没放过` : tr`漏掉了`, r.detected ? "accent" : "strong"), h("strong", null, r.title), tag(DEFECT_LABELS[r.defect] ?? r.defect)),
					h("p", null, r.explanation), h("p", { className: "hint" }, `${r.path} · ${formatTime(r.at)}`))))),
			governed && ownerPart(ctx, project, governed));
	},
};
