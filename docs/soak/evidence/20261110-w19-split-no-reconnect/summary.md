# soak soak-20261110160349

```
本地 soak 简表（mock 模型通道 · 单实例 · 非生产 24h soak）
并发会话 8 · 计划时长 900s
prompt 发出/完成: 3949/3949 · 重连 0 · 显式终止 491 · 新建会话 499
unhandledRejection: 0 · uncaughtException: 0 · 网关审计 error 条目: 0
错误合计: 0（）· 停止放弃在途: 0 · 清理失败: 0
首 token: p50 22ms · p95 54ms · p99 79ms (n=3949)（mock：管道开销参考）
完成耗时: p50 46ms · p95 116ms · p99 159ms (n=3949)
重连到可操作: 无样本
RSS 首末: 139.4MB → 305.3MB · 整窗斜率 6027603.86 · 判定斜率(去预热) 4207418.45 bytes/min
heapUsed 首末: 34.5MB → 68.2MB · 判定斜率(去预热) 346188.2 bytes/min
external 首末: 13.4MB → 14.5MB · 判定斜率(去预热) 147629.52 bytes/min
arrayBuffers 首末: 0.9MB → 1.9MB · 判定斜率(去预热) 150008.06 bytes/min
sqlite WAL 首末: 0KB → 13680KB · 判定斜率(去预热) 82317.88 bytes/min
fd 首末: 93 → 72 · 判定斜率(去预热) 0.06 个/min
state 目录首末: 8180KB → 78436KB（随会话/历史增长属活动比例，非泄漏判据）
审计文件首末: 33KB → 4140KB
判定: FAIL
  ✓ errorsTotal: 0 ≤ 0（命令错误/超时聚合（含清理失败键））
  ✓ promptLoss: 0 ≤ 0（发出−完成−停止放弃；>0 = prompt 丢失）
  ✓ cleanupFailures: 0 ≤ 0（收尾清理失败数（清理步骤互不遮挡，确认 mock 退出后才返回））
  ✓ hardDeadlineExceeded: 0 ≤ 0（总时长硬上限（覆盖启动+运行+收尾）触发即 FAIL）
  ✓ unhandledRejection: 0 ≤ 0
  ✓ uncaughtException: 0 ≤ 0
  ✓ ttftP95Ms: 53.7 ≤ 3000（mock 通道：仅反映管道开销，不冒称真实模型 SLO）
  ✗ reconnectOperableP95Ms: 无样本/不可判 ≤ 10000（无样本）
  ✗ rssSlopeBytesPerMin: 4207418.45 ≤ 1048576（剔除前 60s 启动瞬态后的线性回归斜率）
  ✓ heapSlopeBytesPerMin: 346188.2 ≤ 1048576（剔除前 60s 启动瞬态后的线性回归斜率）
  ✓ fdSlopePerMin: 0.06 ≤ 2（剔除前 60s 启动瞬态后的线性回归斜率）
```
