# soak soak-20261110031210

```
本地 soak 简表（mock 模型通道 · 单实例 · 非生产 24h soak）
并发会话 32 · 计划时长 180s
prompt 发出/完成: 2789/2789 · 重连 686 · 显式终止 334 · 新建会话 366
unhandledRejection: 0 · uncaughtException: 0 · 网关审计 error 条目: 0
错误合计: 0（）· 停止放弃在途: 0 · 清理失败: 0
首 token: p50 83ms · p95 297ms · p99 456ms (n=2789)（mock：管道开销参考）
完成耗时: p50 170ms · p95 478ms · p99 613ms (n=2789)
重连到可操作: p50 14ms · p95 157ms · p99 248ms (n=686)
RSS 首末: 234.0MB → 344.1MB · 整窗斜率 20488646.04 · 判定斜率(去预热) 8391005.75 bytes/min
heapUsed 首末: 63.5MB → 72.5MB · 判定斜率(去预热) 9654603.6 bytes/min
fd 首末: 310 → 184 · 判定斜率(去预热) -1.72 个/min
state 目录首末: 24468KB → 97012KB（随会话/历史增长属活动比例，非泄漏判据）
审计文件首末: 109KB → 2941KB
判定: FAIL
  ✓ errorsTotal: 0 ≤ 0（命令错误/超时聚合（含清理失败键））
  ✓ promptLoss: 0 ≤ 0（发出−完成−停止放弃；>0 = prompt 丢失）
  ✓ cleanupFailures: 0 ≤ 0（收尾清理失败数（清理步骤互不遮挡，确认 mock 退出后才返回））
  ✓ hardDeadlineExceeded: 0 ≤ 0（总时长硬上限（覆盖启动+运行+收尾）触发即 FAIL）
  ✓ unhandledRejection: 0 ≤ 0
  ✓ uncaughtException: 0 ≤ 0
  ✓ ttftP95Ms: 297.5 ≤ 3000（mock 通道：仅反映管道开销，不冒称真实模型 SLO）
  ✓ reconnectOperableP95Ms: 156.9 ≤ 10000（重连到收到服务端首帧（attached 控制帧或快照/增量首帧））
  ✗ rssSlopeBytesPerMin: 8391005.75 ≤ 1048576（剔除前 60s 启动瞬态后的线性回归斜率）
  ✗ heapSlopeBytesPerMin: 9654603.6 ≤ 1048576（剔除前 60s 启动瞬态后的线性回归斜率）
  ✓ fdSlopePerMin: -1.72 ≤ 2（剔除前 60s 启动瞬态后的线性回归斜率）
```
