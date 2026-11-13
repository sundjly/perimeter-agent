# soak soak-20261113073129

```
本地 soak 简表（mock 模型通道 · 单实例 · 非生产 24h soak）
并发会话 128 · 计划时长 180s
prompt 发出/完成: 5689/5689 · 重连 1357 · 显式终止 652 · 新建会话 780
unhandledRejection: 0 · uncaughtException: 0 · 网关审计 error 条目: 0
错误合计: 0（）· 停止放弃在途: 0 · 清理失败: 0
首 token: p50 226ms · p95 1204ms · p99 2087ms (n=5689)（mock：管道开销参考）
完成耗时: p50 1084ms · p95 2914ms · p99 3850ms (n=5689)
重连到可操作: p50 747ms · p95 2375ms · p99 3446ms (n=1357)
RSS 首末: 140.0MB → 689.5MB · 整窗斜率 109182149.89 · 判定斜率(去预热) 27123913.45 bytes/min
heapUsed 首末: 34.9MB → 206.4MB · 判定斜率(去预热) 11616648.14 bytes/min
external 首末: 13.5MB → 18.6MB · 判定斜率(去预热) 746376.06 bytes/min
arrayBuffers 首末: 0.9MB → 5.9MB · 判定斜率(去预热) 746376.06 bytes/min
sqlite WAL 首末: 0KB → 129128KB · 判定斜率(去预热) -19704697.5 bytes/min
fd 首末: 666 → 722 · 判定斜率(去预热) -76.21 个/min
state 目录首末: 33244KB → 272928KB（随会话/历史增长属活动比例，非泄漏判据）
审计文件首末: 257KB → 6053KB
perf 网关子进程: 事件循环利用率 p50 1.00 · p95 1.00 · max 1.00 · CPU 利用率 p50 0.44 · p95 0.47 · max 0.49 · 事件循环延迟 p95 797.18ms · max 2083.5ms
perf 驱动进程: 事件循环利用率 p50 0.04 · p95 0.05 · max 0.06 · CPU 利用率 p50 0.03 · p95 0.05 · max 0.06 · 事件循环延迟 p95 2.19ms · max 2.7ms
perf 持久化: 网关审计 append p95 7.72ms · 累计 16495 条 · modelgw 审计 p95 8.94ms · 累计 5667 条 · busy 占覆盖墙钟 59.4%（子进程覆盖窗 0–181s）
perf 宿主/mock: mock 累计 CPU 末值 0.8s · load1 末值 2.63
判定: FAIL
  ✓ errorsTotal: 0 ≤ 0（命令错误/超时聚合（含清理失败键））
  ✓ promptLoss: 0 ≤ 0（发出−完成−停止放弃；>0 = prompt 丢失）
  ✓ cleanupFailures: 0 ≤ 0（收尾清理失败数（清理步骤互不遮挡，确认 mock 退出后才返回））
  ✓ hardDeadlineExceeded: 0 ≤ 0（总时长硬上限（覆盖启动+运行+收尾）触发即 FAIL）
  ✓ unhandledRejection: 0 ≤ 0
  ✓ uncaughtException: 0 ≤ 0
  ✓ ttftP95Ms: 1203.76 ≤ 3000（mock 通道：仅反映管道开销，不冒称真实模型 SLO）
  ✓ reconnectOperableP95Ms: 2374.53 ≤ 10000（重连到收到服务端首帧（attached 控制帧或快照/增量首帧））
  ✗ rssSlopeBytesPerMin: 27123913.45 ≤ 1048576（剔除前 60s 启动瞬态后的线性回归斜率）
  ✗ heapSlopeBytesPerMin: 11616648.14 ≤ 1048576（剔除前 60s 启动瞬态后的线性回归斜率）
  ✓ fdSlopePerMin: -76.21 ≤ 2（剔除前 60s 启动瞬态后的线性回归斜率）
```
