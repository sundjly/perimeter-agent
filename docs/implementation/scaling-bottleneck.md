# W21：scaling-bottleneck（单节点瓶颈逐组件归因）

> 日期：2026-11-12。基点：main @ bf49106（W20）。工具最小扩展（soak `--perf` 逐组件指标）+ split-process 梯度重跑 + CPU profile 归因；不改判定逻辑与阈值、不改 `src/`、`web/`。KISS：新采集原语独立成 `scripts/soak-perf.ts`，关闭时零开销，null 不冒充数值。
> **r2 修订（闭合 codex round-1，P2×4）**：①区间指标改为子进程累计快照 + 序号恰好一次消费协议（原「读末行」协议有重复计数/丢窗缺陷，旧证据已替换为 r2 重采，见 §2/§3）；②结论降级为「平台已实测、上限与首个限制组件为候选」（§4）；③profile 按祖先调用栈重新聚合，文件/网络写分开（§3 profile 节与 [profile-summary](../soak/evidence/20261112-w21r2-profile-n64/profile-summary.md)）；④证据表与 report/summary 同算法对齐（本表全部数字由 report.json 按仓库 percentile 复算）。

## 1. 背景与目标

production-readiness 第 11 项（S7 水平扩展，accepted-limitation 单实例）：W18 本地梯度 N=1/4/16/32 各 3min（同进程形态）给出吞吐 0.56/2.16/8.25/15.49 prom/s、首 token p95 27/73/151/298ms，但**瓶颈组件未定位**，且「驱动与网关同进程会把饱和点测偏早」的偏差疑虑未消除。本包目标：在本地形态（split-process，驱动与网关分进程）下给出逐组件归因的单节点瓶颈结论——吞吐平台位置、首个限制组件候选（网关事件循环 / 驱动 / mock 模型 / sqlite / 宿主 CPU）、以及限制的性质（计算 vs 阻塞 I/O）。

## 2. 工具扩展（scripts/soak.ts、scripts/soak-gateway-child.ts、scripts/soak-perf.ts、scripts/soak-report.ts）

- **`--perf`（逐组件指标采集，默认关）**：开启时随采样周期落盘一拍 `perf` 对象（`SoakSample.perf`），字段全部可为 null（未采到不冒充数值）：
  - **网关栈子进程**（split 模式经子进程采样行合并）：`process.cpuUsage()` 累计/区间利用率、事件循环利用率（ELU）与 `monitorEventLoopDelay` 区间 p50/p99；
  - **网关侧持久化调用耗时**：经既有 `GatewayConfig.auditInstance` 注入缝给两份审计日志（gateway/modelgw）包 append 计时（`timedAuditLog` Proxy，只观测不改行为）——**pi-durable sqlite 存储无现成写耗时钩子，sqlite 写路径不在直接测量内**（如实记录）；
  - **驱动进程**：同类 CPU/ELU/延迟指标（同进程形态下网关与驱动不可分离，gw 字段恒 null，不冒充）；
  - **mock 模型进程 CPU**：`ps -o time=` 探针（有界、与 lsof/du 同纪律，失败=null）；**宿主负载**：`os.loadavg()[0]`。
  - **关闭时零开销**：不建直方图、不启动 ps 探针、不包审计、采样对象为 null。判定逻辑（`evaluateSoak`）与阈值完全未动，perf 只观测不判定。
- **r2 区间恰好一次协议（评审 round-1 P2-1，替换 r1「父进程读末行」协议）**：子进程每拍写一行（`seq` 单调递增），行内 CPU/审计 count/sum/ELU-idle 为**累计快照**、事件循环延迟与审计耗时分位为**逐窗清空的区间值**；父进程每拍读完整 JSONL，`GatewayChildPerfReader` 按 seq **恰好一次消费**（重复行去重、批内重复取首个），区间值 = 相邻唯一行累计快照差分（Δt 用子进程时钟），序号跳过计缺口（`gaps`，累计差分不丢总量、缺口窗分位=null 不伪造）。**busy 占比分母 = 子进程覆盖窗墙钟**（`resources.childPerf.busyRatio = ΣΔ审计耗时 / (末行tMs−首行tMs)`），不用父进程首末采样间隔。唯一行原始快照与逐窗分位完整入档（`resources.childPerf.lines`），简表网关分位按唯一窗口恰一次重算（与 summary 同一 `percentile` 算法）。内存字段取最新唯一行快照，停更超 2 个采样周期视为陈旧置 null。
  - **CPU 利用率口径**：`gwCpuUtil = Δ(user+system)/Δwall`，**单核时间比**（1.0 = 一个满核），未除以宿主核数（本机 12 核，0.5 ≈ 半个核）。
- **`--sessions` 上限 64→128**（W18 原上限 64；本包已实测至 128）。
- 采集代码测试：`tests/soak-perf.test.ts` 16 例（解析/窗口/meter 单测 + **r2 恰好一次守卫：重复读取/序号缺口/收尾补采总量守恒/停更陈旧/首拍多行批内差分** + E2E 字段齐备 + 覆盖窗聚合与样本区间和一致性 + perf 关闭零开销路径 + summary 输出），未改判定。

## 3. 实验矩阵与数据（全部 split-process、mock 通道、`--perf`、caffeinate -s、基点 bf49106 工作区、Node v24.21.0、darwin-arm64 12 核 96GB）

证据目录 `docs/soak/evidence/20261112-w21r2-split-n{8,16,32,48,64,96,128}/`（各 180s 实跑满、采样 36–37 拍、全程 **0** rejection/exception/命令错误/审计 error/清理失败/硬上限（N=128 除外，见下）；`childPerf.gaps` 全部 0——恰好一次消费无缺口；机器判定 FAIL 项均为 3min 短跑资源斜率判据与 N=128 真实过载错误——W18/W19 既有口径：去预热窗仍处启动爬坡段，不作泄漏结论，判定逻辑未动）。网关侧分位为覆盖窗逐窗口径（唯一窗口恰计一次，仓库 percentile 线性插值，与 summary 完全一致）：

| N | 采样拍 | 完成 | 吞吐 prom/s | 每会话 prom/s | ttft p95 | 完成 p95 | 网关 ELU p50/p95/max | ELUâ¥0.999 窗口 | CPUutil p95/max（单核口径） | 循环延迟 p95/max | 驱动 ELU max | 审计 busy 占覆盖墙钟 | 审计单条 p50 | mock CPU 末 | load1 max | RSS 末 | 判定 FAIL 项 |
|---|---|---|---|---|---|---|---|---|---|---|---|---|---|---|---|---|---|
| 8 | 36 | 765 | 4.24 | 0.530 | 105ms | 202ms | 0.18/0.27/0.29 | 0/36 | 0.13/0.14 | 14/19ms | 0.06 | 8.6% | 5.1ms | 0.44s | 6.7 | 266MB | rss+heap 斜率 |
| 16 | 36 | 1494 | 8.29 | 0.518 | 150ms | 317ms | 0.34/0.40/0.50 | 0/35 | 0.20/0.24 | 21/25ms | 0.06 | 16.6% | 5.0ms | 0.58s | 8.1 | 287MB | rss+heap 斜率 |
| 32 | 37 | 2807 | 15.56 | 0.486 | 207ms | 530ms | 0.55/0.64/0.69 | 0/36 | 0.28/0.29 | 40/48ms | 0.12 | 30.8% | 5.0ms | 0.77s | 5.1 | 340MB | rss 斜率 |
| 48 | 37 | 3688 | 20.42 | 0.426 | 423ms | 1018ms | 0.66/0.83/0.88 | 0/35 | 0.35/0.37 | 84/95ms | 0.10 | 39.5% | 4.9ms | 0.76s | 9.0 | 356MB | rss+fd 斜率 |
| 64 | 37 | 4258 | 23.51 | 0.367 | 565ms | 1331ms | 0.75/0.94/0.98 | 0/35 | 0.41/0.43 | 126/174ms | 0.05 | 45.3% | 4.9ms | 0.78s | 7.4 | 491MB | rss 斜率 |
| 96 | 37 | 5272 | 28.94 | 0.301 | 927ms | 2115ms | **0.92/1.00/1.00** | **5/35** | 0.42/0.47 | 419/1513ms | 0.06 | **56.0%** | 4.9ms | 0.83s | 5.5 | 482MB | rss+fd 斜率 |
| 128 | 37 | 5390 | **29.40** | 0.230 | 1504ms | 2860ms | **1.00/1.00/1.00** | **12/35** | 0.48/0.51 | 981/1915ms | 0.07 | **56.9%** | 4.9ms | 0.83s | 8.7 | 674MB | errorsTotal（session.ready 超时 ×5）+rss+heap 斜率 |

审计计数（网关/modelgw 合计，覆盖窗累计差分口径）：2200+763（N=8）→ 4226+1457（N=16）→ 8112+2806（N=32）→ 10412+3576（N=48）→ 11988+4147（N=64）→ 15091+5225（N=96）→ 15556+5365（N=128），≈每 prompt 3.9 条（session.create/prompt/usage + modelgw usage）。审计单条耗时 p50 稳定 ≈4.9–5.1ms（fdatasync 主导，不随 N 显著上升）。**N=128 的 5 条 session.ready 超时是真实过载信号**：吞吐仅较 N=96 +1.6% 而会话建立开始超时，不是采集或 harness 缺陷（该 run 的 childPerf.gaps=0、采样无断档）。

**吞吐平台**：N=64→96 吞吐 23.51→28.94（+23.0%）；**N=96→128 并发 +33.3%仅 +1.6%（28.94→29.40）**，同时网关 ELU p50 0.92→1.00、busy 占比 56.0%→56.9% 进入平台——本机形态下 ≈29 prom/s 的完成吞吐趋平有实测（含 N=128 建连超时的完成吞吐口径；每档仅 3min，report 未存逐时段完成数，不称稳态、非渐近证明）。

**CPU profile（N=64 · 60s 短跑，r2 重采）**：证据 `docs/soak/evidence/20261112-w21r2-profile-n64/`（report.json + summary.md + 原始 profile 1.5MB < 10MB 已归档 + profile-summary.md 含聚合规则与采集命令）。profiled run 判定 PASS；profiler 开销使延迟不可与梯度直比（ttft p95 856ms vs 同档不 profile 565ms）。聚合规则与分母见 profile-summary（samples 33233 / hitCount 33064，份额以 hitCount 为分母）：TOP 自耗时 idle 48.3%、**fdatasync 16.4%（非空闲份额的 31.8%；祖先栈 100% 归属网关审计模块（append 5312、checkWritable 118））**、pi-durable sqlite storage JS 帧 7.7%、node:internal 7.1%（含每会话宿主 git spawn）、**文件 I/O 原生帧合计 22.3% hits = 43.1% 非空闲**、**网络写（writev 全部 Socket 网络写）仅 1.1%**、rename 全部归属网关幂等/receipt/termination/session 文件路径（无 sqlite checkpoint 调用栈）、GC 仅 0.5%。

## 4. 结论（按 已证实 / 部分证实 / 未证实）

### 已证实（归档可复核的观测事实）

1. **本机形态下完成吞吐在 ≈29 prom/s 趋平**：N=96→128 并发 +33.3%吞吐仅 +1.6%（28.94→29.40 prom/s），且同窗口出现网关 ELU p50 0.92→1.00（N=128 全部窗口满载 p50=1.00、12/35 窗口 ELUâ¥0.999）与审计 busy 平台（56.0%→56.9%）。N=128 出现 5 条 session.ready 超时（真实过载）。
2. **满载（ELUâ¥0.999）窗口只出现在网关栈子进程**：全部 7 档中驱动 ELU max ≤0.12（多数 ≤0.07）、mock 进程 CPU ≤0.83s/180s（≈0.5% 单核）、宿主 load1 max ≤9.0（12 核，含桌面负载）。驱动/mock/宿主 CPU 在全部档位均远离饱和——W18「驱动与网关同进程会把饱和点测偏早」的偏差疑虑已从测量口径上消除（split-process 后驱动实测非瓶颈）。
3. **网关审计的同步 fdatasync 是最大的单一可识别阻塞来源**：审计 append（appendFileSync+fdatasyncSync，src/audit/log.ts 明文设计承诺）busy 份额随 N 线性爬升 8.6%→16.6%→30.8%→39.5%→45.3%→56%（子进程覆盖窗墙钟口径）；CPU profile 中 fdatasync 5430 hit 的祖先栈 **100% 归属网关审计模块**（append 5312、checkWritable 118；append busy 不含后者），占非空闲份额 31.8%；审计单条 p50 ≈4.9–5.1ms 不随 N 下降。mock soak 把审计推到 ≈87 条/s（N=64），**远超该注释「每秒个位数低频事件」的设计假设**（不据此改持久化语义，见 §5）。

### 部分证实（候选结论，不作为已证事实引用）

4. **「首个限制组件 = 网关栈子进程的 Node 事件循环，性质为同步文件 I/O 阻塞」为候选**：支持证据——满载窗口仅网关侧（已证实 2）+ profile 非空闲份额以同步文件 I/O 系统调用为主（43.1%，fdatasync 主导）+ GC 0.5% + CPU 利用率 max ≈半核（单核口径）+ 审计 busy 平台与吞吐平台同窗出现。**未排除**：宿主共享存储/I/O 等待、事件循环内其他等待源的贡献、以及 3min/档不足以证明的长期稳态。把「≈29 prom/s」当作**可外推的单节点容量上限**使用前，需生产拓扑（网关独占进程、远程客户端、真实模型通道）复测。
5. **pi-durable sqlite 持久化是次要贡献者（未按操作分解）**：profile 中 pi-durable sqlite storage JS 帧自耗时 7.7%（直接可辨识 JS 栈份额）；**r1 版「sqlite JS 7.3% + 其触发 rename/writev/open」的说法已撤回**——r2 按祖先调用栈重聚合后，rename 全部归属网关幂等/receipt/termination/session 文件路径、writev 全部为 Socket 网络写，**不存在可辨识的 sqlite→原生 fs 帧调用栈**。上游 `openNodeSqliteStorage` 无写耗时钩子（W19 已查明），无法把 sqlite 写延迟按操作实测。WAL 文件本身有界振荡（session.end 时 checkpoint TRUNCATE 回收），文件有界 ≠ 写耗时有界。
6. **每会话吞吐缓降、无可证断崖**：0.530→0.518→0.486→0.426→0.367→0.301→0.230 prom/s（N=8→128）单调下降；W18「N=16→32 拐点」的表述已删除——现有数据只支持缓降观察，不支持「拐点」。

### 未证实

7. **任何修复的收益未验证**：审计每条 fdatasync 是 log.ts 的明文设计承诺。批量/周期 fsync 可降低事件循环阻塞，但会引入**崩溃时尚未同步记录的丢失窗口**（每 N 条或每 T 一刷，崩溃即丢末窗）——属持久化语义变更，需 owner+安全评审后复测，本包**不实施**、不改默认阈值。
8. **生产拓扑结论不外推**：本机 loopback、mock 通道、无沙箱工具执行/浏览器渲染面；S7 决策仍须生产形态复测。
9. **3min 档资源斜率 FAIL 不作泄漏证据**：与 W18/W19 同口径——去预热窗仍处启动爬坡段，判定逻辑与阈值未动；趋势结论以 30min 长跑（local-soak-harness §6.1）为准。N=128 errorsTotal=5 为真实过载，非采集缺陷（gaps=0、采样无断档）。

## 5. 建议与 W23 后续

- **W23 后续（2026-11-13，已实施，见 [audit-group-commit](audit-group-commit.md)；r2 修订口径）**：①号方向（审计链批量 fsync）已实施为可配置的 group commit（关键事件清单/失败语义/崩溃丢失窗口上界/守卫测试见该文档）。复测结论（同日对照，归档 20261113-w23-*；**均为本次单次观察值**，每配置仅 1 run 无置信区间）：攒批仅在本机 mock 满载点（N=128）观察到微弱正收益（同日 +2.3%，对本文 N=128 历史基线 +9.3%——该基线含 5 条 session.ready 超时与环境噪声，折扣采信），未饱和档观察值为负（-3.9%~-12.6%），真实生产模型通道的普通事件到达率预计远低于攒批门槛（按实际部署测量）——**production 默认取窗口 0（逐条同步，不启用攒批）**。本文档结论不变：第 3 条 profile 证据（fdatasync 为最大单一可识别阻塞来源）仍成立；第 4 条候选结论既不被证伪也不升级（W23 未移除关键事件逐条同步，单次微小收益不构成反证或确认）；第 7 条的收益问题现已有单次测量观察：方向一致但幅度有限——可攒批普通事件占比以实测计数为准（mock 文本形态：网关条目 100% 为关键事件、普通事件全部在 modelgw usage，全流 24.4%，见归档 [20261113-w23-kinds](../soak/evidence/20261113-w23-kinds/summary.md)；替换此前无来源的「88%+」说法，不外推真实工具负载）。测量口径警告：soak `--perf` 的 timedAuditLog 不含攒批 timer flush 耗时，跨同步模式比较 busy 是计时口径转移而非等额阻塞减少（详见 audit-group-commit.md §4/§6）。
- 若 owner 要进一步提升单节点吞吐上限，按证据排序的剩余方向：②持久化（审计关键事件逐条 fdatasync/sqlite/账本）移出网关事件循环（独立线程/进程，架构改动）——W23 实测后这是仅剩的未尝试方向，因为关键事件逐条同步的承诺不可放宽；③给 pi-durable sqlite 存储加写耗时测量钩子后复测，补全第 5 条的按操作归因。两者均超出「小而确定」，仍需 owner+安全评审后复测。
- 与 W19 结论合读：单节点（12 核、本机 loopback、mock 通道）吞吐平台 ≈29 prom/s 的候选限制组件是网关事件循环的同步 I/O；该平台对「每秒个位数审计事件」设计假设的偏离是单实例容量规划的第一输入，S7 路由/fencing 蓝图以生产拓扑复测为准（handoff §7 S7）。

## 6. 测试守卫与负面验证

- `tests/soak-perf.test.ts`（16 例）：parsePsTimeToMs 各形态、TimingWindow 累计快照/逐窗分位/CAP 下 count 精确、LoopDelayWindow disabled 零开销/enabled 有观测、CpuMeter/EluMeter 首拍=null（ELU 累计忙时单调）、**GatewayChildPerfReader：首拍只报累计/区间差分（CPU util/ELU/审计）/重复读取不重复计数/序号缺口计数与跨行差分归并/收尾补采后区间和=累计差分（总量守恒）/停更超 2 周期 fresh=false/perf 字段缺失=网关字段 null**、parseChildPerfLines 坏行跳过、computeChildPerfCoverage busy 分母=子进程覆盖窗墙钟、timedAuditLog 计时+透传、parseSoakArgs --perf 与上限 128、renderSummary perf 行有/无两态、**E2E split --perf 短跑（字段齐备+合理范围+覆盖窗聚合与样本区间和一致+gaps=0+无遗留）**、**E2E perf 关闭（全部样本 perf=null）**。既有 soak 三文件（report/negative/smoke 26 例）全保留通过。
- **负面验证（手工改坏→红→手工改回，未用 git）**：①恰好一次去重改坏（`seq > lastSeq` → `seq >= lastSeq`，已消费行重复消费）→「重复读取不重复计数」红；②busy 分母改坏（覆盖窗墙钟 → 行数）→「computeChildPerfCoverage」红。均手工改回（与改前逐字节一致）后全绿 + typecheck 0 错。
- r2 修复过程中的守卫增强（非负面验证，如实记录）：修复「首拍多行批内差分」缺陷时曾出现 E2E 对账断言（覆盖窗审计条数 = 样本区间差分之和）红的中间态（多行首拍整体置 null 丢批内窗口），修复后 5/5 次短跑对账一致——该守卫正是为捕获此类不一致而加。
- 验收：`npm run typecheck` exit 0（注：`npx tsc` 会命中失效的 pnpm store 链接，属环境问题，用本地 `node_modules/.bin/tsc` 验证）；改动测试单跑（timeout 300/600 + `--test-timeout=60000`）0 fail（soak-perf 16/16、soak-report+negative+smoke 26/26）；`npm run test:bounded` 有界全量 **1242 pass / 0 fail**（natural_exit，约 134s）。改动仅 scripts/soak*.ts、tests/soak-perf.test.ts、docs——未改 `src/`、`web/`、依赖与锁文件，不重建镜像、不重跑 container-smoke/供应链门禁（同 W18/W19 口径）。
- 进程/遗留核查：开工前基线 0 个 mock-model/soak/gitproxy 孤儿；全部梯度 run/profile/测试收尾后复查 `ps` 无新增 PPID=1 的 mock-model/server/soak/gitproxy-child/sleep 进程、/tmp 探针（w21r2-prof*、w21-profile-agg.txt、w21r2-n*.log）已删、无遗留端口；`web/escaped-test-link.txt` 不存在。
