/**
 * 用已登录的 agent 命令行当模型客户端：起草、归属、独立验证都不需要另配 API key。
 * 每次都是全新的一次性会话，在空目录里跑，不给任何工具。
 */
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { costOf, ModelError } from "../orchestrator/model-client.ts";
import type { ModelClient, ModelRequest, Usage } from "../orchestrator/ports.ts";
import { DRIVERS } from "./executor.ts";
import type { AgentConfig } from "./types.ts";

const DEFAULT_TIMEOUT_MS = 180_000;

/** 展示与「是否同一个模型」的判断都用它 */
export const agentModelId = (agent: AgentConfig, model?: string): string => {
	const name = model ?? agent.model;
	return name ? `${agent.id}/${name}` : agent.id;
};

export class AgentModelClient implements ModelClient {
	readonly id: string;
	readonly #agent: AgentConfig;
	readonly #model: string | undefined;

	constructor(agent: AgentConfig, model?: string) {
		this.#agent = agent;
		this.#model = model ?? agent.model;
		this.id = agentModelId(agent, this.#model);
	}

	async complete(request: ModelRequest): Promise<{ text: string; usage: Usage }> {
		const agent = this.#agent;
		const started = Date.now();
		const deadline = AbortSignal.timeout(request.timeoutMs ?? DEFAULT_TIMEOUT_MS);
		const signal = request.signal ? AbortSignal.any([request.signal, deadline]) : deadline;
		const dir = mkdtempSync(join(tmpdir(), "tna-ask-"));
		const usage: Usage = { inputTokens: 0, outputTokens: 0, cacheReadTokens: 0, costUsd: 0, activeMs: 0 };
		try {
			const result = await DRIVERS[agent.kind]({
				agent, cwd: dir, runDir: dir, sessionDir: dir, prompt: request.user, oneShot: { system: request.system }, readOnly: true, signal, approvalTimeoutMs: 0,
				...(this.#model ? { model: this.#model } : {}),
				authorize: async () => ({ allow: false, message: "只回答问题，不要使用工具" }),
				onConversation: () => {}, onText: () => {}, onModel: () => {}, onToolEnd: () => {}, touch: () => {}, onSpawn: () => {},
				onUsage: (delta) => {
					usage.inputTokens += delta.input;
					usage.outputTokens += delta.output;
					usage.cacheReadTokens += delta.cacheRead;
					usage.costUsd += delta.cost || costOf(agent.prices, delta.input, delta.output, delta.cacheRead);
				},
			});
			usage.activeMs = Date.now() - started;
			if (request.signal?.aborted) throw new ModelError("aborted", "模型请求已取消", usage);
			if (deadline.aborted) throw new ModelError("timeout", "模型请求超时", usage);
			if (result.kind !== "completed") throw new ModelError("bad_response", result.reason, usage);
			if (!result.text.trim()) throw new ModelError("bad_response", "模型没有给出回答", usage);
			return { text: result.text, usage };
		} finally {
			rmSync(dir, { recursive: true, force: true });
		}
	}
}
