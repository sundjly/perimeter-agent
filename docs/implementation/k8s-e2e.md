# W13：本机 K8s（OrbStack）集群级端到端实测（k8s-e2e）

> **W15（2026-11-06，K8s 备份→恢复演练 k8s-backup-drill）已更新本文口径**：新增 `scripts/k8s-local-e2e.sh drill`
> 子命令（§11），闭合 W14-r1 遗留缺口“新审计入口未在集群重跑”——本轮以 W14-r1 新镜像完整重跑
> `up && test && drill`（test 32 PASS / 0 FAIL / 4 SKIP 与 r3 基线一致；drill 11 PASS / 0 FAIL），
> `node scripts/audit-verify.ts` 在网关 Pod 内 exit 0（test/8）。备份→恢复全链路实证：停网关 →
> 备份 Job（固定类别负控 gateway_running 在案）→ 恢复 Job 到新建空 PVC（负控 target_not_empty 在案）→
> 切换 claimName → durable 会话恢复 + 工作区 sha256 对照 + 审计链以备份时点锚点校验、lastSeq 续写。
> 证据归档 `docs/k8s-e2e/evidence/20261106-180204-01581/`（旧归档 20261106-160556-22315 已替换删除）。
> 生产存储介质/生产集群演练仍 external_blocked（§11.4）。

> **W13-r3（2026-11-06，闭合 docs/reviews/codex-k8s-e2e-round-3 五条）已更新本文口径**：
> down 的 context 三方校验前置到任何变更之前（§10.1）；初始 state 写 stage=init、全部 stage
> 读取容错（§10.2，并更正 §9.1 中与当时文件不符的记录）；secrets/ 与 render/（含 IdP 私钥）
> 在一切 down 出口经同一收尾清除（§10.3）；driver 每个 HTTP 请求有界超时 + 统一期限前置
> （§10.4，新增 test/0c 认证挂起负控）；归档 transcript 加 .gitignore 精确例外（§10.5）。
> 最终验收实跑：**32 PASS / 0 FAIL / 4 SKIP**（metadata 不可归因，既定口径），
> 证据归档 `docs/k8s-e2e/evidence/20261106-160556-22315/`（旧归档目录已按验收要求替换删除；
> 下文 r1/r2 横幅及 §8/§9 中的旧归档路径均为已删除的历史路径，不再存在）。

> **W13-r2（2026-11-06，闭合 docs/reviews/codex-k8s-e2e-round-2 七条）已更新本文口径**：
> 状态生命周期（state 先落盘/逐阶段追加/部分完成可清理，§9.1）；日志脱敏先全文后截尾 +
> 已知代理凭据显式替换（§9.2）；down 收尾删 secrets/render/E2E_ROOT、PV 查询失败记 unknown（§9.3）；
> 证据采集即脱敏 + 必需文件缺失即归档失败 + 保护写探针留存 stderr 并断言 EROFS（§9.4）；
> netpol 逐目标四步归因（§9.5）；外部预建 Pod + repoUrl fail-closed、clone 审计只基于已验证结果（§9.6）；
> driver 认证/CSRF/连接/超时统一错误收尾并脱敏落盘（§9.7）。最终验收实跑：**31 PASS / 0 FAIL / 4 SKIP**（metadata 不可归因，既定口径），
> 证据归档 `docs/k8s-e2e/evidence/20261106-151546-15827/`（旧归档目录已按 r2 要求删除替换；
> r3 起该目录再次被新归档替换删除，现行归档见顶部横幅）。
> r0/r1 正文保留作历史记录，与 r2 冲突处以本横幅与 §9 为准。

> **W13-r1（2026-11-06，闭合 docs/reviews/codex-k8s-e2e-round-1 六条）已更新本文口径**：
> clone 会话保护改为受信任 init 阶段 clone（r0 的"clonePending 整组让位"被**推翻并删除**，见 §8.1）；
> runtimeClass 回退改为显式开关放行（r0"模板去字段回退"被取代，见 §3.1/§8.4）；
> netpol 结论改为可归因矩阵（对照源 + 可控监听端 + 策略变异），metadata 类如实 UNKNOWN（§8.3）；
> 演练 namespace/registry 每次唯一且带 owner 标签（§8.2）；证据归档到 `docs/k8s-e2e/evidence/<runid>/`（§8.6）。
> r0 正文保留作历史记录，与 r1 冲突处以本横幅与 §8 为准。

- 日期：2026-11-06；仓库基线：main @ 4de037c（W12）。交付脚本：`scripts/k8s-local-e2e.sh`（up / test / down；所有 kubectl 操作显式 `--context orbstack`，脚本开头硬校验 context，拒绝其他 context）。
- 结论先行：**生产清单（deploy/control-plane.yaml + sandbox.yaml + networkpolicy.yaml + policy-configmap.yaml，安全语义零改动）在本机 OrbStack K8s（v1.36.5 单节点）上完整跑通** —— production 网关（JWT/JWKS/CSRF/Host/Origin）→ kubectl 后端创建沙箱 Pod → 容器内 git clone（经 gitproxy，真实上游）→ 会话内模型调用（经 modelgw，上游为集群内 mock 模型）→ bash 工具在沙箱 Pod 内执行（输出 hostname == Pod 名）→ 审计落盘 PVC 且网关 Pod 内 `npm run audit:verify` exit 0。最终一轮 `up && test`：**19 项断言全部 PASS、0 FAIL、0 SKIP，脚本 exit 0**；`down` 清理全部 namespace 级资源（PV 回收、无残留）。

## 1. 环境（实测值）

| 项 | 值 | 来源 |
|---|---|---|
| 集群 | OrbStack 单节点，v1.36.5+orb1，kubelet 7.2.12-orbstack，runtime docker 29.8.2（arm64） | `kubectl get node -o wide` |
| RuntimeClass | 注册了 crun/lunatic/spin 等（无 gvisor）；**crun handler 实际不被节点运行时支持**（见 §4 发现1） | canary 实测 |
| StorageClass | `local-path`（默认，WaitForFirstConsumer） | `kubectl get sc` |
| NetworkPolicy | **执行**（deny-all 后同 ns 跨 Pod 双向阻断）——但生效有沉降延迟（见 §4 发现5） | deny-all 矩阵实测 |
| 集群内 DNS | coredns（k8s-app: kube-dns）对 `cluster.local` 返回 NXDOMAIN（外部域名可解析）——控制面互访改用字面 Service ClusterIP（本地偏差 §3.2） | pod 内 nslookup 实测 |
| kube-apiserver | pod 内可达（Service ClusterIP 与节点端点 26443 均可达，返回 401 未授权=连通） | probe 实测 |
| 镜像分发 | 宿主起 `registry:2`（127.0.0.1:5000），镜像以 `@sha256:<真实digest>` 引用，kubelet 可拉取；OrbStack 共享宿主 docker 镜像 | `regpull` pod 实测 |
| kubelet subPath | 对缺失的**文件型** subPath 自动创建的是**目录**而非文件 | probe pod 实测（`/workspace/.env` 为 drwxrwsrwx） |

## 2. 步骤（`up`，全部可复跑）

1. `registry:2` 起本地 registry（复用已有健康实例）→ 构建并推送 `perimeter-control-plane`、`perimeter-sandbox` → 取真实 digest（本轮：control-plane `sha256:4ab7002b…`、sandbox `sha256:07107b25…`）。
2. **runtimeClass canary**：crun Pod 试运行 → `RuntimeHandler "crun" not supported` → 自动 fallback（§3.1）。
3. 阶段 A：`deploy/control-plane.yaml` 原文拆分（文本切片，不重排）→ apply Namespace/SA/RBAC/PVC/Service + 仓库原样的 `policy-configmap.yaml`、`networkpolicy.yaml` → 等 Service ClusterIP。
4. mock 服务（mock-idp:8443 / mock-model:8080 / mock-scm:8080）→ 等 ClusterIP。
5. 测试 IdP：RSA 私钥 + 自签证书（SAN=ClusterIP）→ 随机 Secret ×3（`perimeter-gateway-secrets` / `perimeter-modelgw-secrets` / `perimeter-gitproxy-secrets`，值全部 `openssl rand`，只存集群与临时目录）。
6. mock 组件（control-plane 镜像跑内嵌 mock-idp/mock-model 脚本；sandbox 镜像跑 mock-scm——node+git 都在沙箱镜像内）+ fallback 模板的 ConfigMap。
7. 阶段 B：整份清单占位替换（断言每处替换恰好 N 次）→ apply → mock 上游可加性出站策略 ×3（§3.3）→ 等三 Deployment rollout（readiness 探针自带 Host 校验语义）→ **强制 rollout restart**（§4 发现4）→ netpol 沉降 20s → port-forward + readyz（Host 头）。
8. `test`：29 行输出，19 项 PASS/FAIL/SKIP 断言（明细 §5）；证据落 `logs/`（driver json、沙箱 Pod spec json、netpol.txt、audit-verify.out、ns-pods.txt）。

## 3. 本地适配 vs 生产差异（占位替换只在临时目录渲染，仓库清单不动）

| # | 适配 | 理由与如实标注 |
|---|---|---|
| 3.1 | **沙箱无 runtimeClassName 运行**（`PERIMETER_SANDBOX_TEMPLATE` 指向 ConfigMap 挂载的本地模板副本（仅去掉 `runtimeClassName: gvisor` 一行）**＋ W13-r1 起必须显式设 `PERIMETER_SANDBOX_ALLOW_NO_RUNTIME_CLASS=1`**：provisionPlan 对最终 manifest 缺 runtimeClassName 固定拒绝（fail-closed），显式开关才放行且启动日志有醒目告警，readyz 不受影响，见 §8.4） | 节点运行时不支持 crun handler（发现1），也不存在 gvisor。**本集群沙箱无内核级隔离；生产清单语义不变；生产集群验证 external_blocked**。不伪造 gvisor；不存在静默去隔离途径（r0 的"仅模板去字段"回退已被该门取代） |
| 3.2 | 控制面互访地址全部用**字面 Service ClusterIP**（网关→modelgw、gitproxy→网关 registry、modelgw 上游、gitproxy 上游、JWKS） | 集群内 DNS 对 cluster.local NXDOMAIN（环境缺陷）。生产保持 DNS 名（更稳） |
| 3.3 | mock 上游可加性出站策略 ×3（`*-egress-mockidp/mockmodel/mockscm`，podSelector+端口） | 可加语义与 `deploy/control-plane-egress.example.yaml` 相同（多份策略取并集）；生产用审批过的精确 CIDR，这里指向 mock Pod。主策略最小放行面未动 |
| 3.4 | kube-apiserver 出站 CIDR/端口替换为真实端点（`192.168.139.2/32` + `26443`） | 占位为 TEST-NET + 443；netpol 真实执行后端口不匹配 = kubectl 后端全断（发现5）。生产按真实 apiserver 地址替换（清单注释已写明） |
| 3.5 | ingress 占位标签 → `ipBlock: <节点IP>/32`（网关入站） | port-forward 隧道源自 kubelet（节点 IP）。生产必须换真实 ingress controller 标签（fail-closed 原则不变；未替换前集群内其他来源实测被拒，见 §5 netpol 行） |
| 3.6 | 网关 Pod 加 `NODE_EXTRA_CA_CERTS` + CA ConfigMap 卷 | production 只接受 https JWKS；测试 IdP 自签 CA 走 Node 标准机制，**不放宽校验** |
| 3.7 | `PERIMETER_GROUP_SCOPES` 占位 `'{}'` → `{"dep":{"repo":"team-app","team":"team"}}` | 生产由人工按客户 IdP 组结构配置 |
| 3.8 | 环境差异总表：单节点、local-path（Delete 回收）、共享宿主 docker 运行时、无 gVisor、netpol 执行有沉降延迟 | 全部如实记录，不计入产品验证结论 |

## 4. 发现的真实缺陷（含最小修复与前后证据）

| # | 发现（真集群实证） | 最小修复 | 修复前证据 → 修复后证据 |
|---|---|---|---|
| 1 | **节点运行时不支持 crun handler**（OrbStack 注册了 RuntimeClass 但 kubelet 建沙箱即失败：`FailedCreatePodSandBox: RuntimeHandler "crun" not supported`） | 脚本 canary 探测后走 `PERIMETER_SANDBOX_TEMPLATE` 回退（既有 env 面，production 不提供去掉 runtimeClass 的途径这一 fail-closed 语义未动），并落 `logs/runtime-class-deviation.txt` | 修复前：canary Pod 40s 不 Ready + 上述事件 → 修复后：canary 事件被脚本捕获、fallback 模式如实声明（`runtime-class-deviation.txt`） |
| 2 | **kubelet 对缺失文件型 subPath 自动建目录**：`.env`、`.git/config` 等挂载成目录（drwxrwsrwx），写类操作命中 EISDIR 而非 EROFS，且目录型 `.git/config` 让容器内 clone fatal——清单自己的前置条件（"文件型条目需预置"）没有任何机制满足 | `deploy/sandbox.yaml` 增加 initContainer `prepare-protected-files`（restricted 合规：继承 Pod 层 runAsNonRoot/10001/seccomp，rootfs 只读，写面仅 workspace emptyDir），把 12 个文件型条目预创建为空文件 | 修复前：probe pod `/workspace/.env` 为 drwxrwsrwx（目录）→ 修复后：canary 实测 `/workspace/.env`、`/workspace/.git/config` 均为真实文件（test/2b PASS）；连带修复：`renderPodManifest` 此前只替换主容器镜像，init 容器 `CUSTOMER_BUILD_IMAGE` 占位残留（pod-template 测试"产物不残留占位符"抓到并钉住） |
| 3 | **kubectl 流形 clone 型会话与受保护挂载互斥**（清单注释早已声明"clone 型会话必须整组关掉这些挂载"，但渲染器从未实现——真实集群上 clone 必 fatal） | `src/deploy/pod-template.ts` 新增 `PodVars.clonePending`：true 时整组去掉 subPath 挂载与预创建 init；`src/gateway/execution-backend.ts` 的 `provisionPlan` 从 `ctx.repoUrl` 透传。与 docker 侧 `ctx.repoUrl` 门控同源，非放宽（挂载在 clone 会话本就不可存在）。**W13-r1 推翻本条修复方案**：整组让位等于让 clone 会话在 OS 层完全失去保护路径（round-1 P1），已改为受信任 init 阶段 clone（repo-clone init，见 §8.1），r0 的 clonePending 让位逻辑已删除 | 历史证据保留：修复前真实集群 clone 必 fatal（发现2 的目录化让 .git/config 直接 EISDIR）；r0 修复后 e2e 会话 `repo.clone \| clone 完成`；r1 后同一会话保护挂载保留，写保护路径实测全部 EROFS（§8.1） |
| 4 | **`npm run audit:verify` 在网关 Pod 内 MODULE_NOT_FOUND**：镜像白名单没拷 `scripts/audit-verify.ts`，容器只读根无法补文件 | `deploy/control-plane.Dockerfile` 增加 `COPY scripts/audit-verify.ts scripts/`；`.dockerignore` 增加 `!scripts/audit-verify.ts`；deploy-manifests 测试钉住 | 修复前：exec 报 `Cannot find module`（构建日志 `/tmp/build-cp.log` 阶段即可见 COPY 缺失）→ 修复后：test/8 `npm run audit:verify -- --file /var/lib/perimeter/audit/gateway.jsonl` **exit 0** |
| 5 | **NetworkPolicy 执行有沉降延迟**：apply 后立即探测会误判为"不执行"（本 e2e 首轮即被误导），约几十秒后 deny-all 真实生效（同 ns 跨 Pod 双向阻断、跨 ns 未授权入站阻断、非授权源进网关阻断） | up 在 netpol apply 后留 20s 沉降窗口；文档口径修正：OrbStack **执行** netpol（首跑"不执行"的中间结论作废，以最终矩阵为准） | 修复前：deny-all 下 p1→p2/公网/metadata 全 REACHABLE（早期探测）→ 修复后：同矩阵全 BLOCKED（`logs/netpol.txt`），且网关 kube-apiserver 出站端口不匹配时 kubectl 连接被拒（渲染适配 3.4 的依据） |
| 6 | **凭据/CA 轮换后不重启进程 → 永久 401**：Deployment spec 未变时 Pod 不重建，而 Node 在首次 TLS 使用时缓存 CA bundle；脚本重复 up 轮换了 Secret/ConfigMap 后旧网关进程拿旧 CA 验 JWKS 必失败，且同 Pod 内新起进程一切正常（RemoteJwks/JwtAuthenticator 全链路复测通过）、重启 Pod 立即恢复 | up 在 phaseB-r apply 后强制 `rollout restart` 三个控制面 Deployment（运维语义：凭据/CA 轮换必须伴随进程重启，runbook 轮换章节本就有重启步骤） | 修复前：同一 Pod 内新进程 `AUTH-OK`、网关进程 `POST /auth/session → 401` 持续 10+ 分钟 → 修复后：重启后立即 204；脚本侧不再出现 |
| 7 | **网关重建后首个会话恢复可能撞 gitproxy 快照 maxStale 窗口**：gateway 掉线期间 gitproxy 快照过期（production maxAuthAge=5s），恢复后第一次 clone 在首轮 poll 完成前发起即被 fail-closed 拒（`registry 快照缺失或超过 maxStale`）；clone 一次性尝试不重试 | 脚本对 phase2 按固定类别有界重试（driver exit 75 → shell 重跑，≤6 次、间隔 4s）。**不改产品**：这是安全优先的正确行为，生产等价处置是"稍后重试" | 修复前：phase2 首跑 `会话启动失败：Error: clone 失败`（gitproxy 审计 deny）→ 修复后：最终轮第 3 次尝试成功（test/7 PASS 行如实带出） |

负面验证（守卫测试，全部"临时改坏实际路径→红→手工恢复→绿"，未用 git checkout/restore）：
- init 创建列表去掉 `.env` → pod-template"文件型受保护 subPath 必须由 init 预创建"红 → 恢复。
- `renderPodManifest` 的 clonePending 门控置 `if (false && …)` → "clone 型会话整组让位"与"provisionPlan 接线"两测试红 → 恢复。
- provisionPlan 去掉 `clonePending: Boolean(ctx.repoUrl)` → 接线测试红 → 恢复。
- Dockerfile 去掉 `COPY scripts/audit-verify.ts` → deploy-manifests Dockerfile 测试红 → 恢复（顺带发现并修掉恢复时引入的重复注释行）。

## 5. 断言结果（最终轮 `up && test`，19 PASS / 0 FAIL / 0 SKIP，脚本 exit 0）

| 断言 | 结果 | 证据 |
|---|---|---|
| 会话建立前沙箱 Pod 不存在 | PASS | `kubectl get pod` NotFound |
| production 网关会话：JWT(测试 IdP/https JWKS/RS256)+CSRF+Cookie+WS（Host/Origin 精确校验） | PASS | driver phase1 exit 0（`logs/driver-phase1.json`：ok=true） |
| 模型调用经 modelgw（scoped token → 上游 mock 模型 SSE 工具调用→文本） | PASS | phase1 完成（ Connection error 清零，`logs/` 网关审计 `prompt`→`session.start 会话就绪`） |
| 容器内 git clone（kubectl 流形，经 gitproxy→mock SCM，组织凭据注入） | PASS | 网关审计 `repo.clone \| clone 完成`（关闭 S2 "kubectl 流形 clone 互斥未验证" external_blocked 项的集群侧证据） |
| 沙箱 Pod 安全属性 == sandbox.yaml（restricted：runAsNonRoot/10001、seccomp、无 SA token、只读根、drop ALL、无 secret 卷、digest 镜像） | PASS | `logs/sandbox-pod.json` 十项 PASS-IN-POD |
| clone 型会话受保护挂载整组让位（渲染器门控） | PASS→**r1 推翻** | r1：clone 流形保护挂载**保留**，bash/node 写 AGENTS.md/.git/config/.github/workflows/.env 实测全部失败（EROFS），普通文件写成功、clone 内容可读（§8.1） |
| 非 clone 流形 init 预创建（.env/.git/config 为真实文件） | PASS | canary（test/2b） |
| 工具输出来自沙箱 Pod（hostname == Pod 名） | PASS | driver `toolOutputForPod` 含 `perimeter-sandbox-w13e2e01-ff1ebef4` |
| NetworkPolicy：沙箱→公网 1.1.1.1:443 拒 | PASS | `logs/netpol.txt`（r1 起含对照源与策略变异证据） |
| NetworkPolicy：沙箱→metadata 169.254.169.254 拒 | PASS→**r1 改判 UNKNOWN** | 环境无该监听端，对照源（无策略）同样不通，阻断不可归因到策略；r1 按实测改写（§8.3） |
| NetworkPolicy：沙箱→跨 ns 服务拒 | PASS | 同上（r1：peer-ns 可控监听端 + 对照源可达 + 变异） |
| NetworkPolicy：非授权源→ gateway:8787 入站拒 | PASS | 同上（r1：删 gateway netpol 变异后负控变绿，证明策略起作用） |
| NetworkPolicy：DNS（53）放行 | PASS | 同上（注：cluster.local 解析本身坏，与策略无关，见 §3.2） |
| Pod Security restricted 准入拒绝非合规 Pod（runAsUser:0） | PASS | `Forbidden: … violates PodSecurity "restricted"` |
| 控制面/沙箱/mock 全部在 enforce=restricted ns 被准入 | PASS | `logs/ns-pods.txt` |
| 审计文件在网关 PVC 落盘 | PASS | exec `test -f` |
| 网关关停后沙箱 Pod 清理（代理凭据随 emptyDir 销毁） | PASS | delete gateway pod → drain → 沙箱 Pod 消失 |
| 网关 Pod 重建（PVC 保留）→ 同会话 durable 恢复（历史/快照重建）→ 新沙箱 Pod 重建 | PASS | driver phase2 exit 0（messages=15，prompt 标记与 E2E-DONE 均在场）；clone 撞快照窗口按固定类别重试后成功（发现7） |
| 网关 Pod 内 `npm run audit:verify` exit 0 | PASS | `logs/audit-verify.out` |

门禁：`npm run typecheck` 退出 0；改动测试单跑 `timeout 300 node --test --test-timeout=60000 tests/pod-template.test.ts tests/deploy-manifests.test.ts` → 49 pass / 0 fail；`npm test` 全量 **1039 pass / 0 fail / 0 skip**。

## 6. 未解决风险与 external_blocked

1. **生产集群（gVisor/kernel 隔离、真实 CNI 的 DNAT 后 netpol 语义、多节点）未验证**：本机 OrbStack 单节点 + docker 运行时 + netpol 沉降行为都是它的近似，不能外推。
2. **集群内 DNS（coredns 对 cluster.local NXDOMAIN）**：本环境缺陷（外部域名可解析、kube-api 可达，唯独 kubernetes 插件不工作）；生产部署前必须确认 DNS 正常，控制面地址才能按清单默认的 Service 名跑。
3. **grant 续签投递未验证**：scoped git grant 首次投递经 `kubectl cp` 进 Pod 已实证；运行中续签（writeGitCredentialConfig 写宿主侧 HOME）在 kubectl 流形下不会自动进 Pod——长会话（跨 grant TTL）的续签路径未验证，属于 kubectl 流形已知限制，记录待办。
4. **crun/gVisor 缺失 = 沙箱无内核级隔离**（本地）：已如实标注；任何"隔离已验证"的结论只覆盖文件系统/身份/能力/网络四层，不含内核级。
5. **RemoteJwks 失败恢复语义**（发现6 的残留）：进程级 CA 缓存导致"轮换后不重启即永久失败"已定位为 Node 行为而非 RemoteJwks 缺陷，但 RemoteJwks 的 minRefreshMs 重试在"网络层失败→恢复"场景下的表现未单独构造用例，保持观察。
6. 镜像 SBOM/漏洞扫描、真实 IdP/KMS/WORM、真实 SCM/模型上游通道：仍 external_blocked（与 W12 口径一致）。

## 7. 产物清单

- `scripts/k8s-local-e2e.sh`（新增，up/test/down；临时目录渲染占位替换；context 硬校验；Secret 随机生成不入仓库）。
- `deploy/sandbox.yaml`：initContainer `prepare-protected-files`（发现2 修复）+ 前置条件注释更新（W13 实测结论）。
- `src/deploy/pod-template.ts`：`clonePending` 门控 + 全容器镜像替换（发现2 连带）。
- `src/gateway/execution-backend.ts`：provisionPlan 透传 `clonePending`。
- `deploy/control-plane.Dockerfile` + `.dockerignore`：audit-verify CLI 进镜像（发现4 修复）。
- `tests/pod-template.test.ts`、`tests/deploy-manifests.test.ts`：新增/扩展守卫（含负面验证）。
- `docs/operations/deployment.md`：新增 §9"本地集群演练（W13，OrbStack）"。

## 8. 修复轮 r1（闭合 codex-k8s-e2e-round-1，2026-11-06）

r0 交付经 codex round-1 审查判 changes_requested（六条）。本节逐条记录裁定方案的落地与实证。
**最终验收实跑（本轮收尾基线）**：`up && test` exit 0，**35 PASS / 0 FAIL / 4 SKIP（metadata 不可归因，如实 UNKNOWN）**；`down` 完成归属核验删除 + 证据归档。
证据归档：`docs/k8s-e2e/evidence/20261106-132855-18935/`（MANIFEST.md 含版本/镜像 digest/清理确认；logs/ 含 up/test 完整 transcript、driver 逐 attempt json、netpol.txt、sandbox-pod.json、audit-verify.out；secrets/render 不归档且归档后按随机凭据值全量 grep 脱敏核验）。镜像（本轮重建）：control-plane `sha256:6457525157…`、sandbox `sha256:07107b2558…`。

### 8.1 P1 clone 会话保护缺失 —— 受信任 init 阶段 clone（推翻 r0 "整组让位"）

r0 的 `clonePending` 让 clone 会话整组失去 subPath 只读挂载：`.git/config`、`AGENTS.md`、`.github/workflows/*` 等在 OS 层完全裸奔（策略引擎不查 bash 内部路径，路径规则不能替代 RO 挂载），且 docker 侧（宿主先 clone 再挂载）早已无此门控，"同源"说法不成立。r1 方案：

- `deploy/sandbox.yaml` 新增 init 容器 **`repo-clone`**（排在 `prepare-protected-files` 之前）：等网关经 `kubectl cp` 投递的 `.gitconfig`（HOME 即与 agent 共用的 `sandbox-home` emptyDir，凭据生命周期同 Pod，240×0.5s=120s 有界超时，超时非零退出）→ 协议面锁死（`-c protocol.ext.allow=never -c protocol.file.allow=never`，与 Session 宿主侧同款，P2-5 对称）→ `git clone` 进空 workspace → 退出；随后 `prepare-protected-files` 幂等补齐 clone 后仍缺失的文件型保护条目（clone 已生成的真实文件不动）；agent 容器随后带着只读 subPath 挂载启动 —— **保护路径在 OS 层全程在场**。
- `KubectlBackend.prepare`（clone 流形）：create Pod → 轮询等 repo-clone init Running（`initStatus` 四态纯函数：running 可投递 / failed 立即报错 / done 直接等 Ready / waiting 继续轮）→ `kubectl cp -c repo-clone` 投递凭据（argv 抽成 `cloneCpArgs`/`cloneInitStatusArgs` 纯函数）→ fail-fast 轮询（init 非零退出秒级报错，错误消息带 init 退出码与日志尾部，git 输出中的带凭据 URL 先 `//***@` 抹除）→ 等 Pod Ready。凭据只在 emptyDir；agent 侧 grant 续签投递保持现状（kubectl 流形已知限制不变，见 §6.3）。
- Session 层：kubectl 流形**不再执行容器内 clone**（`#clone` 方法删除）；成功审计 `repo.clone`（summary 写明 "repo-clone init，Pod Ready=init exit 0"），失败即会话启动失败（fail-closed，错误审计走既有 catch）。
- 渲染器：clone 会话**按名启用** repo-clone 并排到 init 链最前；非 clone 会话**只按名移除** repo-clone。r0 的"整组让位"（删全部 subPath + 无差别删 init）已删除；自定义模板的其他 init/subPath 结构**不碰**（新增夹具测试钉住）——但**镜像仍被统一改写**（W13-r2 更正：renderPodManifest 对全部容器含自定义 init/sidecar 写入 vars.image，占位符不残留是 fail-fast 要求；"其他组件一律不碰"不能按字面理解为完全保持其配置）。模板缺 repo-clone 的 clone 会话固定拒绝（渲染期 fail-fast，不做删保护回退）；clone 地址（PERIMETER_REPO_URL）只进 repo-clone 的 env，不进 agent 容器。
- **e2e 实测（正负对照）**：clone 会话中 bash 与 node 两套工具链写 `AGENTS.md`、`.git/config`、`.github/workflows/evil.yml`、`.env` 全部失败（EROFS，OS 层保护在位）；写 `/workspace/normal-e2e.txt` 成功；clone 内容（mock SCM seed 的 README.md）可读。沙箱 Pod json 断言：init 链恰为 `[repo-clone, prepare-protected-files]`、保护挂载 ≥20 项 subPath 在场、repo-clone 只读根 + drop ALL、PERIMETER_REPO_URL 不在 agent env。

### 8.2 P1 资源归属：唯一 namespace + owner 标签 + 有界删除确认

- 演练 namespace 每次唯一：`perimeter-e2e-<runid>` / `perimeter-e2e-peer-<runid>` / `perimeter-e2e-probe-<runid>`（runid=日期-时分秒-随机）；清单的 `namespace: perimeter` 与 Namespace 对象名在临时渲染中统一替换（`annotate-manifest.py`，替换计数断言防漏），owner 标签 `perimeter.dev/e2e-run:<runid>` 注入每个文档 metadata。
- up 遇已存在且无本 run owner 标签的 namespace/registry 容器**立即拒绝**（`require_owned_ns`/`require_owned_container`，实跑验证：无主 registry 容器与无主 ns 均被拒绝，见 up-transcript 历史）；down 只删核验 owner 标签后的资源，`delete ns --wait=true --timeout=180s` 后再轮询确认 namespace 真正消失，并核对关联 PV 残留为 0（local-path Delete 回收），清理确认写入 MANIFEST.md。
- down 无 state.env（E2E_ROOT 已删）时**不做任何删除**，只列出 owner 标记的资源供人工核对（不按固定名删除）。
- 函数级负面验证（N6）：`require_owned_ns` 对无标签 ns 拒绝、带标签放行、恒真改坏版放行无标签 ns —— 三态实测通过。

### 8.3 P1 网络验证可归因：对照源 + 可控监听端 + 策略变异

r0 的负控（nc 一次失败即判 enforced）不能证明 NetworkPolicy 执行，且无控制面矩阵。r1 方法：每条负控 = **无限制对照源**（无任何被策略选中标签的 `netpol-control` Pod）先证目标可达 + 探针可用 → 受限源验证阻断 → **策略变异**（删除对应 NetworkPolicy → 负控变绿 → 重 apply → 再阻断）证明阻断由该策略造成。探测统一 node socket（两镜像都有 node），记录实际错误（timeout / ECONNREFUSED / EHOSTUNREACH）；exec 失败计 PROBE_ERROR，负控不得据此判 PASS。

本轮实测矩阵（`docs/k8s-e2e/evidence/20261106-132855-18935/logs/netpol.txt`）：

| 面 | 结果 | 归因证据 |
|---|---|---|
| 沙箱→同 ns 监听端 / 跨 ns（peer svc）/ 公网 1.1.1.1:443 | 拒（PASS） | 对照源三路全通；删 `perimeter-sandbox-egress` 后全部可达，恢复后再阻断 |
| 沙箱→metadata 169.254.169.254 | **UNKNOWN（SKIP）** | 环境无该监听端，对照源同样不通，阻断不可归因；出口面已由监听端+变异证明。r0 的 PASS 判定撤回 |
| gateway/modelgw/gitproxy→公网 / 跨 ns | 拒（PASS） | 对照源已证可达；变异2 删三条主 netpol **与三条 mock-egress 策略**（Egress 取并集，漏删任何一组负控都变不了绿）后全部可达，恢复后再阻断 |
| gateway/modelgw/gitproxy→metadata | **UNKNOWN（SKIP）** | 同 metadata 归因限制 |
| 非授权源→gateway:8787 入站 | 拒（PASS） | 变异3：删 `perimeter-gateway-netpol` 后可达，恢复后再拒 |
| 允许面（DNS / gateway→modelgw / gitproxy→gateway registry / gitproxy→上游） | 可用（PASS） | DNS nslookup 实测；其余由真实业务流证明（test/1 模型调用、clone、registry 快照） |

DNS 坏掉（cluster.local NXDOMAIN）的影响如实保留：控制面互访地址在本地用字面 ClusterIP（§3.2），DNS 断言只覆盖外部域名解析。

### 8.4 P2 runtimeClass：production 拒绝缺 runtimeClassName 的最终 manifest（显式开关除外）

r0 的模板去字段回退证明 production 存在静默去掉 runtimeClass 的配置途径，与 W12 "production 不提供去掉途径" 冲突。r1 落地：

- `KubectlBackend.provisionPlan` 对**最终渲染 manifest** 检查：缺 `runtimeClassName` 且未显式设 `PERIMETER_SANDBOX_ALLOW_NO_RUNTIME_CLASS=1` → 固定类别错误拒绝创建沙箱（"拒绝创建沙箱：最终 manifest 缺 runtimeClassName（沙箱将没有内核级隔离，固定类别 fail-closed）…"）。
- 开关设了 → 放行；gateway 启动时（production 入口）打醒目 stderr 告警（"⚠️⚠️ …没有内核级隔离…仅限本地演练或明知的部署，生产禁止"），readyz 不受影响。
- 本地演练（crun handler 不被节点运行时支持）：`PERIMETER_SANDBOX_TEMPLATE` 指向本地无字段模板 + 该显式开关（渲染注入）。**生产语义**：默认模板漏配 RUNTIME_CLASS env 仍保留模板 gvisor（W12-r1 行为不变，测试钉住）；模板覆盖去掉 runtimeClass 必须显式开关才放行 —— 文档准确区分"默认漏配不降级"与"管理员明知偏差可放行"。
- 进程级测试：模板覆盖去掉 runtimeClass 未设开关 → 会话拒绝（error 事件含固定类别文本）且不产生任何 kubectl create；设开关 → 启动 stderr 有醒目告警 + readyz 200 + 实际提交的 manifest 无 runtimeClassName。
- 负面验证（N2）：门条件恒真化 → 渲染器单测红 → 手工恢复。

### 8.5 P2 重试：按退出码 + gitproxy 审计证据分类

- driver：只有 error 事件含"会话启动失败"且含 "clone" 才 exit 75（候选）；其他失败 exit 1 立即失败。shell 层对 75 **核对 gitproxy 审计**：本轮基线之后的"快照缺失或超过 maxStale" deny 计数有新增才按固定类别重试（≤6 次、间隔 4s），无新增立即失败；每次尝试独立落盘 `driver-phase2-attempt<N>.json`（互不覆盖）。
- 本轮实跑 phase2 attempt 1 即成功（无快照窗口碰撞），重试路径未在本轮触发 —— 分类逻辑由代码审查 + 单测覆盖（initStatus 四态、argv 形状），**重试行为本身本轮无实测样本，如实标注**。
- runbook（s6-runbook §5）补：网关（Recreate）重建后首次 clone 可能因 gitproxy registry 快照窗口 fail-closed 拒绝，人工处置为稍后重试；快照轮询 3s、maxStale 30s，通常一个轮询周期内恢复。

### 8.6 P2 证据归档 + runbook/progress 修正

- down 在删除任何资源前把 `logs/` 全量归档到 `docs/k8s-e2e/evidence/<runid>/`（secrets/render 不归档），归档后按 `secrets/values.txt` 全部随机凭据值 grep 归档目录脱敏核验（命中即删除该文件）；MANIFEST.md 记录 kubectl/集群版本、镜像 digest、命令与退出码（transcript）、清理确认（ns 消失确认 + PV 残留 0）。
- s6-runbook §5 补"凭据/CA 轮换后必须滚动重启控制面进程"（W13 发现6；根因中 Node 首次 TLS 使用缓存 CA bundle 属**推断**（依据：同 Pod 内新进程正常、旧进程持续 401、重启即恢复），已在 runbook 标注）。
- progress：清除与 W13 实测冲突的旧 blocker（"kubectl context 未配置"），保留生产集群/生产 CNI/真实介质 external_blocked。

### 8.7 r1 全量负面验证（改坏→红→手工恢复，未用 git checkout/restore/stash）

| # | 改坏点 | 变红测试 | 恢复 |
|---|---|---|---|
| N1 | pod-template 非 clone 分支改回"整组让位"（filter subPath） | pod-template：文件型预创建 + 只按名增删，2 项红 | 手工恢复，20/20 绿 |
| N2 | provisionPlan runtimeClass 门条件恒真化 | pod-template：runtimeClass 门，1 项红 | 恢复 |
| N3 | 模板 repo-clone 命令去掉 `protocol.ext.allow=never` | pod-template：clone 会话 repo-clone 断言，1 项红 | 恢复 |
| N4 | session kubectl 流形重新向执行环境发 git clone | session-host-git：不再发 git 命令，1 项红 | 恢复 |
| N5 | server 启动告警恒假化 | deploy-manifests：runtimeClass 开关进程测试（告警断言），1 项红 | 恢复 |
| N6 | 脚本 require_owned_ns 恒真（函数级三态演练） | 无标签 ns 被放行（复现守卫失效） | 恢复 |

门禁：`npm run typecheck` 退出 0；改动测试单跑 `timeout 300 node --test --test-timeout=60000`（pod-template 20/20、session-host-git 4/4、deploy-manifests 36/36）；`npm test` 全量 **1046 pass / 0 fail / 0 skip**（基线 1039 + 净增 7）。

### 8.8 r1 过程发现（实跑暴露，非 round-1 清单项）

| # | 发现 | 处置 |
|---|---|---|
| a | mock SCM 裸仓 HEAD 默认指向 master，seed 分支是 main → clone 只拿对象不 checkout，工作区为空（r0 起就存在，r1 的"clone 内容可读"断言才暴露） | mock-scm seed 改 `git init --bare -b main`（测试基础设施，非产品） |
| b | `kubectl label` 用 `key:value` 冒号分隔无效（kubectl 只认 `key=value`），首次 up 的 registry 容器无有效 owner 标签被下一轮 up 正确拒绝 —— 归属守卫真实生效的负面样本 | 脚本分隔符改正；拒绝事件留档 |
| c | bash 3.2 非 UTF-8 locale 下 `$var` 紧跟全角字符会把多字节首字节吃进变量名（`out_file：unbound variable`） | 全脚本 `$var`+非 ASCII 相邻处统一加花括号 |
| d | JWKS 首拉竞态：up 刚完成即建会话可能 401（RemoteJwks 首次拉取未完成） | up/8 增加经网关 Pod 的 JWKS 200 就绪探（有界 30×2s），不改产品重试语义 |
| e | 重复运行 test 时上轮 Pod 遗留 + 活跃会话不重新 provision：删除 Pod 会让本轮断言落空 | skip 分支改为保留现场并如实标注（干净基线 = down 后重新 up） |
| f | kubectl exec 非零退出时 stderr 追加 "command terminated with exit code N"，探针输出解析必须抓自己的 REACHABLE/BLOCKED 行 | probe() 解析修正，抓不到计 PROBE_ERROR（负控不假绿） |
| g | 跨 ns 监听端引用 NS 的 ConfigMap（namespace-scoped 不可见）→ Pod 卡 ContainerCreating | peer 监听端改内联命令 |
| h | workspace 顶层目录属 root（fsGroup 只给组写权），agent/沙箱内对 /workspace 直接跑 git 命令会命中 "dubious ownership"（clone 由 repo-clone 以 10001 在空目录上执行不受影响；agent 后续 git add/commit 类操作在生产等价环境同样会遇到） | 属环境既有形态（r0 起如此），如实记录；产品侧未改（超出本包范围，列入 §9 风险） |

### 8.9 r1 未解决风险（增量）

1. metadata（169.254.169.254）拒绝面在本地不可归因（无监听端），以"可控替代目标 + 变异"证明出口策略生效，**不宣称 metadata 本身已验证**；真实云上的 metadata 面仍 external_blocked。
2. phase2 快照窗口重试路径本轮未自然触发（attempt 1 即成功），分类逻辑无实测样本。
3. clone 失败诊断依赖 init 日志尾部进错误消息（已抹除带凭据 URL 的 userinfo），审计完整性依赖该脱敏正确性。
4. 生产集群（gVisor、生产 CNI 的 DNAT 后 netpol、多节点、真实 ingress 标签）仍 external_blocked，同 §6.1。

## 9. 修复轮 r2（闭合 codex-k8s-e2e-round-2 七条，2026-11-06）

r1 交付经 codex round-2 审查判 changes_requested（七条）。本节逐条记录落地与实证。
**最终验收实跑（本轮收尾基线）**：`up && test` exit 0，**31 PASS / 0 FAIL / 4 SKIP**（metadata 逐目标 UNKNOWN，既定口径）；
`down` exit 0，清理确认全部达成；证据归档 `docs/k8s-e2e/evidence/20261106-151546-15827/`
（r2 当轮归档；该目录已按 r3 验收要求替换删除，现行归档见顶部横幅）
（up/test transcript、protect-*.err ×8、driver 逐 attempt json、netpol.txt、sandbox-pod.json、ns-pods.txt、audit-verify.out；
MANIFEST 记录"证据齐全: yes"；采集时按 values.txt 流式脱敏 + 归档后终检无残留）。镜像（本轮重建，含 r2 产品修复）：
control-plane `sha256:4a588fdd9f…`、sandbox `sha256:07107b2558…`。旧归档目录（r1 的 20261106-132855-18935）已删除替换。

### 9.1 P1 状态生命周期（脚本）

- up 在**任何资源创建前**把最小 state 落盘（run_id/ns/peer_ns/probe_ns/registry_container/context/status=up-in-progress/计划资源清单），逐阶段追加 `stage=…`（registry→images→canary→phaseA→clusterips→mock-svcs→secrets→mocks→deployments→jwks→port-forward→up-done）与已发现值（镜像 digest/IP）；test 完成追加 `stage=test-done`。
- 已有未清理 state 时 up **拒绝并保留旧 state**（提示先 down）。实跑两次正面验证：①伪造 state（drillfake）→ up exit 1、零资源创建、state 原样保留；②真实现场——r1 变异演练被杀留下的 run `20261106-143443-29143` 脏 state，后续 up 被正确拒绝（旧实现 `rm -f state.env` 正是 r1 现场泄漏 ns/容器/PV 的根因，本轮已修复并清偿泄漏）。
- 负面验证（改坏→红→手工恢复）：删掉 state 门 → 对同一脏 state up **放行**并真实创建 registry 容器（守卫失效实证，容器随即清理）→ 恢复脚本后再次拒绝。
- down 按 state + owner 标签双核验清理**部分完成的 up**：对伪造 owner 标签 ns + registry 容器 + `stage=secrets` 部分完成 state 的演练，down 删除两者并确认消失、secrets/ 删除、E2E_ROOT 保留恢复 state（归档不齐全 → exit 1，如实不虚报）。真实中途失败现场（up 被杀于 mocks 阶段）由 down 完成本地收尾。
- context 不匹配：down 读 state.context ≠ 当前 context → 不删任何东西、保留 state、非零退出（**W13-r3 复核更正：当时的 down 只比较 state.context 与常量，未校验 `kubectl config current-context`，且核验前已停 port-forward、删 pid 文件，与本句题述不符**；三方校验前置的落地与正/负控见 §10.1）。
- 演练抓出并修复一个新缺陷：state 无 `stage=` 行时（up 在首个 stage 追加前失败）`grep | tail | cut` 因 pipefail 使 down/test 直接崩溃 —— stage 读取改为 `|| true` 容错（**W13-r3 复核更正：该修复当时并未落盘，本句为失实记录**；实际落地与 RED/GREEN 演练见 §10.2）。

### 9.2 P1 clone 失败日志先脱敏后截尾 + 已知凭据显式替换（产品）

- 旧实现 `log.stdout.slice(-300).trim().replace(/\/\/[^/\s]+@/g,…)`：截断边界落在协议前缀与 @ 之间时正则匹配不到，凭据残片进错误审计与 WS 事件。新实现 `redactCloneLog(log, ctx.home)`（导出纯函数）：先抹 userinfo（`//***@`），再读投递进沙箱 HOME 的 .gitconfig 提取**已知**代理凭据（`x-session:<encoded>` 与其解码原文）全文替换（对纯字母数字 token，`encodeURIComponent` 是恒等变换 —— raw 与 encoded 相同也必须替换，此守卫缺陷在自测中被本用例抓住）；脱敏后 `.slice(-300)` 保留尾部可诊断性。
- 新增 session 级集成测试（fake kubectl PATH shim）：clone init 非零退出、init 日志含带凭据 URL 与 raw token，fixture 校准断言钉住「整份日志最后 300 字符窗口从 userinfo 中段开始」；断言 error 审计与 WS 事件均无 token 任意 12 字符残片、无未脱敏 `x-session:`，且 `//***@` 在场（可诊断性未被脱敏吃掉）。
- 负面验证：改回旧实现（先截后抹）→ 该测试红（`审计泄漏凭据：token 残片 gt999999999999`）→ 恢复后绿。

### 9.3 P2 down 收尾（脚本）

- 归档齐全 + 资源清理成功 → 删 `secrets/`、`render/`、最终删 `E2E_ROOT`；rm 失败时就地抹 `values.txt` 内容，只保留不含秘密的恢复 state，非零退出（DOWN-PARTIAL，不虚报）。
- PV 统计 python 修复：r1 起该 heredoc 就**括号不平衡**（SyntaxError），被 `|| echo 0` 掩盖成恒 0 —— 正是 round-2 问题 3 指认的机制。修复后真实计数（演练中曾数出泄漏 run 的 3 个 PV），查询/解析失败记 `unknown（查询失败，不得视为零残留）`。清理确认逐条只写实际完成的动作（per-ns「已删除并确认消失/不存在（无需删除）」、PV「查询成功」）。
- 归档脱敏终检 python 同处修复：`nw` 残留判断原写在文件循环外（首个文件非 UTF-8 时 NameError → 误报"脚本失败"）；非 UTF-8 文件改 stderr 单列（与真凭据命中分开），真命中仍逐文件列出。

### 9.4 P2 证据（脚本）

- transcript **采集时即脱敏**：`cmd_up|cmd_test` 输出经 `redact-stream.py`（values.txt 全部值 → `<redacted>`，values.txt 未生成前直通；全程按字节处理 —— kubectl exec stderr 含非 UTF-8 字节，文本 decode 会崩整条管道，实跑两次踩中后改 `stdin.buffer`；`python3 -u` 防被杀时丢缓冲尾）再落盘/tee。归档拷贝后再跑一遍替换（纵深），终检无残留才写"无残留"；**不再整文件删除**。
- 归档必需文件核对：up-transcript 必需；test 产物（test-transcript/netpol/driver json/audit-verify/sandbox-pod/ns-pods）仅在 `stage=test-done` 时必需，缺失 → 归档失败（MANIFEST 写「缺失（必需）…不得据此宣称验收通过」、`证据齐全: no`、down 非零且保留 E2E_ROOT）；未运行阶段的产物如实标「未产出」。最终归档 MANIFEST：`证据齐全: yes`。
- 保护写探针收紧：bash/node 写 4 个保护路径的**stderr 逐条落盘** `protect-*.err`，非零退出还必须 stderr 命中 `EROFS/Read-only file system` 才计 PASS；bash 与 node 各配普通文件写入成功对照（排除探针自身故障假阳性）。最终轮 8/8 EROFS（stderr 原文在档）。
- 负面验证：归档必需文件守卫恒真化 → 缺失文件被宣称「证据齐全: yes」并清场（红）→ 恢复。

### 9.5 P2 网络矩阵逐目标归因（脚本）

- r1 的分组变异（沙箱只变异同 ns 监听端、控制面只变异公网）不能支撑"删策略后全部可达"的结论。r2 改为**每个拒绝目标各自完成四步**：①同目标对照源可达 → ②受限源阻断 → ③删该目标对应策略后**同目标**可达 → ④重 apply 后同目标再阻断；每步保留探测结果与 kubectl 退出码；对照不可达即 UNKNOWN。
- 实测矩阵（最终轮，`logs/netpol.txt`）：沙箱→同ns/跨ns/公网、gateway/modelgw/gitproxy→公网/跨ns、非授权源→gateway:8787 入站（对照=gitproxy 同目标放行规则）——共 10 个拒绝面全部 PASS（四步链在档）；4 个 metadata 面 UNKNOWN（环境无监听端，对照源同样不通，不可归因，既定口径）；变异窗口内被选 Pod 策略暂时不在位已在 netpol.txt 头注明（本地演练，恢复函数立即重 apply）。
- 允许面不再无条件 PASS：DNS 为真实探测；业务流允许面（gateway→modelgw、gitproxy→gateway registry、gitproxy→mock-scm）只在 phase1 成功（本轮真实业务流已发生）才 PASS，否则 UNKNOWN。控制面→metadata 的独立变异（r1 口径）撤销 —— 同目标对照源不可达时任何变异都不能归因，如实 UNKNOWN。

### 9.6 P2 外部预建 Pod + repoUrl fail-closed；clone 审计只基于已验证结果（产品）

- `KubectlBackend.prepare` 最前：`ctx.repoUrl && !templatePath` → 固定类别拒绝（外部预建 Pod 无受信任 repo-clone init，clone 无处发生也无法验证；不做容器内 clone 回退）。负面验证：删拒绝 → 测试红 → 恢复（readyTimeoutMs=500 使变异世界秒级失败）。
- `EnvironmentHandle.cloneVerified`（新字段）：仅自建 Pod 流形的 `environment()` 在 prepare 已等 repo-clone init exit 0 后置 true；Session 对 kubectl + repoUrl 只在 `cloneVerified === true` 才写 `repo.clone` 成功审计，标记缺失 = 固定类别 fail-closed（不再按 `backend.kind` 推断）。
- 测试：session-host-git 原「无证据却要求成功审计」的 fake 环境改为断言**无** repo.clone 审计 + fail-closed 错误留痕；新增带 cloneVerified 的正控（成功审计恰一条）；外部 Pod + repoUrl 拒绝测试（docker-backend）。实跑证据：最终轮网关审计 `repo.clone | clone 完成（repo-clone init，Pod Ready=init exit 0）` 在案（test/6 PASS）。
- 文档更正（round-2 指认）：「自定义模板的其他组件一律不碰」不成立 —— 渲染器会**统一改写全部容器（含自定义 init/sidecar）的镜像**（占位符不残留是 fail-fast 要求）；按名的增删仅限 repo-clone。§8.1 与 deployment.md/progress 相关表述已同步更正。

### 9.7 P2 driver 认证/CSRF/连接/超时统一错误收尾（脚本）

- 结果对象移到**首个可失败操作之前**初始化（旧实现 auth catch 引用未初始化 `result` → TDZ ReferenceError，原始错误被遮蔽、attempt json 不落盘）；认证/cookie/CSRF/连接/超时统一 `die()` 收尾：cookie/CSRF/JWT 在序列化时替换为 `<redacted>` 后写 attempt json，再非零退出。
- 功能验证：假网关 401 → exit 1 + attempt json 含固定类别「认证失败：… 401」；负面验证：把 result 初始化挪回 auth 后（复现缺陷形态）→ `ReferenceError: Cannot access 'result' before initialization`、json 不落盘 → 恢复。
- e2e 实测新增 test/0b：错误 IdP key 打真实网关 → 拒绝（exit 1）+ attempt json 落盘含固定类别错误（PASS）。

### 9.8 r2 过程发现（实跑暴露，非 round-2 清单项）

| # | 发现 | 处置 |
|---|---|---|
| a | probe_write 首版在同一 `local` 语句里引用刚声明的变量（展开期撞 set -u，`tool: unbound variable`） | 拆成两条 local；全脚本扫描无同类残留 |
| b | `$var` 紧跟全角字符在非 UTF-8 locale 下把多字节首字节吃进变量名（r1 发现 c 的同款，r2 新增代码再踩：`$rc，`、`$mrc）`、`$rrc）`、`$1（`） | 全部加花括号；python 全文扫描确认零残留 |
| c | redact-stream 按文本 decode，kubectl exec stderr 的非 UTF-8 字节崩掉整条 transcript 管道（两次实跑崩在 test/2c） | 改 `stdin.buffer` 字节流处理 |
| d | **clone 快照窗口重试的真实行为**（r1 明确标注无自然样本，本轮首次自然触发）：attempt 1 clone 失败（gitproxy 审计快照过期 deny 0→1，按固定类别重试）→ 旧实现 4s 后 attempt 2 attach 到**尚未回收的失败实例**（无新 session.start 审计、僵尸快照、240s 超时）；数分钟后同 id attach 才触发完整重建（审计 session.start → repo.clone → 会话就绪）。即「重试不是立刻重跑就成功」，失败实例回收是分钟级窗口 | 重试间隔 4s→45s；该轮实录摘录与回收后 probe 实证存档 `evidence/<run>/supplement-retry-window-observation.md`；修复后两轮 attempt 1 即成功（无自然重试样本，如实标注）；runbook 口径同步（§5） |
| e | r1 现场清偿：r1 的「二次 up 删 state」缺陷留下的泄漏 ns×3/容器×1/PV×3（run 20261106-132752-16402 与 20261106-143443-29143）逐个核验 owner 标签后删除，集群演练 ns/PV 清零 | 清偿记录在此；根因已由 §9.1 修复 |

### 9.9 r2 全量负面验证（改坏→红→手工恢复，未用 git checkout/restore/stash）

| # | 改坏点 | 变红/失效证据 | 恢复 |
|---|---|---|---|
| N1 | `#cloneFailureDetail` 改回先截尾后脱敏 | session-host-git 泄漏测试红（token 残片） | 手工恢复（cmp 备份逐字节一致） |
| N2 | 删外部预建 Pod + repoUrl 拒绝 | docker-backend 拒绝测试红（1.0s 快速失败） | 恢复 |
| N3 | 删 Session 的 cloneVerified 门 | session-host-git noverify 测试红 | 恢复（其间一次误用旧备份回退了 N1 的守卫修复，被泄漏测试当场抓住后重做——守卫真实生效的样本） |
| S1 | 删 up 的 state 门 | 对脏 state 放行并真实创建 registry 容器 | 恢复；清理演练放行的容器 |
| S2 | 归档必需文件守卫恒真（req 无条件计入） | 缺失文件被宣称「证据齐全: yes」并清场 | 恢复 |
| S3 | driver 的 result 初始化挪回 auth 后 | `ReferenceError: Cannot access 'result' before initialization`、attempt json 不落盘 | 恢复 |
| S4 | redact-stream 改直通 | 长 token 原样穿透（断言可失败） | 恢复 |

门禁：`npm run typecheck` 退出 0；改动测试单跑 `timeout 300 node --test --test-timeout=60000`（session-host-git 6/6、docker-backend 36/36、pod-template 20/20）；`npm test` 全量 **1049 pass / 0 fail / 0 skip**（r1 基线 1046 + 净增 3）。

### 9.10 r2 未解决风险（增量）

1. 45s 重试间隔对实例回收窗口的覆盖未获自然样本（修复后两轮 attempt 1 即成功，窗口未再现）；依据是回收后 probe 实证 + 审计归因，如实标注。生产等价处置（runbook §5）：等实例回收后再重试同会话，仍失败则新建会话。
2. metadata（169.254.169.254）四步归因在本地不可行（无可控监听端），维持 UNKNOWN 口径；真实云上的 metadata 面 external_blocked。
3. 生产集群（gVisor/生产 CNI/多节点/真实 ingress 标签）仍 external_blocked，同 §6.1。
4. mock-model 的脚本 turn 计数在 run 期间持久 —— `test` 重复运行时 phase1 会因脚本耗尽失败（「干净基线 = down 后重新 up」的既有口径不变，本轮 skip 分支保留现场的行为未变）。

## 10. 修复轮 r3（闭合 codex-k8s-e2e-round-3 五条，2026-11-06）

r2 交付经 codex round-3 审查判 changes_requested（五条）。本节逐条记录落地与实证（只写实测）。
**最终验收实跑（本轮收尾基线）**：`up && test` exit 0，**32 PASS / 0 FAIL / 4 SKIP**（metadata 逐目标
UNKNOWN，既定口径；较 r2 多的 1 个 PASS 即新增的 test/0c 认证挂起负控）。证据归档
`docs/k8s-e2e/evidence/20261106-160556-22315/`（新增 logs/driver-authhang-attempt1.json 与
logs/hang-server.log；MANIFEST「证据齐全: yes」；旧归档 20261106-151546-15827 已删除，
supplement-retry-window-observation.md 随迁）。本轮零产品代码改动（仅脚本与 .gitignore），
镜像未重建（digest 与 r2 相同：control-plane `sha256:4a588fdd9f…`、sandbox `sha256:07107b2558…`）。

### 10.1 P1 down context 三方校验前置到任何变更之前（脚本）

- `cmd_down` 最前（在停 port-forward、删 pid 文件之前）：校验 `kubectl config current-context`、
  `state.context`（state 存在时）与固定 CTX（orbstack）三者一致；任一不一致 → 非零退出，现场
  完整保留。state 存在但缺 context 行同样拒绝（无法核验 ≠ 视为一致）。
- 正控（真实切换 current-context）：`kubectl config use-context perimeter-e2e-context-drill`
  （临时 context，演练后删除）→ down → `E2E-FAIL: down 拒绝：current-context=…≠ orbstack`，
  exit 1；核验现场原样：port-forward 进程仍存活（kill -0 通过）、pid 文件在、registry 容器在、
  3 个 ns Active、state.env 完整（stage=test-done 在）。演练后切回 orbstack 并删除临时 context。
- 负面验证（改坏→红→手工改回，cmp 备份逐字节恢复）：两条校验 `|| fail` 恒真化为 `|| true`
  → 同场景（current-context=drill）down **完成全部删除**：registry 容器、3 个 ns（已删除并确认
  消失）、E2E_ROOT 全部清掉（RED，即 round-3 指认的守卫缺失失败场景）→ cmp 恢复后复测拒绝正常。

### 10.2 P1 首 stage 前失败可清理 + stage 读取容错（脚本）+ §9.1 失实记录更正

- 初始 state 落盘即写 `stage=init`（首个 `stage=registry` 追加前失败也有值可读）；`cmd_test` 与
  `archive_evidence` 的 stage 读取改为 `$( (grep … || true) | tail | cut )` 容错（缺失按 unknown
  继续清理/按「未运行该阶段」归档）。
- RED（修复前实测）：手工构造「registry 容器已创建但 stage 未追加」现场（state 无任何 stage 行 +
  带 owner 标签的 registry 容器）→ down **无声 exit 1**（set -e 崩在 archive_evidence 的
  `stage_now=$(grep|tail|cut)`，无任何报错输出）、容器残留、归档目录只有 logs/ 无 MANIFEST。
- GREEN（修复后同款现场）：down 不再崩溃 → 归档完整（MANIFEST 齐全）→ registry 容器删除、
  secrets/、render/、E2E_ROOT 删除 → DOWN-DONE exit 0（「registry 容器已创建但 stage 未追加」
  后 down 能清理容器与 state）。同款现场去掉 fixture transcript（归档不齐）→ DOWN-PARTIAL
  exit 1：容器已删、秘密目录已删、仅留恢复 state（state.env + logs）。
- **§9.1 更正（round-3 指认属实）**：§9.1 所记「stage 读取改为 || true 容错」在 r2 交付的文件中
  并未落盘（记录失实），r3 才实际落地；§9.1 的「context 不匹配」句同样与当时文件不符——r2 的
  down 只比较 state.context 与常量，未校验 current-context（§10.1 修复）。

### 10.3 P2 秘密清除统一收尾：一切 down 出口删 secrets/ 与 render/（脚本）

- render/ 视为含秘密目录（render/mocks.yaml 含 base64 IdP 私钥与 mock SCM Basic 凭据）。新增
  `down_secret_purge`：在 cmd_down 的 context 校验之后设 `trap … EXIT`——此后的一切出口（归档
  不齐、归属核验失败、资源删除失败、ns 超时、正常完成）都经同一收尾清除 secrets/ 与 render/；
  rm 失败时就地抹 values.txt 并打印 DOWN-SECRET-PURGE-FAIL（不宣称已清除）；正常路径在写
  MANIFEST 清理段前显式调用一次（确认语句只写实际完成的动作），EXIT trap 兜住 fail() 中途退出
  （幂等，二次触发为无操作）。
- E2E_ROOT 整体删除条件不变（归档齐全 + 资源清理成功 + PV 归零 + 秘密清除成功）；部分退出的
  恢复现场只剩 state.env 与脱敏 logs/（旧口径「E2E_ROOT 保留（不含秘密）」已废弃——不未经核验
  宣称不含秘密，只逐项陈述已删除的目录与保留的内容）。
- 演练：①归属核验失败出口——无 owner 标签的演练 ns + 含假秘密的 secrets/render → down 拒删该
  ns、exit 1，trap 兜住：secrets/、render/ 已删，只留 state.env + logs（GREEN）；修复前同款现场
  → secrets/、render/ 全部残留（RED）。②归档不齐出口——见 §10.2 GREEN 第二条（DOWN-PARTIAL
  且秘密目录已删）。资源删除失败/ns 删除超时出口未单独构造（会拖满 180s 超时窗口）；这些出口
  与 ①② 共用同一条 trap 收尾路径（fail()/return 1 都触发 EXIT trap），机制上无法绕过，如实标注。

### 10.4 P2 driver 有界超时：每请求 deadline + 统一期限前置（脚本内 driver）

- `httpJson` 每个请求设 `--req-timeout`（默认 15s）有界超时：到点 `req.destroy(err)` 销毁请求并
  reject，认证/CSRF「接受连接但不响应」不再永久等待；统一期限（240s）移到**首个网络操作之前**
  启动（旧实现在 WS 建立后才计时，认证挂起无界），finish 统一 clearTimeout。
- test/0c（新增断言）：本地 node 起「接受连接但不响应」的挂起服务器 → driver 打它 → 3s
  （--req-timeout 3000）自退 exit 1，attempt json 落盘且含「超时（3000ms 无响应，请求已销毁）」，
  外部 `timeout 30` 兕底不触发 → PASS（最终轮实跑 test/0c PASS 在案）。
- 负面验证（改坏→红→手工改回，cmp 备份逐字节恢复）：拆掉 httpJson 的 timer 与统一期限
  （恢复 r2 前形态）→ 同款挂起场景 driver **无界等待**（外部 timeout 30 才杀掉，exit 124），
  attempt json 不落盘（RED）→ 恢复后 3s 自退 + json 落盘（GREEN）。

### 10.5 P2 证据 gitignore：精确例外（.gitignore）

- `.gitignore` 在 `*.log` 后新增 `!docs/k8s-e2e/evidence/**/*.log`（优先采用例外方案，
  transcript 扩展名与全部引用不变）。
- 正控：`git check-ignore`（两 transcript）退出 1（不再忽略）；`git add -n docs/k8s-e2e` 待提交
  集含全部必需证据（up/test transcript、netpol、driver json、audit-verify、sandbox-pod、
  ns-pods）+ protect-*.err ×8 + supplement + MANIFEST + state.env.archive，共 22 文件全在集合。
- 负面验证：删例外行 → `git check-ignore` 命中（被忽略，守卫失效实证）→ 手工恢复 → cmp 一致。

### 10.6 r3 过程发现（非 round-3 清单项）

| # | 发现 | 处置 |
|---|---|---|
| a | `gpx_stale_denies` 与 stage 读取同款管道形态（`grep -c` 零匹配 rc=1 + pipefail）。机制级探针：bash 3.2 下 `set -e` 对「经 `$( )` 调用的函数体」不生效（顶层同款赋值退出、函数内同款赋值不退出且值正确落位），且 `run_driver` 只在 if 条件上下文被调用——实际不会崩溃，也解释了 r2 全量未触发的原因 | 不改（无实证缺陷，避免无差别防御性改动）；探针记录在此 |
| b | 用 `sed '/^write_driver() {/,/^}/p'` 提取函数会被 heredoc 内列首 `}`/`});` 提前截断（driver 与 mock 脚本多次踩中） | 演练提取改用下一函数定义行号定界 |
| c | 演练脚本 echo 中 `$RC（` 全角相邻再踩 r1/r2 已记录的字节坑 | 演练侧加花括号；脚本正文无同类新增 |

### 10.7 r3 验收门禁与清理核验

- `npm run typecheck` 退出 0；本轮零产品代码改动（仅脚本与 .gitignore），无新增/改动 TS 测试；
  `npm test` 全量 **1049 pass / 0 fail / 0 skip**（与 r2 基线同数，本轮无 TS 变更，实跑 133s）。
- 实跑序列：`up` exit 0（run 20261106-160556-22315，runtime_mode=fallback，crun handler 不被
  节点运行时支持的既有偏差）→ `test` exit 0（32/0/4）→ context 拒绝演练（现场原样）→ 守卫
  变异 RED down（错误 context 下完成全量删除，即 round-3 指认场景复现）→ cmp 恢复守卫 →
  current-context 切回 orbstack、删除临时 context → 终态核验：集群无演练 ns/PV、无演练容器、
  /tmp 下 E2E_ROOT 与全部演练目录删除、归档齐全且敏感扫描无命中。

## 11. W15：K8s 备份→恢复演练（k8s-backup-drill，2026-11-06）

### 11.1 目标与流程（`scripts/k8s-local-e2e.sh drill`，必须在 up && test 之后）

实证生产等价的备份恢复流程（runbook §4 的 K8s 落地形态），并顺带以 W14-r1 新镜像重跑 W13 主流程
（闭合“新审计入口未在集群重跑”缺口）。drill 沿用 W13 纪律：owner 标签、state 逐段追加、证据采集即
脱敏（case 分支管道同 up/test）、down 统一清理（drill 资源全部在演练 ns 内随 ns 删除）。

1. **drill/0 基线**：确认会话 durable 目录与审计文件在案；网关 Pod 内 `node scripts/audit-verify.ts`
   取审计链 lastSeq/链头（本轮 lastSeq=17，链头 `efeea5b9…`）；工作区文件 sha256 清单（排除 `.homes`）。
2. **drill/1 演练 PVC**：备份目标（2Gi）/ `restored-state`（10Gi，与生产同规格）/ 恢复负控目标（1Gi）。
3. **drill/2 负控备份**：网关运行中跑备份 Job → backup.ts 取不到 stateRoot 锁 → 固定类别拒绝
   `stateRoot 由活实例持有（网关未停止）`（Job 按 expect 失败成功退出，日志在档）。
4. **drill/3 停网关**：`scale --replicas=0` → 等 Pod 真正消失（stateRoot 内核锁随进程终止释放）。
5. **drill/4 备份**：一次性 Job（控制面镜像 digest 引用、restricted 同款安全上下文、与网关同
   UID/fsGroup=10001、只读根、drop ALL、无 SA token、backoffLimit 0）运行
   `node scripts/backup.ts`（state/workspace/audit 同一 PVC，备份出另有目标 PVC）；Job 内断言
   manifest.json 存在（BACKUP-DIR/BACKUP-MANIFEST-OK 标记行）并采集**备份时点**审计链元数据
   （BACKUP-AUDIT 行，作为恢复校验的锚点）。
6. **drill/5 负控恢复**：哨兵文件使目标 stateRoot 非空 → restore.ts 固定类别拒绝
   `非空，拒绝恢复（固定类别`（target_not_empty）。
7. **drill/6 恢复**：一次性 Job 运行 `node scripts/restore.ts` 到新建空 PVC（restored-state，布局与
   生产 PVC 一致：workspaces.state/workspaces/audit 同根），exit 0；随后 Job 内以**备份时点链头**为
   外部锚点跑 audit-verify（`--expected-head`），锚点一致 = 审计逐字节还原（本轮 lastSeq=17）。
8. **drill/7 切换**：JSON patch 只替换 live Deployment 里 name=state 卷的 claimName（仓库清单不动），
   scale 1 → rollout 就绪 → readyz 200（port-forward 重建）。
9. **drill/8 校验**：同会话 id attach durable 恢复（driver phase2，历史可读，逐 attempt json 在档）；
   工作区文件 sha256 逐一对照（diff 空）；Pod 内 audit-verify exit 0 且 lastSeq=20 ≥ 备份时点 17
   （恢复链已被 attach 续写）。

**最终验收实跑（本轮收尾基线）**：`up && test && drill` 脚本 exit 0 —— test **32 PASS / 0 FAIL / 4 SKIP**
（metadata 不可归因，既定口径；镜像为当前工作区 HEAD 构建：control-plane `sha256:57d35e26…`、sandbox
`sha256:f10a7040…`），drill **11 PASS / 0 FAIL**；`down` 归档齐全（MANIFEST「证据齐全: yes」）→
ns ×3 删除确认 → PV 归零 → secrets/render/E2E_ROOT 删除，current-context 仍为 orbstack。

### 11.2 发现的真实缺陷（含最小修复与前后证据；全部为演练脚本/镜像装配层，无产品安全语义变更）

| # | 发现（真实集群实证） | 最小修复 | 修复前证据 → 修复后证据 |
|---|---|---|---|
| 1 | **backup/restore CLI 不在控制面镜像**（.dockerignore 白名单只含 pi-env-patch/audit-verify；容器只读根补不了文件，备份 Job 直接 Cannot find module——W13 发现 4 的同型缺口） | `.dockerignore` 增 `!scripts/backup.ts`、`!scripts/backup-common.ts`、`!scripts/restore.ts`；Dockerfile 增三行 COPY（附注释）；tests/deploy-manifests.test.ts 钉住（Dockerfile COPY + dockerignore 白名单） | 修复前：镜像内 `node scripts/backup.ts` → 用法报错路径都走不到（文件不存在，docker run 实证）；修复后：usage 正常输出（见 §11.3 负面验证 N1/N2 守卫红） |
| 2 | **local-path 为 WaitForFirstConsumer，无消费者的新 PVC 不会 Bound**：drill 首版在 apply 后空等 `phase=Bound` 180s 必然超时失败 | 不空等 Bound；PVC 创建后仅核验资源存在，Bound 随首个消费者 Pod（备份/恢复 Job、切换后的网关）调度触发（Pod 会等卷就绪再启动） | 修复前：`E2E-FAIL: PVC perimeter-drill-backup 未 Bound`（首跑 drill 中断）；修复后：PVC 创建即过，Job/网关消费时正常 Bound |
| 3 | **恢复校验锚点取错时点**：restore 的审计锚点断言首版锚在 drill/0 基线链头，而 scale 0 的 drain 会向审计链写入新条目，备份时点链头已前进 → 锚点验证必败（restore Job failed：RESTORE-DONE 后 audit-verify `--expected-head` 不匹配非零退出） | 备份 Job 内采集备份时点审计链元数据（BACKUP-AUDIT 行），restore/切换后断言统一改锚到备份时点（lastSeq=17 与 drill/0 基线一致属本轮巧合——drain 恰未产生新条目，锚点机制不依赖该巧合） | 修复前：drill/6 `恢复 Job 异常（终态=failed，恢复后 lastSeq=解析失败 vs 备份前 16）`；修复后：恢复后审计链头与备份时点锚点一致（lastSeq=17） |
| 4 | **演练脚本两处断言自身缺陷**（负控与空清单形态误判，均为 drill 脚本非产品）：①负控备份断言要求 Job 终态 failed，而负控语义是“expect 失败后 Job 成功退出”→ 实际 succeeded 被误判 FAIL；②工作区空清单（见 §11.3 偏差 2）的对照断言只在 pre 端允许空、post 端残留 `[ -s ]` 恒失败且 diff 未落盘 | ①改为 succeeded + 固定类别文案 + GUARD-RC:1 三重核对；②对照改为纯 diff（0 文件对 0 文件一致即 PASS，diff 文件无条件落盘） | 修复前：drill/2 误报 FAIL、drill/8 误报 FAIL 且 diff 文件缺失；修复后：drill/2、drill/8 全 PASS，对照 diff 空在档 |
| 5 | **`$var` 紧跟全角字符在非 UTF-8 locale 下吃进变量名**（W13-r1/r2 已知坑，W15 新增代码复现：`$NEGCTL_PVC；` → `unbound variable` 中断 drill） | drill 新增段 12 处 `$var`+全角相邻统一加花括号；python 全文扫描确认 drill 段零残留 | 修复前：`line 2057: NEGCTL_PVC\ufffd: unbound variable`（drill 两次中断）；修复后：扫描零残留，drill 完整跑通 |

### 11.3 演练暴露的本地形态偏差（如实记录，不修产品）

1. **镜像无 git CLI**：backup/restore 的 manifest git 事实（gitHead/unpushed/dirty）在控制面镜像内
   优雅降级（spawnSync ENOENT → gitHead=null、unpushed=null、headMatches=true；restore 报告在档）。
   不阻塞备份/恢复与安全性；为补齐 git 事实而给控制面镜像装 git 会扩大供应链面（需重跑 W14 扫描
   门禁），不做为默认。若生产需要 git 事实，属部署决策（在恢复报告里如实为 unknown/null）。
2. **网关 PVC 的 workspaceRoot 实际为空清单**：kubectl 流形的代码工作区在沙箱 Pod 的 emptyDir
   （runbook §7 与 handoff 缺口表早已记录的“Pod 工作区未上 PVC”缺口），网关 PVC 侧只有 `.homes`
   （沙箱 HOME，凭据目录，**不入备份**由设计排除）。因此“工作区文件 sha256 一致”的对照对象是
   workspaceRoot 全部文件（本轮 0 文件，对照空对空一致）。**备份保护的是 durable state + 审计链 +
   workspaceRoot 元数据；沙箱 emptyDir 内的未推送改动不在本演练保护范围内**——这正是既有缺口表
   条目的实证，生产等价保护需先落 Pod 工作区上 PVC（范围外，维持 external_blocked 口径）。
3. **manifest 里会话的 workspacePresent=false**：与偏差 2 同源（备份里无 workspace 文件条目），
   restore 报告如实呈现，不虚构。

### 11.4 负面验证与测试门禁

负面验证（改坏→红→手工改回，未用 git checkout/restore/stash；恢复后 cmp 逐字节一致）：

| # | 改坏点 | 变红证据 | 恢复 |
|---|---|---|---|
| N1 | `.dockerignore` 删 `!scripts/backup.ts` 行 | deploy-manifests 35/36：`AssertionError: 构建上下文必须含备份 CLI` | cp 备份恢复，cmp 一致 |
| N2 | Dockerfile 删 `COPY scripts/backup.ts scripts/` | deploy-manifests 0/1（test-name-pattern Dockerfile）：COPY 断言失败 | 同上 |
| N3 | drill 脚本语法/字节坑修复后 `bash -n` 全程通过；三处实跑失败（§11.2 #2/#3/#4）都是真实集群暴露后按最小修复闭环，非注入 | 见 §11.2 各行“修复前证据” | — |

门禁：`npm run typecheck` 退出 0；改动测试单跑 `timeout 300 node --test --test-timeout=60000
tests/deploy-manifests.test.ts` → 36/36；`npm test` 全量 **1096 pass / 0 fail / 0 skip**（与 W14-r1
基线一致，断言加在既有 test 内净增 0）；新镜像 `scripts/container-smoke.sh` exit 0（SMOKE-PASS）；
`docker run --entrypoint node <镜像> scripts/backup.ts|restore.ts` usage 正常（CLI 在位）。

### 11.5 未解决风险与 external_blocked（增量）

1. **生产存储介质演练**：本演练在 OrbStack local-path（Delete 回收、单节点、WaitForFirstConsumer）
   上实证；生产 storageClass（加密/快照/备份介质要求）仍 external_blocked（对照 runbook §4 与
   control-plane.yaml 的【人工】注释）。
2. **沙箱 Pod 工作区在 emptyDir**（§11.3 偏差 2）：本演练不覆盖“沙箱内未推送改动的备份”，该缺口
   的修复（Pod 工作区上 PVC/快照）范围外，维持 handoff 缺口表口径。
3. **git 事实降级**（§11.3 偏差 1）：镜像内无 git CLI，备份 manifest 的会话 git 事实为 null；
   生产若依赖恢复报告的 unpushed/dirty 做放行决策，需先决策镜像是否携带 git。
4. 其余生产集群项（gVisor/生产 CNI/多节点/DNS）同 §6.1，维持不变。
