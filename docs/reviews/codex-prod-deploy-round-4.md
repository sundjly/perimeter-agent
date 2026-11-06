VERDICT: changes_requested

范围：当前工作区相对 HEAD 的未提交改动及未跟踪交付物；依据 common.md、w12-all.md（含 r3）、前三轮报告与 handoff。仅写本报告，未修改、创建或删除源码、测试、清单及实现记录；未执行变异验证、镜像重建或容器冒烟。以下失败场景是静态推导，未冒充复现实跑。

验证：`npm run typecheck` exit 0；`node --test --test-timeout=60000 tests/deploy-manifests.test.ts tests/audit.test.ts tests/lifecycle.test.ts` exit 0，67 pass / 0 fail / 0 skip（35+26+6）；`npm test` exit 0，1035 pass / 0 fail / 0 skip，133.20 秒，与实现记录最终全量口径一致。测试通过不覆盖下列缺口。

问题列表：

1. **P1 — src/audit/log.ts:201、src/audit/log.ts:211、src/audit/log.ts:245：失锁状态未参与拒写判断，恢复原 inode 后旧实例可以重新写出分叉链。**
   - 问题：`#checkLockHeld()` 只看当前 `stillHeld()`；失锁虽把 `#healthy` 置假，但 append/checkWritable 都不检查粘滞状态。只要原锁文件重新出现在原路径，inode 和 nonce 又匹配，检查立即返回 true，旧实例恢复 append/checkWritable。healthy getter 仍为 false，形成“健康位不健康、写入和 gateway readiness 却可成功”的不一致，违反 r3「一旦失锁即拒绝后续写入、唯一恢复是重启」要求。
   - 失败场景：A 写 seq=1；将 A 的锁文件 rename 到旁路保存，调用 A.healthy 或 append 使它检测到失锁；B 子进程在原路径新建锁并续写 seq=2 后关闭；将保存的 A 原锁文件 rename 回原路径。A 的 SQLite 连接仍持有该原 inode，stillHeld 再次为 true；A 按内存中的旧链头写出另一个 seq=2，verify 失败。即使 B 已退出，链也会分叉，无需构造同时写入竞态。gateway 的 checkWritable 此时同样可成功，readyz 可重新变绿。
   - 建议修复：为失锁单独保存不可恢复的状态（或在公共检查中正确消费粘滞健康状态），append/checkWritable 后续始终抛固定类别错误；healthy 保持 false。补“移走原锁→观察失锁→B 续写→恢复原 inode→A 仍拒写/checkWritable 仍失败→verify 通过”的回归测试。现有两条失锁测试一直保持锁路径缺失或 inode 不匹配，重复调用仍失败只证明持续失锁，不能证明粘滞拒写。同步更正实现记录/progress 的闭合结论。

2. **P2 — scripts/container-smoke.sh:81、scripts/container-smoke.sh:100、scripts/container-smoke.sh:184、scripts/container-smoke.sh:205：健康检查失败被 echo 吞掉，脚本可以在重启失败后输出 SMOKE-PASS。**
   - 问题：多处写成 `echo "...$(wait_http ...)"`。wait_http 超时后 fail 的 exit 1 只退出命令替换子 shell；外层 echo 仍返回 0，`set -euo pipefail` 不会据此退出。尤其 gitproxy 最后一次重启检查之后直接输出 SMOKE-PASS，没有其他断言兜底。gateway 的崩溃后 readyz、同卷重启，以及 modelgw 的同卷重启也存在同样缺口。
   - 失败场景：gitproxy 第一次启动正常、SIGTERM exit 0，但 docker start 后一直 healthz=503 或立即退出；wait_http 超时打印 SMOKE-FAIL 到 stderr，外层 echo 成功，脚本继续打印 SMOKE-PASS 并退出 0。文档中“任何检查失败立即非零退出”与“两连跑 exit 0=全部通过”的证明口径因而不成立；这不表示记录中的 200 输出是伪造，只表示退出码不足以证明验收。
   - 建议修复：先用独立赋值消费退出码（如 `restart_healthz=$(wait_http ...)`），成功后再 echo，或显式传播失败；逐一修复全部调用。补负面验证：让最后一次重启健康检查必定失败，确认脚本非零退出且不出现 SMOKE-PASS；现有 V5 只验证 137 断言，无法覆盖此路径。修复后重跑脚本并更新文档/记录。

3. **P2 — scripts/container-smoke.sh:109、scripts/container-smoke.sh:164、scripts/container-smoke.sh:193；docs/implementation/prod-deploy.md:224：三入口 production 负控未全部进入容器脚本，完成记录范围超出代码。**
   - 问题：r3 明确要求脚本覆盖三者的 production 负控；当前唯一 production docker run 是 gateway 的缺 GROUP_SCOPES 用例。modelgw/gitproxy 从始至终只以 demo 模式运行，没有各自的 production 缺配置容器用例。实现记录 r3.1 第 3 条及 progress 却笼统写脚本覆盖“三入口……production 负控”。
   - 失败场景：镜像中 modelgw 缺持久账本或 gitproxy 缺 registry 时错误放行，脚本仍全绿。宿主机进程级负控确实存在并通过，但不验证构建产物/统一镜像入口中的对应行为，也不能替代本项明确要求。
   - 建议修复：在对应卷清理前补 modelgw production 缺账本、gitproxy production 缺 registry 等负控，核对退出码及固定错误类别，并确认不是权限/活锁错误遮蔽配置错误；实际重跑后按真实覆盖矩阵修正记录与 progress。

其余 r3 核查：旧锁真实文件名启动→停机备份→恢复测试通过，backup 排除新旧锁名且不自动删除文件；两代理 healthz 已接审计健康并有 503 测试。healthz 同时作为 liveness 时会在失锁后重启，若另一实例仍持锁则启动 BUSY 拒绝；这是合理的 fail-closed 行为，记录已说明，真实 K8s 重启表现仍属 external_blocked。脚本已改成容器外 kill、检查 exited/137/StartedAt/hostname/PID1，并真正后台并发启动两容器；崩溃后健康检查的失败传播仍见问题 2。并发测试保持至多一个持有的安全断言，增加清场后 C 必须成功；五轮不保证本次一定出现“两方都失败”分支，也不独立证明所有热 journal 崩溃交错，记录不宜扩大解释。

本轮未发现生产入口因此引入 demo 降级、凭据域混用或 RBAC/NetworkPolicy 放宽；restricted、digest、kubectl 校验和 audit CLI 的既有检查仍有对应断言。负面验证历史仅核对记录与当前代码的失败路径，未独立重演；真实集群/CNI/IdP/KMS/WORM、镜像扫描仍无本轮实证。源码末尾 log.ts:389 仍把“旧 .lock 会 corrupt 拒绝”与“新版不读取旧文件”写在一起，属于应顺手澄清的非阻断注释问题。
