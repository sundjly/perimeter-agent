VERDICT: changes_requested

范围：当前工作区相对 HEAD 的未提交 diff 与未跟踪交付物，依据 common.md、w12-all.md（含 r4）、前四轮报告及 handoff。仅写本报告，未修改源码、测试、清单或实现记录；未重演变异验证、重建镜像或执行容器冒烟。历史冒烟和负面验证只核对记录与当前实现，不视为本轮独立实跑。

验证：

- `npm run typecheck`：exit 0。
- `node --test --test-timeout=60000 tests/deploy-manifests.test.ts tests/audit.test.ts tests/lifecycle.test.ts`：exit 0，68 pass / 0 fail / 0 skip（35+27+6）。
- `npm test`：exit 0，1036 pass / 0 fail / 0 skip，133.04 秒。

问题列表：

1. **P2 — docs/operations/s6-runbook.md:27：旧版实例会阻止新版启动的说明错误，升级时不存在跨版本锁互斥。**
   - 问题：文档写“否则旧实例仍占内核锁，新版自然拒绝启动”。HEAD 中旧版 state-lock 使用 `gateway.lock` 的 wx/JSON 协议，旧版审计使用 `<日志>.lock`，均不持有新版 `*.lock.sqlite` 的内核锁；新版又明确不读取旧文件，因此两代实例可以同时取得各自的锁。这与该行前半段及实际升级边界矛盾。
   - 失败场景：升级时遗漏一个仍运行的旧实例，却依据这段说明把“新版成功启动”当作旧实例已经退出的证据；新版不会被旧锁拒绝，可与旧实例双写 stateRoot/审计链。文档虽已要求先停旧实例，但给出的自动兜底保证并不存在。
   - 建议修复：删除括号中的错误保证，明确“新旧锁协议互不互斥；必须从进程/容器/Pod 层确认旧实例全部停止，新版启动成功不能证明旧实例已停”。无需改变既定新版忽略旧文件的实现。

2. **P2 — docs/implementation/prod-deploy.md:329、docs/operations/deployment.md:99、docs/implementation-progress.json（S6 evidence）：对‘双方都失败’分支的勘误仍超出测试证据。**
   - 问题：r4 把该分支的“实测证据”转述为进程级测试，并在 deployment/progress 声称由进程级测试覆盖。但 `tests/deploy-manifests.test.ts:777` 的测试同样只竞争五轮，断言 `winners.length <= 1`，没有要求或记录至少一轮 `winners.length === 0`；之后无论谁赢都 SIGKILL 清场再启动 C。五轮全部恰一个赢家时该测试照样全绿，证明的是竞争清场后 C 可取锁，并不证明实际走过双方 BUSY 后恢复。r3.1 的勘误还引用 r2.3 测试⑤，但该项实际是 backup 互斥测试。
   - 失败场景：所有进程级竞争均恰一个赢家，容器冒烟也恰一个就绪；测试与脚本全部通过，记录却仍将未观测的双方失败分支写成已覆盖。依赖这一特定交错的恢复缺陷不能由当前通过结果排除。
   - 建议修复：将实现记录、deployment 和 progress 统一收窄为“每轮验证至多一个持有，清场后 C 必须成功；本次是否出现双方失败未知，未单独证明该分支”，并更正错误交叉引用；如坚持保留实测覆盖结论，则提供实际出现零赢家及随后恢复的可核对输出。无需为修正文档强行修改产品或测试。

round-4 三项代码修复核查：

- `AuditLog.#lockLost` 检测失锁后永久短路，不再调用 stillHeld 复活；新增回归测试真实子进程 B 续写 seq2，再恢复 A 原 inode，分别断言 append/checkWritable 抛 AuditLockLostError、healthy=false、verify 通过且 lastSeq=2。本轮实跑通过，断言能区分原缺陷。
- 脚本全部 wait_http 的必需健康检查均改为独立赋值，再打印结果，命令非零可传播到父 shell。剩余嵌套替换用于诊断、固定 printf 或并发候选探测；候选探测最终有数量断言兜底，未发现原来的健康失败后继续 SMOKE-PASS 路径。末次 gitproxy 检查变异验证仅有实现者记录，本轮未修改脚本重演。
- modelgw 缺 ledger、gitproxy 缺 registry 的 production 容器负控已进入脚本，分别检查退出码 1 和准确配置错误文本；审计路径独立，且相应缺配置检查发生在 AuditLog.open 之前，权限/活锁错误不能冒充预期结果。容器实录作为历史记录，未冒充本轮运行结果。

本轮未发现新增的生产 demo 降级、授权/出口放宽或凭据域混用。RBAC 资源/动词与 KubectlBackend 调用有对应依据；restricted、digest、kubectl 校验、内部 Host、repoUrl、registry 授权差异及 audit CLI 均有可失败的相关断言。旧测试改为内核锁语义后仍保留互斥、损坏拒绝、关闭释放与崩溃恢复检查。真实集群/CNI/IdP/KMS/WORM、存储锁语义和镜像扫描仍为外部未验证边界。本次请求修改限上述事实性文档与证据口径，未发现需修改产品代码的阻断缺陷。
