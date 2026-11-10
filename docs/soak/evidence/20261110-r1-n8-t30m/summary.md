# soak soak-20261110023235

```
本地 soak 简表（mock 模型通道 · 单实例 · 非生产 24h soak）
并发会话 8 · 计划时长 1800s
prompt 发出/完成: 7595/7595 · 重连 1893 · 显式终止 946 · 新建会话 954
unhandledRejection: 0 · uncaughtException: 0 · 网关审计 error 条目: 0
错误合计: 0（）· 停止放弃在途: 0 · 清理失败: 0
首 token: p50 60ms · p95 122ms · p99 162ms (n=7595)（mock：管道开销参考）
完成耗时: p50 107ms · p95 191ms · p99 245ms (n=7595)
重连到可操作: p50 2ms · p95 64ms · p99 94ms (n=1893)
RSS 首末: 185.8MB → 310.7MB · 整窗斜率 2748164.6 · 判定斜率(去预热) 2149898.52 bytes/min
heapUsed 首末: 46.1MB → 52.7MB · 判定斜率(去预热) 25455.71 bytes/min
fd 首末: 101 → 85 · 判定斜率(去预热) -0.01 个/min
state 目录首末: 8180KB → 145492KB（随会话/历史增长属活动比例，非泄漏判据）
审计文件首末: 33KB → 7962KB
判定: FAIL
  ✓ errorsTotal: 0 ≤ 0（命令错误/超时聚合（含清理失败键））
  ✓ promptLoss: 0 ≤ 0（发出−完成−停止放弃；>0 = prompt 丢失）
  ✓ cleanupFailures: 0 ≤ 0（收尾清理失败数（清理步骤互不遮挡，确认 mock 退出后才返回））
  ✓ hardDeadlineExceeded: 0 ≤ 0（总时长硬上限（覆盖启动+运行+收尾）触发即 FAIL）
  ✓ unhandledRejection: 0 ≤ 0
  ✓ uncaughtException: 0 ≤ 0
  ✓ ttftP95Ms: 122.16 ≤ 3000（mock 通道：仅反映管道开销，不冒称真实模型 SLO）
  ✓ reconnectOperableP95Ms: 63.82 ≤ 10000（重连到收到服务端首帧（attached 控制帧或快照/增量首帧））
  ✗ rssSlopeBytesPerMin: 2149898.52 ≤ 1048576（剔除前 60s 启动瞬态后的线性回归斜率）
  ✓ heapSlopeBytesPerMin: 25455.71 ≤ 1048576（剔除前 60s 启动瞬态后的线性回归斜率）
  ✓ fdSlopePerMin: -0.01 ≤ 2（剔除前 60s 启动瞬态后的线性回归斜率）
```
