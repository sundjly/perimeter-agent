/** 任务页上与外部系统有关的几块：来源、PR 与 CI、发布审批。 */
import { h } from "../dom.js";
import { labels, tr, ts } from "../i18n.js";
import { formatTime, toneOf } from "../model.js";
import { button, checkbox, field, input, section, tag } from "../ui.js";

export const PROVIDERS = { github: "GitHub", linear: "Linear", alertmanager: "Alertmanager", sentry: "Sentry", generic: "Webhook" };
const ORIGIN = labels({ issue: "需求", ci: "CI 失败", alert: "告警" });
const PULL = labels({ open: "等待合并", merged: "已合并", closed: "已关闭，没有合并" });
const CHECKS = labels({ pending: "检查进行中", passed: "检查通过", failed: "检查没有通过" });
const RELEASE = labels({
	proposed: "正在跑发布前检查", ready: "等你批准", blocked: "检查没有通过", releasing: "正在发布", released: "已上线", failed: "发布失败", unknown: "不确定有没有上线", abandoned: "已放弃",
});
/** 第二次确认出现后停一下才能点：确认是两次独立的决定 */
const ARM_MS = 1500;
const armed = new Map();
const short = (commit) => commit.slice(0, 10);

/** 地址来自外部：只放行 http(s)，新窗口打开且不带来路 */
export function external(url, text) {
	if (!/^https?:\/\//i.test(url ?? "")) return h("span", null, text);
	return h("a", { href: url, target: "_blank", rel: "noopener noreferrer", className: "external" }, text);
}

export const originSection = ({ origin }) => origin && section(tr`来源`,
	h("p", null, `${PROVIDERS[origin.provider] ?? origin.provider} · ${ORIGIN[origin.kind] ?? origin.kind} · `, external(origin.url, origin.label)));

const checksText = (c) => (c.state === "failed" ? tr`${CHECKS.failed}：${c.failing.slice(0, 3).join(tr`、`)}` : `${CHECKS[c.state] ?? c.state} ${c.passed}/${c.total}`);

function pullLine(task, pull) {
	const delivered = task.delivery?.findLast((d) => d.repo === pull.repo);
	return h("li", null,
		external(pull.url, `PR #${pull.number}`), " ", tag(PULL[pull.state] ?? pull.state, pull.state === "merged" ? "ok" : ""),
		h("span", { className: "hint" }, ` ${pull.repo}`),
		pull.checks && pull.checks.total > 0 && h("div", { className: `checks checks-${toneOf(pull.checks.state, ["pending", "passed", "failed"])}` }, checksText(pull.checks)),
		pull.mergedAt && h("div", { className: "hint" }, pull.mergedBy ? tr`${pull.mergedBy} 合并于 ${formatTime(pull.mergedAt)}` : tr`合并于 ${formatTime(pull.mergedAt)}`),
		delivered && delivered.commit !== pull.head && h("div", { className: "error-text" }, tr`审阅之后分支上又有新提交，那部分没有经过 TNA 审阅。`));
}

/** 需求页连同子任务的一起列 */
export function pullsSection(task, children = []) {
	const rows = [task, ...children].flatMap((t) => (t.pullRequests ?? []).map((p) => pullLine(t, p)));
	return (rows.length > 0 || task.releasedAt) && section(tr`交付`,
		rows.length > 0 && h("ul", { className: "plain" }, rows),
		task.releasedAt && h("p", null, tag(tr`已上线`, "ok"), " ", h("span", { className: "hint" }, formatTime(task.releasedAt))));
}

function confirmStep(ctx, task, r, post) {
	const busyKey = `release:${task.id}:${r.repo}`;
	const send = () => post("confirm", { repo: r.repo, attempt: r.attempt, commit: r.commit, confirmed: r.confirmations.length },
		(out) => (out.confirmed < out.required ? tr`已记录第 1 次确认，还没有发布。` : tr`开始发布。`));
	if (r.confirmations.length === 0) return button(ctx, tr`批准发布（第 1/2 次确认）`, send, { kind: "primary", busyKey, key: `${busyKey}:first` });
	const key = `${busyKey}:${r.attempt}`;
	if (!armed.has(key)) {
		armed.set(key, Date.now() + ARM_MS);
		setTimeout(ctx.render, ARM_MS + 20);
	}
	const mine = r.confirmations.includes(ctx.me.actor);
	return h("div", { className: "second-step", role: "group", ariaLabel: tr`第二次确认` },
		h("h3", null, tr`第 2 步：确认之后立即执行`),
		h("p", null, mine ? tr`第 1 次确认是你做的，还没有发布。` : tr`${r.confirmations.join(tr`、`)} 已确认过一次，还没有发布。`),
		checkbox(ctx, `${key}:ack`, tr`我核对过提交和命令，现在发布到「${r.label}」`),
		button(ctx, tr`确认并发布`, send, { kind: "danger", busyKey, key: `${key}:final`, disabled: !ctx.draft(`${key}:ack`, false) || Date.now() < armed.get(key) }));
}

/** 写一句理由再执行的操作 */
function reasoned(ctx, key, busyKey, title, name, run) {
	const open = ctx.isOpen(key);
	const text = `${key}:text`;
	return {
		toggle: button(ctx, title, () => ctx.setOpen(key, !open), { ariaExpanded: String(open), key }),
		form: open && h("div", { className: "panel" }, field(name, input(ctx, text)), button(ctx, tr`确定`, () => {
			const value = ctx.draft(text, "").trim();
			if (!value) return ctx.say(tr`请填写：${name}`, "bad");
			return run(value).then(() => ctx.clearDraft(text));
		}, { kind: "primary", busyKey })),
	};
}

function releaseCard(ctx, task, r) {
	const busyKey = `release:${task.id}:${r.repo}`;
	const post = (action, body, said) => ctx.act(busyKey, async () => {
		const out = await ctx.api.write(`/tasks/${encodeURIComponent(task.id)}/release/${action}`, body);
		ctx.say(said(out));
		await ctx.reload();
	});
	const recheck = button(ctx, tr`重新检查`, () => post("check", { repo: r.repo }, () => tr`正在重新检查，先前的确认作废。`), { busyKey, key: `${busyKey}:check` });
	const forms = [
		...(r.status === "unknown" ? [
			reasoned(ctx, `${busyKey}:live`, busyKey, tr`已经上线`, tr`怎么核对的`, (note) => post("resolve", { repo: r.repo, released: true, note }, () => tr`已记为上线。`)),
			reasoned(ctx, `${busyKey}:dead`, busyKey, tr`没有上线`, tr`怎么核对的`, (note) => post("resolve", { repo: r.repo, released: false, note }, () => tr`已记为没有上线，可以重新检查再发布。`)),
		] : []),
		...(["ready", "blocked", "failed"].includes(r.status) ? [reasoned(ctx, `${busyKey}:drop`, busyKey, tr`放弃发布`, tr`原因`, (reason) => post("abandon", { repo: r.repo, reason }, () => tr`已放弃这次发布。`))] : []),
	];
	const [detail, ...rest] = (r.detail ?? "").split("\n");
	return h("div", { className: "panel-card release-card" },
		h("div", { className: "row" }, h("h2", null, tr`发布「${r.label}」`), tag(RELEASE[r.status] ?? r.status, r.status === "released" ? "ok" : "accent"), h("span", { className: "hint" }, r.repo)),
		detail && h("p", null, ts(detail)),
		r.commit && h("dl", { className: "facts" }, h("dt", null, tr`提交`), h("dd", null, h("code", null, short(r.commit))),
			r.checks.length > 0 && [h("dt", null, tr`检查`), h("dd", null, r.checks.map((c) => h("div", null, c.ok ? tr`通过` : tr`未通过`, " ", h("code", null, c.command))))]),
		r.command && ["ready", "releasing", "failed", "unknown"].includes(r.status) && [h("p", { className: "hint" }, tr`要执行的命令（来自配置文件）`), h("pre", null, r.command)],
		(rest.length > 0 || r.log) && h("details", null, h("summary", null, tr`输出`), h("pre", null, r.log || rest.join("\n"))),
		r.status === "ready" && confirmStep(ctx, task, r, post),
		r.status === "released" && r.confirmations.length > 0 && h("p", { className: "hint" }, tr`由 ${[...new Set(r.confirmations)].join(tr`、`)} 批准`),
		(forms.length > 0 || ["blocked", "failed"].includes(r.status)) && h("div", { className: "row" }, ["ready", "blocked", "failed"].includes(r.status) && recheck, forms.map((f) => f.toggle)),
		forms.map((f) => f.form));
}

export const releasePanel = (ctx, task) => (task.releases ?? []).length > 0
	&& h("section", { className: "releases", ariaLabel: tr`发布` }, task.releases.map((r) => releaseCard(ctx, task, r)));

/** 审阅过的卡片上一行说清：PR 到哪了、上线没有 */
export function shippedLine(ctx, task) {
	const parts = (task.pullRequests ?? []).map((p) => h("span", null, external(p.url, `PR #${p.number}`), ` ${PULL[p.state] ?? p.state}${p.checks?.total ? ` · ${checksText(p.checks)}` : ""}`));
	const waiting = (task.releases ?? []).find((r) => ["ready", "blocked", "failed", "unknown"].includes(r.status));
	if (task.releasedAt) parts.push(tag(tr`已上线`, "ok"));
	else if (waiting) parts.push(button(ctx, tr`发布：${RELEASE[waiting.status]}`, () => ctx.go({ view: "task", id: task.id }), { kind: "link" }));
	return parts.length > 0 && h("div", { className: "shipped" }, parts);
}
