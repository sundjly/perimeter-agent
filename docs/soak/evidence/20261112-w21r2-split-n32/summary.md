# soak soak-20261112150707

```
本地 soak 简表（mock 模型通道 · 单实例 · 非生产 24h soak）
并发会话 32 · 计划时长 180s
prompt 发出/完成: 2807/2807 · 重连 688 · 显式终止 334 · 新建会话 366
unhandledRejection: 0 · uncaughtException: 0 · 网关审计 error 条目: 0
错误合计: 0（）· 停止放弃在途: 0 · 清理失败: 0
首 token: p50 53ms · p95 207ms · p99 504ms (n=2807)（mock：管道开销参考）
完成耗时: p50 179ms · p95 530ms · p99 948ms (n=2807)
重连到可操作: p50 10ms · p95 200ms · p99 286ms (n=688)
RSS 首末: 142.6MB → 340.1MB · 整窗斜率 21670507.24 · 判定斜率(去预热) 8406614.53 bytes/min
heapUsed 首末: 34.7MB → 78.0MB · 判定斜率(去预热) -12549611.19 bytes/min
external 首末: 13.5MB → 16.6MB · 判定斜率(去预热) 974809.11 bytes/min
arrayBuffers 首末: 1.1MB → 4.0MB · 判定斜率(去预热) 977970.7 bytes/min
sqlite WAL 首末: 0KB → 37463KB · 判定斜率(去预热) 337443.53 bytes/min
fd 首末: 284 → 209 · 判定斜率(去预热) -6.15 个/min
state 目录首末: 24380KB → 98676KB（随会话/历史增长属活动比例，非泄漏判据）
审计文件首末: 109KB → 2954KB
perf 网关子进程: 事件循环利用率 p50 0.55 · p95 0.64 · max 0.69 · CPU 利用率 p50 0.25 · p95 0.28 · max 0.29 · 事件循环延迟 p95 40.13ms · max 47.9ms
perf 驱动进程: 事件循环利用率 p50 0.05 · p95 0.06 · max 0.12 · CPU 利用率 p50 0.03 · p95 0.04 · max 0.10 · 事件循环延迟 p95 2.77ms · max 2.8ms
perf 持久化: 网关审计 append p95 8.74ms · 累计 8112 条 · modelgw 审计 p95 8.59ms · 累计 2806 条 · busy 占覆盖墙钟 30.8%（子进程覆盖窗 0–180s）
perf 宿主/mock: mock 累计 CPU 末值 0.8s · load1 末值 2.95
判定: FAIL
  ✓ errorsTotal: 0 ≤ 0（命令错误/超时聚合（含清理失败键））
  ✓ promptLoss: 0 ≤ 0（发出−完成−停止放弃；>0 = prompt 丢失）
  ✓ cleanupFailures: 0 ≤ 0（收尾清理失败数（清理步骤互不遮挡，确认 mock 退出后才返回））
  ✓ hardDeadlineExceeded: 0 ≤ 0（总时长硬上限（覆盖启动+运行+收尾）触发即 FAIL）
  ✓ unhandledRejection: 0 ≤ 0
  ✓ uncaughtException: 0 ≤ 0
  ✓ ttftP95Ms: 206.64 ≤ 3000（mock 通道：仅反映管道开销，不冒称真实模型 SLO）
  ✓ reconnectOperableP95Ms: 199.65 ≤ 10000（重连到收到服务端首帧（attached 控制帧或快照/增量首帧））
  ✗ rssSlopeBytesPerMin: 8406614.53 ≤ 1048576（剔除前 60s 启动瞬态后的线性回归斜率）
  ✓ heapSlopeBytesPerMin: -12549611.19 ≤ 1048576（剔除前 60s 启动瞬态后的线性回归斜率）
  ✓ fdSlopePerMin: -6.15 ≤ 2（剔除前 60s 启动瞬态后的线性回归斜率）
```
