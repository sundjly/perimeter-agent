# soak soak-20261110154837

```
本地 soak 简表（mock 模型通道 · 单实例 · 非生产 24h soak）
并发会话 8 · 计划时长 900s
prompt 发出/完成: 3376/3376 · 重连 841 · 显式终止 0 · 新建会话 8
unhandledRejection: 0 · uncaughtException: 0 · 网关审计 error 条目: 0
错误合计: 0（）· 停止放弃在途: 0 · 清理失败: 0
首 token: p50 43ms · p95 112ms · p99 142ms (n=3376)（mock：管道开销参考）
完成耗时: p50 146ms · p95 215ms · p99 270ms (n=3376)
重连到可操作: p50 1ms · p95 3ms · p99 25ms (n=841)
RSS 首末: 140.4MB → 343.8MB · 整窗斜率 10429187.62 · 判定斜率(去预热) 8721406.33 bytes/min
heapUsed 首末: 34.5MB → 54.3MB · 判定斜率(去预热) 1669214.84 bytes/min
external 首末: 13.4MB → 13.8MB · 判定斜率(去预热) 78544.49 bytes/min
arrayBuffers 首末: 0.9MB → 1.2MB · 判定斜率(去预热) 78220.6 bytes/min
sqlite WAL 首末: 0KB → 32610KB · 判定斜率(去预热) 10924.1 bytes/min
fd 首末: 93 → 85 · 判定斜率(去预热) 1.21 个/min
state 目录首末: 8180KB → 40212KB（随会话/历史增长属活动比例，非泄漏判据）
审计文件首末: 33KB → 2435KB
判定: FAIL
  ✓ errorsTotal: 0 ≤ 0（命令错误/超时聚合（含清理失败键））
  ✓ promptLoss: 0 ≤ 0（发出−完成−停止放弃；>0 = prompt 丢失）
  ✓ cleanupFailures: 0 ≤ 0（收尾清理失败数（清理步骤互不遮挡，确认 mock 退出后才返回））
  ✓ hardDeadlineExceeded: 0 ≤ 0（总时长硬上限（覆盖启动+运行+收尾）触发即 FAIL）
  ✓ unhandledRejection: 0 ≤ 0
  ✓ uncaughtException: 0 ≤ 0
  ✓ ttftP95Ms: 112.08 ≤ 3000（mock 通道：仅反映管道开销，不冒称真实模型 SLO）
  ✓ reconnectOperableP95Ms: 2.81 ≤ 10000（重连到收到服务端首帧（attached 控制帧或快照/增量首帧））
  ✗ rssSlopeBytesPerMin: 8721406.33 ≤ 1048576（剔除前 60s 启动瞬态后的线性回归斜率）
  ✗ heapSlopeBytesPerMin: 1669214.84 ≤ 1048576（剔除前 60s 启动瞬态后的线性回归斜率）
  ✓ fdSlopePerMin: 1.21 ≤ 2（剔除前 60s 启动瞬态后的线性回归斜率）
```
