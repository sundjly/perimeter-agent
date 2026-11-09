VERDICT: changes_requested

审查范围：当前工作区相对 HEAD 的 W16 改动及未跟踪交付物。未直接修改、创建或删除源码及测试文件；唯一主动写入为本报告。下列竞态及故障路径来自静态控制流分析，未修改产品代码做负控，也未重跑集群演练。

验证：`npm run typecheck` exit 0；`node --test --test-timeout=60000 tests/session-end.test.ts tests/sandbox-workspace-pvc.test.ts tests/pod-template.test.ts tests/deploy-manifests.test.ts tests/k8s-schema.test.ts tests/wiring.test.ts` exit 0，113 pass / 0 fail / 0 skip。`npm test` 本次未完成全绿：出现 benchmark-runner、protected-paths、tools-bounded 等测试失败，且 bounded-runner、enterprise-s1 子进程长期未退出；恢复审查时进程已运行约 17.5 小时，已终止本次运行（exit 1）。不能据此确认实现记录的 1127/0/0，也未证明这些全量失败由本包引入。该运行的 enterprise-s1 测试自行创建了未跟踪符号链接 `web/escaped-test-link.txt`；遵守仅报告可写约束，未手工删除或修改它。

1. **P1｜src/gateway/server.ts:1240｜显式终止先摘除会话、后写标记，异步清理期间允许同 ID 重建。**
   - 问题：`#sessions.delete(sessionId)` 后立即 await `session.stop()`，到 1248 行才写 terminated.json。接入路径只检查终止文件（1306 行附近）和当前会话表；这两个判据在整个清理窗口内都不存在。`stop` 会等待启动、abort、环境关闭、kubectl 删 Pod/删 PVC，窗口并非单个同步操作。
   - 失败场景：owner 发 session.end 后，另一条仍获授权的 owner/editor 连接立即用同 ID 重连；网关读取旧 meta，构造并启动新 Session、重新签发 grant。旧 stop 随后可能删除新实例正在使用的同名 Pod/PVC；旧流程最后只关闭旧 Session 的 transports，新实例及其连接不会随终止一起关闭。旧连接再发 session.end 还可能按 ID 摘除新实例，因为没有检查表中实例是否仍等于参数 session。结果违反“终止后 attach 拒绝”和多连接幂等语义。
   - 建议修复：在第一个 await 前建立不可重接的 terminating/terminated 状态，接入和旧连接命令均检查该状态；按 Session 实例比较后收尾，防止旧实例操作新实例。增加用可控 Promise 暂停 cleanup/releaseWorkspace 的协议测试：清理中并发 attach、重复 end、已有多连接及执行中终止，全部不得建立第二个实例或复活 grant。现有测试只在 closeCode 返回后重连，覆盖不到此窗口。

2. **P1｜src/gateway/server.ts:1253｜终止标记写失败被吞掉，删卷后仍可重新恢复会话。**
   - 问题：`#markSessionTerminated` 写入/rename 失败仅审计并返回；调用方仍关闭连接，且会话已经从表中删除。没有内存终止闸，也没有其他持久状态供 `#terminatedIfMarked` 拒绝。注释“写失败只审计，不放宽”与实际控制流相反。
   - 失败场景：state 卷满、inode 耗尽或 rename 失败时，Pod/PVC 已成功删除，但 terminated.json 不在案。用户收到与成功终止相同的关闭码；存储恢复后同 ID attach 通过旧 meta 校验，重新创建空 PVC/clone，并恢复旧 durable 会话。进程若在删卷后、写标记前崩溃，也留下相同状态。显式终止不再持久且不可恢复。
   - 建议修复：先可靠持久化终止意图，再执行不可逆资源释放；失败必须返回失败并保持拒绝接入状态，不能把仅审计视为 durable 成功。恢复时识别未完成终止并重试清理。补文件写入/rename 失败以及终止中重启测试，确认旧 meta 不能使会话复活；同步收窄实现记录及 progress 的无条件完成声明。

3. **P2｜src/gateway/execution-backend.ts:1095｜用 init 时序推断是否复用，存在错误的“clone 完成”审计。**
   - 问题：`cloneReuse` 仅在首次观察到 done，或 cp 失败后观察到 done 时置真；若复用 init 被观察为 running，且 cp 在其退出前成功，最终 done 分支不会置真，返回空 outcome。
   - 失败场景：匹配 origin 的已有 PVC 在慢存储上执行 config/rev-parse 时，网关观察到 running 并成功投递 HOME；init 随后跳过 clone 成功退出，但 Session 写“clone 完成”，违反本包审计口径。现有 fake 测试只覆盖 done 快路与真正 clone 的 running 路径，无法区分此情形。
   - 建议修复：使用可信、明确的 init 执行结果区分 clone 与复用，不以 cp 成败或轮询时序作为来源事实；补“复用 running → cp 成功 → done”测试。此项为功能/证据准确性问题，非风格意见。

round-1 核对：PVC 16 hex 名称、复用前完整 sessionId/repo 摘要核验、删除前完整 sessionId 核验及碰撞负例已具备；origin 测试实际执行渲染后的 sh 命令，同源/异源/缺失/废弃标记篡改具有行为断言。HOME safe.directory 仅 `/workspace`，归档含首启/复用后的 status/add/commit 输出。owner 授权、审计、正常删卷、正常终止后 attach 拒绝、空闲/drain 保留路径已接线并有测试，但不能覆盖上述终止缺陷。

证据与边界：归档 20261106-232153-05029 支持 test 49/0/4、drill 17/0、文件保留、复用日志、EROFS、终止后 NotFound 与终止标记；MANIFEST 记载 down 清理。未在所查归档及凭据模式扫描中发现明文认证凭据。扫描 run-metadata 与 Trivy 的 control-plane ImageID 一致（caef8bf7…），归档记录 registry digest 449b682f…；现存材料未提供两种身份之间可独立核对的 registry manifest/config 映射，未重新构建或访问 registry 验证。负控记录已撤销首轮错误声明，当前行为断言支持所述破坏点会失败的推导；历史改坏/恢复过程未由 reviewer 重演，不能表述为独立实测确认。实现记录 §3 第一点称 releaseWorkspace 同时核验两条注解不准确，实际删除只核验 session-id；这符合 r1 删除归属要求，建议修正文案。RBAC、restricted、HOME emptyDir、外部预建 Pod 拒绝边界未见放宽；生产存储类、快照及备份介质 external_blocked 保留合理。
