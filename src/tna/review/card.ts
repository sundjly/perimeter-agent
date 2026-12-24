/** 审阅卡、防橡皮图章的必看区块与批量合并（技术方案 §6.6、§7.3）。纯函数。 */
import { parseConstraint } from "../../../web/tna/constraints.js";
import { TnaError } from "../db.ts";
import type { CardChangeGroup, CardOrigin, CommonGroup, ConstraintResult, Criterion, EvidenceRef, ReviewAction, ReviewCard, RiskAssessment, Task, TaskState, VerifierReport } from "../types.ts";
import { aggregateRisk, ENGINE_VERSION, RISK_ORDER } from "./risk.ts";

export const BLOCKS = ["criteria", "unverified", "risk", "notes", "changes", "verifier"] as const;
export type BlockId = (typeof BLOCKS)[number];

export interface CardInput {
	task: Task;
	/** 需求级父任务的子任务 */
	children?: Task[];
	/** 节奏检测结果：审阅深度提一档 */
	reviewDepthBump?: 0 | 1;
	paceWarning?: string;
	requireTwoPeople?: boolean;
	/** 抽中人工复核 */
	sampled?: boolean;
}

const unassessed: RiskAssessment = {
	level: "R3", reasons: ["尚未完成风险评估"], sensitiveSurfaces: [], irreversible: [],
	unverified: ["尚未完成风险评估"], novelty: [], engineVersion: ENGINE_VERSION,
};

const STATUS_RANK: Record<Criterion["status"], number> = { pass: 0, pending: 1, needs_judgment: 2, fail: 3 };

/** 父判据以子任务的实际结果为准；父任务没有列出的子判据单独列出，避免失败项被藏起来 */
function mergeCriteria(task: Task, children: Task[]): Criterion[] {
	const own = task.contract?.criteria ?? [];
	const ids = new Set(own.map((c) => c.id));
	const merged = own.map((c) => {
		const results = children.flatMap((t) => t.contract?.criteria.filter((x) => x.id === c.id) ?? []);
		if (results.length === 0) return c;
		const seed: Criterion = c.status === "pending" ? results[0]! : c;
		const worst = results.reduce((w, x) => (STATUS_RANK[x.status] > STATUS_RANK[w.status] ? x : w), seed);
		return { ...c, status: worst.status, evidenceRefs: [...new Set([...c.evidenceRefs, ...results.flatMap((x) => x.evidenceRefs)])] };
	});
	const extra = children.flatMap((t) => (t.contract?.criteria ?? []).filter((c) => !ids.has(c.id)).map((c) => ({ ...c, id: `${t.id}:${c.id}` })));
	return [...merged, ...extra];
}

const CONCLUSION_RANK: Record<VerifierReport["conclusion"], number> = { pass: 0, mixed: 1, unavailable: 2, fail: 3 };

function mergeVerifier(task: Task, children: Task[]): VerifierReport | undefined {
	if (children.length === 0) return task.verifier;
	const reports: VerifierReport[] = children.map((c) => c.verifier ?? {
		id: `missing:${c.id}`, model: "", independentModel: false, conclusion: "unavailable", findings: [], at: c.updatedAt,
	});
	if (task.verifier) reports.push(task.verifier);
	const worst = reports.reduce((w, r) => (CONCLUSION_RANK[r.conclusion] > CONCLUSION_RANK[w.conclusion] ? r : w));
	return { ...worst, independentModel: reports.every((r) => r.independentModel), findings: reports.flatMap((r) => r.findings) };
}

/** 结论里已经由标准、约束与独立验证说清的话，不在风险与未验证项里再说一遍 */
const SAID_ELSEWHERE = /^(验收标准(未通过|需人判断|未执行)：|违反约束：|独立验证结论：|独立验证发现阻断问题$)/;

/** 几个任务的同一条约束合成一行，最坏的为准 */
function mergeConstraints(tasks: Task[]): ConstraintResult[] {
	const rank: Record<ConstraintResult["status"], number> = { advice: 0, met: 1, unknown: 2, violated: 3 };
	const out = new Map<string, ConstraintResult>();
	for (const t of tasks) {
		for (const text of t.contract?.constraints ?? []) if (!out.has(text)) out.set(text, { text, status: "advice" });
		for (const r of t.constraintResults ?? []) if (rank[r.status] > rank[out.get(r.text)?.status ?? "advice"]) out.set(r.text, r);
	}
	// 认得出该核对、却没有核对记录的（旧任务），说没核对，不混进「只是提示」
	return [...out.values()].map((c) => (c.status === "advice" && parseConstraint(c.text) && tasks.some((t) => t.submissions > 0) ? { ...c, status: "unknown" } : c));
}

/** 阻断意见全被人驳回时，剩下的只是异议 */
function overruled(verifier: VerifierReport | undefined): VerifierReport | undefined {
	const blockers = verifier?.findings.filter((f) => f.severity === "blocker") ?? [];
	return verifier?.conclusion === "fail" && blockers.length > 0 && blockers.every((f) => f.dismissed) ? { ...verifier, conclusion: "mixed" } : verifier;
}

interface VerdictInput {
	state: TaskState;
	criteria: Criterion[];
	constraints: ConstraintResult[];
	risk: RiskAssessment;
	unverified: string[];
	verifier: VerifierReport | undefined;
	evidence: EvidenceRef[];
	changes: string[];
}

/** 先说什么定了胜负（或改了什么），再说凭什么 */
function verdict({ state, criteria, constraints, risk, unverified, verifier, evidence, changes }: VerdictInput): string[] {
	const total = criteria.length;
	const passed = criteria.filter((c) => c.status === "pass").length;
	const failed = criteria.filter((c) => c.status === "fail").length;
	const judge = total - passed - failed;
	if (state === "accepted") return [total === 0 ? "已验收" : `已验收：验收标准 ${passed}/${total} 条由检查通过${total > passed ? `，${total - passed} 条由人判断` : ""}`];

	const refutes = (e: EvidenceRef) => e.kind === "verifier" && e.ok === false && !e.dismissed;
	const proofOf = (c: Criterion) => evidence.filter((e) => c.evidenceRefs.includes(e.id) && e.ok === false && !e.dismissed);
	const contradicted = criteria.findIndex((c) => c.status === "fail" && proofOf(c).length > 0 && proofOf(c).every(refutes));
	const unmet = criteria.findIndex((c) => c.status === "fail");
	const broken = constraints.find((c) => c.status === "violated");
	const blocker = verifier?.findings.find((f) => f.severity === "blocker" && !f.dismissed);
	const slower = evidence.filter((e) => e.kind === "perf" && e.ok === false).length;
	const dismissed = evidence.filter((e) => e.kind === "verifier" && e.dismissed).length;

	let lead: string[] = [];
	if (state === "failed") lead = ["任务执行失败"];
	else if (contradicted >= 0) lead = [`先别接受：第 ${contradicted + 1} 条验收标准被推翻`, proofOf(criteria[contradicted]!)[0]!.title];
	else if (unmet >= 0) lead = [`先别接受：第 ${unmet + 1} 条验收标准未通过`, criteria[unmet]!.text];
	else if (broken) lead = ["先别接受：改动越过了约束", `${broken.text}（${broken.detail ?? ""}）`];
	else if (blocker) lead = ["先别接受：独立验证发现阻断问题", blocker.text];
	else if (slower > 0) lead = [`先别接受：${slower} 项性能变差`];
	else if (verifier?.conclusion === "fail" && dismissed === 0) lead = ["先别接受：独立验证未通过"];

	const irreversible = risk.irreversible.length > 0;
	const clean = lead.length === 0 && total > 0 && passed === total && unverified.length === 0 && verifier?.conclusion === "pass"
		&& !constraints.some((c) => c.status === "unknown") && !irreversible && RISK_ORDER[risk.level] <= RISK_ORDER.R1;
	const named = [...changes.slice(0, 2), ...(changes.length > 2 ? ["…"] : [])].join("、");
	const change = changes.length === 0 || lead.length > 0 ? [] : [`改动：${named}`];
	if (clean) return [...change, `验收标准 ${passed}/${total} 条已证明，没有未检查的项`, ...(dismissed > 0 ? [`${dismissed} 条验证意见被标为误报`] : [])];

	const facts: string[] = [];
	if (total === 0) facts.push("没有验收标准，结果需要你判断");
	else if (lead.length === 0) facts.push(`验收标准 ${passed}/${total} 条已证明`);
	else if (passed > 0) facts.push(`${passed} 条已证明`);
	// 第一句点了名的那条不再计数
	const others = failed - (contradicted >= 0 || unmet >= 0 ? 1 : 0);
	if (others > 0) facts.push(`另有 ${others} 条未通过`);
	if (judge > 0) facts.push(`${judge} 条由你判断`);
	if (!verifier || verifier.conclusion === "unavailable") facts.push("独立验证不可用");
	else if (!blocker && lead.length === 0 && verifier.conclusion === "mixed") facts.push("独立验证有异议");
	if (dismissed > 0) facts.push(`${dismissed} 条验证意见被标为误报`);
	if (unverified.length > 0) facts.push(`${unverified.length} 项未验证`);
	if (irreversible) facts.push("包含不可逆操作，需要你确认");
	else if (risk.level === "R3") facts.push("风险无法排除，需要你确认");
	else if (risk.sensitiveSurfaces.length > 0) facts.push(`${risk.sensitiveSurfaces.length} 处需要你判断`);
	else if (risk.level === "R2" && lead.length === 0) facts.push("需要你判断");
	return [...lead, ...change, ...(facts.length ? [facts.join("，")] : [])];
}

const ACTIONS: Partial<Record<TaskState, ReviewAction[]>> = {
	in_review: ["accept", "request_changes", "take_over", "reject"],
	draft: ["reject"], failed: ["reject"], accepted: [], cancelled: [],
};

const writableRepo = (t: Task): string | undefined => {
	const repos = new Set((t.scope?.resources ?? []).filter((r) => r.access === "write" && r.kind !== "service").map((r) => (r.kind === "path" ? r.id.split(":")[0]! : r.id)));
	return repos.size === 1 ? [...repos][0] : undefined;
};

/** 任务当前这一版的产出；更早版本的 diff 与证据只留在事件里 */
function currentOutput(t: Task) {
	const diffs = new Map<string | undefined, Task["artifacts"][number]>();
	for (const a of t.artifacts) if (a.kind === "diff" && a.runId === t.submissionRunId) diffs.set(a.repo, a);
	const repo = [...diffs.keys()][0] ?? writableRepo(t);
	const origin: CardOrigin = { taskId: t.id, ...(repo === undefined ? {} : { repo }) };
	return {
		artifacts: [...diffs.values(), ...t.artifacts.filter((a) => a.kind !== "diff" && (a.kind !== "document" || a.runId === undefined || a.runId === t.submissionRunId))].map((a) => ({ ...origin, ...a, taskId: t.id })),
		evidence: t.evidence.filter((e) => e.runId === undefined || e.runId === t.submissionRunId).map((e) => ({ ...e, ...origin })),
		changeGroups: t.changeGroups.map((g): CardChangeGroup => ({ ...g, ...origin })),
	};
}

const PARTIAL = /^([^：]+)：([\s\S]*)$/;

/** 各子任务的风险原因合在一起看：同类的只列一次，同一处涉及的仓库并在一起 */
function mergeReasons(entries: { text: string; repo: string | undefined }[]): string[] {
	const heads = new Map<string, Map<string, Set<string>>>();
	for (const { text, repo } of entries) {
		const [, head = text, rest = ""] = PARTIAL.exec(text) ?? [];
		let items = heads.get(head);
		if (!items) heads.set(head, items = new Map());
		let repos = items.get(rest);
		if (!repos) items.set(rest, repos = new Set());
		if (repo) repos.add(repo);
	}
	const named = ([item, repos]: [string, Set<string>]) => (repos.size === 0 ? item : item ? `${item}（${[...repos].join("、")}）` : [...repos].join("、"));
	return [...heads].map(([head, items]) => {
		const parts = [...items].map(named).filter(Boolean);
		return parts.length ? `${head}：${parts.join("；")}` : head;
	});
}

export function buildCard(input: CardInput): ReviewCard {
	const { task } = input;
	const children = input.children ?? [];
	const all = [task, ...children];
	let risk = task.risk ?? unassessed;
	if (children.length > 0) {
		const agg = aggregateRisk(children.map((c) => c.risk ?? unassessed));
		// 父任务自身通常没有风险记录，由子任务决定
		risk = task.risk ? aggregateRisk([task.risk, agg]) : agg;
	}
	const criteria = mergeCriteria(task, children);
	const verifier = overruled(mergeVerifier(task, children));
	const constraints = mergeConstraints(all);
	const repoName = (c: Task) => writableRepo(c) ?? c.title;
	const fromChildren = new Set(children.flatMap((c) => (c.risk ?? unassessed).unverified));
	// 父任务风险若是由子任务聚合来的，同一项只按带仓库名的那条列出
	const own = task.risk?.unverified.filter((u) => !fromChildren.has(u)) ?? (children.length === 0 ? unassessed.unverified : []);
	const affected = new Map<string, Set<string>>();
	for (const c of children) {
		for (const u of (c.risk ?? unassessed).unverified) {
			let repos = affected.get(u);
			if (!repos) affected.set(u, repos = new Set());
			repos.add(repoName(c));
		}
	}
	const stale = all.flatMap((t) => (t.staleUpstream ?? []).map((title) =>
		`依赖的「${title}」已重新提交，${t === task ? "本结果" : `「${t.title}」的结果`}基于旧版`));
	const unchecked = [...new Set([...own, ...[...affected].map(([u, repos]) => `${u}（仓库：${[...repos].join("、")}）`), ...stale])];
	const unverified = unchecked.filter((u) => !SAID_ELSEWHERE.test(u));
	let riskReasons = risk.reasons;
	if (children.length > 0) {
		const childReasons = new Set(children.flatMap((c) => (c.risk ?? unassessed).reasons));
		riskReasons = mergeReasons([
			...(task.risk?.reasons.filter((r) => !childReasons.has(r)) ?? []).map((text) => ({ text, repo: undefined })),
			...children.flatMap((c) => (c.risk ?? unassessed).reasons.map((text) => ({ text, repo: repoName(c) }))),
		]);
	}
	riskReasons = riskReasons.filter((r) => !SAID_ELSEWHERE.test(r));
	// 子任务在前：父任务抄来的同一条证据以子任务的原件为准
	const outputs = [...children, task].map(currentOutput);
	const seen = new Set<string>();
	const evidence = outputs.flatMap((o) => o.evidence).filter((e) => !seen.has(e.id) && seen.add(e.id));
	const agentNotes = {
		tradeoffs: all.flatMap((t) => t.agentNotes.tradeoffs),
		rejectedOptions: all.flatMap((t) => t.agentNotes.rejectedOptions),
		uncertainties: all.flatMap((t) => t.agentNotes.uncertainties),
	};

	const must = new Set<BlockId>();
	const serious = RISK_ORDER[risk.level] >= RISK_ORDER.R2;
	if (unchecked.length > 0 || serious) {
		if (unverified.length > 0) must.add("unverified");
		if (serious && (riskReasons.length > 0 || risk.sensitiveSurfaces.length > 0 || risk.irreversible.length > 0)) must.add("risk");
		if (criteria.some((c) => c.status !== "pass")) must.add("criteria");
		// 意见全挂在标准上时，看标准就看到了
		const elsewhere = verifier?.conclusion === "fail" && verifier.findings.every((f) => f.severity === "info" || (f.criterionId !== undefined && f.evidenceId !== undefined));
		if (verifier?.conclusion !== "pass" && !elsewhere) must.add("verifier");
		if (agentNotes.uncertainties.length > 0) must.add("notes");
		if (risk.level === "R3") must.add("changes");
	}
	if (input.reviewDepthBump === 1) {
		must.add("criteria").add("changes");
		if (serious || unverified.length > 0) must.add("notes").add("verifier");
	}

	if (constraints.some((c) => c.status === "violated" || c.status === "unknown")) must.add("criteria");

	// 抽检的任务多半低风险、本来没有必看区块
	if (input.sampled) must.add("criteria").add("changes").add("verifier");

	const confirmed = (task.state === "accepted" ? task.acceptedBy?.confirmations : task.reviewConfirmations) ?? [];
	const changeGroups = outputs.flatMap((o) => o.changeGroups);
	const verdictParts = verdict({
		state: task.state, criteria, constraints, risk, unverified, verifier, evidence,
		changes: children.length > 1 ? groupBatch(children).commonGroups.map((g) => g.intent) : [...new Set(changeGroups.map((g) => g.intent))],
	});
	const card: ReviewCard = {
		taskId: task.id,
		title: task.title,
		kind: task.kind,
		state: task.state,
		risk: risk.level,
		riskReasons,
		verdictLine: verdictParts.map((p) => p.replace(/[。.]$/, "")).join("。"),
		verdictParts,
		constraints,
		criteria,
		changeGroups,
		sensitiveSurfaces: risk.sensitiveSurfaces,
		irreversible: [...risk.irreversible],
		unverified,
		agentNotes,
		evidence,
		artifacts: outputs.flatMap((o) => o.artifacts),
		decisions: all.flatMap((t) => t.decisions),
		comments: all.flatMap((t) => t.comments),
		actions: [...(ACTIONS[task.state] ?? ["take_over", "reject"])],
		confirmations: {
			required: risk.level === "R3" ? 2 : 1,
			// 要求双人时同一人的重复确认只算一次
			by: input.requireTwoPeople ? [...new Set(confirmed)] : [...confirmed],
		},
		mustInspect: BLOCKS.filter((b) => must.has(b)),
	};
	if (input.sampled) card.sampled = true;
	if (verifier) card.verifier = verifier;
	const manifest = task.manifests.at(-1);
	if (manifest !== undefined) card.manifestRef = manifest;
	if (children.length > 0) card.batch = groupBatch(children);
	if (input.paceWarning !== undefined) card.paceWarning = input.paceWarning;
	return card;
}

export function checkInspection(card: ReviewCard, inspected: string[]): void {
	const seen = new Set(inspected);
	const missing = card.mustInspect.filter((b) => !seen.has(b));
	if (missing.length > 0) throw new TnaError("forbidden", `接受前需要先查看区块：${missing.join(", ")}`);
}

export const normalizeText = (s: string): string => s.normalize("NFKC").toLowerCase().replace(/[^\p{L}\p{N}]+/gu, "");

const paths = (g: CardChangeGroup | Task["changeGroups"][number]): string => g.files.join("\u0000");

/** 出现最多的那一个；一样多取先出现的 */
function usual<T>(items: T[], key: (item: T) => string): T {
	const seen = new Map<string, number>();
	for (const item of items) seen.set(key(item), (seen.get(key(item)) ?? 0) + 1);
	return items.reduce((best, item) => (seen.get(key(item))! > seen.get(key(best))! ? item : best));
}

/** 改的文件多半相同，或说法相近，就是同一件事 */
function alike(a: Task["changeGroups"][number], b: Task["changeGroups"][number]): boolean {
	if (similarity(new Set(a.files), new Set(b.files)) >= 0.5) return true;
	const [x, y] = [normalizeText(a.intent), normalizeText(b.intent)];
	return x === y || similarity(bigrams(a.intent), bigrams(b.intent)) >= 0.5;
}

/**
 * 按改了什么归组（PRD R-7）：过半任务做了的算共性，只说一次；各家只列自己和多数不一样的地方。
 * 一个任务做法特别，不该让其余几个的共性跟着消失。
 */
export function groupBatch(children: Task[]): NonNullable<ReviewCard["batch"]> {
	type Member = { child: Task; group: Task["changeGroups"][number] };
	const clusters: Member[][] = [];
	for (const child of children) {
		const taken = new Set<Member[]>();
		for (const group of child.changeGroups) {
			const hit = clusters.find((c) => !taken.has(c) && c.some((m) => alike(m.group, group)));
			const cluster = hit ?? [];
			if (!hit) clusters.push(cluster);
			cluster.push({ child, group });
			taken.add(cluster);
		}
	}
	const perTaskDiffs: Record<string, string[]> = Object.fromEntries(children.map((c) => [c.id, []]));
	const commonGroups: CommonGroup[] = [];
	for (const members of clusters) {
		if (members.length * 2 <= children.length || members.length < 2) {
			for (const { child, group } of members) perTaskDiffs[child.id]!.push(`${group.intent}：${group.summary}（${group.files.join(", ")}）`);
			continue;
		}
		const intent = usual(members, (m) => normalizeText(m.group.intent)).group.intent;
		const summary = usual(members, (m) => normalizeText(m.group.summary)).group.summary;
		const counts = new Map<string, number>();
		for (const file of members.flatMap((m) => m.group.files)) counts.set(file, (counts.get(file) ?? 0) + 1);
		const most = [...counts].filter(([, n]) => n * 2 > members.length).map(([file]) => file);
		commonGroups.push({
			intent, summary,
			files: [...new Set(members.flatMap((m) => m.group.files))],
			artifactRefs: [...new Set(members.flatMap((m) => m.group.artifactRefs))],
			parts: members.map(({ child, group }) => {
				const repo = writableRepo(child);
				return { taskId: child.id, ...(repo === undefined ? {} : { repo }), files: [...group.files] };
			}),
		});
		for (const { child, group } of members) {
			const diffs = perTaskDiffs[child.id]!;
			if (normalizeText(group.intent) !== normalizeText(intent)) diffs.push(`做法：${group.intent}，${group.summary}`);
			else if (normalizeText(group.summary) !== normalizeText(summary)) diffs.push(`做法：${group.summary}`);
			// 各仓库目录不同时没有「多数都改」的文件，就不拿路径说事
			if (most.length === 0 || paths(group) === most.join("\u0000")) continue;
			const extra = group.files.filter((f) => !most.includes(f));
			const missing = most.filter((f) => !group.files.includes(f));
			if (extra.length) diffs.push(`另外还改了：${extra.join("、")}`);
			if (missing.length) diffs.push(`没有改：${missing.join("、")}`);
		}
		for (const child of children) if (!members.some((m) => m.child === child)) perTaskDiffs[child.id]!.unshift(`没有做：${intent}`);
	}
	// 没证明、被推翻、越过约束的子任务要点名，不能只剩一句「与共性一致」；人人都一样的归标准区块说
	const open = children.map((c) => [
		...(c.contract?.criteria ?? []).flatMap((x) => (x.status === "fail" ? [{ line: `这件没通过：${x.text}`, always: true }] : x.status === "needs_judgment" ? [{ line: `这件没证明：${x.text}`, always: false }] : [])),
		...(c.constraintResults ?? []).flatMap((x) => (x.status === "violated" ? [{ line: `这件越过了约束：${x.text}`, always: true }] : [])),
	]);
	children.forEach((child, i) => perTaskDiffs[child.id]!.push(...open[i]!.filter((o) => o.always || !open.every((list) => list.some((x) => x.line === o.line))).map((o) => o.line)));
	return { taskIds: children.map((c) => c.id), commonGroups, perTaskDiffs };
}

function bigrams(s: string): Set<string> {
	// 数字多是单号、版本号，不参与相似度
	const t = normalizeText(s).replace(/\d+/g, "");
	const out = new Set<string>();
	for (let i = 0; i + 1 < t.length; i++) out.add(t.slice(i, i + 2));
	return out;
}

function similarity(a: Set<string>, b: Set<string>): number {
	let both = 0;
	for (const x of a) if (b.has(x)) both++;
	return both === 0 ? 0 : both / (a.size + b.size - both);
}

export interface HomogeneousGroup { taskType: string; project: string; taskIds: string[] }

/** 建议一起审阅的独立任务；R3 不建议批量 */
export function groupHomogeneous(tasks: Task[]): HomogeneousGroup[] {
	const clusters: (HomogeneousGroup & { key: string; grams: Set<string> })[] = [];
	const candidates = tasks.filter((t) => t.state === "in_review" && !t.relations.parent && t.relations.children.length === 0 && t.risk !== undefined && t.risk.level !== "R3");
	for (const t of candidates) {
		const key = JSON.stringify([t.tenantId, t.taskType, t.project]);
		const grams = bigrams(t.intent.goal);
		const hit = clusters.find((c) => c.key === key && similarity(c.grams, grams) >= 0.5
			&& !t.relations.dependsOn.some((d) => c.taskIds.includes(d)));
		if (hit) hit.taskIds.push(t.id);
		else clusters.push({ key, grams, taskType: t.taskType, project: t.project, taskIds: [t.id] });
	}
	return clusters.filter((c) => c.taskIds.length > 1).map(({ taskType, project, taskIds }) => ({ taskType, project, taskIds }));
}
