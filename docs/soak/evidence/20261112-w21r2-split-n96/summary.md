# soak soak-20261112151623

```
本地 soak 简表（mock 模型通道 · 单实例 · 非生产 24h soak）
并发会话 96 · 计划时长 180s
prompt 发出/完成: 5272/5272 · 重连 1279 · 显式终止 607 · 新建会话 700
unhandledRejection: 0 · uncaughtException: 0 · 网关审计 error 条目: 0
错误合计: 0（）· 停止放弃在途: 0 · 清理失败: 0
首 token: p50 255ms · p95 927ms · p99 1477ms (n=5272)（mock：管道开销参考）
完成耗时: p50 1302ms · p95 2115ms · p99 2472ms (n=5272)
重连到可操作: p50 308ms · p95 1059ms · p99 1760ms (n=1279)
RSS 首末: 139.4MB → 482.0MB · 整窗斜率 56614870.34 · 判定斜率(去预热) 24105782.28 bytes/min
heapUsed 首末: 34.8MB → 92.8MB · 判定斜率(去预热) -531673.93 bytes/min
external 首末: 13.4MB → 14.6MB · 判定斜率(去预热) 1575414.81 bytes/min
arrayBuffers 首末: 1.0MB → 2.1MB · 判定斜率(去预热) 1576299.37 bytes/min
sqlite WAL 首末: 0KB → 120086KB · 判定斜率(去预热) 2501130.09 bytes/min
fd 首末: 575 → 649 · 判定斜率(去预热) 11.66 个/min
state 目录首末: 38288KB → 244236KB（随会话/历史增长属活动比例，非泄漏判据）
审计文件首末: 242KB → 5565KB
perf 网关子进程: 事件循环利用率 p50 0.92 · p95 1.00 · max 1.00 · CPU 利用率 p50 0.37 · p95 0.42 · max 0.47 · 事件循环延迟 p95 419.14ms · max 1513.1ms
perf 驱动进程: 事件循环利用率 p50 0.04 · p95 0.05 · max 0.06 · CPU 利用率 p50 0.03 · p95 0.04 · max 0.05 · 事件循环延迟 p95 2.19ms · max 2.7ms
perf 持久化: 网关审计 append p95 8.22ms · 累计 15091 条 · modelgw 审计 p95 8.47ms · 累计 5225 条 · busy 占覆盖墙钟 56.0%（子进程覆盖窗 0–180s）
perf 宿主/mock: mock 累计 CPU 末值 0.8s · load1 末值 4.36
判定: FAIL
  ✓ errorsTotal: 0 ≤ 0（命令错误/超时聚合（含清理失败键））
  ✓ promptLoss: 0 ≤ 0（发出−完成−停止放弃；>0 = prompt 丢失）
  ✓ cleanupFailures: 0 ≤ 0（收尾清理失败数（清理步骤互不遮挡，确认 mock 退出后才返回））
  ✓ hardDeadlineExceeded: 0 ≤ 0（总时长硬上限（覆盖启动+运行+收尾）触发即 FAIL）
  ✓ unhandledRejection: 0 ≤ 0
  ✓ uncaughtException: 0 ≤ 0
  ✓ ttftP95Ms: 926.68 ≤ 3000（mock 通道：仅反映管道开销，不冒称真实模型 SLO）
  ✓ reconnectOperableP95Ms: 1058.92 ≤ 10000（重连到收到服务端首帧（attached 控制帧或快照/增量首帧））
  ✗ rssSlopeBytesPerMin: 24105782.28 ≤ 1048576（剔除前 60s 启动瞬态后的线性回归斜率）
  ✓ heapSlopeBytesPerMin: -531673.93 ≤ 1048576（剔除前 60s 启动瞬态后的线性回归斜率）
  ✗ fdSlopePerMin: 11.66 ≤ 2（剔除前 60s 启动瞬态后的线性回归斜率）
```
