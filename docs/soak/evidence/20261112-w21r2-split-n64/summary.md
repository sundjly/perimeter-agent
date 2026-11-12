# soak soak-20261112151317

```
本地 soak 简表（mock 模型通道 · 单实例 · 非生产 24h soak）
并发会话 64 · 计划时长 180s
prompt 发出/完成: 4258/4258 · 重连 1021 · 显式终止 499 · 新建会话 563
unhandledRejection: 0 · uncaughtException: 0 · 网关审计 error 条目: 0
错误合计: 0（）· 停止放弃在途: 0 · 清理失败: 0
首 token: p50 175ms · p95 565ms · p99 722ms (n=4258)（mock：管道开销参考）
完成耗时: p50 799ms · p95 1331ms · p99 1535ms (n=4258)
重连到可操作: p50 94ms · p95 463ms · p99 745ms (n=1021)
RSS 首末: 142.7MB → 491.3MB · 整窗斜率 73973970.56 · 判定斜率(去预热) 39243439.04 bytes/min
heapUsed 首末: 34.5MB → 87.8MB · 判定斜率(去预热) -48735207.47 bytes/min
external 首末: 13.5MB → 17.4MB · 判定斜率(去预热) 1031949.5 bytes/min
arrayBuffers 首末: 1.1MB → 4.8MB · 判定斜率(去预热) 799492.69 bytes/min
sqlite WAL 首末: 0KB → 81215KB · 判定斜率(去预热) 3481676.21 bytes/min
fd 首末: 457 → 449 · 判定斜率(去预热) 1.37 个/min
state 目录首末: 38256KB → 165708KB（随会话/历史增长属活动比例，非泄漏判据）
审计文件首末: 184KB → 4494KB
perf 网关子进程: 事件循环利用率 p50 0.75 · p95 0.94 · max 0.98 · CPU 利用率 p50 0.31 · p95 0.41 · max 0.43 · 事件循环延迟 p95 126.35ms · max 174.1ms
perf 驱动进程: 事件循环利用率 p50 0.04 · p95 0.05 · max 0.05 · CPU 利用率 p50 0.03 · p95 0.04 · max 0.05 · 事件循环延迟 p95 2.41ms · max 2.5ms
perf 持久化: 网关审计 append p95 8.36ms · 累计 11988 条 · modelgw 审计 p95 8.48ms · 累计 4147 条 · busy 占覆盖墙钟 45.3%（子进程覆盖窗 0–177s）
perf 宿主/mock: mock 累计 CPU 末值 0.8s · load1 末值 4.29
判定: FAIL
  ✓ errorsTotal: 0 ≤ 0（命令错误/超时聚合（含清理失败键））
  ✓ promptLoss: 0 ≤ 0（发出−完成−停止放弃；>0 = prompt 丢失）
  ✓ cleanupFailures: 0 ≤ 0（收尾清理失败数（清理步骤互不遮挡，确认 mock 退出后才返回））
  ✓ hardDeadlineExceeded: 0 ≤ 0（总时长硬上限（覆盖启动+运行+收尾）触发即 FAIL）
  ✓ unhandledRejection: 0 ≤ 0
  ✓ uncaughtException: 0 ≤ 0
  ✓ ttftP95Ms: 564.6 ≤ 3000（mock 通道：仅反映管道开销，不冒称真实模型 SLO）
  ✓ reconnectOperableP95Ms: 462.79 ≤ 10000（重连到收到服务端首帧（attached 控制帧或快照/增量首帧））
  ✗ rssSlopeBytesPerMin: 39243439.04 ≤ 1048576（剔除前 60s 启动瞬态后的线性回归斜率）
  ✓ heapSlopeBytesPerMin: -48735207.47 ≤ 1048576（剔除前 60s 启动瞬态后的线性回归斜率）
  ✓ fdSlopePerMin: 1.37 ≤ 2（剔除前 60s 启动瞬态后的线性回归斜率）
```
