#!/usr/bin/env node
/**
 * W14-r1 vendor 组件 SBOM 生成器（image-supply-chain）。
 *
 * 依据 vendor/pi-env/manifest.json 生成可核对的 CycloneDX 1.6 组件 SBOM：
 * - 目标组件 pkg:npm/<targetPackage>@<targetVersion>（purl 按 spec 对 scope 做 %40 编码），
 *   供 trivy sbom 输入做注册表漏洞匹配（匹配的是【已发布】的该版本，见下方覆盖边界）。
 * - 每个补丁产物一个 file 组件，带 patched/original sha256（与 manifest 记录一致），
 *   生成时逐一重算磁盘文件 sha256 核对，不符即非零退出（fail-closed：SBOM 不得描述漂移的目录）。
 * - 覆盖边界（如实）：注册表匹配只覆盖 manifest 声明的目标包版本本身；本地补丁差异、
 *   编译产物与 pi-env 二进制不在注册表匹配范围内；manifest 里 upstream 源哈希仅为记录值，
 *   本地无上游仓库无法重算核对。
 *
 * 用法：node scripts/vendor-sbom.ts --manifest vendor/pi-env/manifest.json \
 *         --base vendor/pi-env --out <file>
 * 退出码：0=生成成功；1=清单不可读/文件或哈希核对失败；2=用法错误。
 */
import { createHash } from "node:crypto";
import { readdirSync, readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";

interface Manifest {
	name?: unknown;
	purpose?: unknown;
	base?: { repo?: unknown; head?: unknown; headIs?: unknown; targetPackage?: unknown; targetVersion?: unknown; sources?: Record<string, string>; sourceBaseHashes?: Record<string, string> };
	compiler?: unknown;
	files?: Record<string, { patched?: unknown; original?: unknown }>;
	installTarget?: unknown;
	notes?: unknown;
	sourceMapPolicy?: unknown;
	patchFileSha256?: unknown;
}

function fail(code: number, msg: string): never {
	console.error(`vendor-sbom: ${msg}`);
	process.exit(code);
}

const sha256 = (data: Buffer): string => createHash("sha256").update(data).digest("hex");

/** 读 argv：--manifest/--base/--out 三个必填；未知 flag/缺值退出 2 */
function parseArgs(argv: string[]): { manifest: string; base: string; out: string } {
	const values = new Map<string, string>();
	for (let i = 0; i < argv.length; i++) {
		const a = argv[i]!;
		if (!["--manifest", "--base", "--out"].includes(a)) fail(2, `未知参数：${a}`);
		const v = argv[i + 1];
		if (v === undefined || v.startsWith("--")) fail(2, `${a} 缺少值`);
		values.set(a, v);
		i++;
	}
	const manifest = values.get("--manifest");
	const base = values.get("--base");
	const out = values.get("--out");
	if (!manifest || !base || !out) fail(2, "用法：node scripts/vendor-sbom.ts --manifest <manifest.json> --base <vendor/pi-env> --out <file>");
	return { manifest, base, out };
}

export function buildVendorSbom(manifestRaw: string, verify: (rel: string, want: string) => string): Record<string, unknown> {
	let m: Manifest;
	try {
		m = JSON.parse(manifestRaw) as Manifest;
	} catch (err) {
		fail(1, `manifest 不是合法 JSON：${String(err)}`);
	}
	const targetPackage = m.base?.targetPackage;
	const targetVersion = m.base?.targetVersion;
	if (typeof targetPackage !== "string" || targetPackage.length === 0 || typeof targetVersion !== "string" || targetVersion.length === 0 || m.files === undefined) {
		fail(1, "manifest 缺少非空 base.targetPackage/base.targetVersion 或 files（W14-r1 口径要求）");
	}
	const purl = targetPackage.includes("/")
		? `pkg:npm/${encodeURIComponent(targetPackage.split("/", 1)[0]!)}/${targetPackage.split("/").slice(1).join("/")}@${targetVersion}`
		: `pkg:npm/${targetPackage}@${targetVersion}`;
	// encodeURIComponent("@earendil-works") = "%40earendil-works"；purl 规范要求 scope 段百分号编码
	const props = (pairs: [string, string][]): { name: string; value: string }[] => pairs.map(([name, value]) => ({ name, value }));
	const components: Record<string, unknown>[] = [
		{
			type: "library",
			"bom-ref": purl,
			name: targetPackage,
			version: targetVersion,
			purl,
			properties: props([
				["vendor:manifest:name", String(m.name ?? "")],
				["vendor:manifest:purpose", String(m.purpose ?? "")],
				["vendor:manifest:base:repo", String(m.base?.repo ?? "")],
				["vendor:manifest:base:head", String(m.base?.head ?? "")],
				["vendor:manifest:base:headIs", String(m.base?.headIs ?? "")],
				["vendor:manifest:compiler", JSON.stringify(m.compiler ?? {})],
				["vendor:manifest:installTarget", String(m.installTarget ?? "")],
				["vendor:manifest:notes", JSON.stringify(m.notes ?? [])],
				["vendor:manifest:sourceMapPolicy", String(m.sourceMapPolicy ?? "")],
				["vendor:manifest:patchFileSha256", String(m.patchFileSha256 ?? "")],
				...Object.entries(m.base?.sources ?? {}).map(([k, v]): [string, string] => [`vendor:manifest:base:source:${k}`, v]),
				...Object.entries(m.base?.sourceBaseHashes ?? {}).map(([k, v]): [string, string] => [`vendor:manifest:base:sourceBaseHash:${k}`, v]),
				// 覆盖边界必须随 SBOM 走，防止下游只看组件清单就当成已闭环
				["vendor:coverage", "registry-match-only（目标包已发布版本）；本地补丁差异与编译产物不在注册表匹配范围"],
			]),
		},
	];
	for (const [file, hashes] of Object.entries(m.files)) {
		const patched = verify(`dist/${file}`, String(hashes.patched ?? ""));
		const original = verify(`original/${file}`, String(hashes.original ?? ""));
		components.push({
			type: "file",
			"bom-ref": `vendor:${file}`,
			name: `dist/${file}`,
			hashes: [{ alg: "SHA-256", content: patched }],
			properties: props([
				["vendor:original:sha256", original],
				["vendor:manifest:file", file],
			]),
		});
	}
	return {
		$schema: "http://cyclonedx.org/schema/bom-1.6.schema.json",
		bomFormat: "CycloneDX",
		specVersion: "1.6",
		serialNumber: `urn:uuid:${crypto.randomUUID()}`,
		version: 1,
		metadata: {
			timestamp: new Date().toISOString().replace(/\.\d{3}Z$/, "Z"),
			tools: { components: [{ type: "application", name: "vendor-sbom", version: "w14-r1" }] },
			component: { type: "file", name: "vendor/pi-env" },
			properties: props([
				["vendor:manifest:source", "vendor/pi-env/manifest.json"],
				["vendor:component:purl", purl],
			]),
		},
		components,
	};
}

/** 主流程：核对 patch 文件与全部 dist/original 哈希后写出 SBOM */
function main(): void {
	const { manifest, base, out } = parseArgs(process.argv.slice(2));
	let raw: string;
	try {
		raw = readFileSync(manifest, "utf8");
	} catch (err) {
		fail(1, `manifest 不可读（${manifest}）：${String(err)}`);
	}
	const verify = (rel: string, want: string): string => {
		if (!/^[0-9a-f]{64}$/.test(want)) fail(1, `manifest 里 ${rel} 的期望 sha256 非法：${want}`);
		let actual: string;
		try {
			actual = sha256(readFileSync(join(base, rel)));
		} catch (err) {
			fail(1, `文件不可读（${join(base, rel)}）：${String(err)}`);
		}
		if (actual !== want) fail(1, `sha256 不符（${rel}）：manifest=${want} 磁盘=${actual}（vendor 漂移，不得生成 SBOM）`);
		return actual;
	};
	const sbom = buildVendorSbom(raw, verify);
	// patch 文件核对：manifest.patchFileSha256 对应 patch/ 下唯一补丁
	const patchDir = join(base, "patch");
	let patchFiles: string[];
	try {
		patchFiles = readdirSync(patchDir).filter((f) => f.endsWith(".patch"));
	} catch (err) {
		fail(1, `patch 目录不可读（${patchDir}）：${String(err)}`);
	}
	if (patchFiles.length !== 1) fail(1, `patch/ 应恰有一个 .patch 文件，实际 ${patchFiles.length} 个：${patchFiles.join(",") || "（无）"}`);
	verify(`patch/${patchFiles[0]!}`, String((JSON.parse(raw) as Manifest).patchFileSha256 ?? ""));
	writeFileSync(out, `${JSON.stringify(sbom, null, "\t")}\n`);
	console.error(`vendor-sbom: SBOM -> ${out}（组件 ${sbom.components && (sbom.components as unknown[]).length} 个，哈希核对通过）`);
}

if (process.argv[1] && import.meta.filename === process.argv[1]) {
	main();
}
