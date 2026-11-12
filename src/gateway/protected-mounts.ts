/**
 * S2 Phase B：受保护路径的内核级只读挂载（deny_paths → 确定性子路径 → RO bind）。
 *
 * 背景：deny_paths 对带 path 的工具按词法生效，bash/python 看不见路径。
 * Phase B 把策略清单里「可映射为 workspace 内确定子路径」的条目在容器启动时
 * 以只读 bind 挂到容器里，使 bash 写这些路径（新建/覆盖/rm/mv/chmod）被内核
 * 拒绝（EROFS）。这是 OS 边界，与词法策略互为纵深，不替代它。
 *
 * 映射规则（对每条 deny_paths glob；为免提前闭合本块注释，示例里的 "**\/" 带反斜杠转义）：
 * - "**\/P/**"（P 无通配符）→ 目录 P：前导 "**\/" 可匹配零层（见 policy/glob.ts 语义），
 *   因此保护「根部 P」即覆盖词法策略命中的根部写入面。
 * - "**\/P"（P 无通配符）→ 文件 P。
 * - 不带 "**\/" 前缀的无通配符 glob 同样按其字面路径映射。
 * - 通配符形状（`Dockerfile.*`、`*.tf`、`.env.*` 等）无法映射为**确定**子路径，
 *   但可按 policy 单一来源在 workspace **现有**文件上展开：applyProtectedMounts
 *   以 policy/glob.ts 的同一匹配器（pathGlobToRegex）枚举命中文件逐个 RO 挂载
 *   （任意层级的 .git 子树整体跳过：其 config/hooks 由确定性目标覆盖，嵌套仓库的
 *   内部文件同理；挂 RO 只会干扰 git 正常写，见 expandWildcardMounts）。
 *   边界如实：launch 之后新建的同类文件没有 FS 面（只能靠词法策略与 path-guard），
 *   任意深度枚举有扫描上限（见 MAX_WILDCARD_SCAN）。
 *
 * 安全约束：
 * - 挂载参数只由服务端从 policy 派生，不接受任何客户端输入。
 * - 目标必须规范化：拒绝 `..`、绝对路径、NUL、空路径；禁止 RO 挂载 workspace
 *   根本身与 `.git` 整体（后者会破坏 git 的 index/objects 可写要求）。
 * - 祖先目录已挂载时子孙条目去重（祖先 RO 已覆盖）。
 *
 * 流形门控（关键事实，来自 gateway/session.ts 的启动顺序）：
 * - S2 gaps 收口后，docker/local 会话的 git 工作区创建（clone / init）都在执行环境
 *   启动**之前**由网关在宿主侧完成（Session #cloneOnHost / #initOnHost）：容器挂载面
 *   只能在启动时附加，而容器内 clone/init 必须写 .git/config —— 顺序反过来两者必然
 *   互斥，这正是「clone/init 流形下 .git/config、.git/hooks 裸奔」residual 的根源。
 *   因此 launch 派生挂载时 .git 已就位，clone 流形与预置仓库流形走同一条挂载路径。
 * - `.git/config` / `.git/hooks` 只在 `.git` 已存在时挂载；仍缺席（kubectl 流形：
 *   工作区在 Pod 内、网关不可达，维持容器内 clone）则跳过并给固定类别原因，
 *   真实集群行为 external_blocked。
 * - GIT_TEMPLATE_DIR（execution-backend 注入的空只读目录）继续保证容器内 git 不会
 *   向 .git/hooks 拷贝模板；.git/config 以 RO 挂载后，容器内对已初始化仓库再跑
 *   `git init` 会在「重写 config」一步报错——仓库本就已初始化，add/commit/push 不受影响。
 */
import { chmodSync, lstatSync, mkdirSync, readdirSync, writeFileSync } from "node:fs";
import { join, resolve, sep } from "node:path";
import { parse as parseYaml } from "yaml";
import { pathGlobToRegex } from "../policy/glob.ts";

/** 容器内空的只读 git 模板目录（tmpfs ro 挂载，见 execution-backend.launch）。
 * 刻意不放 /opt/perimeter 下：那是网关代码挂载命名空间，durable 容器的
 * 「不挂 /opt/perimeter」断言要保持钝而可靠 */
export const GIT_TEMPLATE_DIR = "/var/perimeter/git-templates";

export interface ProtectedTarget {
	/** workspace 相对路径（POSIX，已规范化，不含前导 ./） */
	rel: string;
	/** glob 以 /** 结尾 → 明确是目录；否则按文件对待（存在时以实际类型挂载） */
	explicitDir: boolean;
}

export interface UncoveredEntry {
	glob: string;
	/** 固定类别原因（不含宿主路径与文件内容） */
	reason: string;
}

interface Derived {
	targets: ProtectedTarget[];
	uncovered: UncoveredEntry[];
}

/** 通配符段无法映射为确定子路径的分类串；gitproxy push 保护路径闸（push-gate.ts）与
 * 挂载展开（expandWildcardMounts）按同一分类过滤，单一来源 */
export const UNCOVERED_WILDCARD = "通配符段无法映射为 workspace 内确定子路径";
const UNCOVERED_TRAVERSAL = "含遍历段（..），拒绝映射";
const UNCOVERED_FORBIDDEN = "目标为 workspace 根或 .git 本身，禁止挂载";

/** 通配符展开的目录扫描上限：恶意/超大海量仓库不得把会话启动变成无界遍历 */
const MAX_WILDCARD_SCAN = 100_000;

/** 禁止作为 RO 挂载目标的路径（workspace 根会锁死全仓；.git 整体会锁死 index/objects） */
const FORBIDDEN_RELS = new Set(["", ".", ".git"]);

/** 判定一个 glob 是否为无通配符的固定路径形状 */
function hasWildcard(s: string): boolean {
	return /[*?[\]{}\\]/.test(s);
}

function validateSegments(rel: string): "ok" | "traversal" | "forbidden" {
	if (FORBIDDEN_RELS.has(rel)) return "forbidden";
	for (const seg of rel.split("/")) {
		if (seg === "..") return "traversal";
		if (seg === "" || seg === ".") return "forbidden";
		if (seg.includes("\u0000")) return "forbidden";
	}
	return "ok";
}

/**
 * 从 policy 文本推导可挂载的受保护目标。
 *
 * 只读 deny_paths；require_approval_paths / deny_reads 不产生挂载（前者要的是
 * 审批不是拒绝，后者是读面，RO 挂载不拦读）。策略形状非法时抛错 —— 调用方
 * （DockerBackend.launch）以此 fail-closed 拒绝会话启动。
 */
export function deriveProtectedTargets(policyText: string): Derived {
	const doc = (parseYaml(policyText) ?? {}) as Record<string, unknown>;
	const rawRules = doc.rules ?? [];
	if (!Array.isArray(rawRules)) throw new Error("policy: rules 必须是数组");

	const byRel = new Map<string, ProtectedTarget>();
	const uncovered: UncoveredEntry[] = [];
	for (const [ri, r] of rawRules.entries()) {
		if (typeof r !== "object" || r === null) throw new Error(`policy: rules[${ri}] 必须是对象`);
		const raw = (r as Record<string, unknown>).deny_paths;
		if (raw === undefined || raw === null) continue;
		if (!Array.isArray(raw)) throw new Error(`policy: rules[${ri}].deny_paths 必须是数组`);
		for (const [gi, g] of raw.entries()) {
			if (typeof g !== "string" || g.length === 0) {
				throw new Error(`policy: rules[${ri}].deny_paths[${gi}] 必须是非空字符串`);
			}
			// 折叠连续 `**/`（与 pathGlobToRegex 同语义）：`**/**/P` ≡ `**/P`
			const glob = g.replace(/(?:\*\*\/)+/g, "**/");
			const rest = glob.startsWith("**/") ? glob.slice(3) : glob;
			if (rest.length === 0 || rest === "**") {
				// `**/` 是空路径；`**` 整体等于 workspace 根，都在禁止挂载之列
				uncovered.push({ glob: g, reason: UNCOVERED_FORBIDDEN });
				continue;
			}
			// 先识别并剥离结尾 "/**"（目录条目哨兵），再对剥离后的 rel 查通配符：
			// ".github/workflows/**" 的星在结尾哨兵里，不代表 rel 本身含通配符
			const explicitDir = rest.endsWith("/**");
			const rel = explicitDir ? rest.slice(0, -3) : rest;
			if (hasWildcard(rel)) {
				// "Dockerfile.*"、".env.*"、"a/**/b"（中间通配）等无法映射为确定子路径
				uncovered.push({ glob: g, reason: UNCOVERED_WILDCARD });
				continue;
			}
			// 规范化：折叠 `//` 与 `./` 段后再校验（与 normalizePath 同方向；这里输入
			// 已无通配符，残余的 `.` 段只是书写噪声）
			const normalized = rel.split("/").filter((s) => s !== "" && s !== ".").join("/");
			const verdict = validateSegments(normalized);
			if (verdict === "traversal") {
				uncovered.push({ glob: g, reason: UNCOVERED_TRAVERSAL });
				continue;
			}
			if (verdict === "forbidden") {
				uncovered.push({ glob: g, reason: UNCOVERED_FORBIDDEN });
				continue;
			}
			const prev = byRel.get(normalized);
			// 同路径 file/dir 冲突时 dir 胜（目录 RO 覆盖面更大）
			byRel.set(normalized, { rel: normalized, explicitDir: (prev?.explicitDir ?? false) || explicitDir });
		}
	}

	// 祖先已挂载时去重：祖先 RO bind 已覆盖子孙的写入面
	const targets = [...byRel.values()].sort((a, b) => (a.rel < b.rel ? -1 : a.rel > b.rel ? 1 : 0));
	const covered = new Set<string>();
	for (const t of targets) {
		const segs = t.rel.split("/");
		for (let i = 1; i < segs.length; i++) {
			if (byRel.has(segs.slice(0, i).join("/"))) {
				covered.add(t.rel);
				break;
			}
		}
	}
	return { targets: targets.filter((t) => !covered.has(t.rel)), uncovered };
}

export interface PlannedMount {
	rel: string;
	kind: "dir" | "file";
	/** 宿主侧来源路径（不存在时已按类型补 stub，绝不改写已有内容） */
	hostSource: string;
	/** 容器内挂载点 */
	containerTarget: string;
}

export interface ApplyResult {
	mounts: PlannedMount[];
	skipped: { rel: string; reason: string }[];
}

export interface ApplyOptions {
	/** deriveProtectedTargets 的 uncovered 列表：其中通配符类条目按 policy 同一匹配器
	 * 对 workspace 现有文件展开为逐文件 RO 挂载（见模块头注释的边界声明） */
	uncovered?: UncoveredEntry[];
}

const SENSITIVE_DIRS = new Set([".ssh", ".aws", "secrets"]);

/**
 * 在宿主侧补齐 stub 并产出 RO bind 挂载清单。
 *
 * - 目录不存在 → 宿主侧创建空目录（敏感目录 0700，其余 0755）；
 *   文件不存在 → 创建空文件（0644）。**已存在的路径一律原样挂载、绝不改写**
 *   —— 保护的是「不被写」，不是「内容是什么」。
 * - `.git/*` 条目要求 `.git` 已存在；docker/local 会话由 Session 在启动前完成
 *   clone/init 保证这一点，仍缺席（kubectl 流形/直接构造后端）则跳过并给固定
 *   类别原因，不预置（容器内 clone/init 必须写 .git/config，预置必败）。
 * - 符号链接目标一律跳过：不把宿主侧任意位置经链接挂进容器。
 * - workspace 本身缺失 → 全部跳过（纯函数测试用的假路径不该被 mkdir 出来）。
 */
export function applyProtectedMounts(workspace: string, targets: ProtectedTarget[], containerRoot = "/workspace", opts: ApplyOptions = {}): ApplyResult {
	const mounts: PlannedMount[] = [];
	const skipped: { rel: string; reason: string }[] = [];
	let wsStat;
	try {
		wsStat = lstatSync(workspace);
	} catch {
		for (const t of targets) skipped.push({ rel: t.rel, reason: "workspace 不存在，跳过（不产生副作用）" });
		return { mounts, skipped };
	}
	if (!wsStat.isDirectory() || wsStat.isSymbolicLink()) {
		for (const t of targets) skipped.push({ rel: t.rel, reason: "workspace 非常规目录，跳过" });
		return { mounts, skipped };
	}

	// `.git` 流形判定：一次判定，全体 .git/* 条目共用
	let gitReady: "ready" | "absent" | "unsafe";
	try {
		const st = lstatSync(join(workspace, ".git"));
		gitReady = st.isDirectory() && !st.isSymbolicLink() ? "ready" : "unsafe";
	} catch {
		gitReady = "absent";
	}

	for (const t of targets) {
		const hostSource = resolve(workspace, t.rel);
		// 双保险：resolve 后必须仍在 workspace 之下（不含假前缀）
		if (hostSource !== workspace && !hostSource.startsWith(workspace + sep)) {
			skipped.push({ rel: t.rel, reason: "包含性校验失败（逃出 workspace）" });
			continue;
		}
		if (t.rel === ".git" || t.rel.startsWith(".git/")) {
			if (gitReady !== "ready") {
				skipped.push({
					rel: t.rel,
					reason: gitReady === "absent"
						? ".git 仍缺席（kubectl 流形或直接构造后端：git 工作区创建应先于启动完成）——FS 面残余，词法策略仍生效"
						: ".git 形状异常（非目录或符号链接），跳过",
				});
				continue;
			}
		}
		let st;
		try {
			st = lstatSync(hostSource);
		} catch {
			st = undefined;
		}
		if (st?.isSymbolicLink()) {
			skipped.push({ rel: t.rel, reason: "目标为符号链接，拒绝挂载" });
			continue;
		}
		if (!st) {
			// stub 预创建：只补缺失，绝不改写已有内容
			try {
				if (t.explicitDir) {
					mkdirSync(hostSource, { recursive: true, mode: 0o755 });
					chmodSync(hostSource, SENSITIVE_DIRS.has(t.rel) ? 0o700 : 0o755);
				} else {
					mkdirSync(join(hostSource, ".."), { recursive: true });
					writeFileSync(hostSource, "", { flag: "wx", mode: 0o644 });
					chmodSync(hostSource, 0o644);
				}
			} catch {
				skipped.push({ rel: t.rel, reason: "stub 预创建失败" });
				continue;
			}
		}
		let isDir: boolean;
		try {
			isDir = lstatSync(hostSource).isDirectory();
		} catch {
			skipped.push({ rel: t.rel, reason: "目标状态不可读，跳过" });
			continue;
		}
		mounts.push({
			rel: t.rel,
			kind: isDir ? "dir" : "file",
			hostSource,
			containerTarget: `${containerRoot}/${t.rel}`,
		});
	}
	// argv 确定性：按容器内挂载点排序
	if (opts.uncovered?.length) expandWildcardMounts(workspace, targets, opts.uncovered, mounts, skipped, containerRoot);
	mounts.sort((a, b) => (a.containerTarget < b.containerTarget ? -1 : a.containerTarget > b.containerTarget ? 1 : 0));
	return { mounts, skipped };
}

/**
 * 通配符 deny_paths 展开：用 policy/glob.ts 的 pathGlobToRegex（与策略引擎同一匹配器，
 * 单一来源）枚举 workspace 现有文件/目录，命中的逐个 RO 挂载。
 *
 * 边界（如实）：只覆盖 launch 时已存在的路径；launch 后新建的同类文件无 FS 面；
 * 扫描条目有上限（MAX_WILDCARD_SCAN），超出部分不挂载并留固定类别原因。
 * 任意层级的 .git 子树整体不下探（含嵌套仓库）：确定性目标已覆盖 .git/config、
 * .git/hooks；内部文件（refs/reflog 等，形如 *.tf 的分支名即可命中）被通配符
 * 展开成 RO 会干扰 git 正常写，还白耗扫描预算。
 */
function expandWildcardMounts(
	workspace: string,
	targets: ProtectedTarget[],
	uncovered: UncoveredEntry[],
	mounts: PlannedMount[],
	skipped: { rel: string; reason: string }[],
	containerRoot: string,
): void {
	const globs = uncovered.filter((u) => u.reason === UNCOVERED_WILDCARD).map((u) => ({ src: u.glob, re: pathGlobToRegex(u.glob) }));
	if (globs.length === 0) return;
	// 确定性目标已覆盖的子树不再重复挂载（祖先 RO bind 已覆盖子孙写入面）
	const coveredPrefixes = targets.map((t) => `${t.rel}/`);
	const taken = new Set(mounts.map((m) => m.rel));
	let scanned = 0;
	const visit = (dir: string, relPrefix: string): void => {
		let names: string[];
		try {
			names = readdirSync(dir);
		} catch {
			return; // 不可读子树直接放弃（不跟随、不报错），词法策略仍在
		}
		for (const name of names) {
			if (scanned >= MAX_WILDCARD_SCAN) return;
			scanned++;
			const rel = relPrefix ? `${relPrefix}/${name}` : name;
			// 任意层级的 .git 子树整体跳过（见上方边界注释）：嵌套仓库同样不下探
			if (name === ".git") continue;
			const hostPath = join(dir, name);
			let st;
			try {
				st = lstatSync(hostPath);
			} catch {
				continue;
			}
			if (st.isDirectory()) {
				// 命中 glob 的目录整体挂为 RO 并不再下探（子孙已被目录挂载覆盖）；未命中才递归
				if (globs.some((g) => g.re.test(rel))) {
					addIfMountable(rel, hostPath, st, true);
					continue;
				}
				visit(hostPath, rel);
				continue;
			}
			if (!globs.some((g) => g.re.test(rel))) continue;
			addIfMountable(rel, hostPath, st, false);
		}
	};
	const addIfMountable = (rel: string, hostPath: string, st2: { isDirectory(): boolean; isSymbolicLink(): boolean }, isDir: boolean): void => {
		// 双保险：展开结果按确定性目标同一套校验（禁根/.git 本体、已覆盖去重、symlink 拒挂）
		if (coveredPrefixes.some((p) => rel.startsWith(p)) || taken.has(rel)) return;
		if (validateSegments(rel) !== "ok") {
			skipped.push({ rel, reason: "通配符展开命中禁止目标（workspace 根或 .git 本体）" });
			return;
		}
		if (st2.isSymbolicLink()) {
			skipped.push({ rel, reason: "通配符展开命中符号链接，拒绝挂载" });
			return;
		}
		taken.add(rel);
		mounts.push({ rel, kind: isDir ? "dir" : "file", hostSource: hostPath, containerTarget: `${containerRoot}/${rel}` });
	};
	visit(workspace, "");
	if (scanned >= MAX_WILDCARD_SCAN) skipped.push({ rel: "<通配符展开>", reason: `目录扫描达上限（${MAX_WILDCARD_SCAN}），超出部分未挂载（词法策略仍在）` });
}
