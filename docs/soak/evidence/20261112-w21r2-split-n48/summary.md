# soak soak-20261112151009

```
本地 soak 简表（mock 模型通道 · 单实例 · 非生产 24h soak）
并发会话 48 · 计划时长 180s
prompt 发出/完成: 3688/3688 · 重连 896 · 显式终止 433 · 新建会话 481
unhandledRejection: 0 · uncaughtException: 0 · 网关审计 error 条目: 0
错误合计: 0（）· 停止放弃在途: 0 · 清理失败: 0
首 token: p50 94ms · p95 423ms · p99 796ms (n=3688)（mock：管道开销参考）
完成耗时: p50 363ms · p95 1018ms · p99 1291ms (n=3688)
重连到可操作: p50 48ms · p95 404ms · p99 637ms (n=896)
RSS 首末: 139.7MB → 356.1MB · 整窗斜率 34953684.61 · 判定斜率(去预热) 9837740.01 bytes/min
heapUsed 首末: 34.6MB → 71.8MB · 判定斜率(去预热) -2794374.31 bytes/min
external 首末: 13.5MB → 15.1MB · 判定斜率(去预热) -486834.93 bytes/min
arrayBuffers 首末: 1.1MB → 2.5MB · 判定斜率(去预热) -486834.93 bytes/min
sqlite WAL 首末: 0KB → 57142KB · 判定斜率(去预热) 2317295.17 bytes/min
fd 首末: 374 → 322 · 判定斜率(去预热) 26.01 个/min
state 目录首末: 31064KB → 141668KB（随会话/历史增长属活动比例，非泄漏判据）
审计文件首末: 150KB → 3878KB
perf 网关子进程: 事件循环利用率 p50 0.66 · p95 0.83 · max 0.88 · CPU 利用率 p50 0.29 · p95 0.35 · max 0.37 · 事件循环延迟 p95 84.05ms · max 95.2ms
perf 驱动进程: 事件循环利用率 p50 0.04 · p95 0.06 · max 0.10 · CPU 利用率 p50 0.03 · p95 0.04 · max 0.08 · 事件循环延迟 p95 2.57ms · max 3.0ms
perf 持久化: 网关审计 append p95 8.26ms · 累计 10412 条 · modelgw 审计 p95 8.08ms · 累计 3576 条 · busy 占覆盖墙钟 39.5%（子进程覆盖窗 0–177s）
perf 宿主/mock: mock 累计 CPU 末值 0.8s · load1 末值 7.33
判定: FAIL
  ✓ errorsTotal: 0 ≤ 0（命令错误/超时聚合（含清理失败键））
  ✓ promptLoss: 0 ≤ 0（发出−完成−停止放弃；>0 = prompt 丢失）
  ✓ cleanupFailures: 0 ≤ 0（收尾清理失败数（清理步骤互不遮挡，确认 mock 退出后才返回））
  ✓ hardDeadlineExceeded: 0 ≤ 0（总时长硬上限（覆盖启动+运行+收尾）触发即 FAIL）
  ✓ unhandledRejection: 0 ≤ 0
  ✓ uncaughtException: 0 ≤ 0
  ✓ ttftP95Ms: 422.99 ≤ 3000（mock 通道：仅反映管道开销，不冒称真实模型 SLO）
  ✓ reconnectOperableP95Ms: 404.23 ≤ 10000（重连到收到服务端首帧（attached 控制帧或快照/增量首帧））
  ✗ rssSlopeBytesPerMin: 9837740.01 ≤ 1048576（剔除前 60s 启动瞬态后的线性回归斜率）
  ✓ heapSlopeBytesPerMin: -2794374.31 ≤ 1048576（剔除前 60s 启动瞬态后的线性回归斜率）
  ✗ fdSlopePerMin: 26.01 ≤ 2（剔除前 60s 启动瞬态后的线性回归斜率）
```
