/** 审阅卡。第一屏回答「能不能接受」：结论、风险、标准、未验证项、操作。 */
import { h, icon } from "../dom.js";
import { tr, ts } from "../i18n.js";
import {
	acceptState, BLOCK_LABELS, blockSignature, CAUSE_LABELS, criterionLabel, describeChanges, EFFECT_LABELS, executorName, formatDuration, formatTime, formatUsd, label, stateLabel, toneOf, VERIFIER_LABELS, verdictView,
} from "../model.js";
import { anchorLabel, answer, cardFacts, deepReview, lastReturn, quoteFate, reviewQueue, stoppers, testsWanted } from "../review-model.js";
import { button, checkbox, empty, field, heading, input, lazyBlock, riskChip, select, tag } from "../ui.js";
import { diffView, loadDiffs } from "./diffview.js";
import { shippedLine } from "./release.js";
import { documentsView, loadDocument } from "./documents.js";
import { copyText, counterView, liveView, perfView, reproView } from "./proof.js";
import { regionFate, shotsView } from "./shots.js";
import { revealNotice } from "./kb-calibration.js";

/** 第二步出现后的最短停留，防止连着第一下点过去 */
const ARM_MS = 1000;
const armed = new Map();
let held = 0;
let observer;
/** 刚验收完的那件；只在验收时的这一页上有效，换页后 ctx.route 是新对象，自然失效 */
let receipt;
const justAccepted = (ctx) => receipt !== undefined && receipt.route === ctx.route;

const taskPath = (id, rest) => `/tasks/${encodeURIComponent(id)}${rest ? `/${rest}` : ""}`;
const blockKey = (card, id) => `block:${card.taskId}:${id}`;

function hold(ctx, ms) {
	held = Date.now() + ms;
	setTimeout(ctx.render, ms + 20);
}

function block(ctx, card, id, { title = BLOCK_LABELS[id], extra, peek, body, ready = true, defaultOpen = false }) {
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
			h("span", { className: "block-title" }, title),
			extra,
			must && (seen ? tag(tr`已查看`, "quiet") : tag(tr`接受前要看`, "accent")),
			h("span", { className: "chevron", ariaHidden: "true" }, icon("down"))),
		open
			? h("div", { className: "block-body", data: { inspect: id, ready: ready ? "1" : "0" } }, body())
			: peek && h("div", { className: "block-peek" }, peek()));
}

/** 打开某个区块并滚过去：缺哪项、第一屏的事实，点了都走这里 */
function jump(ctx, card, id) {
	ctx.setOpen(blockKey(card, id), true);
	ctx.afterRender(() => document.querySelector(`[data-block="${id}"]`)?.scrollIntoView({ block: "start" }));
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

function evidenceItem(ctx, card, e, bare) {
	const key = `evidence:${e.id}`;
	const open = ctx.isOpen(key);
	const res = open && ctx.lazy(key, () => ctx.api.text(taskPath(card.taskId, `evidence/${encodeURIComponent(e.id)}`)));
	return h(bare ? "div" : "li", { className: bare ? "bare" : "" },
		h("div", { className: "evidence-line" },
			!bare && [e.ok === false ? tag(tr`失败`, "strong") : e.ok === true ? tag(tr`成功`) : null,
			h("span", null, ts(e.title))],
			e.collectedBy === "agent" && tag(tr`Agent 自报，未核实`, "strong"),
			(e.blob || e.uri) && button(ctx, open ? tr`收起` : tr`看内容`, () => ctx.setOpen(key, !open), { kind: "link", key })),
		e.command && h("code", { className: "command" }, `${e.command}${e.exitCode === undefined ? "" : tr`  →  退出码 ${e.exitCode}`}`),
		res && lazyBlock(res, (v) => h("pre", { className: "log", data: { scroll: key } }, v.text, v.truncated ? tr`\n…（已截断）` : "")));
}

// ── 区块 ──────────────────────────────────────────────

const statusTag = (status) => h("span", { className: `status status-${toneOf(status, ["pass", "fail", "needs_judgment", "pending"])}` }, criterionLabel(status));

/** 挡着这条标准的只有验证方的意见时，是「被推翻」，不是哪个检查没过 */
const liveAgainst = (card, c) => card.evidence.filter((e) => c.evidenceRefs.includes(e.id) && e.ok === false && !e.dismissed);
const refuted = (card, c) => c.status === "fail" && liveAgainst(card, c).length > 0 && liveAgainst(card, c).every((e) => e.kind === "verifier");
const criterionTag = (card, c) => (refuted(card, c) ? h("span", { className: "status status-fail" }, tr`被推翻`) : statusTag(c.status));

function criteriaBlock(ctx, card, version) {
	const passed = card.criteria.filter((c) => c.status === "pass").length;
	return block(ctx, card, "criteria", {
		defaultOpen: true,
		extra: h("span", { className: "hint" }, tr`${passed}/${card.criteria.length} 通过`),
		peek: () => h("ul", { className: "criteria compact" }, card.criteria.map((c) => h("li", null, criterionTag(card, c), h("span", { className: "clamp" }, ts(c.text))))),
		body: () => [
			card.criteria.length === 0 ? empty(tr`这个任务没有验收标准。`) : h("ul", { className: "criteria" }, card.criteria.map((c) => {
				const evidence = card.evidence.filter((e) => e.phase === undefined && (c.evidenceRefs.includes(e.id) || e.criterionIds.includes(c.id)));
				const findings = evidence.filter((e) => e.kind === "verifier");
				const rest = evidence.filter((e) => e.kind !== "verifier");
				return h("li", null, criterionTag(card, c), h("div", null,
					h("p", null, ts(c.text)),
					findings.map((e) => findingItem(ctx, card, version, e)),
					rest.length > 0 && h("ul", { className: "evidence" }, rest.map((e) => evidenceItem(ctx, card, e)))));
			})),
			constraintList(card),
		],
	});
}

/** 上次打回的话，和当时没过的标准现在是什么状态。状态照实写：只有通过才是绿的 */
function returnedCard(ctx, card, last) {
	if (!last) return null;
	const key = `returned:${card.taskId}:${last.seq}`;
	const open = ctx.isOpen(key);
	// 只点了评论时，说明是自动填的那句，原话在评论里
	const auto = last.comments.length > 0 && ts(last.summary) === tr`按评论修改`;
	const words = [...(auto ? [] : [last.summary]), ...last.comments].join("\n");
	const quote = h("blockquote", { className: open ? "" : "folded" }, words);
	const more = button(ctx, open ? tr`收起` : tr`展开全部`, () => ctx.setOpen(key, !open), { kind: "link", key, ariaExpanded: String(open) });
	// 两行放得下就不给按钮；要画到页面上才量得出来
	if (!open) ctx.afterRender(() => (more.hidden = quote.scrollHeight <= quote.clientHeight));
	return h("section", { className: "block returned" },
		h("h3", null, last.by === ctx.me.actor ? tr`你上次打回的` : tr`${last.by} 上次打回的`),
		quote, more,
		last.items.length === 0 ? h("p", { className: "hint" }, tr`上一轮没有标准是未通过或被推翻的。`)
			: h("ul", null, last.items.map((item) => {
				const now = card.criteria.find((c) => c.id === item.id);
				return h("li", null,
					h("span", { className: "returned-change" },
						h("span", { className: "was" }, item.refuted ? tr`被推翻` : criterionLabel("fail")),
						h("span", { ariaHidden: "true" }, "→"), h("span", { className: "sr-only" }, tr`现在`),
						now ? criterionTag(card, now) : h("span", { className: "was" }, tr`这一版没有这条`)),
					h("span", null, ts(now?.text ?? item.text ?? item.id)));
			})));
}

const CONSTRAINT = () => ({ met: ["pass", tr`守住了`], violated: ["fail", tr`越过了`], unknown: ["needs_judgment", tr`没能核对`], advice: ["pending", tr`只是提示`] });
function constraintList(card) {
	const list = card.constraints ?? [];
	if (list.length === 0) return null;
	return [h("h4", null, tr`约束`), h("ul", { className: "criteria constraints" }, list.map((c) => {
		const [tone, word] = CONSTRAINT()[c.status] ?? CONSTRAINT().unknown;
		return h("li", null, h("span", { className: `status status-${toneOf(tone, ["pass", "fail", "needs_judgment", "pending"])}` }, word), h("div", null,
			h("p", null, ts(c.text)),
			c.detail && h("p", { className: "hint" }, ts(c.detail)),
			c.status === "advice" && h("p", { className: "hint" }, tr`只写给 agent 看，系统不核对`)));
	}))];
}

/** 验证方指出的问题就放在它推翻的地方；人能一下说它错了，但要写为什么 */
function findingItem(ctx, card, version, e) {
	const openKey = `dismiss:${e.id}`;
	const textKey = `dismiss-reason:${e.id}`;
	const busyKey = `dismiss:${card.taskId}`;
	if (e.dismissed) return h("p", { className: "finding dismissed" }, h("s", null, ts(e.title)), " ", h("span", { className: "hint" }, tr`标为误报（${e.dismissed.by}）：${e.dismissed.reason}`));
	const submit = () => {
		const reason = ctx.draft(textKey, "").trim();
		if (!reason) return ctx.say(tr`写一句为什么它说错了`, "bad");
		return ctx.act(busyKey, async () => {
			await ctx.api.write(taskPath(card.taskId, "findings/dismiss"), { expectedVersion: version, evidenceId: e.id, reason });
			ctx.clearDraft(textKey);
			ctx.setOpen(openKey, false);
			await ctx.reload();
		});
	};
	return h("div", { className: "finding" },
		h("p", null, tag(tr`验证方`, "strong"), " ", ts(e.title)),
		card.state === "in_review" && (ctx.isOpen(openKey)
			? h("div", { className: "row" },
				h("input", { type: "text", value: ctx.draft(textKey, ""), placeholder: tr`为什么它说错了`, ariaLabel: tr`为什么它说错了`, data: { key: textKey }, on: { input: (ev) => ctx.setDraft(textKey, ev.target.value) } }),
				button(ctx, tr`标为误报`, submit, { busyKey, key: `${openKey}:ok` }),
				button(ctx, tr`取消`, () => ctx.setOpen(openKey, false), { kind: "link", key: `${openKey}:no` }))
			: button(ctx, tr`这条说错了`, () => ctx.setOpen(openKey, true), { kind: "link", key: openKey })));
}

function batchSummary(ctx, card, children) {
	const title = (id) => children.find((t) => t.id === id)?.title ?? id;
	return h("div", { className: "batch-diff" },
		h("h4", null, tr`共性改动`),
		card.batch.commonGroups.length === 0 ? h("p", { className: "hint" }, tr`没有哪类改动是多数任务都做了的。`)
			: h("ul", null, card.batch.commonGroups.map((g) => h("li", null, h("strong", null, ts(g.intent)), " ", ts(g.summary), " ", tag(tr`${card.batch.taskIds.length} 个里 ${g.parts.length} 个`, "quiet")))),
		h("h4", null, tr`各任务的差异`),
		h("ul", { className: "per-task" }, card.batch.taskIds.map((id) => h("li", null,
			button(ctx, title(id), () => ctx.go({ view: "task", id }), { kind: "link" }),
			card.batch.perTaskDiffs[id]?.length ? h("ul", null, card.batch.perTaskDiffs[id].map((d) => h("li", null, ts(d)))) : h("span", { className: "hint" }, tr` 做的事与多数一致`)))));
}

function changesBlock(ctx, card, children, addComment) {
	const key = blockKey(card, "changes");
	const open = ctx.isOpen(key, !card.mustInspect.includes("changes"));
	const diffs = open ? loadDiffs(ctx, card) : { parts: [], ready: false };
	const files = diffs.ready ? diffs.parts.flatMap((p) => p.res.value.files) : undefined;
	const names = [...new Set(card.changeGroups.map((g) => g.intent))];
	return block(ctx, card, "changes", {
		defaultOpen: true,
		ready: diffs.ready,
		extra: h("span", { className: "hint" }, tr`${names.length} 类改动`),
		peek: () => h("ul", { className: "plain" }, names.map((n) => h("li", { className: "clamp" }, ts(n)))),
		body: () => [
			card.batch && batchSummary(ctx, card, children),
			shotsView(ctx, card, addComment),
			counterView(ctx, card, card.actions.includes("request_changes") && (() => askChanges(ctx, card, testsWanted(card)))),
			perfView(card, (e) => evidenceItem(ctx, card, e, true)),
			documentsView(ctx, card, files, addComment),
			diffs.parts.length > 0 ? diffView(ctx, card, children, diffs, addComment)
				: h("ul", null, card.changeGroups.map((g) => h("li", null, h("strong", null, ts(g.intent)), " ", ts(g.summary)))),
		],
	});
}

function riskBlock(ctx, card) {
	const reasons = () => card.riskReasons.length ? h("ul", { className: "plain reasons" }, card.riskReasons.map((r) => h("li", null, ts(r))))
		: h("p", { className: "hint" }, card.risk === "R0" || card.risk === "R1" ? tr`没有发现风险点。` : tr`风险级别来自验收标准与独立验证的结果。`);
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

/** 没打扰人就放行的：过滤 agent 放的、人在这个任务里允许过的。看走了眼要能当场关掉它 */
function stepsBlock(ctx, card) {
	const { total, steps, off, project } = card.stepReview;
	const busyKey = `steps:${card.taskId}`;
	const by = (s) => s.by === "none" ? tr`没有过滤 agent，按策略名单放行` : s.by.startsWith("grant:") ? tr`${s.by.slice(6)} 在这个任务里允许过` : tr`过滤 agent 放行（${s.by}）`;
	const write = (path, body) => ctx.act(busyKey, async () => {
		await ctx.api.write(path, body);
		await ctx.reload();
	});
	return block(ctx, card, "steps", {
		title: tr`没打扰你就放行的`,
		extra: h("span", { className: "hint" }, off ? tr`过滤 agent 已关` : tr`${total} 步`),
		body: () => [
			h("p", { className: "hint" }, tr`程序一眼看不出做什么，但没有停下来问你的步骤。不可逆的不在这里：那些每次都会问你。`),
			off && h("p", { className: "row" }, tr`${off.by} 关掉了这个项目的过滤 agent：现在程序看不出的每一步都会问人。`, button(ctx, tr`重新打开`, () => write(`/projects/${encodeURIComponent(project)}/step-filter`, { on: true }), { busyKey, key: "filter-on" })),
			h("ul", { className: "plain steps" }, steps.map((s) => h("li", null,
				h("code", { className: "command" }, s.action),
				h("p", { className: "hint" }, by(s), s.times > 1 && tr` · ${s.times} 次`, " · ", ts(s.why)),
				s.flagged ? tag(tr`${s.flagged} 说不该放行`, "strong")
					: s.by !== "none" && button(ctx, tr`这一步不该放行`, () => write(taskPath(card.taskId, `steps/${encodeURIComponent(s.id)}/flag`), {}), { kind: "link", busyKey, key: `flag:${s.id}` })))),
			total > steps.length && h("p", { className: "hint" }, tr`重复的合成了一行，最多列 ${steps.length} 行。`),
		],
	});
}

function unverifiedBlock(ctx, card) {
	const n = card.unverified.length;
	return block(ctx, card, "unverified", {
		defaultOpen: true,
		extra: h("span", { className: n ? "count-unverified" : "hint" }, n ? String(n) : tr`无`),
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

function verifierBlock(ctx, card, version) {
	const v = card.verifier;
	const severity = { blocker: tr`阻断`, warn: tr`注意`, info: tr`说明` };
	return block(ctx, card, "verifier", {
		extra: h("span", { className: v?.conclusion === "pass" ? "hint" : "count-unverified" }, v ? VERIFIER_LABELS[v.conclusion] ?? v.conclusion : tr`不可用`),
		body: () => v ? [
			h("p", { className: "hint" }, `${v.model || tr`未配置验证模型`}${v.independentModel ? "" : tr` · 与执行模型相同`}`),
			v.findings.length === 0 ? h("p", null, tr`没有发现问题。`) : h("ul", { className: "plain" }, v.findings.map((f) => {
				const n = card.criteria.findIndex((c) => c.id === f.criterionId);
				const proof = card.evidence.find((e) => e.id === f.evidenceId);
				// 挂在标准上的意见在那里说过了，这里只指路
				if (proof && n >= 0) return h("li", null, button(ctx, tr`见第 ${n + 1} 条验收标准`, () => jump(ctx, card, "criteria"), { kind: "link", key: `see:${proof.id}` }));
				return h("li", null, proof ? findingItem(ctx, card, version, proof) : [tag(severity[f.severity] ?? f.severity, f.severity === "blocker" ? "strong" : ""), " ", ts(f.text)]);
			})),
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

/** 新一版的改动与文档，按需读：没有处理过的意见就不去读 */
function loadedNow(ctx, card) {
	let now;
	return () => {
		if (now) return now;
		const { parts } = loadDiffs(ctx, card);
		const cited = card.comments.filter((c) => c.status === "addressed" && c.anchor?.selector).map((c) => c.anchor.path);
		const docs = card.artifacts.filter((a) => a.kind === "document" && cited.includes(a.title)).map((a) => loadDocument(ctx, card, a));
		const settled = parts.every((p) => p.res.state === "ok" && !p.res.value.truncated);
		return (now = { files: settled ? parts.flatMap((p) => p.res.value.files) : undefined, documents: docs.filter((d) => d.state === "ok").map((d) => d.value) });
	};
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
	for (const e of card.evidence) current.add(e.id);
	// 针对旧版本的评论在差异里已经没有位置，位置写成文字
	const where = ({ anchor }) => {
		if (!anchor) return "";
		const at = anchorLabel(anchor) && `${anchorLabel(anchor)} · `;
		return current.has(anchor.artifactId) ? at : tr`${at}针对旧版本 · `;
	};
	const loaded = loadedNow(ctx, card);
	/** 处理过的意见：指出是哪一版处理的，再拿原文或画面跟现在比一眼 */
	const outcome = (c) => {
		if (c.status !== "addressed") return null;
		const fate = c.anchor && !current.has(c.anchor.artifactId) && quoteFate(c, loaded());
		return h("div", { className: "outcome" },
			tag(c.addressedIn ? tr`第 ${c.addressedIn} 版处理` : tr`已处理`, "quiet"),
			fate === "same" && tag(tr`所指的内容没有变，请核对`, "strong"), fate === "changed" && h("span", { className: "hint" }, tr`所指的内容已经改了`),
			c.anchor?.region && regionFate(ctx, card, c));
	};
	const key = `general:${card.taskId}`;
	return h("section", { className: "block comments" },
		h("h3", null, tr`评论（${card.comments.length}）`),
		h("ul", { className: "plain" }, card.comments.map((c) => h("li", { className: c.status === "withdrawn" ? "withdrawn" : "" },
			c.status === "withdrawn" && tag(tr`已撤回`, "quiet"),
			h("strong", null, c.by), " ", c.text,
			h("span", { className: "hint" }, ` ${where(c)}${formatTime(c.at)}`),
			withdrawButton(ctx, card, c, mayAct),
			mayAct && c.status !== "withdrawn" && [" ", button(ctx, tr`记成约定`, () => ctx.setOpen(`remember:${c.id}`, !ctx.isOpen(`remember:${c.id}`)), { kind: "link", ariaExpanded: String(ctx.isOpen(`remember:${c.id}`)), key: `remember:${c.id}` })],
			outcome(c), rememberPanel(ctx, card, c)))),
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

function actionBar(ctx, card, version, task) {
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
		const final = out.confirmed >= out.required;
		const here = ctx.route.view === "review" && ctx.route.id === card.taskId;
		// 最后一次确认后原地换成完成卡，下一件由人点
		if (final && here) receipt = { route: ctx.route, at: Date.now(), queueAt: reviewQueue(ctx.inbox, card.taskId).at, focused: false };
		if (!out.calibration) {
			if (!final) ctx.say(tr`已记录第 1 次确认，任务还没有验收。`);
			// 顺带盖掉还挂着的「按回车接受」
			else ctx.say(tr`已验收。`);
		}
		await ctx.reload();
		if (final && here) window.scrollTo(0, 0);
		if (out.calibration) {
			window.scrollTo(0, 0);
			ctx.setNotice(revealNotice(out.calibration));
		}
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
			shippedLine(ctx, task),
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
			state.missing.map((id) => button(ctx, BLOCK_LABELS[id] ?? id, () => jump(ctx, card, id), { kind: "link", key: `need:${id}` }))),
		h("div", { className: "actions" }, primary, others, h("span", { className: "keys review-keys" }, KEYS().map(([key, text]) => h("span", null, h("kbd", null, key), text)))));
}

const KEYS = () => [["a", tr`接受`], ["r", tr`要求修改`], ["j k", tr`换一件`], ["e", tr`展开证据`]];

/** 第一屏：第一句话是决定胜负的那句（或改了什么），数目由下面的事实逐条说，点哪条看哪条 */
function verdictHero(ctx, card) {
	if (card.state !== "in_review") {
		const verdict = verdictView(card);
		return h("div", { className: `verdict ${verdict.tone}` }, h("p", { className: "verdict-answer" }, verdict.text));
	}
	const { tone, text } = answer(card, ctx.inspection.list(card));
	const MARK = { ok: tr`通过`, ask: tr`留意`, bad: tr`有问题` };
	const parts = card.verdictParts ?? [];
	const headline = parts.length > 0 ? ts(parts[0]) : text;
	// 挡住接受的那句后面跟着原话；其余情形后面是数目，和事实条重复，不另写
	const said = [...card.criteria.map((c) => c.text), ...card.evidence.map((e) => e.title), ...(card.verifier?.findings ?? []).map((f) => f.text)];
	const quoted = parts[1] !== undefined && (said.includes(parts[1]) || (card.constraints ?? []).some((c) => parts[1].startsWith(c.text)));
	const quote = quoted ? ts(parts[1]) : "";
	return h("div", { className: `verdict ${tone}` },
		h("p", { className: "verdict-answer" }, headline),
		quote && h("p", { className: "verdict-why" }, quote),
		h("ul", { className: "facts-strip", ariaLabel: tr`检查结果` }, cardFacts(card).map((f, i) => h("li", null,
			h("button", { type: "button", className: `fact fact-${f.tone}`, data: { key: `fact:${i}` }, on: { click: () => jump(ctx, card, f.block) } }, h("span", { className: "sr-only" }, MARK[f.tone], " "), f.text)))),
		headline !== text && tone !== "bad" && h("p", { className: "verdict-next" }, text),
		wrong(ctx, card, quote));
}

/** 几个 agent 各做了一份：摆在一起比。只列查到的事实，证据更足的在前，挑哪份由人定 */
function rivalsView(ctx, card) {
	if (!card.rivals) return null;
	const row = (r) => {
		const ready = r.state === "in_review" || r.state === "accepted";
		const bad = r.blockers > 0 || r.failed > 0 || r.verifier === "fail";
		const here = r.taskId === card.taskId;
		return h("li", { className: here ? "rival here" : "rival" },
			h("strong", null, executorName(ctx.me.agents ?? [], r.executor)),
			ready
				? h("span", { className: `fact fact-${bad ? "bad" : r.verifier === "pass" ? "ok" : "ask"}` }, tr`独立验证${label(VERIFIER_LABELS, r.verifier ?? "unavailable")}`)
				: h("span", { className: "hint" }, stateLabel(r.state)),
			h("span", { className: "rival-facts" }, ready && tr`标准 ${r.passed}/${r.total} 通过`, ready && r.risk && riskChip(r.risk), ready && h("span", null, tr`改 ${r.files} 个文件`), h("span", null, `${formatUsd(r.costUsd)} · ${formatDuration(r.activeMs)}`)),
			here ? h("span", { className: "hint" }, tr`正在看`) : button(ctx, tr`看这份`, () => ctx.go({ view: ready ? "review" : "task", id: r.taskId }), { key: `rival:${r.taskId}` }));
	};
	return h("section", { className: "rivals", ariaLabel: tr`各做的几份` },
		h("ul", null, card.rivals.map(row)),
		card.state === "in_review" && h("p", { className: "hint" }, tr`按证据排序。接受其中一份，其余的自动取消。`));
}

/** 打开「要求修改」并预填 */
function askChanges(ctx, card, words) {
	const key = `changes:${card.taskId}`;
	// 人已经写了的不覆盖
	if (!ctx.draft(key, "").trim()) ctx.setDraft(key, words);
	ctx.setDraft(`panel:${card.taskId}`, "changes");
	ctx.afterRender(() => document.querySelector("#view .panel textarea")?.focus());
	ctx.render();
}

const SHOWN = 3;
/** 错在哪直接写在第一屏；多半就是要打回的理由，一键带进修改要求 */
function wrong(ctx, card, said) {
	const list = stoppers(card);
	if (list.length === 0) return null;
	// 结论里引过原话的不再列，打回时照样带上
	const extra = list.filter((t) => !said || !t.endsWith(said));
	const sendBack = () => askChanges(ctx, card, list.length === 1 ? list[0] : list.map((t) => `- ${t}`).join("\n"));
	const disputed = card.criteria.filter((c) => refuted(card, c)).flatMap((c) => liveAgainst(card, c))[0];
	const dispute = () => {
		ctx.setOpen(`dismiss:${disputed.id}`, true);
		jump(ctx, card, "criteria");
		ctx.render();
	};
	return h("div", { className: "wrong" },
		extra.length > 0 && h("ul", { ariaLabel: tr`错在哪` }, extra.slice(0, SHOWN).map((t) => h("li", null, t))),
		h("div", { className: "row" },
			card.actions.includes("request_changes") && button(ctx, tr`用这些理由打回`, sendBack, { key: "send-back" }),
			card.state === "in_review" && disputed && button(ctx, tr`这条说错了`, dispute, { kind: "link", key: "dispute" }),
			extra.length > SHOWN && h("span", { className: "hint" }, tr`还有 ${extra.length - SHOWN} 条，见独立验证`)));
}

// ── 完成卡 ────────────────────────────────────────────

/** 画一个圈里打勾。页面会重绘，动画按验收时刻接着走，不从头再来 */
function checkMark() {
	const svg = (tag, attrs) => {
		const el = document.createElementNS("http://www.w3.org/2000/svg", tag);
		for (const [name, value] of Object.entries(attrs)) el.setAttribute(name, value);
		return el;
	};
	const mark = svg("svg", { class: "done-mark", viewBox: "0 0 64 64", "aria-hidden": "true" });
	mark.style.setProperty("--since", `${receipt.at - Date.now()}ms`);
	mark.append(svg("circle", { cx: 32, cy: 32, r: 29, pathLength: 1 }), svg("path", { d: "M19 33.5 28 42.5 46 23.5", pathLength: 1 }));
	return mark;
}

const counts = (additions, deletions) => h("span", { className: "counts" }, h("span", { className: "plus" }, `+${additions}`), " ", h("span", { className: "minus" }, `-${deletions}`));
const LISTED_FILES = 4;

function changedFiles(ctx, card) {
	const { parts, ready } = loadDiffs(ctx, card);
	if (parts.length === 0) return null;
	if (!ready) return lazyBlock(parts.find((p) => p.res.state !== "ok").res, () => null);
	// 几个子任务可能改到同一个文件：按仓库和路径合起来数
	const files = new Map();
	for (const f of parts.flatMap((p) => p.res.value.files)) {
		const key = JSON.stringify([f.repo, f.path]);
		const sum = files.get(key) ?? { path: f.path, additions: 0, deletions: 0 };
		sum.additions += f.additions;
		sum.deletions += f.deletions;
		files.set(key, sum);
	}
	const list = [...files.values()];
	const total = (field) => list.reduce((n, f) => n + f[field], 0);
	return h("div", { className: "done-row done-files" },
		h("dt", null, tr`改动文件`),
		h("dd", null,
			h("p", null, h("strong", null, tr`${list.length} 个文件`), counts(total("additions"), total("deletions"))),
			h("ul", null, list.slice(0, LISTED_FILES).map((f) => h("li", null, h("span", { className: "path" }, f.path), counts(f.additions, f.deletions)))),
			list.length > LISTED_FILES && h("p", { className: "hint" }, tr`还有 ${list.length - LISTED_FILES} 个文件`),
			parts.some((p) => p.res.value.truncated) && h("p", { className: "hint" }, tr`改动太大，只统计了读到的部分。`)));
}

function doneCard(ctx, card, task) {
	observer?.disconnect();
	// 比稿的其余几份随验收一起取消，收件箱可能还没来得及更新
	const gone = new Set([card.taskId, ...(card.rivals ?? []).map((r) => r.taskId)]);
	const failed = ctx.inbox.find((i) => i.taskId === card.taskId && i.delivery);
	const rest = ctx.inbox.filter((i) => !gone.has(i.taskId));
	const { next } = reviewQueue(rest, card.taskId, receipt.queueAt);
	const title = next && rest.find((i) => i.taskId === next && i.category === "review").title;
	const left = rest.filter((i) => i.category !== "notice").length + (failed ? 1 : 0);
	const passed = card.criteria.filter((c) => c.status === "pass").length;
	const count = (status) => card.criteria.filter((c) => c.status === status).length;
	const open = [
		count("needs_judgment") > 0 && tr`${count("needs_judgment")} 条由你判断`,
		count("fail") > 0 && tr`${count("fail")} 条没通过`,
		count("pending") > 0 && tr`${count("pending")} 条没验证`,
	].filter(Boolean);
	// 只认推送记录：验收后推送要一点时间，记上了页面会自己刷新出来
	const pushed = task.delivery ?? [];
	const go = (route) => {
		// 停在完成卡上的时间不算审阅时长
		ctx.attention.take();
		ctx.go(route);
	};
	const action = (text, route, { primary, key }) => button(ctx, [h("span", { className: "done-label" }, text), primary && h("kbd", { ariaHidden: "true" }, "Enter")], () => go(route), {
		kind: primary ? "primary" : "", key, title: text,
		// 在「接受」上按住回车，不能顺势跳到下一件
		// 属性式处理器返回 false 会连正常的回车一起取消，所以不能写成一个表达式
		onkeydown: (e) => {
			if (e.repeat) e.preventDefault();
		},
	});
	if (!receipt.focused) {
		receipt.focused = true;
		ctx.afterRender(() => document.querySelector("#view .done-card .btn.primary")?.focus({ preventScroll: true }));
	}
	return h("article", { className: "done-card" },
		checkMark(),
		h("p", { className: "done-state" }, tr`已验收`),
		h("h1", null, card.title),
		h("dl", null,
			changedFiles(ctx, card),
			card.criteria.length > 0 && h("div", { className: "done-row" },
				h("dt", null, tr`验收标准`),
				h("dd", null, h("p", null, h("strong", null, tr`${passed}/${card.criteria.length} 通过`), open.length > 0 && h("span", { className: "hint" }, open.join(" · "))))),
			pushed.length > 0 && h("div", { className: "done-row" },
				h("dt", null, tr`已推送分支`),
				h("dd", null, pushed.filter((d, i) => pushed.findIndex((x) => x.repo === d.repo && x.branch === d.branch) === i).map((d) => h("p", { className: "done-branch" },
					h("code", null, d.branch),
					pushed.some((x) => x.repo !== d.repo) && h("span", { className: "hint" }, d.repo),
					button(ctx, tr`复制`, () => copyText(ctx, d.branch), { key: `copy:${d.repo}`, ariaLabel: tr`复制分支名 ${d.branch}` })))))),
		failed && h("p", { className: "notice warn" }, ts(failed.ask)),
		!next && h("p", { className: "done-end" }, left === 0 ? tr`都处理完了` : tr`待审阅的都看完了，收件箱里还有 ${left} 件。`),
		h("div", { className: "done-actions" },
			next && action(tr`下一件：${title}`, { view: "review", id: next }, { primary: true, key: "done-next" }),
			action(tr`回收件箱`, { view: "inbox" }, { primary: !next, key: "done-inbox" })));
}

function queueNav(ctx, card) {
	const { total, at, prev, next } = reviewQueue(ctx.inbox, card.taskId);
	if (at < 0 || total < 2) return null;
	const step = (id, text, glyph) => h("button", { type: "button", className: "icon-btn", disabled: !id, ariaLabel: text, title: text, data: { key: `queue:${glyph}` }, on: { click: () => ctx.go({ view: "review", id }) } }, icon(glyph));
	return h("span", { className: "queue" }, step(prev, tr`上一件（k）`, "back"), h("span", { className: "hint" }, tr`待审阅 ${at + 1}/${total}`), step(next, tr`下一件（j）`, "forward"));
}

export const reviewView = {
	async load(ctx, route) {
		const [{ card, version }, { task }] = await Promise.all([ctx.api.get(taskPath(route.id, "card")), ctx.api.get(taskPath(route.id))]);
		const children = card.batch ? (await ctx.api.get(`/tasks?parent=${encodeURIComponent(route.id)}`)).tasks : [];
		// 上一轮只在事件里。读不到不该连卡也打不开
		const last = card.state === "in_review" ? await ctx.api.get(taskPath(route.id, "events")).then(({ events }) => lastReturn(events), () => undefined) : undefined;
		return { card, version, children, task, last };
	},
	snapshot: (data) => data && { ...data.card, version: data.version },
	describe: describeChanges,
	/** 后台刷新换掉了内容：变过的必看区块收起重看，接受按钮短暂停用 */
	changed(ctx, prev, next, own) {
		if (justAccepted(ctx)) return;
		// 打回的活交回来了：变化由「你上次打回的」来说，途中弹过的清单一并收掉
		const returned = Boolean(next.last) && (prev.card.state !== "in_review" || prev.last?.seq !== next.last.seq);
		if (returned && ctx.notice?.refreshed) ctx.setNotice(undefined);
		const changed = Object.keys(BLOCK_LABELS).filter((id) => blockSignature(prev.card, id) !== blockSignature(next.card, id));
		if (changed.length === 0) return;
		for (const id of changed) if (next.card.mustInspect.includes(id)) ctx.setOpen(blockKey(next.card, id), false);
		hold(ctx, 1500);
		if (!own && !returned && !ctx.notice) ctx.setNotice({ refreshed: true, tone: "warn", title: tr`内容刚刚更新了。`, changes: describeChanges(prev.card, next.card), foot: tr`请看过再决定。` });
	},
	render(ctx, { card, version, children, task, last }) {
		if (justAccepted(ctx)) return doneCard(ctx, card, task);
		const me = ctx.me.actor;
		const mayAct = task.ownership.delegator === me || task.ownership.reviewers.includes(me) || Boolean(ctx.project(task.project)?.isOwner);
		// 撤回的评论不再带进修改要求，之前勾选过的记录一并丢掉
		ctx.clearDraft(...card.comments.filter((c) => c.status === "withdrawn").map((c) => `changes:${card.taskId}:c:${c.id}`));
		const comment = (textKey, causeKey, anchor, after) => {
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
		const addComment = card.state === "in_review" ? comment : undefined;
		ctx.afterRender(() => watchBlocks(ctx, card));
		return h("article", { className: "review" },
			h("div", { className: "review-head" },
				heading(ctx, task.project, card.title),
				riskChip(card.risk),
				queueNav(ctx, card),
				button(ctx, tr`看过程`, () => ctx.go({ view: "task", id: card.taskId }), { kind: "link" })),
			verdictHero(ctx, card),
			rivalsView(ctx, card),
			card.state === "in_review" && deepReview(card) && h("p", { className: "notice phone-only" }, tr`这件要细看，建议到电脑上审。`, " ", button(ctx, tr`复制链接`, () => copyText(ctx, location.href), { kind: "link" })),
			card.sampled && h("p", { className: "notice warn" }, tr`抽中复核：这个任务本可自动验收，请仔细审阅后再决定。`),
			card.paceWarning && h("p", { className: "notice warn" }, ts(card.paceWarning)),
			h("div", { className: "review-grid" },
				h("div", { className: "col col-risk" }, riskBlock(ctx, card), unverifiedBlock(ctx, card), verifierBlock(ctx, card, version), notesBlock(ctx, card), card.stepReview && stepsBlock(ctx, card)),
				h("div", { className: "col col-main" }, returnedCard(ctx, card, last), criteriaBlock(ctx, card, version), changesBlock(ctx, card, children, addComment), commentsSection(ctx, card, addComment, mayAct)),
				h("div", { className: "col col-try" }, liveView(ctx, card), reproView(ctx, card))),
			actionBar(ctx, card, version, task));
	},
};
