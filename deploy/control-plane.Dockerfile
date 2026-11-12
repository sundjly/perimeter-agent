# 控制面镜像：gateway / modelgw / gitproxy 三入口合一，由 ENTRYPOINT 的参数选择
# （K8s Deployment 的 args；三个 server.ts 都支持环境变量直接启动，见各自文件末尾的
# 直接运行块）。构建/推送/替换 digest 的步骤见 docs/operations/deployment.md。
#
# 供应链口径：
# - 基础镜像按 digest 锁定（本机 `docker pull node:22-slim` 后 `docker inspect` 取
#   RepoDigest）。升级 = pull 新版取 digest 后替换下面这行，不接受浮动 tag。
# - kubectl 固定版本 + 官方 sha256（dl.k8s.io/release/<版本>/bin/linux/<arch>/kubectl.sha256）
#   双架构校验；下载或校验失败即构建失败。只有 gateway 用 kubectl（kubectl 后端，
#   所需 RBAC 见 deploy/control-plane.yaml 的 Role perimeter-sandbox-pods）。
# - npm ci --omit=dev：只装锁文件里的生产依赖；构建上下文白名单见 .dockerignore，
#   workspaces/audit-data/*.state/.b1-canary* 等运行状态绝不进镜像。
# - pi-env session-pin 补丁在构建期经既有补丁 API（scripts/pi-env-patch.ts → applyPatch）
#   应用并以 verifyPiEnvPatchInstalled() 同口径核验为 patched，失败即构建失败（W12-r1）；
#   运行期镜像只读，不再打补丁。
FROM node:22-slim@sha256:5ec23b7c622b00547753bc6ffd78085dd868a68aeb41c8e0a1418f033e13d96d

# git 钉在 bookworm 当前安全版本（W20-r2：push 保护路径闸需要 git 子进程做 advertisement
# 基线 fetch / index-pack --stdin --fix-thin / diff-tree 两提交形式枚举）。升级 = 改本行版本 →
# 重建镜像重扫供应链（scripts/image-supply-chain.sh）与容器运行验证（scripts/container-smoke.sh）。
RUN apt-get update -qq \
	&& apt-get install -y --no-install-recommends git=1:2.39.5-0+deb12u3 \
	&& rm -rf /var/lib/apt/lists/*

ARG KUBECTL_VERSION=v1.37.2
ARG KUBECTL_SHA256_AMD64=c04487523e7aa7d1493f7808174c899db93d7a9cf57531420cd76b9bd415f8f4
ARG KUBECTL_SHA256_ARM64=fcc16f63186659d9722014b7e02d5fdd2d4e669cb8c0ab66365d7d3b8ba03509

# 非 root 固定 UID/GID（与沙箱镜像同用 10001 段）；HOME 在清单里挂 emptyDir
RUN groupadd -g 10001 perimeter \
	&& useradd -u 10001 -g 10001 -d /home/perimeter -s /usr/sbin/nologin perimeter \
	&& mkdir -p /home/perimeter \
	&& chown 10001:10001 /home/perimeter

WORKDIR /opt/perimeter

# 先只拷 manifest 装依赖：源码改动不击穿 npm 层缓存
COPY package.json package-lock.json ./
RUN npm ci --omit=dev

COPY src/ src/
COPY web/ web/
COPY config/ config/
# vendor/pi-env 是 session-pin 补丁的输入（applyPatch 读 vendor/dist 产物与 manifest），
# scripts/pi-env-patch.ts 是既有补丁 CLI（下方构建期 apply+verify 用）
COPY vendor/ vendor/
COPY scripts/pi-env-patch.ts scripts/
# 审计链校验 CLI：runbook §1 的核对入口（npm run audit:verify）。容器内只读根、
# 无法临时补文件 —— 缺了它，网关 Pod 里 npm run audit:verify 直接 MODULE_NOT_FOUND（W13 实测）。
COPY scripts/audit-verify.ts scripts/
# 备份/恢复 CLI（runbook §4；W15 起在 K8s 上以一次性 Job 于控制面镜像内运行）：缺了它们，
# 备份 Job 直接 Cannot find module —— 与 audit-verify 同一“容器内补不了文件”约束。
COPY scripts/backup.ts scripts/
COPY scripts/backup-common.ts scripts/
COPY scripts/restore.ts scripts/
# kubectl 后端按会话渲染 Pod 的模板（PERIMETER_SANDBOX_TEMPLATE 默认指这里）
COPY deploy/sandbox.yaml deploy/sandbox.yaml
COPY deploy/entrypoint.sh /usr/local/bin/perimeter-entrypoint

# 构建期应用 pi-env 补丁并核验安装态（失败即构建失败，W12-r1）：apply 幂等，事后用与
# 生产 runtime 门槛 verifyPiEnvPatchInstalled() 同口径的 API 核验 kind === "patched"；
# 运行期镜像只读，不再打补丁
RUN node scripts/pi-env-patch.ts apply \
	&& node --input-type=module -e "const m = await import('/opt/perimeter/src/runtime/pi-env-patch.ts'); const s = m.verifyPiEnvPatchInstalled(); if (s.kind !== 'patched') { console.error('pi-env 补丁安装态非 patched：' + JSON.stringify(s.states)); process.exit(1); } console.log('pi-env patch:', s.kind);"

# W14-r1（真修复）：最终镜像删除 npm 工具链（npm/npx/corepack/yarn 及其 bundled 依赖）。
# 运行期入口全是 node（perimeter-entrypoint；审计核验 node scripts/audit-verify.ts），
# npm 仅 docker build 构建期 npm ci 使用；原 allowlist 的 9 个 npm bundled HIGH
# （两 target 同 id）随删除消除而非豁免。影响镜像内的运维入口变更见 deployment.md §5。

RUN set -eu; \
	rm -rf /usr/local/lib/node_modules/npm /usr/local/lib/node_modules/corepack \
		/usr/local/bin/npm /usr/local/bin/npx /usr/local/bin/corepack \
		/opt/yarn-v1.22.22 /usr/local/bin/yarn /usr/local/bin/yarnpkg; \
	case "$(uname -m)" in \
		x86_64) arch=amd64; want="$KUBECTL_SHA256_AMD64" ;; \
		aarch64) arch=arm64; want="$KUBECTL_SHA256_ARM64" ;; \
		*) echo "不支持的架构：$(uname -m)" >&2; exit 1 ;; \
	esac; \
	node -e 'const fs=require("node:fs");fetch(process.argv[1]).then(r=>{if(!r.ok)throw new Error("HTTP "+r.status);return r.arrayBuffer()}).then(b=>fs.writeFileSync("/tmp/kubectl",Buffer.from(b)))' "https://dl.k8s.io/release/${KUBECTL_VERSION}/bin/linux/${arch}/kubectl"; \
	echo "${want}  /tmp/kubectl" | sha256sum -c -; \
	install -m 0755 /tmp/kubectl /usr/local/bin/kubectl; \
	rm /tmp/kubectl; \
	kubectl version --client

RUN chmod 0755 /usr/local/bin/perimeter-entrypoint

# 只读根文件系统兼容：运行期可写路径只有挂载卷与 /tmp（清单里都给了）。
# 不设 ENV HOME —— 容器运行时按 USER 的 passwd 项得到 /home/perimeter
USER 10001:10001
ENTRYPOINT ["/usr/local/bin/perimeter-entrypoint"]
CMD ["gateway"]
