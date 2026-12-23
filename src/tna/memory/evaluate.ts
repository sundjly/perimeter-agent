import type { RoutingPolicy } from "../types.ts";
import { compileContext, type CompileInput } from "./compiler.ts";

/**
 * 路由策略离线评测。「全量装载」基线只做权限、剔除、过期过滤，不打分也不设预算：
 * 若路由策略相对它没有优势，即是 PRD §13.1 的证伪信号。
 */
export interface EvalCase {
	name: string;
	input: CompileInput;
	mustInclude: string[];
	mustExclude: string[];
}

export interface PolicyScore {
	version: string;
	/** mustInclude 召回率 */
	recall: number;
	violations: { case: string; memoryId: string }[];
	missed: { case: string; memoryId: string }[];
	/** 全部用例的装载 token 合计 */
	tokens: number;
}

export interface EvalReport {
	cases: number;
	policies: PolicyScore[];
	baseline: PolicyScore;
}

function score(cases: readonly EvalCase[], version: string, override: (input: CompileInput) => RoutingPolicy): PolicyScore {
	const out: PolicyScore = { version, recall: 1, violations: [], missed: [], tokens: 0 };
	let wanted = 0;
	for (const c of cases) {
		const { manifest } = compileContext({ ...c.input, policy: override(c.input) });
		// 目录里只有标题的不算装上
		const loaded = new Set(manifest.items.filter((i) => i.form !== "index").map((i) => i.memoryId));
		wanted += c.mustInclude.length;
		for (const memoryId of c.mustInclude) if (!loaded.has(memoryId)) out.missed.push({ case: c.name, memoryId });
		for (const memoryId of c.mustExclude) if (loaded.has(memoryId)) out.violations.push({ case: c.name, memoryId });
		out.tokens += manifest.tokensUsed;
	}
	if (wanted > 0) out.recall = (wanted - out.missed.length) / wanted;
	return out;
}

export function evaluateRouting(cases: readonly EvalCase[], policies: readonly RoutingPolicy[]): EvalReport {
	return {
		cases: cases.length,
		policies: policies.map((p) => score(cases, p.version, () => p)),
		baseline: score(cases, "load-everything", (input) => ({
			...input.policy, version: "load-everything", minScore: -Infinity, tokenBudget: Number.MAX_SAFE_INTEGER, fullFormMaxTokens: Number.MAX_SAFE_INTEGER,
		})),
	};
}
