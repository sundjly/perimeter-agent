# soak soak-20261112151934

```
本地 soak 简表（mock 模型通道 · 单实例 · 非生产 24h soak）
并发会话 128 · 计划时长 180s
prompt 发出/完成: 5390/5390 · 重连 1288 · 显式终止 606 · 新建会话 731
unhandledRejection: 0 · uncaughtException: 0 · 网关审计 error 条目: 0
错误合计: 5（session.ready 超时:5）· 停止放弃在途: 0 · 清理失败: 0
首 token: p50 364ms · p95 1504ms · p99 1928ms (n=5390)（mock：管道开销参考）
完成耗时: p50 1752ms · p95 2860ms · p99 3735ms (n=5390)
重连到可操作: p50 500ms · p95 2259ms · p99 3633ms (n=1288)
RSS 首末: 143.0MB → 674.0MB · 整窗斜率 103162058.46 · 判定斜率(去预热) 23232883.34 bytes/min
heapUsed 首末: 34.6MB → 140.7MB · 判定斜率(去预热) 10796174.88 bytes/min
external 首末: 13.5MB → 21.5MB · 判定斜率(去预热) 1427667.92 bytes/min
arrayBuffers 首末: 1.1MB → 3.3MB · 判定斜率(去预热) 833019.14 bytes/min
sqlite WAL 首末: 0KB → 142477KB · 判定斜率(去预热) -20457092.7 bytes/min
fd 首末: 668 → 736 · 判定斜率(去预热) -119.54 个/min
state 目录首末: 34180KB → 278928KB（随会话/历史增长属活动比例，非泄漏判据）
审计文件首末: 261KB → 5720KB
perf 网关子进程: 事件循环利用率 p50 1.00 · p95 1.00 · max 1.00 · CPU 利用率 p50 0.41 · p95 0.48 · max 0.51 · 事件循环延迟 p95 981.15ms · max 1914.7ms
perf 驱动进程: 事件循环利用率 p50 0.05 · p95 0.06 · max 0.07 · CPU 利用率 p50 0.03 · p95 0.05 · max 0.06 · 事件循环延迟 p95 2.49ms · max 2.7ms
perf 持久化: 网关审计 append p95 9.18ms · 累计 15556 条 · modelgw 审计 p95 8.86ms · 累计 5365 条 · busy 占覆盖墙钟 56.9%（子进程覆盖窗 0–182s）
perf 宿主/mock: mock 累计 CPU 末值 0.8s · load1 末值 6.75
判定: FAIL
  ✗ errorsTotal: 5 ≤ 0（命令错误/超时聚合（含清理失败键））
  ✓ promptLoss: 0 ≤ 0（发出−完成−停止放弃；>0 = prompt 丢失）
  ✓ cleanupFailures: 0 ≤ 0（收尾清理失败数（清理步骤互不遮挡，确认 mock 退出后才返回））
  ✓ hardDeadlineExceeded: 0 ≤ 0（总时长硬上限（覆盖启动+运行+收尾）触发即 FAIL）
  ✓ unhandledRejection: 0 ≤ 0
  ✓ uncaughtException: 0 ≤ 0
  ✓ ttftP95Ms: 1503.59 ≤ 3000（mock 通道：仅反映管道开销，不冒称真实模型 SLO）
  ✓ reconnectOperableP95Ms: 2258.99 ≤ 10000（重连到收到服务端首帧（attached 控制帧或快照/增量首帧））
  ✗ rssSlopeBytesPerMin: 23232883.34 ≤ 1048576（剔除前 60s 启动瞬态后的线性回归斜率）
  ✗ heapSlopeBytesPerMin: 10796174.88 ≤ 1048576（剔除前 60s 启动瞬态后的线性回归斜率）
  ✓ fdSlopePerMin: -119.54 ≤ 2（剔除前 60s 启动瞬态后的线性回归斜率）
```
