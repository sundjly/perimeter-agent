VERDICT: changes_requested

审查范围：工作区相对 HEAD 的 k8s-backup-drill 改动、未跟踪实现记录及新证据归档，对照 w15-all.md、common.md 与 handoff。未跟踪的 pi_durable_flutter_collaborative_architecture.md 不属于本工作包。仅写本报告；未改源码或测试，未执行集群演练、镜像构建、供应链扫描或变异验证。

问题列表：

1. **P1 — 新控制面镜像未提供对应的 W14 供应链复扫证据（阻断）。**
   - 文件:行：`deploy/control-plane.Dockerfile:46`；`docs/implementation/k8s-backup-drill.md:100`；`docs/supply-chain/2026-11-06/run-metadata.json:6`。
   - 问题：本包增加三个 CLI 并重建控制面镜像，但扫描产物未更新。现有 metadata 仍记录 09:22:23Z 扫描的镜像 ID `sha256:aba3b1fea821…`；只读 `docker image inspect perimeter-control-plane:smoke` 确认当前 ID 为 `sha256:80ba5159a5af…`，其 RepoDigest 正是演练归档中的 `sha256:57d35e265644…`，创建于 10:01:07Z。旧镜像的 gateExit=0 不能作为新镜像通过门禁的证据。本轮简报明确要求关注镜像变化后的 W14 复扫，runbook §10 也要求重建后重扫。
   - 失败场景：交付或后续发布沿用旧 SBOM/漏洞报告及通过结论，实际部署的新镜像没有与身份绑定的扫描证据。这里确认的是验收证据缺口，不是断言新镜像存在漏洞。
   - 建议修复：由实现者对本轮确切镜像运行既有 image-supply-chain.sh，归档 SBOM、漏洞报告、门禁结果与 imageIdentities；确认身份与演练镜像对应，同步实现记录/progress。扫描失败应如实记录并保持未完成，不能沿用旧通过结论。

2. **P2 — 实现记录声称修复前失败日志已归档，交付目录实际没有这些日志（非阻断文档问题）。**
   - 文件:行：`docs/implementation/k8s-backup-drill.md:89`（同类表述见第 68 行）。
   - 问题：N3 写“失败 transcript 与修复后 PASS 行均在归档中”，但所指 `20261106-180204-01581` 仅含最终成功的 drill transcript；未找到所述 PVC 未 Bound、restore 终态 failed、drill/2 与 drill/8 误报 FAIL 或 unbound variable 的原始失败记录。两个预期负控拒绝日志不等于这些修复前失败证据。
   - 失败场景：读者按证据索引复核前后变化时，只能看到修复后结果，却被告知修复前原始日志也在档。
   - 建议修复：有原始日志则补脱敏归档并给出准确路径；无法提供则改成“实现者过程记录，修复前原始日志未归档”，保留可核对的最终成功事实。

其余核对：

- Job 使用 UID/GID/fsGroup 10001、restricted 上下文、只读根、drop ALL、禁 SA token；源 PVC 可写符合 backup 取得内核锁及 SQLite 回退打开的实际需要。恢复目标为新 PVC，备份 PVC 写面用于报告；未发现产品授权/出口/审批策略放宽。
- 两个负控同时检查 Job 成功终态、CLI 非零退出标记和固定拒绝文案，意外接受会使该项 FAIL；不是按构造恒真的断言。新增 COPY/白名单断言直接检查实际文件内容；未因只读限制重做改坏验证。drill 记录 FAIL 后仍 exit 0 是沿用 W13 的显式约定，不能仅凭退出码判断验收，需核对 SUMMARY。
- 恢复锚点来自备份 Job 在网关停止后的源审计链，restore 以 expected-head 校验并对照 lastSeq；切换只 patch live claimName。新增资源在已登记且核验 owner 的演练 namespace 内，down 沿用 namespace 删除及 PV 回收确认。
- 归档实际支持 test 32 PASS/0 FAIL/4 SKIP、drill 11 PASS/0 FAIL、审计 17→20 和清理确认。workspace 哈希是空清单对空清单；runbook、实现记录及 progress 均明确沙箱 emptyDir 未推送改动不受保护，生产存储介质仍 external_blocked，未冒充工作区保护闭环。
- 归档凭据模式只读扫描未命中私钥或长 Bearer 明文；未持有原始随机秘密值，不声称独立完成按原值全量脱敏核验。集群及 container-smoke 结果来自交付记录，不是 reviewer 独立复跑。

独立验证：`npm run typecheck` exit 0；`node --test --test-timeout=60000 tests/deploy-manifests.test.ts` exit 0（36 pass/0 fail/0 skip）；`npm test` exit 0（1096 pass/0 fail/0 skip，133.4 秒）。
