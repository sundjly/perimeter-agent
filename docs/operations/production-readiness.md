# 生产落地清单（W17：production-readiness-closeout）

> 日期：2026-11-09 · 基点：main @ 2f65e74（W16 已提交） · 事实来源：仓库现有记录（docs/implementation/*.md、docs/implementation-progress.json、docs/reviews/*、证据归档），不臆造。

**状态口径**：

- **done-local**＝已本地实现＋实测（单测/本机集群演练/扫描门禁）；
- **external_blocked**＝等外部环境/凭据/审批，本地无法闭环；
- **accepted-limitation**＝如实披露的设计取舍或已知盲区，按现状接受。

| # | 能力 | 状态 | 证据指针（实现记录 / 评审 / 归档 / 提交） | 解锁条件 | 责任方 |
|---|---|---|---|---|---|
| 1 | 身份与 CSRF | done-local（缺真实 IdP 接入） | 生产 JWT（RS256/ES256＋JWKS fresh/maxStale 轮换）、`__Host-perimeter_session` Cookie、OIDC Authorization Code＋PKCE（测试 IdP）、持久吊销＋撤权断连；CSRF signed double-submit（`GET /auth/csrf`，HTTP 头/WS 子协议）——[s0-s1-completion](../implementation/s0-s1-completion.md)、[s1-csrf-token](../implementation/s1-csrf-token.md)、评审 [grok-s1-round-5](../reviews/grok-s1-round-5.md) | 客户提供真实 IdP 参数（issuer/audience/组映射）并联调 | IdP 管理员 |
| 2 | 四眼审批与保护路径 | done-local（残余 FS 面如实披露） | 独立 approver＋防自批、argsHash＋上下文快照（HEAD/policyHash/ACL＋dirty 工作区指纹）双重核验、`deny_reads`（B1）、出站 DLP 默认 block（B3）、SCM scoped grant（B2）、clone/init 流形＋通配符只读挂载——[s2-four-eyes](../implementation/s2-four-eyes.md)、[s2-approval-dirty-snapshot](../implementation/s2-approval-dirty-snapshot.md)、[s2-protected-paths-gaps](../implementation/s2-protected-paths-gaps.md)、提交 d7e3cb0/6ef42de | 残余 FS 面（launch 后新文件/硬链接）如需收口另立工作包；生产集群挂载验证见 #4 | 本项目 |
| 3 | 沙箱隔离（gVisor/RuntimeClass） | done-local（内核级隔离未得生产节点支持） | restricted 档、uid 10001、drop ALL、no-new-privileges、资源上限、Pod Security 准入拒绝实测；runtimeClass 模板 gvisor、crun 本机不支持时 `PERIMETER_SANDBOX_ALLOW_NO_RUNTIME_CLASS=1` 显式开关＋告警——[prod-deploy](../implementation/prod-deploy.md)、[k8s-e2e](../implementation/k8s-e2e.md)、提交 4de037c/3698052 | 生产节点 runtimeClass 支持（gVisor 等内核级隔离） | 客户平台团队 |
| 4 | 网络出口（netpol/CNI/metadata） | done-local（本机集群实测；生产 CNI external_blocked） | NetworkPolicy 生成＋漂移守卫；W13 netpol 逐目标四步归因（拒绝面全阻断、放行面可用、metadata 4 面 UNKNOWN=无可控监听端如实记录）；egress 白名单示例 `deploy/control-plane-egress.example.yaml`——[k8s-e2e](../implementation/k8s-e2e.md)、归档 [docs/k8s-e2e/evidence/](../k8s-e2e/evidence/)、提交 3698052 | 生产 CNI 的 DNAT 后 netpol 语义、metadata IP 可控监听端、DNS/IPv6 策略验证 | 客户平台团队＋安全团队 |
| 5 | 工作区 PVC 与快照备份 | done-local（生产存储 external_blocked） | W16 每会话 workspace PVC：确定性命名＋归属注解信任锚、复用判定=init terminationMessage、空闲只删 Pod、显式终止即删卷；卷不在 backup.ts 范围（披露）——[sandbox-workspace-pvc](../implementation/sandbox-workspace-pvc.md)、归档 evidence 20261109-212116-05578、提交 2f65e74 | 生产 storageClass/加密与卷层快照（VolumeSnapshot 属部署侧） | 客户平台团队 |
| 6 | 网关状态备份恢复 | done-local（生产介质 external_blocked） | W15：backup/restore CLI 进控制面镜像；停网关负控、备份时点审计锚、恢复后链头一致、同会话 durable 恢复＋工作区 sha256 对照（drill 11→17 PASS）——[k8s-backup-drill](../implementation/k8s-backup-drill.md)、评审 [codex-k8s-backup-drill-round-2](../reviews/codex-k8s-backup-drill-round-2.md)、提交 fa522fa | 生产 storageClass（POSIX 锁语义的本地盘/块存储）确认 | 本项目＋客户平台团队 |
| 7 | 供应链（镜像/vendor SBOM、豁免到期日） | done-local（签名/仓库准入 external_blocked；vendor 具名 partial） | W14 镜像与 vendor SBOM（syft/trivy digest 锁定、零特权扫描）、门禁（CRITICAL/可修 HIGH 非零退出）、npm 真修复（删 npm 工具链）；allowlist 4 条 expiry 2027-02-06 统一复核；W16-r4 门禁绑定最终镜像（ImageID/RepoDigest/演练 MANIFEST 三方一致）——[image-supply-chain](../implementation/image-supply-chain.md)、归档 [docs/supply-chain/2026-11-09/](../supply-chain/2026-11-09/)、提交 07b04a3/2f65e74（W16 演练与扫描绑定见 `2f65e74:docs/supply-chain/2026-11-09/`；当前目录为 W17 新构建扫描，未跑集群演练） | 镜像签名（cosign/KMS）与镜像仓库准入策略；allowlist 2027-02-06 到期前复核（漏洞仍在则续期，已消除则删除）；vendor 升级 pi-env 时复扫并复核覆盖边界 | 安全团队＋本项目 |
| 8 | 模型通道与计费对账 | external_blocked | 持久 budget-ledger、原子 reserve→settle/release、分段 deadline、usage_unknown 保守保留＋对账接口；模型目录价格仍 0、未接供应商真实账单——[s4-model-budget](../implementation/s4-model-budget.md)、提交 6b46a89/808e31f/d04d4d9 | 获批真实模型通道（DPA/区域/零留存证据）＋真实价格表与商业账单对账 | 模型供应商与财务 |
| 9 | DLP 误报率 | done-local（真实流量基线 external_blocked） | 生产默认 block（B3）：上游副作用前整 body 扫描，高置信凭据 403 且上游零调用；对照集覆盖历史误报源（commit SHA/base64/UUID/占位符）——[s2-sensitive-read-dlp-r45](../implementation/s2-sensitive-read-dlp-r45.md)、评审 [grok-s2-sensitive-read-dlp-round-3](../reviews/grok-s2-sensitive-read-dlp-round-3.md) | 真实流量误报率/漏报率基线（获批低敏场景可先 audit 模式观测） | 安全团队＋本项目 |
| 10 | 24h soak | external_blocked |  bounded runner/串行全量与本地演练有界稳定（npm test 1173/0/0，r1 后实测）；W18 本地 soak 工具与本地实测（r1 证据）：mock 通道 N=8×30min 实跑满（7595/7595 prompt、1893 游标重连、0 rejection/exception/错误、首 token p95 122ms 仅管道开销参考、重连可操作 p95 64ms、heap 去预热斜率 +25.5KB/min≈0、fd −0.015/min、RSS +2.05MB/min 超默认阈值判 FAIL——归因 sqlite/WAL 原生缓存与分配器滞留为**待验证假设**（末 5min 斜率 0.23MiB/min 明显趋缓但非零，不排除泄漏），阈值取舍交 owner）；判定含错误/丢任务/清理失败/硬上限恒定 FAIL 判据——[local-soak-harness](../implementation/local-soak-harness.md)、[handoff.md §8](../handoff.md)；建议 SLO 仍未在真实（或准生产）环境实测，不承诺 | 真实（或准生产）环境长时程 soak：无未处理 rejection、资源无持续增长 | 客户平台团队＋本项目 |
| 11 | 水平扩展（S7） | accepted-limitation（单实例） | 单实例 SQLite（内核级独占锁 kernel-lock）、gateway replicas=1＋Recreate；会话归属/fencing/调度未做。W18 补本地单节点梯度测量（mock 通道 N=1/4/16/32 各 3min：吞吐 0.56/2.16/8.25/15.49 prom/s、首 token p95 27/73/151/298ms，拐点在 N=16→32；**瓶颈具体组件未定位**——网关事件循环/模型通道/驱动/宿主资源皆可能，无逐组件归因数据；驱动与网关同进程同宿主会把饱和点测得偏早，仅本地形态参考基线，不替代生产拓扑复测）——[local-soak-harness §6.2](../implementation/local-soak-harness.md)、[state-lock 见 prod-deploy](../implementation/prod-deploy.md)、[handoff §7 S7](../handoff.md) | S6 门禁达成＋单节点瓶颈测量证据后启动 S7（本地梯度为参考输入，生产拓扑复测仍需） | 本项目＋客户平台团队 |
| 12 | Node/依赖基线 | done-local | Node ≥22.19（Pi 包 engines 声明 22.19）；运行时依赖白名单 `ws`/`yaml`＋四个精确锁定 1.1.0 Pi 包、运行时依赖守卫；dev `fast-uri` override 至 3.1.9、SBOM 0 发现——[s0/dependency-and-scope](../s0/dependency-and-scope.md)、[s6-dev-vuln-fix](../implementation/s6-dev-vuln-fix.md)、提交 079cd53 | 升级前先读 CHANGELOG 再跑全量测试＋复扫门禁；22.18 以下不做兼容承诺 | 本项目 |

## 汇总

- **本地已闭环（done-local）**：身份与 CSRF 机制、四眼审批与保护路径、沙箱安全属性、本机集群出口实测、每会话 workspace PVC、网关状态备份恢复、供应链扫描与门禁、依赖基线。
- **等外部（external_blocked）**：真实客户 IdP、生产集群（生产 CNI/存储介质/gVisor runtimeClass）、镜像签名与仓库准入、真实模型通道与账单对账、DLP 真实流量基线、24h soak。
- **如实接受的取舍（accepted-limitation）**：bash 无路径语义（词法策略＋FS 只读挂载兜底，硬链接残余）、workspace PVC 不在网关备份范围（部署侧快照）、单实例（S7 未启动）、vendor SBOM 只覆盖已发布包版本。
- 上线放行仍以 [handoff.md §5 P0 检查单](../handoff.md) 与客户安全负责人具名批准为准；本清单只汇总仓库内证据，不替代外部验证。
