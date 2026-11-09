VERDICT: changes_requested

审查范围：当前工作区相对 HEAD 的 W16 改动及未跟踪交付物；只读审查，唯一写入为本报告。未修改源码、测试或执行破坏性负控，未重跑集群演练。

验证：`npm run typecheck` exit 0；`npm test` exit 0，1114 pass / 0 fail / 0 skip。现有归档支持 test 45/0/4、drill 11/0，以及删 Pod 后文件保留、空闲保留 PVC、保护写 EROFS；扫描报告 ImageID、run-metadata 和归档镜像 digest 对应。未在所查归档中发现明文认证凭据。以上绿灯不覆盖下列缺陷。

1. **P1｜deploy/sandbox.yaml:60｜agent 可篡改来源标记，origin 核验不能成立。**
   - 问题：复用只读取 `.git/perimeter-origin` 并执行 `rev-parse --git-dir`；标记没有只读 subPath 保护，init 与 agent 同为 uid 10001，agent 能直接改写该文件。`rev-parse` 只确认仓库发现成功，不比较真正的 origin。
   - 失败场景：卷内实际仓库为 A，agent 将标记改成 B；服务端之后以 B 的 repoUrl 重新 prepare 同一会话，init 接受 A 的工作区并审计“origin 核验一致”，没有 fail-closed。即使暂时没有配置切换，也不能把 agent 自报的标记作为可信来源证明。
   - 建议修复：使用 agent 不可写的可信来源绑定，或核验已受保护的真实 origin；标记方案须防覆盖和替换。增加实际执行 init 命令的同源、异源、缺标记、篡改标记负例，异源须非零退出且原卷内容不变。

2. **P1｜deploy/sandbox.yaml:60（另见 docs/implementation/sandbox-workspace-pvc.md:76）｜仅修 init 的 safe.directory，agent 核心 Git 操作仍不可用。**
   - 问题：实现记录确认 workspace 根属主 root、agent uid 10001 会命中 dubious ownership；新增 `-c safe.directory=/workspace` 只作用于 init 的单次 Git 进程，不传递到 agent。`src/gateway/sandbox-config.ts:80` 生成的 HOME 配置也没有相应设置。
   - 失败场景：会话成功恢复且文件仍在，但 agent 执行普通 `git status`、`git add`、`git commit` 时被 Git 拒绝；持久工作区无法完成核心开发流程。e2e 只用 echo/cat 验文件，没有覆盖这些操作。
   - 建议修复：以限定 `/workspace` 的安全配置或合适的属主策略解决，保持 restricted 和凭据边界；在真实 agent 容器验证首次启动及 PVC 复用后的 status/add/commit，并保留证据。该问题即使早已存在，也阻断本包“最小可生产”验收，不能仅记为范围外。

3. **P1｜src/gateway/server.ts:1132｜显式结束删卷只有挂点，没有可达产品路径。**
   - 问题：`#reap` 对活会话只处理空闲情形，此时不传 releaseWorkspace；非空闲分支只能处理已死会话，而启动失败会话又被 Session 的停前存活守卫跳过。协议没有显式结束/删除入口，实现记录 §5.1 也确认运行时不会自动删任何 PVC。
   - 失败场景：正常创建和使用的每个会话都留下默认 10Gi 请求的 PVC，用户不能显式结束并释放；不断创建会话最终耗尽存储配额。归档没有简报要求的“会话结束后 PVC 被删除”实证，单测直接调用 Session.stop 不能证明网关可达。
   - 建议修复：提供经过会话 owner/授权校验的显式终止入口，接通停止执行、释放卷及持久会话终止语义；真实集群验证显式终止删卷、空闲/drain 保留、失败启动不删复用卷。人工孤儿清理不能替代简报目标 3。此限制阻断本次验收。

4. **P1｜src/deploy/pod-template.ts:93；src/gateway/execution-backend.ts:969｜PVC 名称碰撞时，归属核验也同步碰撞。**
   - 问题：新 PVC 名及唯一归属标签都复用 `k8sNameFragment`：规范化后的前 40 字符加 SHA-256 前 8 个十六进制字符。不同原始 sessionId 可以得到同一名称；标签是同一个有损值，没有完整 sessionId 或 owner 绑定来拒绝碰撞。
   - 失败场景：客户端可指定 64 字符会话 id。两个会话保持相同前 40 字符、改变后缀，若 32 位短哈希碰撞，两者独立的 durable 元数据/ACL 仍存在，但后者 ensure 会接受前者 PVC；同一部署 repoUrl 相同时 origin 检查也通过，导致跨会话读取未推送内容，甚至删除对方卷。此项为代码和哈希位数的静态推导，未生成碰撞样本。
   - 建议修复：PVC 元数据保存并严格核验完整原始 sessionId（可放 annotation）及可信归属信息；名称碰撞必须拒绝，不能复用或删除。命名可另用更长摘要。补充“同名但完整会话不同”的负例；只比较两个普通名称不等不构成隔离证明。

5. **P2｜tests/pod-template.test.ts:185；docs/implementation/sandbox-workspace-pvc.md:52｜origin 负面验证记录超出当前断言能力。**
   - 问题：实现记录声称“复用比较改恒真 → clone 流形渲染测试红”，但当前断言只检查命令含 perimeter-origin、rev-parse 和 exit 1 等片段，没有检查比较表达式，也不执行不匹配路径。仅把比较换成恒真，这些片段仍全部存在；fake kubectl 同样不运行 init。
   - 失败场景：origin 拒绝条件被绕过，所有当前相关断言仍可通过；progress 却把该项计为已完成负控，形成错误安全证据。
   - 建议修复：补行为级 origin 拒绝测试，并由实现者按真实产品路径重做改坏→红→恢复，保留命令与失败输出；同步更正实现记录及 progress。当前不能将该历史负控当作已核验事实。

其余边界：RBAC 的 PVC get/create/delete 逐动词且限 namespace；workspace 使用 PVC、sandbox-home 仍 emptyDir；外部预建 Pod + repoUrl 的拒绝仍在；cleanup 只删 Pod。生产 storageClass、快照与备份介质标记 external_blocked 合理，不能替代上述本地可修复项。
