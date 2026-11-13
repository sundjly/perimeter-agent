# soak soak-20261113072036

```
本地 soak 简表（mock 模型通道 · 单实例 · 非生产 24h soak）
并发会话 64 · 计划时长 180s
prompt 发出/完成: 4074/4074 · 重连 983 · 显式终止 466 · 新建会话 530
unhandledRejection: 0 · uncaughtException: 0 · 网关审计 error 条目: 0
错误合计: 0（）· 停止放弃在途: 0 · 清理失败: 0
首 token: p50 272ms · p95 938ms · p99 1043ms (n=4074)（mock：管道开销参考）
完成耗时: p50 929ms · p95 1194ms · p99 1889ms (n=4074)
重连到可操作: p50 21ms · p95 747ms · p99 1004ms (n=983)
RSS 首末: 141.6MB → 387.1MB · 整窗斜率 30264225.9 · 判定斜率(去预热) 32195742.15 bytes/min
heapUsed 首末: 35.1MB → 65.0MB · 判定斜率(去预热) -2420837.16 bytes/min
external 首末: 13.5MB → 13.7MB · 判定斜率(去预热) -168286.87 bytes/min
arrayBuffers 首末: 0.9MB → 1.0MB · 判定斜率(去预热) -168286.87 bytes/min
sqlite WAL 首末: 0KB → 82728KB · 判定斜率(去预热) 1352986.08 bytes/min
fd 首末: 486 → 399 · 判定斜率(去预热) -18.51 个/min
state 目录首末: 33860KB → 188724KB（随会话/历史增长属活动比例，非泄漏判据）
审计文件首末: 171KB → 4274KB
perf 网关子进程: 事件循环利用率 p50 0.58 · p95 0.93 · max 1.00 · CPU 利用率 p50 0.30 · p95 0.43 · max 0.48 · 事件循环延迟 p95 119.90ms · max 313.3ms
perf 驱动进程: 事件循环利用率 p50 0.04 · p95 0.05 · max 0.22 · CPU 利用率 p50 0.03 · p95 0.04 · max 0.19 · 事件循环延迟 p95 1.97ms · max 2.1ms
perf 持久化: 网关审计 append p95 8.34ms · 累计 11642 条 · modelgw 审计 p95 3.21ms · 累计 4015 条 · busy 占覆盖墙钟 32.6%（子进程覆盖窗 0–179s）
perf 宿主/mock: mock 累计 CPU 末值 0.5s · load1 末值 1.22
判定: FAIL
  ✓ errorsTotal: 0 ≤ 0（命令错误/超时聚合（含清理失败键））
  ✓ promptLoss: 0 ≤ 0（发出−完成−停止放弃；>0 = prompt 丢失）
  ✓ cleanupFailures: 0 ≤ 0（收尾清理失败数（清理步骤互不遮挡，确认 mock 退出后才返回））
  ✓ hardDeadlineExceeded: 0 ≤ 0（总时长硬上限（覆盖启动+运行+收尾）触发即 FAIL）
  ✓ unhandledRejection: 0 ≤ 0
  ✓ uncaughtException: 0 ≤ 0
  ✓ ttftP95Ms: 938.03 ≤ 3000（mock 通道：仅反映管道开销，不冒称真实模型 SLO）
  ✓ reconnectOperableP95Ms: 746.87 ≤ 10000（重连到收到服务端首帧（attached 控制帧或快照/增量首帧））
  ✗ rssSlopeBytesPerMin: 32195742.15 ≤ 1048576（剔除前 60s 启动瞬态后的线性回归斜率）
  ✓ heapSlopeBytesPerMin: -2420837.16 ≤ 1048576（剔除前 60s 启动瞬态后的线性回归斜率）
  ✓ fdSlopePerMin: -18.51 ≤ 2（剔除前 60s 启动瞬态后的线性回归斜率）
```
