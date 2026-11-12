# soak soak-20261112152446

```
本地 soak 简表（mock 模型通道 · 单实例 · 非生产 24h soak）
并发会话 64 · 计划时长 60s
prompt 发出/完成: 1327/1327 · 重连 295 · 显式终止 130 · 新建会话 194
unhandledRejection: 0 · uncaughtException: 0 · 网关审计 error 条目: 0
错误合计: 0（）· 停止放弃在途: 0 · 清理失败: 0
首 token: p50 228ms · p95 856ms · p99 932ms (n=1327)（mock：管道开销参考）
完成耗时: p50 1025ms · p95 1516ms · p99 1766ms (n=1327)
重连到可操作: p50 39ms · p95 753ms · p99 999ms (n=295)
资源趋势: skipped（run <2min，启动瞬态支配斜率，不判定）
RSS 首末: 148.8MB → 390.8MB · 整窗斜率 150920617.8 · 判定斜率(去预热) 0 bytes/min
heapUsed 首末: 36.6MB → 84.4MB · 判定斜率(去预热) 0 bytes/min
external 首末: 13.5MB → 14.0MB · 判定斜率(去预热) 0 bytes/min
arrayBuffers 首末: 1.1MB → 1.4MB · 判定斜率(去预热) 0 bytes/min
sqlite WAL 首末: 0KB → 70195KB · 判定斜率(去预热) 0 bytes/min
fd 首末: 277 → 354 · 判定斜率(去预热) -15755.09 个/min
state 目录首末: 12772KB → 128692KB（随会话/历史增长属活动比例，非泄漏判据）
审计文件首末: 115KB → 1419KB
perf 网关子进程: 事件循环利用率 p50 0.73 · p95 1.00 · max 1.00 · CPU 利用率 p50 0.28 · p95 0.44 · max 0.50 · 事件循环延迟 p95 341.68ms · max 435.9ms
perf 驱动进程: 事件循环利用率 p50 0.05 · p95 0.07 · max 0.07 · CPU 利用率 p50 0.03 · p95 0.05 · max 0.07 · 事件循环延迟 p95 2.72ms · max 2.8ms
perf 持久化: 网关审计 append p95 8.84ms · 累计 3750 条 · modelgw 审计 p95 8.49ms · 累计 1267 条 · busy 占覆盖墙钟 42.6%（子进程覆盖窗 0–58s）
perf 宿主/mock: mock 累计 CPU 末值 0.3s · load1 末值 3.99
判定: PASS
  ✓ errorsTotal: 0 ≤ 0（命令错误/超时聚合（含清理失败键））
  ✓ promptLoss: 0 ≤ 0（发出−完成−停止放弃；>0 = prompt 丢失）
  ✓ cleanupFailures: 0 ≤ 0（收尾清理失败数（清理步骤互不遮挡，确认 mock 退出后才返回））
  ✓ hardDeadlineExceeded: 0 ≤ 0（总时长硬上限（覆盖启动+运行+收尾）触发即 FAIL）
  ✓ unhandledRejection: 0 ≤ 0
  ✓ uncaughtException: 0 ≤ 0
```
