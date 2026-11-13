VERDICT: changes_requested

# W22 protected-push-approval 第一轮只读评审

评审对象：main @ 930f193 的当前未提交 W22 改动；日期：2026-11-13。本轮唯一写入为本报告，未修改源码、测试及供应链产物。

## 阻断问题

### P2：过期 pending 永不回收，单个租户可以耗尽全局审批容量

- 位置：`src/gateway/push-approvals.ts:169`（容量淘汰只考虑 `status !== "pending"`）；`src/gateway/push-approvals.ts:148`（快照仍列出过期待审批）。
- 失败场景：租户反复推送同一个保护路径提交。每次未匹配到 allow 都会经真实代理通道调用 `create`，无去重地新增 pending。默认全局上限为 256；第 256 条后，其他会话、其他租户的合法推送也无法生成待审批。即使所有条目早已超过 30 分钟 TTL，仍保持 pending，容量不会恢复；会话销毁也没有回收接线。攻击者无须知道 internalToken 或获得审批角色，仅需正常的会话推送权限。现有已批准记录仍可消费，普通路径推送也不受影响，但新增保护路径审批被全局阻断。
- 本轮复现：直接导入真实 `PushApprovals`，使用默认容量、TTL=60000、注入时钟；同一 facts 连续创建 256 次，时钟推进 24 小时后，另一 session/tenant 的 `create` 仍抛“记录已满”，原 session 的 `listPending` 仍返回 256 条。探针通过 stdin 执行，未落盘。
- 建议：容量判断前将过期条目转为终态并回收；对同一会话的相同待决 facts 去重，并设置会话或租户容量限制，避免一个租户占满全局配额。补充“重复重试不无限增长”“TTL 后容量恢复”“租户 A 饱和不阻断 B”的行为测试。单纯增加全局上限不能解决该问题。

## 其余安全核查

- 放行仍先完整执行 W20 扫描，仅 protected-paths 拒绝类别进入审批分支；其他扫描失败仍硬拒。refs 覆盖全部推送命令并排序，绑定 advertisement 的当前 OID、新 OID、refname；消费核对 session、repo、policy、ACL、有效期、完整 refs 和路径子集。审批 ID 不参与匹配。单条记录的查找和标记 consumed 没有 await，单进程内无并发消费窗口。
- approve 复用会话命令入口的资源授权和 approver 角色门，并绑定本会话 ID；registry 再检查 requester/principal 自批、system、policy/ACL 和期限。allow 先成功写审计再落状态。实现是独立 Map 状态机对既有 approvals.ts 规则的复制，并未调用既有 Approvals 类或共享裁决函数；文档应准确区分“语义复用”和“实现复用”。本轮未发现由该分离直接导致的误放路径。
- 内部端点只接受配置的 internalToken Bearer header，拒绝 query；服务端从活登记及 owner 表解析身份与 ACL，不采用请求体自报 principal/tenant。代理不暴露审批端点；部署网络策略同时约束沙箱出口和网关入口。两端 internalToken 来自同一 Secret 引用；通道异常返回无匹配并硬拒，未见 token 写入新增响应或审计。
- principal/tenant 存入记录，但 consume 未直接比较二者；当前依赖服务端 session 登记、repo 和 ACL 版本的约束。未发现当前正常会话生命周期中租户可改变这些权威映射并复用审批的路径。
- 网关内存 registry 重启丢失只导致拒绝。主清单三个 Deployment 均为单实例 Recreate，符合当前单写拓扑。消费发生在上游转发之前；转发失败、超时或崩溃会耗掉审批，须重新审批。实现文档已说明该保守窗口。
- 新增 403 与审计内容为 repo、审批索引、审批人及有限命中路径，未见新增凭据回显。

## 本轮验证与证据范围

- `timeout 600 npm run typecheck`：exit 0。
- `GIT_TERMINAL_PROMPT=0 timeout 600 node --test --test-timeout=60000 tests/gitproxy-push-approval.test.ts tests/deploy-manifests.test.ts`：54/54 通过，0 fail，自然退出。
- 同样的超时与禁交互环境下运行 `gitproxy-push-gate`、`gitproxy`、`receive-pack`、`four-eyes` 四个测试文件：91/91 通过，0 fail，自然退出。未运行全量长测。
- 新增 16 项实际为 8 项 unit、6 项真实 git + HTTP/stub registry、1 项静态网络策略/代理端点断言、1 项真实 Gateway 全栈。不能将全部 16 项称为真实 git 链路。基线移动、多/少 ref、新 OID 的真实链路有拒绝及上游状态断言；全栈验证事件、角色门、审批放行及双侧审计。重放主要通过 consume HTTP/单元测试验证；没有两次真实 git push 的并发竞态用例，单次消费原子性本轮另以同步实现核查。
- 文档记录的三组负面验证涉及 refs 匹配、消费标记和忽略通道结果，破坏点与现有断言相符。本轮遵守只读约束，未再次改坏源码；未将该历史记录算作本轮实测。
- 本地 `docker image inspect perimeter-control-plane:smoke` 的最终 ID 为 `sha256:ac8a9beafa1b30064ad92dadc6d909ca347e2737ffac10e90e715d7c3d23b8e1`，与 2026-11-13 run-metadata 及 Trivy Metadata.ImageID 一致，gateExit=0。SBOM 的根组件标识为归档摘要，未直接包含该 ImageID，其关联依靠同批扫描元数据。实现记录声明最终镜像 SMOKE-PASS；本轮未重建镜像、重跑容器冒烟或集群演练。
- 测试结束后未发现本轮 mock-model、git-http-server、gitproxy-child、测试 node、git/helper/sleep 残留（包括 PPID=1）；系统临时目录下没有 pa-*、pg-*、pushgate-* 测试目录，`web/escaped-test-link.txt` 不存在。监听检查只命中存量 node 端口 7265；协调者原有轮询 shell/sleep 未触碰。

结论：未发现保护路径未经批准被放行的已证实漏洞；上述租户可触发的全局审批容量阻断需要修复后复审。
