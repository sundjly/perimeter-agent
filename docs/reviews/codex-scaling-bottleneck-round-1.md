VERDICT: changes_requested

范围：main @ bf49106 的 W21 工作区改动；只读评审，唯一持久写入为本报告。无 P1；以下第 1 项为采集实现缺陷，不能仅靠修改结论措辞放行。

## P2 问题

1. **区间指标套用“读取末行”的快照协议，重复计数且丢窗。** `scripts/soak.ts:981`（关联 `scripts/soak-gateway-child.ts:186`、`scripts/soak-report.ts:313`）。子进程每拍读取并清空 TimingWindow，父进程却只读取 JSONL 末行；两个定时器相位漂移、探针延迟或收尾补采时，同一行会被读两次，跨过的行则永久丢失。既有两周期新鲜度检查只处理停更，不能提供区间“恰好一次”。归档 N=16 的 gatewaySampleTMs=45043/95132/145194/175200 各重复一次，重复增加 552 条网关审计、169 条 modelgw 审计和 3560.12ms busy；N=32 与 N=48 也各有两次重复。N=8 首拍读到 t=0，下一拍直接到 t=10002，跳过了约 5s 的窗口。于是 summary 的“累计”与文档的 busy 比例都不是完整运行累计，ELU 分位也会重复加权。建议保留独立子进程完整 perf 序列并按序号/时间戳恰好一次消费；或至少 count/sum 改累计快照取差分，分位窗口单独按唯一序号消费并明确缺口。忙时占比必须使用同一覆盖窗的累计耗时与墙钟，不能用父进程首末采样间隔代替。补覆盖重复读取、跨过多行及收尾补采的守卫，重算/补采证据；仅对现有 report 去重无法补回漏窗。

2. **把局部事件循环满载升级成已证实的容量上限。** `docs/implementation/scaling-bottleneck.md:40`、`:59`（并同步到 handoff、production-readiness、implementation-progress、local-soak-harness）。N=48→64 总吞吐仍由 19.805 上升到 24.482/s（+23.6%），N=64 的 35 个非空 ELU 窗中仅 4 个等于 1，未加权均值约 0.785。可证明“部分窗口无空闲、审计同步 I/O 为显著阻塞来源”，不能由 p95=1 单独证明持续饱和边界、首个容量瓶颈或 20–24/s 吞吐上限；“128 只会加重饱和、不提供新信息”同样没有实测。低驱动 ELU、低 mock CPU 与 load1/核数是支持性线索，但不等于排除全部驱动/mock/宿主限制，特别是共享存储与 I/O 等待。建议把容量边界及首个限制组件降为“部分证实/候选”，保留已观测事实；如要保留硬上限结论，需更高负载/更细梯度、稳态吞吐平台及按同一窗口关联的证据。CPUutil=0.5 表示约半个核的 CPU 时间，未除以 12，文档“12 核/多核观测口径”应明确。S7 状态继续保持 accepted-limitation。

3. **profile 调用栈与 SQLite/文件 I/O 归因不符。** `docs/soak/evidence/20261112-w21-profile-n64/profile-summary.md:33`、`:45`、`:47`（关联 scaling-bottleneck:34、:47）。原始 profile 中 rename 的 432 hit 全部可追到网关幂等/receipt/termination/session 文件路径，最大一支为 #checkPromptIdempotency（293 hit），没有 SQLite checkpoint 调用栈；writev 的 368 hit 则全部是 Socket._writev → writevGeneric，属于网络写，不能计入同步文件 I/O 或 SQLite。因此“sqlite JS 7.3% + 其触发 rename/writev/open”的组件归因不成立。“其余 fs 再约 11%（活跃 22%）”也与同段“含 fdatasync 合计活跃约 45%”算术不一致。建议按祖先调用栈重新聚合，文件/网络分开，SQLite 仅陈述直接可辨识 JS 栈份额及未测边界；列出精确聚合规则与分母。fdatasync 的 5288 hit/30669 总 hit=17.242% 本身可复核，约占非 idle hit 的 34.4%；但 hit 份额只是近似自耗时，30848 samples 与 30669 hitCount 的分母差异应交代。不要把 #committed 的 0.4% 自耗时当成账本整条同步写路径总贡献。

4. **证据表的样本数、分位与 busy 分母未对齐 report/summary。** `docs/implementation/scaling-bottleneck.md:22`、`:28`、`:30`。N=32、48 各为 37 拍，并非“各 36 拍”。按仓库 percentile（过滤 null、线性插值）复算，N=64 网关循环延迟 p95=286.445ms，非表中 387ms；N=32 为 38.896ms，非 44ms；N=8 ELU p95=0.24924，非 0.26。表格若采用另一分位算法必须注明，否则应与 summary 一致。N=64 已存 auditSumMs+mAuditSumMs=83385.211ms，除 actualDurationMs=180335.780ms 为 46.239%，不是 48%；48% 接近除父进程首末采样间隔所得 47.606%，但该间隔不与子进程审计窗对齐（且尚有第 1 项漏窗）。建议修复第 1 项后提供一致、可执行复算口径再更新表格与所有下游引用。完成数、吞吐、ttft、FAIL 判据与所存 report 一致。

## 验证与边界

- `timeout 600 npm run typecheck`：通过。
- `timeout 600 node --test --test-timeout=60000 tests/soak-perf.test.ts tests/soak-report.test.ts tests/soak-negative.test.ts tests/soak-smoke.test.ts`：36/36，通过，约 56s；覆盖 split 进程组收束、冻结、启动中断、非零退出、deadline、采样停更与 perf 开/关 E2E。未发现原有判定逻辑/阈值变化。未跑全量长测或长 soak。
- `timeout 600 node --test --test-timeout=60000 --test-name-pattern='慢 get' tests/sandbox-workspace-pvc.test.ts`：1/1，通过，用例本体约 3805ms；核实原断言为 elapsed<4000，前置约 1.5s + 确认窗口 2s + 0.5s 容差。该文件不依赖 soak，本包未改对应实现，支持“无直接代码关联、对调度敏感”；没有首次失败日志，无法独立确认历史 4004ms 或认定宿主负载是唯一原因。
- CPU/ELU 差分、纳秒→毫秒、同步 append 包装计时基本正确；append 本身同步，两个审计在同一事件循环串行执行，耗时和可以表达该覆盖窗的同步占用，不存在异步重叠相加问题；问题是跨进程窗口传输及分母。关闭时没有直方图启用、ps 探针或审计包装（仍有少量对象构造，不宜把“零开销”理解为逐指令零成本）。
- sessions 上限扩至 128 未改默认并发或判定阈值，解析边界测试通过；128 只有解析覆盖，没有容量/稳定性实测。CLI 文档 local-soak-harness:51 仍写 1–64，建议同步。
- production-readiness 第 11 项仍为 accepted-limitation；不实施批量 fsync 的取舍合理。建议进一步直写“批量/周期持久化会引入崩溃时尚未同步记录丢失的窗口”，便于审查持久化承诺影响。
- 测试退出后进程快照未见新增 mock-model/soak/gitproxy-child/node --test，亦无 PPID=1 的匹配进程；仅有开工前他人监控循环下的 sleep（PPID=4946），未触碰。E2E 的自有 PID/目录/端口释放断言通过；TMPDIR 与 /tmp 未见本轮 soak/perf/smoke 临时目录，保留既有 2026-11-11 的 perimeter-git-tpl-AVsAk2；web/escaped-test-link.txt 不存在。
