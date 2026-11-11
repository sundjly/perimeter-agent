# soak soak-20261110153254

```
本地 soak 简表（mock 模型通道 · 单实例 · 非生产 24h soak）
并发会话 8 · 计划时长 900s
prompt 发出/完成: 3963/3963 · 重连 986 · 显式终止 491 · 新建会话 499
unhandledRejection: 0 · uncaughtException: 0 · 网关审计 error 条目: 0
错误合计: 0（）· 停止放弃在途: 0 · 清理失败: 0
首 token: p50 22ms · p95 49ms · p99 83ms (n=3963)（mock：管道开销参考）
完成耗时: p50 43ms · p95 102ms · p99 179ms (n=3963)
重连到可操作: p50 1ms · p95 8ms · p99 16ms (n=986)
RSS 首末: 145.0MB → 298.6MB · 整窗斜率 6008121.88 · 判定斜率(去预热) 4456488.42 bytes/min
heapUsed 首末: 34.4MB → 64.9MB · 判定斜率(去预热) 376300.65 bytes/min
external 首末: 13.4MB → 17.4MB · 判定斜率(去预热) 128080.29 bytes/min
arrayBuffers 首末: 1.0MB → 4.8MB · 判定斜率(去预热) 115058.51 bytes/min
sqlite WAL 首末: 0KB → 7102KB · 判定斜率(去预热) 5063.67 bytes/min
fd 首末: 93 → 79 · 判定斜率(去预热) -0.31 个/min
state 目录首末: 8180KB → 85156KB（随会话/历史增长属活动比例，非泄漏判据）
审计文件首末: 33KB → 4150KB
判定: FAIL
  ✓ errorsTotal: 0 ≤ 0（命令错误/超时聚合（含清理失败键））
  ✓ promptLoss: 0 ≤ 0（发出−完成−停止放弃；>0 = prompt 丢失）
  ✓ cleanupFailures: 0 ≤ 0（收尾清理失败数（清理步骤互不遮挡，确认 mock 退出后才返回））
  ✓ hardDeadlineExceeded: 0 ≤ 0（总时长硬上限（覆盖启动+运行+收尾）触发即 FAIL）
  ✓ unhandledRejection: 0 ≤ 0
  ✓ uncaughtException: 0 ≤ 0
  ✓ ttftP95Ms: 49.35 ≤ 3000（mock 通道：仅反映管道开销，不冒称真实模型 SLO）
  ✓ reconnectOperableP95Ms: 7.86 ≤ 10000（重连到收到服务端首帧（attached 控制帧或快照/增量首帧））
  ✗ rssSlopeBytesPerMin: 4456488.42 ≤ 1048576（剔除前 60s 启动瞬态后的线性回归斜率）
  ✓ heapSlopeBytesPerMin: 376300.65 ≤ 1048576（剔除前 60s 启动瞬态后的线性回归斜率）
  ✓ fdSlopePerMin: -0.31 ≤ 2（剔除前 60s 启动瞬态后的线性回归斜率）
```
