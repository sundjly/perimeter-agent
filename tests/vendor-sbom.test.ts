/**
 * W14-r1 vendor 组件 SBOM 生成器（scripts/vendor-sbom.ts）测试。
 *
 * 依据 vendor/pi-env/manifest.json 生成 CycloneDX 1.6 组件 SBOM：
 * 1. 形状：目标组件 purl（npm scope 按 purl spec 做 %40 编码）、file 组件带 patched/original
 *    sha256、覆盖边界随 SBOM 走（vendor:coverage 属性）。
 * 2. fail-closed（CLI 进程级负控）：磁盘文件/patch 与 manifest 哈希不符、文件缺失、patch 目录
 *    非 .patch 唯一文件、manifest 缺关键字段 → 退出 1 且不产出 SBOM。
 */
import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { createHash } from "node:crypto";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, test } from "node:test";
import { buildVendorSbom } from "../scripts/vendor-sbom.ts";

const SCRIPT = join(import.meta.dirname, "..", "scripts", "vendor-sbom.ts");
const sha = (s: string): string => createHash("sha256").update(s).digest("hex");

/** 与真实 vendor/pi-env 同构的最小 fixture（manifest 字段与磁盘哈希自洽） */
function fixture(dir: string, opts: { dist?: string; patch?: string; patchCount?: number; targetPackage?: string } = {}): { root: string; manifest: string } {
	const root = join(dir, "pi-env");
	mkdirSync(join(root, "dist"), { recursive: true });
	mkdirSync(join(root, "original"), { recursive: true });
	mkdirSync(join(root, "patch"), { recursive: true });
	const manifest = {
		name: "env-session-pin",
		purpose: "session pin patch",
		base: {
			repo: "/tmp/pi-mono",
			head: "cdaf6c227",
			headIs: "v1.1.0-24",
			targetPackage: opts.targetPackage ?? "@earendil-works/pi-env",
			targetVersion: "1.1.0",
			sources: { "packages/env/src/connection.ts": "56e504b4" },
			sourceBaseHashes: { "packages/env/src/connection.ts": "740c6e34" },
		},
		compiler: { typescript: "Version 5.9.3" },
		files: {
			"connection.js": { patched: sha(opts.dist ?? "patched connection.js"), original: sha("original connection.js") },
		},
		installTarget: "node_modules/@earendil-works/pi-env/dist/",
		notes: ["runtime fail-closed"],
		sourceMapPolicy: "stripped",
		patchFileSha256: sha(opts.patch ?? "patch content"),
	};
	writeFileSync(join(root, "manifest.json"), JSON.stringify(manifest));
	writeFileSync(join(root, "dist", "connection.js"), opts.dist ?? "patched connection.js");
	writeFileSync(join(root, "original", "connection.js"), "original connection.js");
	const patchCount = opts.patchCount ?? 1;
	if (patchCount === 1) writeFileSync(join(root, "patch", "env-session-pin.patch"), opts.patch ?? "patch content");
	else if (patchCount === 2) {
		writeFileSync(join(root, "patch", "a.patch"), "patch content");
		writeFileSync(join(root, "patch", "b.patch"), "patch content");
	}
	return { root, manifest: join(root, "manifest.json") };
}

function runCli(root: string, manifest: string, out: string): { code: number; stderr: string } {
	const r = spawnSync(process.execPath, [SCRIPT, "--manifest", manifest, "--base", root, "--out", out], { encoding: "utf8" });
	return { code: r.status ?? -1, stderr: r.stderr ?? "" };
}

describe("buildVendorSbom（形状，verify 注入桩）", () => {
	test("目标组件 purl 按 purl spec 编码 npm scope；file 组件带 patched/original sha256；覆盖边界随 SBOM 走", () => {
		const raw = JSON.stringify({
			name: "env-session-pin",
			purpose: "p",
			base: { head: "cdaf6c227", targetPackage: "@earendil-works/pi-env", targetVersion: "1.1.0", sources: { "packages/env/src/connection.ts": "56e5" }, sourceBaseHashes: { "packages/env/src/connection.ts": "740c" } },
			compiler: {},
			files: { "connection.js": { patched: "aa".repeat(32), original: "bb".repeat(32) } },
			installTarget: "node_modules/@earendil-works/pi-env/dist/",
			notes: [],
			sourceMapPolicy: "stripped",
			patchFileSha256: "cc".repeat(32),
		});
		const sbom = buildVendorSbom(raw, (_rel, want) => want);
		assert.equal(sbom.bomFormat, "CycloneDX");
		assert.equal(sbom.specVersion, "1.6");
		const components = sbom.components as Record<string, never>[];
		const lib = components[0]! as unknown as { purl: string; name: string; version: string; properties: { name: string; value: string }[] };
		assert.equal(lib.purl, "pkg:npm/%40earendil-works/pi-env@1.1.0");
		assert.equal(lib.name, "@earendil-works/pi-env");
		assert.equal(lib.version, "1.1.0");
		assert.ok(lib.properties.some((p) => p.name === "vendor:coverage" && p.value.includes("registry-match-only")));
		assert.ok(lib.properties.some((p) => p.name === "vendor:manifest:base:head" && p.value === "cdaf6c227"));
		const file = components[1]! as unknown as { type: string; name: string; hashes: { alg: string; content: string }[]; properties: { name: string; value: string }[] };
		assert.equal(file.type, "file");
		assert.equal(file.name, "dist/connection.js");
		assert.equal(file.hashes[0]!.content, "aa".repeat(32));
		assert.ok(file.properties.some((p) => p.name === "vendor:original:sha256" && p.value === "bb".repeat(32)));
	});
	test("未加 scope 的包名 purl 不带空 namespace 段", () => {
		const raw = JSON.stringify({ base: { targetPackage: "left-pad", targetVersion: "1.0.0" }, files: {} });
		const sbom = buildVendorSbom(raw, (rel) => {
			void rel;
			return "aa".repeat(32);
		});
		assert.equal((sbom.components as { purl: string }[])[0]!.purl, "pkg:npm/left-pad@1.0.0");
	});
});

describe("CLI（fail-closed 进程级）", () => {
	let dir: string;
	afterEach(() => rmSync(dir, { recursive: true, force: true }));

	test("自洽 fixture → exit 0，SBOM 含 purl 与哈希", () => {
		dir = mkdtempSync(join(tmpdir(), "vsbom-"));
		const { root, manifest } = fixture(dir);
		const out = join(dir, "sbom.cdx.json");
		assert.equal(runCli(root, manifest, out).code, 0);
		const sbom = JSON.parse(readFileSync(out, "utf8"));
		assert.equal((sbom.components as { purl?: string; name?: string }[])[0]!.purl, "pkg:npm/%40earendil-works/pi-env@1.1.0");
	});
	test("dist 文件内容与 manifest 哈希不符 → exit 1 且不产出 SBOM", () => {
		dir = mkdtempSync(join(tmpdir(), "vsbom-"));
		const { root, manifest } = fixture(dir);
		writeFileSync(join(root, "dist", "connection.js"), "tampered"); // fixture 后篡改磁盘内容
		const out = join(dir, "sbom.cdx.json");
		const r = runCli(root, manifest, out);
		assert.equal(r.code, 1);
		assert.ok(r.stderr.includes("sha256 不符"), r.stderr);
		assert.ok(!existsSync(out));
	});
	test("dist 文件缺失 → exit 1", () => {
		dir = mkdtempSync(join(tmpdir(), "vsbom-"));
		const { root, manifest } = fixture(dir);
		rmSync(join(root, "dist", "connection.js"));
		assert.equal(runCli(root, manifest, join(dir, "sbom.cdx.json")).code, 1);
	});
	test("patch 内容与 patchFileSha256 不符 → exit 1", () => {
		dir = mkdtempSync(join(tmpdir(), "vsbom-"));
		const { root, manifest } = fixture(dir);
		writeFileSync(join(root, "patch", "env-session-pin.patch"), "drifted patch");
		assert.equal(runCli(root, manifest, join(dir, "sbom.cdx.json")).code, 1);
	});
	test("patch 目录非唯一 .patch（2 个）→ exit 1", () => {
		dir = mkdtempSync(join(tmpdir(), "vsbom-"));
		const { root, manifest } = fixture(dir, { patchCount: 2 });
		assert.equal(runCli(root, manifest, join(dir, "sbom.cdx.json")).code, 1);
	});
	test("manifest 缺 targetPackage → exit 1；缺值参数 → exit 2", () => {
		dir = mkdtempSync(join(tmpdir(), "vsbom-"));
		const { root, manifest } = fixture(dir, { targetPackage: "" });
		assert.equal(runCli(root, manifest, join(dir, "sbom.cdx.json")).code, 1);
		const r2 = spawnSync(process.execPath, [SCRIPT, "--manifest", manifest], { encoding: "utf8" });
		assert.equal(r2.status, 2);
	});
});
