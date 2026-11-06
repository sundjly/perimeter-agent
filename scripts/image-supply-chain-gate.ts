#!/usr/bin/env node
/**
 * W14 镜像与 vendor 供应链扫描门禁（image-supply-chain）。
 *
 * 输入：trivy 漏洞 JSON 报告（每个扫描目标一份，由 scripts/image-supply-chain.sh 产生）
 * 与例外清单 deploy/vuln-allowlist.yaml（yaml 已是运行时依赖，无新增）。
 *
 * 门禁规则（一条都不能让）：
 * - CRITICAL（无论有无修复版本）→ 失败，除非清单里有有效豁免条目（id+target 精确匹配）。
 * - HIGH 且有修复版本（trivy FixedVersion 非空）→ 失败，除非有效豁免。
 * - HIGH 无修复版本 / MEDIUM / LOW / UNKNOWN → 只报告不失败。
 * - 清单结构非法（缺必填字段 id/target/reason/expiry、类型错或日期不是真实日历日期）→ 失败，不悄悄降级。
 * - 过期条目（expiry < 当前 UTC 日期，按字典序比较 ISO 日期）视为无效并使门禁失败，
 *   强制清理或续期；有效但本次未命中任何漏洞的条目只提示 stale，不失败。
 * - 报告信封必须与受支持的 trivy JSON 形状一致（SchemaVersion=2、非空 ArtifactName、
 *   ArtifactType 与 --target 声明的目标类型一致：image 目标须 container_image，fs 目标须
 *   filesystem/cyclonedx——后者是 trivy sbom 扫 SBOM 输入的信封，2026-11-06 实测）。
 *   仅 fs 目标允许省略 Results（零发现形态）；image 报告缺 Results 一律拒绝。
 *   漏洞条目的 Severity 必须是已知枚举字符串、FixedVersion 存在时必须是字符串，
 *   否则非零退出（fail-closed，损坏字段不得降级为 UNKNOWN/无修复）。
 * - 报告或清单不可读/不合法 → 失败（fail-closed）。离线拿不到 DB 是脚本层的事（见 sh），
 *   本门禁只判定已产出的报告。
 *
 * 退出码：0=通过；1=门禁失败（含输入不合法）；2=用法错误。
 *
 * 用法：node scripts/image-supply-chain-gate.ts --allowlist deploy/vuln-allowlist.yaml \
 *         --target <名>:image=<trivy.json> [--target <名>:fs=<trivy.json>] ... \
 *         [--summary-out <file>] [--now <ISO 日期>]
 * 省略 --summary-out 时简表走 stdout；统计/诊断一律走 stderr，不污染产物。
 */
import { readFileSync, writeFileSync } from "node:fs";
import { parse as parseYaml } from "yaml";

/** 固定错误类别：调用方（测试/CLI）按 code 判定，不解析消息文本 */
export class GateError extends Error {
	code: string;
	constructor(code: string, message: string) {
		super(message);
		this.code = code;
	}
}

export interface AllowlistEntry {
	id: string;
	target: string;
	reason: string;
	/** ISO 日期 YYYY-MM-DD；到期日当天仍有效，次日失效 */
	expiry: string;
}

export interface VulnFinding {
	id: string;
	pkg: string;
	installed: string;
	/** trivy FixedVersion trim 后非空才有值（多个修复分支逗号分隔原样保留） */
	fixed: string | null;
	severity: string;
	target: string;
	url: string | null;
}

export interface TargetStats {
	target: string;
	/** trivy 各生态 Packages 合计数（同镜像 os-pkgs 与 lang-pkgs 分节，不跨节去重） */
	packageCount: number;
	counts: Record<string, number>;
}

export type FailureKind = "unmitigated" | "allowlist_invalid" | "allowlist_expired";

export interface GateFailure {
	kind: FailureKind;
	target: string | null;
	detail: string;
}

export interface GateReport {
	ok: boolean;
	today: string;
	failures: GateFailure[];
	warnings: string[];
	/** 本次实际命中豁免的 finding 数 */
	mitigated: number;
	stats: TargetStats[];
	/** HIGH/CRITICAL 明细（含已豁免，exempt 标注） */
	criticalHigh: { finding: VulnFinding; exempt: boolean }[];
}

const SEVERITIES = ["CRITICAL", "HIGH", "MEDIUM", "LOW", "UNKNOWN"] as const;
const DATE_PATTERN = /^\d{4}-\d{2}-\d{2}$/;

/** 扫描目标类型：--target 显式声明；报告 ArtifactType 必须与之匹配（W14-r1 fail-closed） */
export type TargetKind = "image" | "fs";
/** image 目标收 container_image（docker save tar / registry 镜像扫描）；
 * fs 目标收 filesystem（trivy fs 直扫目录）与 cyclonedx（trivy sbom 扫 SBOM 输入的信封，实测）。 */
const ACCEPTED_ARTIFACT_TYPES: Record<TargetKind, readonly string[]> = {
	image: ["container_image"],
	fs: ["filesystem", "cyclonedx"],
};

/** 报告信封校验：SchemaVersion/ArtifactName/ArtifactType 与目标类型一致，不符抛固定类别 GateError */
export function validateEnvelope(doc: Record<string, unknown>, target: string, kind: TargetKind): void {
	if (doc["SchemaVersion"] !== 2) {
		throw new GateError("report_schema_version_invalid", `trivy 报告（${target}）SchemaVersion 必须是 2：${JSON.stringify(doc["SchemaVersion"]) ?? "（缺失）"}`);
	}
	const artifactName = doc["ArtifactName"];
	if (typeof artifactName !== "string" || artifactName.trim().length === 0) {
		throw new GateError("report_artifact_name_invalid", `trivy 报告（${target}）ArtifactName 必须是非空字符串`);
	}
	const artifactType = doc["ArtifactType"];
	if (typeof artifactType !== "string" || !ACCEPTED_ARTIFACT_TYPES[kind].includes(artifactType)) {
		throw new GateError("report_artifact_type_mismatch", `trivy 报告（${target}）ArtifactType=${JSON.stringify(artifactType) ?? "（缺失）"} 与 --target ${target}:${kind} 不符（允许：${ACCEPTED_ARTIFACT_TYPES[kind].join("/")}）`);
	}
}

/** 真实日历日期校验（月份、月末、闰年）；外形已由 DATE_PATTERN 保证 */
export function isCalendarDate(s: string): boolean {
	const [y, m, d] = s.split("-").map(Number);
	if (m === undefined || d === undefined || m < 1 || m > 12) return false;
	const leap = (y! % 4 === 0 && y! % 100 !== 0) || y! % 400 === 0;
	const monthDays = [31, leap ? 29 : 28, 31, 30, 31, 30, 31, 31, 30, 31, 30, 31];
	return d >= 1 && d <= monthDays[m - 1]!;
}

/** 解析并校验例外清单原文；任何形状不符都抛固定类别 GateError，不做静默降级 */
export function parseAllowlist(raw: string): AllowlistEntry[] {
	let doc: unknown;
	try {
		doc = parseYaml(raw);
	} catch (err) {
		throw new GateError("allowlist_not_yaml", `allowlist 不是合法 YAML（${String(err)}）`);
	}
	if (typeof doc !== "object" || doc === null || Array.isArray(doc)) {
		throw new GateError("allowlist_not_object", "allowlist 顶层必须是 YAML object");
	}
	const entries = (doc as Record<string, unknown>)["entries"];
	if (entries === undefined) {
		throw new GateError("entries_missing", "allowlist 缺少 entries 键（无条目时显式写 entries: []）");
	}
	if (!Array.isArray(entries)) {
		throw new GateError("entries_not_array", "allowlist entries 必须是数组");
	}
	const parsed: AllowlistEntry[] = [];
	for (let i = 0; i < entries.length; i++) {
		const item = entries[i];
		if (typeof item !== "object" || item === null || Array.isArray(item)) {
			throw new GateError("entry_not_object", `entries[${i}] 必须是 object`);
		}
		const rec = item as Record<string, unknown>;
		const fields: Record<string, string> = {};
		for (const field of ["id", "target", "reason", "expiry"] as const) {
			const value = rec[field];
			if (typeof value !== "string" || value.trim().length === 0) {
				throw new GateError("entry_field_missing", `entries[${i}] 缺少非空字符串字段 ${field}`);
			}
			fields[field] = value.trim();
		}
		if (!DATE_PATTERN.test(fields.expiry!)) {
			throw new GateError("expiry_invalid", `entries[${i}] expiry 必须是 YYYY-MM-DD：${fields.expiry}`);
		}
		if (!isCalendarDate(fields.expiry!)) {
			throw new GateError("expiry_invalid", `entries[${i}] expiry 不是真实日历日期：${fields.expiry}`);
		}
		parsed.push({ id: fields.id!, target: fields.target!, reason: fields.reason!, expiry: fields.expiry! });
	}
	return parsed;
}

/** 从一份 trivy JSON 报告提取 findings 与包证据计数；先做信封校验，形状不符抛固定类别 GateError */
export function extractFindings(doc: unknown, target: string, kind: TargetKind): { findings: VulnFinding[]; packageCount: number } {
	if (typeof doc !== "object" || doc === null || Array.isArray(doc)) {
		throw new GateError("report_not_object", `trivy 报告（${target}）顶层必须是 JSON object`);
	}
	validateEnvelope(doc as Record<string, unknown>, target, kind);
	const results = (doc as Record<string, unknown>)["Results"];
	if (results === undefined) {
		// trivy 在零发现时不写 Results 键：仅 fs 目标是合法输出形态（fs 实测 2026-11-06，
		// sbom 输入零发现同理）；image 报告缺 Results 一律拒绝，不得当零漏洞放行
		if (kind !== "fs") {
			throw new GateError("report_results_missing", `trivy 报告（${target}）缺 Results：image 目标不接受无扫描结果报告`);
		}
		return { findings: [], packageCount: 0 };
	}
	if (!Array.isArray(results)) {
		throw new GateError("results_missing", `trivy 报告（${target}）的 Results 不是数组`);
	}
	const findings: VulnFinding[] = [];
	let packageCount = 0;
	for (let i = 0; i < results.length; i++) {
		const r = results[i];
		if (typeof r !== "object" || r === null) {
			throw new GateError("result_not_object", `Results[${i}]（${target}）必须是 object`);
		}
		const rec = r as Record<string, unknown>;
		if (Array.isArray(rec["Packages"])) packageCount += rec["Packages"].length;
		const vulns = rec["Vulnerabilities"];
		if (vulns === undefined || vulns === null) continue;
		if (!Array.isArray(vulns)) {
			throw new GateError("vulnerabilities_not_array", `Results[${i}].Vulnerabilities（${target}）必须是数组`);
		}
		for (const v of vulns) {
			if (typeof v !== "object" || v === null) {
				throw new GateError("vuln_not_object", `Results[${i}].Vulnerabilities[]（${target}）必须是 object`);
			}
			const vuln = v as Record<string, unknown>;
			const id = vuln["VulnerabilityID"];
			const pkg = vuln["PkgName"];
			if (typeof id !== "string" || id.length === 0 || typeof pkg !== "string" || pkg.length === 0) {
				throw new GateError("vuln_field_missing", `Results[${i}]（${target}）漏洞缺少 VulnerabilityID/PkgName`);
			}
			// Severity/FixedVersion 严格校验（W14-r1 fail-closed）：损坏字段不得静默降级为
			// UNKNOWN/无修复——那会把本应拦截的 HIGH/CRITICAL 放行
			const sevRaw = vuln["Severity"];
			if (typeof sevRaw !== "string" || !(SEVERITIES as readonly string[]).includes(sevRaw)) {
				throw new GateError("vuln_severity_invalid", `Results[${i}]（${target}）漏洞 ${id} Severity 必须是已知枚举字符串（${SEVERITIES.join("/")}）：${JSON.stringify(sevRaw) ?? "（缺失）"}`);
			}
			const fixedRaw = vuln["FixedVersion"];
			if (fixedRaw !== undefined && typeof fixedRaw !== "string") {
				throw new GateError("vuln_fixed_version_invalid", `Results[${i}]（${target}）漏洞 ${id} FixedVersion 存在时必须是字符串：${JSON.stringify(fixedRaw)}`);
			}
			const installed = vuln["InstalledVersion"];
			const url = vuln["PrimaryURL"];
			findings.push({
				id,
				pkg,
				installed: typeof installed === "string" ? installed : "unknown",
				fixed: typeof fixedRaw === "string" && fixedRaw.trim().length > 0 ? fixedRaw.trim() : null,
				severity: sevRaw,
				target,
				url: typeof url === "string" ? url : null,
			});
		}
	}
	return { findings, packageCount };
}

/** 判定核心。findings 已按目标分组；today 为 UTC YYYY-MM-DD（测试注入）。 */
export function evaluateGate(opts: {
	today: string;
	allowlist: AllowlistEntry[];
	findingsByTarget: Map<string, VulnFinding[]>;
	packageCountByTarget: Map<string, number>;
}): GateReport {
	const failures: GateFailure[] = [];
	const warnings: string[] = [];
	// 过期条目整体无效并使门禁失败（强制清理/续期），即便对应漏洞已不存在
	for (const entry of opts.allowlist) {
		if (entry.expiry < opts.today) {
			failures.push({
				kind: "allowlist_expired",
				target: entry.target,
				detail: `豁免条目 ${entry.id}（target=${entry.target}）已于 ${entry.expiry} 过期：视为无效，请删除或凭理由续期`,
			});
		}
	}
	const stats: TargetStats[] = [];
	const criticalHigh: { finding: VulnFinding; exempt: boolean }[] = [];
	let mitigated = 0;
	const targets = [...opts.findingsByTarget.keys()].sort();
	for (const target of targets) {
		const findings = opts.findingsByTarget.get(target)!;
		const counts: Record<string, number> = {};
		for (const f of findings) counts[f.severity] = (counts[f.severity] ?? 0) + 1;
		stats.push({ target, packageCount: opts.packageCountByTarget.get(target) ?? 0, counts });
		const exemptFor = (f: VulnFinding): boolean =>
			opts.allowlist.some((e) => e.id === f.id && e.target === target && e.expiry >= opts.today);
		for (const f of findings) {
			if (f.severity === "CRITICAL" || f.severity === "HIGH") criticalHigh.push({ finding: f, exempt: exemptFor(f) });
			// 门禁规则：CRITICAL 一律拦截；HIGH 只有存在修复版本才拦截（无修复无法处置，只报告）
			const blocking = f.severity === "CRITICAL" || (f.severity === "HIGH" && f.fixed !== null);
			if (!blocking) continue;
			if (exemptFor(f)) {
				mitigated++;
				continue;
			}
			failures.push({
				kind: "unmitigated",
				target,
				detail: `${f.severity} ${f.id} ${f.pkg} ${f.installed}${f.fixed ? ` → 修复版本 ${f.fixed}` : ""}（target=${target}）无有效豁免`,
			});
		}
	}
	// 有效但未命中的条目提示清理（不失败）
	const hitIds = new Set([...opts.findingsByTarget.entries()].flatMap(([t, fs]) => fs.filter((f) => f.severity === "CRITICAL" || f.severity === "HIGH").map((f) => `${f.id}@${t}`)));
	for (const entry of opts.allowlist) {
		if (entry.expiry >= opts.today && !hitIds.has(`${entry.id}@${entry.target}`)) {
			warnings.push(`豁免条目 ${entry.id}（target=${entry.target}）本次扫描未命中对应漏洞（stale），建议清理`);
		}
	}
	return { ok: failures.length === 0, today: opts.today, failures, warnings, mitigated, stats, criticalHigh };
}

const ORDER: Map<string, number> = new Map(SEVERITIES.map((s, i) => [s, i]));

function severityRank(s: string): number {
	return ORDER.get(s) ?? SEVERITIES.length;
}

/** 简表（markdown）：判定结果、失败明细、各目标统计、HIGH/CRITICAL 全量明细（含豁免标注） */
export function renderSummary(report: GateReport): string {
	const lines: string[] = [];
	lines.push(`# 供应链扫描门禁简表`);
	lines.push("");
	lines.push(`- 判定：**${report.ok ? "PASS" : "FAIL"}**（UTC ${report.today}；豁免命中 ${report.mitigated} 条）`);
	for (const f of report.failures) lines.push(`- 失败[${f.kind}]${f.target ? `（${f.target}）` : ""}：${f.detail}`);
	for (const w of report.warnings) lines.push(`- 提示：${w}`);
	lines.push("");
	lines.push("## 各目标统计");
	lines.push("");
	lines.push("| 目标 | 包证据 | CRITICAL | HIGH | MEDIUM | LOW | UNKNOWN |");
	lines.push("|---|---|---|---|---|---|---|");
	for (const s of report.stats) {
		lines.push(`| ${s.target} | ${s.packageCount} | ${s.counts["CRITICAL"] ?? 0} | ${s.counts["HIGH"] ?? 0} | ${s.counts["MEDIUM"] ?? 0} | ${s.counts["LOW"] ?? 0} | ${s.counts["UNKNOWN"] ?? 0} |`);
	}
	lines.push("");
	lines.push("## HIGH/CRITICAL 明细");
	lines.push("");
	if (report.criticalHigh.length === 0) {
		lines.push("（无 HIGH/CRITICAL 发现）");
	} else {
		lines.push("| 目标 | ID | 包 | 安装版本 | 修复版本 | 严重度 | 豁免 |");
		lines.push("|---|---|---|---|---|---|---|");
		const sorted = [...report.criticalHigh].sort((a, b) =>
			severityRank(a.finding.severity) - severityRank(b.finding.severity)
			|| a.finding.id.localeCompare(b.finding.id)
			|| a.finding.pkg.localeCompare(b.finding.pkg));
		for (const { finding: f, exempt } of sorted) {
			lines.push(`| ${f.target} | ${f.id} | ${f.pkg} | ${f.installed} | ${f.fixed ?? "（无）"} | ${f.severity} | ${exempt ? "是" : "否"} |`);
		}
	}
	return `${lines.join("\n")}\n`;
}

/** 当前 UTC 日期 YYYY-MM-DD */
function utcToday(now?: Date): string {
	return (now ?? new Date()).toISOString().slice(0, 10);
}

/** CLI 入口；返回退出码（不直接 process.exit，沿用本仓 bounded runner 纪律） */
export function main(argv: string[]): number {
	try {
		let allowlistPath: string | undefined;
		let summaryOut: string | undefined;
		let nowArg: string | undefined;
		const targets: { name: string; kind: TargetKind; file: string }[] = [];
		for (let i = 0; i < argv.length; i++) {
			const arg = argv[i]!;
			const value = argv[i + 1];
			if (value === undefined) throw new GateError("usage", `参数 ${arg} 缺少值。用法见文件头注释`);
			if (arg === "--allowlist") { allowlistPath = value; i++; }
			else if (arg === "--summary-out") { summaryOut = value; i++; }
			else if (arg === "--now") { nowArg = value; i++; }
			else if (arg === "--target") {
				// 形如 <名>:<image|fs>=<trivy.json>：目标类型必须显式声明，用于报告信封校验
				const eq = value.indexOf("=");
				const head = eq > 0 ? value.slice(0, eq) : "";
				const colon = head.lastIndexOf(":");
				const kind = colon > 0 ? head.slice(colon + 1) : "";
				const name = colon > 0 ? head.slice(0, colon) : "";
				if (eq <= 0 || colon <= 0 || (kind !== "image" && kind !== "fs") || name.length === 0) {
					throw new GateError("usage", `--target 需要 <名称>:<image|fs>=<trivy.json 路径>：${value}`);
				}
				targets.push({ name, kind: kind as TargetKind, file: value.slice(eq + 1) });
				i++;
			} else throw new GateError("usage", `未知参数：${arg}`);
		}
		if (allowlistPath === undefined || targets.length === 0) {
			throw new GateError("usage", "需要 --allowlist 与至少一个 --target");
		}
		let now: Date | undefined;
		if (nowArg !== undefined) {
			now = new Date(nowArg);
			if (Number.isNaN(now.getTime())) throw new GateError("usage", `--now 不是合法日期：${nowArg}`);
		}
		const today = utcToday(now);
		const findingsByTarget = new Map<string, VulnFinding[]>();
		const packageCountByTarget = new Map<string, number>();
		let allowlist: AllowlistEntry[];
		try {
			allowlist = parseAllowlist(readFileSync(allowlistPath, "utf8"));
		} catch (err) {
			if (err instanceof GateError) {
				// 清单不可读或不合法属门禁失败（fail-closed），不是崩溃
				const report: GateReport = { ok: false, today, failures: [{ kind: "allowlist_invalid", target: null, detail: `allowlist 不可用（${err.code}）：${err.message}` }], warnings: [], mitigated: 0, stats: [], criticalHigh: [] };
				emit(report, summaryOut);
				return 1;
			}
			throw err;
		}
		for (const t of targets) {
			let doc: unknown;
			try {
				doc = JSON.parse(readFileSync(t.file, "utf8"));
			} catch (err) {
				// 报告缺失/损坏 = 该目标无有效扫描证据 = 门禁失败，不得视为无漏洞
				const report: GateReport = { ok: false, today, failures: [{ kind: "allowlist_invalid", target: t.name, detail: `trivy 报告不可读（${t.file}）：${String(err)}` }], warnings: [], mitigated: 0, stats: [], criticalHigh: [] };
				emit(report, summaryOut);
				return 1;
			}
			let extracted: { findings: VulnFinding[]; packageCount: number };
			try {
				extracted = extractFindings(doc, t.name, t.kind);
			} catch (err) {
				if (!(err instanceof GateError)) throw err;
				// 信封/字段不合法 = 无有效扫描证据 = 门禁失败（与不可读同径，fail-closed）
				const report: GateReport = { ok: false, today, failures: [{ kind: "allowlist_invalid", target: t.name, detail: `trivy 报告不合法（${t.file}）：${err.message}` }], warnings: [], mitigated: 0, stats: [], criticalHigh: [] };
				emit(report, summaryOut);
				return 1;
			}
			findingsByTarget.set(t.name, extracted.findings);
			packageCountByTarget.set(t.name, extracted.packageCount);
		}
		const report = evaluateGate({ today, allowlist, findingsByTarget, packageCountByTarget });
		emit(report, summaryOut);
		for (const w of report.warnings) console.error(`image-supply-chain-gate: 提示: ${w}`);
		console.error(`image-supply-chain-gate: 判定=${report.ok ? "PASS" : "FAIL"} 失败数=${report.failures.length} 豁免命中=${report.mitigated}`);
		return report.ok ? 0 : 1;
	} catch (err) {
		if (err instanceof GateError) console.error(`image-supply-chain-gate: ${err.code}: ${err.message}`);
		else console.error(`image-supply-chain-gate: unexpected_error: ${err instanceof Error ? (err.stack ?? err.message) : String(err)}`);
		return err instanceof GateError && err.code === "usage" ? 2 : 1;
	}
}

function emit(report: GateReport, summaryOut: string | undefined): void {
	const text = renderSummary(report);
	if (summaryOut !== undefined) {
		writeFileSync(summaryOut, text);
		console.error(`image-supply-chain-gate: 简表 -> ${summaryOut}`);
	} else {
		process.stdout.write(text);
	}
}

if (process.argv[1] && import.meta.filename === process.argv[1]) {
	process.exitCode = main(process.argv.slice(2));
}
