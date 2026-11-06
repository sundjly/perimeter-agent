# W12 控制面容器化 + K8s 部署清单 + 审计校验 CLI（prod-deploy）

- 日期：2026-11-05；作者：Pi（W12 工作包，与 S6 并行）；仓库 main（未提交，协调者负责提交）。
- 依据：工作包 brief（/tmp/pa-briefs/w12-deploy.md + common.md）、`docs/handoff.md` §5.2/§7/§9、`docs/operations/s6-runbook.md`。
- 完成判据实测：`npm run typecheck` exit 0；`npm test` 全量 **1013 pass / 0 fail / 0 skipped**（node --test，132s）；新测试单跑 `timeout 300 node --test --test-timeout=60000 tests/deploy-manifests.test.ts` **16 pass / 0 fail**。
- **r1（修复轮）见文末「修复轮 r1」节：九条 codex round-1 意见全部闭合（本文 §2.3/§4/§5 中探针 exec 提取、镜像 id、16 项断言等描述已被 r1 取代）。**
- **r2（修复轮）见文末「修复轮 r2」节：codex round-2 的 P1 锁语义重构（内核级锁）与 P2 四项全部闭合；凡与 r1 描述冲突处（锁判定、backup 前提、冒烟口径、断言数量）以 r2 为准。**
- **r3（修复轮）见文末「修复轮 r3」节：codex round-3 五条全部闭合；r2 中「生产无此形态」「容器内 kill -9 1 崩溃恢复实测」「backup/restore 复用取锁判定」三处表述已被 r3 撤回或收窄（见 r3.1/r3.4），冲突处以 r3 为准。**
- **r4（修复轮）见文末「修复轮 r4」节：codex round-4 三条（P1 粘滞失锁不可恢复 + P2 冒烟失败传播 + P2 三入口 production 负控进脚本）全部闭合；r3 中「脚本已覆盖三入口 production 负控」「本地实测『都失败后按序重启得到恰一个就绪』」两处超出证据的表述已在 r3 节内原地勘误，冲突处以 r4 为准。**

## 1. 交付物

| 文件 | 内容 |
|---|---|
| `deploy/control-plane.Dockerfile` | 三入口合一镜像（gateway/modelgw/gitproxy 由 entrypoint 参数选择）。基础镜像 `node:22-slim@sha256:5ec23b…d96d`（本机 pull + inspect 实取）；kubectl `v1.37.2` 固定版本 + 官方 sha256 双架构校验（amd64/arm64 ARG，下载或校验失败即构建失败）；`npm ci --omit=dev`；非 root 固定 UID/GID 10001 |
| `.dockerignore` | 白名单式（只放 package*.json/src/web/config/vendor/deploy）——workspaces/、audit-data/、*.state、.b1-canary*、pi_durable_*.md 等运行状态与文档结构性进不了构建上下文；vendor/ 必须包含（`verifyPiEnvPatchInstalled()` 生产 runtime 门槛读 `vendor/pi-env/manifest.json`） |
| `deploy/entrypoint.sh` | 统一入口 `perimeter-entrypoint gateway|modelgw|gitproxy`；gateway 角色在 Pod 内有 projected SA 文件时引导最小 kubeconfig 到 `$HOME/.kube/config`（token 走 tokenFile 引用，不落凭据副本；本地 docker 冒烟无 SA 文件则跳过） |
| `deploy/control-plane.yaml` | Namespace（Pod Security restricted enforce）+ SA ×3（automount=false）+ Role/RoleBinding（pods create/delete/get/list/watch + pods/exec create，逐动词依据=KubectlBackend 实际命令）+ PVC ×3 + Deployment/Service ×3（gateway replicas=1/Recreate/grace 60s/探针）+ NetworkPolicy ×3（双向默认拒绝，内网段与 metadata IP 显式 except） |
| `scripts/audit-verify.ts` + `audit:verify` 脚本 | 调既有 `AuditLog.verify(path, expectedHead)`；`--file` 必填、`--expected-head` 可选（64 位 hex 校验）；退出码 0/1/2 区分通过/篡改截尾损坏缺失/参数错误；输出只有链元数据（head/lastSeq/brokenAt/reason），无条目内容 |
| `tests/deploy-manifests.test.ts` | 16 项断言（见 §4）；负面验证逐项改坏全红后手工复原（§3） |
| `docs/operations/deployment.md` | 构建/推送/digest 替换/Secret 清单（无值）/apply 顺序/回滚/冒烟记录，【已实现】/【人工】/external_blocked 三分 |
| runbook §1/§0、docs/README.md | 审计核对入口改为 CLI；索引补 deployment.md |

## 2. 生产启动路径的三处最小修复（非业务逻辑；理由逐一记录）

1. **modelgw/gitproxy 无直接运行入口**：`src/modelgw/server.ts` 与 `src/gitproxy/server.ts` 原本只有类库导出，`npm run modelgw`/`npm run gitproxy` **静默立即退出**（实测 exit 0，无监听）——runbook §0 的「启动网关/模型网关/git 代理」三行中两行名不符实，容器化更无从谈起。修复＝两文件末尾补 gateway 同款 `import.meta.filename === process.argv[1]` 环境变量启动块（`PERIMETER_MODE` 强制显式、缺变量报错、SIGTERM/SIGINT 有界退出 close+硬上限 10s、生产强制 `strictBudget:true`+持久账本 / registry 必填）。网关/代理业务逻辑零改动。
2. **gateway 生产启动无执行后端装配**：生产分支此前不构造任何 backend，`new Gateway` 必撞构造期守卫「必须显式配置受支持的隔离执行后端」。修复＝补 env 接线：`PERIMETER_EXEC_BACKEND=kubectl` → `KubectlBackend`（namespace/template/image/runtimeClass）；`docker` 值显式报错（本包不做 docker 的 env 接线，fail-closed）；同时补沙箱 git 接线（`PERIMETER_GIT_PROXY_URL`/`PERIMETER_SCM_HOSTS`/可选静态 token）与 B2 gitGrants 三件套（masterKey/internalToken/writeRefs 必须一起配，另支持可选 `PERIMETER_GIT_REPOS`）。未设置 backend 变量时保持既有守卫不变。
3. **审计目录写死仓库路径**：启动块原 `mkdirSync(join(root,"audit-data"))`，容器里落在只读根上必然 EROFS/ENOENT。修复＝`mkdirSync(dirname(base.auditFile))` 跟随显式 `PERIMETER_AUDIT_FILE`（demo 缺省行为不变）。

## 3. 负面验证（守卫必须能失败；全程手工改坏/手工复原，未用 git checkout/restore/stash）

对 `deploy/control-plane.yaml` / `control-plane.Dockerfile` 逐项做 9 组改坏 → 单跑测试确认对应断言变红 → 复原确认 16/16 绿：

| # | 改坏 | 变红的断言 |
|---|---|---|
| N1 | gateway 容器 `readOnlyRootFilesystem: false` | 全部容器满足 restricted |
| N2 | modelgw SA `automountServiceAccountToken: true` | SA 默认不挂 token |
| N3 | Role verbs 改 `["*"]` | RBAC 不含通配 |
| N4 | 注入带 `data:` 的 Secret 资源 | 不存在 Secret 资源 |
| N5 | gateway 镜像换 `:latest` 浮动 tag | 镜像必须 digest 引用 |
| N6 | strategy 改 RollingUpdate | gateway 单实例 Recreate |
| N7 | tmp 卷改 hostPath | 无 hostPath |
| N8 | 探针 Host 与 allowedHosts 漂移 | 探针 Host 同步 |
| N9 | Dockerfile FROM 去 digest | Dockerfile 断言 |

结果：9/9 对应断言红，其余断言不受牵连；复原后 16 pass / 0 fail。

## 4. 测试设计要点（断言必须能失败）

- 清单用 `yaml` 库 `parseAllDocuments`（默认 `uniqueKeys: true`，同名 env 重复键解析期即抛）；断言数据来自解析结果而非正文字符串，构造上不可能「恒真」。
- 探针同步断言：从 exec 探针命令文本提取 `headers:{host:'…'}` 字面量，断言其出现在 `PERIMETER_ALLOWED_HOSTS` 值里——httpGet 探针不能自定义 Host 头（K8s 禁止），而 `/livez`/`/readyz` 必须过 S1 的 Host 校验，这两处漂移会让探针永远 421，是真实事故面。
- RBAC 断言用 `deepEqual` 钉死逐动词清单（pods: create/delete/get/list/watch；pods/exec: create），对照 `execution-backend.ts`：create/delete（provision/cleanup）、wait→get/watch、reapOrphans→get/list、exec/cp→pods/exec create；不读 secrets（策略 ConfigMap 走 kubelet 卷挂载，不经 API）。
- Service `git-proxy` 的名字/标签/8080 端口与生成的沙箱出口策略（`src/deploy/netpol.ts` serviceName 映射）钉成合同。

## 5. 本机镜像冒烟（Docker 29.8.2/OrbStack，arm64；2026-11-05 实测）

- 构建：`docker build -f deploy/control-plane.Dockerfile -t perimeter-control-plane:smoke .` 成功；镜像 **422 MB**，image id `617582d81a2c`（本地构建无 registry digest；push 后按 deployment.md §2 取）。构建日志内可见 `/tmp/kubectl: OK`（sha256 校验）与 `Client Version: v1.37.2`。
- gateway（demo，restricted 等价约束：`--read-only --tmpfs /tmp:… --cap-drop ALL --security-opt no-new-privileges --user 10001:10001`）：`/livez` 200、`/readyz` 200；`docker kill --signal=SIGTERM` → exit 0（<1s，drain 有界）；production 缺 env → exit 1，错误类别 `production 缺少 PERIMETER_GROUP_SCOPES`；完全不带 env → 审计目录只读根 → exit 1（同样 fail-closed）。
- modelgw/gitproxy 同法：`/healthz` 200，SIGTERM → exit 0。
- 宿主机直接跑的 fail-closed 类别（均 exit 1）：modelgw production 缺 `PERIMETER_MODELGW_LEDGER_FILE`；gitproxy production 缺 `PERIMETER_GITPROXY_REGISTRY_URL`；gateway production 缺 `PERIMETER_EXEC_NAMESPACE`、`PERIMETER_EXEC_BACKEND=docker`（固定报错不降级）、`PERIMETER_EXEC_BACKEND=bogus`。
- 审计 CLI 实测：通过→`{"ok":true,"head":"78d2…","lastSeq":277}` exit 0；截尾文件→`{"ok":false,"brokenAt":12,…}` exit 1；错锚点→`链尾与外部锚点不符` exit 1；正确锚点 exit 0；缺参/未知参数/坏锚点 exit 2。

## 6. 边界与未解决风险（诚实清单）

- **external_blocked**：真实集群（CNI NetworkPolicy 语义、kube-apiserver podSelector 在托管集群的标签差异、DNAT 后策略判定）、真实 IdP/KMS/WORM、镜像 SBOM/扫描（runbook §8 范围外）、真实客户沙箱镜像的 kubectl 全链路（Pod 创建/cp/exec 未在真集群跑过，与 sandbox.yaml 既有标注一致）。
- gateway 入站 NetworkPolicy 未收窄来源（真实 ingress 层 TLS 终结与来源标签是【人工】）；应用层 Host/Origin allowlist 与限流不变。
- modelgw/gitproxy 的审计文件在各自 PVC（与网关审计链独立文件、各自哈希链）；外部锚定/WORM 只覆盖部署侧接的链，是 S6 既有外部条件。
- `PERIMETER_GROUP_SCOPES` 占位 `'{}'`（无人能建会话）是有意的 fail-closed 起点；真实组映射随 IdP 参数由部署方配置。
- gateway 环境变量接线（backend/wiring/gitGrants）只做了形状与 fail-closed 验证，未跑真实集群会话（无集群）。

---

## 修复轮 r1（闭合 codex-prod-deploy-round-1 九条；2026-11-05）

- 依据：`docs/reviews/codex-prod-deploy-round-1.md` + 协调者裁定（/tmp/pa-briefs/w12-r1.md）。
- 验收实测：`npm run typecheck` exit 0；单跑 `timeout 300 node --test --test-timeout=60000 tests/deploy-manifests.test.ts` **24 pass / 0 fail**；`tests/audit.test.ts` 24 pass / 0 fail；`npm test` 全量 **1022 pass / 0 fail / 0 skipped**（132s，基线 1013 + 净增 9）。

### r1.1 逐项修复（对应评审九条）

| # | 修复 | 落点 |
|---|---|---|
| 1 P1 | **pi-env 补丁构建期应用**：`.dockerignore` 放行 `scripts/pi-env-patch.ts`；Dockerfile 在 `npm ci`+`COPY vendor/` 后 `RUN node scripts/pi-env-patch.ts apply`（幂等，写镜像层内 node_modules 安装态），随后以 `verifyPiEnvPatchInstalled()` 同口径 API 核验 `kind === "patched"`，失败即构建失败；运行期只读不变。冒烟补容器内核验步骤 | `.dockerignore`、`deploy/control-plane.Dockerfile` |
| 2 P1 | **PERIMETER_REPO_URL 接线**：启动块读 `PERIMETER_REPO_URL` 进 `GatewayConfig.repoUrl`；配 gitGrants 时必须同时配 repoUrl 且经 `scmGrantRepo()` 验证已在 `PERIMETER_GIT_REPOS` 登记（host/path 全等），repoUrl 还必须搭配 `PERIMETER_GIT_PROXY_URL`，任一不满足启动期 throw（fail-closed）。清单补 `PERIMETER_REPO_URL`/`PERIMETER_GIT_REPOS` 占位（【人工】替换） | `src/gateway/server.ts` 启动块、`deploy/control-plane.yaml` |
| 3 P1 | **PERIMETER_INTERNAL_HOSTS**：`GatewayConfig.internalHosts`（精确 host:port，无通配，与 allowedHosts 同尺校验）；`#onRequest` 仅对 `/internal/` 前缀路径额外接受内部 Host，其余路径内部 Host 一律 421。清单配 `perimeter-gateway:8787` | `src/gateway/server.ts`、`deploy/control-plane.yaml` |
| 4 P1 | **审计锁生命周期**：modelgw/gitproxy 入口持有 `AuditLog` 实例，服务 `close()` 后显式 `audit.close()`（gateway 原本就关）。**PID 1 影响查清与处理**：审计锁从裸 pid 升级为 `{pid, hostname, nonce, startedAt}` JSON（判定语义与 state-lock.ts 一致）——他机/容器遗留锁拒绝（不自动抢占）、内容不可解析拒绝、本机活实例拒绝（EPERM=存活）、仅本机死 pid 崩溃残留原子接管（rename 隔离 + wx 重建）；释放只删自己 nonce 的锁。容器 PID 恒为 1 的两类误判（跨容器 pid 比较无意义导致的「误判活锁」「误判可抢」）都被 hostname 维度消除。state-lock 本就含 hostname+nonce，新容器（新 Pod 名）对崩溃遗留锁按他机锁拒绝，无代码改动；预算账本无 pid 锁（SQLite WAL，单写者由 replicas:1+Recreate 保证）。runbook §1/§2 写明人工核对与解锁步骤，活锁/他机锁拒绝语义未削弱 | `src/audit/log.ts`、`src/modelgw/server.ts`、`src/gitproxy/server.ts`、runbook |
| 5 P1 | **modelgw/gitproxy 也 replicas:1 + strategy Recreate**（持久单写：审计链 + 预算账本；RWO 允许同节点多 Pod 挂载，滚动更新会在审计锁上互相顶）；测试断言覆盖三个 Deployment；deployment.md §6「无状态面可单独回滚」表述更正 | `deploy/control-plane.yaml`、`tests/deploy-manifests.test.ts`、`docs/operations/deployment.md` |
| 6 P1 | **runtimeClass 漏配保留模板默认**：启动块 `PERIMETER_SANDBOX_RUNTIME_CLASS || null` → `|| undefined`（未设置/空=保留模板 gvisor；仅非空值覆盖；production 不提供去掉 runtimeClass 的途径）。清单注释同步更正 | `src/gateway/server.ts`、`deploy/control-plane.yaml` |
| 7 P1 | **NetworkPolicy 最小化**：gateway 入站仅入口层（namespaceSelector+podSelector 占位 `replace-ingress-*`，【人工】必须替换，未替换=fail-closed）+ 同 ns gitproxy；DNS 三处只放 kube-system 内 `k8s-app: kube-dns` 的 53 UDP+TCP；**主清单删除全部公网出站**（0.0.0.0/0 宽放条目全删）；IdP/JWKS、模型上游、SCM 上游移入新文件 `deploy/control-plane-egress.example.yaml`（三份独立命名 Egress-only 策略，TEST-NET 占位 CIDR，注释写明须替换为客户批准端点且不默认 apply，K8s 策略可加性叠加）；gateway→K8s API 改精确占位 CIDR `198.51.100.10/32`（【人工】替换，替代仅 kubeadm 适用的 kube-apiserver podSelector）；gateway→gitproxy 不放通并在注释写明依据（kubectl 后端 clone 在沙箱 Pod 内，宿主侧 runHostGit 仅 docker/local 后端）；文档与 progress 的「最小放行」表述同步收窄 | `deploy/control-plane.yaml`、`deploy/control-plane-egress.example.yaml`（新）、文档 |
| 8 P2 | **测试强化**：网络断言语义化（禁空 peer `{}`、禁 0.0.0.0/0 与 ::/0（含 except 也不允许）、ipBlock 必须 TEST-NET 占位、gateway ingress 必须有非空 from、DNS peer 逐字段 deepEqual）；restricted 覆盖 initContainers 且容器层显式字段不得弱于 Pod 层；敏感 env（名称含 TOKEN/KEY/SECRET/PASSWORD）必须 secretKeyRef 禁明文 value；三入口进程级测试：production 全配置正控（kubectl 后端启动到 listen，不连集群）、负控五类（EXEC_BACKEND 非法/docker、gitGrants 三件套残缺、缺 repoUrl、repoUrl 未登记）、gitproxy production + 真实网关 registry 轮询存活跨多轮 poll、modelgw 同卷停止→重启 + SIGKILL 崩溃遗留锁接管 | `tests/deploy-manifests.test.ts`（16→24 项） |
| 9 P2 | **audit-verify 严格消费 argv**：单遍扫描，未知 flag/重复 flag/缺值/游离位置参数一律 exit 2；进程级测试覆盖通过 0、篡改 1、带 expected-head 截尾 1、参数错误 2（五种参数形态） | `scripts/audit-verify.ts`、`tests/deploy-manifests.test.ts` |

另：deployment.md 冒烟命令全部补全为可直接复跑（占位值显式、无省略号与错配引号）；「httpGet 不能自定义 Host」更正为「K8s 探针支持 httpHeaders」，gateway 探针由 exec 改为 `httpGet + httpHeaders`（显式设 Host，比每 5s spawn 一个 node 进程的 exec 探针更轻），测试断言同步改读 httpHeaders。

### r1.2 负面验证（10 组，全程手工改坏/手工恢复，未用 git checkout/restore/stash；恢复后 cmp 逐字节一致）

| # | 改坏 | 变红 |
|---|---|---|
| V1 | Dockerfile 删 `RUN node scripts/pi-env-patch.ts apply` | Dockerfile 断言（补丁 apply+核验） |
| V2 | server.ts 删 repoUrl 组合校验块 | 负控「gitGrants 缺 PERIMETER_REPO_URL」（进程不再 fail-closed） |
| V3 | server.ts 去掉 /internal/ Host carve-out | 正控「内部 Host 打 registry 200」 |
| V4 | audit/log.ts 删 hostname 拒绝分支 | audit.test「他机/容器遗留锁不自动抢占」 |
| V5 | 清单 modelgw strategy 删除 | 「三个 Deployment 全部单实例 Recreate」 |
| V6 | pod-template.ts 渲染无条件删 runtimeClassName | 渲染测试「漏配仍保留 gvisor」 |
| V7 | 清单 gitproxy DNS 规则删 kube-dns podSelector | 主清单 NetworkPolicy 断言（DNS peer deepEqual） |
| V8 | 清单 PERIMETER_MODELGW_TOKEN 改明文 value | 「敏感 env 必须 secretKeyRef」 |
| V9 | audit-verify 重复 flag 检测恒假 | CLI 进程测试「重复 flag exit 2」 |
| V10 | modelgw/server.ts 删 `audit.close()` | 「正常停止必须释放审计锁」 |

**V7 发现并修复了断言自身缺陷**：原 DNS 检查用 `JSON.stringify(rule).includes('":53"')` 判定是否为 DNS 规则，该子串在序列化结果中永不出现（端口是数字 `53` 后跟 `}`），检查被静默跳过——变异首轮未变红暴露此问题；已改为按 `ports` 数组判定后重做变异，确认变红。其余 9 组一次变红。

### r1.3 镜像重建与冒烟（OrbStack/Docker 29.8.2，arm64，2026-11-05）

- 重建：`perimeter-control-plane:smoke`，**422 MB**，image id `b3548cd06234`（本地构建无 registry digest，push 后按 deployment.md §2 取）。构建日志含 `pi-env-patch: apply 完成 … state=patched`（4 文件）与构建期核验 `pi-env patch: patched`、kubectl sha256 `OK`。
- 容器内补丁核验（verifyPiEnvPatchInstalled 同口径）：`pi-env patch: patched` exit 0。
- gateway demo（`--read-only --tmpfs /tmp --cap-drop ALL --security-opt no-new-privileges --user 10001:10001`）：/livez 200、/readyz 200；SIGTERM → exit 0（<1s）。
- **同卷停止→重启（两容器同一 volume）**：gateway、modelgw、gitproxy 三入口各测一轮，均 A 就绪→SIGTERM exit 0→B 同卷就绪→SIGTERM exit 0（审计锁与 stateRoot 锁释放后可重启）。本地 docker 需先以 root 初始化卷属主（K8s 由 fsGroup:10001 完成），命令已写进 deployment.md §5。
- production 缺 `PERIMETER_GROUP_SCOPES` → exit 1 fail-closed。
- **真实 fail-closed 事件（非注入）**：gitproxy 冒烟中途一个容器启动即崩溃，同卷新容器启动被拒——`审计日志锁由其他主机/容器持有，拒绝启动；同卷跨容器无法核实其存活，不自动抢占`（崩溃遗留锁不被自动抢占，正是要求的行为；人工处置步骤已写进 runbook §1/§2）。
- 进程级测试（本机宿主）：gateway production 正控（listen/registry Host 语义 200·421·401/SIGTERM exit 0）、负控五类、gitproxy production + 真实网关 registry 轮询存活跨 ≥3 轮 poll、modelgw 同卷重启 + SIGKILL 崩溃锁接管、audit-verify CLI 四态，全在 `tests/deploy-manifests.test.ts`。

### r1.4 评审点逐条回应

- ①三处生产启动路径：repoUrl/internalHosts/runtimeClass 三处接线均有启动期 fail-closed 或保留默认语义（见 r1.1 #2/#3/#6）；`wiring.proxyToken = base.model.token` 维持既有设计（评审确认属模型代理域，git 凭据走 gitGrants/scoped grant 独立域），本轮未动。三入口有真实进程级测试（r1.3）。
- ②RBAC：逐动词对照 KubectlBackend（create/delete=provision/cleanup、get/watch=wait、get/list=reapOrphans、pods/exec create=exec/cp），deepEqual 钉死，未动。
- ③NetworkPolicy：主清单零公网出站 + 空 peer/裸 CIDR 语义断言（V7 还修复了断言缺陷）；egress 示例文件独立命名、可加叠加、TEST-NET 占位。
- ④restricted/只读根/非 root/digest 锁定/kubectl sha256：保持，restricted 断言扩到 initContainers 与容器层字段。
- ⑤测试与负面验证：24 项清单断言 + 6 个进程级测试；10 组负面验证（r1.2）。
- ⑥audit-verify：严格 argv + 四态进程测试。
- ⑦文档三分：deployment.md §8 与本节如实标注；gitproxy registry 轮询在 gitproxy 侧无外部可观测量（拉取失败静默沿用旧快照是既有设计），测试以「真实网关端点 200+RegistrySnapshot 形状 + gitproxy 进程跨多轮 poll 存活」组合证明，边界如实记录。
- 真实集群/CNI/IdP/KMS/镜像扫描仍 **external_blocked**，未伪造实证。

---

## 修复轮 r2（闭合 codex-prod-deploy-round-2；2026-11-05）

- 依据：`docs/reviews/codex-prod-deploy-round-2.md` 两条 P1 + 四条 P2，及协调者裁定（/tmp/pa-briefs/w12-r2.md）。
- 验收实测：`npm run typecheck` exit 0；单跑 `timeout 300 node --test --test-timeout=60000 tests/deploy-manifests.test.ts` **33 pass / 0 fail**（5 连跑稳定）；`npm test` 全量共跑三轮——①改动完成当日环境正常：**1031 pass / 0 fail / 0 skipped**（133s，r1 基线 1022 + 净增 9）；②③在 OrbStack 重启后系统 load 8-12 的环境重跑，各出现 1 个非本轮文件的时序型失败（restart-echo「placed 回显」927s 超时、bounded-runner 短 deadline 进程组 124 断言，两文件 `git diff` 均为空未被本包改动），各自单独复跑即绿（restart-echo 7/7、bounded-runner 该用例 1/1）；改动核心文件（audit/lifecycle/backup-restore/gitproxy/deploy-manifests）三轮全量零失败。

### r2.1 P1：单写者锁重构为内核级原语（放弃 pid/hostname 存活推断）

- **新原语 `src/kernel-lock.ts`**：互斥 = 内核持有、进程死亡自动释放的文件锁。首选实现 node:sqlite（项目既有依赖）：打开 `<目标>.lock.sqlite`，`PRAGMA journal_mode=DELETE`（钉死回滚日志模式）+ `PRAGMA locking_mode=EXCLUSIVE` 后执行一次写事务（`BEGIN EXCLUSIVE` + 建 holder 表 + 写诊断元数据 + `COMMIT`），连接存活期间独占锁不释放；他者任何访问得到 SQLITE_BUSY → `KernelLockError(reason:"held")` 固定类别拒绝启动。持有进程被 SIGKILL/OOM 后内核释放锁，下一实例（同 Pod 容器重启或 Pod 重建）直接可取，无需人工。
- **同进程防御**：进程内 `Set`（按 realpath）拒绝重复打开同一目标。实测 node:sqlite 的 inode 锁对同进程第二连接同样返回 BUSY（fcntl 同进程不互斥的经典认知在 SQLite 层不成立），Set 是双保险并给出更明确的错误。
- **holder 元数据只作诊断**：pid/hostname/nonce/startedAt 写入锁库 holder 表（`SELECT * FROM lock_holder` 可对账），**不参与**可否取锁的判断；「陈旧锁 rename 接管」路径整体删除——锁要么被持有（BUSY）要么可取，评审指出的「rename 对旧锁不是条件操作、并发接管可双写者」窗口不复存在。
- **stillHeld（readyz 探测）**：锁文件被外力删除或路径换成新文件（open 时记录的 inode 与当前 stat 不符）→ false，readyz fail-closed；持有者自身探测用持有连接查询（新只读连接会被同进程 BUSY，实测）。
- **适用范围**：`src/audit/log.ts`（锁文件 `<审计文件>.lock` → `<审计文件>.lock.sqlite`）与 `src/gateway/state-lock.ts`（`gateway.lock` → `gateway.lock.sqlite`；`GatewayLockError` 改为 `KernelLockError` 子类，错误类别与消息不变语义）；**backup/restore 复用判定改为「能否取得该锁」**——`scripts/backup.ts` 取得锁后持有到备份结束（finally 释放），取不到（BUSY）=`gateway_running` 固定拒、锁库损坏=`lock_unparseable` 固定拒；manifest 的 `source.lockFound` 从 `"none"|"stale"` 改为唯一值 `"acquired"`（restore 侧对非当前格式仅提示）。**modelgw 预算账本检查结论：无 pid 锁**（`budget-ledger.ts` 类注释明确「本层不做跨进程锁」，SQLite WAL 单写者由部署面 replicas:1+Recreate 保证），无需处理。
- **入口顺序**：modelgw/gitproxy 入口改为**先校验全部必需配置（need/JSON.parse 提前）后取审计锁**——配置错误不再先造出「锁被持有」的第二现场（负控含「配置错误不得留下审计锁文件」断言）。顺带补齐 modelgw 生产路径缺口：`PERIMETER_MODELGW_LEDGER_FILE` 父目录随显式路径 mkdir（与审计目录同口径）。
- **已知边界（如实记录）**：锁依赖底层文件系统的 POSIX 锁语义——本地盘/块存储（RWO 卷）可靠；NFS 等网络文件系统不保证。存储要求已写入 `docs/operations/deployment.md` §7（storageClass 必须【人工】确认为本地盘/块存储类）。

### r2.2 P2 逐项

| # | 修复 | 落点 |
|---|---|---|
| 3 P2 | **registry 联通改为真实观测**：production 端到端测试预置 `git-grants-registry.json`（网关启动恢复→`/internal/git/registry` 快照含该会话），经真实 gateway 入口 + 真实 gitproxy 入口（production）+ 本地受控 git 上游：①与快照匹配的 grant（`signGrant` 同 masterKey，epoch/aclVersion 取自真实快照）经 gitproxy 得到**授权通过**（200）且上游 `/__seen` 记录到代理转发（组织凭据，非 grant）；②**错误 registry token** 的第二 gitproxy 实例拉不到快照，同一 grant 被拒且审计 deny 摘要=「快照缺失」；③epoch 不匹配 probe grant 的 deny=「epoch 与 registry 快照不一致」（区别于快照缺失，证明轮询真实在位；循环发 probe 等待，代理 spawn 早于网关的首轮 poll 窗口不再误判）。内部 Host（127.0.0.1:port）与外部 allowedHosts（gw.test:port）**不同取值**，内部 Host 打非 /internal/ 路径 421 | `tests/deploy-manifests.test.ts` |
| 4 P2 | **runtimeClass 经真实入口捕获**：production gateway 入口（kubectl 后端，PATH 前置假 kubectl 记录 argv 与 `create -f` 的 manifest）+ 漏配 `PERIMETER_SANDBOX_RUNTIME_CLASS`，走真实 IdP 链路（本地 https mock JWKS + `NODE_EXTRA_CA_CERTS`，入口不提供 http JWKS 放宽）创建会话，捕获**实际提交的 Pod manifest 断言含 `runtimeClassName: gvisor`**。补齐三入口负控：modelgw production 持久账本正控（启动到 /healthz）与缺账本负控、gitproxy production 缺 registry / 非法 pollMs 负控（真实覆盖矩阵见 r2.4） | `tests/deploy-manifests.test.ts`、`src/modelgw/server.ts`（ledger 目录 mkdir） |
| 5 P2 | **restricted 强化**：新增「有效 UID 非 0」断言（Pod/容器层显式 runAsUser 任一为 0 即红）；镜像 digest 与敏感 env 断言集合改为含 initContainers；**顺带发现并修复守卫缺陷**：`parseAllDocuments().map(toJSON)` 忽略 duplicate-key 解析错误（后者静默覆盖前者，负面验证 N4 首次注入正是靠它漏过）——解析处现对 `doc.errors` 显式断言，重复键在测试加载期即红 | `tests/deploy-manifests.test.ts` |
| 6 P2 | **deployment.md 补全**：§5 重写为 r2 实测可复跑命令（含 ⓪补丁核验、①demo 就绪、②同容器 kill -9 重启、③两容器同卷互斥、④SIGTERM、⑤production fail-closed）；§5.1/§5.2 给 modelgw/gitproxy 各自完整 docker run（JSON 配置/健康检查/停止/同卷重启，脱敏占位显式）；新增锁语义与**存储要求**（NFS 边界）说明 | `docs/operations/deployment.md`、runbook §1/§2/§4 |

### r2.3 进程级锁测试（全部能失败）与容器冒烟

- 进程级（`tests/deploy-manifests.test.ts`，用 `tests/fixtures/hold-kernel-lock.ts` 持锁子进程）：①两子进程并发取同一锁恒**至多一个**持有（5 轮；两个都 BUSY 亦是安全方向，存活由下两条独立保证）+ 输家非零退出；②持有者 SIGKILL 后另一进程立即可取；③同进程重复打开被拒；④正常 close 后可再取（存活链：A 持锁→B 被拒→A 正常停止→C 立即可取）；⑤backup 在网关运行时被拒（`gateway_running`）、停机后成功且 manifest 记录 `lockFound:"acquired"`、结束后可立即再取。既有锁相关测试按新语义更新（逐条说明见 r2.5）。
- 容器冒烟（OrbStack/Docker 29.8.2，arm64，r2 实测；镜像 **422 MB**，image id `sha256:1b33b82e8c34`）：容器内 `verifyPiEnvPatchInstalled()` → `patched` exit 0；gateway demo（restricted 等价约束）livez/readyz 200；**同容器 `kill -9` 主进程 → `docker start`（hostname 与 PID 1 均不变）→ 自动恢复 readyz=200**（锁文件与 -journal 残留在卷上，内核已释放）；**两容器同卷同时启动恰一个就绪**（失败方 exit 1，类别 `stateRoot 独占锁由其他活实例持有（内核级独占锁，持有进程死亡即自动释放，无需人工解锁）`），就绪者停止后失败方同卷立即就绪；SIGTERM → exit 0；production 缺 `PERIMETER_GROUP_SCOPES` → exit 1；modelgw/gitproxy demo → healthz 200（`PERIMETER_MODE=dev` 被入口拒绝 exit 1、modelgw 缺 egress allowlist 构造期拒绝，均为顺带验证的 fail-closed）。

### r2.4 入口级覆盖矩阵（真实进程；「入口接线」列指 spawn 的 server.ts 入口）

| 场景 | 入口 | 结果断言 |
|---|---|---|
| production 全配置正控（kubectl 后端，漏配 runtimeClass） | gateway | listen/readyz/registry Host 语义 200·421·401；假 kubectl 记录的 manifest 含 gvisor |
| production 端到端（gitGrants+gitproxy+上游） | gateway + gitproxy ×2 | 快照匹配 grant 授权通过且上游收到转发；坏 registry token=「快照缺失」deny；probe epoch=「epoch 不一致」 |
| EXEC_BACKEND 非法 / docker / gitGrants 残缺 / repoUrl 组合不满足（5 类） | gateway | 非零退出 + 固定类别消息 |
| production 持久账本正控 | modelgw | /healthz 200 → SIGTERM 0 |
| production 缺账本 | modelgw | 非零退出；**不留审计锁文件**（先校验后取锁） |
| production 缺 registry / 非法 pollMs（2 类） | gitproxy | 非零退出 + 固定类别消息 |
| demo 同卷停止→重启 / SIGKILL 崩溃重启 | modelgw | 重启成功（内核释放锁），无需人工 |
| production 轮询存活跨多轮 poll + 同卷重启 | gitproxy | 存活 ≥3 轮；重启即就绪 |
| 内核锁并发/SIGKILL/存活链/backup 互斥（4 条） | hold-kernel-lock fixture + gateway | 至多一个持有；崩溃可取；停止可再取；backup 运行拒/停机成 |

### r2.5 既有测试按新语义更新（逐条）

| 测试 | 旧断言（pid 语义） | 新断言（内核锁语义） |
|---|---|---|
| `tests/audit.test.ts`「同一文件不允许两个写入者」 | `/已被 pid \d+ 持有/` | `/由其他活实例持有|重复打开/`（BUSY 或进程内 Set） |
| `tests/audit.test.ts`「持有者进程已死时可接管锁」 | 预写本机死 pid JSON 锁 → rename 接管 | 删除（概念不存在）；替换为「持有者被 SIGKILL 后锁由内核释放，重启无需人工」（真实子进程 kill -9）与「旧格式 JSON 锁文件不是有效锁库固定拒」（升级边界） |
| `tests/audit.test.ts`「他机/容器遗留锁不自动抢占」 | hostname 不同 → 拒绝 | 删除：内核锁语义下「他机」与「本机活实例」同为 BUSY，「他机锁」概念不存在；活实例拒绝由上一条覆盖 |
| `tests/lifecycle.test.ts` S3a-a | 锁文件 JSON 内容逐字段断言；close 后 `existsSync==false`（删锁文件） | 持锁证明=「第二实例 GatewayLockError」；close 后=「新实例可立即取锁」（锁文件保留复用） |
| `tests/lifecycle.test.ts` S3a-b | 陈旧锁（本机死 pid）rename 接管 + quarantine 文件断言；他机锁拒绝 | 崩溃残留（子进程 kill -9）→ 同 stateRoot 直接启动成功；损坏锁文件（非锁库）固定拒。他机锁场景删除（同上） |
| `tests/lifecycle.test.ts` S3a-cd/d/e | 「关闭后锁文件必须被清理」（existsSync false） | 「关闭后锁可再取」（锁文件保留不删；e 场景由新实例取锁证明） |
| `tests/deploy-manifests.test.ts` modelgw 同卷 | SIGKILL 后「本机死 pid 陈旧锁接管」；close 后 `.lock` 不存在 | SIGKILL 后 `.lock.sqlite` 残留但重启直接成功；正常停止释放由同卷重启证明 |
| `tests/deploy-manifests.test.ts` gitproxy registry | close 后 `existsSync(.lock)==false` | close 后同卷重启第二个实例立即就绪 |
| `tests/backup-restore.test.ts`「活锁存在时备份拒绝」 | 不变（新实现下 acquireGatewayLock 持锁 → runBackup 取锁失败 → `gateway_running`） | 断言原样保留并复验通过 |

### r2.6 负面验证（7 组，全程手工改坏/手工复原，未用 git checkout/restore/stash）

| # | 改坏 | 变红 |
|---|---|---|
| N1 | `kernel-lock.ts` 删 `PRAGMA locking_mode = EXCLUSIVE`（锁只在写事务期间持有，空闲连接不持锁） | 「backup 互斥」（跨进程网关运行时备份不再被拒）；`tests/backup-restore.test.ts`「活锁存在时备份拒绝」同进程仍绿（靠进程内 Set）——恰好证明跨进程互斥靠内核锁 |
| N2 | `modelgw/server.ts` 把 token/upstreams/ledger 的校验挪回 `AuditLog.open` 之后 | 负控「配置错误不得留下审计锁文件（fail-closed 不占锁）」 |
| N3 | `gateway/server.ts` runtimeClass `\|\| undefined` → `\|\| null` | 旗舰测试「实际提交的 Pod manifest 含 runtimeClassName: gvisor」（经真实入口，非渲染器单测） |
| N4 | 清单 gateway 容器 securityContext 加 `runAsUser: 0` | 「有效 UID 不得为 0」（首注为重复键被旧解析静默覆盖暴露守卫缺陷，加固后原位改坏复验变红） |
| N5 | 清单 gitproxy 注入 initContainer（浮动 tag 镜像 + 明文 BOOTSTRAP_TOKEN） | 「镜像必须 digest 引用（含 initContainers）」+「凭据 env 必须 secretKeyRef（含 initContainers）」双红 |
| N6 | `gitproxy/server.ts` 删 epoch 比对分支 | 旗舰测试 probe 等待「epoch 与 registry 快照不一致」超时（deny 类别漂移，无法证明快照驱动的授权差异） |
| N7 | `scripts/backup.ts` 删内核锁取得/释放 | 「backup 互斥」（运行时备份被放行）+ `tests/backup-restore.test.ts`「活锁存在时备份拒绝」双红 |

每组改坏后单跑对应测试确认变红，再手工复原复跑确认绿。复原后 `git diff` 仅含本轮交付改动。**N6 复原曾出错并被抓住**：复原脚本锚定 `const registered = …` 时命中了 `#checkGrantAgainstSnapshot` 与 `#revalidateBeforeFetch` 两处，把多行 epoch 块误插到后者（类型不匹配 typecheck 即红）——已移除误插（该函数原有单行 epoch 重验保留），typecheck 复绿后重跑 `tests/gitproxy.test.ts` 33/33 与 `tests/deploy-manifests.test.ts` 33/33 确认。

### r2.7 边界与未解决风险

- **external_blocked（不变）**：真实集群（CNI NetworkPolicy 语义、DNAT 后策略判定）、真实 IdP/KMS/WORM、镜像 SBOM/扫描、真实沙箱镜像的 kubectl 全链路。K8s 集群上的锁行为依赖卷存储的 POSIX 锁语义——本地盘/块存储可靠，**NFS 不保证**（deployment.md §7 存储要求，storageClass 选择【人工】）。
- 并发取锁在 macOS 开发机上偶发「两进程同时 BUSY（0 成功）」的 SQLite 瞬时形态：这是 fail-closed 方向的环境怪癖，互斥语义（至多一个持有）不受影响；进程级断言按语义写成「至多一个」，存活链由 SIGKILL/停止后可取两条独立覆盖。~~生产（K8s 本地盘/块存储卷）无此形态~~（r3 撤回：无集群实证，生产表现标未知/external_blocked，见 r3 节）。
- 锁文件（`*.lock.sqlite`）在 release 后保留不删（文件存在≠锁被持有）；升级部署会遗留旧版 JSON `*.lock`/`gateway.lock` 文件，新实现按 corrupt 固定拒——runbook §1 写明人工核对后删除步骤。
- gitproxy 对 registry 拉取失败仍静默沿用旧快照（超龄 fail-closed，既有设计未动）；「轮询是否成功」的运行期可观测性依赖授权行为差异（旗舰测试的观测方式），进程日志仍不打印每次轮询结果。

---

## 修复轮 r3（闭合 codex-prod-deploy-round-3 五条；2026-11-05）

- 依据：`docs/reviews/codex-prod-deploy-round-3.md` + 协调者裁定（/tmp/pa-briefs/w12-r3.md）。
- 验收实测：`npm run typecheck` exit 0；单跑 `timeout 300 node --test --test-timeout=60000 tests/deploy-manifests.test.ts` **35 pass / 0 fail**（r2 基线 33 + 净增 2，另扩展 2 个既有测试）；`tests/audit.test.ts` **26 pass / 0 fail**（+2 失锁检测）；`tests/gitproxy.test.ts` 33、`tests/enterprise-s1.test.ts` 31、`tests/docker-backend.test.ts` 35 各自单跑全绿；镜像重建（`sha256:8fdaefa8cbae…`，**422 MB**）后 `scripts/container-smoke.sh` **两连跑 exit 0**。全量 `npm test` 见文末「全量口径」。

### r3.1 逐条修复

| # | 修复 | 落点 |
|---|---|---|
| 1 P1 | **审计失锁检测接入写入与健康判定**：`AuditLog` 新增 `#checkLockHeld()`——在每次 `append` 前、`healthy` getter、`checkWritable` 中调用 `stillHeld()`（stat inode 比对，append 每 1000 次一次量级、readyz 限频，开销可接受）；失锁即**粘滞**置 `#healthy=false` 并拒绝后续写入（新固定类别 `AuditLockLostError`，唯一恢复=重启进程）。依赖审计的操作随之 fail-closed：gateway `readyz` 经既有 `checkWritable` 调用翻红（`#computeReady` 未改）、工具门经既有 `auditHealthy: () => audit.healthy` 拒新调用；**modelgw/gitproxy 的 `/healthz` 补上审计健康检查**（原恒 200）：`this.#cfg.audit?.healthy` 为假 → 503（K8s 摘流），无响应体细节。log.ts 文件末尾注释重写为真实行为（含旧锁文件升级口径）。进程级测试：①A 持锁 → 删 A 的 `.lock.sqlite` → B（真实子进程；同进程重开被 heldTargets Set 拒是另一层防御，故 B 必须跨进程）取新锁写入 → A 的 append 抛 `AuditLockLostError`、healthy=false、再试仍拒 → 链不分叉（seq 1=A、seq 2=B，verify 通过）；②锁文件被 rename 替换（新 inode）同样粘滞翻红。容器级实测见冒烟⑦：删 modelgw 锁文件 → healthz 503 | `src/audit/log.ts`、`src/modelgw/server.ts`、`src/gitproxy/server.ts`、`tests/audit.test.ts` |
| 2 P2 | **旧锁文件**：`backup.ts` 排除条件扩为两代——`*.lock`（旧版 `gateway.lock`、旧审计 `<日志>.lock`）与 `*.lock.sqlite`/`*.lock.sqlite-journal`（新版锁库），**不自动删除任何锁文件**；恢复器既有「拒含 gateway.lock 条目」不变，两侧一致后备份必可恢复。测试用**真实旧文件名**：stateRoot 放 `gateway.lock` + 旧审计锁残留、审计文件旁放 `<日志>.lock` → 新版网关启动成功（旧文件不阻塞）→ 停机 backup 成功（manifest 无锁文件、磁盘上旧文件仍在）→ restore 成功。runbook §1/§2/§4 与本文改用准确表述：旧锁对新版无效（新版不读取），升级前提=旧实例已全部停机，确认后可人工删除 | `scripts/backup.ts`、`tests/deploy-manifests.test.ts`、runbook |
| 3 P2 | **冒烟可复跑脚本** `scripts/container-smoke.sh`（bash，`set -euo pipefail`，参数化镜像名，`SEC_ARGS`/`GW_ENV` 变量复用全部 run 参数，敏感值 `REPLACE-*` 测试占位）：覆盖三入口的补丁核验、就绪、SIGTERM 退出码、同卷 stop→start 健康检查、production 负控（在卷清理前运行，卷属主已在位——修复 r2 文档里「删卷后重挂同名卷未初始化属主」的顺序缺陷）。**实际运行两连跑均 exit 0**，输出实录见 §5 表与 r3.3。deployment.md §5 重写为引用脚本+实测输出表，删除全部不可执行的伪命令（`<同上 run 参数>`、注释式「同 §5.1」）。**（r4 勘误：r3 时点脚本内的 production 负控仅 gateway 一例，「覆盖三入口…production 负控」超出当时证据——modelgw/gitproxy 的 production 负控是 r4 才补进脚本的，见 r4.1；进程级负控在 r2 起即已存在）** | `scripts/container-smoke.sh`（新）、`docs/operations/deployment.md` §5 |
| 4 P2 | **并发存活与互斥分开表述**：撤回 r2「生产（K8s 本地盘/块存储卷）无此形态」——无集群实证、无代码级排除，生产表现标 **未知/external_blocked**（deployment.md §6、progress 同步）。测试补「两方同时竞争（含两方都失败）后再次启动必成功」：并发测试每轮清场后 spawn C 断言 HELD（覆盖崩溃残留热 journal 场景）；冒烟⑥两容器**真同时**后台并发 `docker run -d`，断言恰一个就绪；若都失败则**按序** `docker start`（有界 3 轮）直到恰一个就绪——按序重启是恢复手段不是掩盖：每一轮都断言「至多一个就绪」，互斥不被削弱，且未给产品代码加任何重试。**（r4 勘误：并发竞争不保证冒烟当轮必然出现「两方都失败」分支——「至多一个就绪」断言每轮都验，「都失败后按序重启」只是脚本内的恢复路径；此处原「进程级证据见 r2.3 测试⑤」的说法已撤回，准确证据边界见 r4.4）** | `tests/deploy-manifests.test.ts`、`scripts/container-smoke.sh`、`docs/operations/deployment.md` |
| 5 P2 | **容器崩溃证据链重做**：r2 用容器内 `kill -9 1`——无效证据（同一 PID namespace 内其他进程无法对未注册 handler 的 namespace init 递送 SIGKILL，pid_namespaces(7)），不能证明进程真的死过。r3 改为**容器外** `docker kill --signal=KILL`，并核对五项证据：`State.Status=exited`、`ExitCode=137`、`docker start` 后 `StartedAt` 已变化、hostname 不变、`/proc/1/comm=node`（主进程 PID=1），之后 readyz=200。全部固化进冒烟②，实测输出留存。**restore 表述勘误**：restore 只接受「新的空目录」并逐文件校验，**未执行取锁判定**（runbook §2 已写明）；r2.1 中「backup/restore 复用判定」的笼统说法仅 backup 成立 | `scripts/container-smoke.sh`、`docs/operations/deployment.md` §5、runbook |

### r3.2 负面验证（5 组，全程手工改坏/手工复原，未用 git checkout/restore/stash；复原后 cmp 逐字节一致）

| # | 改坏 | 变红 |
|---|---|---|
| V1 | `log.ts` append 前失锁检查改为恒假（`if (false) throw …`） | `tests/audit.test.ts` 两条失锁检测（append 不再被拒、healthy 不翻红）——评审明示要求的负面验证 |
| V2 | `backup.ts` 去掉 `*.lock` 旧锁名排除 | 旧锁文件测试「锁文件不得进备份」（manifest 出现 `state/gateway.lock`、`state/gateway.jsonl.lock`；照此运行 restore 也会以 unsafe_path 拒绝） |
| V3 | `modelgw/server.ts` healthz 恒 200 | 「healthz 反映审计健康」断言（删锁文件后仍 200） |
| V4 | `kernel-lock.ts` 模拟「热 journal 残留误判阻塞重启」（journal 存在即拒） | 「内核锁并发（竞争后再次启动必成功）」与「modelgw SIGKILL 崩溃后重启」双红——存活断言确实能抓「重启被锁文件状态阻塞」 |
| V5 | 冒烟脚本把容器外 `docker kill --signal=KILL` 换成优雅 `docker stop`（非崩溃冒充崩溃） | 脚本 `SMOKE-FAIL: kill -9 后 ExitCode=0（应为 137）`，退出码 1——崩溃证据链的五项核对确实能甄别真崩溃与优雅停止 |

### r3.3 冒烟脚本输出实录（脱敏；两连跑均 exit 0，第二轮全文）

```
=== ⓪ 镜像内 pi-env 补丁核验（verifyPiEnvPatchInstalled 同口径）
patch=patched
=== ① 卷属主初始化 + gateway demo 启动到就绪
livez=200 readyz=200
=== ② 崩溃证据链：容器外 docker kill --signal=KILL → exited/137 → start 同一容器 → 自动恢复
status=exited exit=137 startedAt_changed=yes hostname=e3e9691c064a pid1=node readyz=200
=== ③④ SIGTERM 有界退出（exit 0）→ 同卷 docker start 再次就绪
sigterm_exit=0 restart_readyz=200
=== ⑤ production 负控（缺必要配置 → fail-closed；在卷清理前运行，卷属主已在位）
exit=1 error=Error: production 缺少 PERIMETER_GROUP_SCOPES
=== ⑥ 并发存活：两容器真同时启动（后台并发）→ 恰一个就绪；都失败则按序 start 直到恰一个就绪
ready=1 /w12-smoke-gw exited (exit 1); /w12-smoke-gwB running (exit 0);
由其他活实例持有（内核级独占锁，持有进程死亡即自动释放，无需人工解锁），拒绝启动
=== ⑦ modelgw：就绪、healthz 反映审计健康（删锁文件 → 503）、SIGTERM exit 0、同卷 start → 200
healthz=200
lock_removed_healthz=503
sigterm_exit=0 restart_healthz=200
=== ⑧ gitproxy：就绪、SIGTERM exit 0、同卷 start → 200
healthz=200
sigterm_exit=0 restart_healthz=200
=== SMOKE-PASS 全部通过（镜像：perimeter-control-plane:smoke）
```

### r3.4 顺带修复（测试基建）

- `tests/fixtures/hold-kernel-lock.ts`：SIGTERM handler 原在 `console.log("HELD")` **之后**注册，而 pipe 写入可能同步刷出——父进程看到 HELD 立即发 SIGTERM 会命中「handler 未注册」窗口，子进程默认死亡（exit code null，实测稳定复现）。改为先注册 handler（幂等、锁可空）再取锁打印。该修复不改任何安全语义，只消除测试自身的信号竞态。

### r3.5 边界与未解决风险

- **并发存活的集群表现 = external_blocked**：本地实测「恰一个就绪」与「都失败后按序重启得到恰一个就绪」（r4 勘误：「都失败」分支在 r3 的冒烟中并未必然出现——当轮观测到的是恰一个就绪；该分支同样未被进程级测试单独证明——其每轮只断言至多一个持有、清场后 C 必须成功，本次是否出现零赢家未知；W12-r5 再勘误）；真实集群（CNI/调度/存储）下两方瞬时 BUSY 的概率与 K8s CrashLoop 重启的自愈表现未验证，不加自动重试掩盖。
- 锁依赖 POSIX 锁语义（NFS 不保证）不变；modelgw/gitproxy `/healthz` 同时是 readiness 与 liveness 探针路径——审计失锁后 503 会让 K8s 重启容器：重启实例会重新取锁（若锁文件完好，旧进程已死内核已释放，正常接管；若锁文件被外力替换且有新持有者，BUSY 拒绝启动 = fail-closed CrashLoop），该行为已在记录中说明。
- 全量 `npm test` 口径：改动当日首跑出现 4 个**非本轮文件**的时序型失败（docker-backend「network=none」30s docker 超时、enterprise-s1 F3-1「session.ready」、gateway「畸形命令」、gitproxy「R76/R2 pollMs」——当时本机刚并行跑完镜像冒烟+全量，负载极高），四个文件逐一单独复跑全部全绿（35/33/31/26 pass 0 fail），与 r2 记录的环境模式一致；**安静期单独重跑 `npm test`：1035 pass / 0 fail / 0 skipped（134s，r2 基线 1031 + 净增 4）**。

---

## 修复轮 r4（闭合 codex-prod-deploy-round-4 三条；2026-11-05）

- 依据：`docs/reviews/codex-prod-deploy-round-4.md` + 协调者裁定（/tmp/pa-briefs/w12-r4.md）。
- 验收实测：`npm run typecheck` exit 0；单跑 `timeout 300 node --test --test-timeout=60000 tests/audit.test.ts` **27 pass / 0 fail**（r3 基线 26 + 净增 1 粘滞回归）；`npm test` 全量两连跑 **1036 pass / 0 fail / 0 skipped**（1035 + 1）；镜像重建（`sha256:3dfa9c93699e…`，**422 MB** / 421,884,482 B）后 `scripts/container-smoke.sh` **exit 0**（实录见 r4.3）。

### r4.1 逐条修复

| # | 修复 | 落点 |
|---|---|---|
| 1 P1 | **失锁粘滞不可恢复**：`AuditLog` 新增 `#lockLost` 粘滞位——`#checkLockHeld()` 一旦观测到失锁即永久置位，此后**不再复查 `stillHeld()`**：`append`/`checkWritable` 恒抛 `AuditLockLostError`、`healthy` 恒 false。修复 round-3 的复活洞：r3 实现只把 `#healthy` 置假但不阻止写入判断，原锁文件（同 inode 同 nonce）被放回原路径后 `stillHeld` 重新为 true，旧实例会按内存里的旧链头再写出一条 seq——即便新持有者已退出，链也分叉。`AuditLockLostError` 消息与 log.ts 末尾注释同步改为「粘滞不可恢复」口径，并顺手澄清旧 `.lock` 注释（旧版锁文件新版**不读取**、不阻塞启动；只有非 SQLite 内容放到 `*.lock.sqlite` 新锁路径上才按 corrupt 拒绝——原注释把两件事写在一起）。回归测试按报告场景：A 写 seq1 → rename 走 A 的锁文件 → 触发检测 → B 子进程在原路径取新锁续写 seq2 并关闭 → 把 A 原锁文件 rename 回原路径 → A.append 仍抛、checkWritable 仍抛、healthy=false → verify 通过（lastSeq=2，链不分叉） | `src/audit/log.ts`、`tests/audit.test.ts` |
| 2 P2 | **冒烟失败传播**：`scripts/container-smoke.sh` 中全部 `echo "…$(wait_http …)"`（gateway 就绪/崩溃后/重启、modelgw 就绪/重启、gitproxy 就绪/重启共 7 处）改为**先独立赋值（`set -e` 即退出）再 echo**；逐一核查其余命令替换——仅剩带 `\|\| true` 的诊断输出（gateway 负控 grep、⑥ BUSY 日志 grep、ready_count 轮询）与赋值形式（`neg_out=$(…)`、`patch_kind=$(…)`），失败均能正确传播或明确不可失败。顺带修正 ⑥ 的 BUSY 日志诊断：原固定 grep 输家假定为 gwB（赢家可能是任一容器），改为对两容器都 grep。脚本头注释写明该约定 | `scripts/container-smoke.sh` |
| 3 P2 | **三入口 production 负控进脚本**：新增 ⑦p（modelgw production 缺 `PERIMETER_MODELGW_LEDGER_FILE`）与 ⑧p（gitproxy production 缺 `PERIMETER_GITPROXY_REGISTRY_URL`）两个容器负控，在对应卷清理前运行；负控审计路径独立于服务实例（`neg-mgw.jsonl`/`neg-gpx.jsonl`，且入口「先校验后取锁」——配置错误发生在 `AuditLog.open` 之前，根本不取锁），断言 exit=1 **且** grep 命中固定配置类别文本（命中即证明不是权限/活锁类别遮蔽）。至此脚本对三入口的 production 负控覆盖补齐（r3 时点仅 gateway 一例，r3 节已原地勘误） | `scripts/container-smoke.sh`、`docs/operations/deployment.md` §5 |

### r4.2 负面验证（2 组，全程手工改坏/手工复原，未用 git checkout/restore/stash；复原后 cmp 逐字节一致）

| # | 改坏 | 变红 |
|---|---|---|
| V1 | `log.ts` 的 `#checkLockHeld()` 改回「每次重新调 `stillHeld()`」（去掉 `#lockLost` 短路，即 r3 行为） | 新增回归测试「失锁粘滞不可恢复…」红（`✖ … pass 0 / fail 1`）：原锁文件 rename 回路径后 A 复活写出分叉 seq，`assert.throws` 不再抛——证明粘滞位确是阻止复活的唯一机制 |
| V2 | 脚本最后一次 gitproxy 重启健康检查端口改 9999（必失败） | 脚本 `SMOKE-FAIL: w12-smoke-gpx /healthz 未就绪（最后状态码：无）`，**exit 1 且全文 0 次出现 SMOKE-PASS**——改坏前该失败会被 `echo "sigterm_exit=… $(wait_http …)"` 吞掉继续跑到 SMOKE-PASS（round-4 评审指出的路径） |

### r4.3 冒烟实录（镜像重建后实跑；exit 0）

```
=== ⓪ 镜像内 pi-env 补丁核验（verifyPiEnvPatchInstalled 同口径）
patch=patched
=== ① 卷属主初始化 + gateway demo 启动到就绪
livez=200 readyz=200
=== ② 崩溃证据链：容器外 docker kill --signal=KILL → exited/137 → start 同一容器 → 自动恢复
status=exited exit=137 startedAt_changed=yes hostname=a7f812f4ee4e pid1=node readyz=200
=== ③④ SIGTERM 有界退出（exit 0）→ 同卷 docker start 再次就绪
sigterm_exit=0 restart_readyz=200
=== ⑤ production 负控（缺必要配置 → fail-closed；在卷清理前运行，卷属主已在位）
exit=1 error=Error: production 缺少 PERIMETER_GROUP_SCOPES
=== ⑥ 并发存活：两容器真同时启动（后台并发）→ 恰一个就绪；都失败则按序 start 直到恰一个就绪
ready=1 /w12-smoke-gw running (exit 0); /w12-smoke-gwB exited (exit 1);
由其他活实例持有（内核级独占锁，持有进程死亡即自动释放，无需人工解锁），拒绝启动
=== ⑦ modelgw：就绪、healthz 反映审计健康（删锁文件 → 503）、SIGTERM exit 0、同卷 start → 200
healthz=200
lock_removed_healthz=503
sigterm_exit=0 restart_healthz=200
=== ⑦p modelgw production 负控：缺持久账本 → fail-closed（配置错误不得被权限/活锁错误遮蔽：审计路径独立于服务实例）
modelgw_neg_exit=1 error=缺少环境变量 PERIMETER_MODELGW_LEDGER_FILE
=== ⑧ gitproxy：就绪、SIGTERM exit 0、同卷 start → 200
healthz=200
sigterm_exit=0 restart_healthz=200
=== ⑧p gitproxy production 负控：缺 registry → fail-closed（配置错误不得被权限/活锁错误遮蔽：审计路径独立于服务实例）
gitproxy_neg_exit=1 error=缺少环境变量 PERIMETER_GITPROXY_REGISTRY_URL
=== SMOKE-PASS 全部通过（镜像：perimeter-control-plane:smoke）
```

### r4.4 表述勘误与边界

- **r3 节两处超出证据的表述已原地勘误**（见 r3.1 表第 3/4 行与 r3.5 首条的「r4 勘误」标注）：①脚本覆盖三入口 production 负控是 r4 起的事实；②冒烟并发五轮只保证「至多一个就绪」断言每轮成立，「两方都失败」分支不保证当轮出现，进程级测试（deploy-manifests 内核锁并发测试）每轮只断言至多一个持有、清场后 C 必须成功，**未单独证明「零赢家后恢复」分支**，本次是否出现该分支未知（W12-r5 再勘误；此前 r3.1 对 r2.3 测试⑤的引用有误，该项实为 backup 互斥测试）。
- 粘滞语义对 K8s 的影响不变：失锁 → readyz/healthz 翻红 → 重启；重启实例要么正常取锁接管（内核已释放），要么 BUSY 拒启（fail-closed CrashLoop）。粘滞位只作用于**进程内**：重启即新进程新状态，不存在跨进程复活。
- 全量 `npm test` 口径：本轮**最后两连跑**均 1036 pass / 0 fail / 0 skipped（grep 复核全文 0 个失败标记）。更早一次全量 tail 中出现过断言详情文本（当时未留档完整摘要，成败不明），不作为验收依据；以可复核的两连跑为准。

## 修复轮 r5（闭合 codex-prod-deploy-round-5 两条文档口径；2026-11-06，协调者直接修正）

- P2-1：runbook §1 删除「旧实例仍占内核锁、新版自然拒绝启动」的错误保证，改为新旧锁协议互不互斥、须在进程/容器/Pod 层确认旧实例全停。
- P2-2：deployment.md ⑥、本文 r3.5/r4.4、progress 将「两方都失败」分支统一收窄为未单独证明、是否出现未知；更正 r2.3 测试⑤的错误交叉引用。
- 仅文档改动，产品代码与测试未动。
