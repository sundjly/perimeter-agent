# W14：容器镜像与 vendor 供应链扫描（image-supply-chain）

- 日期：2026-11-06（首扫与 r1 修复轮同日）；执行者：Pi（W14 工作包及 r1 修复轮）
- 范围：新增 `scripts/image-supply-chain.sh`（编排）、`scripts/image-supply-chain-gate.ts`（门禁）、`scripts/vendor-sbom.ts`（r1 vendor 组件 SBOM）、`tests/image-supply-chain-gate.test.ts`、`tests/vendor-sbom.test.ts`、`deploy/vuln-allowlist.yaml`、`docs/supply-chain/2026-11-06/`（实跑产物，r1 重扫同日覆盖）；修改 `deploy/sandbox.Dockerfile`（基础镜像 digest 锁定升级 + r1 删 npm 工具链）、`deploy/control-plane.Dockerfile`（r1 删 npm 工具链）、scripts/k8s-local-e2e.sh（审计入口改 node 直调，bash -n）与本文档、runbook、deployment.md、progress。不动源码、不动 package.json/锁文件、不动四个 Pi 包版本。
- 依据：`docs/handoff.md` §5.2/§7、`docs/operations/s6-runbook.md` §8（原范围边界明确 vendor/镜像不在覆盖内）、`docs/implementation/s6-local-delivery.md` §6 残余 3。

## 1. 工具与 digest 锁定（宿主零安装）

| 工具 | 镜像引用（@sha256 锁定） | 版本 | 来源 |
|---|---|---|---|
| syft（SBOM） | `ghcr.io/anchore/syft@sha256:3c70e6d5979364cefdc22b51617a78fd264574d3bd6b4f84a351204147025e2a` | 1.57.0 | 2026-11-06 `docker pull ghcr.io/anchore/syft:latest` 后 `docker inspect --format '{{join .RepoDigests "\n"}}'` 取 |
| trivy（漏洞扫描） | `ghcr.io/aquasecurity/trivy@sha256:8f6bb947dbc528902e11f2f5be52f7b519f6a39d5d148f41166f2040499768fb` | 0.76.2 | 同法取自 `ghcr.io/aquasecurity/trivy:latest` |

- **漏洞扫描器选 trivy（二选一理由）**：单容器同时覆盖镜像（`image --input <docker-save tar>`）、文件系统（`fs`）与 SBOM 输入（`sbom`）三类目标，且 JSON 输出自带 `FixedVersion` 与 `Status` 字段——门禁规则“有修复版本的 HIGH”可直接判定，无需再对 SBOM 做匹配。grype 与 syft 同源（anchore），但以 SBOM/镜像为主要输入、文件系统直扫不如 trivy 直接。
- 升级流程：`docker pull <镜像>:latest` → `docker inspect` 取新 RepoDigests → 替换脚本常量与注释日期 → 重跑。
- 扫描目标镜像经 `docker save` 导出 tar 后以只读挂载扫描——扫描容器不挂 docker.sock，零特权（比官方 socket 方式保守）。
- trivy 漏洞 DB 在扫描时联网下载，缓存目录 `TRIVY_CACHE`（默认 `/tmp/trivy-cache`）；DB 版本/更新时间从缓存 `trivy/db/metadata.json` 拷入产物 `trivy-db-metadata.json`（本次实跑：UpdatedAt 2026-11-06T06:50:38Z）。**离线/DB 下载失败 = 脚本非零退出**（`set -euo pipefail` + ERR trap 提示行号），不跳过、不写"无漏洞"。

## 2. 扫描目标与结果（2026-11-06 W15 复扫，`docs/supply-chain/2026-11-06/`；首扫与 W14-r1 数字见 §4、§9 与 §10）

复跑：`scripts/image-supply-chain.sh`（同日产物目录覆盖；可用 `CONTROL_PLANE_IMAGE`/`SANDBOX_IMAGE` 覆盖目标镜像）。

| 目标 | 对象 | image id | SBOM 组件（syft / vendor 生成器） | 包证据（trivy） | CRITICAL | HIGH | MEDIUM | LOW | UNKNOWN |
|---|---|---|---|---|---|---|---|---|---|
| control-plane | `perimeter-control-plane:smoke`（W15 重建：+backup/restore CLI） | `sha256:80ba5159a5af…` | 3373 | 271 | 1 | 36 | 102 | 82 | 2 |
| sandbox | `perimeter-sandbox:build`（W14-r1 重建，删 npm 工具链） | `sha256:548c1d216851…`（260.9MB） | 186 | 31 | 0 | 0 | 0 | 0 | 0 |
| vendor | `vendor/pi-env` 组件 SBOM（manifest 生成）+ 目录扫描 | — | 5（1 library + 4 file） | 1 | 0 | 0 | 0 | 0 | 0 |

- **vendor 口径（W14-r1，partial）**：目录直扫（syft，`sbom-vendor-dir.cdx.json`）仍 0 组件——目录无包布局，这是直接证据；新增 `scripts/vendor-sbom.ts` 从 `vendor/pi-env/manifest.json` 生成可核对的组件 SBOM（`sbom-vendor.cdx.json`：目标组件 purl `pkg:npm/%40earendil-works/pi-env@1.1.0` + 4 个补丁产物 file 组件带 patched/original sha256，生成时逐一重算磁盘哈希核对，漂移即失败），并以 `trivy sbom` 做注册表漏洞匹配（信封 `ArtifactType=cyclonedx`，实测报告：包证据 1、漏洞 0）。**注册表匹配只覆盖 manifest 声明的目标包已发布版本；本地补丁差异、编译产物与 pi-env 二进制不在注册表匹配范围内**——vendor 覆盖是具名 partial，不是闭环。
- control-plane 镜像 W14-r1 重建时无 registry digest（记 `digest=local-build`）；W15 复扫时已随 k8s 演练 push 到本地演练 registry，run-metadata.json 记 `digest=localhost:5000/perimeter-control-plane@sha256:57d35e265644…`，与 k8s 演练归档 MANIFEST 逐一对应（见 §10）。
- 产物共 10 文件，单文件最大 1.3MB（< 2MB 阈值），全部入库；超 2MB 时脚本自动移 `/tmp/image-supply-chain/<日期>/` 并记入 run-metadata.json `oversizedMovedToTmp`。

## 3. 门禁规则与例外清单

`scripts/image-supply-chain-gate.ts`（exit 0=PASS / 1=FAIL / 2=用法错误）：

- **CRITICAL**（无论有无修复版本）→ 失败，除非有效豁免。
- **HIGH 且 trivy `FixedVersion` 非空** → 失败，除非有效豁免。
- HIGH 无修复（含 trivy Status=fix_deferred/affected/will_not_fix 的 HIGH）、MEDIUM/LOW/UNKNOWN → 只报告。
- `deploy/vuln-allowlist.yaml`：每条必填 `id/target/reason/expiry`（YYYY-MM-DD，须为真实日历日期，W14-r1：校验月份/月末/闰年）；**缺字段、类型错或日期不是真实日历日期使门禁失败**；**过期条目（expiry < 当前 UTC 日期，到期日当天仍有效）视为无效并使门禁失败**，强制清理或续期；有效但未命中的条目提示 stale。
- 报告文件缺失/损坏、清单不可读 → 门禁失败（fail-closed）。**W14-r1 报告信封校验（fail-closed）**：SchemaVersion 必须为 2、ArtifactName 非空、ArtifactType 与 `--target <名>:<image|fs>=<file>` 声明的类型一致（image 收 `container_image`，fs 收 `filesystem`/`cyclonedx`——后者是 trivy sbom 扫 SBOM 输入的信封，实测）；仅 fs 目标允许省略 Results（零发现形态），image 报告缺 Results 一律拒绝；漏洞条目 Severity 必须是已知枚举字符串、FixedVersion 存在时必须是字符串，否则非零退出（损坏字段不得降级为 UNKNOWN/无修复）。`Results` 非数组仍拒绝。

## 4. 处置（可修的修，不可修的豁免并附理由与到期日）

| 发现 | 处置 |
|---|---|
| sandbox 基础镜像 `node:22.19-alpine`（浮动 tag，alpine 3.22）OS 包 5 CRITICAL + 36 HIGH（libcrypto3/libssl3/libcurl/libexpat/musl/pcre2/zlib，全部有修复版本） | **已修**：`deploy/sandbox.Dockerfile` FROM 升级并 digest 锁定为 `node:22-alpine@sha256:0e1754758c2df4cfa3e68d59e2e1b7374bb7fd9ea6328eaaacf15cc934af8202`（node v22.23.4 / alpine 3.24.4，以重扫 Metadata.OS 为准；满足 pi 包 engines ≥22.19）。重建后重扫：CRITICAL 5→0，HIGH 72→10，alpine OS 包 HIGH/CRITICAL 全消；W14-r1 删 npm 后 HIGH 10→0。镜像重建后按部署等价限制做运行验证 + 以新镜像跑 Docker 集成测试（见 r1 节） |
| control-plane 基础镜像 | 无需处置：`node:22-slim@sha256:5ec23b…d96d` 经 pull 核对仍是当前最新（“Image is up to date”，2026-11-06） |
| kubectl v1.37.2 内置 golang.org/x/net v0.57.0、x/text v0.40.0 各 1 HIGH（有修复版本） | **不可修**：`dl.k8s.io/release/stable.txt` 核对 v1.37.2 已是当前最新 stable，修复版本未随任何已发布 kubectl 提供；kubectl 仅由网关以最小 RBAC 调用。→ allowlist 2 条（升级路径：新版发布后改 Dockerfile ARG+双架构 sha256 重建） |
| 两镜像内 npm CLI bundled 依赖（brace-expansion×5、ip-address、pacote、picomatch、sigstore，共 9 个 id） | **W14-r1 已修（真修复，取代首扫的豁免裁定）**：运行期不执行 npm → 直接从最终镜像删除 npm 工具链（npm/npx/corepack/yarn 及其 bundled 依赖；控制面审计入口同步改为 `node scripts/audit-verify.ts`），两镜像重建后重扫 npm bundled HIGH 全部消失 → allowlist 原 18 条豁免**已删除**而非续期 |
| zlib1g CVE-2023-45853（control-plane，CRITICAL，trivy Status=**will_not_fix**） | **不可修**：该 CVE 仅影响 minizip，Debian 不将其构建进 zlib1g（官方裁定不受影响，无可升级修复版本）。→ allowlist 1 条 |
| debian HIGH 无修复版本（fix_deferred：bsdutils/util-linux 系列等） | 按门禁规则只报告不拦截（无修复版本可升级），简表完整列出，作为持续观测项 |
| vendor | partial：目录直扫无包布局（直接证据），组件 SBOM + 注册表匹配已实现（只覆盖目标包已发布版本，见 §2 口径说明） |

allowlist 共 **3 条**（kubectl 2 + zlib1g 1），expiry 统一 2027-02-06（3 个月复核），全部在 `deploy/vuln-allowlist.yaml` 附具体理由；原 21 条中的 18 条 npm 豁免已随真修复删除。

## 5. 负面验证（改坏→红→手工恢复；未用 git checkout/restore/stash）

| 组 | 做法 | 结果 |
|---|---|---|
| V1 拦截规则 | 把 gate.ts `const blocking = …` 临时改为 `const blocking = false;`（备份到 /tmp） | 单测恰 4 项红（CRITICAL 拦截、HIGH 有修复拦截、target 不匹配、CLI exit 1）；手工恢复后 `cmp` 与备份逐字节一致 |
| V2 过期判定 | 把过期判定 `if (entry.expiry < opts.today)` 临时改为 `if (false)` | 单测恰 1 项红（「过期豁免不生效…」）；手工恢复（含修掉改坏脚本引入的多余空行）后 `cmp` 逐字节一致 |
| V3 CLI 演练（可复跑，不改产品代码） | `sed 's/expiry: 2027-02-06/expiry: 2026-11-05/' deploy/vuln-allowlist.yaml > /tmp/vuln-allowlist-expired.yaml`，用真实扫描报告跑 gate | **exit 1**，简表 FAIL，条目全部报 `allowlist_expired`，豁免命中 0（首扫 21 条与 r1 现行 3 条均复验过） |
| V4 报告信封校验（r1） | 把 gate.ts ArtifactType 检查临时改为 `if (false && …)` 恒过 | 单测恰 3 项红（ArtifactType 不匹配×2、CLI 类型不符 exit 1）；手工恢复后 `cmp` 逐字节一致 |
| V5 日历日期校验（r1） | 把 `isCalendarDate` 临时改为开头 `if (s) return true;` | 单测恰 1 项红（「expiry 必须是真实日历日期…」）；手工恢复后 `cmp` 逐字节一致 |
| V6 vendor SBOM 哈希核对（r1） | 把 vendor-sbom.ts `if (actual !== want) fail(...)` 临时改为 `if (false && …)` | 单测恰 2 项红（dist 篡改、patch 篡改均未报红→exit 0）；手工恢复后 `cmp` 逐字节一致 |
| V7 npm 删除（r1，Dockerfile） | 临时删掉 sandbox.Dockerfile 的 `rm -rf …node_modules/npm…` 行后构建 `perimeter-sandbox:nv4` | 守卫红：容器内 `command -v npm` 命中 `/usr/local/bin/npm`（npm 工具链回来了）；手工恢复 Dockerfile（`cmp` 与备份一致）后重建，`command -v npm` exit 127（已删净）且 image id 与正式产物相同 |

## 6. 测试命令与结果（W14-r1 终态）

| 命令 | 结果 |
|---|---|
| `npm run typecheck` | exit 0 |
| `timeout 300 node --test --test-timeout=60000 tests/image-supply-chain-gate.test.ts` | **39 pass / 0 fail / 0 skipped**（新增信封负控：`{}`/SBOM/DB metadata 误传、类型不符、image 缺 Results、非法 Severity/FixedVersion；日历日期闰年正反例；旧式无类型 `--target` 拒绝） |
| `timeout 300 node --test --test-timeout=60000 tests/vendor-sbom.test.ts` | **8 pass / 0 fail / 0 skipped**（purl scope 编码、哈希核对 fail-closed：dist/original/patch 篡改、patch 目录非唯一、manifest 缺字段） |
| `timeout 300 node --test --test-timeout=60000 tests/deploy-manifests.test.ts` | **36 pass / 0 fail / 0 skipped**（含新增「Dockerfile 必须删 npm 工具链」断言） |
| `timeout 300 node --test --test-timeout=60000 tests/docker-backend.test.ts`（新 sandbox 镜像） | **36 pass / 0 fail / 0 skipped** |
| `timeout 300 node --test --test-timeout=60000 tests/protected-paths-docker.test.ts`（新 sandbox 镜像） | **21 pass / 0 fail / 0 skipped** |
| `npm test`（全量，`perimeter-sandbox:test` 指向新镜像） | **1096 pass / 0 fail / 0 skipped**（W14 首扫基线 1076 + 净增 20：gate +12、vendor-sbom +8、其余文件零改动零增减） |
| `./scripts/image-supply-chain.sh` 实跑（r1 重扫） | exit **0**（PASS，豁免命中 3；产物见 §2） |
| `./scripts/container-smoke.sh perimeter-control-plane:smoke`（新控制面镜像） | exit **0**（SMOKE-PASS，全 15 步含三入口 production 负控） |

## 7. 与既有边界的关系

- `scripts/s6-supply-chain.ts`（离线 lockfile SBOM）不变；其 `metadata.properties` 的 `s6:coverage:vendor/containerImage=not-covered` 描述的是**该脚本自身**的覆盖范围，仍准确。镜像与 vendor 的覆盖由本包脚本承担（vendor 为 partial，见 §2）。
- `docs/operations/s6-runbook.md` §8 的范围边界段更新指向本包；新增 §10 镜像扫描步骤与发布前门禁。
- `docs/operations/deployment.md` §1 原“镜像 SBOM/漏洞扫描 external_blocked”表述更新为已实现（本机口径）。
- W14-r1：控制面镜像内审计校验入口从 `npm run audit:verify` 改为 `node scripts/audit-verify.ts`（npm 工具链已从最终镜像删除）；deployment.md、s6-runbook、scripts/k8s-local-e2e.sh（bash -n）与 tests/deploy-manifests.test.ts 引用已同步。

## 8. 未解决风险与 external_blocked

- **生产侧镜像签名（cosign/KMS）与镜像仓库准入策略：external_blocked**——本机无 cosign/KMS，扫描产物不含签名证据，不伪造；接入需客户密钥基础设施。
- 门禁豁免的 3 条 finding 到期（2027-02-06）前须复核：漏洞仍在则续期并更新理由，已消除则删条目；**过期不处理会使门禁持续失败（设计使然）**。
- **vendor 覆盖为具名 partial（W14-r1）**：组件 SBOM 的注册表匹配只覆盖 `@earendil-works/pi-env@1.1.0` 已发布版本；本地补丁差异、编译产物与 pi-env 二进制不在注册表匹配范围内；目录直扫无包布局是直接证据而非覆盖证明。
- trivy DB 每次扫描联网更新（外部依赖）：DB 内容随时间变化，重扫数字可能漂移；DB 更新时间以每次产物 `trivy-db-metadata.json` 为准。
- debian fix_deferred 类 HIGH（无修复版本）只报告：Debian 发布修复后会变为“有修复 HIGH”，届时门禁开始拦截，属期望行为。
- control-plane/sandbox 镜像均未 push（本地构建），registry digest 与推送后复扫属部署侧人工步骤（deployment.md §2）。

## 9. W14-r1（codex round-1 修复轮，只写实测）

审查报告：`docs/reviews/codex-image-supply-chain-round-1.md`。六条闭合情况（全部有本机实测证据）：

| # | 修复 | 实测证据 |
|---|---|---|
| R1 报告信封校验 | gate 增加 SchemaVersion=2/ArtifactName/ArtifactType 与 `--target <名>:<image\|fs>=<file>` 类型一致性校验；仅 fs 目标允许省略 Results；Severity 限已知枚举、FixedVersion 存在必须是字符串，否则非零退出 | 单测新增信封负控（`{}`、CycloneDX SBOM、trivy DB metadata 误传、image 报告缺 Results、非法 Severity/FixedVersion、类型不符）全部拒绝（gate 测试 27→39）；真实 vendor 零发现报告（filesystem 无 Results）兼容用例保留；负控 V4 改坏→恰 3 红→恢复 cmp 一致 |
| R2 npm 真修复 | 两镜像最终层删除 npm/npx/corepack/yarn（`/usr/local/lib/node_modules/npm|corepack`、`/usr/local/bin/*`、`/opt/yarn-v*`）；控制面审计入口改 `node scripts/audit-verify.ts` | 重建后两镜像 `command -v npm npx corepack yarn` exit 127、`/opt/yarn-v*` 不存在；node v22.23.4 正常，`node scripts/audit-verify.ts` 打印用法（容器内实测）；pi-env 1.1.0 与 git 2.54.0 正常；重扫 npm bundled HIGH 全消（sandbox HIGH 10→0、control-plane 46→36）→ allowlist 18 条 npm 豁免删除，余 3 条 |
| R3 sandbox 运行证据 | 新镜像 id `sha256:548c1d216851c76ad1ecf086f124153ca3c56e848896cbdd10ba58e5f701b991`，部署等价限制（`--user 10001:10001 --read-only --cap-drop ALL --security-opt no-new-privileges` + tmpfs workspace/tmp/HOME）实测 | pi-env 1.1.0 启动、bash 文件读写、`git clone`（RO 挂载源仓库）与 `git status` 全部通过；负控：写 `/EROFS` 被拒（Read-only file system）、容器内无 docker.sock；`perimeter-sandbox:test` 打同 id 标签后 docker-backend 36/36、protected-paths-docker 21/21；控制面 smoke 用新控制面镜像 exit 0（SMOKE-PASS） |
| R4 vendor 覆盖 | 新 `scripts/vendor-sbom.ts` 从 manifest 生成组件 SBOM（purl `pkg:npm/%40earendil-works/pi-env@1.1.0` + 4 file 组件 patched/original sha256 + 覆盖边界属性），生成时重算磁盘哈希核对；`trivy sbom` 注册表匹配 | 实扫：信封 `cyclonedx`、包证据 1（pi-env 被识别）、漏洞 0；`sbom-vendor-dir.cdx.json`（syft 目录扫描）0 组件保留为无包布局直接证据；**边界如实**：注册表匹配只覆盖已发布目标包版本，本地补丁差异/编译产物不在范围内——vendor 为 partial，非闭环；负控 V6 改坏→恰 2 红→恢复 cmp 一致 |
| R5 日历日期 | `isCalendarDate` 校验月份/月末/闰年，非法日期报 `expiry_invalid` | 单测：非法月份 `2026-99-99`/`2026-13-01`/`2026-00-10`、`2027-02-30`、`2027-02-29`（非闰）、`1900-02-29`（世纪非闰）、`2026-04-31` 拒绝；`2028-02-29`、`2000-02-29`（400 年闰）合法；负控 V5 改坏→恰 1 红→恢复 cmp 一致 |
| R6 Dockerfile 注释 | alpine 版本按重扫 `Metadata.OS` 统一为 3.24.4 | sandbox 重扫报告 Metadata.OS = `alpine 3.24.4`，Dockerfile 注释已同步并注明以 Metadata.OS 为准 |

范围外说明：scripts/k8s-local-e2e.sh 已改用 `node scripts/audit-verify.ts` 并通过 `bash -n`；未重跑集群演练（up/test/down），集群级验证状态以 W13-r3 归档证据为准，不因本次文档改动宣称已复验。生产侧签名（cosign/KMS）与镜像仓库准入维持 external_blocked。

## 10. W15 复扫（k8s-backup-drill 镜像重建后，codex round-1 修复轮，只写实测）

W15 把 backup/restore CLI 加入控制面镜像并重建（id `sha256:aba3b1fea821…` → `sha256:80ba5159a5af…`），W14-r1 的扫描产物（09:22:23Z）不再代表演练镜像。复跑 `scripts/image-supply-chain.sh`（同日目录覆盖，脚本既有行为），exit **0**（PASS，豁免命中 3），generatedAt 2026-11-06T10:37:20Z：

- **身份对应**：run-metadata `imageIdentities` —— control-plane `id=sha256:80ba5159a5af… digest=localhost:5000/perimeter-control-plane@sha256:57d35e265644…`、sandbox `id=sha256:548c1d216851… digest=localhost:5000/perimeter-sandbox@sha256:f10a7040595f…`；与 k8s 演练归档 `docs/k8s-e2e/evidence/20261106-180204-01581/MANIFEST.md` 记录的两条镜像 digest 逐一对应（control-plane 为 W15 重建后的新 id；sandbox 与 W14-r1 同 id 未变）。
- **结果与 W14-r1 一致**：门禁简表 `summary.md` 逐字节一致（git diff 为空）；vuln 报告 diff 仅元数据（镜像 id/层 digest/时间戳/大小），漏洞结果本体不变；control-plane 组件 3373、包证据 271/CRITICAL 1/HIGH 36 不变（新增 3 个 .ts 文件不构成 syft 组件），allowlist 3 条仍覆盖。
