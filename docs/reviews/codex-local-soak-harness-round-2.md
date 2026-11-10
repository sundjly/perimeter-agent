VERDICT: changes_requested

# W18 local-soak-harness 第二轮评审

基点：main @ b90ab1c 的未提交工作区；2026-11-10。仅写本报告，未修改源码、测试、既有证据或根目录架构文档。未运行全量长测或长 soak。

## 阻断问题

1. **P1 — 总 deadline 耗尽时跳过服务关闭，返回后仍有监听与句柄；shutdown 到期也未准确设置硬上限标记。** `scripts/soak.ts:524`、`:527`、`:730`、`:756`、`:760`。worker 汇合耗尽 deadline 后，teardown 的 `budget <= 0` 在 `run()` 前抛错，因此 Gateway.shutdown（包括内层 Gateway.close 升级）和 ModelGateway.close 根本不会执行；随后却关闭审计、删除 runRoot 并返回。独立进程内负控吞掉 prompt（只替换 WebSocket.send，不改源码），运行 1s、grace 1s：约 **2123ms** 返回 FAIL，`hardDeadlineExceeded=true`、`cleanupFailures=2`，但 Gateway **59462**、ModelGateway **59461** 仍能接受 TCP 连接。探针显式调用两者 close 后才释放端口；期间出现审计锁已被删除的拒写日志。CLI 的 process.exit 会终止父进程，但不能替代 runSoak 的资源释放契约，进程内负控/调用者仍会遗留句柄。另，本轮已有 shutdown 挂起测试实测约 **5094ms**（总预算 5s）返回，报告却为 `hardDeadlineExceeded=false`：该标记只在 teardown 前检查，未记录清理期间到期；当前测试也不检查它。建议为强制关闭预留预算，到期必须实际执行强制收束，等待组件及 worker 完成后再删目录；在清理超时路径设置硬上限标记。补“worker 等待耗尽 deadline → 两端口关闭、无句柄/目录遗留”负控，并加强 shutdown 测试的硬上限断言（当前允许 5s+15s，不能证明所称总上限）。

2. **P2 — SIGINT/SIGTERM 仅在启动完成后注册，启动窗口中断绕过统一 finally。** `scripts/soak.ts:554`、`:585`、`:718`、`:722`。信号处理器在 mock、ModelGateway、Gateway 全部启动并创建 worker 后才注册。启动期间收到信号按 Node 默认行为退出，不执行异步 finally；exit 兜底只杀 mock，不删除 runRoot。独立子进程在 beforeGatewayListen 注入点发送 SIGINT（此时模型网关已启动）：子进程以 **SIGINT** 退出，临时目录 `perimeter-soak-20261110033921-AYLuNu` 仍存在。探针随后确认 mock PID **13325** 已退出并删除其专属目录。建议在首次创建自有资源时注册信号处理器，启动等待也支持停止/有界取消，所有阶段统一进入 teardown，并在最外层 finally 移除处理器；补启动期信号回归。

3. **P2 — 冒烟异常兜底仍直接强杀且不等待、不清理本次 runRoot。** `tests/soak-smoke.test.ts:151`、`:153`、`:156`、`:157`。40s 计时器确有 SIGTERM→等待→SIGKILL，但只有正常走到等待 exit 的路径才建立该计时器。启动日志断言失败或其他提前异常直接进入 finally：立即 SIGKILL harness/mock，没有等待 exit，也没有 finally 内的优雅关闭路径；runRoot 只存在于 try 内，finally 仅删除 outDir。因此实际超时强杀或启动断言失败时，本次 perimeter-soak-* 仍可遗留，测试返回也不能证明子进程已退出。建议在外层记录本次 runRoot/PID，所有异常共用有界 TERM→KILL→等待退出流程，最后清理并核验专属 runRoot、outDir 与端口；补强杀/启动异常负控。正常路径新增的 PID/目录/端口断言有效，但不足以闭合 round-1 第六条的异常路径。

## round-1 七项核对

| 项目 | 本轮结论 |
|---|---|
| 错误、promptLoss、cleanupFailures、hardDeadlineExceeded 判定 | 四项已纳入 evaluateSoak，发送失败负控 FAIL/退出码映射 1；硬上限标记仍有上述清理阶段漏记 |
| 统一生命周期、listen 失败清理 | 常规启动异常已进入 finally；beforeGatewayListen 抛错测试通过，mock/runRoot 清理确认；信号窗口与到期清理仍未闭合 |
| 启动+运行+收尾总 deadline、SIGINT | 未完全修复，见问题 1、2 |
| session.end 精确服务端成功确认 | 已修：4003 且原因精确等于“会话已终止”；吞掉 end 超时拒绝、其他关闭拒绝；与服务端和前端口径一致 |
| 重连保留 sessionId | 已修：next.sessionId 继承，同会话连续重连冒烟通过；归档重连数与配置一致 |
| 冒烟 finally、PID/目录/端口 | 正常路径与 outDir finally 已补；异常路径仍有问题 3 |
| latencyStats 大样本 | 已修：循环求 min/max，超过 20 万样本测试通过 |

## 新测试、既有孤儿修复与负面验证

- soak-negative 的 5 项包含真实 WS 服务端、真实 runSoak 资源及故障钩子，属于行为级验证；本轮全部通过且正常完成后无新增 mock/目录。listen 故障钩子验证启动清理路径；send 负控同时命中 errorsTotal/promptLoss。shutdown 负控验证 FAIL，但没有验证硬上限标记、端口释放或严格总预算，漏过问题 1。测试中的 WS 负例资源也未放 finally，断言失败时的无遗留保证不足。
- demo.ts 将 mock/SCM 的 exit 兜底前移至 waitForPort 前，改动小，不改变正常演示行为；它仍是 exit 兜底，不能据此证明所有挂起或 SIGKILL 路径安全。实现记录已把进程组收束列为后续，合理。未运行会产生仓库演示数据的完整 demo。
- restart-echo 将端口等待、审计初始化及 model.listen 纳入 try/finally，并增加退出竞速和超时，方向正确，既有行为回归通过。新增 `tests/restart-echo.test.ts:432` 用 **run 回调抛错** 验证清理，但旧实现的这个阶段原本就在 try/finally 内，因此该测试不能防止本次启动窗口修复被撤回；建议改为注入端口报告前退出/超时或 model.listen 拒绝，直接等待确切 mock PID 退出并断言专属目录删除。ps 不可用时返回空集也会使断言退化。这是新增回归的覆盖缺口，未另列产品阻断项。
- 文档记载的四组手工改坏→红→手工恢复步骤有具体失败断言。本轮遵守只读限制，没有重新改坏源码；不能独立证明历史修改操作过程。新增负控与本轮独立进程探针的实际结果见上。

## 证据与文档

- 五份 `20261110-r1-*` report.json 均绑定 b90ab1c 基点；按当前纯函数重新计算去预热资源斜率和 verdict，**五份 verdict 与 summary.md 均逐字匹配**。N=8 为 360 样本、最大间隔 5063ms；梯度各 36 样本、最大间隔最高 5204ms（N=32）。实现文档“≤5.2s”有轻微舍入偏差，非阻断。
- N=8 完成 7595 prompt，机器 FAIL 仅 RSS 趋势；四档梯度均 FAIL，失败项均为 RSS/heap 趋势，与新文档相符，不能沿用旧证据 N=1 PASS。N=8 末 5min RSS 复算 **0.22993 MiB/min**，新文档 0.23 正确。
- 证据未见实际 token、API key、密码或本机用户路径（检查键名/凭据模式及人工检查简表）；报告不含 prompt 内容。未发现放宽默认门槛掩盖 FAIL。
- RSS 具体来源与瓶颈组件大体已降为待验证假设，并保留“不排除泄漏”。仍有非阻断措辞建议：实现文档 §4 的“均为预热分配非泄漏证据”、§6.2/§7.4 的“仍处启动爬坡段”“预期产物”宜改为“可能受启动瞬态影响，需长跑验证”；现有数据不能确认每档 FAIL 的原因。N=16→32 的吞吐接近翻倍，称“拐点”亦宜谨慎，写为延迟上升、每会话吞吐略降的观察即可。
- COPY 口径已更正：package.json 确实被 COPY；新增 npm script 未改依赖、锁文件、src/web，soak 脚本本体未 COPY。未重建/重扫及未来重建须重新绑定身份的边界已写明。production-readiness 第 10/11 项仍 external_blocked/accepted-limitation，没有升级生产放行。

## 验证与收尾

- `timeout 600 npm run typecheck`：退出 0。
- `timeout 600 node --test --test-timeout=60000 tests/soak-report.test.ts tests/soak-negative.test.ts tests/soak-smoke.test.ts tests/restart-echo.test.ts tests/cursor-reconnect.test.ts tests/session-end.test.ts`：**42 pass / 0 fail / 0 skip**，约 20.67s。
- 所有独立探针与证据复算命令均包裹 timeout 600；本轮短 run 的计划时长 1s，信号探针配置 5s 且启动阶段即停止。没有全量长测、没有长 soak；未独立重跑文档所称 1173 项全量结果。
- 本轮 mock **12848、13325** 均已退出；探针端口 **59461/59462** 复查均关闭；本轮探针与测试拥有的临时目录已清理，`web/escaped-test-link.txt` 不存在。历史 mock **28 个 PID 集合完全不变**，未向其发送信号。
- 系统临时目录中另有本轮开始前即存在的 `perimeter-soak-20261110022346-hQOXup`（本地 10:23 创建，早于本轮约 11:38 启动）及两个 11 月 6 日的 restart-echo-* 目录；未删除，不冒称系统全局临时目录为空。

结论：正向行为与多数 round-1 修复已通过；仍有可复现的生命周期和硬上限缺陷，不属于仅剩文档措辞，本包暂不建议提交验收。
