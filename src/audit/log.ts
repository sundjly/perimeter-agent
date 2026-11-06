import { createHash } from "node:crypto";
import {
	appendFileSync,
	closeSync,
	createReadStream,
	existsSync,
	fdatasyncSync,
	openSync,
	readFileSync,
	readSync,
	statSync,
} from "node:fs";
import { createInterface } from "node:readline";
import { acquireKernelLock, KernelLockError, type KernelLock } from "../kernel-lock.ts";

export type AuditKind =
	| "session.start"
	| "session.end"
	| "session.create"
	| "prompt"
	| "tool.call"
	| "tool.result"
	| "policy.verdict"
	| "approval.request"
	| "approval.decision"
	| "usage"
	| "repo.clone"
	| "git.push"
	| "error";

/** 写入方提供的字段；seq / at / prevHash / hash 由日志自己填，调用方无法覆盖 */
export interface AuditInput {
	kind: AuditKind;
	sessionId: string;
	/** 发起人（会话所属用户） */
	actor: string;
	/** 审批人，仅 approval.decision 有 —— 与 actor 分开记，二者常常不是同一个人 */
	approver?: string;
	repo?: string;
	team?: string;
	/** 人类可读的一行摘要，进 UI 与 SIEM */
	summary: string;
	/** 工具调用 id，用于把 tool.call 与 tool.result 配对，回放时不必靠 seq 邻近性猜 */
	callId?: string;
	tool?: string;
	path?: string;
	/**
	 * bash 命令原文。这是「只记 hash 不记原文」的**有意例外**，见类注释第 1 条。
	 * 写入前会截断，但**不做脱敏** —— 脱敏在模型网关那一层统一做。
	 */
	command?: string;
	verdict?: string;
	rule?: string;
	/** 工具参数的 sha256 —— 只存 hash，源码不出 Data Plane */
	argsHash?: string;
	/** 改动内容的 sha256 */
	diffHash?: string;
	ok?: boolean;
	exitCode?: number;
	durationMs?: number;
	/** token 计量。cacheRead 通常是大头，配额与计费都依赖它，不能只记总数 */
	tokensInput?: number;
	tokensOutput?: number;
	tokensCacheRead?: number;
	tokensCacheWrite?: number;
	tokensTotal?: number;
	cost?: number;
}

export interface AuditEntry extends AuditInput {
	schemaVersion: number;
	seq: number;
	at: string;
	prevHash: string;
	hash: string;
}

export interface VerifyResult {
	ok: boolean;
	/** 链尾 hash，用于外部锚定 */
	head?: string;
	lastSeq?: number;
	brokenAt?: number;
	reason?: string;
}

const GENESIS = "0".repeat(64);
const SCHEMA_VERSION = 1;
/** summary/command 的上界。超长条目会让重启时的尾部窗口读取失败 */
const MAX_TEXT = 4096;

/** 调用方可写的字段白名单 —— 用白名单而非展开，防止外部塞入 hash/seq 污染链 */
const INPUT_KEYS = [
	"kind",
	"sessionId",
	"actor",
	"approver",
	"repo",
	"team",
	"summary",
	"callId",
	"tool",
	"path",
	"command",
	"verdict",
	"rule",
	"argsHash",
	"diffHash",
	"ok",
	"exitCode",
	"durationMs",
	"tokensInput",
	"tokensOutput",
	"tokensCacheRead",
	"tokensCacheWrite",
	"tokensTotal",
	"cost",
] as const;

const TEXT_KEYS = new Set(["summary", "command", "path", "rule", "verdict"]);

/**
 * append-only 审计日志。
 *
 * 三条设计取舍，都与「Control Plane 只见元数据、永不见源码」这条铁律有关：
 *
 * 1. **只记元数据与 hash，不记源码内容 —— 但 `command` 是有意的例外。**
 *    工具参数与文件改动都以 sha256 落库：审计日志要导出到 SIEM，而 SIEM 往往
 *    在 Data Plane 边界之外，把 diff 原文写进去等于绕过自己的铁律。
 *    `command` 存原文，因为 SOC 分析师看到 `argsHash: 3f9a…` 什么也做不了，
 *    审计 bash 的全部价值就在于命令可读。**代价必须说清楚**：heredoc 写文件、
 *    `curl -H "Authorization: …"` 这类命令原文同样承载源码与凭据，这条路径
 *    与 argsHash 堵的是同一个洞。缓解手段是模型网关那一层的统一脱敏，
 *    不在本模块 —— 在此之前，导出 SIEM 前应视 command 为敏感字段。
 *    完整 transcript 留在 Data Plane 内的 pi session 文件里，回放时按 seq 对齐。
 *
 * 2. **同步写入并 fdatasync。** 「100% 工具调用有记录」是对客户的承诺，
 *    只写进 page cache 的记录在内核 panic 或节点驱逐时同样会丢。
 *    工具调用是每秒个位数的低频事件，这点开销买这个保证是划算的。
 *
 * 3. **哈希链 —— 它防的是什么，必须诚实说明。**
 *    链里没有密钥、没有外部锚点，算法就在开源代码里。因此它能发现
 *    「意外损坏」与「粗糙篡改」（改一条不重算后续、删掉中间一条），
 *    但**挡不住有文件写权限的攻击者** —— 那种攻击者可以从 genesis 重算整条链，
 *    也可以直接截断尾部把不利记录抹掉。安全白皮书里必须同口径表述，
 *    不要写成「防篡改」。
 *    要把它升级为真正的防恶意篡改，需要外部锚点：链头 hash 是纯元数据，
 *    按铁律 1 完全可以出 Data Plane —— 定期上报 Control Plane 存档，
 *    再用 verify(path, expectedHead) 比对。本模块提供了这个入口，
 *    上报由部署侧接。没有锚点时，verify 只回答「这份文件自身是否自洽」。
 */
export class AuditLog {
	#fd: number;
	#path: string;
	#lockKernel: KernelLock;
	#seq: number;
	#prevHash: string;
	#closed = false;
	/** S3c：审计通道健康位——append/checkWritable 一旦失败即置假（粘滞）；执行面据此 fail-closed */
	#healthy = true;
	/** W12-r4：失锁粘滞位——一经失锁不可恢复（原 inode 回到路径也不复活），唯一恢复=重启 */
	#lockLost = false;

	private constructor(path: string, lockKernel: KernelLock, fd: number, seq: number, prevHash: string) {
		this.#path = path;
		this.#lockKernel = lockKernel;
		this.#fd = fd;
		this.#seq = seq;
		this.#prevHash = prevHash;
	}

	/**
	 * 打开或创建日志；已存在则从最后一条记录续接哈希链。
	 * 同一文件同时只允许一个写入者：seq 与 prevHash 是进程内状态，
	 * 两个 writer 会各自从 N+1 编号，把链写成不可恢复的分叉。
	 */
	static open(path: string): AuditLog {
		const lock = acquireKernelLock(`${path}.lock.sqlite`, "审计日志");
		try {
			const tail = existsSync(path) ? readLastEntry(path) : null;
			const fd = openSync(path, "a");
			return new AuditLog(path, lock, fd, tail?.seq ?? 0, tail?.hash ?? GENESIS);
		} catch (err) {
			lock.release();
			throw err;
		}
	}

	get path(): string {
		return this.#path;
	}

	get lastSeq(): number {
		return this.#seq;
	}

	/** 链尾 hash —— 上报 Control Plane 存档后即可用于检测整链重写与尾部截断 */
	get head(): string {
		return this.#prevHash;
	}

	/** W12-r3/r4：审计锁是否仍由本实例持有；失锁即粘滞置不健康（唯一恢复=重启）。append/healthy/checkWritable 共用 */
	#checkLockHeld(): boolean {
		if (this.#lockLost) return false; // 已失锁：不再复查 stillHeld，杜绝「原锁文件回到路径后旧实例复活」
		if (this.#lockKernel.stillHeld()) return true;
		// 一经失锁永久粘滞：新实例可能已在原路径取得新锁并续写，本实例若随原 inode 复活，
		// 会按内存里的旧链头再写出一条 seq —— 即便对方已退出，链也分叉。绝不再调 stillHeld 复活。
		this.#lockLost = true;
		this.#healthy = false; // 粘滞：失锁后本实例不再是路径上的唯一写者，绝不自行恢复
		return false;
	}

	append(input: AuditInput): AuditEntry {
		// W12-r3：写前先验证锁仍由本实例持有。锁文件被外力删除/替换后，新实例会在新锁
		// 文件上取得锁并继续写同一日志 —— 本实例若不检查，fdatasync 照样成功，两条链
		// 各自从内存里的 seq/prevHash 续接，链分叉。失锁即拒写（固定类别）。
		if (!this.#checkLockHeld()) throw new AuditLockLostError();
		const entry: AuditEntry = {
			...pickInput(input),
			schemaVersion: SCHEMA_VERSION,
			seq: this.#seq + 1,
			at: new Date().toISOString(),
			prevHash: this.#prevHash,
			hash: "",
		};
		const { hash: _drop, ...unhashed } = entry;
		entry.hash = sha256(canonicalize(unhashed));
		try {
			appendFileSync(this.#fd, `${JSON.stringify(entry)}\n`, "utf8");
			fdatasyncSync(this.#fd);
		} catch (err) {
			this.#healthy = false;
			throw err;
		}
		this.#seq = entry.seq;
		this.#prevHash = entry.hash;
		return entry;
	}

	/** S3c：审计通道是否仍可写入（close/任一次写失败/失锁后为假；只降不升，重启恢复唯一） */
	get healthy(): boolean {
		// W12-r3：健康位必须能发现失锁 —— 不写也可能已被顶替（新实例在同一日志上取得新锁）。
		// 查询本身带粘滞副作用：失锁即永久翻红。
		if (!this.#checkLockHeld()) return false;
		return this.#healthy;
	}

	/** S3a 就绪探测：审计锁仍由本实例持有且通道可同步刷盘（失锁/IO 故障即抛）。不写链、不产生新条目 */
	checkWritable(): void {
		if (this.#closed) throw new Error("审计已关闭");
		if (!this.#checkLockHeld()) throw new AuditLockLostError();
		try {
			fdatasyncSync(this.#fd);
		} catch (err) {
			this.#healthy = false;
			throw err;
		}
	}

	close(): void {
		if (this.#closed) return;
		this.#closed = true;
		this.#healthy = false; // 已关闭即不可写：执行面的 fail-closed 门据此立即生效
		closeSync(this.#fd);
		this.#lockKernel.release(); // 内核锁随连接关闭释放；崩溃时由内核释放，无需人工解锁
	}

	/** 按 seq 顺序回放全部记录，可按会话过滤。损坏行抛出带行号的错误。 */
	static async *replay(path: string, sessionId?: string): AsyncGenerator<AuditEntry> {
		if (!existsSync(path)) return;
		const rl = createInterface({ input: createReadStream(path, "utf8"), crlfDelay: Number.POSITIVE_INFINITY });
		let lineNo = 0;
		for await (const line of rl) {
			lineNo += 1;
			if (!line) continue;
			let entry: AuditEntry;
			try {
				entry = JSON.parse(line) as AuditEntry;
			} catch {
				rl.close();
				throw new CorruptLineError(lineNo);
			}
			if (!sessionId || entry.sessionId === sessionId) yield entry;
		}
	}

	/**
	 * 校验链的自洽性。传 expectedHead（来自 Control Plane 的存档）才能同时
	 * 检测出整链重写与尾部截断 —— 不传时这两种攻击都验不出来。
	 */
	static async verify(path: string, expectedHead?: string): Promise<VerifyResult> {
		if (!existsSync(path)) {
			// 「日志被整个删掉」与「日志完好」不能返回同一个结果
			return { ok: false, reason: "审计日志不存在" };
		}
		let prev = GENESIS;
		let expectedSeq = 1;
		try {
			for await (const entry of AuditLog.replay(path)) {
				if (entry.seq !== expectedSeq) {
					return { ok: false, brokenAt: entry.seq, reason: `序号不连续，期望 ${expectedSeq}` };
				}
				if (entry.prevHash !== prev) {
					return { ok: false, brokenAt: entry.seq, reason: "前序 hash 不匹配，中间有记录被删改" };
				}
				const { hash, ...rest } = entry;
				if (sha256(canonicalize(rest)) !== hash) {
					return { ok: false, brokenAt: entry.seq, reason: "本条内容被改动" };
				}
				prev = hash;
				expectedSeq += 1;
			}
		} catch (err) {
			if (err instanceof CorruptLineError) {
				return { ok: false, brokenAt: err.lineNo, reason: `第 ${err.lineNo} 行无法解析` };
			}
			throw err;
		}
		if (expectedHead && prev !== expectedHead) {
			return { ok: false, head: prev, lastSeq: expectedSeq - 1, reason: "链尾与外部锚点不符：整链被重写或尾部被截断" };
		}
		return { ok: true, head: prev, lastSeq: expectedSeq - 1 };
	}
}

export class CorruptLineError extends Error {
	lineNo: number;
	constructor(lineNo: number) {
		super(`审计日志第 ${lineNo} 行无法解析`);
		this.lineNo = lineNo;
	}
}

/** W12-r4 固定类别：审计锁已失锁且不可恢复（粘滞），拒绝后续写入；唯一恢复=重启进程 */
export class AuditLockLostError extends Error {
	constructor() {
		super("审计锁已失锁（粘滞，不可恢复：锁文件被删除/替换，本实例不再代表路径上的互斥），拒绝后续写入（固定类别；唯一恢复=重启进程）");
		this.name = "AuditLockLostError";
	}
}

/** 内容的 sha256 —— 用于参数与 diff：只留证据，不留原文 */
export function contentHash(value: unknown): string {
	return sha256(canonicalize(value));
}

/**
 * 确定性序列化：递归排序 key、跳过 undefined、区分类型。
 *
 * 不能用 `JSON.stringify(v, Object.keys(v).sort())`：数组形式的 replacer 是
 * **递归作用于所有层级**的属性白名单，用顶层 key 生成的白名单会把嵌套对象里
 * 的字段静默剔除出哈希输入 —— 两条内容不同的记录会算出同一个 hash。
 */
function canonicalize(v: unknown): string {
	if (v === null || v === undefined) return "null";
	if (typeof v !== "object") return JSON.stringify(v);
	if (Array.isArray(v)) return `[${v.map(canonicalize).join(",")}]`;
	const obj = v as Record<string, unknown>;
	const keys = Object.keys(obj)
		.filter((k) => obj[k] !== undefined)
		.sort();
	return `{${keys.map((k) => `${JSON.stringify(k)}:${canonicalize(obj[k])}`).join(",")}}`;
}

function sha256(s: string): string {
	return createHash("sha256").update(s, "utf8").digest("hex");
}

/** 按白名单取字段并截断长文本，杜绝调用方污染链字段或写出超长行 */
function pickInput(input: AuditInput): AuditInput {
	const out: Record<string, unknown> = {};
	for (const key of INPUT_KEYS) {
		const v = input[key];
		if (v === undefined) continue;
		out[key] = TEXT_KEYS.has(key) && typeof v === "string" ? truncate(v) : v;
	}
	return out as unknown as AuditInput;
}

function truncate(s: string): string {
	return s.length <= MAX_TEXT ? s : `${s.slice(0, MAX_TEXT)}…[截断 ${s.length - MAX_TEXT} 字符]`;
}

/**
 * 锁原语统一走 src/kernel-lock.ts（W12-r2）：内核持有、进程死亡自动释放的独占锁，
 * 判定唯一依据是「能否取得锁」。锁文件为 `<审计文件>.lock.sqlite`（node:sqlite 库），
 * holder 表里的 pid/hostname/nonce/startedAt 只作诊断元数据。
 *
 * W12-r3/r4：失锁检测接入写入与健康判定 —— append 前、healthy、checkWritable 均调用
 * stillHeld()（stat inode 比对）；**一经失锁永久粘滞**：#lockLost 置位后不再复查
 * stillHeld，append/checkWritable 恒抛 AuditLockLostError、healthy 恒 false —— 即使
 * 原锁文件（同 inode 同 nonce）被放回原路径也不复活，否则旧实例会按内存里的旧链头
 * 写出分叉链（round-4 评审指出的复活洞）。依赖审计的操作随之 fail-closed：网关
 * readyz/工具门、modelgw/gitproxy healthz。这不豁免运维纪律：不得删除活实例的锁文件。
 *
 * 旧版锁文件（`gateway.lock`、`<审计文件>.lock`）对新版无效：新版**不读取**它们，
 * 也不会被它们阻塞；升级前提是旧实例已全部停机，确认后可人工删除。只有当非 SQLite
 * 内容被放到新锁路径 `*.lock.sqlite` 上时，取锁才会按 corrupt 固定类别拒绝。
 */

/**
 * 只读文件尾部，避免重启时把整份审计日志读进内存。
 * 窗口内找不到换行时逐步扩窗：条目字段虽已截断，仍不该由窗口大小决定能否启动。
 */
function readLastEntry(path: string): AuditEntry | null {
	const size = statSync(path).size;
	if (size === 0) return null;
	const fd = openSync(path, "r");
	try {
		for (let window = Math.min(size, 64 * 1024); ; window = Math.min(size, window * 4)) {
			const buf = Buffer.alloc(window);
			const read = readSync(fd, buf, 0, window, size - window);
			const text = buf.subarray(0, read).toString("utf8");
			const lines = text.split("\n").filter(Boolean);
			// 窗口未覆盖整个文件且没看到换行，说明最后一行比窗口还长
			if (lines.length <= 1 && window < size) continue;
			const last = lines.at(-1);
			if (!last) return null;
			try {
				return JSON.parse(last) as AuditEntry;
			} catch {
				// 崩溃可能留下半行。这里刻意不跳过：静默续接会让哈希链断口
				// 变得无法区分于事后删改，而「可完整回放」是对客户的承诺。
				throw new Error(`审计日志尾部损坏，需人工处理后再启动：${path}`);
			}
		}
	} finally {
		closeSync(fd);
	}
}
