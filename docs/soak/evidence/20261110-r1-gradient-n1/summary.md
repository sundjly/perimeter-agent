# soak soak-20261110030307

```
本地 soak 简表（mock 模型通道 · 单实例 · 非生产 24h soak）
并发会话 1 · 计划时长 180s
prompt 发出/完成: 100/100 · 重连 25 · 显式终止 12 · 新建会话 13
unhandledRejection: 0 · uncaughtException: 0 · 网关审计 error 条目: 0
错误合计: 0（）· 停止放弃在途: 0 · 清理失败: 0
首 token: p50 22ms · p95 27ms · p99 29ms (n=100)（mock：管道开销参考）
完成耗时: p50 32ms · p95 40ms · p99 41ms (n=100)
重连到可操作: p50 2ms · p95 2ms · p99 3ms (n=25)
RSS 首末: 166.8MB → 147.8MB · 整窗斜率 -3538607.84 · 判定斜率(去预热) 3371350.09 bytes/min
heapUsed 首末: 36.3MB → 39.6MB · 判定斜率(去预热) 1655787.81 bytes/min
fd 首末: 38 → 36 · 判定斜率(去预热) -0.22 个/min
state 目录首末: 1040KB → 3856KB（随会话/历史增长属活动比例，非泄漏判据）
审计文件首末: 4KB → 105KB
判定: FAIL
  ✓ errorsTotal: 0 ≤ 0（命令错误/超时聚合（含清理失败键））
  ✓ promptLoss: 0 ≤ 0（发出−完成−停止放弃；>0 = prompt 丢失）
  ✓ cleanupFailures: 0 ≤ 0（收尾清理失败数（清理步骤互不遮挡，确认 mock 退出后才返回））
  ✓ hardDeadlineExceeded: 0 ≤ 0（总时长硬上限（覆盖启动+运行+收尾）触发即 FAIL）
  ✓ unhandledRejection: 0 ≤ 0
  ✓ uncaughtException: 0 ≤ 0
  ✓ ttftP95Ms: 26.57 ≤ 3000（mock 通道：仅反映管道开销，不冒称真实模型 SLO）
  ✓ reconnectOperableP95Ms: 2.35 ≤ 10000（重连到收到服务端首帧（attached 控制帧或快照/增量首帧））
  ✗ rssSlopeBytesPerMin: 3371350.09 ≤ 1048576（剔除前 60s 启动瞬态后的线性回归斜率）
  ✗ heapSlopeBytesPerMin: 1655787.81 ≤ 1048576（剔除前 60s 启动瞬态后的线性回归斜率）
  ✓ fdSlopePerMin: -0.22 ≤ 2（剔除前 60s 启动瞬态后的线性回归斜率）
```
