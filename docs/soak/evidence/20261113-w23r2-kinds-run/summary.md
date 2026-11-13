# soak soak-20261113081713

> W23-r2 辅助短跑（采集按 writer/kind 的审计条目计数，供 [../20261113-w23-kinds/summary.md](../20261113-w23-kinds/summary.md) 引用）：mock 文本通道、split-process、N=128、60s、窗口=0（缺省）。**非 3min 基准档，不与 20261113-w23-split-n* 的吞吐/延迟对比**；run<2min 资源斜率不判定，判定 PASS 仅指错误/丢失/清理等恒定判据全绿。审计文件原始行数：gateway 4688 / modelgw 1512（临时 runRoot --keep 已在计数提取后删除，本目录为 CLI 默认归档的报告）。

```
本地 soak 简表（mock 模型通道 · 单实例 · 非生产 24h soak）
并发会话 128 · 计划时长 60s
prompt 发出/完成: 1512/1512 · 重连 304 · 显式终止 128 · 新建会话 256
unhandledRejection: 0 · uncaughtException: 0 · 网关审计 error 条目: 0
错误合计: 0（）· 停止放弃在途: 0 · 清理失败: 0
首 token: p50 744ms · p95 2101ms · p99 2299ms (n=1512)（mock：管道开销参考）
完成耗时: p50 2577ms · p95 4108ms · p99 4331ms (n=1512)
重连到可操作: p50 234ms · p95 3268ms · p99 3386ms (n=304)
资源趋势: skipped（run <2min，启动瞬态支配斜率，不判定）
RSS 首末: 139.8MB → 502.6MB · 整窗斜率 261128905.56 · 判定斜率(去预热) 0 bytes/min
heapUsed 首末: 35.1MB → 106.4MB · 判定斜率(去预热) 0 bytes/min
external 首末: 13.5MB → 14.4MB · 判定斜率(去预热) 0 bytes/min
arrayBuffers 首末: 0.9MB → 1.7MB · 判定斜率(去预热) 0 bytes/min
sqlite WAL 首末: 0KB → 114740KB · 判定斜率(去预热) 0 bytes/min
fd 首末: 684 → 831 · 判定斜率(去预热) -7431.9 个/min
state 目录首末: 37120KB → 210104KB（随会话/历史增长属活动比例，非泄漏判据）
审计文件首末: 272KB → 1672KB
perf 网关子进程: 事件循环利用率 p50 0.83 · p95 1.00 · max 1.00 · CPU 利用率 p50 0.33 · p95 0.42 · max 0.43 · 事件循环延迟 p95 1670.12ms · max 2340.4ms
perf 驱动进程: 事件循环利用率 p50 0.04 · p95 0.07 · max 0.08 · CPU 利用率 p50 0.04 · p95 0.06 · max 0.07 · 事件循环延迟 p95 2.03ms · max 2.0ms
perf 持久化: 网关审计 append p95 22.36ms · 累计 4380 条 · modelgw 审计 p95 23.79ms · 累计 1346 条 · busy 占覆盖墙钟 47.6%（子进程覆盖窗 0–58s）
perf 宿主/mock: mock 累计 CPU 末值 0.4s · load1 末值 8.95
判定: PASS
  ✓ errorsTotal: 0 ≤ 0（命令错误/超时聚合（含清理失败键））
  ✓ promptLoss: 0 ≤ 0（发出−完成−停止放弃；>0 = prompt 丢失）
  ✓ cleanupFailures: 0 ≤ 0（收尾清理失败数（清理步骤互不遮挡，确认 mock 退出后才返回））
  ✓ hardDeadlineExceeded: 0 ≤ 0（总时长硬上限（覆盖启动+运行+收尾）触发即 FAIL）
  ✓ unhandledRejection: 0 ≤ 0
  ✓ uncaughtException: 0 ≤ 0
  ✓ ttftP95Ms: 2100.7 ≤ 3000（mock 通道：仅反映管道开销，不冒称真实模型 SLO）
  ✓ reconnectOperableP95Ms: 3267.86 ≤ 10000（重连到收到服务端首帧（attached 控制帧或快照/增量首帧））
```
