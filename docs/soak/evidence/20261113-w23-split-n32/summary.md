# soak soak-20261113070428

```
本地 soak 简表（mock 模型通道 · 单实例 · 非生产 24h soak）
并发会话 32 · 计划时长 180s
prompt 发出/完成: 2451/2451 · 重连 609 · 显式终止 289 · 新建会话 321
unhandledRejection: 0 · uncaughtException: 0 · 网关审计 error 条目: 0
错误合计: 0（）· 停止放弃在途: 0 · 清理失败: 0
首 token: p50 145ms · p95 497ms · p99 610ms (n=2451)（mock：管道开销参考）
完成耗时: p50 459ms · p95 710ms · p99 921ms (n=2451)
重连到可操作: p50 8ms · p95 358ms · p99 456ms (n=609)
RSS 首末: 141.9MB → 344.3MB · 整窗斜率 38527164.96 · 判定斜率(去预热) 28984165.15 bytes/min
heapUsed 首末: 35.0MB → 35.4MB · 判定斜率(去预热) -9978061.33 bytes/min
external 首末: 13.5MB → 13.5MB · 判定斜率(去预热) 414505.95 bytes/min
arrayBuffers 首末: 0.9MB → 0.4MB · 判定斜率(去预热) -59872.67 bytes/min
sqlite WAL 首末: 0KB → 25880KB · 判定斜率(去预热) -5895429.5 bytes/min
fd 首末: 285 → 193 · 判定斜率(去预热) -47.98 个/min
state 目录首末: 24388KB → 107492KB（随会话/历史增长属活动比例，非泄漏判据）
审计文件首末: 109KB → 2580KB
perf 网关子进程: 事件循环利用率 p50 0.33 · p95 0.65 · max 0.69 · CPU 利用率 p50 0.19 · p95 0.31 · max 0.36 · 事件循环延迟 p95 43.11ms · max 57.0ms
perf 驱动进程: 事件循环利用率 p50 0.04 · p95 0.04 · max 0.04 · CPU 利用率 p50 0.03 · p95 0.03 · max 0.03 · 事件循环延迟 p95 1.91ms · max 1.9ms
perf 持久化: 网关审计 append p95 8.52ms · 累计 6944 条 · modelgw 审计 p95 0.47ms · 累计 2384 条 · busy 占覆盖墙钟 20.1%（子进程覆盖窗 0–176s）
perf 宿主/mock: mock 累计 CPU 末值 0.4s · load1 末值 1.48
判定: FAIL
  ✓ errorsTotal: 0 ≤ 0（命令错误/超时聚合（含清理失败键））
  ✓ promptLoss: 0 ≤ 0（发出−完成−停止放弃；>0 = prompt 丢失）
  ✓ cleanupFailures: 0 ≤ 0（收尾清理失败数（清理步骤互不遮挡，确认 mock 退出后才返回））
  ✓ hardDeadlineExceeded: 0 ≤ 0（总时长硬上限（覆盖启动+运行+收尾）触发即 FAIL）
  ✓ unhandledRejection: 0 ≤ 0
  ✓ uncaughtException: 0 ≤ 0
  ✓ ttftP95Ms: 497.07 ≤ 3000（mock 通道：仅反映管道开销，不冒称真实模型 SLO）
  ✓ reconnectOperableP95Ms: 358.14 ≤ 10000（重连到收到服务端首帧（attached 控制帧或快照/增量首帧））
  ✗ rssSlopeBytesPerMin: 28984165.15 ≤ 1048576（剔除前 60s 启动瞬态后的线性回归斜率）
  ✓ heapSlopeBytesPerMin: -9978061.33 ≤ 1048576（剔除前 60s 启动瞬态后的线性回归斜率）
  ✓ fdSlopePerMin: -47.98 ≤ 2（剔除前 60s 启动瞬态后的线性回归斜率）
```
