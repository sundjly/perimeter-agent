# soak soak-20261110030909

```
本地 soak 简表（mock 模型通道 · 单实例 · 非生产 24h soak）
并发会话 16 · 计划时长 180s
prompt 发出/完成: 1485/1485 · 重连 367 · 显式终止 178 · 新建会话 194
unhandledRejection: 0 · uncaughtException: 0 · 网关审计 error 条目: 0
错误合计: 0（）· 停止放弃在途: 0 · 清理失败: 0
首 token: p50 67ms · p95 151ms · p99 197ms (n=1485)（mock：管道开销参考）
完成耗时: p50 133ms · p95 244ms · p99 296ms (n=1485)
重连到可操作: p50 3ms · p95 72ms · p99 103ms (n=367)
RSS 首末: 200.3MB → 294.7MB · 整窗斜率 41606622.77 · 判定斜率(去预热) 42616472.12 bytes/min
heapUsed 首末: 41.9MB → 61.5MB · 判定斜率(去预热) 4209990.67 bytes/min
fd 首末: 164 → 111 · 判定斜率(去预热) -3.62 个/min
state 目录首末: 13652KB → 53428KB（随会话/历史增长属活动比例，非泄漏判据）
审计文件首末: 66KB → 1564KB
判定: FAIL
  ✓ errorsTotal: 0 ≤ 0（命令错误/超时聚合（含清理失败键））
  ✓ promptLoss: 0 ≤ 0（发出−完成−停止放弃；>0 = prompt 丢失）
  ✓ cleanupFailures: 0 ≤ 0（收尾清理失败数（清理步骤互不遮挡，确认 mock 退出后才返回））
  ✓ hardDeadlineExceeded: 0 ≤ 0（总时长硬上限（覆盖启动+运行+收尾）触发即 FAIL）
  ✓ unhandledRejection: 0 ≤ 0
  ✓ uncaughtException: 0 ≤ 0
  ✓ ttftP95Ms: 150.87 ≤ 3000（mock 通道：仅反映管道开销，不冒称真实模型 SLO）
  ✓ reconnectOperableP95Ms: 71.79 ≤ 10000（重连到收到服务端首帧（attached 控制帧或快照/增量首帧））
  ✗ rssSlopeBytesPerMin: 42616472.12 ≤ 1048576（剔除前 60s 启动瞬态后的线性回归斜率）
  ✗ heapSlopeBytesPerMin: 4209990.67 ≤ 1048576（剔除前 60s 启动瞬态后的线性回归斜率）
  ✓ fdSlopePerMin: -3.62 ≤ 2（剔除前 60s 启动瞬态后的线性回归斜率）
```
