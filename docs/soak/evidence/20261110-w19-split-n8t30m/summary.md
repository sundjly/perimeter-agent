# soak soak-20261110162730

```
本地 soak 简表（mock 模型通道 · 单实例 · 非生产 24h soak）
并发会话 8 · 计划时长 1800s
prompt 发出/完成: 7823/7823 · 重连 1953 · 显式终止 974 · 新建会话 982
unhandledRejection: 0 · uncaughtException: 0 · 网关审计 error 条目: 0
错误合计: 0（）· 停止放弃在途: 0 · 清理失败: 0
首 token: p50 23ms · p95 60ms · p99 79ms (n=7823)（mock：管道开销参考）
完成耗时: p50 52ms · p95 127ms · p99 152ms (n=7823)
重连到可操作: p50 1ms · p95 7ms · p99 18ms (n=1953)
RSS 首末: 140.3MB → 308.3MB · 整窗斜率 2829096.58 · 判定斜率(去预热) 2269595.52 bytes/min
heapUsed 首末: 34.7MB → 53.1MB · 判定斜率(去预热) 64173.94 bytes/min
external 首末: 13.4MB → 13.4MB · 判定斜率(去预热) 43969.85 bytes/min
arrayBuffers 首末: 0.9MB → 0.8MB · 判定斜率(去预热) 42749.88 bytes/min
sqlite WAL 首末: 0KB → 10075KB · 判定斜率(去预热) -8933.5 bytes/min
fd 首末: 93 → 69 · 判定斜率(去预热) 0.03 个/min
state 目录首末: 8180KB → 152340KB（随会话/历史增长属活动比例，非泄漏判据）
审计文件首末: 33KB → 8200KB
判定: FAIL
  ✓ errorsTotal: 0 ≤ 0（命令错误/超时聚合（含清理失败键））
  ✓ promptLoss: 0 ≤ 0（发出−完成−停止放弃；>0 = prompt 丢失）
  ✓ cleanupFailures: 0 ≤ 0（收尾清理失败数（清理步骤互不遮挡，确认 mock 退出后才返回））
  ✓ hardDeadlineExceeded: 0 ≤ 0（总时长硬上限（覆盖启动+运行+收尾）触发即 FAIL）
  ✓ unhandledRejection: 0 ≤ 0
  ✓ uncaughtException: 0 ≤ 0
  ✓ ttftP95Ms: 59.71 ≤ 3000（mock 通道：仅反映管道开销，不冒称真实模型 SLO）
  ✓ reconnectOperableP95Ms: 7.47 ≤ 10000（重连到收到服务端首帧（attached 控制帧或快照/增量首帧））
  ✗ rssSlopeBytesPerMin: 2269595.52 ≤ 1048576（剔除前 60s 启动瞬态后的线性回归斜率）
  ✓ heapSlopeBytesPerMin: 64173.94 ≤ 1048576（剔除前 60s 启动瞬态后的线性回归斜率）
  ✓ fdSlopePerMin: 0.03 ≤ 2（剔除前 60s 启动瞬态后的线性回归斜率）
```
