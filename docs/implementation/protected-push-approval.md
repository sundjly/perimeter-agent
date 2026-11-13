# W22：protected-push-approval（保护路径推送的审批绑定）

> 日期：2026-11-13 · 基点：main @ 930f193（W21）。闭合 W20 交付时如实声明的首项残余
> （protected-paths-residual.md「KISS 取舍」节：合法修改保护路径的推送永远推不出去）。
> KISS：最小形状 = 拒绝响应携带精确 OID 集 → 人工四眼批准该集合 → 重试放行；语义复用
> approvals.ts 规则与既有审批事件协议，不另造一套审批机制（**独立实现**，见 §1.2）。
> r2（2026-11-13）：闭合 codex round-1 P2（docs/reviews/codex-protected-push-approval-round-1.md：
> 过期 pending 永不回收，单租户可耗尽全局审批容量）——过期回收/同会话同 facts 去重/
> 单租户 pending 上限/会话销毁回收，见 §1.6、§3、§5、§6。

## 1. 目标与语义

1. **命中仍 fail-closed，但生成绑定精确内容的待审批记录**：闸命中通配符 deny 时本次推送
   上游零写入（W20 语义不变），同时生成一条待审批记录，至少绑定 (sessionId, repo, 每条
   ref 命令的 refname + 上游当前 OID + newOid, 命中路径清单, policyHash)；git 客户端收到
   的 403 响应体携带审批 ID 与简短指引（git CLI 不渲染 403 body 是既有残余，审计与操作面
   为权威——W20 §2 第 2 条不变）；审计留痕。
2. **审批走现有四眼机制**（语义复用 `src/runtime/approvals.ts` 规则，**独立实现**：本
   registry 是独立的 Map 状态机，未调用 Approvals 类或共享裁决函数——存储域不同，见 §1.6）：发起者
   （会话 owner/agent）不能自批（actor 与 requesterPrincipal 双重比对 + 自动化身份禁批）；
   批准者须具备现有 `approver` 角色（approve 命令层同一角色门）；有过期时间（默认 30min，
   可配 1min..24h）；policy/ACL 变化使其失效（裁决与消费时与当前值比对）。前端/协议零
   改动：复用 `approval.request` / `approval.resolved` 事件与 `SessionView.approvals` 视图，
   push 审批以 `tool: "git.push"` 形态出现在同一审批托盘。
3. **重试放行条件全部满足才放行**：存在已批准且未过期未失效未消费的记录；本次推送的
   (repo, 全部 ref 命令三元组 refname/上游当前 OID/newOid) 与记录**完全一致**（上游基线
   已移动、多推/少推任何 ref、newOid 不同 → 失配 → 按 W20 原逻辑拒绝并可生成新待审批）；
   命中路径集不超出已批集合；**单次使用**（网关在同一同步段内原子完成「查找已批记录 →
   匹配 → 标记 consumed」，重放拿不到第二份）；**扫描仍完整执行**（审批不跳过资源上限与
   fail-closed 校验——只把「命中保护路径」这一项由拒绝改为放行；扫描在任何放行判定之前
   已经完整跑完，包括历史枚举、越限检测与全部预算约束）。
4. **跨进程通道**：gitproxy 与网关是不同 Pod（`deploy/control-plane.yaml`，均 replicas=1
   + Recreate）。通道完全复用既有 registry 模式：gitproxy 以同一 internalToken（仅
   header，production 拒 query）POST 网关 `/internal/git/push-approvals`（创建待审批）与
   `/internal/git/push-approvals/consume`（原子匹配+消费）。审批状态的唯一权威在网关侧
   进程内 registry（`src/gateway/push-approvals.ts`，内存 Map）；gitproxy 侧无状态、不落
   盘审批。**沙箱不可伪造/写入审批存储**：netpol 默认 deny 下沙箱出口只有 git-proxy 与
   model-gateway 两个 8080 服务（`src/deploy/netpol.ts` 由 policy egress 名单生成），到
   网关无网络路径；gitproxy 只暴露 git 端点 + healthz，无审批端点；通道认证是 internal
   Token（部署 Secret），审批 ID 只是人工索引——**放行依据是服务端记录与内容匹配 + 原子
   消费，而非客户端提供的任何 ID**（消费请求体不含、也不存在可用的 ID 旁路）。
5. **不改 W20 语义**：资源上限、进程组收束、fail-closed 类别、未命中推送路径的行为全部
   不变；审批通道未配置（`PERIMETER_GITPROXY_APPROVALS_URL` 缺省）时命中保护路径维持
   W20 硬拒（部署面已默认配置）。
6. **容量与回收（r2，闭合 round-1 P2：单租户可无界堆积耗尽全局配额）**：
   - **过期回收**：创建前先把过期 pending 转终态（expired，广播 `approval.resolved` 关闭
     托盘条目）——过期记录让出容量、退出去重与快照（快照/listPending 也不列出已过 TTL
     条目；decide 对过期记录仍按 approvals.ts「过期即拒」收束）。
   - **同会话同 facts 去重**：同一会话相同待决 facts（repo+policyHash+全部三元组+路径集）
     去重，重复重试返回既有 pending ID（不新增记录/事件/审计，容量不被重复重试消耗）；
     facts 不同或旧 pending 已过期则新建。
   - **单租户 pending 上限**（缺省 64，可配 1..10000）：一个租户可开多会话，占满自己的
     配额即拒绝创建（拒绝方向安全）；单个租户不能独占默认全局 pending 容量，同租户会话共享配额，仍受全局总量约束。
   - **全局上限**：256 不变；满时先淘汰最旧已终态记录，无终态可淘汰 → 拒绝创建。
   - **会话销毁回收**：session.end 摘表与空闲回收两处接线 `dropSession`——回收该会话全部
     记录（待审批先广播 resolved 再删；已终态记录随会话死亡一并清除：消费匹配依赖活会话
     登记，死会话记录不可能再被消费）。
   - 容量拒绝在 gitproxy 侧表现为通道失败（非 200）→ 维持 W20 硬拒（fail-closed）。

## 2. 绑定与匹配的精确定义

- **三元组**（`src/gitproxy/push-gate.ts` `PushRefTriple`）：`{refname, upstreamOid,
  newOid}`。`upstreamOid` = 命中时上游 advertisement 里该 ref 的当前 OID（上游无此 ref =
  全零；即「上游基线」，基线移动即失配）；`newOid` = 命令目标（删除命令 = 全零）。三元组
  覆盖**全部** ref 命令（含删除），按 refname 排序后参与记录与重试比对（逐字节确定）。
- **绑定字段**：sessionId、repo、policyHash（与 protectedGlobs 同源的 policy 文本 sha256，
  两端各算各的同一份 ConfigMap 文件）、三元组集、命中路径集（原始形态，≤200 条）。
- **消费匹配**（`PushApprovals.consume`）：sessionId + repo 精确；status=allow 且未过期；
  refs 深相等（条数/顺序/逐字段）；facts.policyHash == 记录 == **网关当前 policy 哈希**
  （裁决与消费时鲜取，ConfigMap 原地换策略即失效）；currentAclVersion == 记录 aclVersion
  （登记消失/换权即失效）；命中路径 ⊆ 已批路径。全部满足才在单同步段内标记 consumed。
- **四眼裁决**（`PushApprovals.decide`，approve 命令层已过 approver 角色门）：requester
  ≠ actor；requesterPrincipal ≠ approverPrincipal；自动化身份（system）禁批；policy 变化
  → invalidated；acl 变化/登记消失 → invalidated；请求者资源门失效 → expired；过期 →
  expired。**allow 先审计成功再落状态**（审计失败 → 保守 invalidated，绝不留可用 allow），
  与 approvals.ts 铁律同序。ACL 变化使在途审批失效是**有意行为**（复用 approvals.ts：
  「会话成员权限已变更」）——部署流程上应在推送前确定审批人名单（先 share 后推送）。

## 3. 改动文件

| 文件 | 变更 |
|---|---|
| `src/gitproxy/push-gate.ts` | protected-paths verdict 增加 `refs: PushRefTriple[]`（全部命令三元组，advertisement 当前 OID，排序确定） |
| `src/gitproxy/push-approval.ts` | 新增：通道客户端（`PushApprovalChannel` 接口 + `httpPushApprovalChannel`：internalToken 仅 header、单次 2s 预算、响应形状最小校验，任何失败/异常 → null = 通道不可用，fail-closed） |
| `src/gitproxy/server.ts` | 配置 `pushApprovals {url, policyHash}`（ctor 校验：无 query http(s) 绝对地址、64 hex、必须同时有 registry——internalToken 同源）；命中保护路径分支：先原子「匹配已批 + 消费」→ 命中即审计放行并 fall through 到既有转发（扫描已完整执行）；否则创建待审批 → 403 响应体携带审批 ID/有效期/指引；通道不可用 → 维持 W20 硬拒并注明；入口 `PERIMETER_GITPROXY_APPROVALS_URL`（可选；配置而缺 policy 文件 → fail-fast；policyHash 与 protectedGlobs 同源计算） |
| `src/gateway/push-approvals.ts` | 新增：网关侧审批 registry（内存 Map；**语义复用 approvals.ts 规则，独立实现**：状态机词表 + consumed、四眼铁律、过期、policy/ACL 失效、allow 先审计、approval.request/resolved 事件；`consume` 原子匹配+消费；容量与回收（r2）：创建前过期 pending 转终态回收、同会话同 facts 去重返回既有 ID、单租户 pending 上限（缺省 64）、快照不列过期、`dropSession` 会话销毁回收；全局上限 256、满且无终态可淘汰 → 拒绝创建（拒绝方向安全）；创建形状逐字段校验） |
| `src/gateway/server.ts` | 配置 `pushApprovals {ttlMs?}`（必须搭配 gitGrants——通道认证与活会话登记依赖；ctor fail-fast）；`/internal/git/push-approvals[/consume]` 端点（internalToken 同 registry，有界读体，会话身份全部由服务端解析：principal/tenant/aclVersion/requester 取自活会话登记与 owner 表，通道调用方自报字段不进身份）；Session 接线（approve 命令路由 + 快照 approvals 视图合并 + 事件广播）；r2：session.end 摘表与空闲回收两处接线 `dropSession`；入口 `PERIMETER_PUSH_APPROVALS_TTL_MS`（可选开关，1min..24h，必须搭配 gitGrants） |
| `src/gateway/session.ts` | `SessionOptions.pushApprovals`（has/listPending/decide）；`snapshot()` 将 push 审批待决条目并入 `approvals` 视图；`#command` approve 分支：本会话 push 审批 ID 优先路由到 registry（approver 角色门同层先验），其余走工具审批 doc |
| `deploy/control-plane.yaml` | gitproxy `PERIMETER_GITPROXY_APPROVALS_URL=http://perimeter-gateway:8787/internal/git/push-approvals`；gateway `PERIMETER_PUSH_APPROVALS_TTL_MS=1800000` |
| `tests/gitproxy-push-approval.test.ts` | 共 21 项（构成如实：13 unit / 6 真实 git+HTTP / 1 静态断言 / 1 真实 Gateway 全栈，不能统称真实 git 链路）。unit 13（创建形状校验、四眼铁律、decide 边界、过期/policy/ACL 失效、单次消费与失配矩阵、路径子集、容量上限、allow 先审计；r2 +5：同 facts 去重返回同一 ID 不增长、快照不列过期、TTL 后容量恢复、租户 A 饱和不阻断 B（跨会话共享配额）、会话销毁回收）。真实 git+HTTP 6（stub 审批网关 + 真实 git 链路：命中绑定事实/批准放行/新内容新待审批、多一条 ref、少一条 ref、newOid 变 + 基线移动（--force 到达代理：普通 push 由 git 客户端非快进检查拦截）、policy 变化失效、通道不可用硬拒 + 未命中正控）。静态断言 1（netpol 沙箱 egress 无网关目标 + gitproxy 不暴露审批端点）。全栈 1（真实 Gateway + 会话操作面：403 响应体携带审批 ID 与指引（记录式转发代理在 HTTP 层取证——git CLI 不渲染 403 body）、approval.request 事件、快照视图、owner 自批被拒、share 先于推送（ACL 变更使在途审批失效是有意语义）、bob 批准、同内容重试放行且上游写入、代理/网关双侧审计、重放/伪造 ID 消费无效、未命中正控） |
| `tests/deploy-manifests.test.ts` | W22 两端 env 断言（APPROVALS_URL + TTL + registry 同源在位） |

测试基建教训（如实）：①会话 git 客户端对 push 的非快进检查发生在客户端本地（对比
advertisement），基线移动后普通 push 根本不到代理——基线移动失配的 e2e 须用 `--force`
让 receive-pack 真实到达代理；②git CLI 对 403 body 完全不渲染且 `GIT_TRACE_CURL` 亦不
回显（curl FAILONERROR 提前终止），响应体取证须经记录式转发代理（须透传
`www-authenticate`——curl CURLAUTH_ANY 靠 401 挑战才发 Basic 凭据）；③代理对网关的
registry 轮询首轮未完成时，会话 clone 撞「快照缺失」fail-closed（R74-v4 同款），须以
探针 grant + 审计 deny summary 判就绪。

## 4. 持久化与重启语义（KISS，如实）

- 网关审批 registry 为**内存态**：重启后待审批丢失 → 需重新推送生成（重推成本 ≈ 一次
  push）；已批未用记录丢失 → 重试匹配不到 → **只会拒绝，不可能导致误放**（失效单向）。
- gitproxy 侧无状态：重启后仍可正常创建待审批与消费匹配；policyHash 在入口随 policy
  文本重算（与 protectedGlobs 同源同拍）。
- 配置了通道但网关不可达：命中 → 维持硬拒（fail-closed），不生成待审批。

## 5. 负面验证（手工改坏实际代码路径 → 红 → 手工恢复；未用 git 回退，恢复后 `cmp` 与备份逐字节一致）

1. **Break-1（消费匹配）**：`PushApprovals.consume` 的 `refsEqual` 检查置空 → unit 失配
   矩阵与 e2e「newOid 变（amend）」红（内容失配不再拒绝）→ 手工恢复后绿。
2. **Break-2（单次消费）**：consume 不再标记 `status = "consumed"` → unit「重放拒绝」红
   → 手工恢复后绿。
3. **Break-3（通道结果置之不理）**：gitproxy 命中分支改为无条件放行（忽略 consume 结果，
   含通道不可用形态）→ e2e「通道不可用 → 维持硬拒」红（上游被写入）→ 手工恢复后绿。
4. **Break-A（r2，过期回收）**：`PushApprovals.create` 的 `#sweepExpired()` 调用注释 →
   unit「去重（r2）」「TTL 后容量恢复（r2）」红（过期 pending 永久占容量且被去重误命中）
   → 手工恢复（cmp 与备份逐字节一致）→ 绿。
5. **Break-B（r2，去重）**：去重循环首行插入 `continue` → unit「去重（r2）」红（重复
   重试无限增长）→ 手工恢复（cmp 逐字节一致）→ 绿。

## 6. 验收（新鲜实测）

| 项 | 结果 |
|---|---|
| `npm run typecheck` | exit 0 |
| 改动测试单跑（timeout 300 + `--test-timeout=60000`） | r2 复验：gitproxy-push-approval 21/21、gitproxy-push-gate + gitproxy + receive-pack + four-eyes + deploy-manifests 129/129 —— 0 fail，自然退出 |
| `npm run test:bounded` | r2 复验：1264 tests / 1264 pass / 0 fail / 0 skipped / 0 cancelled，settlement=natural_exit，exit 0（wall ≈133s；相对 W21 基线 +22 项：gitproxy-push-approval 21 项（unit 13 + 真实 git+HTTP 6 + 静态 1 + 全栈 1）与 deploy-manifests W22 断言 1 项均为本包新增） |
| 负面验证 | 5 组（W22 3 组 + r2 2 组，见 §5），均改坏 → 单跑红 → 手工恢复（cmp 逐字节一致）→ 绿 |
| 控制面镜像 | src/ 变更 → 一次性重建 → r2 复验：container-smoke **SMOKE-PASS** + image-supply-chain 门禁 **PASS**（失败 0 豁免 4），ImageID `8ce8c9b2…` 取代初轮 `ac8a9bea…`（2026-11-13 同日目录覆盖），产物绑定最终 ImageID，见 residual 文档 §5.4 |
| 资源 | 测试后 `ps` 无新增 PPID=1 的 mock-model/server/gitproxy-child/git/sleep 残留；`/tmp` 无本轮 pg-* / pa-* 目录残留；`web/escaped-test-link.txt` 不存在 |
| k8s 集群演练 | 未跑：清单仅增 env（由 deploy-manifests 断言与镜像冒烟覆盖），不涉及 kubectl 后端链路，如实记录 |

## 7. 残余（如实）

- **审批状态不持久**（§4）：网关重启丢已批未用记录 → 拒绝方向安全；如需跨重启保留，
  另立工作包（须配套「重启后记录仍不可误放」的证明）。
- **git CLI 不渲染 403 响应体**（W20 §2 第 2 条不变）：agent 从审计/操作面获得审批 ID；
  重试动作不依赖 ID（内容匹配），指引文本对 curl 类工具可见。
- **审批人是会话级名单**：ACL 变更（share/unshare）使在途审批失效——这是 approvals.ts
  语义的有意复用；若部署流程需要「推送后才指定审批人」，须接受重新推送一次的成本。
- **三元组绑定不含 pack 字节指纹**：同一 newOid 集合必然同一对象集（SHA-1 内容寻址），
  newOid 相等即内容相等；pack 字节差异（thin 边界）不影响推送结果，不构成绕过面。
- **consumed 后转发失败的窗口**：放行判定与上游写入之间代理崩溃 → 记录已消费、写入未
  发生 → 需重新审批（保守方向）。
