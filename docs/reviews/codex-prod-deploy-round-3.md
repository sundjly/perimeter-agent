VERDICT: changes_requested

范围：当前工作区相对 HEAD 的 diff 与未跟踪交付物；依据 w12-all.md（含 r2）、common.md、round-2 报告与 handoff。只写本报告，未修改源码、测试、清单或实现记录；未做变异验证、镜像重建或真实集群验证。以下缺陷场景为静态推导，不冒充复现实跑。

验证：`npm run typecheck` exit 0；`node --test --test-timeout=60000 tests/deploy-manifests.test.ts` exit 0，33 pass / 0 fail / 0 skip；`npm test` exit 0，1031 pass / 0 fail / 0 skip，133.24 秒。现有测试通过不覆盖下列缺口。

问题列表：

1. **P1 — src/audit/log.ts:200、src/audit/log.ts:229：审计锁的丢失检测没有接入审计写入与健康判定，仍可产生双写者。**
   - 问题：`AuditLog` 保存了 `#lockKernel`，但只在 close 时使用；append、healthy、checkWritable 均不调用 `stillHeld()`。`kernel-lock.ts:115` 的 inode 检查因此对审计无效。文件末尾注释声称“stillHeld 翻假（执行面 fail-closed）”，实际不成立。gateway readiness 虽检查 stateRoot 锁，但审计检查只做 fdatasync，不能发现单独的审计锁文件被删除/替换。
   - 失败场景：A 持有审计日志，运维误删其 `.lock.sqlite`（该实现明确要防御的场景）；B 在新锁文件上取得锁并打开同一日志。A 的 fdatasync 与 append 仍成功，healthy 仍为 true；A、B 各自在内存中维护 seq/head 并继续写，链分叉。只替换审计锁、不触碰 stateRoot 锁时，原 gateway 的 `/readyz` 也不会据此翻红；独立代理入口同样没有检测。
   - 建议修复：把审计锁有效性接入 append 前检查、健康位及 checkWritable，失锁即粘滞标记不健康并拒绝后续写入/依赖审计的操作；保留“禁止删除活锁”的运维纪律。补锁文件被删除/替换后旧实例拒写、健康变红、新旧实例不能继续双写的回归测试，修正当前注释。不能只依赖异步 readiness 摘流保护已建立的连接。

2. **P2 — scripts/backup.ts:222；tests/audit.test.ts:272：真实旧锁文件未处理，升级后可能生成恢复器必拒的备份。**
   - 问题：新 stateRoot 锁名为 `gateway.lock.sqlite`，审计锁名为 `<日志>.lock.sqlite`；新代码没有读取旧的 `gateway.lock` / `<日志>.lock`。然而实现记录 prod-deploy.md:207 和 runbook §1/§2 宣称真实旧文件会触发 corrupt。所谓升级测试把 JSON 写在新的 `.lock.sqlite` 路径，只验证锁库损坏，没有覆盖旧版实际路径。backup 的排除条件又由旧 `gateway.lock` 改成仅排除新锁名，而 restore.ts:97 仍拒绝任何含 `gateway.lock` 的备份条目。
   - 失败场景：旧网关崩溃留下 `stateRoot/gateway.lock`，停掉旧实例后启动新版；新版忽略旧文件并正常运行。随后停机备份会把旧文件写入 manifest，backup 报成功；恢复时却因 `state/gateway.lock` 被以 `unsafe_path` 拒绝。运行新版本不会自动消除此残留。
   - 建议修复：明确升级策略与旧实例停机前提；备份继续排除真实旧锁名和新锁库，或在升级预检中明确拒绝并给出准确迁移步骤。以真实旧文件名测试“升级→备份→恢复”，不要用在新路径写坏 JSON 代替升级测试。同步纠正 runbook 与实现记录的 corrupt 描述，不要自动删除可能仍由旧实例持有的锁。

3. **P2 — docs/operations/deployment.md:169、docs/operations/deployment.md:194：两代理的停止/同卷重启命令仍不可直接复跑，gateway 负控流程也有路径权限问题。**
   - 问题：modelgw 重启命令仍写 `<同上 run 参数>`，shell 会将其视为重定向等语法，不能执行；gitproxy 仍仅注释“同 §5.1”，没有自身停止、退出码、重启和健康检查命令。r2 交付明确要求这两套完整流程，prod-deploy.md 的“完整可复制”表述超出实际内容。另外 gateway 流程 :133 删除了 `w12-vol`，:140 再挂同名卷时会新建 root 属主卷，却没有重新初始化属主。
   - 失败场景：照抄 modelgw 命令不能完成重启；gitproxy 没有可照抄的重启过程。按 gateway 章节顺序运行到 production 负控时，UID 10001 在新卷上创建审计父目录会先 EACCES（gateway/server.ts:2825），无法观测文档声称的缺 `PERIMETER_GROUP_SCOPES` 类别。
   - 建议修复：完整重复或通过可执行脚本/变量复用所有 run 参数，补两代理 stop→退出码→同卷 start/run→健康检查；gateway 负控在卷清理前运行，或重新创建并初始化卷属主。核对脱敏输出与实际命令一一对应，修正实现记录。此项是验收可复现性缺口，不是格式偏好。

4. **P2 — docs/implementation/prod-deploy.md:206：把本机现象外推为生产中绝不存在，缺乏证据。**
   - 问题：记录先承认并发可能“两进程同时 BUSY”，随后断言“生产（K8s 本地盘/块存储卷）无此形态”。本次交付没有真实集群实证，也没有代码级排除该交错的证明；当前实现没有重试，测试只断言至多一个持有，允许两个均失败。deployment.md:118 标为“两容器同时启动”的可复跑命令，实际是在 A 已就绪后才启动 B，证明的是活锁拒绝，不能证明同时竞争时必有赢家。
   - 失败场景：生产中两个竞争者都因瞬时竞争退出，短时无就绪实例；当前断言仍绿，记录却让读者相信生产不会发生。K8s 重启可能自愈，但该存活性尚未被同时竞争后的恢复测试证明。
   - 建议修复：撤回“生产无此形态”，把生产表现标未知/external_blocked，准确区分互斥（至多一方成功）与存活（最终有人成功）。保留当前安全方向的断言；若承诺恢复，补同时竞争后再次启动成功的测试与适用边界，并让容器复跑命令确实同时启动两方。

5. **P2 — docs/operations/deployment.md:110：容器内向 PID 1 执行 kill -9 不能证明容器发生了崩溃重启。**
   - 问题：镜像入口用 exec 将 Node 作为 PID 1，文档却用 `docker exec w12-gw kill -9 1` 模拟崩溃。同一 PID namespace 中其他进程不能把未注册 handler 的信号送达 namespace init；SIGKILL 又不能注册 handler，强制递送的例外针对祖先 namespace。依据：[Linux pid_namespaces(7)，The namespace init process](https://man7.org/linux/man-pages/man7/pid_namespaces.7.html)。文档没有先验证容器进入 Exited、退出码或重启前后 StartedAt，直接 `docker start` 后看到 readyz=200 并不能排除原进程一直未退出。
   - 失败场景：该 kill 未终止 PID 1，后续 start 没有产生新的实例；旧服务持续 ready，也会得到记录里的 200。此流程因而不能支撑实现记录、runbook 与 progress 中“同 hostname/PID 1 崩溃恢复实测”的结论。宿主机子进程 SIGKILL 测试有效，但不替代这里明确要求的容器验证。
   - 建议修复：从容器外使用 `docker kill --signal=KILL w12-gw`；确认退出状态与退出码，再 start 同一容器，核对 StartedAt 已变化、hostname 不变、新 Node PID 为 1 和 readyz=200。重新留存脱敏输出后更新各处实测表述；本条不据此断言内核锁实现无法恢复，只指出当前容器证据链无效。

round-2 闭合情况：两条 P1 的核心替换已落实——SQLite DELETE journal + EXCLUSIVE locking mode + 写事务后持续保留连接，成功持有后空闲期间跨进程拒绝、同进程重复打开、正常释放和 SIGKILL 后重新取得均有通过的进程测试；没有旧的 rename 接管路径。backup 现在在整个备份期间持锁；restore 仍只接收新的空目录，没有新增取锁逻辑，不能笼统宣称它也执行了新锁判定。stateRoot 的 stillHeld 已接入 readiness；审计侧缺口见问题 1。SIGKILL 测试主要在成功取锁后触发，不单独证明事务中途崩溃产生热 journal 的所有恢复交错；未据此认定 SQLite 热日志机制有缺陷。

其余 r2 重点：registry 端到端测试已通过匹配 grant 得到真实上游 200、组织凭据转发，以及坏 registry token 得到“快照缺失”拒绝，且内外 Host 不同；runtimeClass 经过真实 production gateway 入口并捕获实际提交的 manifest；modelgw 持久账本正/负控、gitproxy registry/poll 负控已有进程测试；UID 0 与 initContainers 镜像/敏感 env 断言已补齐，YAML 解析错误也会失败。这些修复具有真实可失败的检查路径，未发现 demo 宽松项因此进入 production。RBAC 资源/动词与后端调用、NetworkPolicy 默认拒绝/精确 peer、digest/kubectl sha256/非 root/只读根、audit CLI 的 0/1/2 与锚点截尾检查均有静态或测试依据；真实集群效果仍不能由清单测试替代。

历史负面验证只审查记录与断言对应关系，本轮未改坏文件复跑；记录中的 N1/N2/N3/N4/N5/N6/N7 均能找到对应失败路径，但这不构成对执行历史的独立证明。progress 的本轮全量 1031/0/0 与本次实跑一致。真实集群/CNI/IdP/KMS/WORM、镜像扫描等 external_blocked 划分基本如实；问题 2–5 所列具体表述须修正。无关未跟踪架构文档未作为本包完成证据。
