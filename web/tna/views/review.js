/** 审阅卡。第一屏回答「能不能接受」：结论、风险、标准、未验证项、操作。 */
import { h, icon } from "../dom.js";
import { tr, ts } from "../i18n.js";
import {
	acceptState, BLOCK_LABELS, blockSignature, CAUSE_LABELS, criterionLabel, describeChanges, EFFECT_LABELS, formatTime, label, stateLabel, toneOf, VERIFIER_LABELS, verdictView,
} from "../model.js";
import { button, checkbox, empty, field, heading, input, lazyBlock, riskChip, select, tag } from "../ui.js";
import { diffView, loadDiffs } from "./diffview.js";
import { revealNotice } from "./kb-calibration.js";

/** 第二步出现后的最短停留，防止连着第一下点过去 */
const ARM_MS = 1000;
const armed = new Map();
let held = 0;
let observer;

const taskPath = (id, rest) => `/tasks/${encodeURIComponent(id)}${rest ? `/${rest}` : ""}`;
const blockKey = (card, id) => `block:${card.taskId}:${id}`;

function hold(ctx, ms) {
	held = Date.now() + ms;
	setTimeout(ctx.render, ms + 20);
}

function block(ctx, card, id, { extra, peek, body, ready = true, defaultOpen = false }) {
	const must = card.mustInspect.includes(id);
	const key = blockKey(card, id);
	const open = ctx.isOpen(key, !must && defaultOpen);
	const seen = ctx.inspection.has(card, id);
	return h("section", { className: `block block-${id}`, data: { block: id } },
		h("button", {
			type: "button", className: "block-head", ariaExpanded: String(open), data: { key },
			on: {
				click: () => {
					ctx.setOpen(key, !open);
					if (!open) ctx.afterRender(() => document.querySelector(`[data-block="${id}"]`)?.scrollIntoView({ block: "nearest" }));
				},
			},
		},
			h("span", { className: "block-title" }, BLOCK_LABELS[id]),
			extra,
			must && (seen ? tag(tr`已查看`, "quiet") : tag(tr`接受前要看`, "accent")),
			h("span", { className: "chevron", ariaHidden: "true" }, icon("down"))),
		open
			? h("div", { className: "block-body", data: { inspect: id, ready: ready ? "1" : "0" } }, body())
			: peek && h("div", { className: "block-peek" }, peek()));
}

/** 只有展开且真的出现在屏幕上的区块才记为看过 */
function watchBlocks(ctx, card) {
	observer?.disconnect();
	const top = document.querySelector("header")?.offsetHeight ?? 0;
	const bottom = document.querySelector(".action-bar")?.offsetHeight ?? 0;
	observer = new IntersectionObserver((entries) => {
		let changed = false;
		for (const e of entries) {
			const id = e.target.dataset.inspect;
			if (document.visibilityState !== "visible" || !e.isIntersecting || ctx.inspection.has(card, id)) continue;
			if (e.intersectionRect.height < Math.min(40, e.boundingClientRect.height)) continue;
			ctx.inspection.record(card, id);
			changed = true;
		}
		if (changed) ctx.render();
	}, { rootMargin: `-${top}px 0px -${bottom}px 0px`, threshold: [0, 0.01, 0.05, 0.25, 0.5, 1] });
	for (const el of document.querySelectorAll('[data-inspect][data-ready="1"]')) observer.observe(el);
}

// ── 证据 ──────────────────────────────────────────────

function screenshot(ctx, card, evidence) {
	const res = ctx.lazy(`shot:${evidence.id}`, async () => createImageBitmap(await ctx.api.blob(taskPath(card.taskId, `evidence/${encodeURIComponent(evidence.id)}`))));
	return h("figure", null,
		h("figcaption", null, evidence.phase === "before" ? tr`改动前` : tr`改动后`, h("span", { className: "hint" }, ` ${ts(evidence.title)}`)),
		lazyBlock(res, (bitmap) => {
			const canvas = h("canvas", { width: bitmap.width, height: bitmap.height, role: "img", ariaLabel: ts(evidence.title) });
			canvas.getContext("2d").drawImage(bitmap, 0, 0);
			return canvas;
		}));
}

function evidenceItem(ctx, card, e) {
	const key = `evidence:${e.id}`;
	const open = ctx.isOpen(key);
	const res = open && ctx.lazy(key, () => ctx.api.text(taskPath(card.taskId, `evidence/${encodeURIComponent(e.id)}`)));
	return h("li", null,
		h("div", { className: "evidence-line" },
			e.ok === false ? tag(tr`失败`, "strong") : e.ok === true ? tag(tr`成功`) : null,
			h("span", null, ts(e.title)),
			e.collectedBy === "agent" && tag(tr`Agent 自报，未核实`, "strong"),
			(e.blob || e.uri) && button(ctx, open ? tr`收起` : tr`看内容`, () => ctx.setOpen(key, !open), { kind: "link", key })),
		e.command && h("code", { className: "command" }, `${e.command}${e.exitCode === undefined ? "" : tr`  →  退出码 ${e.exitCode}`}`),
		res && lazyBlock(res, (v) => h("pre", { className: "log", data: { scroll: key } }, v.text, v.truncated ? tr`\n…（已截断）` : "")));
}

// ── 区块 ──────────────────────────────────────────────

const statusTag = (status) => h("span", { className: `status status-${toneOf(status, ["pass", "fail", "needs_judgment", "pending"])}` }, criterionLabel(status));

function criteriaBlock(ctx, card) {
	const passed = card.criteria.filter((c) => c.status === "pass").length;
	return block(ctx, card, "criteria", {
		defaultOpen: true,
		extra: h("span", { className: "hint" }, tr`${passed}/${card.criteria.length} 通过`),
		peek: () => h("ul", { className: "criteria compact" }, card.criteria.map((c) => h("li", null, statusTag(c.status), h("span", { className: "clamp" }, ts(c.text))))),
		body: () => card.criteria.length === 0 ? empty(tr`这个任务没有验收标准。`) : h("ul", { className: "criteria" }, card.criteria.map((c) => {
			const evidence = card.evidence.filter((e) => e.phase === undefined && (c.evidenceRefs.includes(e.id) || e.criterionIds.includes(c.id)));
			return h("li", null, statusTag(c.status), h("div", null,
				h("p", null, ts(c.text)),
				evidence.length > 0 && h("ul", { className: "evidence" }, evidence.map((e) => evidenceItem(ctx, card, e)))));
		})),
	});
}

function batchSummary(ctx, card, children) {
	const title = (id) => children.find((t) => t.id === id)?.title ?? id;
	return h("div", { className: "batch-diff" },
		h("h4", null, tr`共性改动（${card.batch.taskIds.length} 个任务都做了）`),
		card.batch.commonGroups.length === 0 ? h("p", { className: "hint" }, tr`没有哪类改动是每个任务都写明做了的；内容一模一样的文件单独列在下面。`)
			: h("ul", null, card.batch.commonGroups.map((g) => h("li", null, h("strong", null, ts(g.intent)), " ", ts(g.summary)))),
		h("h4", null, tr`各任务的差异`),
		h("ul", { className: "per-task" }, card.batch.taskIds.map((id) => h("li", null,
			button(ctx, title(id), () => ctx.go({ view: "task", id }), { kind: "link" }),
			card.batch.perTaskDiffs[id]?.length ? h("ul", null, card.batch.perTaskDiffs[id].map((d) => h("li", null, ts(d)))) : h("span", { className: "hint" }, tr` 与共性一致`)))));
}

function changesBlock(ctx, card, children, addComment) {
	const key = blockKey(card, "changes");
	const open = ctx.isOpen(key, !card.mustInspect.includes("changes"));
	const diffs = open ? loadDiffs(ctx, card) : { parts: [], ready: false };
	const before = card.evidence.filter((e) => e.kind === "screenshot" && e.phase);
	const names = [...new Set(card.changeGroups.map((g) => g.intent))];
	return block(ctx, card, "changes", {
		defaultOpen: true,
		ready: diffs.ready,
		extra: h("span", { className: "hint" }, tr`${names.length} 类改动`),
		peek: () => h("ul", { className: "plain" }, names.map((n) => h("li", { className: "clamp" }, ts(n)))),
		body: () => [
			card.batch && batchSummary(ctx, card, children),
			before.length > 0 && h("div", { className: "shots" }, before.sort((a, b) => (a.phase === "before" ? -1 : 1) - (b.phase === "before" ? -1 : 1)).map((e) => screenshot(ctx, card, e))),
			diffs.parts.length > 0 ? diffView(ctx, card, children, diffs, addComment)
				: h("ul", null, card.changeGroups.map((g) => h("li", null, h("strong", null, ts(g.intent)), " ", ts(g.summary)))),
		],
	});
}

function riskBlock(ctx, card) {
	const reasons = () => card.riskReasons.length ? h("ul", { className: "plain reasons" }, card.riskReasons.map((r) => h("li", null, ts(r)))) : h("p", { className: "hint" }, tr`没有发现风险点。`);
	return block(ctx, card, "risk", {
		defaultOpen: true,
		extra: riskChip(card.risk),
		peek: reasons,
		body: () => [
			reasons(),
			card.sensitiveSurfaces.length > 0 && h("p", null, tr`触及：`, card.sensitiveSurfaces.map((s) => tag(ts(s)))),
			card.decisions.length > 0 && h("div", null, h("h4", null, tr`过程中的决定`), h("ul", { className: "plain" }, card.decisions.map((d) => h("li", null, tr`${ts(d.question)} → ${ts(d.choice)}（${d.by.id}）`)))),
		],
	});
}

function unverifiedBlock(ctx, card) {
	const n = card.unverified.length;
	return block(ctx, card, "unverified", {
		defaultOpen: true,
		extra: h("span", { className: n ? "count-unverified" : "hint" }, n ? tr`${n} 项` : tr`无`),
		peek: n ? () => h("ul", { className: "unverified" }, card.unverified.map((u) => h("li", { className: "clamp" }, ts(u)))) : undefined,
		body: () => n
			? [h("ul", { className: "unverified" }, card.unverified.map((u) => h("li", null, ts(u)))), h("p", { className: "hint" }, tr`这些部分没有任何检查覆盖，接受前请自己确认。`)]
			: h("p", { className: "hint" }, tr`没有未验证项。`),
	});
}

function notesBlock(ctx, card) {
	const notes = card.agentNotes;
	const list = (title, items) => items.length > 0 && h("div", null, h("h4", null, title), h("ul", null, items.map((x) => h("li", null, x))));
	const total = notes.tradeoffs.length + notes.rejectedOptions.length + notes.uncertainties.length;
	if (total === 0 && !card.mustInspect.includes("notes")) return null;
	return block(ctx, card, "notes", {
		extra: h("span", { className: "hint" }, tr`取舍 ${notes.tradeoffs.length} · 不确定 ${notes.uncertainties.length}`),
		body: () => total ? [list(tr`不确定的地方`, notes.uncertainties), list(tr`做过的取舍`, notes.tradeoffs), list(tr`放弃的方案`, notes.rejectedOptions)] : empty(tr`Agent 没有写说明。`),
	});
}

function verifierBlock(ctx, card) {
	const v = card.verifier;
	const severity = { blocker: tr`阻断`, warn: tr`注意`, info: tr`说明` };
	return block(ctx, card, "verifier", {
		extra: h("span", { className: v?.conclusion === "pass" ? "hint" : "count-unverified" }, v ? VERIFIER_LABELS[v.conclusion] ?? v.conclusion : tr`不可用`),
		body: () => v ? [
			h("p", { className: "hint" }, `${v.model || tr`未配置验证模型`}${v.independentModel ? "" : tr` · 与执行模型相同`}`),
			v.findings.length === 0 ? h("p", null, tr`没有发现问题。`) : h("ul", { className: "plain" }, v.findings.map((f) => h("li", null, tag(severity[f.severity] ?? f.severity, f.severity === "blocker" ? "strong" : ""), " ", ts(f.text)))),
		] : h("p", null, tr`没有独立验证结果。`),
	});
}

/** 撤回按钮给作者和能操作任务的人；最终由服务端决定 */
function withdrawButton(ctx, card, comment, mayAct) {
	if (comment.status !== "open" || !(mayAct || comment.by === ctx.me.actor)) return null;
	const busyKey = `comment:${card.taskId}`;
	return button(ctx, tr`撤回`, () => ctx.act(busyKey, async () => {
		await ctx.api.write(taskPath(card.taskId, `comments/${encodeURIComponent(comment.id)}/withdraw`));
		await ctx.reload();
	}), { kind: "link", busyKey, key: `withdraw:${comment.id}` });
}

/** 修改意见一键记成项目约定，下次同类任务就带上 */
function rememberPanel(ctx, card, c) {
	const key = `remember:${c.id}`;
	return ctx.isOpen(key) && h("div", { className: "panel" },
		field(tr`记成什么`, input(ctx, `${key}:text`, { tagName: "textarea", rows: 2, maxLength: 8192, initial: c.text }), tr`写成以后都适用的说法，不要只针对这一处。`),
		button(ctx, tr`记成项目约定`, () => ctx.act(key, async () => {
			const content = ctx.draft(`${key}:text`, c.text).trim();
			if (!content) return ctx.say(tr`先写要记的内容`, "bad");
			const { memory } = await ctx.api.write(taskPath(card.taskId, `comments/${encodeURIComponent(c.id)}/remember`), { content });
			ctx.clearDraft(`${key}:text`);
			ctx.setOpen(key, false);
			ctx.say(memory.status === "active" ? tr`已记下，现在就生效。` : tr`已记为提议，还没有生效，等负责人确认。`);
		}), { kind: "primary", busyKey: key, key: `${key}:go` }));
}

function commentsSection(ctx, card, addComment, mayAct) {
	const current = new Set(card.artifacts.map((a) => a.id));
	// 针对旧版本的评论在差异里已经没有位置，位置写成文字
	const where = ({ anchor }) => {
		if (!anchor) return "";
		const at = anchor.path ? `${anchor.path}${anchor.line ? `:${anchor.line}` : ""} · ` : "";
		return current.has(anchor.artifactId) ? at : tr`${at}针对旧版本 · `;
	};
	const key = `general:${card.taskId}`;
	return h("section", { className: "block comments" },
		h("h3", null, tr`评论（${card.comments.length}）`),
		h("ul", { className: "plain" }, card.comments.map((c) => h("li", { className: c.status === "withdrawn" ? "withdrawn" : "" },
			c.status === "withdrawn" && tag(tr`已撤回`, "quiet"),
			h("strong", null, c.by), " ", c.text,
			h("span", { className: "hint" }, ` ${where(c)}${formatTime(c.at)}${c.status === "addressed" ? tr` · 已处理` : ""}`),
			withdrawButton(ctx, card, c, mayAct),
			mayAct && c.status !== "withdrawn" && [" ", button(ctx, tr`记成约定`, () => ctx.setOpen(`remember:${c.id}`, !ctx.isOpen(`remember:${c.id}`)), { kind: "link", ariaExpanded: String(ctx.isOpen(`remember:${c.id}`)), key: `remember:${c.id}` })],
			rememberPanel(ctx, card, c)))),
		card.state === "in_review" && h("div", { className: "add-row" },
			input(ctx, key, { placeholder: tr`留一条评论`, ariaLabel: tr`评论` }),
			button(ctx, tr`评论`, () => addComment(key, "", undefined, () => {}), { busyKey: `comment:${card.taskId}` })));
}

// ── 操作 ──────────────────────────────────────────────

function panelFor(ctx, card, version, which, done) {
	const busyKey = `decide:${card.taskId}`;
	const openComments = card.comments.filter((c) => c.status === "open");
	const send = (path, body, message, used = []) => ctx.act(busyKey, async () => {
		const out = await ctx.api.write(taskPath(card.taskId, path), body);
		// 发出去的话不留到下一轮，免得把过期意见再发一次
		ctx.clearDraft(...used);
		if (!out.calibration) ctx.say(message);
		done();
		await ctx.reload();
		if (out.calibration) ctx.setNotice(revealNotice(out.calibration));
	});
	if (which === "changes") {
		const textKey = `changes:${card.taskId}`;
		return h("div", { className: "panel" },
			field(tr`要改什么`, input(ctx, textKey, { tagName: "textarea", rows: 3 })),
			field(tr`原因（可选）`, select(ctx, `${textKey}:cause`, [["", tr`不标注`], ...Object.entries(CAUSE_LABELS)])),
			openComments.length > 0 && h("fieldset", null, h("legend", null, tr`一起带上这些评论`),
				openComments.map((c) => checkbox(ctx, `${textKey}:c:${c.id}`, c.text, true))),
			button(ctx, tr`提交修改要求`, () => {
				const commentIds = openComments.filter((c) => ctx.draft(`${textKey}:c:${c.id}`, true)).map((c) => c.id);
				const summary = ctx.draft(textKey, "").trim() || (commentIds.length ? tr`按评论修改` : "");
				if (!summary) return ctx.say(tr`写一下要改什么`, "bad");
				const cause = ctx.draft(`${textKey}:cause`, "");
				return send("request-changes", { expectedVersion: version, summary, commentIds, ...(cause ? { cause } : {}), attentionMs: ctx.attention.take() }, tr`已发回修改。`,
					[textKey, `${textKey}:cause`, ...openComments.map((c) => `${textKey}:c:${c.id}`)]);
			}, { kind: "primary", busyKey }));
	}
	if (which === "reject") {
		const textKey = `reject:${card.taskId}`;
		return h("div", { className: "panel" },
			field(tr`拒绝原因`, input(ctx, textKey, { tagName: "textarea", rows: 2 }), tr`拒绝后任务取消，不会返工。`),
			button(ctx, tr`确定拒绝`, () => {
				const reason = ctx.draft(textKey, "").trim();
				if (!reason) return ctx.say(tr`写一下原因`, "bad");
				return send("reject", { expectedVersion: version, reason, attentionMs: ctx.attention.take() }, tr`已拒绝。`, [textKey]);
			}, { kind: "danger", busyKey }));
	}
	return h("div", { className: "panel" },
		h("p", null, tr`接管后自动运行停止，由你继续做完并提交。`),
		button(ctx, tr`确定接管`, async () => {
			const sent = await send("takeover", undefined, tr`已接管。`);
			if (sent && ctx.route.view === "review" && ctx.route.id === card.taskId) ctx.go({ view: "task", id: card.taskId });
		}, { kind: "primary", busyKey }));
}

function actionBar(ctx, card, version) {
	const busyKey = `decide:${card.taskId}`;
	const state = acceptState(card, ctx.inspection.list(card), ctx.me.actor);
	const panelKey = `panel:${card.taskId}`;
	const which = ctx.draft(panelKey, "");
	const toggle = (name) => {
		ctx.setDraft(panelKey, which === name ? "" : name);
		ctx.render();
	};
	const accept = () => ctx.act(busyKey, async () => {
		const attKey = `attention:${card.taskId}`;
		// 结果不明重试时时长不丢
		const attentionMs = ctx.draft(attKey, 0) + ctx.attention.take();
		ctx.setDraft(attKey, attentionMs);
		const out = await ctx.api.write(taskPath(card.taskId, "accept"), { expectedVersion: version, inspected: ctx.inspection.list(card), attentionMs });
		ctx.clearDraft(attKey);
		if (out.calibration) {
			await ctx.reload();
			window.scrollTo(0, 0);
			return ctx.setNotice(revealNotice(out.calibration));
		}
		ctx.say(out.confirmed < out.required ? tr`已记录第 1 次确认，任务还没有验收。` : tr`已验收。`);
		await ctx.reload();
	});
	const others = [
		card.actions.includes("request_changes") && button(ctx, tr`要求修改`, () => toggle("changes"), { ariaExpanded: String(which === "changes"), key: "do-changes" }),
		card.actions.includes("take_over") && button(ctx, tr`接管`, () => toggle("takeover"), { ariaExpanded: String(which === "takeover"), key: "do-takeover" }),
		card.actions.includes("reject") && button(ctx, tr`拒绝`, () => toggle("reject"), { ariaExpanded: String(which === "reject"), key: "do-reject" }),
		card.manifestRef && button(ctx, tr`上下文清单`, () => ctx.go({ view: "context", id: card.manifestRef, task: card.taskId }), { kind: "quiet", key: "do-context" }),
	];
	if (!state.offered) {
		return h("div", { className: "action-bar" },
			h("strong", null, card.state === "accepted" ? tr`已验收` : tr`当前状态：${stateLabel(card.state)}`),
			h("div", { className: "actions" }, others, button(ctx, tr`回收件箱`, () => ctx.go({ view: "inbox" }), { kind: "primary" })));
	}
	const waiting = Date.now() < held;
	let second = null;
	let primary = null;
	if (state.step === 2) {
		const ackKey = `ack:${card.taskId}:${version}`;
		if (!armed.has(ackKey)) {
			armed.set(ackKey, Date.now() + ARM_MS);
			setTimeout(ctx.render, ARM_MS + 20);
		}
		second = h("div", { className: "second-step", role: "group", ariaLabel: tr`第二次确认` },
			h("h3", null, tr`第 2 步：核对不可逆内容`),
			h("p", null, state.confirmedByMe ? tr`第 1 次确认是你做的。任务还没有验收。` : tr`${card.confirmations.by.join(tr`、`)} 已确认过一次。任务还没有验收。`),
			card.irreversible.length > 0 && h("ul", { className: "irreversible", ariaLabel: tr`不可逆操作` }, card.irreversible.map((e) => h("li", null, label(EFFECT_LABELS, e)))),
			h("ul", null, card.riskReasons.map((r) => h("li", null, ts(r)))),
			h("p", { className: "hint" }, tr`在这里验收只会推送分支，不会替你执行这些操作。`),
			checkbox(ctx, ackKey, tr`我已核对上述不可逆内容，确认验收`),
			button(ctx, tr`确认并验收`, accept, {
				kind: "danger", busyKey, key: "confirm-final",
				disabled: !state.ready || waiting || !ctx.draft(ackKey, false) || Date.now() < armed.get(ackKey),
			}));
	} else {
		primary = button(ctx, state.required > 1 ? tr`接受（第 1/2 次确认）` : tr`接受`, accept, { kind: "primary accept", busyKey, key: "accept", disabled: !state.ready || waiting });
	}
	return h("div", { className: "action-bar" },
		which && h("div", { className: "panel-wrap" }, panelFor(ctx, card, version, which, () => ctx.setDraft(panelKey, ""))),
		second,
		state.missing.length > 0 && h("div", { className: "missing", role: "status" }, tr`接受前还要看 ${state.missing.length} 项：`,
			state.missing.map((id) => button(ctx, BLOCK_LABELS[id] ?? id, () => {
				ctx.setOpen(blockKey(card, id), true);
				ctx.afterRender(() => document.querySelector(`[data-block="${id}"]`)?.scrollIntoView({ block: "start" }));
			}, { kind: "link", key: `need:${id}` }))),
		h("div", { className: "actions" }, primary, others));
}

export const reviewView = {
	async load(ctx, route) {
		const [{ card, version }, { task }] = await Promise.all([ctx.api.get(taskPath(route.id, "card")), ctx.api.get(taskPath(route.id))]);
		const children = card.batch ? (await ctx.api.get(`/tasks?parent=${encodeURIComponent(route.id)}`)).tasks : [];
		return { card, version, children, task };
	},
	snapshot: (data) => data && { ...data.card, version: data.version },
	describe: describeChanges,
	/** 后台刷新换掉了内容：变过的必看区块收起重看，接受按钮短暂停用 */
	changed(ctx, prev, next, own) {
		const changed = Object.keys(BLOCK_LABELS).filter((id) => blockSignature(prev.card, id) !== blockSignature(next.card, id));
		if (changed.length === 0) return;
		for (const id of changed) if (next.card.mustInspect.includes(id)) ctx.setOpen(blockKey(next.card, id), false);
		hold(ctx, 1500);
		if (!own && !ctx.notice) ctx.setNotice({ tone: "warn", title: tr`内容刚刚更新了。`, changes: describeChanges(prev.card, next.card), foot: tr`请看过再决定。` });
	},
	render(ctx, { card, version, children, task }) {
		const me = ctx.me.actor;
		const mayAct = task.ownership.delegator === me || task.ownership.reviewers.includes(me) || Boolean(ctx.project(task.project)?.isOwner);
		// 撤回的评论不再带进修改要求，之前勾选过的记录一并丢掉
		ctx.clearDraft(...card.comments.filter((c) => c.status === "withdrawn").map((c) => `changes:${card.taskId}:c:${c.id}`));
		const verdict = verdictView(card);
		const addComment = (textKey, causeKey, anchor, after) => {
			const text = ctx.draft(textKey, "").trim();
			if (!text) return ctx.say(tr`先写评论内容`, "bad");
			const cause = causeKey ? ctx.draft(causeKey, "") : "";
			return ctx.act(`comment:${card.taskId}`, async () => {
				await ctx.api.write(taskPath(card.taskId, "comments"), { text, ...(anchor ? { anchor } : {}), ...(cause ? { cause } : {}) });
				ctx.clearDraft(textKey, causeKey);
				after();
				await ctx.reload();
			});
		};
		ctx.afterRender(() => watchBlocks(ctx, card));
		return h("article", { className: "review" },
			h("div", { className: "review-head" },
				heading(ctx, task.project, card.title),
				riskChip(card.risk),
				button(ctx, tr`看过程`, () => ctx.go({ view: "task", id: card.taskId }), { kind: "link" })),
			h("p", { className: `verdict ${verdict.tone}` }, verdict.text),
			card.sampled && h("p", { className: "notice warn" }, tr`抽中复核：这个任务本可自动验收，请仔细审阅后再决定。`),
			card.paceWarning && h("p", { className: "notice warn" }, ts(card.paceWarning)),
			h("div", { className: "review-grid" },
				h("div", { className: "col col-risk" }, riskBlock(ctx, card), unverifiedBlock(ctx, card), verifierBlock(ctx, card), notesBlock(ctx, card)),
				h("div", { className: "col col-main" }, criteriaBlock(ctx, card), changesBlock(ctx, card, children, addComment), commentsSection(ctx, card, addComment, mayAct))),
			actionBar(ctx, card, version));
	},
};
