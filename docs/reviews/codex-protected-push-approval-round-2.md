VERDICT: approve

# W22 protected-push-approval 第二轮只读评审

评审对象：main @ 930f193 的当前未提交改动；日期：2026-11-13。第一轮 P2 已闭合，本轮未发现阻断问题或未经审批误放路径。仓库唯一写入为本报告，未修改源码、测试或供应链产物；测试产生的临时目录已清理。

## 第一轮 P2 复核

- `src/gateway/push-approvals.ts:209` 在去重和容量判断前执行过期 pending 扫描；过期记录转为 expired，可被全局容量逻辑淘汰。`listPending` 独立按 `now >= expiresAt` 过滤，不必等下一次创建才能隐藏过期条目。
- 本轮 stdin 探针直接导入真实 PushApprovals，保留默认全局容量及默认租户上限，仅注入时钟并设 TTL=60000：同 facts 连建 1000 次始终返回同一 ID、size=1；同租户累积 64 条不同 facts 后新增被拒，同租户另一个会话也被拒，另一个租户仍成功创建。推进时钟 24 小时后，旧 pending 不出现在快照，同内容得到新 pending ID。
- 另以四个租户各建 64 条不同 facts，实际占满默认 256 条；第五租户在未过期时被全局容量拒绝，推进时钟 24 小时后成功创建，size 仍为 256。第一轮“过期后永久占满”的探针已不能复现。多租户共同耗尽全局容量仍会拒绝新建，这是有限总容量的现有边界，不能把隔离表述为无限容量保证。
- 去重比较 session、repo、policyHash、全部 refs 的数量及每项 refname/upstreamOid/newOid、全部路径的数量及逐项值。生产 facts 来自扫描器排序后的全部命令和命中路径；数组顺序不一致最多导致多建 pending，不会误复用。探针逐一改变 repo、policyHash、路径、refname、基线 OID、新 OID、增加 ref，均得到不同 ID；既有测试另覆盖少 ref、跨会话等失配。去重仅针对 pending，不能复用已批准或已消费记录，也不延长旧条目的有效期。
- 租户配额的实际语义是同租户跨会话共享 64 条：同租户成员能够挤占彼此新建审批的额度，既有相同 pending 仍可返回，已有 allow 的消费不受 pending 配额影响。作为本轮允许的租户级隔离方案可以接受；文档已写明共享配额，文案精确性建议见下。
- sweep 只转移 pending，不改 allow；容量淘汰允许删除非 pending（包括 allow），只会使重试无法匹配。consume 独立检查有效期，本轮在 allow 到期并触发 sweep 后消费仍为 null。create/sweep/decide/consume/dropSession 均无异步交错点，未发现新增竞态；consume 在同步段中先匹配再标记 consumed，第二次消费为 null。
- `dropSession` 按 sessionId 精确删除该会话全部状态记录；探针及现有测试验证另一会话保留并可审批。网关显式 session.end 与空闲回收两处均已接线。接线本轮为静态核查，未额外构造空闲回收全栈实验。

## 安全回归

- 放行仍先完整扫描，只有 protected-paths 拒绝进入审批分支，其余失败类别硬拒。审批绑定 repo、policy、ACL、完整 ref 三元组及路径子集，基线移动、新内容、增减 ref 均不能沿用旧 allow。
- 会话命令层保留资源授权和 approver 角色门；registry 保留 requester/principal 四眼、system 禁止代批、过期和 policy/ACL 失效、allow 先审计成功再落状态。新增去重及回收未改变这些裁决。
- 内部端点仍以同源 internalToken Bearer header 认证，拒绝 query；身份从活会话登记和 owner 表取得，审批 ID 不参与消费匹配。沙箱网络隔离与代理不暴露审批端点的断言通过；通道不可用仍硬拒。
- 单次消费、审批重放、伪造 ID、路径子集和完整 refs 失配测试通过。消费发生在上游转发前，转发失败会耗掉审批，仍属既有保守语义。未新增两次真实 git push 的并发实验；原子性结论同时依赖同步实现核查。

## 本轮验证

- `GIT_TERMINAL_PROMPT=0 timeout 600 npm run typecheck`：exit 0。
- 同一环境与 `timeout 600`、`node --test --test-timeout=60000` 下，push-approval、deploy-manifests、push-gate、gitproxy、four-eyes 五个文件合计 150/150 通过，自然退出（约 50 秒）；gitproxy-receive-pack 单跑 13/13 通过。合计 163 pass、0 fail、0 skipped、0 cancelled。命令最初另列了不存在的 `tests/receive-pack.test.ts`，Node 未将其计为测试；已通过上述正确文件名补跑。
- 两组 stdin 独立探针均通过，未落盘。未运行全量长测、未改坏源码进行负面验证；文档中的历史全量及破坏性验证记录未算作本轮实测。
- W22 测试文件实际构成为 13 unit / 6 真实 git+HTTP（stub registry）/ 1 静态断言 / 1 真实 Gateway 全栈，共 21 项，与实现记录一致。“语义复用 approvals.ts 规则、独立实现”的描述也与独立 Map 状态机一致。
- 本地 `docker image inspect perimeter-control-plane:smoke` 为 `sha256:8ce8c9b26c6d40e0294bbfd626fff650cba73e312baabc27e38b3bbd9d5ca820`，与 2026-11-13 run-metadata.imageIdentities 及 Trivy Metadata.ImageID 完全一致；run-metadata.gateExit=0，summary 为 PASS、豁免命中 4 条。容器 SMOKE-PASS 为实现方文档记录，本轮未重建镜像或重跑容器冒烟/供应链扫描。
- 结束时未发现测试 node、mock-model、git-http-server、gitproxy-child、git/helper/sleep 残留，包含 PPID=1 核查。监听 node 仅存量 7265。pa-/pg-/pushgate- 无本轮残留；既有 gitproxy/four-eyes 测试遗留的 51 个本轮临时目录已按精确创建时间窗清理，未清理历史目录。`web/escaped-test-link.txt` 不存在；协调者已有轮询 shell/sleep 未触碰。

## 非阻断文案建议

- `docs/implementation/protected-push-approval.md:53` 的“不阻断其他租户/会话”过宽，建议改为“单个租户不能独占默认全局 pending 容量；同租户会话共享配额，仍受全局总量约束”。相同表述亦见 registry 注释。紧随其后的“同租户跨会话共享配额”和全局上限说明已披露实际行为，因此本轮不阻断批准。

结论：批准。第一轮租户可触发的过期 pending 永久耗尽问题已修复，安全放行条件未见退化。
