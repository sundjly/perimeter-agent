VERDICT: changes_requested

# W21 scaling-bottleneck 第二轮评审

评审基点：main @ bf49106 的工作区改动。只写本报告，未修改源码、测试或证据。采集协议修复通过；尚有 1 项 P2：交接状态的顶层摘要仍传播已撤回的 r1 结论。

## P1/P2 问题

1. **P2：progress 顶层 nextTask 未同步 r2，仍把撤回的归因作为确定结论。** `docs/implementation-progress.json:178`。读取该顶层交接摘要时，会得到“N=128 未跑”“机器可证饱和在 N=64”“驱动/mock/宿主均非瓶颈”“首个饱和组件=网关事件循环”的旧结论，以及已删除的 `20261112-w21-split-n*` / `20261112-w21-profile-n64/` 证据路径；同文件 :171 却记录 N=128 已实跑、首个限制组件仅为候选、宿主共享 I/O 未排除。实际 r2 N=64 ELU p95≈0.938、max≈0.983，亦不支持旧摘要的 p95=1.00。这会使后续容量规划/交接继续沿用本轮明确撤回的证据，超出单纯笔误。建议将顶层 nextTask 整段替换为 r2 最终摘要或简短引用最终文档，删除旧目录、旧统计及确定归因，同步 42 项相关测试的实际口径。

## 修复闭合与证据复算

- **round-1 P2-1 已闭合**：子进程累计 CPU/ELU-active/审计 count/sum；父进程按 seq 排序、批内去重、跨拍去重，首拍多行用批内首末差分；重复读取无新增区间观测。缺口计数正确，累计差分跨缺口保全总量；分位只保留已收到行所代表的窗口，未生成缺失行的分位。内存停更超两周期置 null，perf 无新行即 null。报告分位从唯一行相邻窗口重算，避免多行合并拍对分布加权失真。收尾补采纳入相同消费状态。未见 W18/W19 生命周期逻辑回归。
- 七档均按仓库 `percentile`（排序、线性插值）复算；`renderSummary(report)` 与归档 summary 的代码块正文一致。父进程采样数依次为 **36/36/37/37/37/37/37**；完成数 **765/1494/2807/3688/4258/5272/5390**；吞吐 **4.24349/8.28719/15.56058/20.42416/23.51075/28.94051/29.39894 prom/s**；ttft p95 四舍五入为 **105/150/207/423/565/927/1504ms**，与表一致。
- 网关 ELU p50/p95/max、CPU p95/max、循环延迟 p95/max 与表的显示精度一致。busy 占比分别 **8.5831%/16.5536%/30.7793%/39.5081%/45.3312%/56.0074%/56.8842%**；审计计数与表一致。各档原始 seq 连续、重复数为零、实际缺口与 `childPerf.gaps` 均为 **0**；样本审计 count/sum 区间和与覆盖窗累计差分一致（浮点误差不超过约 1e-11ms）。父进程样本数与子进程唯一窗口数不必相同。
- **吞吐口径仍可比较，但只能比较已完成吞吐**：两档均为同配置下 `promptsCompleted / actualDurationMs`；N=128 的 5 次 ready 超时没有从墙钟分母剔除，两档均无 prompt 丢失/停止放弃，因此 28.94→29.40（+1.584%）成立。超时会降低实际活跃会话数，不能把配置 N 当成全程恰有 N 条活跃会话，也不能据此推出零错误容量或严格渐近平台。现有结果支持“本机本次 3min 梯度中，完成吞吐在 29 prom/s 左右趋平，N=128 伴随建立会话超时”；不足以凭 gaps=0 排除一切 harness 问题或证明长期稳态。
- 首个限制组件降为“网关事件循环同步文件 I/O”候选是合理的。split-process 消除了与驱动共享事件循环这一因素；驱动 ELU、mock CPU 均低，支持其在本次负载下不是主要限制。宿主 load1 低于核数不能单独证明宿主 CPU 全部远离饱和，更不能排除共享存储/I/O；文档已记录后者边界，应保留。
- production-readiness 第 11 项仍为 **accepted-limitation（单实例）**；批量 fsync 的崩溃丢失窗口已明写；CLI 与 local-soak-harness 均为 1–128。未改默认判定阈值。

## 非阻断文档修正

1. `docs/implementation/scaling-bottleneck.md:39`、`:47` 及 progress/local-soak/production-readiness 的对应引用：“N=96→128 并发翻倍”应为 **增加 33.3%**。约 29 prom/s 的观测趋平可保留，建议删除“稳态已证实”的绝对措辞，明确这是含建连错误的完成吞吐。当前 report 未存逐时段完成数，无法独立复核“档内全程无吞吐衰退”。
2. `docs/implementation/scaling-bottleneck.md:34`、`:35`、`:47`：表头 `ELU=1` 下 5/35、12/35 实际采用 **ELU≥0.999**；严格按代码输出等于 1 计数是 **3/35、9/35**。建议标明近满载阈值。N=128 p50 原值 **0.9971366**，最小 **0.6084081**，因此“全部窗口满载”不成立；改为“p50 显示为 1.00，12/35 窗口≥0.999”。这些标签修正不改变趋平与网关高 ELU 的方向。
3. `docs/soak/evidence/20261112-w21r2-profile-n64/profile-summary.md:52`、`:64` 与 scaling-bottleneck :41/:49：**5430 fdatasync hit 全部属于审计模块**成立，但并非全部属于 append：**5312 为 append、118 为 checkWritable**（最近 file:// JS 祖先）。建议分开列出，append busy 不含 checkWritable。文件 I/O 大类与候选组件归因不受影响。
4. profile-summary :65 的 `逐窗 p99 的 p95 × 条/s` 不能估算实际总耗时，也不是独立测量验证；应直接使用已测累计 sum/覆盖墙钟，删除这段乘法互证。

## Profile 独立核验

原始 cpuprofile 已归档，可沿 children 建 parent 映射，从各节点回溯 root，按自身 hitCount 聚合（不重复计入祖先）；份额分母明确为 hitCount 合计。复算 **33233 samples / 33064 hitCount / idle 15977 / 非空闲 17087**；fdatasync **5430**（16.42% 总 hit、31.78% 非空闲）；sqlite 路径 JS 帧 **2561**（7.75%），仅代表可辨识 JS 自耗时。

rename **473**：幂等 335、receipt 81、termination 37、buildSession 20；writev **373** 全部为 Socket 网络写。按文档规则，仅对 write/writeBuffer 按网络祖先排除后，文件 I/O **7368**、网络写 **376**，对应约 **43.12% 非空闲 / 1.14% 总 hit**，主要聚合可复核；open 概要行 :45 写 415，应与明细及原始聚合 **417** 对齐。未见可辨识的 sqlite→fdatasync/rename/writev 路径，不能反推 sqlite 原生写耗时为零。samples 与 hitCount 差异已明示，不影响使用同一 hitCount 分母复算。

## 本轮验证与收尾

- `timeout 600 npm run typecheck`：通过。
- `timeout 600 node --test --test-timeout=60000 tests/soak-perf.test.ts tests/soak-report.test.ts tests/soak-negative.test.ts tests/soak-smoke.test.ts`：**42/42 通过，约 56s**；包含冻结/启动中断/异常退出/慢探针/硬 deadline/停更及 perf 开关 E2E；各自 PID、目录和端口释放断言通过。
- 独立 `timeout 600 node --input-type=module` 直调 runSoak：N=4、6s、sample=500ms、prompt=150ms、split+perf，不设 output、不保留目录：**PASS，107/107 完成，0 错误，12 条唯一行，gaps=0，覆盖窗 0–5613ms**。网关/modelgw 审计覆盖计数 **281/98**，分别等于样本差分之和；busy **1894.685877ms** 等于两份审计样本耗时之和，除覆盖窗得 **0.3375531582**，与报告一致。
- 收尾检查未见 mock-model/soak/gitproxy-child/sleep 遗留进程（含 PPID=1）；TMPDIR 与 /tmp 无 perimeter-soak/soak-perf/soak-smoke 临时目录；独立 runRoot 已删除，mock/modelgw/gateway 端口 **52535/52536/52537** 均无监听；escaped-test-link 不存在。未跑全量长测或长 soak。
