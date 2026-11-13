# soak soak-20261113072653

```
本地 soak 简表（mock 模型通道 · 单实例 · 非生产 24h soak）
并发会话 128 · 计划时长 180s
prompt 发出/完成: 5824/5824 · 重连 1377 · 显式终止 667 · 新建会话 794
unhandledRejection: 0 · uncaughtException: 0 · 网关审计 error 条目: 0
错误合计: 0（）· 停止放弃在途: 0 · 清理失败: 0
首 token: p50 614ms · p95 1635ms · p99 1917ms (n=5824)（mock：管道开销参考）
完成耗时: p50 1939ms · p95 2425ms · p99 2960ms (n=5824)
重连到可操作: p50 186ms · p95 1308ms · p99 1617ms (n=1377)
RSS 首末: 141.4MB → 564.7MB · 整窗斜率 83111158.08 · 判定斜率(去预热) 24886363.79 bytes/min
heapUsed 首末: 34.6MB → 108.1MB · 判定斜率(去预热) -21024113.01 bytes/min
external 首末: 13.5MB → 24.0MB · 判定斜率(去预热) 1686616.36 bytes/min
arrayBuffers 首末: 1.0MB → 11.3MB · 判定斜率(去预热) 1630250.96 bytes/min
sqlite WAL 首末: 0KB → 110081KB · 判定斜率(去预热) -6607881.3 bytes/min
fd 首末: 536 → 841 · 判定斜率(去预热) -6.29 个/min
state 目录首末: 35444KB → 280060KB（随会话/历史增长属活动比例，非泄漏判据）
审计文件首末: 245KB → 6187KB
perf 网关子进程: 事件循环利用率 p50 0.85 · p95 1.00 · max 1.00 · CPU 利用率 p50 0.38 · p95 0.49 · max 0.51 · 事件循环延迟 p95 900.15ms · max 974.1ms
perf 驱动进程: 事件循环利用率 p50 0.04 · p95 0.05 · max 0.06 · CPU 利用率 p50 0.03 · p95 0.04 · max 0.04 · 事件循环延迟 p95 2.04ms · max 2.1ms
perf 持久化: 网关审计 append p95 7.98ms · 累计 16650 条 · modelgw 审计 p95 1.46ms · 累计 5697 条 · busy 占覆盖墙钟 46.0%（子进程覆盖窗 0–179s）
perf 宿主/mock: mock 累计 CPU 末值 0.7s · load1 末值 2.44
判定: FAIL
  ✓ errorsTotal: 0 ≤ 0（命令错误/超时聚合（含清理失败键））
  ✓ promptLoss: 0 ≤ 0（发出−完成−停止放弃；>0 = prompt 丢失）
  ✓ cleanupFailures: 0 ≤ 0（收尾清理失败数（清理步骤互不遮挡，确认 mock 退出后才返回））
  ✓ hardDeadlineExceeded: 0 ≤ 0（总时长硬上限（覆盖启动+运行+收尾）触发即 FAIL）
  ✓ unhandledRejection: 0 ≤ 0
  ✓ uncaughtException: 0 ≤ 0
  ✓ ttftP95Ms: 1635.21 ≤ 3000（mock 通道：仅反映管道开销，不冒称真实模型 SLO）
  ✓ reconnectOperableP95Ms: 1307.97 ≤ 10000（重连到收到服务端首帧（attached 控制帧或快照/增量首帧））
  ✗ rssSlopeBytesPerMin: 24886363.79 ≤ 1048576（剔除前 60s 启动瞬态后的线性回归斜率）
  ✓ heapSlopeBytesPerMin: -21024113.01 ≤ 1048576（剔除前 60s 启动瞬态后的线性回归斜率）
  ✓ fdSlopePerMin: -6.29 ≤ 2（剔除前 60s 启动瞬态后的线性回归斜率）
```
