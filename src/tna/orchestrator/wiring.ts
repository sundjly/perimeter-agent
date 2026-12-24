/** 用模型客户端装配起草、归属与独立验证，服务端与演示共用。 */
import { judgeConflicts, routeAttribution } from "./attribution.ts";
import { draftContract } from "./drafter.ts";
import { TnaApp } from "./app.ts";
import { ModelError } from "./model-client.ts";
import type { ModelClient } from "./ports.ts";
import type { Usage } from "../types.ts";
import type { DraftFn, Meter, RouteFn, JudgeFn, TnaAppOptions, TriageAgent, VerifyFn } from "./settings.ts";
import { activeSpan } from "../trace/store.ts";
import { judgeStep } from "./triage.ts";
import { verify } from "./verifier.ts";

export interface TnaModels {
	/** 起草契约；缺省时起草器走规则模板 */
	drafter?: ModelClient;
	/** 判断消息归到哪里；缺省或出错时退回规则 */
	attribution?: ModelClient;
	/** 过滤 agent：程序说不清的一步先由它看；缺省时按策略名单办 */
	triage?: ModelClient;
	/** 独立验证；高风险任务要求与执行模型不同。different 给多个时取第一个与执行者不同的 */
	verifier?: { same?: ModelClient; different?: ModelClient | readonly ModelClient[] };
}

export interface CreateTnaOptions extends Omit<TnaAppOptions, "draft" | "route" | "verify" | "judge" | "triage"> {
	models?: TnaModels;
	attribution?: { threshold: number; margin: number };
}

/** 起一次命令行加一次短回答；再久就不如直接问人 */
const TRIAGE_MS = 20_000;

const counted = (u: Usage) => ({ inputTokens: u.inputTokens, outputTokens: u.outputTokens, cacheReadTokens: u.cacheReadTokens, costUsd: u.costUsd });

/** 把一次调用的花费报给编排器，并记进当前这一步的链路 */
const metered = (client: ModelClient | undefined, meter: Meter): ModelClient | undefined => client && {
	id: client.id,
	complete: async (request) => {
		const span = activeSpan()?.child({ kind: "model", name: client.id });
		const call = async () => {
			try {
				const result = await client.complete(request);
				meter(result.usage);
				return result;
			} catch (err) {
				// 回答不能用也照样收费：不记的话，反复截断会绕过预算
				if (err instanceof ModelError && err.usage) {
					span?.add(counted(err.usage));
					meter(err.usage);
				}
				throw err;
			}
		};
		return span ? span.run(call, (r) => ({ attrs: counted(r.usage) })) : call();
	},
};

export function createTna(options: CreateTnaOptions): TnaApp {
	const { models = {}, attribution = { threshold: 0.5, margin: 0.15 }, ...rest } = options;
	const timeout = options.modelTimeoutMs === undefined ? {} : { timeoutMs: options.modelTimeoutMs };

	const draft: DraftFn = (request, meter) => {
		const model = metered(models.drafter, meter);
		return draftContract({ ...request, ...timeout, ...(model ? { model } : {}) });
	};

	const route: RouteFn = async (text, actor, tasks, projects, confirmationsLeft, meter, history) => {
		const model = metered(models.attribution, meter);
		const { decision, scores, byModel } = await routeAttribution(
			{ text, actor, tasks, projects, now: options.db.clock.now(), ...(history ? { history } : {}) },
			{ ...attribution, confirmationsLeft, ...timeout, ...(model ? { model } : {}) });
		const reasons = (taskId: string) => scores.candidates.find((c) => c.taskId === taskId)?.reasons.join("；") ?? "";
		switch (decision.action) {
			case "chat": return { action: "chat", reason: byModel ? "模型判断不是在交代工作" : "看起来不是在交代工作", ...(scores.project ? { project: scores.project } : {}) };
			case "attach": return { action: "attach", taskId: decision.taskId, reason: byModel ? "模型判断是在说这个任务" : reasons(decision.taskId) };
			case "new": return { action: "new", taskType: decision.taskType, reason: byModel ? "模型判断是一件新事" : "没有足够接近的进行中任务", ...(decision.project ? { project: decision.project } : {}) };
			case "ask": return {
				action: "ask", reason: byModel ? "模型分不清是哪一个" : "几个任务都可能相关", taskType: scores.taskType, ...(scores.project ? { project: scores.project } : {}),
				options: decision.options.map((taskId) => ({
					taskId, title: tasks.find((t) => t.id === taskId)!.title,
					confidence: scores.candidates.find((c) => c.taskId === taskId)?.confidence ?? 0, reason: reasons(taskId),
				})),
			};
		}
	};

	const check: VerifyFn = (request, meter) => {
		const same = metered(models.verifier?.same, meter);
		const different = request.only === "same" ? [] : [models.verifier?.different ?? []].flat().map((c) => metered(c, meter)!);
		return verify({ ...request, ...timeout, clients: { ...(same ? { same } : {}), different }, now: options.db.clock.now() });
	};

	const calibrateSameModel = Boolean(models.verifier?.same) && [models.verifier?.different ?? []].flat().length > 0;
	const judge: JudgeFn | undefined = models.attribution && ((request, meter) => judgeConflicts({ ...request, ...timeout, model: metered(models.attribution, meter)! }));
	const { triage: filter } = models;
	const triage = filter && { id: filter.id, timeoutMs: TRIAGE_MS, judge: ((question, meter, signal) => judgeStep(question, metered(filter, meter)!, TRIAGE_MS, signal)) satisfies TriageAgent["judge"] };
	return new TnaApp({ ...rest, draft, route, verify: check, ...(calibrateSameModel ? { calibrateSameModel } : {}), ...(judge ? { judge } : {}), ...(triage ? { triage } : {}) });
}
