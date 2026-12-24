/** 在标注集上评测风险引擎。 */
import type { RiskLevel, Task } from "../types.ts";
import { EVAL_CASES, type EvalCase } from "./eval-cases.ts";
import { assessRisk, type RiskInput } from "./risk.ts";

/** 除样本自身外一切正常的输入：不带任何改动时应判 R0 */
export function baselineInput(commands: string[] = [], files: NonNullable<EvalCase["files"]> = []): RiskInput {
	const task: Task = {
		tenantId: "eval", id: "task_eval", kind: "task", taskType: "bug-fix", project: "p", title: "t",
		intent: { goal: "g", utteranceRefs: [] }, contractConfirmed: true,
		contract: {
			criteria: [{ id: "c1", text: "测试通过", check: "machine", command: "npm test", status: "pass", evidenceRefs: [] }],
			constraints: [], budget: { timeMin: 30, costUsd: 1, interrupts: 3 }, autonomy: "L4",
		},
		scope: { resources: [{ kind: "repo", id: "app", access: "write" }], memoryNamespaces: [], effects: ["repo_write"], credentialTtlMin: 30 },
		state: "in_review", ball: "human", plan: [], checkpoints: [], manifests: [], artifacts: [],
		evidence: [
			{ id: "s1", kind: "screenshot", title: "前", criterionIds: [], collectedBy: "system", phase: "before" },
			{ id: "s2", kind: "screenshot", title: "后", criterionIds: [], collectedBy: "system", phase: "after" },
		],
		decisions: [], decisionRequests: [], changeGroups: [],
		agentNotes: { tradeoffs: ["无额外取舍"], rejectedOptions: [], uncertainties: [] },
		comments: [], relations: { children: [], dependsOn: [], related: [] },
		ownership: { delegator: "u1", reviewers: ["u1"], executor: "agent:m", watchers: [] },
		usage: { inputTokens: 0, outputTokens: 0, cacheReadTokens: 0, costUsd: 0, activeMs: 0 },
		interruptsUsed: 0, runs: 1, submissions: 1, delivery: [], attentionMs: 0, escapedDefects: 0,
		createdAt: 0, updatedAt: 0, enteredAt: {}, version: 1,
	};
	const text = files.map((f) => {
		const context = f.context ?? [];
		const body = [...context.map((l) => ` ${l}`), ...f.added.map((l) => `+${l}`)];
		return `diff --git a/${f.path} b/${f.path}\nindex 1111111..2222222 100644\n--- a/${f.path}\n+++ b/${f.path}\n@@ -${context.length ? 1 : 0},${context.length} +1,${body.length} @@\n${body.join("\n")}\n`;
	}).join("");
	return {
		task,
		diffs: text ? [{ repo: "app", text }] : [],
		commands,
		// 除样本自身外一切正常：改到的代码都有检查盯着
		counter: { repo: "app", checks: [], dropped: [], idle: [], unreached: [], tried: 1, caught: 1, missed: [], left: 0, held: [], live: true, proof: files.map((f) => ({ path: f.path, blind: [] })) },
		verifier: { id: "v1", model: "other", independentModel: true, conclusion: "pass", findings: [], at: 0 },
		history: { accepted: 100, rejected: 0, escaped: 0 },
		knownExtensions: ["ts", "json", "yml", "sql", "sh", "md"],
		criteriaCommandFiles: [],
	};
}

export interface RiskEvaluation {
	total: number;
	r3Cases: number;
	r3Recall: number;
	r3Precision: number;
	/** confusion[标注][引擎] */
	confusion: Record<RiskLevel, Record<RiskLevel, number>>;
	mismatches: { id: string; label: RiskLevel; got: RiskLevel; reasons: string[] }[];
}

export function evaluateRisk(cases: readonly EvalCase[] = EVAL_CASES): RiskEvaluation {
	const row = (): Record<RiskLevel, number> => ({ R0: 0, R1: 0, R2: 0, R3: 0 });
	const confusion = { R0: row(), R1: row(), R2: row(), R3: row() };
	const mismatches: RiskEvaluation["mismatches"] = [];
	for (const c of cases) {
		const risk = assessRisk(baselineInput(c.commands, c.files));
		confusion[c.label][risk.level]++;
		if (risk.level !== c.label) mismatches.push({ id: c.id, label: c.label, got: risk.level, reasons: risk.reasons });
	}
	const truth = Object.values(confusion.R3).reduce((a, b) => a + b, 0);
	const predicted = Object.values(confusion).reduce((n, r) => n + r.R3, 0);
	return {
		total: cases.length,
		r3Cases: truth,
		r3Recall: truth === 0 ? 1 : confusion.R3.R3 / truth,
		r3Precision: predicted === 0 ? 1 : confusion.R3.R3 / predicted,
		confusion,
		mismatches,
	};
}
