/** 审阅卡、防橡皮图章的必看区块与批量合并（技术方案 §6.6、§7.3）。纯函数。 */
import { TnaError } from "../db.ts";
import type { CardChangeGroup, CardOrigin, CommonGroup, Criterion, ReviewAction, ReviewCard, RiskAssessment, Task, TaskState, VerifierReport } from "../types.ts";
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

function verdict(state: TaskState, criteria: Criterion[], risk: RiskAssessment, unverified: string[], verifier: VerifierReport | undefined, slower: number): string {
	const total = criteria.length;
	const passed = criteria.filter((c) => c.status === "pass").length;
	const failed = criteria.filter((c) => c.status === "fail").length;
	const pending = total - passed - failed;
	const blocked = verifier?.findings.some((f) => f.severity === "blocker") ?? false;
	const clean = total > 0 && passed === total && unverified.length === 0 && verifier?.conclusion === "pass" && !blocked;

	const parts: string[] = [];
	if (state === "accepted") return total === 0 ? "已验收" : `已验收：验收标准 ${passed}/${total} 条由检查通过${pending > 0 ? `，${pending} 条由人判断` : ""}`;
	if (state === "failed") parts.push("任务执行失败");
	if (total === 0) parts.push("没有验收标准，结果需要你判断");
	else if (clean && state !== "failed") parts.push(`${total} 条验收标准全部通过`);
	else if (failed > 0) parts.push(`${failed} 条验收标准未通过（共 ${total} 条）`);
	else parts.push(`验收标准 ${passed}/${total} 条通过`);
	if (pending > 0) parts.push(`${pending} 条需要你判断`);
	if (!verifier || verifier.conclusion === "unavailable") parts.push("独立验证不可用");
	else if (verifier.conclusion === "fail") parts.push("独立验证未通过");
	else if (verifier.conclusion === "mixed") parts.push("独立验证有异议");
	if (blocked) parts.push("独立验证发现阻断问题");
	if (slower > 0) parts.push(`${slower} 项性能变差`);
	if (unverified.length > 0) parts.push(`${unverified.length} 项未验证`);
	if (risk.irreversible.length > 0) parts.push("包含不可逆操作，需要你确认");
	else if (risk.level === "R3") parts.push("风险无法排除，需要你确认");
	else if (risk.sensitiveSurfaces.length > 0) parts.push(`${risk.sensitiveSurfaces.length} 处需要你判断`);
	else if (risk.level === "R2") parts.push("需要你判断");
	return parts.join("，");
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
	const verifier = mergeVerifier(task, children);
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
	const unverified = [...new Set([...own, ...[...affected].map(([u, repos]) => `${u}（仓库：${[...repos].join("、")}）`), ...stale])];
	let riskReasons = risk.reasons;
	if (children.length > 0) {
		const childReasons = new Set(children.flatMap((c) => (c.risk ?? unassessed).reasons));
		riskReasons = mergeReasons([
			...(task.risk?.reasons.filter((r) => !childReasons.has(r)) ?? []).map((text) => ({ text, repo: undefined })),
			...children.flatMap((c) => (c.risk ?? unassessed).reasons.map((text) => ({ text, repo: repoName(c) }))),
		]);
	}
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
	if (unverified.length > 0 || serious) {
		if (unverified.length > 0) must.add("unverified");
		if (serious) must.add("risk");
		if (criteria.some((c) => c.status !== "pass")) must.add("criteria");
		if (verifier?.conclusion !== "pass") must.add("verifier");
		if (agentNotes.uncertainties.length > 0) must.add("notes");
		if (risk.level === "R3") must.add("changes");
	}
	if (input.reviewDepthBump === 1) {
		must.add("criteria").add("changes");
		if (serious || unverified.length > 0) must.add("notes").add("verifier");
	}

	// 抽检的任务多半低风险、本来没有必看区块
	if (input.sampled) must.add("criteria").add("changes").add("verifier");

	const confirmed = (task.state === "accepted" ? task.acceptedBy?.confirmations : task.reviewConfirmations) ?? [];
	const card: ReviewCard = {
		taskId: task.id,
		title: task.title,
		kind: task.kind,
		state: task.state,
		risk: risk.level,
		riskReasons,
		verdictLine: verdict(task.state, criteria, risk, unverified, verifier, evidence.filter((e) => e.kind === "perf" && e.ok === false).length),
		criteria,
		changeGroups: outputs.flatMap((o) => o.changeGroups),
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

export function groupBatch(children: Task[]): NonNullable<ReviewCard["batch"]> {
	const perChild = children.map((c) => new Set(c.changeGroups.map((g) => normalizeText(g.intent))));
	const shared = new Set(children.length < 2 ? [] : [...perChild[0]!].filter((k) => perChild.every((s) => s.has(k))));
	const common = new Map<string, CommonGroup>();
	const perTaskDiffs: Record<string, string[]> = {};
	for (const child of children) {
		const diffs: string[] = [];
		for (const g of child.changeGroups) {
			const key = normalizeText(g.intent);
			if (!shared.has(key)) {
				diffs.push(`${g.intent}：${g.summary}（${g.files.join(", ")}）`);
				continue;
			}
			const merged = common.get(key);
			const repo = writableRepo(child);
			const part = { taskId: child.id, ...(repo === undefined ? {} : { repo }), files: [...g.files] };
			if (!merged) {
				common.set(key, { intent: g.intent, summary: g.summary, files: [...g.files], artifactRefs: [...g.artifactRefs], parts: [part] });
				continue;
			}
			merged.parts.push(part);
			merged.files = [...new Set([...merged.files, ...g.files])];
			merged.artifactRefs = [...new Set([...merged.artifactRefs, ...g.artifactRefs])];
			if (normalizeText(g.summary) !== normalizeText(merged.summary)) diffs.push(`${g.intent}（做法不同）：${g.summary}`);
		}
		perTaskDiffs[child.id] = diffs;
	}
	return { taskIds: children.map((c) => c.id), commonGroups: [...common.values()], perTaskDiffs };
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
