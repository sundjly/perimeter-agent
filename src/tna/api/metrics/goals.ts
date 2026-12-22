/** PRD §11 里能写成一个数的目标：面板据此画目标线。写不成数的（相对基线 100 倍、不超过本人上限）只有文字 */
export const GOALS: Readonly<Record<string, { op: ">=" | "<="; value: number }>> = {
	r3_missed: { op: "<=", value: 0 }, attribution_accuracy: { op: ">=", value: 0.95 }, contract_confirm_ms: { op: "<=", value: 60_000 },
	unattended_rate: { op: ">=", value: 0.8 }, first_pass_rate: { op: ">=", value: 0.9 }, memory_cite_rate: { op: ">=", value: 0.7 },
	review_ms_R1: { op: "<=", value: 30_000 }, review_ms_R2: { op: "<=", value: 300_000 }, auto_accept_share: { op: ">=", value: 0.5 },
	verifier_detection_rate: { op: ">=", value: 0.9 }, human_detection_rate: { op: ">=", value: 0.9 }, cost_vs_human: { op: "<=", value: 0.1 },
	first_week_usable: { op: ">=", value: 0.8 }, retention_12w: { op: ">=", value: 0.7 }, repeated_explanations: { op: "<=", value: 0 },
	cycle_ms: { op: "<=", value: 86_400_000 },
};
/** 按周画趋势的指标：都随时间段变化，全程累计的（留存、埋点）不在内 */
export const TREND_IDS: readonly string[] = [
	"voah", "cycle_ms", "first_pass_rate", "unattended_rate", "auto_accept_share", "escaped_defect_rate", "contract_confirm_ms", "review_ms_R1",
	"attribution_accuracy", "context_rework_per_task", "memory_cite_rate", "interrupts_per_day", "cost_per_outcome_usd",
];
