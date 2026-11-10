VERDICT: changes_requested

# W18 local-soak-harness 第一轮评审

评审基点：main @ b90ab1c 的未提交工作区；2026-11-10。只读检查，唯一持久写入为本报告；未修改源码、测试或既有证据，未触碰根目录架构文档。负控仅在独立 Node 进程内替换方法，结束恢复/清理其拥有的资源。

## 阻断问题

1. **P1 — 错误及未完成 prompt 不参与判定，实际失败仍 exit 0。** `scripts/soak-report.ts:154`、`scripts/soak-report.ts:178`、`scripts/soak.ts:587`。`evaluateSoak` 只接纳 rejection/exception 两个计数，不检查 `errors`、审计 error、发出/完成差额；worker 捕获的超时/发送错误不会成为失败判据。5s、N=1 负控：第三次 prompt 的 `WebSocket.send` 抛错，结果 `promptsSent=33`、`promptsCompleted=32`、`errors={"review injected send failure":1}`，却 `verdict.pass=true`，按 CLI 映射为退出 0。建议把命令错误、未完成任务和清理失败纳入明确判据，报告简表也输出错误数；补此类负控，不能只验证延迟成功样本。

2. **P1 — 启动异常绕过清理，exit 兜底无法解决有活跃 handle 的挂起。** `scripts/soak.ts:342`、`scripts/soak.ts:375`、`scripts/soak.ts:405`、`scripts/soak.ts:648`。资源创建没有包在统一 `try/finally` 中，mock 启动后的 AuditLog/ModelGateway/Gateway 初始化失败，会跳过所有 close、kill 和目录删除；CLI catch 仅设置 `exitCode`，mock 的 stdout pipe/服务端等仍使父进程存活，`process.on("exit")` 因而不能保证执行。进程内注入 `Gateway.listen` 拒绝，`runSoak` 已 reject 时仍有 mock 子进程 PID 70709、临时目录 `perimeter-soak-20261110013404-DELhF8`，且 SIGINT handler 数为 0。探针随后显式关闭已创建组件、终止该 mock 并删除该目录，无遗留。建议从首次创建临时目录起统一持有并清理资源，覆盖启动、采样、报告写入失败；清理步骤互不遮挡，确认子进程退出后再返回。

3. **P1 — 所谓总时长硬上限并未约束收尾。** `scripts/soak.ts:523`、`scripts/soak.ts:540`、`scripts/soak.ts:541`、`scripts/soak.ts:549`。hardCap 仅再次设置 `stopping=true`，既不取消等待也不强制释放；worker 汇合后又在组件 shutdown 前清掉它，`gateway.shutdown`/其他 close 没有外层 deadline。负控将 Gateway.shutdown 暂挂：计划 5s，对外宣称上限 35s；第 38.002s `runSoak` 仍未返回，释放探针闸后约 37.958s 才返回，且仍 PASS。建议让总 deadline 覆盖启动和全部清理阶段，到期终止本次拥有的连接/子进程并明确失败；SIGINT 也应进入同一有界收尾路径。当前不能声称每次运行有总时长硬上限。

4. **P2 — session.end 计数只证明客户端主动断线，不证明服务端完成终止。** `scripts/soak.ts:268`、`scripts/soak.ts:492`。发送 end 后调用 `closeWs`，该函数立即发起客户端 close；超时也正常 resolve，代码不检查服务端关闭码、终止结果或 durable 标记，就递增 `sessionEnds`。5s、N=1 负控吞掉全部 end 命令：实际未发送 9 次 end，报告却写 `sessionEnds=9`、`errors={}`、PASS，最后网关仍有 10 个会话。建议单独等待服务端终止确认并验证结果，超时或拒绝计错；客户端清理 close 不能作为终止成功证据。冒烟中的 `sessionEnds>0` 目前也无法证明该全链路真实成功。

5. **P2 — 游标重连后丢失会话身份，后续配置的重连被静默跳过。** `scripts/soak.ts:215`、`scripts/soak.ts:231`、`scripts/soak.ts:472`、`scripts/soak.ts:489`。新连接 `sessionId` 初始为 null，只在收到 `session.ready` 时赋值；成功的游标增量路径在 `src/gateway/server.ts:2865` 补发增量后直接返回，不保证再次发 ready。代码也未把已知 sessionId 传给 next，所以后续 `if (sessionId !== null)` 跳过重连。上面的 5s 负控配置 `reconnectEvery=1`，32 个完成 prompt 仅计 16 次重连；归档默认 every=4/endEvery=8 的 7797 次完成仅有 976 次重连，与每个新会话只重连一次相符。建议创建重连对象时保留 sessionId 及必要游标元数据，补同一会话连续多次游标重连的断言。

6. **P2 — 冒烟失败/超时时会泄漏本次目录，强杀时还可能孤儿化 mock。** `tests/soak-smoke.test.ts:18`、`tests/soak-smoke.test.ts:35`、`tests/soak-smoke.test.ts:44`、`tests/soak-smoke.test.ts:78`。outDir 仅在所有断言成功后删除，无 `finally`；exit 非零或任何报告断言失败直接遗留 `soak-smoke-*`。55s killer 只 SIGKILL harness，不等待其关闭，也未收束子进程；SIGKILL 不执行 harness 的 exit handler，mock 可被留给 PID 1。测试没有实际检查 mock PID、runRoot 或端口，exit 0 不能替代这些断言。建议以 finally 清理测试资源，超时先有界优雅关闭，再清理明确归属的进程树并等待退出；断言本次进程、目录、端口均释放。

7. **P2 — 大样本延迟汇总会在长跑结束时抛 RangeError。** `scripts/soak-report.ts:114`、`scripts/soak-report.ts:115`。`Math.min(...values)`/`Math.max(...values)` 受函数参数数量限制。纯函数实测 `latencyStats(Array(200000).fill(10))` 抛 `RangeError: Maximum call stack size exceeded`。CLI 允许 24h 和 64 会话；按现有 N=8 约 4.33 prompt/s 的吞吐，24h 已约 37 万样本，会在跑完后无法生成报告，且越过后续 runRoot 清理。建议循环求 min/max 或复用排序结果，增加超过参数数量上限的样本测试；不要用参数展开处理长跑样本数组。

## 证据与文档核验

- 五份归档的分位数呈现、去预热资源斜率、阈值 verdict 及 summary 与 JSON 一致；复算五份 verdict 和 summary 均匹配。N=8 报告 360 个样本、最大间隔约 5.039s；四个梯度各 48 个样本、最大间隔约 5.080s，未发现所述休眠断档。未发现证据中含实际 token、上游密钥、密码或本机用户路径。
- 60s 预热窗与 ≥2min 护栏确实按代码生效；整窗斜率保留，N=8 的 RSS 默认门槛仍为 1048576 bytes/min，去预热斜率 2076953.716 bytes/min，真实输出 FAIL，没有放宽阈值掩盖此项。短跑 PASS 不含资源趋势判定，建议简表显式列 skipped，避免脱离文档误读。
- **非阻断文档修订：** `docs/implementation/local-soak-harness.md:81`、`:96`、`:106` 以及 handoff §8、production-readiness 第 10/11 项、progress 的归因表述应降为待验证假设。低 heap/fd 斜率不能证明没有任何 JS/fd 驻留，更不能识别 RSS 的具体原生来源；证据没有 sqlite 缓存测量、native profiling 或事件循环利用率/延迟，不能据此确认 sqlite/WAL/分配器或事件循环饱和。吞吐增长减缓与 p95 增长是事实，瓶颈组件未定位；mock 本身是独立子进程，不与网关共用一个事件循环。最后 5min 61 个样本的 RSS 斜率实际为 **135773 bytes/min（约 0.129 MiB/min）**，水位范围 320356352–320995328 bytes，不是文档所写精确 0.0 的“硬平台”。应写“末段明显趋缓，原因未证实”，不能把高并发短跑 FAIL 一概确认成预热尾段或据此排除泄漏。N=1 梯度机器判定为 PASS，N=4/16/32 为 FAIL；建议表中列明。
- production-readiness 第 10 项仍 external_blocked、第 11 项仍 accepted-limitation，progress 的 S7 定性没有转为生产放行；本地/mock/单实例/非 24h 的边界有明确声明。归因措辞修订后可保留这些本地参考指标。
- **非阻断 COPY 口径修订：** `package.json:26` 实际还新增 `soak` script，依赖、锁文件、src/web 无 diff。`deploy/control-plane.Dockerfile:31` 明确 COPY package.json，所以“全部变更不在 COPY 范围”的推理不成立。soak 脚本本体确实未 COPY，依赖与既有运行代码未变，可说明本包未改变现有已扫描镜像的运行内容、故未重建/重扫；若以后重建则 manifest 字节及镜像身份会变化，不能把旧扫描身份冒称为新镜像身份。
- `docs/implementation/local-soak-harness.md:118` 写 7 例并声称覆盖 parseSoakArgs，但当前实际是 8 个报告测试，未见参数解析测试；`:119` 声称断言 tmp 清理，实际没有对应检查。应按当前测试如实描述。

## 28 个历史 mock 进程的来源

评审前 `ps -axo pid,ppid,lstart,command` 确认 **28 个**，全部 PPID=1，启动时间为 **2026-11-04 至 2026-11-06**，均早于 W18 的 11 月 9–10 日运行，不能归咎于本包正常 soak 或新增 smoke。日期包含 Wed，文档只写 Thu/Fri 不完整。

- 15 个进程参数与既有 demo 的完整演示脚本相同：8442、11329、19783、20045、23661、24991、25422、48252、48567、72723、73733、76049、77538、92720、93244。另有 10 个文本/工具动作变体：74958、75613、76657、77283、77532、93091、93131、93171、93208、93247。命令行均调用既有 mock fixture；不能仅凭参数把它们归属到某一次 npm test。
- PID 11267 参数为 `ok(delayMs=800), done`；PID 65243、69584 参数与 `tests/restart-echo.test.ts:139` 的 `r1-第一次 / r1-恢复续跑 / r2-run` 脚本一致，69584 同时段还有历史 gateway-process PID 69585。这支持来自既有演示/测试链路的判断；由于已被 PID 1 收养，原父进程已不可由当前 ps 直接恢复，不能声称精确原始调用者已证实。
- 本轮没有清理历史进程。新增测试和负控结束后复查，28 个历史 mock PID 集合不变；本轮异常启动探针的 PID 70709 已由探针显式清理，不能把该负控的可复现泄漏路径解释为正常路径已经安全。

## 本轮验证与限制

- `timeout 600 npm run typecheck`：退出 0。
- `timeout 600 node --test --test-timeout=60000 tests/soak-report.test.ts tests/soak-smoke.test.ts`：9 pass / 0 fail，约 15.73s。
- `timeout 600 node --test --test-timeout=60000 --test-concurrency=4 tests/soak-report.test.ts tests/soak-smoke.test.ts tests/cursor-reconnect.test.ts tests/session-end.test.ts`：28 pass / 0 fail，约 15.55s；覆盖与其他 Gateway 测试并发的本地正向场景，不等同于已复核全量 npm test 的 1166/0/0 声明。
- 所有执行验证均以 timeout 600 包裹；没有全量长测、没有新增 30min soak。负控 plannedDuration 均为 5s，最长收尾负控墙钟约 38s。
- 收尾复查：历史 28 个 mock PID 无新增、无缺失；已识别探针 PID 69171/69169/70709/72197 均不存在；临时目录 `perimeter-soak-*`、`soak-smoke-*` 均为空；探针网关端口 62468/62469/63093 均拒绝连接；`web/escaped-test-link.txt` 不存在。正常路径与负控最终均已清理本次资源。

存在工具判定与生命周期的实质问题，不能按“仅剩文档措辞”批准。建议修复以上问题后补失败路径回归，再复审；无需为纯文档措辞单独升级生产就绪状态。
