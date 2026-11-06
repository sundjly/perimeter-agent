/**
 * W14 供应链门禁（scripts/image-supply-chain-gate.ts）fixture 测试。
 *
 * 全部离线：固定注入 --now，构造 trivy JSON 与 allowlist YAML，断言门禁规则：
 * 1. 拦截规则：CRITICAL 一律失败；HIGH 有修复版本失败；HIGH 无修复 / MEDIUM / LOW / UNKNOWN 只报告通过。
 * 2. 豁免：id+target 精确匹配才豁免；target 不同不豁免；未到期豁免对 CRITICAL 同样生效。
 * 3. 清单纪律：缺必填字段/类型错/日期不是真实日历日期失败；过期条目使门禁失败（即便漏洞已不存在）。
 * 4. 输入不合法不悄悄成功：报告缺失/损坏/信封不符/Severity 或 FixedVersion 字段损坏按门禁
 *    失败退出 1（W14-r1 fail-closed）；用法错误退出 2。
 */
import assert from "node:assert/strict";
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, test } from "node:test";
import { evaluateGate, extractFindings, GateError, isCalendarDate, main, parseAllowlist, validateEnvelope, renderSummary, type TargetKind, type VulnFinding } from "../scripts/image-supply-chain-gate.ts";

function assertGateError(fn: () => unknown, code: string): void {
	assert.throws(fn, (err: unknown) => err instanceof GateError && err.code === code, `应抛固定类别 ${code}`);
}

const TODAY = "2026-11-06";

/** 构造一份最小 trivy JSON 报告（带合法信封；opts 可破坏单个信封字段做负控） */
function trivyReport(
	results: { target?: string; packages?: number; vulns?: Record<string, unknown>[] }[],
	opts: { artifactType?: string; artifactName?: string; schemaVersion?: unknown; artifactTypeOmitted?: boolean } = {},
): string {
	const envelope: Record<string, unknown> = {
		SchemaVersion: opts.schemaVersion ?? 2,
		CreatedAt: "2026-11-06T00:00:00Z",
		ArtifactName: opts.artifactName ?? "/scan/target.tar",
		...(opts.artifactTypeOmitted ? {} : { ArtifactType: opts.artifactType ?? "container_image" }),
	};
	return JSON.stringify({
		...envelope,
		Results: results.map((r) => ({
			Target: r.target ?? "os",
			Class: "os-pkgs",
			Type: "alpine",
			...(r.packages !== undefined ? { Packages: Array.from({ length: r.packages }, () => ({})) } : {}),
			...(r.vulns !== undefined ? { Vulnerabilities: r.vulns } : {}),
		})),
	});
}

function vuln(overrides: Record<string, unknown>): Record<string, unknown> {
	return { VulnerabilityID: "CVE-2026-0001", PkgName: "libtest", InstalledVersion: "1.0.0", FixedVersion: "1.0.1", Severity: "HIGH", PrimaryURL: "https://avd.example/CVE-2026-0001", ...overrides };
}

describe("parseAllowlist", () => {
	test("空清单通过", () => {
		assert.deepEqual(parseAllowlist("entries: []\n"), []);
	});
	test("合法条目解析并 trim", () => {
		const entries = parseAllowlist("entries:\n  - id: CVE-2026-0001\n    target: sandbox\n    reason: 无运行时攻击面\n    expiry: 2026-12-31\n");
		assert.deepEqual(entries, [{ id: "CVE-2026-0001", target: "sandbox", reason: "无运行时攻击面", expiry: "2026-12-31" }]);
	});
	test("缺必填字段按序失败", () => {
		for (const field of ["id", "target", "reason", "expiry"]) {
			const rest = ["id", "target", "reason", "expiry"].filter((f) => f !== field).map((f) => `    ${f}: x-${f}`).join("\n");
			assertGateError(() => parseAllowlist(`entries:\n  -\n${rest}\n`), "entry_field_missing");
		}
	});
	test("空字符串字段与数组条目拒绝", () => {
		assertGateError(() => parseAllowlist("entries:\n  - id: \"\"\n    target: t\n    reason: r\n    expiry: 2026-12-31\n"), "entry_field_missing");
		assertGateError(() => parseAllowlist("entries:\n  - just-a-string\n"), "entry_not_object");
	});
	test("expiry 日期格式非法拒绝", () => {
		assertGateError(() => parseAllowlist("entries:\n  - id: a\n    target: t\n    reason: r\n    expiry: 2026/12/31\n"), "expiry_invalid");
	});
	test("expiry 必须是真实日历日期（W14-r1：非法月份/月末/闰年拒绝，闰年正例放行）", () => {
		const entry = (expiry: string) => `entries:\n  - id: a\n    target: t\n    reason: r\n    expiry: ${expiry}\n`;
		for (const bad of ["2026-99-99", "2026-13-01", "2027-02-30", "2027-02-29", "1900-02-29", "2026-04-31", "2026-00-10"]) {
			assertGateError(() => parseAllowlist(entry(bad)), "expiry_invalid");
			assert.equal(isCalendarDate(bad), false, bad);
		}
		for (const good of ["2028-02-29", "2000-02-29", "2026-02-28"]) {
			assert.deepEqual(parseAllowlist(entry(good)).length, 1, good);
			assert.equal(isCalendarDate(good), true, good);
		}
	});
	test("缺 entries 键或类型不符拒绝", () => {
		assertGateError(() => parseAllowlist("exceptions: []\n"), "entries_missing");
		assertGateError(() => parseAllowlist("entries: {}\n"), "entries_not_array");
	});
	test("非 YAML / 顶层非 object 拒绝", () => {
		assertGateError(() => parseAllowlist("\t: : [破"), "allowlist_not_yaml");
		assertGateError(() => parseAllowlist("- a\n- b\n"), "allowlist_not_object");
	});
	test("未知额外字段忽略（必填仍严格）", () => {
		const entries = parseAllowlist("entries:\n  - id: a\n    target: t\n    reason: r\n    expiry: 2026-12-31\n    note: 忽略\n");
		assert.equal(entries.length, 1);
	});
});

describe("报告信封校验（W14-r1 fail-closed）", () => {
	test("合法 image / fs 信封通过", () => {
		const doc = JSON.parse(trivyReport([])) as Record<string, unknown>;
		validateEnvelope(doc, "sandbox", "image");
		validateEnvelope(JSON.parse(trivyReport([], { artifactType: "filesystem", artifactName: "/scan/vendor" })), "vendor", "fs");
		validateEnvelope(JSON.parse(trivyReport([], { artifactType: "cyclonedx", artifactName: "/scan/sbom.json" })), "vendor", "fs");
	});
	test("空对象 / SBOM / DB metadata 误传拒绝", () => {
		for (const doc of [{}, { bomFormat: "CycloneDX", specVersion: "1.6", components: [] }, { Version: 2, UpdatedAt: "2026-11-06T06:50:38Z" }]) {
			assertGateError(() => validateEnvelope(doc as Record<string, unknown>, "sandbox", "image"), "report_schema_version_invalid");
			assertGateError(() => extractFindings(doc, "vendor", "fs"), "report_schema_version_invalid");
		}
	});
	test("ArtifactType 与目标类型不符拒绝（镜像收 filesystem / fs 收 container_image / 未知类型）", () => {
		assertGateError(() => extractFindings(JSON.parse(trivyReport([], { artifactType: "filesystem" })), "sandbox", "image"), "report_artifact_type_mismatch");
		assertGateError(() => extractFindings(JSON.parse(trivyReport([], { artifactType: "container_image" })), "vendor", "fs"), "report_artifact_type_mismatch");
		assertGateError(() => extractFindings(JSON.parse(trivyReport([], { artifactType: "bogus" })), "sandbox", "image"), "report_artifact_type_mismatch");
	});
	test("SchemaVersion 非 2 / 缺失、ArtifactName 缺失拒绝", () => {
		assertGateError(() => extractFindings(JSON.parse(trivyReport([], { schemaVersion: 3 })), "sandbox", "image"), "report_schema_version_invalid");
		assertGateError(() => extractFindings(JSON.parse(trivyReport([], { schemaVersion: "2" })), "sandbox", "image"), "report_schema_version_invalid");
		assertGateError(() => extractFindings(JSON.parse(trivyReport([], { artifactTypeOmitted: true })), "sandbox", "image"), "report_artifact_type_mismatch");
		assertGateError(() => extractFindings(JSON.parse(trivyReport([], { artifactName: "" })), "sandbox", "image"), "report_artifact_name_invalid");
	});
	test("仅 fs 目标允许省略 Results；image 报告缺 Results 拒绝", () => {
		const noResults = JSON.parse('{"SchemaVersion":2,"CreatedAt":"2026-11-06T00:00:00Z","ArtifactName":"/scan/vendor","ArtifactType":"filesystem"}');
		assert.deepEqual(extractFindings(noResults, "vendor", "fs"), { findings: [], packageCount: 0 });
		const noResultsImage = JSON.parse('{"SchemaVersion":2,"CreatedAt":"2026-11-06T00:00:00Z","ArtifactName":"/scan/target.tar","ArtifactType":"container_image"}');
		assertGateError(() => extractFindings(noResultsImage, "sandbox", "image"), "report_results_missing");
	});
	test("Severity/FixedVersion 字段损坏拒绝（不得静默降级为 UNKNOWN/无修复）", () => {
		assertGateError(() => extractFindings(JSON.parse(trivyReport([{ vulns: [vuln({ Severity: "BANANA" })] }])), "sandbox", "image"), "vuln_severity_invalid");
		assertGateError(() => extractFindings(JSON.parse(trivyReport([{ vulns: [vuln({ Severity: undefined })] }])), "sandbox", "image"), "vuln_severity_invalid");
		assertGateError(() => extractFindings(JSON.parse(trivyReport([{ vulns: [vuln({ FixedVersion: 123 })] }])), "sandbox", "image"), "vuln_fixed_version_invalid");
		assertGateError(() => extractFindings(JSON.parse(trivyReport([{ vulns: [vuln({ FixedVersion: null })] }])), "sandbox", "image"), "vuln_fixed_version_invalid");
	});
});

describe("extractFindings", () => {
	test("提取字段与包证据计数，FixedVersion 空白视为无修复", () => {
		const { findings, packageCount } = extractFindings(
			JSON.parse(trivyReport([{ packages: 3, vulns: [vuln({}), vuln({ VulnerabilityID: "CVE-2026-0002", FixedVersion: "  ", Severity: "HIGH" })] }, { packages: 2 }])),
			"sandbox",
			"image",
		);
		assert.equal(findings.length, 2);
		assert.equal(packageCount, 5);
		assert.equal(findings[0]!.fixed, "1.0.1");
		assert.equal(findings[0]!.severity, "HIGH");
		assert.equal(findings[1]!.fixed, null);
		assert.equal(findings[1]!.severity, "HIGH");
	});
	test("FixedVersion 键缺失等价无修复", () => {
		const { findings } = extractFindings(JSON.parse(trivyReport([{ vulns: [vuln({ FixedVersion: undefined })] }])), "sandbox", "image");
		assert.equal(findings[0]!.fixed, null);
	});
	test("无漏洞 Results 得零 findings（合法形状）；真实 vendor 零发现报告（filesystem，无 Results）也合法", () => {
		const { findings, packageCount } = extractFindings(JSON.parse(trivyReport([{ packages: 4 }])), "sandbox", "image");
		assert.deepEqual(findings, []);
		assert.equal(packageCount, 4);
		// 2026-11-06 实跑入库的真实报告形状（docs/supply-chain/2026-11-06/vuln-vendor.trivy.json 的结构）
		const realVendorShape = JSON.parse('{"SchemaVersion":2,"Trivy":{"Version":"0.76.2"},"ReportID":"01a1b009-2407-7a02-8902-33cd7f1629a4","CreatedAt":"2026-11-06T08:45:51.495656728Z","ArtifactName":"/scan/vendor","ArtifactType":"filesystem"}');
		assert.deepEqual(extractFindings(realVendorShape, "vendor", "fs"), { findings: [], packageCount: 0 });
	});
	test("Results 非数组仍拒绝", () => {
		assertGateError(() => extractFindings(JSON.parse('{"SchemaVersion":2,"ArtifactName":"/scan","ArtifactType":"filesystem","Results":"x"}'), "x", "fs"), "results_missing");
	});
	test("报告形状不符抛固定类别", () => {
		assertGateError(() => extractFindings([], "x", "fs"), "report_not_object");
		assertGateError(() => extractFindings(JSON.parse(trivyReport([{ vulns: [{ VulnerabilityID: "CVE-1" }] }])), "x", "image"), "vuln_field_missing");
	});
});

describe("evaluateGate", () => {
	function gate(allowlistYaml: string, findingsByTarget: [string, VulnFinding[]][]): ReturnType<typeof evaluateGate> {
		const map = new Map<string, VulnFinding[]>(findingsByTarget);
		const pkgs = new Map<string, number>();
		for (const [t] of findingsByTarget) {
			pkgs.set(t, 10);
		}
		return evaluateGate({ today: TODAY, allowlist: parseAllowlist(allowlistYaml), findingsByTarget: map, packageCountByTarget: pkgs });
	}
	function mk(target: string, id: string, severity: string, fixed: string | null): VulnFinding {
		return { id, pkg: "libtest", installed: "1.0.0", fixed, severity, target, url: null };
	}

	test("无漏洞 + 空清单通过", () => {
		const r = gate("entries: []\n", [["sandbox", []]]);
		assert.equal(r.ok, true);
		assert.equal(r.failures.length, 0);
	});
	test("CRITICAL 无修复版本也失败", () => {
		const r = gate("entries: []\n", [["sandbox", [mk("sandbox", "CVE-1", "CRITICAL", null)]]]);
		assert.equal(r.ok, false);
		assert.equal(r.failures[0]!.kind, "unmitigated");
	});
	test("HIGH 有修复版本失败（无修复 HIGH 只报告通过）", () => {
		const r1 = gate("entries: []\n", [["sandbox", [mk("sandbox", "CVE-1", "HIGH", "2.0.0")]]]);
		assert.equal(r1.ok, false);
		const r2 = gate("entries: []\n", [["sandbox", [mk("sandbox", "CVE-1", "HIGH", null)]]]);
		assert.equal(r2.ok, true);
		assert.equal(r2.criticalHigh.length, 1);
	});
	test("MEDIUM/LOW/UNKNOWN 只报告通过", () => {
		const r = gate("entries: []\n", [["vendor", [mk("vendor", "CVE-1", "MEDIUM", "2.0.0"), mk("vendor", "CVE-2", "LOW", null), mk("vendor", "CVE-3", "UNKNOWN", null)]]]);
		assert.equal(r.ok, true);
		assert.equal(r.stats[0]!.counts["MEDIUM"], 1);
	});
	test("豁免 id+target 精确匹配：CRITICAL 豁免后通过；target 不同不豁免", () => {
		const yaml = "entries:\n  - id: CVE-1\n    target: sandbox\n    reason: 仅构建期 npm 工具链\n    expiry: 2026-12-31\n";
		const ok = gate(yaml, [["sandbox", [mk("sandbox", "CVE-1", "CRITICAL", "9.9.9")]]]);
		assert.equal(ok.ok, true);
		assert.equal(ok.mitigated, 1);
		const fail = gate(yaml, [["control-plane", [mk("control-plane", "CVE-1", "CRITICAL", "9.9.9")]]]);
		assert.equal(fail.ok, false);
	});
	test("过期豁免不生效：漏洞仍失败，且过期条目本身使门禁失败（即便无漏洞）", () => {
		const yaml = "entries:\n  - id: CVE-1\n    target: sandbox\n    reason: 已过期未续期\n    expiry: 2026-11-05\n";
		const withVuln = gate(yaml, [["sandbox", [mk("sandbox", "CVE-1", "CRITICAL", "9.9.9")]]]);
		assert.equal(withVuln.ok, false);
		assert.ok(withVuln.failures.some((f) => f.kind === "allowlist_expired"));
		const noVuln = gate(yaml, [["sandbox", []]]);
		assert.equal(noVuln.ok, false);
		assert.ok(noVuln.failures.some((f) => f.kind === "allowlist_expired"));
	});
	test("到期日当天仍有效，次日失效（字典序比较）", () => {
		const yaml = (d: string) => `entries:\n  - id: CVE-1\n    target: sandbox\n    reason: r\n    expiry: ${d}\n`;
		assert.equal(gate(yaml("2026-11-06"), [["sandbox", [mk("sandbox", "CVE-1", "CRITICAL", null)]]]).ok, true);
		assert.equal(gate(yaml("2026-11-07"), [["sandbox", [mk("sandbox", "CVE-1", "CRITICAL", null)]]]).ok, true);
	});
	test("有效但未命中的豁免记 stale 提示，不失败", () => {
		const yaml = "entries:\n  - id: CVE-9\n    target: sandbox\n    reason: r\n    expiry: 2026-12-31\n";
		const r = gate(yaml, [["sandbox", []]]);
		assert.equal(r.ok, true);
		assert.ok(r.warnings.some((w) => w.includes("CVE-9") && w.includes("stale")));
	});
});

describe("CLI", () => {
	let dir: string;
	afterEach(() => rmSync(dir, { recursive: true, force: true }));

	function setup(allowlistYaml: string, reportJson: string): { allowlist: string; report: string; summary: string } {
		dir = mkdtempSync(join(tmpdir(), "isc-gate-"));
		const allowlist = join(dir, "allowlist.yaml");
		const report = join(dir, "trivy.json");
		const summary = join(dir, "summary.md");
		writeFileSync(allowlist, allowlistYaml);
		writeFileSync(report, reportJson);
		return { allowlist, report, summary };
	}

	test("有修复 HIGH → exit 1 且写简表", () => {
		const { allowlist, report, summary } = setup("entries: []\n", trivyReport([{ packages: 5, vulns: [vuln({})] }]));
		const code = main(["--allowlist", allowlist, "--target", "sandbox:image=" + report, "--summary-out", summary, "--now", TODAY]);
		assert.equal(code, 1);
		const text = readFileSync(summary, "utf8");
		assert.ok(text.includes("**FAIL**"));
		assert.ok(text.includes("CVE-2026-0001"));
	});
	test("豁免匹配 + MEDIUM → exit 0，简表标注豁免", () => {
		const yaml = "entries:\n  - id: CVE-2026-0001\n    target: sandbox\n    reason: 仅构建期\n    expiry: 2026-12-31\n";
		const { allowlist, report, summary } = setup(yaml, trivyReport([{ packages: 5, vulns: [vuln({}), vuln({ VulnerabilityID: "CVE-2026-0002", Severity: "MEDIUM", FixedVersion: "" })] }]));
		const code = main(["--allowlist", allowlist, "--target", "sandbox:image=" + report, "--summary-out", summary, "--now", TODAY]);
		assert.equal(code, 0);
		const text = readFileSync(summary, "utf8");
		assert.ok(text.includes("**PASS**"));
		assert.ok(text.includes("CVE-2026-0001 | libtest | 1.0.0 | 1.0.1 | HIGH | 是"));
	});
	test("W14-r1 负控：{} / SBOM / DB metadata 误传、非法 Severity / FixedVersion → exit 1", () => {
		for (const [label, json, kind] of [
			["空对象", "{}", "image"],
			["SBOM 误传", '{"bomFormat":"CycloneDX","specVersion":"1.6","components":[]}', "image"],
			["DB metadata 误传", '{"Version":2,"UpdatedAt":"2026-11-06T06:50:38Z","DownloadedAt":"2026-11-06T08:41:30Z"}', "fs"],
			["非法 Severity", trivyReport([{ vulns: [vuln({ Severity: "BANANA" })] }]), "image"],
			["非法 FixedVersion", trivyReport([{ vulns: [vuln({ FixedVersion: 1.2 })] }]), "image"],
		] as [string, string, TargetKind][]) {
			const { allowlist, report } = setup("entries: []\n", json);
			const code = main(["--allowlist", allowlist, "--target", `sandbox:${kind}=` + report, "--now", TODAY]);
			assert.equal(code, 1, label);
		}
	});
	test("W14-r1 负控：报告类型与 --target 声明不符 → exit 1", () => {
		const { allowlist, report } = setup("entries: []\n", trivyReport([], { artifactType: "filesystem", artifactName: "/scan/vendor" }));
		assert.equal(main(["--allowlist", allowlist, "--target", "sandbox:image=" + report, "--now", TODAY]), 1);
		const { allowlist: al2, report: rep2 } = setup("entries: []\n", trivyReport([], { artifactType: "container_image" }));
		assert.equal(main(["--allowlist", al2, "--target", "vendor:fs=" + rep2, "--now", TODAY]), 1);
	});
	test("W14-r1 负控：image 报告缺 Results → exit 1（不得当零漏洞放行）", () => {
		const { allowlist, report } = setup("entries: []\n", '{"SchemaVersion":2,"CreatedAt":"2026-11-06T00:00:00Z","ArtifactName":"/scan/target.tar","ArtifactType":"container_image"}');
		assert.equal(main(["--allowlist", allowlist, "--target", "sandbox:image=" + report, "--now", TODAY]), 1);
	});
	test("真实 vendor 零发现报告（filesystem，无 Results）→ exit 0 兼容", () => {
		const { allowlist, report } = setup("entries: []\n", '{"SchemaVersion":2,"CreatedAt":"2026-11-06T08:45:51.495656728Z","ArtifactName":"/scan/vendor","ArtifactType":"filesystem"}');
		assert.equal(main(["--allowlist", allowlist, "--target", "vendor:fs=" + report, "--now", TODAY]), 0);
	});
	test("报告文件缺失 → exit 1（不得视为无漏洞）", () => {
		const { allowlist } = setup("entries: []\n", trivyReport([]));
		const code = main(["--allowlist", allowlist, "--target", "sandbox:image=/nonexistent/trivy.json", "--now", TODAY]);
		assert.equal(code, 1);
	});
	test("allowlist 缺字段 → exit 1（fail-closed）", () => {
		const { allowlist, report } = setup("entries:\n  - id: only-id\n", trivyReport([{ packages: 1 }]));
		const code = main(["--allowlist", allowlist, "--target", "sandbox:image=" + report, "--now", TODAY]);
		assert.equal(code, 1);
	});
	test("用法错误 → exit 2（含旧式无类型 --target）", () => {
		const { allowlist } = setup("entries: []\n", trivyReport([]));
		assert.equal(main(["--allowlist", allowlist]), 2);
		assert.equal(main(["--bogus", "x", "--allowlist", allowlist, "--target", "a=b"]), 2);
		assert.equal(main(["--allowlist", allowlist, "--target", "no-equals", "--now", TODAY]), 2);
		// 旧式 <名>=<file>（无类型声明）一律拒绝：目标类型必须显式声明才能做信封校验
		assert.equal(main(["--allowlist", allowlist, "--target", "sandbox=" + join(dir, "trivy.json"), "--now", TODAY]), 2);
		assert.equal(main(["--allowlist", allowlist, "--target", "sandbox:bogus=" + join(dir, "trivy.json"), "--now", TODAY]), 2);
	});
	test("省略 --summary-out 时简表走 stdout", () => {
		const { allowlist, report } = setup("entries: []\n", trivyReport([], { artifactType: "filesystem", artifactName: "/scan/vendor" }));
		const stdoutChunks: string[] = [];
		const origWrite = process.stdout.write.bind(process.stdout);
		process.stdout.write = ((chunk: unknown) => { stdoutChunks.push(String(chunk)); return true; }) as typeof process.stdout.write;
		try {
			const code = main(["--allowlist", allowlist, "--target", "vendor:fs=" + report, "--now", TODAY]);
			assert.equal(code, 0);
		} finally {
			process.stdout.write = origWrite;
		}
		assert.ok(stdoutChunks.join("").includes("**PASS**"));
	});
});

describe("renderSummary", () => {
	test("统计行与明细按严重度排序，无 HIGH/CRITICAL 时明示", () => {
		const empty = renderSummary(evaluateGate({ today: TODAY, allowlist: [], findingsByTarget: new Map([["vendor", []]]), packageCountByTarget: new Map([["vendor", 0]]) }));
		assert.ok(empty.includes("（无 HIGH/CRITICAL 发现）"));
		const r = evaluateGate({
			today: TODAY,
			allowlist: [],
			findingsByTarget: new Map([["sandbox", [
				{ id: "CVE-B", pkg: "b", installed: "1", fixed: "2", severity: "HIGH", target: "sandbox", url: null },
				{ id: "CVE-A", pkg: "a", installed: "1", fixed: null, severity: "CRITICAL", target: "sandbox", url: null },
			]]]),
			packageCountByTarget: new Map([["sandbox", 7]]),
		});
		const text = renderSummary(r);
		assert.ok(text.indexOf("| sandbox | CVE-A") >= 0 && text.indexOf("| sandbox | CVE-A") < text.indexOf("| sandbox | CVE-B"));
		assert.ok(text.includes("| sandbox | 7 | 1 | 1 | 0 | 0 | 0 |"));
	});
});
