/**
 * 风险引擎（技术方案 §7.1）。纯函数；判断不了时一律取高。
 * 不可逆模式匹配是启发式的提示手段，**不是安全边界**（见 commands.ts）。
 */
import { IRREVERSIBLE_EFFECTS, type EffectClass, type RiskAssessment, type RiskLevel, type Task, type VerifierReport } from "../types.ts";
import { unaccounted } from "./accounted.ts";
import { definiteHits } from "./content.ts";
import { MAX_SCRIPTS, type RepoFiles } from "./scripts.ts";
import { analyzeCommand, type CommandHit, destructiveCode, destructiveSql, destructiveSqlAll } from "./commands.ts";
import { counterGaps, type CounterInfo, isCode, vouches } from "../evidence/counter.ts";
import { type DiffFile, parseDiff } from "./diff.ts";

export const ENGINE_VERSION = "risk-3";
export const RISK_ORDER: Readonly<Record<RiskLevel, number>> = { R0: 0, R1: 1, R2: 2, R3: 3 };

export interface RiskThresholds {
	/** 单元历史接受少于此数视为新颖 */
	minAccepted: number;
	maxFiles: number;
	maxChangedLines: number;
}
export const DEFAULT_THRESHOLDS: Readonly<RiskThresholds> = { minAccepted: 20, maxFiles: 20, maxChangedLines: 400 };

export interface RiskInput {
	task: Task;
	diffs: { repo: string; text: string }[];
	/** agent 执行过的每一条 shell 命令 */
	commands: string[];
	verifier?: VerifierReport;
	history: { accepted: number; rejected: number; escaped: number };
	knownExtensions: string[];
	/** 命令要跑的仓库内脚本、Makefile 与 package.json：读得到才说得清跑了什么 */
	scripts?: RepoFiles;
	/** 判据命令涉及的文件：路径、`repo:路径`、以 / 结尾的目录或带 * 的通配 */
	criteriaCommandFiles: string[];
	/** 反证的结果：能证明改过的检查没有变松，改了测试就不再等于「通过结论不可靠」 */
	counter?: CounterInfo;
	thresholds?: Partial<RiskThresholds>;
}

export type FileKind = "doc" | "test" | "dependency" | "sql" | "migration" | "script" | "source";

const DEPENDENCY = /(^|\/)(package(-lock)?\.json|pnpm-lock\.yaml|yarn\.lock|bun\.lockb?|requirements[^/]*\.txt|pyproject\.toml|poetry\.lock|Pipfile(\.lock)?|go\.(mod|sum)|Cargo\.(toml|lock)|pom\.xml|build\.gradle(\.kts)?|Gemfile(\.lock)?|composer\.(json|lock))$/i;
const TEST_DIR = /(^|\/)(tests?|__tests__|spec|e2e|fixtures|testdata)\//i;
// 只认代码文件的后缀：unit-test.yml、0042_drop_test.sql 这类 CI 与迁移文件不是测试
const TEST_NAME = /[._-](test|spec)\.(ts|tsx|js|jsx|mjs|cjs|py|go|rb|java|kt|rs|php|cs|swift|scala|c|cc|cpp)$|(^|\/)test_[^/]+\.py$/i;
const PROSE = /\.(md|rst|adoc|txt)$|(^|\/)(LICENSE|CHANGELOG)$/i;
const CI_PATH = /(^|\/)\.(github|circleci)\/|(^|\/)(\.gitlab-ci\.yml|Jenkinsfile)$/i;
const MIGRATION_DIR = /(^|\/)(migrations?|migrate)\/|(^|\/)alembic\/versions\//i;
/** 给 agent 看的指令改了就是行为改了；mdx 里能写会执行的代码 */
const AGENT_FILE = /(^|\/)(AGENTS|CLAUDE|GEMINI|SKILL)\.md$|(^|\/)\.(claude|cursor|codex|agents)\//i;
const SECRET_PATH = /(^|\/)\.env(\.[^/]*)?$|(^|[/_.-])(secrets?|credentials?|keys?|keystore|vault)([/_.-]|$)|\.(pem|key|p12|pfx)$/i;
const SCRIPT_PATH = /\.(sh|bash|zsh|ps1|tf|tfvars)$|(^|\/)(Makefile|Dockerfile[^/]*|Jenkinsfile|Procfile|justfile|\.gitlab-ci\.yml|docker-compose[^/]*\.ya?ml)$|(^|\/)\.(github|circleci)\/|(^|\/)(k8s|kubernetes|helm|charts|deploy|infra|terraform|ansible)\/|(^|\/)[^/]*(deploy|release|publish)[^/]*\.(ya?ml|py|js|mjs|ts|rb)$/i;

export function classifyFile(path: string): FileKind {
	if (DEPENDENCY.test(path)) return "dependency";
	const inTestDir = TEST_DIR.test(path);
	if (AGENT_FILE.test(path)) return "source";
	if (/(^|\/)CMakeLists\.txt$/i.test(path)) return "script";
	// 文字文件不会被执行；.txt 里放密钥的例外
	if (PROSE.test(path) && !(/\.txt$/i.test(path) && SECRET_PATH.test(path))) return inTestDir ? "test" : "doc";
	// 迁移、SQL、CI 会被直接执行，必须先于测试豁免判断
	const testNamed = TEST_NAME.test(path);
	if (/\.sql$/i.test(path)) return inTestDir && !MIGRATION_DIR.test(path) ? "test" : "sql";
	if (MIGRATION_DIR.test(path) && !testNamed) return "migration";
	if (CI_PATH.test(path)) return "script";
	if (inTestDir || testNamed) return "test";
	if (SCRIPT_PATH.test(path)) return "script";
	return "source";
}

/** 有了具体原因（没有浏览器、起不来……）时由编排器用具体的替换它 */
export const MISSING_SHOTS = "界面改动缺少改动前后两张截图";

const exempt = (kind: FileKind): boolean => kind === "doc" || kind === "test";

/**
 * R0 要有正面证据：改动的每个非豁免文件都被活着的反证改坏过、全部被发现。
 * 没找到坏模式不算证据
 */
function exercise(file: DiffFile, live: string[], repo: string, counter: CounterInfo | undefined, out: Findings, raise: (reason: string) => void): void {
	// 删掉或挪出去的源码：没有什么可改坏的，证明不了没人在用
	const gone = file.newPath === null || !live.includes(file.newPath);
	const path = gone ? live[0]! : file.newPath!;
	if (file.binary || !isCode(path)) {
		out.unverified.add(`反证验证不了这类改动：${path}`);
		return;
	}
	if (gone) {
		raise(`删掉的代码没有检查能证明没人在用：${path}`);
		out.unverified.add(`删掉的代码没有检查能证明没人在用：${path}`);
		return;
	}
	const proof = counter?.repo === repo && counter.skipped === undefined && counter.live && counter.tried > 0 ? counter.proof?.find((p) => p.path === path) : undefined;
	if (!proof) {
		raise(`没有检查实际跑到过这处改动：${path}`);
		out.unverified.add(`没有检查实际跑到过这处改动：${path}`);
	} else if (proof.open) {
		out.unverified.add(`这处改动有的行改坏了没被发现，或没来得及试：${path}`);
	} else if (proof.blind.length > 0) {
		out.unverified.add(`这些行改坏不了，没有被检查证明过：${path} 第 ${proof.blind.slice(0, 10).join("、")} 行`);
	}
}
/** 重命名、删除要连旧路径一起看：把鉴权代码挪进 docs/ 等于删掉它。复制的来源没有被改动 */
const touchedPaths = (file: DiffFile): string[] =>
	[...new Set([file.status === "copied" ? null : file.oldPath, file.newPath])].filter((p): p is string => p !== null);

const PATH_SURFACES: [string, RegExp][] = [
	["鉴权", /(^|[/_.-])(auth|authn|authz|authentication|authorization|login|logout|session|permissions?|rbac|acl|oauth2?|jwt|sso|passwords?)([/_.-]|$)/i],
	["支付", /(^|[/_.-])(pay|payments?|billing|checkout|invoices?|refunds?|stripe|alipay|wechat-?pay)([/_.-]|$)/i],
	["数据迁移", /(^|\/)(migrations?|migrate)\/|\.sql$|(^|\/)schema\.(prisma|rb)$/i],
	["公共接口", /(^|\/)(api|routes?|routers?|controllers?|handlers?|proto|graphql)(\/|\.[a-z]+$)|\.(proto|graphql)$|(^|\/)(openapi|swagger)[^/]*$/i],
	["CI 与发布", /(^|\/)\.(github|circleci)\/|(^|\/)(\.gitlab-ci\.yml|Jenkinsfile|Dockerfile[^/]*|docker-compose[^/]*|Makefile|Procfile)$|(^|\/)(k8s|kubernetes|helm|charts|deploy|infra|terraform|ansible)\/|\.tf$|(^|\/)[^/]*(deploy|release|publish)[^/]*\.(sh|ya?ml|py|js|mjs|ts|rb)$/i],
	["依赖", DEPENDENCY],
	["密钥处理", SECRET_PATH],
];

const CONTENT_SURFACES: [string, RegExp][] = [
	["鉴权", /jwt|oauth|authoriz|authenticat|password|csrf|\brbac\b|isAdmin|requireAuth|checkPermission|hasRole|set-cookie/i],
	["支付", /stripe|alipay|wechat_?pay|\brefund|\bpayout|\.charges\./i],
	["数据迁移", /\b(create|alter|drop)\s+table\b|\badd\s+column\b|\bcreate\s+(unique\s+)?index\b/i],
	["公共接口", /\b(app|router|server|fastify)\.(get|post|put|patch|delete)\s*\(\s*["'`/]|@(Get|Post|Put|Patch|Delete|Request)Mapping\b/],
	["密钥处理", /(api|secret|private|access)[_-]?key|client[_-]?secret|BEGIN [A-Z ]*PRIVATE KEY|process\.env\.\w*(KEY|SECRET|TOKEN|PASSWORD)|os\.environ.*(KEY|SECRET|TOKEN|PASSWORD)/i],
];

const EFFECT_SURFACE: Partial<Record<EffectClass, string>> = {
	payment: "支付", data_delete: "数据迁移", prod_deploy: "CI 与发布", external_send: "对外发送",
};

interface Findings {
	irreversible: Set<EffectClass>;
	surfaces: Set<string>;
	reasons: Set<string>;
	unverified: Set<string>;
	/** 无法分析的情形 */
	opaque: boolean;
}

function scriptHitsOfBlock(path: string, block: string): CommandHit[] {
	// JSON / YAML / Dockerfile 的引号和方括号是数据格式，不是 shell 引号
	const shell = /\.(sh|bash|zsh)$|(^|\/)(Makefile|justfile)$/i.test(path);
	const text = shell ? block : block.replace(/["'[\],{}]+/g, " ");
	if (/\.(py|js|mjs|cjs|ts|rb|go)$/i.test(path)) return destructiveCode(block);
	const hits = analyzeCommand(text);
	const sql = destructiveSql(block);
	if (sql && /\b(psql|mysql|sqlite3|sql)\b/i.test(block)) hits.push({ effect: "data_delete", why: sql });
	return hits;
}

function contentHits(path: string, kind: FileKind, file: DiffFile): CommandHit[] {
	const hits: CommandHit[] = [];
	for (const hunk of file.hunks) {
		const added = hunk.lines.filter((l) => l.kind === "add").map((l) => l.text);
		const after = hunk.lines.filter((l) => l.kind !== "del");
		if (kind === "sql" || kind === "migration" || kind === "source") {
			// DELETE 与 WHERE 常分行写：按改动后的整段判断，但只算本次改动造成的
			const dropsWhere = hunk.lines.some((l) => l.kind === "del" && /\bwhere\b/i.test(l.text));
			const uncomment = (t: string) => (kind === "sql" ? t.replace(/--.*$/, "") : t.replace(/^\s*(\/\/|#|\*|--).*$/, ""));
			const whole = after.map((l) => uncomment(l.text)).join("\n");
			let found = destructiveSqlAll(whole);
			// 源码里 truncate 多是样式类名或字符串处理，只认明确的 SQL 写法
			if (kind === "source" && !/\bTRUNCATE\s|\btruncate\s+table\b/.test(whole)) found = found.filter((s) => s !== "SQL TRUNCATE");
			if (found.length > 0) {
				const before = destructiveSqlAll(after.map((l) => (l.kind === "add" ? "" : uncomment(l.text))).join("\n"));
				const count = (list: string[], name: string) => list.filter((s) => s === name).length;
				for (const sql of new Set(found)) {
					if (dropsWhere || count(found, sql) > count(before, sql)) hits.push({ effect: "data_delete", why: sql });
				}
			}
		}
		if (added.length === 0) continue;
		if (kind === "sql") continue;
		const block = added.join("\n");
		if (kind === "script" || kind === "dependency") hits.push(...scriptHitsOfBlock(path, block));
		else hits.push(...destructiveCode(block.replace(/^\s*(\/\/|#|\*).*$/gm, "")).filter((h) => !h.why.includes("WHERE") && !h.why.startsWith("SQL ")));
	}
	return hits;
}

function inspectFile(file: DiffFile, out: Findings): void {
	const path = (file.newPath ?? file.oldPath)!;
	const live = touchedPaths(file).filter((p) => !exempt(classifyFile(p)));
	if (live.length === 0) {
		const text = file.hunks.flatMap((h) => h.lines.filter((l) => l.kind === "add").map((l) => l.text)).join("\n");
		if (destructiveSql(text) || destructiveCode(text).length > 0) out.reasons.add(`提示：${path}（文档或测试）提及了不可逆操作`);
		return;
	}
	for (const p of live) {
		// 驼峰命名（authService、PaymentController）也要能按词匹配
		const words = p.replace(/([a-z0-9])([A-Z])/g, "$1_$2").replace(/([A-Z]+)([A-Z][a-z])/g, "$1_$2");
		for (const [surface, re] of PATH_SURFACES) {
			if (re.test(p) || re.test(words)) {
				out.surfaces.add(surface);
				out.reasons.add(`改动触及${surface}：${p}`);
			}
		}
	}
	const kind = classifyFile(file.newPath !== null && live.includes(file.newPath) ? file.newPath : live[0]!);
	const changed = file.hunks.flatMap((h) => h.lines.filter((l) => l.kind !== "context").map((l) => l.text)).join("\n");
	for (const [surface, re] of CONTENT_SURFACES) {
		if (re.test(changed)) {
			out.surfaces.add(surface);
			out.reasons.add(`改动内容涉及${surface}：${path}`);
		}
	}
	const definite = definiteHits(path, file);
	for (const hit of [...definite, ...contentHits(path, kind, file)]) {
		// 脚本、SQL、迁移会被直接执行；普通源码里只是「含有调用」，按敏感面处理
		const executes = definite.includes(hit) || kind === "script" || kind === "dependency" || kind === "sql" || (kind === "migration" && hit.effect === "data_delete");
		if (hit.effect === undefined) {
			out.opaque = true;
			out.reasons.add(`分析失败：${path} ${hit.why}`);
		} else if (executes) {
			out.irreversible.add(hit.effect);
			out.reasons.add(`不可逆操作写入 ${path}：${hit.why}`);
		} else {
			out.surfaces.add(EFFECT_SURFACE[hit.effect]!);
			out.reasons.add(`源码含不可逆调用 ${path}：${hit.why}`);
		}
	}
}

function inScope(task: Task, repo: string, path: string): boolean {
	return (task.scope?.resources ?? []).some((g) => {
		if (g.access !== "write") return false;
		if (g.kind === "repo") return g.id === repo;
		if (g.kind !== "path" || !g.id.startsWith(`${repo}:`)) return false;
		const prefix = g.id.slice(repo.length + 1).replace(/\/+$/, "");
		return prefix !== "" && (path === prefix || path.startsWith(`${prefix}/`));
	});
}

export function matchesCriteriaFile(entry: string, repo: string, path: string): boolean {
	const e = (entry.startsWith(`${repo}:`) ? entry.slice(repo.length + 1) : entry).replace(/^\.\//, "");
	if (e.endsWith("/")) return path.startsWith(e);
	if (!e.includes("*")) return path === e || path.startsWith(`${e}/`);
	const re = e.split(/(\*\*\/|\*\*|\*)/).map((p) =>
		p === "**/" ? "(.*/)?" : p === "**" ? ".*" : p === "*" ? "[^/]*" : p.replace(/[.+?^${}()|[\]\\]/g, "\\$&")).join("");
	return new RegExp(`^${re}$`).test(path);
}

/** 改动里有没有会影响界面的源文件（文档与测试不算） */
export const touchesUi = (files: readonly string[]): boolean => files.some((f) => !exempt(classifyFile(f)) && UI_PATH.test(f));
const UI_PATH = /\.(tsx|jsx|vue|svelte|css|scss|less|html)$|(^|\/)web\//i;

function extensionOf(path: string): string {
	const name = path.slice(path.lastIndexOf("/") + 1).toLowerCase();
	const dot = name.lastIndexOf(".");
	return dot > 0 ? name.slice(dot + 1) : name;
}

function analyze(input: RiskInput): RiskAssessment {
	const { task } = input;
	const limits = { ...DEFAULT_THRESHOLDS, ...input.thresholds };
	const out: Findings = { irreversible: new Set(), surfaces: new Set(), reasons: new Set(), unverified: new Set(), opaque: false };
	const novelty: string[] = [];
	/** 不属于敏感面但足以要求 R2 的情形 */
	let elevated = false;
	const raise = (reason: string) => {
		elevated = true;
		out.reasons.add(reason);
	};

	for (const effect of task.scope?.effects ?? []) {
		if (IRREVERSIBLE_EFFECTS.has(effect)) {
			out.irreversible.add(effect);
			out.reasons.add(`任务声明了不可逆副作用：${effect}`);
		}
	}
	/** 已经认定不可逆或无法分析的命令，不再重复说看不出 */
	const unexplained = new Set<string>();
	for (const command of input.commands) {
		const hits = analyzeCommand(command, 0, input.scripts);
		if (hits.length === 0) for (const what of unaccounted(command, 0, input.scripts)) unexplained.add(what);
		for (const hit of hits) {
			const shown = command.length > 120 ? `${command.slice(0, 120)}…` : command;
			if (hit.effect === undefined) {
				out.opaque = true;
				out.reasons.add(`分析失败：${hit.why}（${shown}）`);
			} else {
				out.irreversible.add(hit.effect);
				out.reasons.add(`执行了不可逆命令：${hit.why}（${shown}）`);
			}
		}
	}

	const unknown = [...unexplained];
	for (const what of unknown.slice(0, 10)) out.unverified.add(`看不出这条命令做了什么：${what}`);
	if (unknown.length > 10) out.unverified.add(`还有 ${unknown.length - 10} 条命令看不出做了什么`);

	const known = new Set(input.knownExtensions.map((e) => e.replace(/^\./, "").toLowerCase()));
	const machine = (task.contract?.criteria ?? []).filter((c) => c.check === "machine");
	const { counter } = input;
	const uncovered = new Set<string>();
	let fileCount = 0;
	let changedLines = 0;
	let ui = false;
	for (const { repo, text } of input.diffs) {
		for (const file of parseDiff(text)) {
			const path = (file.newPath ?? file.oldPath)!;
			const paths = touchedPaths(file);
			fileCount++;
			for (const h of file.hunks) changedLines += h.lines.filter((l) => l.kind !== "context").length;
			inspectFile(file, out);
			for (const p of paths) {
				if (!inScope(task, repo, p)) raise(`超出授权范围的改动：${repo}:${p}`);
				if (input.criteriaCommandFiles.some((e) => matchesCriteriaFile(e, repo, p)) && !(counter?.repo === repo && vouches(counter) && counter.checks.includes(p) && classifyFile(p) === "test")) {
					raise(`改动了判据涉及的文件：${p}`);
					out.unverified.add(`判据涉及的文件被本次改动修改，通过结论不可靠：${p}`);
				}
			}
			if (file.newPath !== null && !known.has(extensionOf(path))) novelty.push(`新的文件类型：${extensionOf(path)}（${path}）`);
			if (file.binary) out.unverified.add(`二进制文件无法逐行审阅：${path}`);
			const live = paths.filter((p) => !exempt(classifyFile(p)));
			if (live.length > 0) exercise(file, live, repo, counter, out, raise);
			if (paths.some((p) => !exempt(classifyFile(p)))) {
				if (!machine.some((c) => c.repo === undefined || c.repo === repo)) uncovered.add(repo);
				if (UI_PATH.test(path)) ui = true;
			}
		}
	}
	if (counter?.skipped === undefined && counter?.old === "fail") raise("改动前的检查放到新代码上不通过：要看清是需求变了，还是改了检查凑过去的");
	for (const gap of counter ? counterGaps(counter) : []) out.unverified.add(gap);
	for (const repo of uncovered) out.unverified.add(`仓库 ${repo} 的源码改动没有任何机器判据覆盖`);
	const shots = task.evidence.filter((e) => e.kind === "screenshot" && e.collectedBy !== "agent");
	if (ui && !(shots.some((e) => e.phase === "before") && shots.some((e) => e.phase === "after"))) {
		out.unverified.add(MISSING_SHOTS);
	}

	const criteria = task.contract?.criteria ?? [];
	if (criteria.length === 0) {
		raise("没有验收标准");
		out.unverified.add("没有任何验收标准");
	}
	for (const c of criteria) {
		if (c.status === "pass") continue;
		const label = c.status === "fail" ? "未通过" : c.status === "needs_judgment" ? "需人判断" : "未执行";
		raise(`验收标准${label}：${c.text}`);
		out.unverified.add(`验收标准${label}：${c.text}`);
	}

	const notes = task.agentNotes;
	if (notes.tradeoffs.length + notes.rejectedOptions.length + notes.uncertainties.length === 0) {
		out.unverified.add("执行者没有提供自陈（取舍与不确定点）");
	}

	const v = input.verifier;
	const blocker = v?.findings.some((f) => f.severity === "blocker") ?? false;
	if (!v) out.unverified.add("缺少独立验证");
	else {
		if (v.conclusion !== "pass") raise(`独立验证结论：${v.conclusion}`);
		if (v.conclusion === "unavailable") out.unverified.add("独立验证不可用");
		if (blocker) raise("独立验证发现阻断问题");
	}

	if (input.history.accepted < limits.minAccepted) novelty.push(`同类任务历史接受仅 ${input.history.accepted} 次`);
	if (fileCount > limits.maxFiles) novelty.push(`改动 ${fileCount} 个文件，超过 ${limits.maxFiles}`);
	if (changedLines > limits.maxChangedLines) novelty.push(`改动 ${changedLines} 行，超过 ${limits.maxChangedLines}`);

	const atLeastR2 = elevated || out.surfaces.size > 0;
	// 同模型验证不能作为 R2 以上的通过依据（§6.4）
	if (v && !v.independentModel && (atLeastR2 || out.irreversible.size > 0 || out.opaque)) {
		out.unverified.add("验证器与执行器是同一模型，结论不能作为通过依据");
		elevated = true;
	}

	// 有未覆盖项就不能是 R0：R0 意味着「确认全覆盖」，它是自动验收的前提
	const level: RiskLevel = out.irreversible.size > 0 || out.opaque ? "R3"
		: atLeastR2 || elevated ? "R2"
		: novelty.length > 0 || out.unverified.size > 0 ? "R1" : "R0";
	return {
		level,
		reasons: [...out.reasons],
		sensitiveSurfaces: [...out.surfaces],
		irreversible: [...out.irreversible],
		unverified: [...out.unverified],
		novelty,
		engineVersion: ENGINE_VERSION,
	};
}

/** 按命令把要跑的脚本读进来：记下分析时问过哪些路径，读到后再分析一遍（脚本里还会调脚本），最多三层 */
export async function readScripts(commands: string[], read: (path: string) => Promise<string | null | undefined>): Promise<RepoFiles> {
	const files = new Map<string, string>();
	const tried = new Set<string>();
	for (let round = 0; round < 3; round++) {
		const wanted = new Set<string>();
		const record = { has: (path: string) => (files.has(path) ? true : (wanted.add(path), false)), get: (path: string) => files.get(path) } as RepoFiles;
		for (const command of commands) {
			analyzeCommand(command, 0, record);
			unaccounted(command, 0, record);
		}
		const next = [...wanted].filter((path) => !tried.has(path));
		if (next.length === 0) break;
		for (const path of next) {
			if (tried.size >= MAX_SCRIPTS) return files;
			tried.add(path);
			const text = await read(path);
			if (typeof text === "string") files.set(path, text);
		}
	}
	return files;
}

export function assessRisk(input: RiskInput): RiskAssessment {
	try {
		return analyze(input);
	} catch (err) {
		return {
			level: "R3",
			reasons: [`分析失败：${err instanceof Error ? err.message : String(err)}`],
			sensitiveSurfaces: [],
			irreversible: [],
			unverified: ["风险分析失败，本次改动没有经过任何自动检查"],
			novelty: [],
			engineVersion: ENGINE_VERSION,
		};
	}
}

export function aggregateRisk(children: RiskAssessment[]): RiskAssessment {
	const union = <T>(pick: (r: RiskAssessment) => T[]): T[] => [...new Set(children.flatMap(pick))];
	if (children.length === 0) {
		return { level: "R3", reasons: ["分析失败：没有可聚合的子任务风险"], sensitiveSurfaces: [], irreversible: [], unverified: ["没有可聚合的子任务风险"], novelty: [], engineVersion: ENGINE_VERSION };
	}
	return {
		level: children.reduce<RiskLevel>((max, r) => (RISK_ORDER[r.level] > RISK_ORDER[max] ? r.level : max), "R0"),
		reasons: union((r) => r.reasons),
		sensitiveSurfaces: union((r) => r.sensitiveSurfaces),
		irreversible: union((r) => r.irreversible),
		unverified: union((r) => r.unverified),
		novelty: union((r) => r.novelty),
		engineVersion: ENGINE_VERSION,
	};
}
