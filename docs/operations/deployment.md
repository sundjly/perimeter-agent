# 控制面部署（W12，prod-deploy）

- 日期：2026-11-05；依据：`docs/handoff.md` §5.2/§7（S6）、`docs/operations/s6-runbook.md`、`src/gateway/server.ts` 启动块、`src/gateway/execution-backend.ts`（KubectlBackend）。
- 范围：`deploy/control-plane.Dockerfile`（三入口合一镜像）、`deploy/control-plane.yaml`（K8s 清单）、`deploy/entrypoint.sh`、`.dockerignore`、`scripts/audit-verify.ts`、`tests/deploy-manifests.test.ts`。
- 标记约定（同 runbook）：【已实现】＝仓库内有代码/清单与测试，命令可直接执行；【人工】＝运维决策/步骤，本仓没有自动化；external_blocked＝需要真实集群/CNI/IdP/上游通道验证，**不得用文档勾选冒充完成**。
- 守卫：`tests/deploy-manifests.test.ts`（r2 共 33 项：restricted 含 initContainers 与有效 UID 非 0、无 hostPath/docker.sock/privileged/hostNetwork、SA 默认不挂 token、三个 Deployment 单实例 Recreate、镜像必须 digest 引用（含 initContainers）、敏感 env 必须 secretKeyRef 无明文（含 initContainers）、RBAC 无通配不读 secrets、NetworkPolicy 语义化断言（禁空 peer/禁 0.0.0.0/0 与 ::/0/ipBlock 必须 TEST-NET 占位/DNS 只放 kube-dns）、探针 Host 同步、Dockerfile 四项含构建期补丁核验）+ 三入口进程级正控/负控/同卷重启、内核锁互斥/崩溃恢复/存活链进程级、registry 快照驱动授权差异与 runtimeClass 入口接线端到端、审计 CLI 退出码；清单 YAML 解析错误（含重复键）在测试加载期即红。

## 1. 构建镜像【已实现】

```bash
docker build -f deploy/control-plane.Dockerfile -t perimeter-control-plane:<tag> .
```

- 构建上下文走 `.dockerignore` 白名单（只放 `package*.json`、`src/`、`web/`、`config/`、`vendor/`、`deploy/`、`scripts/pi-env-patch.ts`）——`workspaces/`、`audit-data/`、`*.state`、`.b1-canary*`、`pi_durable_*.md` 等运行状态与文档即使出现也进不了镜像层。
- **pi-env 补丁在构建期应用**（W12-r1）：`npm ci` 与 `COPY vendor/` 之后，构建运行既有补丁 CLI `node scripts/pi-env-patch.ts apply`（幂等，写的是镜像层内的 node_modules 安装态），随后以与生产 runtime 门槛 `verifyPiEnvPatchInstalled()` 同口径的 API 核验安装态为 `patched`，任一步失败即构建失败。只 `COPY vendor/` 不等于打了补丁 —— 没有 apply 的镜像健康探针全绿，但第一个 kubectl 远端会话会在 `openEnvironment` 处被拒。运行期镜像只读，不再打补丁；容器内可复验：

```bash
docker run --rm --entrypoint node perimeter-control-plane:<tag> \
  --input-type=module -e "const m = await import('/opt/perimeter/src/runtime/pi-env-patch.ts'); const s = m.verifyPiEnvPatchInstalled(); console.log('pi-env patch:', s.kind); if (s.kind !== 'patched') process.exit(1);"
# 期望输出：pi-env patch: patched，退出码 0
```

- 一个镜像三种入口：`perimeter-entrypoint gateway|modelgw|gitproxy`（`deploy/entrypoint.sh`，三个 server.ts 都支持环境变量直接启动）。
- 基础镜像按 digest 锁定：`node:22-slim@sha256:5ec23b7c622b00547753bc6ffd78085dd868a68aeb41c8e0a1418f033e13d96d`（2026-11-05 `docker pull` + `docker inspect` 实取）。**升级**：pull 新版 → `docker inspect --format '{{join .RepoDigests "\n"}}' node:22-slim` → 替换 Dockerfile FROM 行 → 重新构建并冒烟。
- kubectl 固定 `v1.37.2`，官方 sha256 双架构校验（amd64 `c04487…` / arm64 `fcc16f…`，全值在 Dockerfile ARG；下载/校验失败即构建失败）。**升级**：从 `https://dl.k8s.io/release/<新版本>/bin/linux/<arch>/kubectl.sha256` 取两架构新值，改三个 ARG，重建。只有 gateway 用 kubectl（kubectl 后端；所需 RBAC 见 control-plane.yaml 的 Role `perimeter-sandbox-pods`，逐动词依据在清单注释里）。
- 非 root 固定 UID/GID 10001；`npm ci --omit=dev`（只装锁内生产依赖，仅构建期使用）；W14-r1 起最终镜像删除 npm 工具链（npm/npx/corepack/yarn），运行期入口全部为 node（审计核验 `node scripts/audit-verify.ts`），供应链依据见 image-supply-chain.md §9。
- 镜像 SBOM/漏洞扫描：已由 W14 `scripts/image-supply-chain.sh` 实现（容器化 syft/trivy、digest 锁定、`docs/supply-chain/<日期>/` 产物 + 门禁 `deploy/vuln-allowlist.yaml`），步骤与门禁规则见 s6-runbook §10 与 `docs/implementation/image-supply-chain.md`；基础镜像升级后必须重扫。生产侧签名（cosign/KMS）与镜像仓库准入仍 external_blocked。

## 2. 推送与 digest 替换【人工执行，步骤已实现】

1. `docker tag perimeter-control-plane:<tag> <REGISTRY>/perimeter-control-plane:<tag> && docker push <REGISTRY>/perimeter-control-plane:<tag>`
2. 取 registry digest：`docker inspect --format '{{join .RepoDigests "\n"}}' <REGISTRY>/perimeter-control-plane:<tag>`
3. 替换 `deploy/control-plane.yaml` 中 **三处** `image: REGISTRY/perimeter-control-plane@sha256:DIGEST` 为 `@sha256:<真实digest>`；同时按客户实际构建镜像替换 gateway 的 `PERIMETER_SANDBOX_IMAGE`（必须带 tar：kubectl cp 走 exec+tar，distroless 会断整条会话路径，见 deploy/sandbox.yaml 前置条件注释）。
4. 测试守卫钉住「image 必须带 `@sha256:`」：浮动 tag 会直接红（`tests/deploy-manifests.test.ts`）。

## 3. Secret 清单【人工创建；本清单只有名字，绝不写值】

| Secret | key | 用途 | 被谁引用 |
|---|---|---|---|
| `perimeter-gateway-secrets` | `model-proxy-token` | 网关→模型网关的静态凭证（凭据域独立，构造期断言互异） | gateway |
| `perimeter-gateway-secrets` | `model-scoped-key` | 模型 scoped 凭证签发/验签共用密钥（hex 或 base64url，解码后 ≥32B） | gateway、modelgw（跨 Secret 引用同一把，避免两处存值漂移） |
| `perimeter-gateway-secrets` | `git-grant-master-key` | git grant HMAC masterKey（≥32B，与各 token 互异） | gateway、gitproxy（同一把） |
| `perimeter-gateway-secrets` | `git-registry-internal-token` | 网关 registry 端点 Bearer（≥16 字符） | gateway、gitproxy（同一把） |
| `perimeter-modelgw-secrets` | `modelgw-token` | 模型网关静态 token（沙箱侧会话凭证） | modelgw |
| `perimeter-modelgw-secrets` | `modelgw-upstreams-json` | 上游通道配置 JSON（形态同 `UpstreamConfig[]`，含上游 api key） | modelgw |
| `perimeter-gitproxy-secrets` | `gitproxy-repos-json` | 仓库映射 JSON（形态同 `RepoMapping[]`，含上游 git token；`allowPush` 显式才可写） | gitproxy |

创建示例（【人工】，值全部来自 Secrets Manager/KMS 或客户等效方案，不进仓库/日志/产物）：

```bash
kubectl -n perimeter create secret generic perimeter-gateway-secrets \
  --from-literal=model-proxy-token=… --from-literal=model-scoped-key=… \
  --from-literal=git-grant-master-key=… --from-literal=git-registry-internal-token=…
```

轮换按 runbook §5；泄露处置见 runbook §5 与 handoff §9。

## 4. apply 顺序【已实现清单，人工执行】

```bash
npm run gen:deploy                      # 先再生成 policy-configmap.yaml / networkpolicy.yaml（有漂移守卫）
kubectl apply -f deploy/control-plane.yaml   # 单文件多文档，内部已按依赖排序
```

control-plane.yaml 内部顺序：Namespace（Pod Security restricted enforce）→ SA ×3 → Role/RoleBinding → PVC ×3 → Deployment/Service ×3 → NetworkPolicy ×3。策略 ConfigMap `perimeter-policy` 由 `deploy/policy-configmap.yaml`（生成物）承载，**先于本文件 apply**：

```bash
kubectl apply -f deploy/policy-configmap.yaml
kubectl apply -f deploy/networkpolicy.yaml     # 沙箱出口策略（与 control-plane 的三条互不重叠）
```

apply 后必做【人工】：确认 gateway Pod Ready（探针 Host 与 `PERIMETER_ALLOWED_HOSTS` 一致，见 §7 注）、git-proxy Pod 标签与 8080 端口未被改动（生成的沙箱策略按标签+端口放通）、gateway 入站 NetworkPolicy 的入口层占位标签（`replace-ingress-*`）已替换为真实 ingress controller，未替换前外部流量进不来（fail-closed）。

公网出站（IdP/JWKS、模型上游、SCM 上游）**不在默认清单**：需要时把 `deploy/control-plane-egress.example.yaml` 中三个 TEST-NET 占位 CIDR 替换为客户批准端点后单独 apply（独立策略名，可加性叠加；不替换直接 apply 等于没放通）：

```bash
# 【人工】先编辑替换 CIDR，再 apply；删除该文件里的策略即可收回外联
kubectl apply -f deploy/control-plane-egress.example.yaml
```

## 5. 本机镜像冒烟【已实现，可复跑脚本；最近一次：2026-11-06 W14-r1 新镜像 exit 0】

W14-r1 重建产物（删除 npm 工具链后）：`perimeter-control-plane:smoke`，arm64，**422 MB**（421,904,231 B），image id `sha256:aba3b1fea821…`；`scripts/container-smoke.sh` 全 15 步 exit 0（SMOKE-PASS）。W12-r4 基线记录如下（镜像 id 已随 r1 重建变化，检查项不变）：

```bash
docker build -f deploy/control-plane.Dockerfile -t perimeter-control-plane:smoke .
scripts/container-smoke.sh perimeter-control-plane:smoke   # 退出码 0 = 全过；任何检查失败立即非零退出
```

冒烟固化为一个可执行脚本（`set -euo pipefail`，参数化镜像名，run 参数全部变量复用，敏感值用明显的 `REPLACE-*` 测试占位；所有健康检查先独立赋值再 echo——检查失败立即非零退出，不再被命令替换吞掉）。脚本覆盖（r4 实测输出，exit 0）：

| 步骤 | 检查 | 实测输出（脱敏） |
|---|---|---|
| ⓪ | 镜像内 pi-env 补丁核验（verifyPiEnvPatchInstalled 同口径） | `patch=patched` |
| ① | gateway demo（`--read-only --tmpfs /tmp --cap-drop ALL --security-opt no-new-privileges --user 10001:10001`）就绪 | `livez=200 readyz=200` |
| ② | 崩溃证据链：容器外 `docker kill --signal=KILL` → `State.Status=exited`、`ExitCode=137` → `docker start` 同一容器 → StartedAt 已变化、hostname 不变、`/proc/1/comm=node`（主进程 PID=1） | `status=exited exit=137 startedAt_changed=yes hostname=a7f812f4ee4e pid1=node readyz=200` |
| ③④ | SIGTERM 有界退出 exit 0；同卷 `docker start` 再次就绪 | `sigterm_exit=0 restart_readyz=200` |
| ⑤ | production 缺必要配置 → fail-closed（负控在卷清理前运行，卷属主已在位） | `exit=1 error=Error: production 缺少 PERIMETER_GROUP_SCOPES` |
| ⑥ | 并发存活：两容器**真同时**启动（后台并发 run）→ 恰一个就绪（每一轮都断言「至多一个就绪」，互斥不被削弱；若两方都失败则按序 `docker start` 直到恰一个就绪——有界重启是恢复手段；「两方都失败」分支本次是否出现未知：进程级测试每轮只验证至多一个持有、清场后 C 必须成功，未单独证明该分支（W12-r5 勘误）） | `ready=1 /w12-smoke-gw running (exit 0); /w12-smoke-gwB exited (exit 1)`；失败方日志：`由其他活实例持有（内核级独占锁，持有进程死亡即自动释放，无需人工解锁），拒绝启动` |
| ⑦ | modelgw：就绪；删审计锁文件 → healthz 503（失锁检测在容器的端到端证据）；SIGTERM exit 0；同卷 start → 200 | `healthz=200`、`lock_removed_healthz=503`、`sigterm_exit=0 restart_healthz=200` |
| ⑦p | modelgw production 负控：缺持久账本 → fail-closed（审计路径独立于服务实例，错误类别核对为配置错误而非权限/锁类别） | `modelgw_neg_exit=1 error=缺少环境变量 PERIMETER_MODELGW_LEDGER_FILE` |
| ⑧ | gitproxy：就绪、SIGTERM exit 0、同卷 start → 200 | `healthz=200`、`sigterm_exit=0 restart_healthz=200` |
| ⑧p | gitproxy production 负控：缺 registry → fail-closed（同上） | `gitproxy_neg_exit=1 error=缺少环境变量 PERIMETER_GITPROXY_REGISTRY_URL` |

早期版本用容器内 `kill -9 1` 模拟崩溃，该证据链无效（同一 PID namespace 内其他进程无法对未注册 handler 的 namespace init 递送信号，r3 评审指出）——r3 起一律从容器外 `docker kill --signal=KILL` 并核对 State.Status/ExitCode/StartedAt/hostname/PID1 五项证据，已固化进脚本。

三入口的 production fail-closed 类别（退出码 1）已全部进入容器脚本（⑤/⑦p/⑧p，r4 起）并由 `tests/deploy-manifests.test.ts` 进程级负控双钉：modelgw production 缺 `PERIMETER_MODELGW_LEDGER_FILE`（且不占审计锁）；gitproxy production 缺 `PERIMETER_GITPROXY_REGISTRY_URL` / 非法 `PERIMETER_GITPROXY_REGISTRY_POLL_MS`；gateway production 缺 `PERIMETER_EXEC_NAMESPACE` / `PERIMETER_EXEC_BACKEND=docker|bogus`、gitGrants 缺 `PERIMETER_REPO_URL`、`PERIMETER_REPO_URL` 未在 `PERIMETER_GIT_REPOS` 登记（后四类仅进程级，涉真实 IdP/假 kubectl 链路）。运行时证据全文见 `docs/implementation/prod-deploy.md`。

**审计校验 CLI**（runbook §1 的核对入口）：

```bash
node scripts/audit-verify.ts --file <audit.jsonl> [--expected-head <sha256>]
# 退出码：0=通过；1=篡改/截尾/损坏/文件缺失；2=参数错误。输出只有链元数据，无条目内容。
# W14-r1：控制面镜像已删 npm 工具链，镜像内（含网关 Pod）统一用 node 直调；
# 宿主侧 npm run audit:verify 仍等效。
```

## 6. 回滚【人工纪律 + 已实现机制】

- 发布前记录：镜像 digest、`package-lock.json`、policy/schema/价格版本（runbook §6）。
- **先备份**（runbook §4，前提＝网关已停止）再换镜像；三个控制面 Deployment 都是 `replicas: 1` + `Recreate`——旧 Pod 完全退出（stateRoot 锁/审计锁释放）才会起新 Pod，不允许滚动重叠（滚动更新会让新实例撞旧实例的审计锁，更新停滞）。
- 回滚＝把三处 image 换回上一个已验证 digest 并重新 apply；**回滚不得放宽授权/出口/审批**。
- schema 不向后兼容时：恢复整套一致备份或前向修复，不是只换旧镜像（handoff §9）。
- modelgw/gitproxy 各自有持久单写面（预算账本/审计链在各自 PVC，单文件单写者），单独回滚不影响 gateway 状态，但同样必须等旧 Pod 完全退出（Recreate 已保证）。
- 若 Pod 曾崩溃（非有序停止）：锁由内核随进程死亡自动释放，新 Pod 直接可取锁（锁文件残留不影响启动），无需人工解锁；仅当存储层不支持 POSIX 锁语义（见 §7 存储要求）时才可能出现互斥失效/误 BUSY，处置见 runbook §1/§2。
- **升级遗留的旧版锁文件**（旧版 JSON `gateway.lock` / `<审计>.lock`，W12-r2 前格式）：对新版**无效**（新版只读 `*.lock.sqlite` 锁库，不读旧文件），不阻塞新版启动；backup 已排除新旧两代锁文件且**绝不自动删除**。升级前提是旧实例已全部停机；确认后可人工删除（runbook §1/§2）。残留旧锁的备份已实测可备份可恢复（r3 进程级测试）。
- 并发启动的存活边界：互斥（至多一个实例成功）由内核锁保证；瞬时竞争下两方都 BUSY 失败是可能形态（fail-closed 方向），K8s 对 CrashLoop 的重启会自愈，无需人工——但生产集群上的实际表现未验证（**external_blocked**，见 prod-deploy.md r3 节）。

## 7. 部署形态要点（为什么这样做）

- **探针**：`/livez`、`/readyz` 必须过 Host 校验（S1 入口边界，runbook §2「同一入口规则」）。K8s 探针支持 `httpGet.httpHeaders`，gateway 探针用它显式设 Host 头（覆盖默认的 Pod IP Host）；`httpHeaders` 的 Host 值必须与 `PERIMETER_ALLOWED_HOSTS` 保持一致，`tests/deploy-manifests.test.ts` 钉住两处同步。
- **单实例**：三个 Deployment 全部 `replicas: 1` + `Recreate`。gateway 靠 stateRoot 独占锁（`src/gateway/state-lock.ts`），modelgw/gitproxy 靠各自审计链单文件单写者（modelgw 另有单实例预算账本）。第二实例启动失败是预期保护，不是故障。
- **锁语义（W12-r2/r3）**：单写者互斥原语是内核持有、进程死亡自动释放的独占锁（`src/kernel-lock.ts`，node:sqlite 独占锁）。判定唯一依据是「能否取得锁」：取得=本实例持有；取不到（SQLITE_BUSY）=有活实例，固定类别拒绝。持有进程被 SIGKILL/OOM 后内核随即释放锁，同 Pod 容器重启（hostname/PID 1 不变）与 Pod 重建都直接可取，无需人工解锁；没有 pid/hostname 存活推断（容器里那两类推断都会误判）。`/readyz` 含「锁仍由本实例持有」探测；**W12-r3：审计锁失锁检测接入写入与健康判定**——AuditLog 在 append 前、healthy、checkWritable 均做 stillHeld()（stat inode 比对），失锁即粘滞不健康并拒绝后续写入：gateway readyz 翻红、拒新工具调用；modelgw/gitproxy 的 /healthz 同样反映审计健康（失锁 503，K8s 摘流）。这不豁免「不得删除活实例锁文件」的运维纪律（见 runbook §1）。
- **存储要求**：锁依赖底层文件系统的 POSIX 锁语义——本地盘/块存储（cloudPD/SSD 等 RWO 卷）可靠；**NFS 等网络文件系统不保证**（fcntl 锁语义缺失/粒度不一致），stateRoot、modelgw 账本、两个审计卷的 storageClass 必须选本地盘/块存储类（【人工】在 §4 apply 前确认），NFS 上的互斥不成立（表现为锁形同虚设或误 BUSY，后者是安全方向但会 CrashLoop）。
- **RBAC 最小化**：Role `perimeter-sandbox-pods` 只给 pods create/delete/get/list/watch + pods/exec create + persistentvolumeclaims create/delete/get（W16：workspace PVC 的 ensure get/create 与显式释放 delete；无 list/watch，PVC 名由会话 id 确定性派生逐个 get），与 `KubectlBackend` 实际命令逐条对应（清单注释列了依据）；不读 secrets。
- **沙箱工作区 PVC（W16，r2 更新）**：kubectl 流形的 workspace 卷是每会话 PVC（名字 `perimeter-ws-<规范化片段>-<16位hex摘要>`，由 sessionId 确定性派生；**归属注解** `perimeter.dev/session-id`（完整原始 sessionId）与 `perimeter.dev/repo-url-sha256`（repoUrl 摘要，不写明文 URL）是网关 ensure 复用与显式释放删除前核验的信任锚，agent 无 K8s API 权限不可篡改；标签 `perimeter.dev/session`（有损片段）与 `app.kubernetes.io/name=perimeter-sandbox-workspace` 是运维列出/清理的抓手）。同会话重建 Pod / 网关重建后 attach 复用既有卷（repo-clone 校验 `.git/config` 的 remote.origin.url 与会话 repoUrl 一致即跳过 clone——集群实证 insteadOf 下存的是原始 URL；该文件对 agent 是只读 subPath；不一致 fail-closed）；空闲关闭/网关关停只删 Pod 保留卷；**owner 发协议命令 `session.end` 显式终止即删卷并 durable 标记终止（之后 attach 拒绝；r2 顺序=先持久化终止意图再删资源，写失败不删任何资源并回错误；attach/网关重启遇遗留 terminating 意图自动重试释放并转 terminated；释放用 delete --wait=false + get 轮询确认——kubectl delete 默认 --wait 需要无授权的 PVC list 权限会阻塞）**；孤儿卷人工清理见 runbook §7。存储规格 env：`PERIMETER_SANDBOX_WORKSPACE_SIZE`（缺省 10Gi）、`PERIMETER_SANDBOX_WORKSPACE_STORAGE_CLASS`（缺省集群默认 SC——【人工】确认默认 SC 满足加密/备份要求，沙箱卷不在 backup.ts 备份范围，需存储层快照）；`PERIMETER_IDLE_TIMEOUT_MS`（可选，空闲回收阈值，缺省 30min）为网关 env，供部署侧调参/演练。sandbox-home 仍 emptyDir（git 代理凭据不落持久卷）；网关生成的沙箱 HOME `.gitconfig` 含 `[safe] directory = /workspace`（仅此固定挂载点豁免 dubious ownership，agent 容器内 git status/add/commit 可用）。
- **网络最小放行**（主清单不含任何公网出站；W12-r1）：gateway 入站只放真实入口层（【人工】占位标签，未替换前一律拒绝）与同 ns gitproxy（registry 轮询）；gateway 出站只放 modelgw、kube-apiserver（TEST-NET 占位 CIDR，【人工】替换）、DNS（只放 kube-dns）；modelgw 入站只放 gateway、出站只放 DNS；gitproxy 入站只放沙箱、出站只放网关 registry 端点 + DNS。gateway→gitproxy 不放通：kubectl 后端的 repoUrl clone 在沙箱 Pod 内执行（宿主侧 `runHostGit` 仅 docker/local 后端使用）。IdP/JWKS、模型上游、SCM 上游外联全部在 `deploy/control-plane-egress.example.yaml`（占位 CIDR 逐条人工替换审批）。
- **内部 Host 名单**：`PERIMETER_INTERNAL_HOSTS`（清单配 `perimeter-gateway:8787`）只对 `/internal/` 路径额外接受；外部路由只认 `PERIMETER_ALLOWED_HOSTS`，内部 Host 打其它路径一律 421（进程级测试钉住）。
- **repoUrl 组合**：`PERIMETER_REPO_URL`（服务端可信配置）必须与 `PERIMETER_GIT_REPOS` 登记、gitGrants 三件套同时配置，启动期校验，不满足拒绝启动。
- **只读根文件系统**：可写路径只有 PVC（`/var/lib/perimeter`）、emptyDir HOME（kubeconfig 引导）、tmpfs `/tmp`（kubectl provision 的临时 manifest）。

## 8. 已实现 vs 人工 vs external_blocked

| 已实现（有清单/代码/测试） | 人工 | external_blocked |
|---|---|---|
| 三入口镜像 + digest 锁定 + sha256 校验安装 kubectl + 构建期 pi-env 补丁 apply/核验；K8s 清单（restricted 含 initContainers/单实例 Recreate ×3/RBAC/NetPol 最小放行/PVC/探针 httpHeaders/内部 Host/repoUrl 组合校验）；egress 示例清单（TEST-NET 占位）；审计校验 CLI；清单安全不变量测试与负面验证；三入口进程级正控/负控/同卷重启；审计失锁检测（append/healthy/checkWritable + healthz/readyz fail-closed）；旧锁文件升级全链测试（真实旧名 → 启动 → backup → restore）；本机 restricted 容器冒烟（`scripts/container-smoke.sh` 可复跑，含崩溃证据链与并发存活） | Secret 创建与轮换、storageClass 选择、镜像 push 与 digest 替换、PVC 卷属主初始化（K8s 由 fsGroup 完成）、入口层占位标签替换与 TLS/来源收窄、TEST-NET CIDR 替换与外联审批、SCM/模型上游真实地址与 allowlist、apply 与回滚执行、storageClass 确认为本地盘/块存储（POSIX 锁语义要求） | 真实集群/CNI 出口验证（含 DNAT 后 netpol 语义、kube-dns 标签差异、并发竞争后 K8s 重启自愈的实际表现）、真实 IdP/KMS/WORM、镜像签名（cosign/KMS）与镜像仓库准入策略、真实沙箱镜像的 kubectl 全链路（其中 kubectl 链路与部分集群行为已由 W13 本机演练覆盖，见 §9，真实生产集群仍 external_blocked） |

## 9. 本地集群演练（W13，OrbStack，可复跑脚本）

2026-11-06 用生产清单（安全语义零改动；占位符只在临时目录渲染时替换）在 OrbStack K8s v1.36.5 单节点上完成集群级端到端实测：production 网关 → kubectl 后端建沙箱 Pod → repo-clone init 受信任 clone（经 gitproxy）→ 会话内模型调用（经 modelgw，上游为集群内 mock 模型）→ 工具在 Pod 内执行 → 审计 PVC + Pod 内审计核验 exit 0（当时入口为 `npm run audit:verify`；W14-r1 起镜像删 npm，复跑入口为 `node scripts/audit-verify.ts`，k8s-e2e 脚本已同步但未重跑集群），并实测 netpol（逐目标可归因：对照可达→受限阻断→删策略可达→恢复再阻断）、Pod Security restricted 准入拒绝、网关 Pod 删重建后 durable 会话恢复。**W13-r2 最终验收：31 PASS / 0 FAIL / 4 SKIP（metadata 不可归因）**；证据归档 `docs/k8s-e2e/evidence/<runid>/`（采集时脱敏的 up/test transcript、protect-*.err、driver 逐 attempt json；MANIFEST 声明齐全性；旧归档目录每轮实跑后替换删除）。演练 namespace/registry 每次唯一（含 run id）且带 owner 标签；**up 在任何资源创建前落盘最小 state 并逐阶段追加，已有未清理 state 时拒绝（提示先 down）；down 按 state + owner 核验清理部分完成的 up，成功后删 secrets/、render/、E2E_ROOT**；context 不匹配时不删任何东西。外部预建 Pod（无模板）+ repoUrl 组合固定拒绝（无受信任 repo-clone init，fail-closed）。复跑：

```bash
scripts/k8s-local-e2e.sh up     # 镜像推送取 digest → canary → 渲染 → apply → 端口转发 → 就绪
scripts/k8s-local-e2e.sh test   # 会话/沙箱/NetPol 逐目标归因/PSA/恢复/审计断言（exit 0，失败项如实）
scripts/k8s-local-e2e.sh down   # 归档证据 → 核验归属删除 → 删 secrets/render/E2E_ROOT → 清理确认
```

环境事实与发现（全量见 docs/implementation/k8s-e2e.md §4，处置已回填仓库）：

- **OrbStack 节点运行时不支持 crun handler**（RuntimeClass 注册了但建沙箱即失败）→ 脚本 canary 探测后走 `PERIMETER_SANDBOX_TEMPLATE` 指向无 runtimeClassName 的本地模板副本，**且必须显式设 `PERIMETER_SANDBOX_ALLOW_NO_RUNTIME_CLASS=1`**（W13-r1：provisionPlan 对最终 manifest 缺 runtimeClassName 固定拒绝，显式开关才放行且启动日志有醒目告警，readyz 不受影响；**本地无内核级隔离，如实记录；不伪造 gvisor；不存在静默去隔离途径**）。
- **kubelet 对缺失文件型 subPath 自动建目录** → `deploy/sandbox.yaml` 增加 initContainer 预创建文件型受保护条目（W13 修复，tests/pod-template.test.ts 钉住）。
- **NetworkPolicy 真实执行但生效有沉降延迟**（apply 后立即探测会误判不执行）→ deny 探针全阻断、放行面（DNS/gitproxy）可用；kube-apiserver 出站端口需按真实端点替换（占位 443 在 OrbStack 是 26443）。**W13-r2：全部拒绝面逐目标四步归因**（同目标：对照可达→受限阻断→删策略可达→恢复再阻断，每步留 kubectl 退出码）；metadata（169.254.169.254）无监听端不可归因，如实标 UNKNOWN，不宣称已验证。
- **凭据/CA 轮换必须重启控制面进程**：实测 spec 未变 Pod 不重建时旧进程持续 401、同 Pod 新进程正常、重启即恢复（轮换 runbook 的重启步骤由此获得集群侧实证）；根因“Node 首次 TLS 使用时缓存 CA bundle”属**推断**，未逐项证实。
- **备份→恢复演练（W15）已在同一环境实证**：`scripts/k8s-local-e2e.sh drill`（停网关 → 备份 Job → 恢复 Job 到新建空 PVC → 切换 claimName → scale 1 → 校验），含两个固定类别负控（gateway_running / target_not_empty）；断言、缺陷修复与形态偏差详见 docs/implementation/k8s-e2e.md §11 与 docs/implementation/k8s-backup-drill.md，runbook §4 已补 K8s 操作步骤（生产 storageClass/备份介质仍 external_blocked）。
- 集群内 DNS（cluster.local）在本环境不工作 → 演练用字面 Service ClusterIP；生产部署前必须确认 DNS 正常。
- kubectl 流形 clone 型会话由 **repo-clone init 在受信任 init 阶段完成**（W13-r1：等网关投递的凭据 → 协议面锁死的 clone → prepare-protected-files 幂等补齐 → agent 带只读 subPath 启动，保护路径 OS 层全程在场；bash/node 写保护路径实测全部 EROFS 且 stderr 在档）；**外部预建 Pod（无模板）+ repoUrl 固定拒绝**（W13-r2：无受信任 repo-clone init，clone 无法验证，fail-closed）；网关重建后首次 clone 可能撞 gitproxy 快照 maxStale 窗口（fail-closed 拒绝；**重试须等失败会话实例回收（分钟级窗口），回收后同 id attach 即触发重建，人工重试条件见 s6-runbook §5**）。
