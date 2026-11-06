VERDICT: changes_requested

范围：当前工作区相对 HEAD 的 diff 及未跟踪交付物；依据 w12-all.md、common.md、round-1 报告与 handoff。仅写本报告，未修改源码、测试或部署清单，未执行变异、镜像构建或集群操作。以下并发及容器重启场景为静态分析，不冒充实跑证据。

验证：`npm run typecheck` exit 0；`node --test --test-timeout=60000 tests/deploy-manifests.test.ts` 24 pass / 0 fail / 0 skip；`npm test` exit 0，1022 pass / 0 fail / 0 skip，132.88 秒。测试通过不覆盖下述缺口。

问题列表：

1. **P1 — src/audit/log.ts:405：陈旧锁接管的 rename 不是针对旧锁的条件操作，仍能产生双写者。**
   - 问题：两个进程可以先读到同一份旧 holder；后续 rename 按路径操作，不验证被移动的仍是该 holder。注释“并发接管只有一个赢家”不成立。
   - 失败场景：同主机旧进程已死；A、B 都完成旧锁读取与存活检查。A rename 旧锁并以 wx 建立新锁，成功打开日志；B 随后把 A 的新锁 rename 到同一个旧 nonce 的 quarantine 路径（POSIX rename 可替换目标），再以 wx 创建自己的锁。两者都成功返回，各自从相同链尾 append，审计链分叉。nonce 仅保护 close 时不误删锁，没有阻止 A 继续写入。新增审计实现复制了 state-lock.ts:94 的既有同类窗口，不能以其为安全证明。
   - 建议修复：接管前通过独立的独占原语串行化整个“重新读取/校验旧持有者→隔离→创建”过程，或保守拒绝自动接管并由人工恢复；不能只增加一次非原子 nonce 比较。补强制上述交错顺序的双进程测试，确认始终最多一个成功写入者。同步更正实现记录与 progress 的“原子接管”表述。

2. **P1 — src/audit/log.ts:400；src/gateway/state-lock.ts:87：同 Pod 内容器崩溃重启仍会永久撞上自身 PID 1，恢复语义未闭合。**
   - 问题：同一 Pod 重启容器时 hostname 不变，新 Node 仍是 PID 1；遗留锁记录也是同 hostname、pid=1。`isAlive(1)` 检测到的是新进程自身，审计锁与 gateway state-lock 都拒绝。实现记录 prod-deploy.md:82 声称 hostname 已消除两类 PID 误判，与此不符。
   - 失败场景：三个服务任一 OOM/SIGKILL 后 kubelet 重启原 Pod 内容器，健康数据卷上的遗留锁使后续每次启动都失败，持续 CrashLoop。modelgw 还在校验必需 token/upstreams/ledger 之前取得审计锁（server.ts:981），启动配置错误也能制造这一状态。现有宿主机 SIGKILL 测试使用不同 PID，不能覆盖它。
   - 建议修复：明确区分“同 Pod 容器重启”与“Pod 重建”。若采用同 PID 前任实例接管，必须证明同 PID namespace、使用进程实例级身份，并保护同一活进程重复打开同一日志；**仅凭同 hostname、同 pid、不同 nonce 不足以普遍安全接管**，因为当前 nonce 每次 acquire 都重新生成，同进程第二次 open 也满足该条件，独立 PID namespace 亦可能共享 hostname。若继续保守 fail-closed，则明确记录每次此类崩溃都需人工恢复，补暂停 Deployment/确认无活实例/挂卷核链/删锁/恢复的可执行步骤及同 hostname、PID 1 验证，撤回“误判已消除”的结论。新 hostname 的 Pod 重建要求人工解锁已有文档说明，但不能替代本场景。

3. **P2 — tests/deploy-manifests.test.ts:591：registry 联通测试不能判断轮询是否成功。**
   - 问题：只断言进程存活与 `/healthz` 200；代理拉取失败会被捕获，健康接口也不依赖 registry 快照。另外该测试的内部 Host 与外部 allowedHosts 都是同一个回环地址，没有跨内部 Host 边界。
   - 失败场景：将代理 registry token 改错、让入口漏传 registry 配置或让轮询始终失败，仍可满足存活与健康断言；另一测试手工访问网关返回 200 不能证明代理取得并使用快照。实现记录:126 和 progress 的“组合证明”因此超出证据。
   - 建议修复：通过真实代理请求观察有效快照带来的授权行为，例如签发匹配 epoch 的 grant，用预期授权判定与“快照缺失”判定区分成功/失败，或用受控转发端记录并核验真实轮询响应；增加错误 Host/token 负控，内部 Host 应独立于外部名单。记录只宣称实际观测到的行为。

4. **P2 — tests/deploy-manifests.test.ts:426：runtimeClass 回归没有经过被修复的生产入口，三入口负控也未补齐。**
   - 问题：直接构造 `KubectlBackend({runtimeClass: undefined})` 仅测试原有渲染器。即使 gateway 启动块恢复 `|| null`，该断言仍绿；production 正控只到 listen，也不观察 Pod 渲染结果。文件中的配置负控只启动 gateway；modelgw 只有 demo 正控，gitproxy 没有 production 缺配置/错误配置进程负控。
   - 失败场景：入口重新静默移除 gvisor，或 modelgw 入口失去 production strictBudget 强制装配，现有测试均无法阻止相应回归。V6 修改渲染器变红也没有验证实际入口接线。
   - 建议修复：真实 gateway 入口漏配 runtimeClass 后，捕获其创建 Pod 的实际 manifest 并断言 gvisor；补 modelgw production 持久账本正控及缺账本负控、gitproxy 缺 registry/非法 poll 等入口负控。实现记录与 progress 应列出真实覆盖矩阵，不能概称三入口正控/负控全部闭合。

5. **P2 — tests/deploy-manifests.test.ts:93：restricted 断言仍漏掉显式 UID 0，其他安全断言未遍历 initContainers。**
   - 问题：Pod/容器层没有断言 `runAsUser !== 0`；凭据 env 与镜像断言使用的 `containers` 集合只含普通容器（:45）。
   - 失败场景：增加容器级 `runAsUser: 0`，安全测试仍绿，但清单违反 restricted 要求并被 admission 拒绝；增加满足所检查 securityContext 的 initContainer，使用浮动镜像或明文 TOKEN，也绕过对应断言。当前清单本身未发现这些配置。
   - 建议修复：按 Pod/容器有效 UID 校验，统一让镜像及敏感 env 断言覆盖 initContainers；针对这些实际缺口补负面验证。保留现有已有效的字段检查。

6. **P2 — docs/operations/deployment.md:133：modelgw/gitproxy 冒烟命令仍未交付为可直接复跑的命令。**
   - 问题：该处只有“见②，仅换角色专属 env”的注释和变量名，没有两角色完整的 docker run、JSON 配置、健康检查、停止及同卷重启命令；:138 的示例仍含未闭合的 ASCII 单引号。prod-deploy.md:89 却称全部命令已补全且无错配引号。
   - 失败场景：按文档复跑只能得到 gateway 的实际流程，无法直接重现两代理的启动与同卷重启结果；历史冒烟结果也只有叙述性记录。
   - 建议修复：提供两角色各自完整可复制命令及脱敏输出/退出码，修正实现记录。当前未据此否认历史冒烟执行，只是不将其当作本轮独立复核证据。

首轮九条复核：#1 构建期补丁 apply/核验已有代码；#2 repoUrl 接线及组合校验已有代码和负控；#3 internalHosts 仅 `/internal/` 放行及 421/401 已覆盖，但实际代理轮询成功证据不足；#4 正常停止释放 audit 已修复，崩溃恢复仍见 P1；#5 三服务单实例 Recreate 已覆盖；#6 缺省 runtimeClass 代码已改对，入口回归测试不足；#7 主清单无公网宽放、DNS 与入口来源已收窄，独立 egress 示例不默认 apply，CIDR/标签需人工替换已说明；#8 测试强化部分完成，仍有上述缺口；#9 严格 argv 与 CLI 0/1/2、带锚点截尾进程测试已覆盖。

其他边界：当前 RBAC 动词与 KubectlBackend 的 create/delete/wait/get/exec/cp 调用相符；`wiring.proxyToken = base.model.token` 保持既有模型凭据域，git token/grant 另行装配，未发现因此混域。digest、kubectl sha256、非 root/只读根与默认 SA token 配置有静态依据。10 组历史负面验证中所列断言从代码上具备变红路径，但本轮只读，未重做；不能由记录独立证实执行历史。真实集群/CNI/IdP/KMS、镜像扫描仍是 external_blocked，文档有标注。无关未跟踪的 pi_durable_flutter_collaborative_architecture.md 未作为交付证据。
