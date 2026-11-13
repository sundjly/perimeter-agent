# soak soak-20261113070846

```
本地 soak 简表（mock 模型通道 · 单实例 · 非生产 24h soak）
并发会话 32 · 计划时长 180s
prompt 发出/完成: 2786/2786 · 重连 675 · 显式终止 323 · 新建会话 355
unhandledRejection: 0 · uncaughtException: 0 · 网关审计 error 条目: 0
错误合计: 0（）· 停止放弃在途: 0 · 清理失败: 0
首 token: p50 54ms · p95 228ms · p99 459ms (n=2786)（mock：管道开销参考）
完成耗时: p50 177ms · p95 584ms · p99 811ms (n=2786)
重连到可操作: p50 8ms · p95 151ms · p99 341ms (n=675)
RSS 首末: 140.7MB → 385.0MB · 整窗斜率 56953296.9 · 判定斜率(去预热) 53480215.05 bytes/min
heapUsed 首末: 35.1MB → 73.3MB · 判定斜率(去预热) 5008678.07 bytes/min
external 首末: 13.5MB → 13.8MB · 判定斜率(去预热) 585652.27 bytes/min
arrayBuffers 首末: 0.9MB → 1.1MB · 判定斜率(去预热) 585652.27 bytes/min
sqlite WAL 首末: 0KB → 52966KB · 判定斜率(去预热) 979643.08 bytes/min
fd 首末: 284 → 188 · 判定斜率(去预热) -8.83 个/min
state 目录首末: 24460KB → 110212KB（随会话/历史增长属活动比例，非泄漏判据）
审计文件首末: 109KB → 2910KB
perf 网关子进程: 事件循环利用率 p50 0.55 · p95 0.66 · max 0.72 · CPU 利用率 p50 0.27 · p95 0.31 · max 0.34 · 事件循环延迟 p95 44.65ms · max 47.2ms
perf 驱动进程: 事件循环利用率 p50 0.04 · p95 0.05 · max 0.60 · CPU 利用率 p50 0.03 · p95 0.04 · max 0.59 · 事件循环延迟 p95 2.01ms · max 2.1ms
perf 持久化: 网关审计 append p95 8.50ms · 累计 7993 条 · modelgw 审计 p95 8.50ms · 累计 2786 条 · busy 占覆盖墙钟 30.2%（子进程覆盖窗 0–180s）
perf 宿主/mock: mock 累计 CPU 末值 0.8s · load1 末值 2.05
判定: FAIL
  ✓ errorsTotal: 0 ≤ 0（命令错误/超时聚合（含清理失败键））
  ✓ promptLoss: 0 ≤ 0（发出−完成−停止放弃；>0 = prompt 丢失）
  ✓ cleanupFailures: 0 ≤ 0（收尾清理失败数（清理步骤互不遮挡，确认 mock 退出后才返回））
  ✓ hardDeadlineExceeded: 0 ≤ 0（总时长硬上限（覆盖启动+运行+收尾）触发即 FAIL）
  ✓ unhandledRejection: 0 ≤ 0
  ✓ uncaughtException: 0 ≤ 0
  ✓ ttftP95Ms: 228.25 ≤ 3000（mock 通道：仅反映管道开销，不冒称真实模型 SLO）
  ✓ reconnectOperableP95Ms: 151.45 ≤ 10000（重连到收到服务端首帧（attached 控制帧或快照/增量首帧））
  ✗ rssSlopeBytesPerMin: 53480215.05 ≤ 1048576（剔除前 60s 启动瞬态后的线性回归斜率）
  ✗ heapSlopeBytesPerMin: 5008678.07 ≤ 1048576（剔除前 60s 启动瞬态后的线性回归斜率）
  ✓ fdSlopePerMin: -8.83 ≤ 2（剔除前 60s 启动瞬态后的线性回归斜率）
```
