// W20-r3 push 保护路径闸 —— 强制点在真实传输边界（git 凭据代理，egress deny-all 下 push 的必经点）。
//
// 背景（codex-protected-paths-residual-round-1/2）：r1 的 bash 命令文本层闸可被别名/包装器/
// refspec/伪造 remote ref/merge/TOCTOU 绕过；r2 把强制点移到代理的 receive-pack 处理路径
// （pack 全量落盘 → **转发上游之前**检测）。round-2 评审指出三类残余洞，r3 补齐：
// ① 最终树相同 ≠ 没有保护内容出站——中间提交新增后删除/修改后还原/merge 历史都能把保护
//    内容藏进历史。r3 用 `git rev-list --parents <新tip> --not <上游 advertised tips>` 枚举
//    **实际新增可达提交**（排除集只来自上游 advertisement，绝不读沙箱 git 状态），对每个
//    新提交相对每个父提交做树差异（根提交对空树；merge 对每个父），与最终树差异取并集。
// ② stdout 超限静默截断会丢尾部路径。r3：输出越限立即标记 overflow 并 SIGKILL 子进程，
//    调用方按 limit-exceeded 拒绝——绝不静默截断。
// ③ 资源边界：单请求总预算 totalBudgetMs 贯穿全部 git 子进程（到期 SIGKILL 即收束）；
//    pack 头对象数上限；index-pack --max-input-size；Linux 上对 index-pack 子进程设
//    ulimit -v/-f（非 Linux 平台如实跳过，见文档残余）；扫描并发上限（超出拒当前请求）。
//    注意：调用方 HTTP body 的压缩字节上限只约束传输字节，**不是解压炸弹防护**——pack 内
//    对象展开由本模块的对象数上限 + index-pack 资源限制 + git 自身实现共同约束，边界如实。
// r4（round-3 评审）：资源失败路径收束——
// ④ git 子进程以 detached 进程组启动：超时/取消/输入失败/越限对**整组** SIGKILL（git 启动
//    的 remote-http 等 helper 孙进程一并收束，不残留、不拖住结算）；结算等待有界
//    （孙进程持有的 stdio 管道不得拖住调用方）。输入侧统一经 stream.pipeline 收束
//    （源文件错误 / child.stdin EPIPE——index-pack 提前退出——都不再触发未捕获 'error'
//    打崩代理进程）。RunGitOpts.signal / ScanReceivePackOpts.signal 把服务器侧客户端断开 /
//    全寿命到期贯穿 advertisement fetch 与全部 git 调用，触发即整组收束、按失败返回。
// ⑤ 单请求预算 = 单调钟（performance.now）**绝对截止点**：advertisement 响应体完整读取
//    计入预算，每次 git 调用前鲜算剩余——不再「响应头返回即扣减、读 body 不计」。
// ⑥ ulimit -f 单位修正为 **512 字节块**（POSIX/dash 语义；r3 误按 KiB 计算导致实际文件
//    上限只有声明的一半）；ulimit 设置失败必须拒绝（&& 链接 exec，git 不在设置失败时启动）。
// r5（round-4 评审）：三个失败分支收口——
// ⑦ 直接 git 进程已退出 ≠ 组已空：git 启动的 helper 孙进程可能仍持有继承管道，r4 的
//    组杀/结算会泄漏后代。r5 曾以 kill(-pgid,0) 探测 + 「组消失」确认收束，并声明「探测即
//    所有权校验」——r6 评审证伪该声明（探测成功无法区分同数值 PGID 的新旧组，存在复用
//    窗口误杀面）；机制已由 r6 的常驻组长取代（见 ⑨）。
// ⑧ totalBudgetMs 省略（无限截止点）时不建逐 chunk 预算 race——Infinity 传 setTimeout 会被
//    钳成 1ms（TimeoutOverflowWarning）并把正常慢 body 误拒；advertisement 单次 10s 超时仍生效。
// r6（round-5 评审，P2×2）——
// ⑨ 组身份由**常驻组长**持有：git 以 detached /bin/sh 组长的**子进程**（非 exec）运行，
//    退出状态经独立 fd（fd3 管道）单行回报；组长随后关闭自身 stdout/stderr/fd3 写端并
//    常驻（r7 起为 fd4 控制管道上的内建 read，见 ⑪），直到父进程结算。组长未被回收 ⇒
//    PGID 在整个可发信号窗口内不可能被复用：结算 = 始终对整组 SIGKILL → 等待组长 exit
//    被 Node 回收（KILL_SETTLE_MS 仅为事件循环卡顿的有界兜底）→ 才解除组身份。stdout/
//    stderr 仍按原有界读取；ulimit 包装放在组长内 git 之前（&&）；不依赖任何 kill(-pgid,0)
//    探测。
// ⑩ 定时器钳制：所有 setTimeout 时长经 min(值, 2^31-1)——超大有限预算（如 totalBudgetMs=
//    2^32）不再被 Node 钳成 1ms（TimeoutOverflowWarning）误拒（⑧ 只修了 Infinity）。
// r7（round-6 评审，P2×2，W20 最后修复轮）——
// ⑪ 组长回报状态后**不 fork 任何外部进程**：常驻机制从 `while sleep 86400`（fork 外部命令，
//    与父进程组杀存在 fork 竞态——评审实测 macOS 批量快速调用后残留 PPID=1 孤儿 sleep）改为
//    shell 内建 `read _ <&4`，阻塞在父进程持有写端的控制管道（fd4）上；父进程结算 = 整组
//    SIGKILL → 关闭控制管道写端兜底（组长 read 得 EOF 自行退出）→ 等组长 exit 回收。
// ⑫ 组长被外部单独击杀的形态**不再声称代码层收束**：执行器仍按失败结算并释放扫描名额，
//    但组长死后在途的 git/helper 可能遗留至自身超时/上游断开；对旧 PGID 的盲组杀有复用
//    竞态（r5 评审证伪探测逻辑的同一依据），不加监督层——如实列为残余（触发前提需在
//    gitproxy 容器内单独外杀 /bin/sh，租户沙箱在不同 Pod 无此能力；部署侧 Pod 重启/资源
//    上限兜底），见 docs/implementation/protected-paths-residual.md §2。
//
// 检测语义（对每条 ref 更新）：
// - 基线只信上游：代理自身凭据 GET 上游 info/refs（v1 advertisement）；
//   ref 更新基线 = 上游该 ref OID；ref 创建（old=0）基线 = 上游默认分支（symref=HEAD:），
//   上游无默认分支/空仓库（合法 unborn advertisement：全零 OID + `capabilities^{}`）→ 空树。
// - ref 删除（new=0）：不发送内容，跳过内容检测。
// - 对象复核：pack 落盘后在代理侧临时 bare 仓库 index-pack --stdin --fix-thin（基线对象先
//   fetch 取入；thin 缺对象 → fail-closed）。
// - 路径枚举 = 每命令 (基线 commit, 新 tip commit) 树差异 ∪ 每个新增提交相对每个父提交的
//   树差异（`git diff-tree -r --no-commit-id --name-status -z`，两树形式——merge 的合并结果
//   由 tip 差异覆盖，历史提交各自与父比较；单提交形式对 merge 输出为空，禁用）。
//   不启用 -M：重命名按 D+A 两路径出现（无遗漏方向）。
// - 匹配前路径归一化与 policy 同一实现（normalizePath），审计保留原始路径。
// - 命中 → 拒绝（固定类别 protected-paths + 命中路径进审计/响应体）。W22 起拒绝同时携带
//   **绑定精确推送内容**的三元组集（每条 ref 命令的 refname + 上游当前 OID + newOid，含删除
//   命令）供审批记录绑定；代理侧不做审批决策本身（经网关审批 registry，见
//   push-approval.ts 与 docs/implementation/protected-push-approval.md）。
// - 解析失败 / 超限 / 上游不可达 / index-pack 或 diff 失败 / 越限 → fail-closed 拒绝。
//
// 资源边界：pack 落盘沿用调用方既有 ByteBudget/全寿命 deadline（本模块不重复计数）；扫描侧
// totalBudgetMs 贯穿全部子进程；临时目录 mkdtemp + finally 必清理；原始内容不进日志/审计。
import { spawn } from "node:child_process";
import { createReadStream, mkdtempSync, rmSync } from "node:fs";
import { open } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { pipeline } from "node:stream";
import { deriveProtectedTargets, UNCOVERED_WILDCARD } from "../gateway/protected-mounts.ts";
import { normalizePath, pathGlobToRegex } from "../policy/glob.ts";
import { isSha1 } from "./grants.ts";
import type { PktCommand } from "./receive-pack.ts";

/** git 里「空树」的固定 SHA-1（SHA-1 仓库恒定值）；根提交/空仓库基线的树差异用它 */
export const EMPTY_TREE_SHA = "4b825dc642cb6eb9a060e54bf8d69288fbee4904";
const ZERO_SHA = "0".repeat(40);
/** advertisement 响应体上限（refs 数量异常巨大的仓库按异常源 fail-closed） */
export const ADVERTISEMENT_MAX_BYTES = 16 * 1024 * 1024;
/** advertisement fetch 预算（同时受单请求总预算钳制） */
const ADVERTISEMENT_TIMEOUT_MS = 10_000;
/** 单次 push 参与内容检测的 ref 命令数上限（正常 push 个位数；超出按异常 fail-closed） */
export const MAX_SCANNED_COMMANDS = 50;
/** 基线 fetch 去重后的上限（与命令数上限同数量级） */
const MAX_BASELINES = 50;
/** fetch 的上游 tips 总上限（基线 + 历史排除集；超出部分不 fetch——漏排除只会造成
 * 保守方向的误报（多扫提交），不造成漏检；如实入文档残余） */
const MAX_FETCHED_TIPS = 64;
/** 历史枚举的新增提交数上限（空仓库首推大历史等形态；超出按异常 fail-closed） */
export const MAX_DIFF_COMMITS = 2_000;
/** diff 枚举路径数上限：超出按异常 fail-closed（不把海量仓库 push 变成无界枚举） */
export const MAX_DIFF_PATHS = 50_000;
/** pack 头对象数上限（index-pack 内存随对象数增长；超出按异常 fail-closed） */
export const MAX_PACK_OBJECTS = 200_000;
/** 扫描并发上限（同时进行的 push 内容扫描；超出立即拒绝当前请求，不排队） */
export const MAX_CONCURRENT_PUSH_SCANS = 4;
/** 单次 git 调用默认预算（同时受 totalBudgetMs 钳制） */
export const DEFAULT_PUSH_GATE_GIT_TIMEOUT_MS = 30_000;
/** 单次 git stdout 上限（diff/rev-list 枚举输出 ≤路径上限×路径长度，4MiB 足够且防无界） */
const GIT_STDOUT_MAX_BYTES = 4 * 1024 * 1024;
/** Linux 上 index-pack 子进程的地址空间上限（KiB；ulimit -v 单位即 KiB）——解析不受信 pack 的单请求内存边界 */
export const INDEX_PACK_ADDRESS_SPACE_KIB = 512 * 1024;
/** index-pack 落盘文件上限在 pack 字节数之上留的余量（idx/元数据） */
export const INDEX_PACK_FILE_SLACK_BYTES = 16 * 1024 * 1024;
/** ulimit -f 的 POSIX 单位 = 512 字节块（Debian dash 遵循；r3 曾误按 KiB 计算导致上限减半） */
export const ULIMIT_F_BLOCK_BYTES = 512;
/** 组长 exit 等待的有界兜底：SIGKILL 下组长立即退出，此窗口只在事件循环卡顿时兜底
 *  （不声称每次返回都已确认组长回收——如实措辞）；孙进程持有的 stdio 管道不得拖住结算 */
const KILL_SETTLE_MS = 1_000;
/** Node setTimeout 上限（有符号 32 位毫秒）：更大的有限预算必须钳制——Node 会把更大值钳成
 *  1ms 并发 TimeoutOverflowWarning（r5 修了 Infinity，r6 修超大有限值，如 totalBudgetMs=2^32） */
const TIMER_MAX_MS = 2 ** 31 - 1;
const clampTimerMs = (ms: number): number => (ms > TIMER_MAX_MS ? TIMER_MAX_MS : ms);
/** 常驻组长脚本（POSIX）："$@" = git + args，以组长**子进程**运行（非 exec）；git 退出后经
 *  fd3 单行回报十进制退出状态（128+n = 信号死亡），随后组长关闭自身 stdout/stderr/fd3 写端
 *  并阻塞在控制管道（fd4，写端只在父进程）上的 shell 内建 read——r7 起组长在回报状态后
 *  **不 fork 任何外部进程**（旧的 `while sleep 86400` 与父进程组杀存在 fork 竞态，评审实测
 *  macOS 批量快速调用残留 PPID=1 孤儿 sleep），直到父进程结算：整组 SIGKILL，控制管道写端
 *  关闭为兜底（组长 read 得 EOF 自行退出）。3<&- 保证 fd3 写端只归组长（git/helper 不
 *  持有）；4<&- 同理保证控制管道读端只归组长；stdin 先存到 fd5（GIT_LEADER_PRELUDE）再
 *  显式接回——异步命令的 stdin 会先被指到 /dev/null，之后才做重定向，所以 <&0 在 dash
 *  （Debian 的 /bin/sh，控制面镜像即是）下接回的仍是 /dev/null，index-pack 读到空输入、
 *  每次 push 都被拒。limits（Linux）在 git 之前以 && 链接：设置失败 → 后台子链非零退出 →
 *  wait 回报非零 → git 不启动。 */
const GIT_LEADER_PRELUDE = "exec 5<&0; ";
const GIT_LEADER_SCRIPT =
	'"$@" <&5 3<&- 4<&- 5<&- & p=$!; exec 5<&-; wait "$p"; st=$?; printf \'%s\\n\' "$st" >&3; exec 1>&- 2>&- 3>&-; read _ <&4';

/** 固定失败类别（直接进审计/错误信息，不含客户端可控原文） */
export type PushGateFailCategory =
	| "advertisement-fetch-failed"
	| "advertisement-parse-failed"
	| "baseline-unknown"
	| "index-pack-failed"
	| "diff-failed"
	| "limit-exceeded"
	| "git-timeout"
	| "git-unavailable"
	| "internal-error";

export type PushVerdict =
	| { verdict: "allow" }
	| { verdict: "reject"; category: "protected-paths"; paths: string[]; refs: PushRefTriple[] }
	| { verdict: "reject"; category: PushGateFailCategory };

/** W22 审批绑定的单条 ref 三元组：refname + **上游当前 OID**（advertisement 里该 ref 的值；
 * 上游无此 ref = 全零；基线移动即失配）+ newOid（删除命令 = 全零）。全部命令（含删除）按
 * refname 排序后参与审批记录绑定与重试比对。 */
export interface PushRefTriple {
	refname: string;
	upstreamOid: string;
	newOid: string;
}

export interface PushGateGlobs {
	src: string;
	re: RegExp;
}

/**
 * 从 policy 文本派生 push 闸要匹配的通配符 deny 条目（与挂载展开同一分类，单一来源）。
 * 确定性目标不在列：它们自 launch 起 RO 挂载（沙箱 FS 面），且其路径变化同样会被
 * 确定性基线 diff 枚举——这里只补「无 FS 面」的通配符类。策略形状非法时抛错（fail-closed）。
 */
export function derivePushGateGlobs(policyText: string): string[] {
	const { uncovered } = deriveProtectedTargets(policyText);
	return uncovered.filter((u) => u.reason === UNCOVERED_WILDCARD).map((u) => u.glob);
}

/** 编译 glob 源串（policy 同一匹配器）；与 derivePushGateGlobs 配对使用 */
export function compilePushGateGlobs(globs: string[]): PushGateGlobs[] {
	return globs.map((src) => ({ src, re: pathGlobToRegex(src) }));
}

export interface UpstreamAdvertisement {
	/** 上游当前 ref → OID（含 HEAD 本体若有）；不含 peeled `^{}` 行 */
	refs: Map<string, string>;
	/** HEAD symref 指向的分支 refname（caps 的 symref=HEAD:refs/...）；缺席为 undefined */
	defaultBranch?: string;
	/** 合法 unborn advertisement（空仓库：全零 OID + `capabilities^{}`），refs 为空 */
	unborn: boolean;
}

/** advertisement refname 的形状尺：refs/ 下的普通字符，或字面 HEAD（fetch refspec 的 argv 注入面封死） */
const AD_REFNAME_RE = /^refs\/[A-Za-z0-9._/+-]+$/;
const isAdRefname = (r: string): boolean => r === "HEAD" || AD_REFNAME_RE.test(r);

/**
 * 解析上游 upload-pack advertisement（v1：`# service=...` 行 + flush + `<oid> <ref>\0caps` + flush）。
 * 形状异常（含 v2 突变、无 flush、OID 非法）→ null（调用方 fail-closed）。
 * 空仓库的合法 unborn 形态 = 首条 `<全零 OID> capabilities^{}\0caps` → unborn=true（refs 空）；
 * 其余任何全零 OID（配普通 refname）仍非法 → null。
 */
export function parseAdvertisement(body: Buffer, fatalUtf8: TextDecoder): UpstreamAdvertisement | null {
	const refs = new Map<string, string>();
	let defaultBranch: string | undefined;
	let unborn = false;
	let i = 0;
	let first = true;
	// service 头（有 service 参数的 smart 响应）：单 pkt + flush
	if (body.length >= 4) {
		const len = parseInt(body.toString("latin1", 0, 4), 16);
		if (!Number.isNaN(len) && len >= 4 && i + len <= body.length) {
			let head: string;
			try {
				head = fatalUtf8.decode(body.subarray(4, Math.min(len, i + len)));
			} catch {
				return null;
			}
			if (head.startsWith("# service=")) {
				i = len;
				if (body.toString("latin1", i, i + 4) !== "0000") return null;
				i += 4;
			}
		}
	}
	for (;;) {
		if (i + 4 > body.length) return null; // 未见 flush 的截断体
		const lenHex = body.toString("latin1", i, i + 4);
		if (lenHex === "0000") break; // advertisement 结束 flush
		const len = parseInt(lenHex, 16);
		if (!Number.isInteger(len) || len < 4 || len > 65524 || i + len > body.length) return null;
		let line: string;
		try {
			line = fatalUtf8.decode(body.subarray(i + 4, i + len));
		} catch {
			return null;
		}
		i += len;
		line = line.endsWith("\n") ? line.slice(0, -1) : line;
		let caps = "";
		const nul = line.indexOf("\0");
		if (nul >= 0) {
			caps = line.slice(nul + 1);
			line = line.slice(0, nul);
		}
		const sp = line.indexOf(" ");
		if (sp <= 0) return null;
		const oid = line.slice(0, sp);
		const refname = line.slice(sp + 1);
		if (!isSha1(oid)) return null;
		if (first) {
			// symref=HEAD:refs/heads/main 在首条 caps 里（空格分隔）
			const sym = caps.split(" ").find((c) => c.startsWith("symref=HEAD:"));
			if (sym) {
				const target = sym.slice("symref=HEAD:".length);
				if (AD_REFNAME_RE.test(target)) defaultBranch = target;
			}
			// 空仓库的合法 unborn advertisement：全零 OID + 字面 capabilities^{}（严格识别，
			// 只此形态放行；零 OID 配任何普通 refname 仍非法）
			if (oid === ZERO_SHA) {
				if (refname !== "capabilities^{}") return null;
				unborn = true;
				first = false;
				continue;
			}
			first = false;
		} else if (oid === ZERO_SHA) {
			return null; // unborn 行只允许出现为首条
		}
		if (refname.endsWith("^{}")) continue; // annotated tag 的 peeled 行
		if (!isAdRefname(refname)) return null;
		refs.set(refname, oid);
	}
	return { refs, defaultBranch, unborn };
}

/** index-pack 子进程的 Linux 资源限制（ulimit；非 Linux 平台由 defaultRunGit 跳过） */
export interface GitRunLimits {
	/** ulimit -v，单位 KiB */
	addressSpaceKib: number;
	/** ulimit -f，单位 **512 字节块**（POSIX；见 indexPackFileLimits）；缺省不设（不限落盘文件大小） */
	fileSizeBlocks512?: number;
}

/** pack 字节上限 → index-pack 资源限制（-f 以 512 字节块计，含 idx 余量）。单一实现，
 *  闸调用点与镜像内限额验证测试共用，防单位漂移。 */
export function indexPackFileLimits(maxPackBytes: number | undefined): GitRunLimits {
	return {
		addressSpaceKib: INDEX_PACK_ADDRESS_SPACE_KIB,
		...(maxPackBytes !== undefined
			? { fileSizeBlocks512: Math.ceil((maxPackBytes + INDEX_PACK_FILE_SLACK_BYTES) / ULIMIT_F_BLOCK_BYTES) }
			: {}),
	};
}

export interface RunGitOpts {
	cwd: string;
	timeoutMs: number;
	extraEnv?: Record<string, string>;
	stdinPath?: string;
	limits?: GitRunLimits;
	/** 取消信号（服务器侧客户端断开/全寿命到期）：触发即整组 SIGKILL 并按失败返回 */
	signal?: AbortSignal;
}

export type RunGitResult = {
	code: number;
	stdout: Buffer;
	stderr: Buffer;
	timedOut: boolean;
	/** stdout 越限：子进程已被 SIGKILL，stdout 不完整——调用方必须按失败处理，不得解析 */
	overflow: boolean;
};

export type RunGit = (args: string[], opts: RunGitOpts) => Promise<RunGitResult>;

/** 缺省 git 执行器（r7：常驻组长持有组身份，回报后零 fork）：POSIX 上 spawn detached /bin/sh 组长，git 以
 * 组长**子进程**（非 exec）运行、退出状态经 fd3 单行回报，组长回报后关闭自身写端并阻塞在
 * 父进程持有写端的控制管道（fd4）上的内建 read，直到父进程结算——组长未回收 ⇒ PGID 整个
 * 可发信号窗口不可能复用，组杀始终指向本调用（不使用 kill(-pgid,0) 探测——探测无法区分
 * 同数值 PGID 的新旧组）；结算 = 整组 SIGKILL → 关控制管道写端兜底 → 等组长 exit 回收。
 * stdout 有界且**越限
 * 即失败**、stderr 只保 16 段尾迹、不进日志；stdinPath 给定时经 stream.pipeline 把文件内容
 * 喂给子进程（源错误/child.stdin EPIPE 均统一收束为失败结果，不触发未捕获 'error' 打崩进程）。
 * limits 给定且平台为 Linux 时在组长脚本内、git 之前以 && 链设置 ulimit（-v KiB / -f 512
 * 字节块）：设置失败 → 后台子链非零退出 → wait 回报非零 → git 不启动；args 经 "$@" 直传
 * execve，不经 shell 再解析；非 Linux 平台跳过 ulimit（边界如实入文档）。win32 无组长（无
 * /bin/sh 与进程组语义）：直连 git、close 结算——本仓库部署/测试面均为 POSIX。 */
export const defaultRunGit: RunGit = (args, opts) =>
	new Promise((resolve) => {
		const env: Record<string, string> = {
			PATH: process.env.PATH ?? "/usr/local/sbin:/usr/local/bin:/usr/sbin:/usr/bin:/sbin:/bin",
			// git 行为锚定：不读宿主/系统配置（部署面 gitconfig 不得影响闸语义）、永不交互凭据
			HOME: opts.cwd,
			GIT_CONFIG_NOSYSTEM: "1",
			GIT_CONFIG_GLOBAL: "/dev/null",
			GIT_TERMINAL_PROMPT: "0",
			LC_ALL: "C",
			...(opts.extraEnv ?? {}),
		};
		const posix = process.platform !== "win32";
		const limitParts: string[] =
			opts.limits && process.platform === "linux"
				? [
						`ulimit -v ${Math.floor(opts.limits.addressSpaceKib)}`,
						...(opts.limits.fileSizeBlocks512 !== undefined ? [`ulimit -f ${Math.floor(opts.limits.fileSizeBlocks512)}`] : []),
					]
				: [];
		const file = posix ? "/bin/sh" : "git";
		const argv = posix
			? ["-c", `${GIT_LEADER_PRELUDE}${limitParts.length > 0 ? `${limitParts.join(" && ")} && ` : ""}${GIT_LEADER_SCRIPT}`, "sh", "git", ...args]
			: args;
		// detached：组长即进程组长（pgid==pid），组身份由常驻组长持有，超时/取消可对整组
		// SIGKILL（含 git 启动的 helper 孙进程）；fd3 = 状态回报（组长→父），fd4 = 控制管道
		//（父→组长，写端只在父进程——结算兜底关闭后组长 read 得 EOF 自行退出）
		const child = spawn(file, argv, {
			cwd: opts.cwd,
			env,
			detached: posix,
			stdio: [opts.stdinPath ? "pipe" : "ignore", "pipe", "pipe", ...(posix ? (["pipe", "pipe"] as const) : [])],
		});
		const stdout: Buffer[] = [];
		const stderr: Buffer[] = [];
		let outLen = 0;
		let overflow = false;
		let settled = false;
		let settleStarted = false;
		/** 首个失败原因（timeout/abort/overflow/input）；置定后正常结算路径让位于失败结算 */
		let killReason: "timeout" | "abort" | "overflow" | "input" | null = null;
		/** fd3 回报的 git 退出状态（十进制；128+n = 信号死亡）；形状异常按 -1（fail-closed） */
		let exitStatus: number | null = null;
		/** stdout EOF = 写端全关（组长回报状态后已关自身写端）→ 正常路径 stdout 完整 */
		let stdoutEnded = false;
		/** 组长已被回收（exit 事件）→ 组身份解除，此后绝不再按旧 PGID 发组信号 */
		let leaderGone = false;
		let settleTimer: ReturnType<typeof setTimeout> | undefined;
		const detachStdio = (): void => {
			// 孙进程可能仍持有管道：销毁我方端，不把结算等待悬挂在孙进程存活上
			child.stdout?.destroy();
			child.stderr?.destroy();
			child.stdin?.destroy();
			child.stdio[3]?.destroy(); // fd3 状态通道
			child.stdio[4]?.destroy(); // fd4 控制管道（r7）
		};
		/** 失败路径的 stdout 本就不参与判定；正常路径的 stdout 在 EOF 后才结算（读全） */
		const resultOf = (reason: "timeout" | "abort" | "overflow" | "input"): RunGitResult => ({
			code: exitStatus !== null ? exitStatus : -1,
			stdout: Buffer.concat(stdout),
			stderr: Buffer.concat(stderr),
			timedOut: reason === "timeout" || reason === "abort", // 取消按超时同口径失败（调用方 fail-closed）
			overflow: reason === "overflow",
		});
		const finish = (r: RunGitResult): void => {
			if (settled) return;
			settled = true;
			clearTimeout(timer);
			if (settleTimer !== undefined) {
				clearTimeout(settleTimer);
				settleTimer = undefined;
			}
			opts.signal?.removeEventListener("abort", onAbort);
			detachStdio();
			resolve(r);
		};
		const killGroup = (): void => {
			if (child.pid === undefined) return;
			if (!posix || leaderGone) {
				try { child.kill("SIGKILL"); } catch { /* 已退出 */ }
				return;
			}
			// 组长常驻未被回收 ⇒ PGID 必属本调用（不可能复用），整组 SIGKILL 始终安全
			try {
				process.kill(-child.pid, "SIGKILL"); // 负 pid = 整组（组长 + git + helper 孙进程）
			} catch {
				try { child.kill("SIGKILL"); } catch { /* 已退出 */ }
			}
		};
		// r6/r7：统一结算 = 整组 SIGKILL → 关闭控制管道写端兜底 → 等组长 exit 被 Node 回收 →
		// 才解除组身份并返回。SIGKILL 下组长立即退出，exit 等待正常毫秒级完成；KILL_SETTLE_MS
		// 只是事件循环卡顿的有界兜底（如实措辞：不声称每次返回都已确认组长回收）。控制管道
		// 兜底覆盖「组长仍存活但组杀未覆盖」的窗口：read 得 EOF 后组长自行退出、不 fork 任何
		// 外部进程（r7 ⑪）。组长已被外部单独击杀（罕见形态，r7 ⑫）→ 所有权已随回收解除，只
		// 对直接句柄收尾、立即结算，绝不再按旧 PGID 发组信号（盲组杀有复用竞态）；此时在途
		// 后代可能遗留至自身超时/上游断开——如实残余，部署侧兜底，见 §2 文档。
		const settle = (r: RunGitResult): void => {
			if (settleStarted) return;
			settleStarted = true;
			killGroup();
			child.stdio[4]?.destroy(); // r7：控制管道写端兜底（正常路径组杀已终结组长，幂等收尾）
			if (leaderGone) {
				finish(r);
				return;
			}
			child.once("exit", () => finish(r));
			settleTimer = setTimeout(() => finish(r), KILL_SETTLE_MS);
		};
		const killAndFinish = (reason: "timeout" | "abort" | "overflow" | "input"): void => {
			if (killReason === null) killReason = reason;
			settle(resultOf(killReason));
		};
		const onAbort = (): void => killAndFinish("abort");
		if (opts.signal) {
			if (opts.signal.aborted) onAbort();
			else opts.signal.addEventListener("abort", onAbort, { once: true });
		}
		// r6 P2：超 2^31-1 的有限预算也要钳制（Node 对更大值钳成 1ms + TimeoutOverflowWarning）
		const timer = setTimeout(() => killAndFinish("timeout"), clampTimerMs(opts.timeoutMs));
		if (opts.stdinPath) {
			// r4 P1：输入侧统一收束——源文件错误、child.stdin EPIPE（index-pack 对有界畸形 pack
			// 提前退出）都进 pipeline 回调；杀组后按失败结算，绝不把 'error' 事件打崩代理进程
			void pipeline(createReadStream(opts.stdinPath), child.stdin!, (err) => {
				if (err && !settled) killAndFinish("input");
			});
		}
		// r6：正常结算 = git 退出状态（fd3）+ stdout EOF 齐备 → stdout 完整、code = git 退出状态
		//（与旧 close 口径一致）。状态与 EOF 分属两条管道，到达顺序无保证——任一到达都重查。
		// 组长常驻期间若写端全关但状态不可得（组长被外部击杀的罕见形态）→ 立即按失败结算，
		// 不等 timeout；此时组身份已解除，settle 内不再按旧 PGID 组杀。
		const tryNormalSettle = (): void => {
			if (settled || killReason !== null) return;
			if (exitStatus !== null && stdoutEnded) {
				settle({ code: exitStatus, stdout: Buffer.concat(stdout), stderr: Buffer.concat(stderr), timedOut: false, overflow: false });
				return;
			}
			if (stdoutEnded && leaderGone) killAndFinish("input"); // r7 ⑫：含组长被外杀形态（如实残余见文档）
		};
		child.stdout!.on("data", (c: Buffer) => {
			if (overflow) return;
			if (outLen + c.length > GIT_STDOUT_MAX_BYTES) {
				// r3 P1：越限即失败——标记 overflow + 整组 SIGKILL，绝不静默截断后半段输出
				overflow = true;
				killAndFinish("overflow");
				return;
			}
			outLen += c.length;
			stdout.push(c);
		});
		child.stdout!.on("end", () => {
			stdoutEnded = true;
			tryNormalSettle();
		});
		child.stderr!.on("data", (c: Buffer) => {
			if (stderr.length < 16) stderr.push(c); // 仅保少量尾迹供 debug，不进审计
		});
		if (posix && child.stdio[3]) {
			// fd3 单行十进制状态回报（组长在 git 退出后写入；正常 ≤4 字节，超长无换行/越界 → -1）
			let statusBuf = Buffer.alloc(0);
			child.stdio[3].on("data", (c: Buffer) => {
				if (exitStatus !== null) return;
				statusBuf = Buffer.concat([statusBuf, c]);
				const nl = statusBuf.indexOf(0x0a);
				if (nl < 0) {
					if (statusBuf.length > 64) {
						exitStatus = -1;
						tryNormalSettle();
					}
					return;
				}
				const n = Number.parseInt(statusBuf.subarray(0, nl).toString("latin1").trim(), 10);
				exitStatus = Number.isInteger(n) && n >= 0 && n <= 255 ? n : -1;
				tryNormalSettle();
			});
		}
		child.on("error", () => {
			finish({ code: -1, stdout: Buffer.alloc(0), stderr: Buffer.alloc(0), timedOut: false, overflow: false });
		});
		child.on("exit", () => {
			leaderGone = true; // 组长回收：组身份解除（此后组杀只走直接句柄分支）
			tryNormalSettle(); // stdout EOF 可能先到：这里不重查，外杀形态就要等到 timeout
		});
		child.on("close", (code) => {
			// POSIX：close ⊆（stdout end + 组长 exit），tryNormalSettle 已覆盖，此处仅 win32 直连
			// git 的正常结算（无组长形态：code 取 close 退出码）
			if (!posix) {
				finish({ code: code ?? -1, stdout: Buffer.concat(stdout), stderr: Buffer.concat(stderr), timedOut: killReason === "timeout" || killReason === "abort", overflow });
			}
		});
	});

export interface ScanReceivePackOpts {
	commands: PktCommand[];
	/** 已按调用方 ByteBudget/deadline 落盘的完整 receive body（命令区+flush+PACK） */
	packPath: string;
	globs: PushGateGlobs[];
	advertisementUrl: string;
	/** 上游 Basic 凭据（代理持有，永不进沙箱）；无凭据上游为 null */
	upstreamAuthHeader: string | null;
	fetchImpl: typeof fetch;
	signalTimeoutImpl: (ms: number) => AbortSignal;
	runGit?: RunGit;
	/** 临时目录基座（缺省 os.tmpdir()；容器内由挂载的 emptyDir 承载） */
	tmpRoot?: string;
	gitTimeoutMs?: number;
	/** 本请求扫描总预算 ms（从请求全寿命 deadline 折算；单调钟绝对截止点贯穿 advertisement
	 *  完整读取与全部 git 子进程，到期即失败收束） */
	totalBudgetMs?: number;
	/** 取消信号（服务器侧客户端断开/全寿命到期）：触发即收束在途 git 进程组并按失败返回 */
	signal?: AbortSignal;
	/** pack 字节上限（调用方 body 预算同源；转成 index-pack --max-input-size） */
	maxPackBytes?: number;
}

/** 模块级扫描并发计数（同进程内所有 scanReceivePack 共享；超出 MAX_CONCURRENT_PUSH_SCANS 立即拒） */
let activeScans = 0;

/**
 * 一次 push 的内容检测（见模块头注释）。全部失败路径 fail-closed（reject + 固定类别），
 * 临时目录必清理；上游零写入由调用方保证（拒绝时不发起上游 fetch）。
 */
export async function scanReceivePack(opts: ScanReceivePackOpts): Promise<PushVerdict> {
	if (opts.globs.length === 0) return { verdict: "allow" }; // 策略无通配符 deny 条目：闸惰性
	const toScan = opts.commands.filter((c) => c.newSha !== ZERO_SHA);
	if (toScan.length === 0) return { verdict: "allow" }; // 纯删除：无内容出站
	if (toScan.length > MAX_SCANNED_COMMANDS) return { verdict: "reject", category: "limit-exceeded" };
	if (activeScans >= MAX_CONCURRENT_PUSH_SCANS) return { verdict: "reject", category: "limit-exceeded" };
	const budget = opts.totalBudgetMs ?? Number.POSITIVE_INFINITY;
	if (!(budget > 0)) return { verdict: "reject", category: "git-timeout" }; // 预算已尽：不触上游
	if (opts.signal?.aborted) return { verdict: "reject", category: "git-timeout" }; // 已取消：不触上游
	const gitTimeoutMs = opts.gitTimeoutMs ?? DEFAULT_PUSH_GATE_GIT_TIMEOUT_MS;
	const fatalUtf8 = new TextDecoder("utf-8", { fatal: true });
	activeScans++;
	try {
		// r4 P2：单调钟绝对截止点（非逐 await 累减）——advertisement 响应体完整读取、解析、
		// 文件操作全部计入，每次调用前鲜算剩余
		return await scanInner(opts, toScan, performance.now() + budget, gitTimeoutMs, fatalUtf8);
	} finally {
		activeScans--;
	}
}

async function scanInner(
	opts: ScanReceivePackOpts,
	toScan: PktCommand[],
	deadlineMono: number,
	gitTimeoutMs: number,
	fatalUtf8: TextDecoder,
): Promise<PushVerdict> {
	// 单调钟毫秒取整（floor，保守）：整毫秒余量既满足 AbortSignal.timeout/setTimeout 的整数
	// delay 要求，也不会用已不足 1ms 的残余启动新的有界操作
	const remainingMs = (): number => Math.floor(deadlineMono - performance.now());
	const aborted = (): boolean => opts.signal?.aborted === true;
	const fail = (category: PushGateFailCategory): PushVerdict => ({ verdict: "reject", category });

	// ── 0) pack 头形状：魔数/版本/对象数上限（fail-fast，不触上游；对象展开的资源边界之一） ──
	try {
		const fh = await open(opts.packPath, "r");
		try {
			const hdr = Buffer.alloc(12);
			const { bytesRead } = await fh.read(hdr, 0, 12, 0);
			const objects = bytesRead === 12 ? hdr.readUInt32BE(8) : 0;
			if (
				bytesRead !== 12 ||
				hdr.toString("latin1", 0, 4) !== "PACK" ||
				hdr.readUInt32BE(4) < 2 ||
				hdr.readUInt32BE(4) > 3 ||
				// count=0（合法空 pack：指向已有上游对象的 ref 创建）不拒——新 tip 若真缺对象，
				// 由后续 rev-parse fail-closed 兑住；对象数只设上限不设下限。
				objects > MAX_PACK_OBJECTS
			) {
				return fail("limit-exceeded");
			}
		} finally {
			await fh.close().catch(() => {});
		}
	} catch {
		return fail("limit-exceeded");
	}

	// ── 1) 可信基线：上游 advertisement（代理自身凭据） ──
	let advertisement: UpstreamAdvertisement;
	try {
		const adBudget = Math.min(ADVERTISEMENT_TIMEOUT_MS, remainingMs());
		if (!(adBudget > 0) || aborted()) return fail("git-timeout");
		const up = await opts.fetchImpl(opts.advertisementUrl, {
			headers: opts.upstreamAuthHeader ? { authorization: opts.upstreamAuthHeader } : {},
			redirect: "error",
			// r4 P1：服务器侧取消（客户端断开/全寿命到期）与单次预算同收——任一触发即中止 fetch
			signal: opts.signal ? AbortSignal.any([opts.signalTimeoutImpl(adBudget), opts.signal]) : opts.signalTimeoutImpl(adBudget),
		});
		if (up.status !== 200) return { verdict: "reject", category: "advertisement-fetch-failed" };
		if (!up.body) return { verdict: "reject", category: "advertisement-parse-failed" };
		const reader = up.body.getReader();
		const parts: Uint8Array[] = [];
		let size = 0;
		// r4 P2：每个 body chunk 的读取都与剩余预算竞速（慢 body 不再把旧余额带给后续 git 调用）
		// r5 P2：总预算省略（无限截止点）时不建 race——Infinity 传 setTimeout 会被 Node 钳成 1ms
		//（TimeoutOverflowWarning）并把正常慢 body 误拒；advertisement 单次 10s 超时仍生效。
		// r6 P2：超大有限预算（如 totalBudgetMs=2^32）同样钳制到 2^31-1——超过 Node 定时器上限
		// 的值会被钳成 1ms 并发 TimeoutOverflowWarning，更宽松的预算反而立即误拒。钳制后的
		// race 定时器只做预算记账；硬边界仍是 advertisement 单次 10s 的 fetch signal。
		const readChunk = async (): Promise<{ done: boolean; value?: Uint8Array }> => {
			if (!Number.isFinite(deadlineMono)) return reader.read();
			let timer: ReturnType<typeof setTimeout> | undefined;
			try {
				return await Promise.race([
					reader.read(),
					new Promise<never>((_, rej) => {
						timer = setTimeout(() => rej(new Error("advertisement-body-deadline")), clampTimerMs(remainingMs()));
					}),
				]);
			} finally {
				clearTimeout(timer);
			}
		};
		for (;;) {
			if (aborted() || !(remainingMs() > 0)) {
				await reader.cancel().catch(() => {});
				return fail(aborted() ? "advertisement-fetch-failed" : "git-timeout");
			}
			try {
				const { done, value } = await readChunk();
				if (done) break;
				size += value!.length;
				if (size > ADVERTISEMENT_MAX_BYTES) {
					await reader.cancel().catch(() => {});
					return fail("limit-exceeded");
				}
				parts.push(value!);
			} catch {
				await reader.cancel().catch(() => {});
				return fail(aborted() ? "advertisement-fetch-failed" : "git-timeout");
			}
		}
		const parsed = parseAdvertisement(Buffer.concat(parts.map((p) => Buffer.from(p))), fatalUtf8);
		if (!parsed) return { verdict: "reject", category: "advertisement-parse-failed" };
		advertisement = parsed;
	} catch {
		return { verdict: "reject", category: "advertisement-fetch-failed" };
	}

	// ── 2) 每条命令定基线 ──
	interface Baseline {
		refname: string | null; // null = 空树基线（不 fetch）
		sha: string; // advertisement OID 或 EMPTY_TREE_SHA
	}
	const baselines = new Map<string, Baseline>(); // key = refname（命令区已去重）
	for (const cmd of toScan) {
		if (cmd.oldSha === ZERO_SHA) {
			// 创建：默认分支基线；上游无 HEAD symref（含空仓库 unborn）→ 空树（保守：全路径枚举）
			const db = advertisement.defaultBranch;
			const known = db !== undefined && advertisement.refs.has(db);
			baselines.set(cmd.refname, { refname: known ? db! : null, sha: known ? advertisement.refs.get(db!)! : EMPTY_TREE_SHA });
		} else {
			const sha = advertisement.refs.get(cmd.refname);
			if (sha === undefined) return { verdict: "reject", category: "baseline-unknown" }; // 上游无此 ref：基线不可信，fail-closed
			baselines.set(cmd.refname, { refname: cmd.refname, sha });
		}
	}

	const tmpRoot = opts.tmpRoot ?? tmpdir();
	const tmpDir = mkdtempSync(join(tmpRoot, "pushgate-"));
	try {
		const repo = join(tmpDir, "repo");
		// 凭据经 env 注入 http extraHeader（不进 argv、不落盘、不进审计）；<upstream> 占位在下方换成真实 URL
		const gitEnv: Record<string, string> | undefined = opts.upstreamAuthHeader
			? {
					GIT_CONFIG_COUNT: "1",
					GIT_CONFIG_KEY_0: "http.<upstream>.extraHeader",
					GIT_CONFIG_VALUE_0: `Authorization: ${opts.upstreamAuthHeader}`,
				}
			: undefined;
		const runGitImpl = opts.runGit ?? defaultRunGit;
		// 单请求总预算贯穿全部 git 子进程（r4：单调钟绝对截止点每次鲜算剩余）；取消信号在途 →
		// 立即按超时失败；到期/取消对在途子进程整组收束（执行器内实现）。
		const gitCall = async (args: string[], cwd: string, o?: { stdinPath?: string; extraEnv?: Record<string, string>; limits?: GitRunLimits }) => {
			if (aborted() || !(remainingMs() > 0)) return { code: -1, stdout: Buffer.alloc(0), stderr: Buffer.alloc(0), timedOut: true, overflow: false };
			return runGitImpl(args, {
				cwd,
				timeoutMs: Math.min(gitTimeoutMs, remainingMs()),
				...(o?.stdinPath ? { stdinPath: o.stdinPath } : {}),
				...(o?.extraEnv ? { extraEnv: o.extraEnv } : {}),
				...(o?.limits ? { limits: o.limits } : {}),
				...(opts.signal ? { signal: opts.signal } : {}),
			});
		};
		// 上游 URL：extraHeader 的 <upstream> 占位换成真实 URL 前缀（git 按 URL 前缀匹配配置）
		const upstreamUrl = opts.advertisementUrl.replace(/\/info\/refs\?.*$/, "");
		const fullGitEnv: Record<string, string> | undefined = gitEnv
			? { ...gitEnv, GIT_CONFIG_KEY_0: gitEnv.GIT_CONFIG_KEY_0!.replace("<upstream>", upstreamUrl) }
			: undefined;
		const ok = (r: { code: number; timedOut: boolean; overflow: boolean }, categoryOnCode: PushGateFailCategory): PushVerdict | null => {
			if (r.overflow) return fail("limit-exceeded");
			if (r.timedOut) return fail("git-timeout");
			if (r.code !== 0) return fail(categoryOnCode);
			return null;
		};
		const ok1 = await gitCall(["init", "--bare", "--quiet", repo], tmpDir);
		const v1 = ok(ok1, "internal-error");
		if (v1) return v1;
		// fetch 清单 = 基线 tips（命令 refname/默认分支，保证 tip 差异与 thin 补齐）+ 其余
		// advertisement tips（历史排除集；总上限 MAX_FETCHED_TIPS，超出不 fetch——漏排除只
		// 造成保守方向误报，不造成漏检）。排除集**只**来自上游 advertisement。
		const uniqueBaselines = [...new Map([...baselines.values()].filter((b) => b.refname !== null).map((b) => [b.refname!, b])).values()];
		if (uniqueBaselines.length > MAX_BASELINES) return fail("limit-exceeded");
		const fetched: { refname: string; oid: string }[] = uniqueBaselines.map((b) => ({ refname: b.refname!, oid: b.sha }));
		const seenOids = new Set(fetched.map((f) => f.oid));
		for (const [refname, oid] of advertisement.refs) {
			if (fetched.length >= MAX_FETCHED_TIPS) break;
			if (seenOids.has(oid)) continue;
			seenOids.add(oid);
			fetched.push({ refname, oid });
		}
		for (const [i, f] of fetched.entries()) {
			const r = await gitCall(["fetch", "--quiet", "--no-tags", upstreamUrl, `+${f.refname}:refs/pushgate/f${i}`], repo, { extraEnv: fullGitEnv });
			const v = ok(r, "baseline-unknown");
			if (v) return v;
		}
		// pack 入库：--stdin --fix-thin（--fix-thin 必须配 --stdin；thin 缺对象由已取入的基线补齐，
		// 仍缺 → fail-closed）。对象与 pack/idx 落入临时 bare 仓库。--max-input-size 把调用方
		// body 预算同样约束到 index-pack 的输入；Linux 上另有 ulimit -v/-f 单请求资源边界。
		const idxLimitArgs = opts.maxPackBytes !== undefined ? [`--max-input-size=${opts.maxPackBytes}`] : [];
		const idx = await gitCall(["index-pack", "--stdin", "--fix-thin", ...idxLimitArgs], repo, {
			stdinPath: opts.packPath,
			limits: indexPackFileLimits(opts.maxPackBytes),
		});
		const vIdx = ok(idx, "index-pack-failed");
		if (vIdx) return vIdx;
		// 树差异收集器（两树形式；路径过 policy 同一 normalizePath 归一化后匹配）
		const changed = new Set<string>();
		const diffTreePaths = async (from: string, to: string): Promise<PushVerdict | null> => {
			const diff = await gitCall(["diff-tree", "-r", "--no-commit-id", "--name-status", "-z", from, to], repo);
			if (diff.overflow) return fail("limit-exceeded");
			if (diff.timedOut) return fail("git-timeout");
			if (diff.code !== 0) return fail("diff-failed");
			const tokens = diff.stdout.toString("utf8").split("\0");
			for (let t = 0; t < tokens.length; t++) {
				const status = tokens[t]!;
				if (status === "") continue;
				const p1 = tokens[++t];
				if (p1 === undefined || p1 === "") return fail("diff-failed"); // 形状不完整：不可信
				changed.add(p1);
				// R/C（重命名/拷贝）带两个路径（-z 下 orig\0new\0）；未启用 -M 时不会出现，防御性解析
				if (status.startsWith("R") || status.startsWith("C")) {
					const p2 = tokens[++t];
					if (p2 === undefined || p2 === "") return fail("diff-failed");
					changed.add(p2);
				}
			}
			if (changed.size > MAX_DIFF_PATHS) return fail("limit-exceeded");
			return null;
		};
		// ── 3a) 每命令 (基线, 新 tip) 树差异（merge 的合并结果在这里覆盖） ──
		const newCommits = new Set<string>();
		for (const cmd of toScan) {
			const b = baselines.get(cmd.refname)!;
			const peelNew = await gitCall(["rev-parse", "--verify", "--quiet", `${cmd.newSha}^{commit}`], repo);
			if (peelNew.code !== 0 || peelNew.overflow) return fail(peelNew.timedOut ? "git-timeout" : "diff-failed"); // 非 commit-ish（tag→blob 等）：内容面未知，fail-closed
			const newCommit = peelNew.stdout.toString("utf8").trim();
			if (!isSha1(newCommit)) return fail("diff-failed");
			newCommits.add(newCommit);
			let baselineCommit = b.sha;
			if (b.refname !== null) {
				const peelBase = await gitCall(["rev-parse", "--verify", "--quiet", `${b.sha}^{commit}`], repo);
				if (peelBase.code !== 0 || peelBase.overflow) return fail(peelBase.timedOut ? "git-timeout" : "baseline-unknown");
				baselineCommit = peelBase.stdout.toString("utf8").trim();
				if (!isSha1(baselineCommit)) return fail("baseline-unknown");
			}
			const v = await diffTreePaths(baselineCommit, newCommit);
			if (v) return v;
		}
		// ── 3b) 历史枚举（r3 P1）：实际新增可达提交 = rev-list <新tips> --not <上游 advertised tips>；
		// 排除集只来自上游 advertisement（已 fetch 的 tips）。每个新增提交相对每个父提交做树差异
		//（根提交对空树；merge 对每个父）——覆盖中间提交新增后删除/修改后还原/merge 历史。
		if (newCommits.size > 0) {
			const exclusionOids = fetched.map((f) => f.oid);
			const revListArgs = ["rev-list", "--parents", ...newCommits];
			if (exclusionOids.length > 0) revListArgs.push("--not", ...exclusionOids);
			const rl = await gitCall(revListArgs, repo);
			if (rl.overflow) return fail("limit-exceeded");
			if (rl.timedOut) return fail("git-timeout");
			if (rl.code !== 0) return fail("diff-failed");
			const parents = new Map<string, string[]>();
			for (const line of rl.stdout.toString("utf8").split("\n")) {
				if (line === "") continue;
				const parts = line.split(" ");
				const c = parts[0]!;
				if (!isSha1(c)) return fail("diff-failed");
				if (parents.has(c)) continue;
				const ps: string[] = [];
				for (const p of parts.slice(1)) {
					if (!isSha1(p)) return fail("diff-failed");
					ps.push(p);
				}
				parents.set(c, ps);
			}
			if (parents.size > MAX_DIFF_COMMITS) return fail("limit-exceeded");
			for (const [c, ps] of parents) {
				const bases = ps.length > 0 ? ps : [EMPTY_TREE_SHA]; // 根提交对空树
				for (const base of bases) {
					const v = await diffTreePaths(base, c);
					if (v) return v;
				}
			}
		}
		// ── 4) policy 同一匹配器的通配符 deny 比对（normalizePath 与 policy 同一实现；
		// 命中列表保留原始路径进审计）──
		const hits = [...changed].filter((p) => opts.globs.some((g) => g.re.test(normalizePath(p)))).sort();
		if (hits.length > 0) {
			// W22：绑定三元组覆盖全部命令（含删除；new=0），上游 OID 取 advertisement 当前值
			//（缺席=全零）；按 refname 排序，记录与重试比对逐字节确定。
			const refs: PushRefTriple[] = opts.commands
				.map((c) => ({ refname: c.refname, upstreamOid: advertisement.refs.get(c.refname) ?? ZERO_SHA, newOid: c.newSha }))
				.sort((a, b) => (a.refname < b.refname ? -1 : a.refname > b.refname ? 1 : 0));
			return { verdict: "reject", category: "protected-paths", paths: hits, refs };
		}
		return { verdict: "allow" };
	} catch {
		return { verdict: "reject", category: "internal-error" };
	} finally {
		rmSync(tmpDir, { recursive: true, force: true });
	}
}
