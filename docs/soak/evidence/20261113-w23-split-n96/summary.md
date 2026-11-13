# soak soak-20261113072345

```
本地 soak 简表（mock 模型通道 · 单实例 · 非生产 24h soak）
并发会话 96 · 计划时长 180s
prompt 发出/完成: 5020/5020 · 重连 1222 · 显式终止 592 · 新建会话 688
unhandledRejection: 0 · uncaughtException: 0 · 网关审计 error 条目: 0
错误合计: 0（）· 停止放弃在途: 0 · 清理失败: 0
首 token: p50 393ms · p95 1420ms · p99 1588ms (n=5020)（mock：管道开销参考）
完成耗时: p50 1316ms · p95 1962ms · p99 2767ms (n=5020)
重连到可操作: p50 58ms · p95 1046ms · p99 1347ms (n=1222)
RSS 首末: 141.4MB → 467.6MB · 整窗斜率 48377629.37 · 判定斜率(去预热) -17255573.33 bytes/min
heapUsed 首末: 35.1MB → 101.9MB · 判定斜率(去预热) -34180403.95 bytes/min
external 首末: 13.5MB → 27.3MB · 判定斜率(去预热) 3022221.87 bytes/min
arrayBuffers 首末: 0.9MB → 14.6MB · 判定斜率(去预热) 3372283.29 bytes/min
sqlite WAL 首末: 0KB → 63222KB · 判定斜率(去预热) -7893944.78 bytes/min
fd 首末: 590 → 570 · 判定斜率(去预热) 7.07 个/min
state 目录首末: 41624KB → 202260KB（随会话/历史增长属活动比例，非泄漏判据）
审计文件首末: 254KB → 5350KB
perf 网关子进程: 事件循环利用率 p50 0.69 · p95 1.00 · max 1.00 · CPU 利用率 p50 0.32 · p95 0.49 · max 0.53 · 事件循环延迟 p95 358.42ms · max 1384.1ms
perf 驱动进程: 事件循环利用率 p50 0.04 · p95 0.05 · max 0.20 · CPU 利用率 p50 0.03 · p95 0.05 · max 0.21 · 事件循环延迟 p95 1.98ms · max 2.1ms
perf 持久化: 网关审计 append p95 9.51ms · 累计 14150 条 · modelgw 审计 p95 0.60ms · 累计 4875 条 · busy 占覆盖墙钟 40.5%（子进程覆盖窗 0–176s）
perf 宿主/mock: mock 累计 CPU 末值 0.6s · load1 末值 1.33
判定: FAIL
  ✓ errorsTotal: 0 ≤ 0（命令错误/超时聚合（含清理失败键））
  ✓ promptLoss: 0 ≤ 0（发出−完成−停止放弃；>0 = prompt 丢失）
  ✓ cleanupFailures: 0 ≤ 0（收尾清理失败数（清理步骤互不遮挡，确认 mock 退出后才返回））
  ✓ hardDeadlineExceeded: 0 ≤ 0（总时长硬上限（覆盖启动+运行+收尾）触发即 FAIL）
  ✓ unhandledRejection: 0 ≤ 0
  ✓ uncaughtException: 0 ≤ 0
  ✓ ttftP95Ms: 1420.15 ≤ 3000（mock 通道：仅反映管道开销，不冒称真实模型 SLO）
  ✓ reconnectOperableP95Ms: 1045.83 ≤ 10000（重连到收到服务端首帧（attached 控制帧或快照/增量首帧））
  ✓ rssSlopeBytesPerMin: -17255573.33 ≤ 1048576（剔除前 60s 启动瞬态后的线性回归斜率）
  ✓ heapSlopeBytesPerMin: -34180403.95 ≤ 1048576（剔除前 60s 启动瞬态后的线性回归斜率）
  ✗ fdSlopePerMin: 7.07 ≤ 2（剔除前 60s 启动瞬态后的线性回归斜率）
```
