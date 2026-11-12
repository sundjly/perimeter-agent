VERDICT: changes_requested

评审范围：main @ faee0ff 的 W20 未提交改动。只读评审，仓库唯一写入为本报告；独立探针放在临时目录，未改源码/测试、未重建镜像、未跑全量长测。旧内容绕过已闭合，但资源失败尚不能可靠地只拒绝当前请求。

## P1

### 1. index-pack 提前退出会触发未捕获 EPIPE，直接终止代理进程

- 位置：`src/gitproxy/push-gate.ts:272`、`:275`。
- 失败场景：在临时 bare 仓库调用真实 `defaultRunGit(["index-pack", "--stdin", "--fix-thin"], ...)`，输入 4MiB 文件，开头为合法 `PACK` / version=2 / count=1，其余为零。头部检查允许该形态进入 index-pack；Git 发现非法对象后提前退出，仍在 pipe 的输入向已关闭 stdin 写入，触发 Socket 的 `error`。执行器仅监听源文件流的 error，没有监听 `child.stdin` 的 error。独立 Node 子进程实测退出码 1，输出 `Unhandled 'error' event`、`Error: write EPIPE`，没有返回 reject verdict。
- 影响：持有效写 grant 的客户端可提交这种有界畸形 pack，终止整个 gitproxy，而不是得到单请求 fail-closed；Node 进程退出也不会执行服务器落盘总 finally，可能遗留完整 body/扫描目录。超时、文件限额或内存限额导致 Git 提前退出也可能触发同一问题。这是正常失败路径处理缺失，不依赖 Git CVE。
- 建议：用有错误收束的 pipeline 或显式监听 stdin error，把输入错误、子进程退出、超时统一收束为失败结果，同时销毁源流、关闭管道并等待子进程退出。增加独立代理进程级的畸形 pack/提前退出回归，确认响应拒绝、代理仍存活且暂存目录清空；仅在进程内断言 verdict 不足以捕获此问题。

### 2. 超时只杀直接 Git 进程；HTTP helper 不被收束，客户端取消也未传入扫描器

- 位置：`src/gitproxy/push-gate.ts:268`、`:295`、`:490`；`src/gitproxy/server.ts:654`、`:1105`。
- 失败场景：真实本地 HTTP 服务收到 Git fetch 请求后延迟 1500ms 返回 503；用真实 `defaultRunGit` 执行该 HTTP fetch，`timeoutMs=150`。实测约 **1529ms** 才返回，虽然 `timedOut=true`。定时器只 `child.kill("SIGKILL")`，Git 启动的 remote-http/helper 仍运行并持有继承的管道，执行器等待 close，不能按预算完成。辅助正控 `git -c alias.slow='!sleep 2' slow` 的 100ms 超时也在约 2026ms 才返回；真实 fetch 已独立验证同一机制，不以 alias 可被租户注入为前提。
- 影响：上游 HTTP 挂起时，helper 可以远超单请求预算存活，占用扫描并发名额、套接字和临时目录。四个挂起扫描会使之后合法请求持续被并发上限拒绝。服务器的客户端断开仅 abort 外层 `lifetimeAbort`；扫描器接口没有 signal，scanReceivePack 的 advertisement fetch 和 Git 子进程都不观察该取消。body 全寿命 timer 同样不能终止正在等待的扫描。
- 建议：把请求取消/绝对 deadline 贯穿 advertisement、所有 Git 调用及输入流；在受控进程组或隔离 worker 中启动 Git，取消/超限时收束整棵进程树并等待回收。增加真实 HTTP helper 挂起、客户端上传完即断开、deadline 到期三种有界验证，检查子孙进程、扫描名额及目录都被释放。不能仅靠 `timedOut` 标记宣称“到期 SIGKILL 即收束”。

## P2

### 3. advertisement 响应体耗时没有扣入总预算

- 位置：`src/gitproxy/push-gate.ts:392`、`:398`、`:446`。
- 失败场景：remainingMs 在 fetch 返回响应头后即扣减，后续 reader.read、解析、文件操作等耗时不再计入，之后 Git 调用仍使用旧的余额。独立探针使用**原生 fetch、真实 HTTP 服务、真实普通根提交 pack 和默认 Git 执行器**：上游立即发响应头、85ms 后发完合法 unborn advertisement，设置 totalBudgetMs=120；实测扫描约 **165ms** 才返回 `allow`。该复现未使用忽略 AbortSignal 的假 fetch。advertisement 自身的 timeout 仍有效，但其读 body 耗时被后续 Git 预算重复使用。
- 影响：服务器最终的 failCategory 检查通常仍拒绝过期请求，因此本项不据此声称保护内容已出站；实际问题是全寿命到期后仍继续扫描，延迟释放并发/目录，与“单请求总预算贯穿全部子进程”的验收声明不符。
- 建议：用单调时钟的绝对截止点计算每次剩余时间，覆盖从 pack 检查、advertisement 完整读取到最终 verdict 的全过程；结合 P1 #2 的取消信号，避免只累减几个 await 的局部耗时。补真实慢 advertisement body 回归。

### 4. 部署镜像 /bin/sh 的 ulimit -f 单位不是 KiB，实际文件上限只有声明的一半

- 位置：`src/gitproxy/push-gate.ts:211`、`:256`、`:504`。
- 失败场景：fileSizeKib 按字节数除以 1024 计算，却直接传给 Debian 镜像的 /bin/sh。对最终控制面镜像做只读、无网络的短容器探针：`ulimit -v 524288; ulimit -f 1024; exec git -c 'alias.showlimits=!cat /proc/self/limits' showlimits`。Git 子进程继承的实际 `Max address space=536870912 bytes` 正确，而 `Max file size=524288 bytes`，说明此 shell 的 -f 单位为 **512 字节块**。默认 512MiB pack 预算加 16MiB 余量，实际被设置为 264MiB，而非 528MiB。
- 影响：Linux 正常大 pack 会在预期阈值之前被拒，macOS 专项测试因跳过包装无法发现；同时限额失败可能触发 P1 #1 的 EPIPE。此处是可复核的单位错误，不能只归入“磁盘不足时合法最大 body 不保证成功”。
- 建议：针对选定 /bin/sh 明确使用 512 字节块计算并修正接口名称/注释，或采用明确单位的资源限制 API；设置失败必须拒绝，不能通过分号继续 exec。补镜像内读取 /proc 限额及小文件越限验证。

## 已独立确认闭合的内容与其他核验

- 五类旧探针独立重构：①新增 review-history.tf 后删除，最终树相同仍拒绝；②17000 条每条恰 256 字节的普通 name-status 记录、尾部 zzz.tf，4MiB 恰落在完整记录边界，按 limit-exceeded 拒绝；③真正空 bare 仓库分别首推保护文件/普通文件，前者拒绝且未建 main，后者成功；④`push --tags`，在扫描首次 Git 调用前将本地 main 改回干净 OID，仍拒绝且上游 tag 不存在；⑤字面反斜杠路径归一化后拒绝。拒绝场景检查上游 main 不推进。
- 额外独立验证修改 base.tf 后还原、侧分支新增后删除保护文件再 --no-ff merge，均拒绝；一次请求同时推干净 safe 和含保护历史的 main，整个请求拒绝，前后上游 show-ref 完全一致。没有把只检查 main 等同于所有 ref 零变化。
- 历史排除集仅由 advertisement 的 OID 派生；基线优先，最多 fetch 64 项。少排除只会扩大待检查提交集合，不会扩大可信排除集。独立构造 66 个不同普通上游 tip，再把含新增/删除保护历史的既有 tip 放入字典序靠后的 zzz，创建新 ref 时客户端发送合法空 pack；该 tip 没被取入，rev-parse 按 diff-failed 拒绝，未建目标 ref。由此确认超限也可能表现为**缺对象保守拒绝**，不只是文档所说的“多扫历史”；没有观察到放行风险。
- count=0 不是免扫描：仍执行 index-pack、new tip commit 解析、树差异和历史枚举。既有上游 tip 上创建分支正常放行；上述未取入 tip 的空 pack 按缺对象拒绝。普通失败码会 fail-closed，但 malformed pack 的流错误须按 P1 #1 修复。
- rev-list 与 diff 都使用同一有界 stdout 执行器；代码显式检查 rev-list overflow、timeout、失败码与 MAX_DIFF_COMMITS。额外注入 rev-list overflow=true，实测 limit-exceeded；这是接口错误旗标传播验证，没有声称实际生成了数 MiB 提交历史。真实 stdout 越限已由上述路径探针覆盖。
- 对象数上限、--max-input-size 参数、4 个扫描后第 5 个立即拒绝、pushGateTmpDir 传入内层扫描仓库均由专项测试覆盖，代码一致。移除了重复 index-pack。--max-input-size 限制输入字节，不等于限制对象展开总量；ulimit 是单进程地址空间/单文件限额，不是请求累计内存/磁盘配额。文档已明确 Pod 512Mi/emptyDir 1Gi 是服务失败兜底，四并发并不保证服务存活；本轮没有运行解压炸弹或 OOM 试验。macOS 确实跳过 Linux 包装。
- mkdtemp 成功后的总 finally 现已覆盖两次 open、写入、扫描和交接前异常；交接后由 dispose 负责清理。第二次 open 的 EIO 和第二次 body write 的 ENOSPC 注入真实经过服务器/真实 Git 客户端，均得到 503、目录清空。它们验证的是可捕获异常路径，不能证明进程级 EPIPE 已安全；测试中的“空仓库保护首推”第二阶段实际已有普通提交，本轮用两套真正空仓库补足负控。
- `timeout 600 npm run typecheck` 通过；`timeout 600 node --test --test-timeout=60000 tests/gitproxy-push-gate.test.ts tests/deploy-manifests.test.ts` **64/64 通过**，约49秒。独立真实链路探针分两组共6项均通过预期断言；资源探针则确认上文缺陷。未重复运行全量测试或重做实现方的破坏源码负面验证，以遵守只读约束。
- 供应链离线重算 PASS、失败数0、阻断性豁免命中4。2026-11-12 run-metadata、Trivy Metadata.ImageID 与本机 image inspect 一致：控制面 `sha256:e90938f7990f879d2e8a295cc26919dd405f67317746188c8489211f1b286105`；沙箱归档维持 `sha256:3970b179ecba534c2773e1f49e3faac0abfef4f89badf524c90a5c7a262158f3`。2026-11-11 已明确标注被取代。未更新漏洞库、未重扫、未核验 registry digest/生产集群镜像；短容器仅用于限额继承验证，未冒充重做全部镜像冒烟。
- 三条 Git HIGH 豁免如实承认网关解析不受信 pack，附到期复核与升级路径；归档中无修复版 HIGH 不阻断现有门禁，不能把这些条目写成消除风险的证明。本轮只核对归档和门禁逻辑，未在线断言发行版当前是否提供可升级版本。
- implementation/progress/handoff/production-readiness 对内容检测和 hardlink、审批、解压炸弹残余的收窄基本如实；但“总预算贯穿”“到期收束”“闭合 round-2 P1×3”的资源结论须在上述问题解决后成立，当前不能据专项全绿宣称完成。

资源收尾：独立上游、Git 子进程和临时目录均已收束；短限额容器 --rm 自动删除；临时探针脚本已删除。未遗留本轮监听、容器或 web/escaped-test-link.txt，未清理其他用户任务的存量资源。
