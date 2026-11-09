VERDICT: changes_requested

本轮只读评审当前工作区相对 HEAD 的 W16 改动、前两轮结论及新归档；唯一主动写入为本报告。下列问题来自静态控制流核对，未修改源码或测试做负控，未重跑集群演练。

1. **P1｜src/gateway/server.ts:2702｜旧连接命令没有接入终止闸，意图写失败后仍能继续执行。**
   - 终止闸在 1287 行同步建立，attach 会检查，但 AttachOpts 没有传入终止状态判据，message 回调仍直接处理 create、share/unshare、history/tools 和 Session 命令。Session.alive 只能挡住 stop 已执行后的部分命令，挡不住网关直接处理的 share 等操作。
   - 失败场景：按现有意图写失败测试使会话目录不可写，owner 发 end，1297 行先摘表，1299 行写意图失败后返回；session.stop 从未调用，Session 仍存活，原 owner/editor 连接仍在。随后原连接发 prompt/steer 仍能进入存活的 Session；恢复目录权限后 share/unshare 仍能修改 meta。新 attach 虽被拒，旧连接仍可操作，违反本轮明确要求的“旧连接命令检查终止闸”。该活实例还已脱离 sessions 表，空闲回收及 Gateway.close 的逐会话 stop 都不会遍历它，存在执行进程/沙箱脱管风险。
   - 建议：向旧连接命令入口传递网关终止判据，在分派和副作用前统一拒绝，给重复 end 保留明确的幂等处理；意图写失败时继续保留对活实例的生命周期管理，不能只摘表留闸。补意图写失败后的旧 owner/editor prompt、share 拒绝和 close/drain 收束测试；在可控释放 Promise 挂起期间也验证旧连接不能改变 ACL。
   - 测试缺口：tests/session-end.test.ts:259 的确用可控 Promise 卡住释放窗口并验证 attach/重复 end；但 :296 多连接测试没有卡窗口或发送窗口内命令，:380 执行中终止只是连续发送 prompt/end，没有等到执行真正开始，更没有用可控 Promise 保持在途。不能据此宣称多连接和执行中窗口均被确定性覆盖。

2. **P2｜src/gateway/server.ts:1397｜内存终止闸使本进程释放失败后的 attach 重试不可达。**
   - 失败场景：owner 正常 end，terminating 意图写成功，随后 cleanup 或 releaseWorkspace 因 API 短暂错误、PVC finalizer 未清等失败。1309 行返回失败并永久保留内存闸。后续 attach 在 1397 行直接返回，永远走不到 1405 行的 retryPendingTermination；旧连接重发 end 也在 1286 行直接空返回。即使故障恢复，本进程仍不会再次释放，terminating/PVC 可一直残留，只有重启扫描才重试，与实现记录的 attach 自愈声明不符。
   - 建议：区分首次清理在途与清理已失败；后者命中内存闸时仍可触发受单飞保护的后台重试，同时始终拒绝接入。避免在首次 stop 尚未完成时并发启动第二次 cleanup。补“真实 end → 第一次释放失败 → 故障恢复 → 同进程 attach 触发释放成功”的测试。
   - 测试缺口：tests/session-end.test.ts:363 直接写 terminating 文件，没有执行 end，因而未建立内存闸，绕过了问题分支；第二次 attach 在第一次释放完成并转 terminated 后才发生（:374），也未真正验证重试在途的单飞。需用可控 Promise 卡住重试，同时发多个 attach。

round-2 修复核对：第一条的同步闸、attach 拒绝和 Session 实例比较已实现，但旧连接检查缺失，不能判定整条修复。第二条已实现先写 terminating 再 stop/释放，写失败确实返回失败且不主动删资源；启动扫描与仅磁盘存在 terminating 时的 attach 重试已接线，删除前完整 session-id 核验仍在，但同进程故障恢复受上述第二项阻断。第三条已修复：repo-clone 成功分支明确写 cloned/reused；网关 trim 后只认这两个 termination message；unknown 审计不含“clone 完成”。running → cp 成功 → done(reused) 的 fake 行为测试及真实 sh/git 复用测试均通过。

新增删除确认：releaseWorkspace 使用 --wait=false，随后最多 20 次逐个 get，只有 NotFound 算完成，其他查询错误及最终未消失会抛给调用方；RBAC 仍仅 PVC create/delete/get，无 list/watch。该循环有界，但“10s”不是墙钟上限：每次 get 最长 15s，20 次成功慢响应再加间隔可接近 310s（另有前置 get/delete）。建议更正文案或用统一 deadline；这是非阻断的超时口径问题。另，server.ts:2766 对所有终止失败统一声称“资源未删除”，而释放失败前 Pod 可能已删、PVC delete 也可能已受理，应区分“意图未落盘、资源未动”与“释放未确认完成”。当前 fake 总在 delete 后立即清空 PVC，仅覆盖成功确认，没有覆盖 finalizer 持续存在和 delete 后 get 出错。

供应链核对：新豁免 CVE-2026-78661 有 target、原因、升级路径及到期日 2027-02-06；归档扫描确实报告 kubectl 的 golang.org/x/net v0.57.0、修复 0.62.0。作为限期例外，暴露范围与处置理由有记录；“最新 stable/尚无新版”的依据仍是实现者记录的 11-06 核对，本轮在线核对失败已披露，本评审未独立确认该外部发布状态。门禁记录为 PASS、豁免命中 4，不等于零漏洞。

镜像身份已独立读本地 Docker 元数据核对：control-plane ID sha256:6477cebb20a44bf59ade17d8218046ab88e6e7cf28f027ed7b4891f0e0f19f96 对应 RepoDigest sha256:fdd42955f2d34310ae52cede31349fa58947fb18f14643539c5112adfe530d30；sandbox ID sha256:548c1d216851c76ad1ecf086f124153ca3c56e848896cbdd10ba58e5f701b991 对应 RepoDigest sha256:f10a7040595f0d7fb08632f6f7a0bf5b29bc3c7d1506011ba091a488ab3f4f01。两者与 run-metadata 的 ID/digest、Trivy Metadata.ImageID、演练 MANIFEST/state.env 的 digest 一致。

证据归档 20261109-173611-19528 的 test-transcript 支持 49 pass / 0 fail / 4 skip，drill-transcript 支持 17 pass / 0 fail；包含未推送文件保留、复用日志、首启/复用 git 操作、EROFS、空闲留 PVC、显式终止 NotFound/terminated/再 attach 拒绝证据。runtime fallback 和 netpol UNKNOWN 已披露，不能外推为生产隔离验证。MANIFEST 记载 namespace、PV、registry、临时目录清理；本轮未重跑集群确认。扫描归档 52 个文件的私钥头、带口令 URL、JWT、常见 API token 模式未命中，人工所查配置/日志使用脱敏占位，未发现明文认证凭据；此为模式扫描与抽查结果。

负面验证⑧—⑪可信度：当前代码及断言支持所列破坏点会使对应测试失败的推导。⑧能触发清理窗口 attach 测试，但不验证旧连接命令闸；⑨测试能观察意图写失败的错误分支，不过 released=[] 本身不能证明 cleanup 未调用（fake cleanup 没有计数）；⑩慢路径和 unknown 有行为断言；⑪只验证 argv 的 --wait=false 及成功后 get，不验证默认 watch 在真实 RBAC 下的阻塞或失败恢复。文档有改坏/恢复命令摘要，但无本轮负控原始 transcript；历史红测次数与恢复过程未由 reviewer 重演，不应称为独立实证确认。

本轮验证：`timeout 600 npm run typecheck` exit 0；`timeout 600 node --test --test-timeout=60000 tests/session-end.test.ts tests/sandbox-workspace-pvc.test.ts tests/pod-template.test.ts tests/deploy-manifests.test.ts tests/k8s-schema.test.ts tests/wiring.test.ts` exit 0，124 pass / 0 fail / 0 skip，约 50s。未跑全量长测，未独立确认文档的 1138/0/0。测试后检查 web/escaped-test-link.txt（含 lstat 检查悬空链接）和 .tmp-w16-fake-bin 均不存在，工作区未见本轮新增源码/测试遗留。
