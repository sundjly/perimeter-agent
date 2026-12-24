/**
 * 本机编码 agent 的统一接口：每种 agent 一个驱动，只负责「怎么启动、怎么听懂它的协议」。
 * 能不能做某件事由 authorize 决定，驱动不做判断；拿不到答复一律当拒绝。
 */
import type { PriceTable } from "../orchestrator/ports.ts";
import type { Box } from "./sandbox.ts";

/** pi：TNA 自带的，用模型密钥或本机模型干活，不用另装 */
export type AgentKind = "claude" | "codex" | "acp" | "pi";

export interface AgentConfig {
	id: string;
	/** 给人看的名字，缺省同 id */
	name?: string;
	kind: AgentKind;
	/** 可执行文件，缺省按 kind 取 claude / codex；pi 是自带的，用不上 */
	command: string;
	args: string[];
	model?: string;
	/** 起草、归属这类短调用用的模型，缺省同 model */
	fastModel?: string;
	/** 只出计划时用的模型，缺省同 model */
	planModel?: string;
	/** 界面上还可以选的模型 */
	models?: string[];
	/** 额外允许透传给 agent 的环境变量名（默认会滤掉看起来像密钥的） */
	passEnv: string[];
	/** 直接设置的环境变量，不放密钥 */
	env: Record<string, string>;
	/** Docker Sandboxes 的模板；缺省按 agent 选，官方没有的（Gemini、Goose）要自己给 */
	kit?: string;
	/** 只有不自带费用的 agent（Codex）才需要 */
	prices?: PriceTable;
	// ───── 只有 pi 认；它的 model 写成「服务商/模型」 ─────
	/** 任何兼容 OpenAI 的接口；这时 model 就是那边的模型名 */
	baseUrl?: string;
	/** baseUrl 的密钥放在哪个环境变量里 */
	keyEnv?: string;
	/** `tna key` 存密钥的文件 */
	keyFile?: string;
}

/** kind=meta：agent 自己的内部动作（待办、子 agent），不碰工作区与网络 */
export interface ToolAction {
	kind: "bash" | "read" | "write" | "web" | "tna" | "meta" | "other";
	/** agent 那边的工具名 */
	tool: string;
	command?: string;
	paths?: string[];
	/** 写文件时：要写进去的改动。agent 没给就没有 */
	content?: string;
	/** 命令执行目录，缺省工作区根 */
	cwd?: string;
}

export type Authorization = { allow: true } | { allow: false; message: string };

export interface TokenTotals { input: number; output: number; cacheRead: number; cost: number }
export const ZERO: TokenTotals = { input: 0, output: 0, cacheRead: 0, cost: 0 };

export interface Conversation {
	id: string;
	/** 该会话在 agent 那边的累计用量：有的 agent 续接后报的是累计值 */
	totals: TokenTotals;
}

export interface McpEndpoint { url: string; token: string }

export interface AgentRunContext {
	agent: AgentConfig;
	cwd: string;
	prompt: string;
	model?: string;
	conversation?: Conversation;
	/** 只读：出计划用 */
	readOnly: boolean;
	/** 不给任何工具的一次性问答：起草、归属、验证用 */
	oneShot?: { system: string };
	maxCostUsd?: number;
	signal: AbortSignal;
	/** 供钩子脚本回连的地址；只有 claude 用 */
	hook?: McpEndpoint;
	mcp?: McpEndpoint;
	/** 本次运行专用的目录（工作区之外），放配置文件 */
	runDir: string;
	/** 会话要由 TNA 保存的 agent（pi）放在这里，随任务一起删 */
	sessionDir: string;
	/** 给了就在沙箱里跑，否则直接在本机跑 */
	box?: Box;
	approvalTimeoutMs: number;
	authorize(callId: string, action: ToolAction): Promise<Authorization>;
	onConversation(conversation: Conversation): void;
	/** 本次运行到目前为止的用量增量 */
	onUsage(delta: TokenTotals): void;
	onText(text: string): void;
	onModel(phase: "first" | "end"): void;
	onToolEnd(callId: string, ok: boolean): void;
	/** 有任何动静就调，用于判断是否停滞 */
	touch(): void;
	onSpawn(pid: number): void;
}

export type AgentResult =
	| { kind: "completed"; text: string }
	/** resumeLost：旧会话接不上，换新会话可以重试 */
	| { kind: "failed"; reason: string; resumeLost?: boolean }
	/** 进程意外退出，同一会话可以续跑 */
	| { kind: "lost"; reason: string };

export type AgentDriver = (context: AgentRunContext) => Promise<AgentResult>;
