/** 界面的纯逻辑：标签、格式化、审阅门槛、确认请求、事件时间线。无 DOM，node --test 直接测。 */
import { currentLang, labels, tr, ts } from "./i18n.js";

const pick = (table, key) => (Object.hasOwn(table, key) ? table[key] : String(key ?? ""));

export const STATE_LABELS = labels({
	draft: "草稿", clarifying: "待确认契约", ready: "排队中", running: "执行中", waiting: "等待中",
	verifying: "自检中", in_review: "待审阅", changes_requested: "返工中", accepted: "已验收",
	failed: "失败", cancelled: "已取消",
});
export const CATEGORY_LABELS = labels({ decision: "待决策", review: "待审阅", exception: "例外", notice: "通知" });
export const CRITERION_LABELS = labels({ pass: "通过", fail: "未通过", needs_judgment: "需人判断", pending: "未检查" });
export const LAYER_LABELS = labels({ working: "工作记忆", task: "任务记忆", project: "项目记忆", user: "个人记忆", org: "组织记忆", procedural: "做法" });
export const MEMORY_STATUS_LABELS = labels({ proposed: "待确认", active: "生效", stale: "已过期", rejected: "已否决" });
export const SOURCE_LABELS = labels({ human_stated: "人说的", agent_inferred: "Agent 推断", document: "文档", external: "外部资料" });
export const EXCLUSION_LABELS = labels({ permission: "无权限", budget: "超出预算", relevance: "不相关", stale: "已过期", user_removed: "被剔除" });
export const CAUSE_LABELS = labels({ context_missing: "缺上下文", context_wrong: "上下文有误", execution: "做错了", contract: "契约没写清", taste: "风格偏好" });
export const AUTONOMY_LABELS = labels({ L0: "L0 只给建议", L1: "L1 先批计划", L2: "L2 先批计划", L3: "L3 完成后审", L4: "L4 抽检即可" });
export const EFFECT_LABELS = labels({ repo_write: "改代码", branch_push: "推分支", prod_deploy: "生产发布", data_delete: "删除数据", external_send: "对外发送", payment: "付款" });
export const VERIFIER_LABELS = labels({ pass: "通过", fail: "未通过", mixed: "有异议", unavailable: "不可用" });
export const BLOCK_LABELS = labels({ criteria: "验收标准", unverified: "未验证项", risk: "风险", notes: "Agent 自陈", changes: "变更", verifier: "独立验证" });

export const stateLabel = (s) => pick(STATE_LABELS, s);
export const categoryLabel = (s) => pick(CATEGORY_LABELS, s);
export const criterionLabel = (s) => pick(CRITERION_LABELS, s);
export const layerLabel = (s) => pick(LAYER_LABELS, s);
export const label = pick;

const RISK = labels({ R0: "R0 很低", R1: "R1 低", R2: "R2 中", R3: "R3 不可逆" });
/** tone 只取白名单值，可安全拼进类名 */
export function riskInfo(level) {
	return Object.hasOwn(RISK, level) ? { label: RISK[level], tone: level.toLowerCase() } : { label: String(level ?? tr`未评估`), tone: "unknown" };
}
export const toneOf = (value, allowed) => (allowed.includes(value) ? value : "unknown");

export function formatDuration(ms) {
	const min = Math.max(0, Math.floor(ms / 60_000));
	if (min < 1) return tr`不到 1 分钟`;
	if (min < 60) return tr`${min} 分钟`;
	if (min < 48 * 60) return tr`${Math.floor(min / 60)} 小时`;
	return tr`${Math.floor(min / 1440)} 天`;
}
const two = (n) => String(n).padStart(2, "0");
export function formatTime(ts) {
	const d = new Date(ts);
	if (Number.isNaN(d.getTime())) return tr`时间未知`;
	return tr`${d.getMonth() + 1}月${d.getDate()}日 ${two(d.getHours())}:${two(d.getMinutes())}`;
}
export function formatUsd(n) {
	const v = Number(n) || 0;
	return v > 0 && v < 0.01 ? "< $0.01" : `$${v.toFixed(2)}`;
}

export function formatMetric(item) {
	if (item.value === null || item.value === undefined) return item.pending ? tr`尚未校准` : tr`暂无数据`;
	const v = item.value;
	if (item.unit === "ratio") return `${(v * 100).toFixed(1)}%`;
	if (item.unit === "ms") return v < 1000 ? tr`${Math.round(v)} 毫秒` : v < 60_000 ? tr`${(v / 1000).toFixed(1)} 秒` : formatDuration(v);
	if (item.unit === "usd") return formatUsd(v);
	if (item.unit === "points_per_hour") return tr`${v > 0 && v < 1 ? Number(v.toPrecision(2)) : v.toFixed(1)} 点/小时`;
	return String(Math.round(v * 100) / 100);
}

/** 目标写不成一个数、或还没有数据时不判断 */
export function goalState(item) {
	if (!item.goal || item.value === null || item.value === undefined) return undefined;
	return (item.goal.op === ">=" ? item.value >= item.goal.value : item.value <= item.goal.value) ? "met" : "missed";
}

const SPANS = [1, 5, 10, 30, 60, 300, 600, 1800, 3600, 3 * 3600, 6 * 3600, 12 * 3600, 86_400, 2 * 86_400, 7 * 86_400, 14 * 86_400, 30 * 86_400, 90 * 86_400].map((s) => s * 1000);
/** 纵轴的上限取整到好读的数 */
export function niceMax(value, unit) {
	if (!(value > 0)) return 1;
	if (unit === "ms") return SPANS.find((s) => s >= value) ?? value;
	const base = 10 ** Math.floor(Math.log10(value));
	const nice = [1, 2, 5, 10].map((n) => n * base).find((n) => n >= value - 1e-9);
	return unit === "ratio" ? Math.min(Math.max(1, value), nice) : nice;
}

/** 指标的样本量一栏。「每小时点数」的分母是小时，直接显示会是一长串小数 */
export function formatSample(item) {
	if (item.unit === "ratio") return `${item.numerator}/${item.denominator}`;
	if (item.unit === "points_per_hour" && item.denominator > 0) return tr`${item.numerator} 点 / ${formatDuration(item.denominator * 3_600_000)}`;
	return String(Math.round(item.denominator));
}

/** 子任务和父任务一起验收，所以待审的子任务就算做完了 */
export const doneCount = (progress) => (progress.byState.accepted ?? 0) + (progress.byState.in_review ?? 0);
export const progressText = (progress) => tr`${doneCount(progress)}/${progress.total} 已完成${progress.blocked.length ? tr` · ${progress.blocked.length} 个在等处理` : ""}`;

/** 乱序保护：同一 key 只有最后一次发起的请求算数 */
export function createLatest() {
	const seq = new Map();
	return (key) => {
		const mine = (seq.get(key) ?? 0) + 1;
		seq.set(key, mine);
		return () => seq.get(key) === mine;
	};
}
/** 版本只进不退：旧版本的响应不得盖掉新版本 */
export const isStale = (current, next) => current !== undefined && next !== undefined && next < current;

export function decisionTiming(request, now) {
	const d = request.timeout.defaultOption;
	if (d === "keep_waiting") return tr`不会自动处理，一直等你。`;
	const name = ts(request.options[d]?.label) ?? tr`第 ${d + 1} 项`;
	const left = request.createdAt + request.timeout.afterMin * 60_000 - now;
	return left > 0 ? tr`${formatDuration(left)}内不回应，按「${name}」处理。` : tr`已超时，即将按「${name}」处理。`;
}

// ── 审阅 ──────────────────────────────────────────────

/** 区块内容的指纹。内容变了，之前的「已查看」作废 */
export function blockSignature(card, block) {
	const data = {
		criteria: [card.criteria, card.evidence, card.constraints ?? []],
		unverified: [card.unverified],
		risk: [card.risk, card.riskReasons, card.sensitiveSurfaces, card.irreversible],
		notes: [card.agentNotes],
		changes: [card.changeGroups, card.artifacts, card.batch ?? null],
		verifier: [card.verifier ?? null],
	}[block];
	return JSON.stringify(data ?? null);
}

export function createInspection() {
	const seen = new Map();
	const key = (card, block) => JSON.stringify([card.taskId, block]);
	return {
		record(card, block) {
			seen.set(key(card, block), blockSignature(card, block));
		},
		has: (card, block) => seen.get(key(card, block)) === blockSignature(card, block),
		list: (card) => Object.keys(BLOCK_LABELS).filter((b) => seen.get(key(card, b)) === blockSignature(card, b)),
	};
}

export const missingBlocks = (card, inspected) => card.mustInspect.filter((b) => !inspected.includes(b));

/** 只有全部通过、没有未验证项、验证器通过、低风险时结论才允许用通过色 */
export function verdictView(card) {
	const clean = card.criteria.length > 0 && card.criteria.every((c) => c.status === "pass")
		&& card.unverified.length === 0 && card.verifier?.conclusion === "pass"
		&& !card.verifier.findings.some((f) => f.severity === "blocker") && (card.risk === "R0" || card.risk === "R1");
	let text = (card.verdictParts ?? [card.verdictLine]).map((s) => ts(String(s)).replace(/[。.]$/, "")).join(tr`。`);
	if (card.unverified.length > 0 && !String(card.verdictLine).includes("未验证")) text += tr`，${card.unverified.length} 项未验证`;
	return { text, tone: clean ? "ok" : "plain" };
}

export function acceptState(card, inspected, actor) {
	const required = card.confirmations.required;
	const done = card.confirmations.by.length;
	const missing = missingBlocks(card, inspected);
	return {
		offered: card.actions.includes("accept"),
		missing,
		/** 2 = 下一次点击就是不可撤销的那一次 */
		step: required > 1 && done >= 1 ? 2 : 1,
		required,
		confirmedByMe: card.confirmations.by.includes(actor),
		ready: card.actions.includes("accept") && missing.length === 0,
	};
}

/** 批量接受只收「没有必看区块且不是 R3」的；其余要逐个看 */
export function batchEligibility(card) {
	if (card.risk === "R3") return tr`R3 只能单独审阅`;
	if (card.sampled) return tr`抽中复核，要单独审阅`;
	if (!card.actions.includes("accept")) return tr`当前状态不能接受`;
	if (card.mustInspect.length > 0) return tr`要先查看${card.mustInspect.map((b) => pick(BLOCK_LABELS, b)).join(tr`、`)}`;
	return "";
}

/** 409 之后告诉人什么变了 */
export function describeChanges(before, after) {
	if (!before || !after) return [];
	const out = [];
	const same = (a, b) => JSON.stringify(a ?? null) === JSON.stringify(b ?? null);
	if (before.state !== after.state) out.push(tr`状态从「${stateLabel(before.state)}」变为「${stateLabel(after.state)}」`);
	if (!same(before.risk, after.risk)) out.push(tr`风险评估有变化`);
	const criteria = (x) => x.criteria ?? x.draft?.contract.criteria ?? x.contract?.criteria;
	if (!same(criteria(before), criteria(after))) out.push(tr`验收标准有变化`);
	if (!same(before.unverified, after.unverified)) out.push(tr`未验证项有变化`);
	if (!same(before.changeGroups, after.changeGroups) || !same(before.artifacts, after.artifacts)) out.push(tr`改动内容有变化`);
	const added = (after.comments?.length ?? 0) - (before.comments?.length ?? 0);
	if (added > 0) out.push(tr`新增 ${added} 条评论`);
	const withdrawn = (x) => (x.comments ?? []).filter((c) => c.status === "withdrawn").length;
	if (withdrawn(after) > withdrawn(before)) out.push(tr`有评论被撤回`);
	if (!same(before.confirmations, after.confirmations)) out.push(tr`确认记录有变化`);
	if (out.length === 0) out.push(tr`任务有更新，请核对后重试`);
	return out;
}

// ── 执行 agent ────────────────────────────────────────

/** 下拉框的选项；值是「agent」或「agent/模型」 */
export function agentOptions(agents) {
	return agents.flatMap((a) => [
		[a.id, a.model ? tr`${a.name}（${a.model}）` : a.name],
		...(a.models ?? []).filter((m) => m !== a.model).map((m) => [`${a.id}/${m}`, tr`${a.name}（${m}）`]),
	]);
}

export function parseExecutor(value) {
	const at = value.indexOf("/");
	return at < 0 ? { agent: value } : { agent: value.slice(0, at), model: value.slice(at + 1) };
}

export const executorValue = (choice) => (choice ? [choice.agent, choice.model].filter(Boolean).join("/") : "");

/** 还能再找谁各做一份：去掉已经选来做的那个。拆开的、从外面来的、人自己做的都不行（服务端同样拦） */
export function rivalOptions(agents, task, form) {
	if (task.origin || form.subtasks.length > 0 || form.autonomy === "L0") return [];
	const first = form.executor || agents.find((a) => a.default)?.id;
	return agentOptions(agents).filter(([value]) => value !== first);
}

/** 归属里的执行者 → 给人看的名字 */
export function executorName(agents, executor) {
	const { agent, model } = parseExecutor(executor.replace(/^agent:/, ""));
	const known = agents.find((a) => a.id === agent);
	return known ? (model ? tr`${known.name}（${model}）` : known.name) : executor.replace(/^agent:/, "");
}

// ── 契约确认 ──────────────────────────────────────────

/** 编辑器的初始值；每条判据带一个只在前端用的 key */
/** 系统起草的标准按当前语言显示；没改过就不提交，存着的仍是原文 */
export function contractForm(task) {
	const draft = task.draft;
	const c = draft.contract;
	return {
		criteria: c.criteria.map((x) => ({ key: x.id, id: x.id, text: ts(x.text), check: x.check, repo: x.repo, command: x.command })),
		constraints: c.constraints.map(ts).join("\n"),
		budget: { timeMin: String(c.budget.timeMin), costUsd: String(c.budget.costUsd), interrupts: String(c.budget.interrupts) },
		autonomy: c.autonomy,
		executor: "",
		rivals: [],
		size: "",
		subtasks: draft.subtasks.map((s) => ({ ...s, executor: executorValue(s.executor) })),
		dropped: [],
		added: 0,
	};
}

/** 「不做」一个子任务。它的仓库没别的子任务用了，那个仓库的机器检查一起去掉（否则确认后没人能让它通过） */
export function dropSubtask(form, subtask) {
	// 自己加的，去掉就是没加过；排在它后面的改成接它前面的
	if (subtask.mine) {
		form.subtasks.splice(form.subtasks.indexOf(subtask), 1);
		for (const s of form.subtasks) if (s.dependsOn.includes(subtask.key)) s.dependsOn = [...new Set(s.dependsOn.flatMap((k) => (k === subtask.key ? subtask.dependsOn : [k])))];
		return;
	}
	const entry = { subtask, at: form.subtasks.indexOf(subtask), criteria: [] };
	form.subtasks.splice(entry.at, 1);
	if (!form.subtasks.some((s) => s.repo === subtask.repo)) {
		for (let i = form.criteria.length - 1; i >= 0; i--) {
			const c = form.criteria[i];
			if (c.check === "machine" && c.repo === subtask.repo) entry.criteria.unshift({ item: form.criteria.splice(i, 1)[0], at: i });
		}
	}
	form.dropped.push(entry);
}

export function restoreSubtask(form, entry) {
	form.dropped.splice(form.dropped.indexOf(entry), 1);
	form.subtasks.splice(entry.at, 0, entry.subtask);
	// 同一仓库的检查可能记在另一条「不做」上，仓库重新用上了就都放回来
	for (const holder of [entry, ...form.dropped.filter((d) => d.subtask.repo === entry.subtask.repo)]) {
		for (const { item, at } of holder.criteria.splice(0)) form.criteria.splice(at, 0, item);
	}
}

const writable = (draft) => (draft.scope?.resources ?? []).filter((r) => r.kind === "repo" && r.access === "write").map((r) => r.id);

/** 拆了子任务之后，没有任何子任务会去改的仓库 */
export function droppedRepos(draft, form) {
	const kept = new Set(form.subtasks.map((s) => s.repo));
	const all = [...draft.subtasks.map((s) => s.repo), ...(form.subtasks.length > 0 ? writable(draft) : [])];
	return new Set(all.filter((repo) => !kept.has(repo)));
}

/** 加一步，默认接着最后一步做 */
export function addSubtask(form, draft, step = {}) {
	const taken = new Set([...form.subtasks, ...form.dropped.map((d) => d.subtask)].map((s) => s.key));
	let n = taken.size + 1;
	while (taken.has(`s${n}`)) n++;
	const last = form.subtasks.at(-1);
	form.subtasks.push({ key: `s${n}`, goal: "", repo: last?.repo ?? writable(draft)[0], criteriaIds: [], dependsOn: last ? [last.key] : [], executor: "", mine: true, ...step });
}

/** 本来没拆的，拆开：一个仓库就分两步接着做，几个仓库就各做各的 */
export function splitTask(form, draft) {
	const repos = writable(draft);
	if (repos.length < 2) for (let i = 0; i < 2; i++) addSubtask(form, draft);
	else for (const repo of repos) addSubtask(form, draft, { repo, dependsOn: [] });
	// 拆开之后不能再比稿
	form.rivals = [];
}

/** 「排在谁后面」的选项。会绕成圈的不列 */
export function orderOptions(form, subtask) {
	const waits = (s, key, seen = new Set()) => s.dependsOn.some((k) => {
		if (k === key) return true;
		const next = !seen.has(k) && form.subtasks.find((x) => x.key === k);
		seen.add(k);
		return !!next && waits(next, key, seen);
	});
	const nth = (key) => form.subtasks.findIndex((s) => s.key === key) + 1;
	const live = subtask.dependsOn.filter((k) => nth(k) > 0);
	const text = (s) => (s.repo === subtask.repo ? tr`接着第 ${nth(s.key)} 步的代码做` : tr`等第 ${nth(s.key)} 步做完`);
	return [
		["", tr`不用等`],
		...(live.length > 1 ? [[live.join("\n"), tr`等第 ${live.map(nth).join(tr`、`)} 步都做完`]] : []),
		...form.subtasks.filter((s) => s !== subtask && !waits(s, subtask.key)).map((s) => [s.key, text(s)]),
	];
}

const lines = (s) => s.split("\n").map((x) => x.trim()).filter(Boolean);
const differs = (a, b) => JSON.stringify(a) !== JSON.stringify(b);

/** 人有没有动过表单（加了又删掉不算） */
export const contractEdited = (base, form) => differs({ ...form, added: 0 }, { ...base, added: 0 });

/**
 * 「保留我的修改」：只把人改过的部分套到新草案上，没改的跟新草案走。
 * 判据 id（c1…）和子任务 key 跨草案复用，一律按内容认；原条目在新草案里已经变了的，
 * 人改过的判据文字留作「人判断」，不能悄悄配上新草案的命令。
 */
export function rebaseContract(base, mine, task) {
	const next = contractForm(task);
	const content = (c) => JSON.stringify([c.text, c.check, c.repo, c.command]);
	const keep = (c) => next.criteria.push({ ...c, key: `kept-${++next.added}` });
	for (const old of base.criteria) {
		const edited = mine.criteria.find((c) => c.key === old.key);
		if (edited && content(edited) === content(old)) continue;
		const at = next.criteria.findIndex((c) => content(c) === content(old));
		if (!edited) {
			// 连同子任务一起去掉的判据由下面的 dropSubtask 处理
			if (at >= 0 && !mine.dropped.some((d) => d.criteria.some((x) => x.item.key === old.key))) next.criteria.splice(at, 1);
		} else if (at >= 0) next.criteria[at] = { ...next.criteria[at], text: edited.text };
		else keep({ text: edited.text, check: "human", ...(edited.repo ? { repo: edited.repo } : {}) });
	}
	for (const c of mine.criteria) if (!c.id && !base.criteria.some((b) => b.key === c.key)) keep(c);

	const before = lines(base.constraints);
	const after = lines(mine.constraints);
	if (differs(before, after)) {
		const fresh = lines(next.constraints);
		next.constraints = [
			...fresh.filter((x) => !before.includes(x) || after.includes(x)),
			...after.filter((x) => !before.includes(x) && !fresh.includes(x)),
		].join("\n");
	}
	for (const name of Object.keys(next.budget)) if (mine.budget[name] !== base.budget[name]) next.budget[name] = mine.budget[name];
	for (const name of ["autonomy", "executor", "size"]) if (mine[name] !== base[name]) next[name] = mine[name];
	next.rivals = mine.rivals;

	const counterpart = (key) => {
		const old = base.subtasks.find((s) => s.key === key);
		return old && next.subtasks.find((s) => s.goal === old.goal && s.repo === old.repo);
	};
	const edits = mine.subtasks.map((s) => [counterpart(s.key), s.goal, base.subtasks.find((b) => b.key === s.key)?.goal]);
	const drops = mine.dropped.map((d) => counterpart(d.subtask.key));
	for (const s of mine.subtasks) {
		const old = base.subtasks.find((b) => b.key === s.key);
		const target = counterpart(s.key);
		if (target && s.executor !== old.executor) target.executor = s.executor;
	}
	for (const [target, goal, old] of edits) if (target && goal !== old) target.goal = goal;
	for (const target of drops) if (target) dropSubtask(next, target);
	const keys = new Map(mine.subtasks.map((s) => [s.key, counterpart(s.key)?.key]));
	for (const s of mine.subtasks) {
		if (!s.mine) continue;
		addSubtask(next, task.draft, { goal: s.goal, repo: s.repo, executor: s.executor, dependsOn: s.dependsOn.map((k) => keys.get(k)).filter(Boolean) });
		keys.set(s.key, next.subtasks.at(-1).key);
	}
	for (const s of mine.subtasks) {
		const old = base.subtasks.find((b) => b.key === s.key);
		const target = old && next.subtasks.find((x) => x.key === keys.get(s.key));
		if (target && differs(s.dependsOn, old.dependsOn)) target.dependsOn = s.dependsOn.map((k) => keys.get(k)).filter(Boolean);
	}
	return next;
}

/** 缺省 = 原样确认，所以只发改过的部分 */
export function confirmRequest(task, form, tookMs) {
	const base = contractForm(task);
	// draftHash：服务端据此确认人看的就是现在这一版草案
	const request = { expectedVersion: task.version, tookMs, ...(task.draftHash ? { draftHash: task.draftHash } : {}) };
	const wire = (list) => list.map((c) => ({
		...(c.id ? { id: c.id } : {}), text: c.text.trim(), check: c.check,
		...(c.checkId ? { checkId: c.checkId } : {}), ...(c.repo ? { repo: c.repo } : {}),
	}));
	if (differs(wire(form.criteria), wire(base.criteria))) request.criteria = wire(form.criteria);
	if (differs(lines(form.constraints), lines(base.constraints))) request.constraints = lines(form.constraints);
	const budget = { timeMin: Number(form.budget.timeMin), costUsd: Number(form.budget.costUsd), interrupts: Number(form.budget.interrupts) };
	if (differs(budget, task.draft.contract.budget)) request.budget = budget;
	if (form.autonomy !== base.autonomy) request.autonomy = form.autonomy;
	if (form.executor) request.executor = parseExecutor(form.executor);
	if (form.rivals.length > 0) request.rivals = form.rivals.map(parseExecutor);
	if (form.size) request.size = form.size;
	const kept = new Set(form.criteria.map((c) => c.id).filter(Boolean));
	const keys = new Set(form.subtasks.map((s) => s.key));
	// 去掉的那个，排在它后面的改成接它前面的：不然会从没有前面代码的地方起步
	const through = (k) => (keys.has(k) ? [k] : form.dropped.find((d) => d.subtask.key === k)?.subtask.dependsOn.flatMap(through) ?? []);
	const plan = (s) => ({
		key: s.key, goal: s.goal.trim(), repo: s.repo, criteriaIds: s.criteriaIds.filter((id) => kept.has(id)), dependsOn: [...new Set(s.dependsOn.flatMap(through))],
		...(s.executor ? { executor: parseExecutor(s.executor) } : {}),
	});
	const subtasks = form.subtasks.map(plan);
	const drafted = base.subtasks.map((s) => ({ key: s.key, goal: s.goal, repo: s.repo, criteriaIds: s.criteriaIds, dependsOn: s.dependsOn, ...(s.executor ? { executor: parseExecutor(s.executor) } : {}) }));
	if (differs(subtasks, drafted)) request.subtasks = subtasks;
	return request;
}

export function contractProblem(task, form) {
	if (form.criteria.length === 0) return tr`至少要有一条验收标准`;
	if (form.criteria.some((c) => !c.text.trim())) return tr`有验收标准是空的`;
	const b = form.budget;
	if ([b.timeMin, b.costUsd, b.interrupts].some((v) => v === "" || !Number.isFinite(Number(v)) || Number(v) < 0)) return tr`预算要填非负数字`;
	if (task.kind === "requirement" && !form.size) return tr`请先选定需求规模`;
	if (task.draft.subtasks.length > 0 && form.subtasks.length === 0) return tr`子任务全部去掉了：至少保留一个，或者取消任务`;
	if (form.subtasks.some((s) => !s.goal.trim())) return tr`有子任务没写目标`;
	if (task.draft.subtasks.length === 0 && form.subtasks.length === 1) return tr`只有一个子任务就不用拆，再加一个或去掉它`;
	return "";
}

// ── 事件时间线 ────────────────────────────────────────

const RUN_REASON = labels({ first: "首次运行", changes: "按意见返工", self_check_failed: "自检未过，重试", checks_weak: "检查有漏洞，补上测试", context_corrected: "上下文已纠正，重跑", upstream_changed: "前一个子任务变了，换到新成果上重做", recovered: "故障后恢复", resumed: "继续执行" });
const EVENTS = {
	"task.created": (b) => tr`创建任务：${b.title}`,
	"contract.drafted": () => tr`起草了契约`,
	"contract.confirmed": (b) => (b.auto ? tr`按 ${b.auto.setBy} 的设置自动确认契约（来源 ${b.auto.source}），${b.contract.criteria.length} 条验收标准` : tr`确认契约，${b.contract.criteria.length} 条验收标准`),
	"run.started": (b) => tr`开始运行（${pick(RUN_REASON, b.reason)}）`,
	"plan.updated": (b) => tr`更新计划，共 ${b.plan.length} 步`,
	"checkpoint.saved": (b) => tr`保存进度：${b.checkpoint.summary}`,
	"decision.recorded": (b) => tr`记录取舍：${b.decision.question} → ${b.decision.choice}`,
	"decision.requested": (b) => tr`请求决定：${b.request.question}`,
	"decision.resolved": (b) => (b.status === "expired" ? tr`决定超时，按默认项处理` : b.status === "withdrawn" ? tr`决定请求已撤回` : tr`已决定：第 ${b.option + 1} 项${b.note ? tr`（${b.note}）` : ""}`),
	"waiting.entered": (b) => tr`进入等待：${b.on.reason}`,
	"waiting.left": (b) => tr`结束等待：${b.reason}`,
	"usage.recorded": (b) => tr`记录用量 ${formatUsd(b.usage.costUsd)}`,
	"budget.extended": (b) => tr`追加预算至 ${formatUsd(b.budget.costUsd)} / ${b.budget.timeMin} 分钟`,
	"artifact.attached": (b) => tr`产出：${b.artifact.title}`,
	"evidence.attached": (b) => tr`证据：${b.evidence.title}${b.evidence.ok === false ? tr`（失败）` : ""}`,
	"work.submitted": () => tr`提交结果`,
	"criteria.evaluated": (b) => tr`检查验收标准：${b.results.filter((r) => r.status === "pass").length}/${b.results.length} 通过`,
	"verifier.reported": (b) => tr`独立验证${pick(VERIFIER_LABELS, b.report.conclusion)}`,
	"risk.assessed": (b) => tr`风险评估为 ${riskInfo(b.risk.level).label}`,
	"self_check.failed": (b) => tr`自检未通过：${b.reason}`,
	"review.ready": () => tr`进入审阅`,
	"comment.added": (b) => tr`评论：${b.comment.text}`,
	"comment.withdrawn": () => tr`撤回了一条评论`,
	"changes.requested": (b) => tr`要求修改：${b.summary}`,
	// 摘要里带着记忆 id，时间线上只说发生了什么
	"rerun.requested": (b) => (b.utteranceId ? tr`撤销了归错的话，退回重做` : tr`记忆已纠正，自动重跑`),
	"upstream.changed": (b) => tr`前一个子任务「${b.title}」变了，换到它的新成果上重做`,
	"review.confirmed": (b) => tr`${b.by} 完成一次确认`,
	"task.accepted": (b) => (b.policyId ? tr`按自动验收策略验收` : tr`验收通过`),
	"task.taken_over": (b) => tr`${b.by} 接管`,
	"task.failed": (b) => tr`失败：${b.reason}`,
	"task.retried": (b) => tr`重试：${b.reason}`,
	"task.cancelled": (b) => tr`取消：${b.practiceOnly ? tr`练习里只会做示例任务` : b.reason === "rejected" ? tr`审阅时拒绝` : b.reason}`,
	"executor.changed": (b) => tr`改由 ${[b.executor.agent, b.executor.model].filter(Boolean).join("/")} 执行：${b.reason}`,
	"autonomy.changed": (b) => tr`自主等级改为 ${b.level}：${b.reason}`,
	"ownership.changed": (b) => tr`移交：${b.reason}`,
	"relation.added": (b) => (b.relation === "rival" ? tr`另一个 agent 按同一份契约也做一份` : tr`添加了关联任务`),
	"relation.removed": () => tr`移除了关联任务`,
	"utterance.attached": () => tr`归入一条新消息`,
	"utterance.detached": () => tr`移出一条消息`,
	"effect.intended": (b) => tr`准备执行：${b.effect.description}`,
	"effect.settled": (b) => (b.outcome === "done" ? tr`外部操作已完成` : b.outcome === "failed" ? tr`外部操作失败` : tr`外部操作未执行`),
	"delivery.recorded": (b) => tr`已交付到 ${b.delivery.repo} 的 ${b.delivery.branch}`,
	"attention.recorded": (b) => tr`查看了 ${formatDuration(b.ms)}`,
	"constraints.checked": (b) => tr`核对了 ${b.results.length} 条约束`,
	"finding.dismissed": (b) => tr`把一条验证意见标为误报：${b.reason}`,
	"defect.escaped": (b) => tr`验收后发现缺陷：${b.description}`,
	"origin.linked": (b) => tr`来自 ${b.origin.label}`,
	"origin.noted": (b) => tr`来源有变化：${b.text}`,
	"pull_request.updated": ({ pullRequest: p }) => (p.state === "merged" ? tr`PR #${p.number} 已合并` : p.state === "closed" ? tr`PR #${p.number} 已关闭，没有合并`
		: p.checks?.state === "failed" ? tr`PR #${p.number} 的检查没有通过` : p.checks?.state === "passed" ? tr`PR #${p.number} 的检查通过` : tr`PR #${p.number} 等待合并`),
	"release.proposed": (b) => tr`可以发布到「${b.label}」了`,
	"release.checked": (b) => (b.ok ? tr`发布前检查通过` : tr`发布前检查没有通过：${b.detail}`),
	"release.confirmed": () => tr`批准发布，完成一次确认`,
	"release.finished": (b) => (b.outcome === "released" ? tr`发布成功` : b.outcome === "failed" ? tr`发布失败：${b.detail}` : b.outcome === "unknown" ? tr`不确定有没有发布成功：${b.detail}` : tr`放弃发布：${b.detail}`),
	"release.recorded": (b) => tr`${b.repo} 已上线`,
	"dependency.resubmitted": (b) => tr`依赖的「${b.title}」已重新提交，现有结果基于旧版`,
};
const ACTOR = labels({ human: "", agent: "Agent", verifier: "验证器", system: "系统", policy: "策略" });

/** 事件里的说明多半是系统写的，换语言时一并翻译；枚举值和数字不受影响 */
const said = (v) => (currentLang() === "zh" ? v : typeof v === "string" ? ts(v) : Array.isArray(v) ? v.map(said)
	: v && typeof v === "object" ? Object.fromEntries(Object.entries(v).map(([k, x]) => [k, said(x)])) : v);

export function describeEvent(event) {
	const type = event.body?.type;
	let text;
	try {
		text = Object.hasOwn(EVENTS, type) ? EVENTS[type](said(event.body)) : String(type);
	} catch {
		text = String(type);
	}
	const who = event.actor.kind === "human" ? event.actor.id : pick(ACTOR, event.actor.kind);
	return { at: event.at, who, text };
}

/** 过程细节默认折叠：审决策，不审过程。出了问题的（证据失败、外部操作失败、验证没过）不折 */
const QUIET = labels({
	"run.started": ["运行", "次"], "plan.updated": ["更新计划", "次"], "checkpoint.saved": ["保存进度", "次"], "artifact.attached": ["产出", "项"],
	"evidence.attached": ["收集证据", "条"], "criteria.evaluated": ["检查标准", "次"], "verifier.reported": ["独立验证", "次"], "risk.assessed": ["评估风险", "次"],
	"effect.intended": ["外部操作", "次"], "effect.settled": ["", ""],
	"waiting.entered": ["", ""], "waiting.left": ["", ""], "utterance.attached": ["补充消息", "条"],
	"relation.added": ["关联任务", "个"], "pull_request.updated": ["PR 有更新", "次"],
});
/** 每次模型调用、每次看卡都会记一条；合计在「用量与预算」里，不进过程 */
const BOOKKEEPING = ["usage.recorded", "attention.recorded", "constraints.checked"];
const isQuiet = ({ body }) => Object.hasOwn(QUIET, body?.type)
	&& !(body.type === "evidence.attached" && body.evidence?.ok === false)
	&& !(body.type === "effect.settled" && body.outcome === "failed")
	&& !(body.type === "pull_request.updated" && (body.pullRequest?.state !== "open" || body.pullRequest?.checks?.state === "failed"))
	&& !(body.type === "verifier.reported" && body.report?.conclusion !== "pass");

function stepsLabel(events) {
	const counts = new Map();
	for (const { body } of events) {
		const [name, unit] = QUIET[body.type];
		if (name) counts.set(name, [(counts.get(name)?.[0] ?? 0) + 1, unit]);
	}
	const parts = [...counts].map(([name, [n, unit]]) => tr`${name} ${n} ${unit}`);
	return parts.length ? parts.join(tr`，`) : describeEvent(events.at(-1)).text;
}

/** 时间线（旧 → 新）：关键节点单列，连着的过程步骤折成一行 */
export function foldEvents(events) {
	const out = [];
	for (const event of events) {
		if (BOOKKEEPING.includes(event.body?.type)) continue;
		if (!isQuiet(event)) {
			out.push({ kind: "event", seq: event.seq, type: event.body?.type, human: event.actor.kind === "human", ...describeEvent(event) });
			continue;
		}
		const last = out.at(-1);
		if (last?.kind === "steps") last.events.push(event);
		else out.push({ kind: "steps", seq: event.seq, events: [event] });
	}
	for (const item of out) if (item.kind === "steps") item.label = stepsLabel(item.events);
	return out;
}

// ── 侧栏与搜索 ────────────────────────────────────────

/** 收件箱条目该打开哪一页 */
export const inboxRoute = (item) =>
	item.recall ? { view: "recall", id: item.recall }
	: item.category === "review" ? { view: "review", id: item.taskId }
		: item.id.startsWith("contract:") ? { view: "contract", id: item.taskId }
			: item.id.startsWith("route:") ? { view: "inbox" }
			: item.id.startsWith("template:") ? { view: "knowledge", id: "templates", task: item.project }
				: { view: "task", id: item.taskId };

const askLabel = (item) => (item.id.startsWith("contract:") ? tr`待确认` : item.category === "decision" ? tr`等你决定` : categoryLabel(item.category));
const SETTLED = ["accepted", "cancelled", "failed"];

/**
 * 侧栏三组。「需要你」完全跟收件箱走（内容和顺序都是服务端定的），通知不算；
 * 子任务并在父任务里，只有收件箱点名时才单独出现。
 */
export function sidebarGroups(tasks, items, project = "") {
	const byId = new Map(tasks.map((t) => [t.id, t]));
	const asked = new Map();
	// 「归到哪」挂在候选任务上只为过权限，不代表那个任务在等人
	for (const item of items) if (item.category !== "notice" && !item.id.startsWith("route:") && !asked.has(item.taskId)) asked.set(item.taskId, item);
	const mine = (x) => !project || x.project === project;
	const rest = tasks.filter((t) => !asked.has(t.id) && !t.parent && mine(t)).sort((a, b) => b.updatedAt - a.updatedAt);
	return {
		needs: [...asked.values()].filter(mine).map((item) => ({ id: item.taskId, title: byId.get(item.taskId)?.title ?? item.title, project: item.project, status: askLabel(item), route: inboxRoute(item) })),
		working: rest.filter((t) => !SETTLED.includes(t.state)).map((t) => ({
			id: t.id, title: t.title, project: t.project, status: stateLabel(t.state), moving: t.ball === "agent" || t.ball === "system", route: { view: "task", id: t.id },
		})),
		settled: rest.filter((t) => SETTLED.includes(t.state)).map((t) => ({
			id: t.id, title: t.title, project: t.project, status: stateLabel(t.state), at: t.updatedAt, route: { view: "task", id: t.id },
		})),
		/** 有事等人的项目：不受当前筛选影响 */
		waiting: new Set([...asked.values()].map((i) => i.project)),
	};
}

/** 列表里的时间：今天写钟点，昨天写昨天，再早写日期 */
export function formatWhen(ts, now) {
	const d = new Date(ts);
	const today = new Date(now);
	const days = Math.round((new Date(today.getFullYear(), today.getMonth(), today.getDate()) - new Date(d.getFullYear(), d.getMonth(), d.getDate())) / 86_400_000);
	if (days <= 0) return `${two(d.getHours())}:${two(d.getMinutes())}`;
	return days === 1 ? tr`昨天` : tr`${d.getMonth() + 1}月${d.getDate()}日`;
}

/** 空格分开的每个词都要出现；标题开头就命中的排前面，其余保持原顺序 */
export function searchEntries(query, entries) {
	const words = query.trim().toLowerCase().split(/\s+/).filter(Boolean);
	if (words.length === 0) return entries.filter((e) => !e.quiet);
	return entries
		.filter((e) => words.every((w) => `${e.title} ${e.hint ?? ""} ${e.keywords ?? ""}`.toLowerCase().includes(w)))
		.map((e, i) => [e, e.title.toLowerCase().startsWith(words[0]) ? 0 : 1, i])
		.sort((a, b) => a[1] - b[1] || a[2] - b[2])
		.map(([e]) => e);
}

// ── 注意力计时 ────────────────────────────────────────

/** 只在页面可见且聚焦时计时；超过 idleMs 没有操作就停 */
export function createAttention(now, idleMs = 60_000) {
	let total = 0;
	let since = now();
	let lastInput = since;
	let active = true;
	const settle = () => {
		const t = now();
		if (active) total += Math.max(0, Math.min(t, lastInput + idleMs) - since);
		since = t;
	};
	return {
		setActive(value) {
			settle();
			active = value;
			if (value) lastInput = since;
		},
		touch() {
			settle();
			lastInput = since;
		},
		take() {
			settle();
			const ms = Math.round(total);
			total = 0;
			return ms;
		},
	};
}
