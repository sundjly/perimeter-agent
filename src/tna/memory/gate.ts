import type { Actor, Ctx, MemoryEntry, MemoryLayer, MemorySource } from "../types.ts";
import { TnaError } from "../db.ts";
import { scanSecrets } from "../../modelgw/secrets.ts";

/** 角色查询由编排器注入；记忆模块自己不维护组织关系 */
export interface MemoryAuthority {
	isProjectOwner(tenantId: string, projectId: string, actorId: string): boolean;
	isAdmin(tenantId: string, actorId: string): boolean;
	/** 可选：项目负责人名单，用来告诉他们少了一条规矩 */
	projectOwners?(tenantId: string, projectId: string): readonly string[];
	/** 可选：项目读权限。不提供则同租户成员都可读项目记忆 */
	isProjectMember?(tenantId: string, projectId: string, actorId: string): boolean;
	/** 能否操作该任务（与任务接口同一把尺子）；不提供则无人能为任务层记忆拍板 */
	canActOnTask?(tenantId: string, taskId: string, actorId: string): boolean;
	/** 能否看到这个任务；缺省视为可以。任务记忆会自动写入，不查就会漏给项目外的人 */
	canReadTask?(tenantId: string, taskId: string, actorId: string): boolean;
}

export interface MemoryInput {
	namespace: string;
	layer: MemoryLayer;
	content: string;
	summary?: string;
	source: MemorySource;
	subject?: string;
	tags?: string[];
	visibleTo?: string[];
	/** 只能用来降级为 data，不能把不可信来源升级为 instruction */
	trust?: MemoryEntry["trust"];
	/** 有效期（毫秒时间戳），到期不再装载 */
	expiresAt?: number;
	/** 非人类 actor 代某个委派人记录时填写：决定 proposed 条目对谁的任务可见 */
	onBehalfOf?: string;
}

export interface NormalizedInput {
	namespace: string;
	layer: MemoryLayer;
	content: string;
	summary?: string;
	source: MemorySource;
	subject?: string;
	tags: string[];
	visibleTo: string[];
	trust: MemoryEntry["trust"];
	confidence: MemoryEntry["confidence"];
	expiresAt?: number;
}

export interface GateContext {
	ctx: Ctx;
	authority: MemoryAuthority;
}

export interface GateResult {
	verdict: "active" | "proposed";
	normalized: NormalizedInput;
}

export const MAX_CONTENT_BYTES = 8 * 1024;
export const MAX_SUMMARY_BYTES = 1024;
/** 带这个标签的条目必须写明谁能看 */
export const SENSITIVE_TAG = "敏感";
const MAX_REF_BYTES = 1024;
const MAX_NAME_BYTES = 256;
const MAX_LIST = 32;

/** 控制、零宽、双向控制等不可见字符：既能藏指令，也能把凭据拆开躲过扫描 */
const INVISIBLE = /(?![\n\t])[\p{Cc}\p{Cf}\u115f\u1160\u3164\uffa0]/gu;

export function cleanText(s: string): string {
	return s.replace(/\r\n?|\u2028|\u2029/g, "\n").replace(INVISIBLE, "").trim();
}

/** namespace 的归属部分，如 project:web → web；org 返回空串 */
export function namespaceOwner(namespace: string): string {
	const i = namespace.indexOf(":");
	return i < 0 ? "" : namespace.slice(i + 1);
}

/** 这个 actor 能否为该层「拍板」（确认、置顶、标过期） */
export function hasAuthority(authority: MemoryAuthority, tenantId: string, actor: Actor, layer: MemoryLayer, namespace: string): boolean {
	if (actor.kind !== "human") return false;
	const owner = namespaceOwner(namespace);
	switch (layer) {
		case "project":
		case "procedural": return authority.isProjectOwner(tenantId, owner, actor.id);
		case "user": return owner === actor.id;
		case "org": return authority.isAdmin(tenantId, actor.id);
		case "task": return authority.canActOnTask?.(tenantId, owner, actor.id) ?? false;
		default: return true;
	}
}

const reject = (why: string): never => {
	throw new TnaError("gate_rejected", why);
};

function field(value: unknown, name: string, max: number): string {
	if (typeof value !== "string") return reject(`${name} 必须是字符串`);
	const s = cleanText(value);
	if (Buffer.byteLength(s, "utf8") > max) return reject(`${name} 超过长度上限 ${max} 字节`);
	return s;
}

function list(value: unknown, name: string): string[] {
	if (value === undefined) return [];
	if (!Array.isArray(value) || value.length > MAX_LIST) return reject(`${name} 必须是不超过 ${MAX_LIST} 项的数组`);
	return [...new Set(value.map((v) => field(v, name, MAX_NAME_BYTES)).filter(Boolean))];
}

const LAYER_NAMESPACE: Record<MemoryLayer, RegExp> = {
	org: /^org$/,
	user: /^user:\S+$/,
	project: /^project:\S+$/,
	task: /^task:\S+$/,
	procedural: /^procedural:\S+$/,
	working: /^working:\S+$/,
};

/** 写入门控（技术方案 §5.1）：纯判定，按序执行，任一不过即 gate_rejected */
export function gateWrite(input: MemoryInput, context: GateContext): GateResult {
	const { ctx, authority } = context;
	const actor = ctx.actor;
	const src = input.source;

	// 1. 来源
	const ref = field(src?.ref, "source.ref", MAX_REF_BYTES);
	if (!ref) reject("来源 ref 不能为空");
	if (!["human_stated", "agent_inferred", "document", "external"].includes(src.kind)) reject("未知的来源类型");

	const content = field(input.content, "content", MAX_CONTENT_BYTES);
	if (!content) reject("content 不能为空");
	const summary = input.summary === undefined ? undefined : field(input.summary, "summary", MAX_SUMMARY_BYTES) || undefined;
	const author = src.author === undefined ? undefined : field(src.author, "source.author", MAX_NAME_BYTES) || undefined;
	const quote = src.quote === undefined ? undefined : field(src.quote, "source.quote", MAX_CONTENT_BYTES) || undefined;
	const subject = input.subject === undefined ? undefined : field(input.subject, "subject", MAX_NAME_BYTES) || undefined;
	const tags = list(input.tags, "tags");
	const visibleTo = list(input.visibleTo, "visibleTo");
	const namespace = field(input.namespace, "namespace", MAX_NAME_BYTES);

	// 2. 凭据（清洗之后再扫，避免零宽字符拆分绕过）。错误信息只给类别
	const all = [content, summary, quote, ref, author, subject, namespace, ...tags, ...visibleTo].filter(Boolean).join("\n");
	const found = scanSecrets(all, 1)[0];
	if (found) reject(`内容疑似包含凭据（${found.kind}），拒绝写入`);

	// 3. 层级与命名空间
	const layer = input.layer;
	if (!Object.hasOwn(LAYER_NAMESPACE, layer) || !LAYER_NAMESPACE[layer].test(namespace)) reject("层级与命名空间不匹配");

	if (input.expiresAt !== undefined && !(Number.isSafeInteger(input.expiresAt) && input.expiresAt > 0)) reject("有效期不合法");
	if (tags.includes(SENSITIVE_TAG) && visibleTo.length === 0 && layer !== "user") reject("标了敏感的记忆必须写明谁能看");

	// 4. 外部来源
	if (src.kind === "external" && (layer === "user" || layer === "org" || layer === "procedural")) reject("外部来源不得进入 user、org、procedural 层");

	const local = layer === "task" || layer === "working";
	let verdict: GateResult["verdict"];
	let trust: MemoryEntry["trust"] = "data";
	let confidence: MemoryEntry["confidence"] = "low";
	if (src.kind === "human_stated") {
		if (actor.kind !== "human") {
			// 转述人的话：必须留下是谁、原话是什么，且只能提议，确认前不当指令
			if (!author || author === actor.id || author.startsWith("agent:") || !quote) reject("非人类不能声明 human_stated（缺少人类作者与原话）");
			verdict = "proposed";
		} else {
			verdict = hasAuthority(authority, ctx.tenantId, actor, layer, namespace) ? "active" : "proposed";
			trust = "instruction";
			confidence = "high";
		}
	} else if (layer === "task" && actor.kind === "human" && !hasAuthority(authority, ctx.tenantId, actor, layer, namespace)) {
		// 换个来源类型也不能绕过任务的操作权限
		verdict = "proposed";
	} else if (src.kind === "document") {
		// 6. 文档只有经确认才算指令
		verdict = local ? "active" : "proposed";
	} else {
		// 5. agent 推断与外部内容在长期层只能提议
		verdict = local ? "active" : "proposed";
	}
	if (input.trust === "data") trust = "data";

	const source: MemorySource = { kind: src.kind, ref, ...(author ? { author } : {}), ...(quote ? { quote } : {}) };
	return {
		verdict,
		normalized: {
			namespace, layer, content, source, tags, visibleTo, trust, confidence,
			...(summary ? { summary } : {}), ...(subject ? { subject } : {}), ...(input.expiresAt === undefined ? {} : { expiresAt: input.expiresAt }),
		},
	};
}

/** 判断两条正文是不是同一句话 */
export const normalizeForDedupe = (s: string): string => s.normalize("NFKC").toLowerCase().replace(/\s+/g, " ").replace(/[\s.。!！;；,，]+$/u, "").trim();
