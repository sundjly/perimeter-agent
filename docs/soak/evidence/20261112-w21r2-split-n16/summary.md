# soak soak-20261112150400

```
本地 soak 简表（mock 模型通道 · 单实例 · 非生产 24h soak）
并发会话 16 · 计划时长 180s
prompt 发出/完成: 1494/1494 · 重连 368 · 显式终止 176 · 新建会话 192
unhandledRejection: 0 · uncaughtException: 0 · 网关审计 error 条目: 0
错误合计: 0（）· 停止放弃在途: 0 · 清理失败: 0
首 token: p50 38ms · p95 150ms · p99 214ms (n=1494)（mock：管道开销参考）
完成耗时: p50 104ms · p95 317ms · p99 380ms (n=1494)
重连到可操作: p50 2ms · p95 64ms · p99 140ms (n=368)
RSS 首末: 143.3MB → 286.9MB · 整窗斜率 29021755.74 · 判定斜率(去预热) 16364734.12 bytes/min
heapUsed 首末: 34.8MB → 45.2MB · 判定斜率(去预热) 3897708.94 bytes/min
external 首末: 13.4MB → 13.3MB · 判定斜率(去预热) 578074.01 bytes/min
arrayBuffers 首末: 1.0MB → 0.7MB · 判定斜率(去预热) 578074.01 bytes/min
sqlite WAL 首末: 0KB → 14931KB · 判定斜率(去预热) -1366741.03 bytes/min
fd 首末: 157 → 119 · 判定斜率(去预热) -5.26 个/min
state 目录首末: 12244KB → 59092KB（随会话/历史增长属活动比例，非泄漏判据）
审计文件首末: 54KB → 1565KB
perf 网关子进程: 事件循环利用率 p50 0.34 · p95 0.40 · max 0.50 · CPU 利用率 p50 0.16 · p95 0.20 · max 0.24 · 事件循环延迟 p95 21.17ms · max 24.6ms
perf 驱动进程: 事件循环利用率 p50 0.05 · p95 0.05 · max 0.06 · CPU 利用率 p50 0.03 · p95 0.03 · max 0.04 · 事件循环延迟 p95 2.86ms · max 2.9ms
perf 持久化: 网关审计 append p95 9.19ms · 累计 4226 条 · modelgw 审计 p95 8.85ms · 累计 1457 条 · busy 占覆盖墙钟 16.6%（子进程覆盖窗 0–175s）
perf 宿主/mock: mock 累计 CPU 末值 0.6s · load1 末值 4.51
判定: FAIL
  ✓ errorsTotal: 0 ≤ 0（命令错误/超时聚合（含清理失败键））
  ✓ promptLoss: 0 ≤ 0（发出−完成−停止放弃；>0 = prompt 丢失）
  ✓ cleanupFailures: 0 ≤ 0（收尾清理失败数（清理步骤互不遮挡，确认 mock 退出后才返回））
  ✓ hardDeadlineExceeded: 0 ≤ 0（总时长硬上限（覆盖启动+运行+收尾）触发即 FAIL）
  ✓ unhandledRejection: 0 ≤ 0
  ✓ uncaughtException: 0 ≤ 0
  ✓ ttftP95Ms: 149.62 ≤ 3000（mock 通道：仅反映管道开销，不冒称真实模型 SLO）
  ✓ reconnectOperableP95Ms: 64.08 ≤ 10000（重连到收到服务端首帧（attached 控制帧或快照/增量首帧））
  ✗ rssSlopeBytesPerMin: 16364734.12 ≤ 1048576（剔除前 60s 启动瞬态后的线性回归斜率）
  ✗ heapSlopeBytesPerMin: 3897708.94 ≤ 1048576（剔除前 60s 启动瞬态后的线性回归斜率）
  ✓ fdSlopePerMin: -5.26 ≤ 2（剔除前 60s 启动瞬态后的线性回归斜率）
```
