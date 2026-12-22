# 文档索引

当前状态以 [implementation-progress.json](implementation-progress.json) 为准；需求与验收口径见 [handoff.md](handoff.md)。每个专题只保留当前实现记录和最终一轮评审。被后续轮次取代的中间修复记录、中间评审和旧方案已删除，原文保留在提交 `3eeaa57`（`git show 3eeaa57:<path>`）。保留文档中指向已删文件的链接均为历史引用。

## 规格与背景

| 文档 | 内容 |
|---|---|
| [handoff.md](handoff.md) | 企业化规格、铁律、阶段 S0–S7 与 P0 检查单 |
| [durable-rearchitecture.md](durable-rearchitecture.md) | Pi Durable 重构规格与 §9 实现记录 |
| [review-log.md](review-log.md) | F1–F19 及 Durable 重构阶段的评审记录 |
| [browser-code-agent-strategy.md](browser-code-agent-strategy.md) | 产品策略与路线图（2026-08） |
| [s0/](s0/) | 威胁模型、依赖与范围、S0 基准基线 |

## 任务原生系统（TNA）

[tna/README.md](tna/README.md)：运行方式、配置参考、所需网关设置与限制。

## 阶段实现与最终评审

| 阶段 | 实现记录 | 最终评审 |
|---|---|---|
| S0/S1 | [s0-s1-completion](implementation/s0-s1-completion.md)、[s0-benchmark-runner](implementation/s0-benchmark-runner.md) | [s0-s1-completion r2](reviews/grok-s0-s1-completion-round-2.md)、[s0-benchmark-runner r2](reviews/grok-s0-benchmark-runner-round-2.md)、[s1 r5](reviews/grok-s1-round-5.md)、[协调者 S1 审查](reviews/coordinator-s1-review.md)、[baseline](reviews/grok-baseline.md) |
| 测试执行器 | [bounded-test-runner](implementation/bounded-test-runner.md)、[bounded-runner-r47](implementation/bounded-runner-r47.md)、[docker-cleanup](implementation/docker-cleanup.md)、[docker-cleanup-fixes](implementation/docker-cleanup-fixes.md) | [bounded-test-runner r2](reviews/grok-bounded-test-runner-round-2.md)、[bounded-runner r3](reviews/grok-bounded-runner-round-3.md)、[docker-cleanup r3](reviews/grok-docker-cleanup-round-3.md) |
| S2 基线/容器 | [s2-baseline-commit](implementation/s2-baseline-commit.md)、[s2-container-foundation](implementation/s2-container-foundation.md) | [baseline-commit r2](reviews/grok-s2-baseline-commit-round-2.md)、[container-foundation r3](reviews/grok-s2-container-foundation-round-3.md) |
| S2 四眼审批 | [s2-four-eyes](implementation/s2-four-eyes.md)、[standalone 探针](implementation/s2-four-eyes-standalone.md) | [four-eyes r5](reviews/grok-s2-four-eyes-round-5.md) |
| S2 保护路径 | [slice-a](implementation/s2-protected-paths-slice-a.md)、[exec helper](implementation/s2-path-guard-exec-helper.md)、[SDK 侧阻碍](implementation/s2-path-guard-bootstrap-blocker.md)、[clone/init 缺口收口](implementation/s2-protected-paths-gaps.md)、[push 闸残余（W20-r2–r7）](implementation/protected-paths-residual.md)、[push 审批绑定（W22）](implementation/protected-push-approval.md) | [slice-a r6](reviews/grok-s2-protected-paths-slice-a-round-6.md)、[phase-b r2](reviews/grok-s2-protected-paths-phase-b-round-2.md) |
| S2 SDK 连接 | [session-pin](implementation/s2-sdk-session-pin.md)、[teardown](implementation/s2-sdk-teardown-continuation.md) | [session-pin r20](reviews/grok-s2-sdk-session-pin-round-20.md)、[teardown r2](reviews/grok-s2-sdk-teardown-continuation-round-2.md) |
| S2 敏感读/DLP | [r45](implementation/s2-sensitive-read-dlp-r45.md) | [sensitive-read-dlp r3](reviews/grok-s2-sensitive-read-dlp-round-3.md) |
| S2 SCM 授权 | [合同](reviews/s2-scm-scoped-grant-contract.md) | [scoped-grants r15](reviews/grok-s2-scm-scoped-grants-round-15.md)、[范围审计](reviews/continuation-scope-audit.md) |
| S3 恢复 | — | [lifecycle](reviews/grok-s3a-lifecycle-round-1.md)、[receipt](reviews/grok-s3b-receipt-round-1.md)、[crash](reviews/grok-s3c-crash-side-effects-round-1.md)、[backup-restore r2](reviews/grok-s3d-backup-restore-round-2.md) |
| S4 模型预算 | [s4-model-budget](implementation/s4-model-budget.md) | [s4a](reviews/grok-s4a-deadline-drain-round-1.md)、[s4b](reviews/grok-s4b-persistent-budget-round-1.md)、[s4c](reviews/grok-s4c-scoped-wiring-round-1.md) |
| S5 交互/token | [history](implementation/s5-history-pagination.md)、[tools-bounded](implementation/s5-tools-bounded.md)、[tools-paging](implementation/s5-tools-paging.md)、[token-benchmark](implementation/s5-token-benchmark.md) | [s5a r2](reviews/grok-s5a-history-pagination-round-2.md)、[s5b](reviews/grok-s5b-tools-bounded-round-1.md)、[s5c](reviews/grok-s5c-tools-paging-round-1.md)、[s5d r2](reviews/grok-s5d-token-benchmark-round-2.md) |
| S6 本地交付 | [s6-local-delivery](implementation/s6-local-delivery.md)、[s5d-s6 协调者验收](implementation/s5d-s6-coordinator-validation.md)、[image-supply-chain](implementation/image-supply-chain.md)、[s6-dev-vuln-fix](implementation/s6-dev-vuln-fix.md)、[local-soak-harness](implementation/local-soak-harness.md)（W18 本地 soak 工具与证据） | [s6 r1](reviews/grok-s6-local-delivery-round-1.md) |

## 运维与证据

- [operations/s6-runbook.md](operations/s6-runbook.md)：备份恢复、凭据轮换、发布回滚、SBOM 与漏洞扫描（§8）、镜像/vendor 扫描与发布前门禁（§10，W14）。
- [supply-chain/](supply-chain/)：镜像与 vendor 供应链扫描产物（SBOM、trivy 报告、门禁简表、run-metadata，按日期目录）。
- [operations/deployment.md](operations/deployment.md)：控制面容器化部署（W12）——镜像构建（含构建期 pi-env 补丁核验）/推送/digest 替换、Secret 清单、apply 顺序、公网出站白名单示例（`deploy/control-plane-egress.example.yaml`）、回滚与本机冒烟记录；§9 本地集群演练（W13，含 r1/r2 修复轮：资源归属与 state 生命周期、netpol 逐目标归因、runtimeClass 显式开关、证据归档与 down 收尾）。
- [implementation/k8s-e2e.md](implementation/k8s-e2e.md)：本机 K8s（OrbStack）集群级端到端实测（W13，k8s-e2e）——生产清单真实集群跑通（网关/kubectl 沙箱/clone/模型/审计）、集群层安全属性实测（netpol 逐目标归因/Pod Security）与发现修复（crun 不可用、subPath 目录化、audit CLI 进镜像、CA 轮换须重启；r1：repo-clone init 受信任 clone、资源 owner 标签、runtimeClass fail-closed 门；r2：state 生命周期、日志先脱敏后截尾、down 收尾删 secrets/render、外部 Pod+repoUrl fail-closed、cloneVerified 审计口径、快照窗口重试的实例回收窗口）；可复跑脚本 `scripts/k8s-local-e2e.sh`；证据归档 `docs/k8s-e2e/evidence/`（当前唯一归档 20261109-204029-03073，W16 起新证据替换旧归档）。
- [implementation/sandbox-workspace-pvc.md](implementation/sandbox-workspace-pvc.md)：沙箱工作区持久化（W16 + r1–r4，r5 口径统一）——每会话 workspace PVC（确定性命名+16位hex摘要、网关注解 session-id/repo-url-sha256 信任锚）、repo-clone remote.origin.url 核验复用（agent 可写标记已废弃）、协议面显式终止 session.end（owner 专属：停执行→删卷→durable 标记终止→attach 拒）、agent 侧 git safe.directory、空闲/终止回收边界、RBAC 逐动词扩 PVC、行为级 origin 测试与负面验证、集群实测（删 Pod 不丢未推送改动、复用不重新 clone、显式终止即删卷、agent git 实测；r2 终止竞态闸+意图先行持久化+terminationMessage 复用判定）+ r3（旧连接命令分派闸、意图写失败不摘表、释放失败同进程重试可达、删除确认统一墙钟 deadline）与已知限制（PVC 不在 backup.ts 范围等）。
- [operations/production-readiness.md](operations/production-readiness.md)：生产落地清单（W17）——上线所需能力逐项状态（done-local/external_blocked/accepted-limitation）、证据指针（实现记录/评审/归档/提交号）、解锁条件与责任方；涵盖身份/CSRF、审批与保护路径、沙箱隔离、网络出口、工作区 PVC 与快照、网关备份恢复、供应链与豁免到期日、模型计费对账、DLP 误报率、24h soak、S7 扩展、依赖基线。
- [soak/](soak/)：W18 本地 soak 压测证据（`evidence/<runid>/` 下 report.json + summary.md，绑定 runId/repoCommit；mock 通道口径与判读见 [implementation/local-soak-harness.md](implementation/local-soak-harness.md)）。
- [implementation/scaling-bottleneck.md](implementation/scaling-bottleneck.md)：W21 单节点瓶颈逐组件归因（吞吐平台 ≈29 prom/s 实测、审计 fdatasync 为最大可识别阻塞来源候选）。
- [implementation/audit-group-commit.md](implementation/audit-group-commit.md)：W23 审计批量落盘（group commit）——关键事件清单与逐条 fdatasync 承诺、普通事件可配置攒批与崩溃丢失窗口上界、production 默认窗口=0 的测量依据、四档复测与同日归因对照（20261113-w23-*）。
- [s5/](s5/)：S5 原始基准报告、最终统计报告与证据（`evidence/metadata.json` 绑定源码哈希）。
- [s6/evidence/](s6/evidence/)：SBOM、npm audit 原始报告、schema 校验与 metadata。
- [reviews/handoff-coverage.json](reviews/handoff-coverage.json)：handoff 条目覆盖表（round-40 历史条目 + 2026-10-22 补充）。
