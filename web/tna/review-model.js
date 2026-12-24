/** 审阅体验的纯逻辑：能不能接受、截图配对、留言处理得怎样、批量卡、复现步骤。无 DOM。 */
import { tr, ts } from "./i18n.js";
import { mergeIdentical } from "./diff.js";
import { batchEligibility, missingBlocks } from "./model.js";

const count = (list, test) => list.filter(test).length;

// ── 第一屏 ────────────────────────────────────────────

/** 页面与视口都对得上的前后两张算一对；没记页面的老证据按标题配 */
export function shotPairs(card) {
	const pairs = new Map();
	for (const e of card.evidence) {
		if (e.kind !== "screenshot" || !e.phase) continue;
		const at = e.shot ? [e.shot.path, e.shot.viewport.width, e.shot.viewport.height] : [e.title];
		const key = JSON.stringify([e.taskId ?? "", e.repo ?? "", ...at]);
		let pair = pairs.get(key);
		if (!pair) pairs.set(key, (pair = { key, path: e.shot?.path, title: e.shot?.path ?? ts(e.title), viewport: e.shot?.viewport, taskId: e.taskId, repo: e.repo }));
		pair[e.phase] = e;
		if (e.phase === "after" && e.shot?.diffRatio !== undefined) Object.assign(pair, { diffRatio: e.shot.diffRatio, changed: e.shot.changed });
	}
	// 变得多的排前面：先看最可能出事的
	return [...pairs.values()].sort((a, b) => (b.diffRatio ?? 1) - (a.diffRatio ?? 1));
}

export function formatRatio(ratio) {
	if (ratio === 0) return tr`无可见变化`;
	return ratio < 0.001 ? tr`变了不到 0.1%` : tr`变了 ${(ratio * 100).toFixed(ratio < 0.1 ? 1 : 0)}%`;
}

export const slower = (card) => card.evidence.filter((e) => e.kind === "perf" && e.ok === false);
export const counters = (card) => card.evidence.filter((e) => e.kind === "counter" && e.counter);
/** 改动里哪几行改坏了也没有检查发现：`路径:行号` → 改法 */
export const unguarded = (card, repo) => new Map(counters(card).filter((e) => repo === undefined || e.counter.repo === repo).flatMap((e) => e.counter.missed.map((m) => [`${m.path}:${m.line}`, m])));
/** 要求补测试时预填的话 */
export const testsWanted = (card) => [tr`这些地方改坏了也没有检查会发现，请补上测试：`, ...counters(card).flatMap(({ counter }) => [
	...(counter.old === "pass" ? counter.dropped : []).map((m) => m.kind === "file" ? tr`- ${m.path}：恢复被删掉的测试文件（原有 ${m.count} 条断言）`
		: m.kind === "skipped" ? tr`- ${m.path}：取消跳过「${m.from || m.to}」` : tr`- ${m.path}：恢复被删改的断言「${m.from}」`), ...counter.missed.map((m) => tr`- ${m.path}:${m.line}「${m.from}」`)])].join("\n").slice(0, 4000);
const blocked = (card) => card.verifier?.findings.some((f) => f.severity === "blocker" && !f.dismissed) ?? false;
const constraintsAt = (card, status) => count(card.constraints ?? [], (c) => c.status === status);

/** 第一屏的事实，坏的在前、要人判断的其次、通过的最后；tone 决定样子，三种一样醒目 */
export function cardFacts(card) {
	const out = [];
	const add = (tone, block, text) => out.push({ tone, block, text });
	const failed = count(card.criteria, (c) => c.status === "fail");
	const passed = count(card.criteria, (c) => c.status === "pass");
	const judge = card.criteria.length - failed - passed;
	const v = card.verifier?.conclusion ?? "unavailable";
	const pairs = shotPairs(card).filter((p) => p.diffRatio !== undefined);
	const perf = card.evidence.filter((e) => e.kind === "perf");
	const worse = slower(card).length;
	const proofs = counters(card).filter((e) => e.counter.skipped === undefined).map((e) => e.counter);
	const loose = proofs.reduce((n, c) => n + c.missed.length + (c.old === "pass" ? c.dropped.length : 0), 0);
	const tried = proofs.reduce((n, c) => n + c.tried, 0);
	if (card.irreversible.length > 0) add("bad", "risk", tr`含不可逆操作`);
	if (failed > 0) add("bad", "criteria", tr`${failed} 条标准没通过`);
	const broken = constraintsAt(card, "violated");
	const unsure = constraintsAt(card, "unknown");
	if (broken > 0) add("bad", "criteria", tr`越过 ${broken} 条约束`);
	if (unsure > 0) add("ask", "criteria", tr`${unsure} 条约束没能核对`);
	if (v === "fail" || blocked(card)) add("bad", "verifier", tr`独立验证没通过`);
	if (worse > 0) add("bad", "changes", tr`${worse} 项性能变差`);
	if (card.unverified.length > 0) add("ask", "unverified", tr`${card.unverified.length} 项未验证`);
	if (proofs.some((c) => c.old === "fail")) add("ask", "changes", tr`旧检查不认这次改动`);
	if (loose > 0) add("ask", "changes", tr`${loose} 处检查没看住`);
	if (judge > 0) add("ask", "criteria", tr`${judge} 条标准要你判断`);
	if (v === "mixed" && !blocked(card)) add("ask", "verifier", tr`独立验证有异议`);
	if (v === "unavailable") add("ask", "verifier", tr`没有独立验证`);
	const moved = count(pairs, (p) => p.diffRatio > 0);
	if (moved > 0) add("ask", "changes", tr`${moved} 个画面有变化`);
	if (passed > 0) add("ok", "criteria", failed + judge === 0 ? tr`${passed} 条标准全部通过` : tr`${passed} 条标准通过`);
	if (v === "pass" && !blocked(card)) add("ok", "verifier", tr`独立验证通过`);
	if (tried > 0 && loose === 0) add("ok", "changes", tr`改坏 ${tried} 处，检查全都发现了`);
	if (card.unverified.length === 0) add("ok", "unverified", tr`没有未验证项`);
	if (pairs.length > 0 && moved === 0) add("ok", "changes", tr`画面没有可见变化`);
	if (perf.length > 0 && worse === 0) add("ok", "changes", tr`性能没有变差`);
	return out;
}

/** 具体错在哪：没通过的标准，加上验证方指出的问题（有阻断的就只列阻断的）。说不清的不列，免得第一屏变成清单 */
export function stoppers(card) {
	const findings = (card.verifier?.findings ?? []).filter((f) => !f.dismissed);
	const blockers = findings.filter((f) => f.severity === "blocker");
	const said = blockers.length > 0 ? blockers : card.verifier?.conclusion === "fail" ? findings.filter((f) => f.severity === "warn") : [];
	return [...card.criteria.filter((c) => c.status === "fail").map((c) => tr`标准没通过：${ts(c.text)}`), ...said.map((f) => ts(f.text))];
}

/** 「能不能接受」用一句话回答。只说机器查到的事实和还差什么，不替人下结论 */
export function answer(card, inspected) {
	const facts = cardFacts(card);
	const bad = facts.filter((f) => f.tone === "bad" && f.block !== "risk");
	if (bad.length > 0) return { tone: "bad", text: tr`先别接受，有没通过的地方` };
	if (card.confirmations.required > 1 && card.confirmations.by.length > 0) return { tone: "plain", text: tr`再确认一次才算验收` };
	const missing = missingBlocks(card, inspected).length;
	if (missing > 0) return { tone: "plain", text: tr`看过 ${missing} 处再决定` };
	const clean = card.criteria.length > 0 && !facts.some((f) => f.tone !== "ok" && f.block !== "changes") && (card.risk === "R0" || card.risk === "R1");
	return clean ? { tone: "ok", text: tr`检查都通过了，可以接受` } : { tone: "plain", text: tr`该看的都看过了，由你决定` };
}

/** 手机上只承载决策和低风险审阅（PRD R-11） */
export const deepReview = (card) => card.risk === "R2" || card.risk === "R3" || card.mustInspect.length > 2;

// ── 队列 ──────────────────────────────────────────────

/** 待审阅的顺序跟收件箱走。当前这件可能已经离开队列（刚接受），那时停在原来的位置 */
export function reviewQueue(items, id, at = 0) {
	const ids = items.filter((i) => i.category === "review").map((i) => i.taskId);
	const here = ids.indexOf(id);
	const next = here >= 0 ? ids[here + 1] : ids[Math.min(at, ids.length - 1)];
	return { total: ids.length, at: here, prev: here > 0 ? ids[here - 1] : undefined, next: next === id ? undefined : next };
}

// ── 留言 ──────────────────────────────────────────────

export function anchorLabel(anchor) {
	if (!anchor) return "";
	const block = /^block:(\d+)$/.exec(anchor.selector ?? "")?.[1];
	const path = anchor.path ?? "";
	if (anchor.region) return tr`${path} 截图上框选的位置`;
	if (block !== undefined) return tr`${path} 第 ${Number(block) + 1} 段`;
	return anchor.line ? `${path}:${anchor.line}` : path;
}

/**
 * 返工后这条意见落实了没有。只看所指的原文还在不在，说不准的就说不准：
 * 原文没了也可能是删错了，所以只给线索，不替人判定。
 */
export function quoteFate(comment, { files, documents }) {
	const { anchor } = comment;
	if (!anchor?.quote || !anchor.path) return undefined;
	if (/^block:/.test(anchor.selector ?? "")) {
		const doc = documents?.find((d) => d.path === anchor.path);
		return doc ? (doc.text.includes(anchor.quote) ? "same" : "changed") : undefined;
	}
	const file = files?.find((f) => f.path === anchor.path);
	if (!file || file.binary) return undefined;
	const SIGN = { add: "+", del: "-", context: " " };
	const kept = file.hunks.some((x) => x.lines.some((l) => (SIGN[l.kind] + l.text).slice(0, 4000) === anchor.quote));
	return kept ? "same" : "changed";
}

// ── 复现 ──────────────────────────────────────────────

/** 验收前分支还没推出去，靠下载改动还原；验收后直接检出 */
export function reproSteps(repro, { accepted, patch }) {
	const steps = [];
	const add = (text, ...commands) => steps.push({ text, commands });
	if (accepted) add(tr`在 ${repro.repo} 仓库里检出交付的分支`, `git fetch origin ${repro.branch}`, "git switch --detach FETCH_HEAD");
	else {
		add(tr`在 ${repro.repo} 仓库里回到这次改动的起点`, `git switch --detach ${repro.base}`);
		add(tr`下载改动并打上`, `git apply ${patch}`);
	}
	if (repro.setup) add(tr`安装与准备`, repro.setup);
	if (repro.checks.length > 0) add(tr`跑验收标准里的检查`, ...repro.checks);
	if (repro.preview) add(tr`起预览，然后打开 ${repro.preview.urls.join(" ")}`, repro.preview.command);
	return steps;
}

export const shellQuote = (s) => (/^[\w@%+=:,./-]+$/.test(s) ? s : `'${s.replaceAll("'", "'\\''")}'`);

/** 各编辑器打开本机目录的地址；路径按段编码，不让它带进查询串 */
export function editorLinks(path) {
	const encoded = path.replaceAll("\\", "/").split("/").map(encodeURIComponent).join("/").replace(/^(?!\/)/, "/");
	return [
		["VS Code", `vscode://file${encoded}`], ["Cursor", `cursor://file${encoded}`], ["Zed", `zed://file${encoded}`],
		["JetBrains", `idea://open?file=${encodeURIComponent(path)}`],
	];
}

// ── 上一次打回 ────────────────────────────────────────

/**
 * 最近一次人打回时说了什么、当时哪些标准没过。按事件重放到打回那一刻：
 * 后来的提交会把判据清零，现在的卡上看不到上一轮。没有人打回过则返回 undefined。
 */
export function lastReturn(events) {
	const at = events.findLastIndex((e) => e.body.type === "changes.requested" && e.actor.kind === "human");
	if (at < 0) return undefined;
	const texts = new Map();
	const comments = new Map();
	const evidence = new Map();
	const results = new Map();
	const against = (r) => r.evidenceRefs.map((id) => evidence.get(id)).filter((e) => e && e.ok === false && !e.dismissed);
	for (const { body: b } of events.slice(0, at)) {
		if (b.type === "contract.confirmed") for (const c of b.contract.criteria) texts.set(c.id, c.text);
		else if (b.type === "comment.added") comments.set(b.comment.id, b.comment.text);
		else if (b.type === "evidence.attached") evidence.set(b.evidence.id, { ...b.evidence });
		else if (b.type === "work.submitted") results.clear();
		else if (b.type === "criteria.evaluated") for (const r of b.results) results.set(r.criterionId, { ...r });
		else if (b.type === "finding.dismissed" && evidence.has(b.evidenceId)) {
			evidence.get(b.evidenceId).dismissed = true;
			for (const r of results.values()) if (r.status === "fail" && r.evidenceRefs.includes(b.evidenceId) && against(r).length === 0) r.status = "needs_judgment";
		}
	}
	const { seq, actor, body } = events[at];
	const items = [...results.values()].filter((r) => r.status === "fail").map((r) => {
		const proof = against(r);
		return { id: r.criterionId, text: texts.get(r.criterionId), refuted: proof.length > 0 && proof.every((e) => e.kind === "verifier") };
	});
	return { seq, by: actor.id, summary: body.summary, comments: body.commentIds.map((id) => comments.get(id)).filter(Boolean), items };
}

// ── 批量卡 ────────────────────────────────────────────

/** 必看区块在单独审阅里都看过了，也算能进批量 */
export function batchBlocker(card, inspected) {
	return batchEligibility(missingBlocks(card, inspected).length === 0 ? { ...card, mustInspect: [] } : card);
}

/**
 * 共性只审一次：过半任务都有的同一份文件改动放在 common，做法不同的留在各自名下。
 * 各仓库目录名常常不同（sites/shop、sites/club），所以比的是改动内容，路径不同的都列出来。
 */
export function splitCommon(perTask) {
	const all = perTask.flatMap(({ taskId, files }) => mergeIdentical(files).map((f) => ({ ...f, taskId })));
	const byBody = new Map();
	for (const f of all) {
		if (f.binary) continue;
		const key = JSON.stringify([f.status, f.notes, f.hunks.map((x) => x.lines.map((l) => [l.kind, l.text]))]);
		if (!byBody.has(key)) byBody.set(key, []);
		byBody.get(key).push(f);
	}
	const most = perTask.length > 1 ? [...byBody.values()].filter((list) => new Set(list.map((f) => f.taskId)).size * 2 > perTask.length) : [];
	const shared = new Set(most.flat());
	return {
		common: most.map((list) => ({ ...list[0], paths: [...new Set(list.map((f) => f.path))], taskIds: [...new Set(list.map((f) => f.taskId))] })),
		rest: new Map(perTask.map(({ taskId }) => [taskId, all.filter((f) => f.taskId === taskId && !shared.has(f))])),
	};
}
