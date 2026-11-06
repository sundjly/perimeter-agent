#!/usr/bin/env bash
# W14 镜像与 vendor 供应链扫描（image-supply-chain）。
#
# 三个扫描目标：control-plane 镜像、sandbox 镜像、vendor/ 目录。每个目标产出：
# - CycloneDX 1.6 SBOM（syft，容器内运行；vendor 目标另用 scripts/vendor-sbom.ts 从
#   vendor/pi-env/manifest.json 生成可核对的组件 SBOM——purl+产物 sha256，供注册表匹配）
# - trivy 漏洞报告 JSON（容器内运行；漏洞 DB 在扫描时联网下载，失败即脚本失败，不跳过）
# 之后调用 scripts/image-supply-chain-gate.ts 做门禁判定（CRITICAL 或有修复版本的 HIGH
# → 非零退出；例外清单 deploy/vuln-allowlist.yaml，过期条目也使门禁失败）。
# vendor 边界（W14-r1）：注册表匹配只覆盖 manifest 声明的目标包已发布版本；本地补丁
# 差异与编译产物不在注册表匹配范围，不得称 vendor 已闭环（见 runbook §10）。
#
# 边界与纪律：
# - 扫描工具镜像按 @sha256 digest 锁定（升级 = pull 新版 → docker inspect --format
#   '{{join .RepoDigests "\n"}}' <镜像:tag> → 替换下方常量并更新注释日期），宿主不安装任何工具。
# - 扫描目标镜像经 docker save 导出 tar 后扫描（扫描容器不挂 docker.sock，零特权）。
# - 产物写入 docs/supply-chain/<UTC 日期>/（同日重跑覆盖）；单文件 >2MB 时移入
#   /tmp/image-supply-chain/<日期>/（不入库），并在 run-metadata.json 与文档说明复跑命令。
# - 完整漏洞报告与 DB 版本证据以本次实跑为准；不得据文档勾选冒充完成。
#
# 用法：scripts/image-supply-chain.sh
# 可用环境变量：CONTROL_PLANE_IMAGE、SANDBOX_IMAGE（默认 smoke/build 标签）、
#               TRIVY_CACHE（漏洞 DB 缓存目录，默认 /tmp/trivy-cache）。
# 退出码：= 门禁退出码（0 通过；1 门禁失败或扫描失败；2 用法错误）。
set -euo pipefail

# 工具镜像 digest（2026-11-06 docker pull <镜像>:latest 后 docker inspect 取 RepoDigests）
SYFT_IMAGE="ghcr.io/anchore/syft@sha256:3c70e6d5979364cefdc22b51617a78fd264574d3bd6b4f84a351204147025e2a"        # syft 1.57.0
TRIVY_IMAGE="ghcr.io/aquasecurity/trivy@sha256:8f6bb947dbc528902e11f2f5be52f7b519f6a39d5d148f41166f2040499768fb" # trivy 0.76.2

REPO_ROOT="$(cd "$(dirname "${BASH_SOURCE[0]}")/.." && pwd)"
CONTROL_PLANE_IMAGE="${CONTROL_PLANE_IMAGE:-perimeter-control-plane:smoke}"
SANDBOX_IMAGE="${SANDBOX_IMAGE:-perimeter-sandbox:build}"
VENDOR_DIR="$REPO_ROOT/vendor"
OUT_DATE="$(date -u +%Y-%m-%d)"
OUT_DIR="$REPO_ROOT/docs/supply-chain/$OUT_DATE"
WORK_DIR="${TMPDIR:-/tmp}/image-supply-chain/$OUT_DATE"
TRIVY_CACHE="${TRIVY_CACHE:-${TMPDIR:-/tmp}/trivy-cache}"
MAX_INLINE_BYTES=$((2 * 1024 * 1024))
ALLOWLIST="$REPO_ROOT/deploy/vuln-allowlist.yaml"

trap 'echo "image-supply-chain: 失败于第 $LINENO 行（扫描/联网失败需如实处置，不得跳过）" >&2' ERR

log() { echo "image-supply-chain: $*"; }

# 目标镜像不在本地则按仓库 Dockerfile 构建（复用已构建镜像时跳过）
ensure_image() {
	local name="$1" dockerfile="$2"
	if docker image inspect "$name" > /dev/null 2>&1; then
		log "复用已构建镜像 $name"
	else
		log "构建 $name（dockerfile=$dockerfile）"
		docker build -f "$dockerfile" -t "$name" "$REPO_ROOT"
	fi
}

# image_identity <镜像名>：输出 "id=<id> digest=<RepoDigests 或 local-build>"
image_identity() {
	local id digests
	id="$(docker image inspect "$1" --format '{{.Id}}')"
	digests="$(docker image inspect "$1" --format '{{join .RepoDigests "\n"}}')"
	if [ -z "$digests" ]; then
		digests="local-build（无 registry digest；push 后按 docs/operations/deployment.md §2 取）"
	fi
	printf 'id=%s digest=%s' "$id" "$digests"
}

# scan_image_target <target> <镜像名> <Dockerfile 路径>：save tar → syft SBOM → trivy 漏洞扫描
scan_image_target() {
	local target="$1" image="$2" dockerfile="$3" tar
	ensure_image "$image" "$dockerfile"
	log "[$target] $(image_identity "$image")"
	tar="$WORK_DIR/$target.tar"
	docker save "$image" -o "$tar"
	log "[$target] syft SBOM（CycloneDX 1.6）"
	docker run --rm -v "$tar:/scan/target.tar:ro" "$SYFT_IMAGE" /scan/target.tar -o cyclonedx-json@1.6 \
		> "$OUT_DIR/sbom-$target.cdx.json"
	log "[$target] trivy 漏洞扫描（DB 联网更新，失败即退出）"
	docker run --rm -v "$TRIVY_CACHE:/root/.cache/" -v "$tar:/scan/target.tar:ro" \
		"$TRIVY_IMAGE" image --format json --input /scan/target.tar \
		> "$OUT_DIR/vuln-$target.trivy.json"
}

mkdir -p "$OUT_DIR" "$WORK_DIR"

log "工具版本：$(docker run --rm "$SYFT_IMAGE" --version) / $(docker run --rm "$TRIVY_IMAGE" --version)"

scan_image_target control-plane "$CONTROL_PLANE_IMAGE" deploy/control-plane.Dockerfile
scan_image_target sandbox "$SANDBOX_IMAGE" deploy/sandbox.Dockerfile

log "[vendor] 生成组件 SBOM（vendor/pi-env/manifest.json，含磁盘文件 sha256 核对，不符即失败）"
node "$REPO_ROOT/scripts/vendor-sbom.ts" --manifest "$VENDOR_DIR/pi-env/manifest.json" --base "$VENDOR_DIR/pi-env" --out "$OUT_DIR/sbom-vendor.cdx.json"
log "[vendor] syft 目录扫描（目录包布局证据；与组件 SBOM 互补）"
docker run --rm -v "$VENDOR_DIR:/scan/vendor:ro" "$SYFT_IMAGE" dir:/scan/vendor -o cyclonedx-json@1.6 \
	> "$OUT_DIR/sbom-vendor-dir.cdx.json"
log "[vendor] trivy 漏洞扫描（SBOM 输入，注册表匹配目标包已发布版本）"
docker run --rm -v "$TRIVY_CACHE:/root/.cache/" -v "$OUT_DIR/sbom-vendor.cdx.json:/scan/sbom.cdx.json:ro" \
	"$TRIVY_IMAGE" sbom --format json /scan/sbom.cdx.json \
	> "$OUT_DIR/vuln-vendor.trivy.json"

# 漏洞 DB 版本/更新时间（外部依赖证据；离线拿不到 DB 时上方 trivy 步骤已失败）
cp "$TRIVY_CACHE/trivy/db/metadata.json" "$OUT_DIR/trivy-db-metadata.json"

# ---- 门禁判定（exit 1 也继续落盘 run-metadata，证据不丢）----
gate_args=(--allowlist "$ALLOWLIST" --target "control-plane:image=$OUT_DIR/vuln-control-plane.trivy.json" --target "sandbox:image=$OUT_DIR/vuln-sandbox.trivy.json" --target "vendor:fs=$OUT_DIR/vuln-vendor.trivy.json" --summary-out "$OUT_DIR/summary.md")
log "门禁判定：node scripts/image-supply-chain-gate.ts ${gate_args[*]}"
set +e
node "$REPO_ROOT/scripts/image-supply-chain-gate.ts" "${gate_args[@]}"
gate_code=$?
set -e

# ---- 产物收尾：单文件 >2MB 移出库（完整报告留在 /tmp），run-metadata 记录最终位置 ----
oversized=""
for f in "$OUT_DIR"/*; do
	[ -f "$f" ] || continue
	if [ "$(wc -c < "$f")" -gt "$MAX_INLINE_BYTES" ]; then
		mv "$f" "$WORK_DIR/"
		oversized="$oversized \"$(basename "$f")\","
		log "产物 $(basename "$f") 超过 2MB，已移至 $WORK_DIR（不入库）"
	fi
done
oversized="${oversized%,}"

gate_command="node scripts/image-supply-chain-gate.ts --allowlist deploy/vuln-allowlist.yaml --target control-plane:image=docs/supply-chain/$OUT_DATE/vuln-control-plane.trivy.json --target sandbox:image=docs/supply-chain/$OUT_DATE/vuln-sandbox.trivy.json --target vendor:fs=docs/supply-chain/$OUT_DATE/vuln-vendor.trivy.json --summary-out docs/supply-chain/$OUT_DATE/summary.md"
{
	echo "{"
	printf '\t"generatedAt": "%s",\n' "$(date -u +%Y-%m-%dT%H:%M:%SZ)"
	printf '\t"tools": {"syft": "%s", "trivy": "%s"},\n' "$SYFT_IMAGE" "$TRIVY_IMAGE"
	printf '\t"trivyCache": "%s",\n' "$TRIVY_CACHE"
	printf '\t"targets": {"control-plane": "%s", "sandbox": "%s", "vendor": "%s"},\n' "$CONTROL_PLANE_IMAGE" "$SANDBOX_IMAGE" "$VENDOR_DIR"
	printf '\t"imageIdentities": {"control-plane": "%s", "sandbox": "%s"},\n' "$(image_identity "$CONTROL_PLANE_IMAGE")" "$(image_identity "$SANDBOX_IMAGE")"
	printf '\t"gateCommand": "%s",\n' "$gate_command"
	printf '\t"gateExit": %d,\n' "$gate_code"
	printf '\t"oversizedMovedToTmp": [%s],\n' "$oversized"
	printf '\t"notes": "完整报告 >2MB 移至 %s；复跑：scripts/image-supply-chain.sh（同日目录覆盖）"\n' "$WORK_DIR"
	echo "}"
} > "$OUT_DIR/run-metadata.json"

log "产物目录：$OUT_DIR"
log "门禁退出码：$gate_code"
exit "$gate_code"
