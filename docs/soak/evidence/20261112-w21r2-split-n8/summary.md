# soak soak-20261112150059

```
本地 soak 简表（mock 模型通道 · 单实例 · 非生产 24h soak）
并发会话 8 · 计划时长 180s
prompt 发出/完成: 765/765 · 重连 186 · 显式终止 90 · 新建会话 98
unhandledRejection: 0 · uncaughtException: 0 · 网关审计 error 条目: 0
错误合计: 0（）· 停止放弃在途: 0 · 清理失败: 0
首 token: p50 34ms · p95 105ms · p99 128ms (n=765)（mock：管道开销参考）
完成耗时: p50 104ms · p95 202ms · p99 247ms (n=765)
重连到可操作: p50 3ms · p95 22ms · p99 50ms (n=186)
RSS 首末: 143.2MB → 265.5MB · 整窗斜率 46323781.67 · 判定斜率(去预热) 47920636.85 bytes/min
heapUsed 首末: 34.9MB → 87.9MB · 判定斜率(去预热) 16161933.46 bytes/min
external 首末: 13.4MB → 15.5MB · 判定斜率(去预热) 962611.94 bytes/min
arrayBuffers 首末: 1.0MB → 2.9MB · 判定斜率(去预热) 962789.61 bytes/min
sqlite WAL 首末: 0KB → 11761KB · 判定斜率(去预热) -239135.31 bytes/min
fd 首末: 93 → 76 · 判定斜率(去预热) -5.48 个/min
state 目录首末: 8180KB → 27668KB（随会话/历史增长属活动比例，非泄漏判据）
审计文件首末: 33KB → 800KB
perf 网关子进程: 事件循环利用率 p50 0.18 · p95 0.27 · max 0.29 · CPU 利用率 p50 0.10 · p95 0.13 · max 0.14 · 事件循环延迟 p95 13.60ms · max 18.5ms
perf 驱动进程: 事件循环利用率 p50 0.05 · p95 0.06 · max 0.06 · CPU 利用率 p50 0.03 · p95 0.03 · max 0.04 · 事件循环延迟 p95 2.92ms · max 3.0ms
perf 持久化: 网关审计 append p95 12.19ms · 累计 2200 条 · modelgw 审计 p95 9.06ms · 累计 763 条 · busy 占覆盖墙钟 8.6%（子进程覆盖窗 0–180s）
perf 宿主/mock: mock 累计 CPU 末值 0.4s · load1 末值 3.53
判定: FAIL
  ✓ errorsTotal: 0 ≤ 0（命令错误/超时聚合（含清理失败键））
  ✓ promptLoss: 0 ≤ 0（发出−完成−停止放弃；>0 = prompt 丢失）
  ✓ cleanupFailures: 0 ≤ 0（收尾清理失败数（清理步骤互不遮挡，确认 mock 退出后才返回））
  ✓ hardDeadlineExceeded: 0 ≤ 0（总时长硬上限（覆盖启动+运行+收尾）触发即 FAIL）
  ✓ unhandledRejection: 0 ≤ 0
  ✓ uncaughtException: 0 ≤ 0
  ✓ ttftP95Ms: 104.61 ≤ 3000（mock 通道：仅反映管道开销，不冒称真实模型 SLO）
  ✓ reconnectOperableP95Ms: 21.86 ≤ 10000（重连到收到服务端首帧（attached 控制帧或快照/增量首帧））
  ✗ rssSlopeBytesPerMin: 47920636.85 ≤ 1048576（剔除前 60s 启动瞬态后的线性回归斜率）
  ✗ heapSlopeBytesPerMin: 16161933.46 ≤ 1048576（剔除前 60s 启动瞬态后的线性回归斜率）
  ✓ fdSlopePerMin: -5.48 ≤ 2（剔除前 60s 启动瞬态后的线性回归斜率）
```
