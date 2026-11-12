# 沙箱只提供工具执行环境，agent 循环与凭据留在可信网关。
# 基础镜像按 digest 锁定（2026-11-06 docker pull node:22-alpine 后 docker inspect 取
# RepoDigests，node v22.23.4 / alpine 3.24.4——以同日重扫报告 Metadata.OS 为准）。
# 升级 = pull 新版取 digest 后替换本行，并重建镜像重扫供应链（scripts/image-supply-chain.sh，
# 见 docs/operations/s6-runbook.md §10）与容器运行验证。
# 锁定原因（W14 扫描实证）：原浮动 tag node:22.19-alpine 的 alpine 3.22 OS 包
# （libcrypto3/libssl3/libcurl/libexpat/musl/pcre2/zlib）带多项有修复版本的 HIGH/CRITICAL，
# 升级后消除。W14-r1（真修复）：构建期装完 pi-env 后删除最终镜像里的 npm 工具链
# （npm/npx/corepack/yarn 及其 bundled 依赖）——运行期只跑 pi-env 二进制与 git，npm 仅
# 构建期使用；原 allowlist 的 9 个 npm bundled HIGH（两条目×2 target）随之删除而非豁免。
FROM node:22-alpine@sha256:0e1754758c2df4cfa3e68d59e2e1b7374bb7fd9ea6328eaaacf15cc934af8202
# git 版本钉住（W20 供应链门禁真修复：CVE-2026-105437/111760/114466 可修 HIGH，修复版
# 2.54.1-r0；浮动安装会被层缓存与仓库漂移变成不可复现的供应链面）。升级 = 改本行版本 →
# 重建镜像重扫供应链（scripts/image-supply-chain.sh）与容器运行验证。
RUN apk add --no-cache git=2.54.1-r0
WORKDIR /opt/pi-env
RUN npm install --omit=dev --save-exact @earendil-works/pi-env@1.1.0 && \
    case "$(uname -m)" in aarch64) arch=arm64 ;; x86_64) arch=x64 ;; *) exit 1 ;; esac && \
    cp node_modules/@earendil-works/pi-env/bin/pi-env-linux-${arch}/pi-env /usr/local/bin/pi-env && \
    chmod 755 /usr/local/bin/pi-env && rm -rf /opt/pi-env && \
    rm -rf /usr/local/lib/node_modules/npm /usr/local/lib/node_modules/corepack \
        /usr/local/bin/npm /usr/local/bin/npx /usr/local/bin/corepack \
        /opt/yarn-v1.22.22 /usr/local/bin/yarn /usr/local/bin/yarnpkg
RUN adduser -D -u 10001 -h /home/agent agent
USER 10001
WORKDIR /workspace
CMD ["/bin/sh", "-c", "while :; do sleep 3600; done"]
