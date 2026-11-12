# W18：local-soak-harness（本地 soak 压测与单节点瓶颈测量）

> 日期：2026-11-09（r0 首版）；2026-11-10 r1 修复轮（闭合 docs/reviews/codex-local-soak-harness-round-1.md，证据已重跑替换，见 §6/§7）；2026-11-10 r2 修复轮（闭合 docs/reviews/codex-local-soak-harness-round-2.md，只修生命周期与文档措辞，判定/统计逻辑未变，r1 证据归档保留，见 §7.6）；2026-11-10 r3 修复轮（闭合 docs/reviews/codex-local-soak-harness-round-3.md，只修生命周期与测试加强，判定/统计逻辑未变，证据不重跑，见 §7.7）。基点：main @ b90ab1c（W17）。工具与证据由本包交付；不构成生产放行，不改 production-readiness 两项的外部阻塞定性。

## 1. 背景与目标

production-readiness 第 10 项（24h soak）与第 11 项（S7 需单节点瓶颈测量证据）此前缺工具与本地证据；handoff §8 的建议 SLO（无未处理 rejection / 资源无持续增长、首 token p95 <3s、恢复到可操作 p95 <10s）未实测。本包交付：

- `scripts/soak.ts`：可复跑的本地 soak 工具（真实网关 + mock 模型通道，可配置并发/时长/节奏）；
- `scripts/soak-report.ts`：报告纯计算层（分位数、最小二乘斜率、阈值判定）；
- `tests/soak-report.test.ts` + `tests/soak-negative.test.ts` + `tests/soak-smoke.test.ts`：纯函数单测、进程内负控与有界冒烟（纳入 npm test）；
- 本地实测证据归档 `docs/soak/evidence/`（r1：N=8×30min 与单节点扩展梯度 N=1/4/16/32 各 3min；r0 证据已替换删除）。

## 2. 拓扑与诚实性边界

```
mock 模型（tests/fixtures/mock-model.mjs 子进程，仅文本回复）
  → ModelGateway（进程内，唯一持上游凭据，demo 同款接线）
    → Gateway（进程内，mode=demo，127.0.0.1，单实例；LocalBackend；无 git wiring）
      → soak 驱动（同进程，N 条并发会话 WS 客户端）
```

- 后端：**local（LocalBackend 宿主机子进程）**，本机开发模式允许的形态；gitproxy 未接线——文本回复不触发工具调用，会话不进 clone/push 路径（与 S0 benchmark 管道同款最小配置），故 gitproxy 不在链路中；
- **mock 通道**：首 token 延迟只反映管道开销（Gateway→Session→ModelGateway→mock），不冒称真实模型 SLO；
- **本机单实例**：非生产 24h soak、非集群，结论不外推生产；
- 报告与证据不含 token/prompt 内容等敏感信息；临时 runRoot（os.tmpdir）收尾即删，`--keep` 可保留调试。

## 3. 会话循环与有界性

每 worker 循环：attach（免 session 参数连接 → 服务端自动建会话，session.ready）→ prompt（`soak-prompt`）→ 等首个 `message.text`（首 token）→ 等 `agent.settled`（完成）→ 每 `--reconnect-every` 轮**游标断线重连**（断开后带 `lastSeq`+`epoch` 重连同一会话，S5e 路径；r1 起**重连对象保留 sessionId**——服务端游标命中直发增量、不再发 session.ready，不保留则同会话后续重连被静默跳过）→ 每 `--end-every` 轮 owner 显式 **session.end**（r1 起：以服务端精确成功关闭 4003+「会话已终止」计数——server.ts 成功收尾唯一原因串、web/app.js 同款精确匹配；超时/其他关闭码计错，客户端 close 不算终止成功）→ 节奏间隔 `--prompt-interval`。

有界性（r2 收紧）：每步超时（连接/ready 10s、首 token 15s、settled 30s、重连首帧 10s、end 确认 10s）；**总时长硬上限（planned+grace，覆盖启动、运行与全部收尾）**——grace 内预留固定 force 窗（3s）：优雅收束只可用 deadline 之前的预算，预算耗尽/步骤超时**不得跳过关闭**，未优雅关闭的组件（Gateway、ModelGateway）直接 `close()` 强制收束（强制预算下限 1s，越限部分计入 hardDeadlineExceeded），等待组件与 worker 汇合后才关审计、删 runRoot；worker 汇合受同一上限约束（到期未汇合则 terminate 全部连接，等待者经 close 事件拒绝收尾）；SIGINT/SIGTERM 从创建 runRoot 起即注册——启动期信号取消启动等待走同一 finally teardown，run 期置 stopping 走同一收尾，处理器在最外层 finally 移除；收尾各步互不遮挡（并发推进、各自预算），**mock 子进程确认退出后才返回**；进程退出兜底 SIGKILL mock 子进程。

生命周期（r1）：mock 子进程、两份 AuditLog、ModelGateway、Gateway、临时 runRoot 全部为「本次拥有」资源，从创建临时目录起纳入统一 try/finally——启动/采样/报告任一失败都清理（r0 缺陷：启动异常曾跳过全部清理，遗留 mock 子进程与临时目录）；清理失败逐项计入 `cleanupFailures` 判据（不静默，含「预算耗尽未执行优雅收束、由强制收束兜底」）。停止窗口（到点/SIGINT/硬上限）内被放弃的在途 prompt 记 `promptsAbandoned`，不算错误、从 prompt 丢失判据中扣除。

## 4. 采样、延迟与判定

固定间隔（默认 5s）采样：网关进程 RSS/heapUsed、打开 fd 数（lsof）、驱动侧 OPEN WS 数、网关侧会话数（`Gateway.sessionCount`）、state 目录与 sqlite 总大小（du）、网关审计文件大小。采样探针（lsof/du）超时取 min(5s, 剩余总预算)；总时长硬上限到期时末次采样直接跳过，在途周期采样在收尾中强杀探针子进程、等待退出并汇合（r3）——采样不得把收尾拖过硬上限。unhandledRejection/uncaughtException 进程级计数，网关审计文件 `kind:"error"` 条目数收尾扫描作旁证。延迟：首 token、完成、重连到可操作（重连发起到收到服务端首帧——attached 控制帧或快照/增量首帧，以先到者为准）。输出 `report.json`（机器可核验）+ `summary.md` 简表；退出码 PASS=0 / FAIL=1 / 参数非法=2。

判定分两层。**SLO 阈值**默认取 handoff §8 建议值（可配置/`off`）：rejection 与 exception ≤0；首 token p95 ≤3000ms（mock 通道仅管道开销参考，标注不冒称真实模型 SLO）；重连可操作 p95 ≤10000ms；RSS/heapUsed/fd 线性回归斜率上限 1 MiB/min、1 MiB/min、2 个/min——斜率取**剔除前 60s 预热窗**（SOAK_WARMUP_MS）后的回归值，且**仅在 run ≥2min 时判定**（实测启动瞬态：8s run 整窗 RSS 斜率虚高、30min run 前 60s RSS 明显抬升后趋缓，可能受启动瞬态影响，需长跑验证；整窗斜率仍在报告中透明保留）。有阈值无样本（斜率不可判）判 FAIL——要求了门槛却没有证据不得当通过。资源趋势在 run <2min 时简表显式输出 skipped（不判定），避免误读。

**结构完整性判据（r1 起，不受阈值配置影响、恒判定）**：错误合计 `errorsTotal` ≤0（超时/发送失败/清理失败按固定 key 聚合）、prompt 丢失（发出−完成−停止放弃）≤0、清理失败 `cleanupFailures` ≤0、总时长硬上限触发即 FAIL。实际发生过的失败必须 FAIL，只验证延迟成功样本不能冒充健康（r1 负控：注入第 3 次 send 抛错，r0 实现 PASS/exit 0，r1 起 FAIL/exit 1）。简表输出错误总数与清理失败数。

## 5. 命令

```sh
# 默认 30 分钟文档级用法（输出 docs/soak/evidence/<自动时间戳>）
node scripts/soak.ts --sessions 8 --duration 30m

# 常用参数
#   --sessions N（1–128，默认 2）           --duration 45s|30m|1h（5s–24h，默认 10m）
#   --sample-interval ms（默认 5000）        --prompt-interval ms（默认 2000）
#   --reconnect-every 轮（默认 4）           --end-every 轮（默认 8）
#   --output <dir>（缺省 docs/soak/evidence/soak-<时间戳>）  --keep（保留临时 runRoot）
#   阈值：--ttft-p95-ms / --reconnect-p95-ms / --completion-p95-ms / --rss-slope-max /
#         --heap-slope-max / --fd-slope-max / --max-rejections / --max-uncaught（数值或 off）

# macOS 长跑防休眠（本包证据实测均加 caffeinate -s，AC 供电）
caffeinate -s node scripts/soak.ts --sessions 8 --duration 30m --output docs/soak/evidence/<runid>
```

## 6. 本地实测结果（r1 重跑替换 r0 证据）

运行环境：本机单实例（darwin-arm64、Node v24.21、12 核、96GB 内存、AC 供电、caffeinate -s 防休眠），mock 通道，报告 `meta.repoCommit` 绑定 b90ab1c 基点。r0 证据（判定语义/重连计数/session.end 确认语义均与 r1 不同）已删除，不与 r1 数字直接对比。

### 6.1 N=8、T=30min（`docs/soak/evidence/20261110-r1-n8-t30m/`）

**run** `soak-20261110023235`（2026-11-10，实跑 1800s/1800s 满窗，采样 360 点、最大间隔 5.06s 无断档），r1 判定语义（含结构完整性判据）：

| 指标 | 实测值 |
|---|---|
| prompt 发出/完成 | 7595 / 7595（errors={}，零丢失、零放弃） |
| 游标重连 / session.end（服务端确认）/ 新建会话 | 1893（≈7595/4，身份保留生效）/ 946 / 954 |
| unhandledRejection / uncaughtException / 审计 error 条目 | 0 / 0 / 0 |
| 结构完整性判据 | errorsTotal=0 ✓ · promptLoss=0 ✓ · cleanupFailures=0 ✓ · hardDeadline 未触发 ✓ |
| 首 token（mock 管道开销参考） | p50 60ms · p95 122ms · p99 162ms |
| prompt 完成 | p50 107ms · p95 191ms · p99 245ms |
| 重连到可操作 | p50 2ms · p95 64ms · p99 94ms（r1 重连数≈完成/4，同会话多次游标重连；分布与 r0 不可直接对比） |
| RSS 首末 | 185.8MB → 310.7MB；整窗斜率 2.62MB/min，去预热（>60s）斜率 **2.05MB/min（超默认 1MiB/min 阈值，唯一 FAIL 项）** |
| heapUsed 去预热斜率 | **+25.5KB/min（≈0，无 JS 堆驻留迹象）** |
| fd 去预热斜率 | **−0.015 个/min（无 fd 泄漏迹象）** |
| state 目录 / 审计文件 | 8.2MB → 145.5MB（+4.46MB/min，随 prompt 数线性，活动比例）；审计 33KB → 7.9MB |
| 末 5min RSS 斜率 | **0.23 MiB/min（n=61 采样，水位 309.6–310.7MB）——末段明显趋缓，非零，原因未证实** |
| 判定 | **FAIL**（仅 rssSlopeBytesPerMin 一项超默认阈值；结构完整性判据全过） |

**W19 补充调查（见 gateway-rss-investigation）**：实测事实是 heap 去预热斜率 ≈0（GC 正常回收）、fd 负斜率、RSS 末 5min 明显趋缓（0.23 MiB/min）。当时归因（sqlite/WAL 原生缓存与分配器滞留）为待验证假设，W19（docs/implementation/gateway-rss-investigation.md）以 split-process（网关栈入子进程、采样不混入驱动）+ 四档分解实验（基线/强制 GC/不做 session.end/不做重连，各 N=8×15min）+ N=8×30min 长跑完成分解定位（r2 收敛口径）：**实测事实**是 30min 长跑 RSS 末 10min 斜率 +0.24MiB/min（末 5min +0.15）、较去预热整窗 +2.16MiB/min 明显减速，呈平台趋势（非渐近证明）；heapUsed/external/arrayBuffers 基线档 ≈0、fd ≈0、WAL 文件有界振荡；**未发现可确定修复的缺陷；泄漏未证实亦不排除**（30min 不足以证明渐近）。归因（V8 堆预留 ≈57% 份额、原生分配器滞留、sqlite 排除）为**未证实假设**：vmmap 两时点快照的原始输出未归档、不可复核，且 heapTotal/RSS 斜率比与 WAL 文件有界性都不足以支持来源份额/排除结论（评审 r2 降级）；no-end 档 heapUsed +1.59MiB/min 与 Gateway `#terminating` 闸为设计上的持续增长，如实写明。默认阈值 1MiB/min 对该负载形态偏紧的判断不变：它把爬坡期高位水位效应识别为超限（末半窗 ≈0.2–0.4MiB/min）。是否按负载形态调阈值（`--rss-slope-max`）交 owner 判定，本包不改默认值。

### 6.2 单节点扩展梯度 N=1/4/16/32 各 3min（r1 重跑）

**run 目录** `docs/soak/evidence/20261110-r1-gradient-n{1,4,16,32}/`（2026-11-10，各 180s 实跑满、采样各 36 点、最大间隔实测最大 5204ms（N=32）无断档、全程 0 rejection/exception/命令错误/审计 error，结构完整性判据全过）。**机器判定（r1 判定语义，各档均为 FAIL，失败项均为趋势斜率判据）**：N=1 FAIL（rss 3.22MB/min、heap 1.62MB/min）、N=4 FAIL（rss 18.21MB/min、heap 1.85MB/min）、N=16 FAIL（rss 40.64MB/min、heap 4.11MB/min）、N=32 FAIL（rss 8.00MB/min、heap 9.43MB/min）。**这些 FAIL 可能受启动瞬态影响，需长跑验证**：去预热窗（60–180s）可能仍处启动爬坡段，短跑斜率不代表长期趋势，不作泄漏结论，也不据此排除泄漏（趋势结论以 §6.1 的 30min run 为准：heap ≈0、fd ≈0、RSS 末 5min 趋缓）；阈值取舍交 owner，本包不改默认值。

| N | prompt 完成 | 吞吐 prom/s | 首 token p95（管道开销） | 完成 p95 | 重连可操作 p95 | 重连/显式终止 | RSS 末 | heapUsed 末 | fd 末 | state 盘 | 机器判定 |
|---|---|---|---|---|---|---|---|---|---|---|---|
| 1 | 100 | 0.56 | 27ms | 40ms | 2.3ms | 25 / 12 | 148MB | 39.6MB | 36 | 3.8MB | FAIL（斜率） |
| 4 | 388 | 2.16 | 73ms | 109ms | 39ms | 96 / 48 | 213MB | 44.4MB | 57 | 8.8MB | FAIL（斜率） |
| 16 | 1485 | 8.25 | 151ms | 244ms | 72ms | 367 / 178 | 295MB | 61.5MB | 111 | 52.2MB | FAIL（斜率） |
| 32 | 2789 | 15.49 | 298ms | 478ms | 157ms | 686 / 334 | 344MB | 72.5MB | 184 | 94.7MB | FAIL（斜率） |

**单节点瓶颈观察（本机 mock 通道、单实例单进程，不外推生产）**：

- 吞吐随 N 近线性升至 N=16（8.25 prom/s），N=32 时仅 ×1.9 达 15.49 prom/s——**每会话速率从 0.52 降到 0.48 prom/s**，首 token p95 从 151ms 跳到 298ms（2.0×）、完成 p95 244→478ms（2.0×）：**N=16→32 延迟上升、每会话吞吐略降的观察（不称拐点——现有数据不能确认饱和点位置）。瓶颈的具体组件未定位**——本拓扑中 Gateway、ModelGateway、mock 子进程与驱动同机协作，观测到的饱和可能是网关事件循环、模型通道串行化、驱动侧、或宿主机资源中任一/组合的贡献，本轮无逐组件归因数据（r0 所称「单 Node 事件循环饱和」不准确，已删：mock 本身是独立子进程，不与网关共用一个事件循环）；
- 资源水位随 N 单调：fd ≈ 5.7 个/会话（36→184），RSS 末值 148→344MB；heapUsed 末值随 N 上升但锯齿内取末值不代表趋势，趋势见 §6.1；
- 全程 0 rejection/exception、0 命令错误；重连可操作 p95 在 N=32 也仅 157ms（阈值 10s）；
- 局限如实声明：驱动与网关同进程同宿主，会把单进程饱和点测得比「网关独占进程 + 远程客户端」形态更早，且无法区分驱动自身占用；本拓扑无真实模型延迟、无沙箱工具执行、无浏览器渲染面。S7 的单节点瓶颈结论须以生产拓扑（网关独占、远程客户端、真实模型通道）复测为准，本梯度只提供本地形态的参考基线。

**W21 补充归因（split-process 重跑 + 逐组件指标，详见 [scaling-bottleneck](scaling-bottleneck.md)；r2 修订替换 r1 证据）**：W21 以 `--split-process` 重跑 N=8/16/32/48/64/96/128 各 3min（证据 `docs/soak/evidence/20261112-w21r2-split-n*`，r1 版「读末行」采集协议有重复计数/丢窗缺陷，已改为子进程累计快照 + 序号恰好一次消费并全部重采）并新增 `--perf` 逐组件采集，消除了上述「驱动与网关同进程」的偏差疑虑（驱动实测 ELU max ≤0.12，非瓶颈）。实测吞吐平台 ≈29 prom/s（N=96→128 并发 +33.3%仅 +1.6%，同窗网关 ELU p50 0.92→1.00、审计 busy 平台 56%）；「首个限制组件 = 网关栈子进程事件循环的同步文件 I/O（审计 fdatasync 主导）」为**候选**结论（满载窗口仅网关侧 + profile 归因支持，宿主共享存储/I/O 等待未排除，生产拓扑复测前不外推）。每会话速率自 N=16 起缓降、无断崖，W18 的「N=16→32 拐点」表述已删除。本节数据仍为同进程形态的有效参考基线，归因结论以 scaling-bottleneck.md 为准。持久化取舍补充：批量/周期 fsync 虽可降低事件循环阻塞，但会引入**崩溃时尚未同步记录的丢失窗口**（每 N 条或每 T 一刷，崩溃即丢末窗），属持久化语义变更，未经 owner+安全评审不得实施。

## 7. 发现与处置（本包内闭环项）

1. **WS 首帧竞态（soak 驱动侧 bug，已修）**：首版在 `await open` 之后才挂 message listener，服务端 attach 后同步发出的 attached 控制帧可先于注册到达被丢，表现为偶发「重连无服务端响应」（首轮 8s 冒烟出现 1 例）。修复：listener 先于 open 注册。属 soak 驱动自身缺陷，不涉网关。
2. **主等待循环误用收尾兜底（soak 驱动侧 bug，已修）**：首版到点收尾等待条件误含「收尾 15s 兜底 deadline」，任何 run 都会在 ~15s 提前收尾（首轮 30min run 仅跑了 15.6s 即暴露）。修复为主等待只看 `stopping`/`stopAt`。
3. **短跑资源斜率误判**：8s 冒烟 RSS 斜率实测高达 ~297 MB/min（启动期分配瞬态），故资源斜率判据加 ≥2min 护栏（§4）。
4. **RSS 趋势复核（r1 修订）**：见 §6.1 归因分析：heap 去预热斜率 ≈0（r1 实测 +25.5KB/min）、fd 负斜率是实测事实；RSS 末段明显趋缓（0.23MiB/min，非零）。**归因（sqlite/WAL 原生缓存与分配器滞留）是待验证假设**：无 sqlite 缓存测量、无 native/堆外 profiling、无事件循环利用率数据，不能据此确认具体来源，也不能据此排除泄漏；精确归因需 native profiling，记入 §8 残余。**梯度的斜率 FAIL 同理**：3min 短跑的去预热窗（60–180s）可能仍处启动爬坡段，斜率 FAIL 可能受启动瞬态影响，需长跑验证，不是泄漏证据，也不据此排除泄漏；趋势结论以 30min run 为准（heap ≈0、fd ≈0、RSS 末段趋缓）。
5. **既有测试遗留观察项**：宿主机存在 28 个历史遗留 `mock-model.mjs` 进程（时间戳 2026-11-04~11-06，早于本工作包，来自此前测试会话）。本包不清理不扩大（不在本包范围，交 owner 处理），如实记录；soak 自身 mock 子进程由收尾路径保证退出（r1 起有进程级断言）。

## 7.5 r1 修复轮发现与处置（闭合 codex round-1）

1. **判定不纳错（P1，已修）**：r0 `evaluateSoak` 只看 rejection/exception，worker 捕获的超时/发送错误、未完成 prompt、清理失败都不参与判定，实际失败仍 exit 0。r1 纳入四个结构完整性判据（§4），负控注入第 3 次 send 抛错验证 FAIL/exit 1。
2. **启动异常绕过清理（P1，已修）**：r0 资源创建无统一 try/finally，mock 启动后的组件初始化失败会跳过全部清理（负控注入 `Gateway.listen` 拒绝后遗留 mock 子进程与临时目录）。r1 从创建临时目录起统一持有，启动/采样/报告任一失败都清理，确认子进程退出后才返回；负控入测（soak-negative）。
3. **硬上限不约束收尾（P1，已修）**：r0 hardCap 仅设 `stopping=true`，不取消等待、不强制释放，组件 shutdown 无外层 deadline（负控挂起 Gateway.shutdown 后 38s 才返回且仍 PASS）。r1 总 deadline 覆盖启动+运行+全部收尾：到期 terminate 连接/子进程并判 FAIL；网关 shutdown 超限升级 `Gateway.close()` 强制关闭；SIGINT 同路径。负控验证：shutdown 挂起在上限内返回且 FAIL。
4. **session.end 只证明客户端断线（P2，已修）**：r0 发送 end 后立即客户端 close，不检查服务端关闭码/原因（负控吞掉全部 end，r0 报告 sessionEnds=9 实际 0）。r1 改为等待服务端精确成功关闭（4003+「会话已终止」，web/app.js 同款判定），超时/其他原因计错，客户端 close 不算成功。
5. **游标重连丢失会话身份（P2，已修）**：r0 重连对象 sessionId 初始为 null 且只在 session.ready 时赋值，而服务端游标命中直发增量不发 ready，导致同一会话后续重连被静默跳过（r0 归档 every=4 的 7797 次完成仅 976 次重连）。r1 重连对象保留 sessionId，同会话可连续多次游标重连；冒烟断言 reconnect-every=1 时重连数≈完成数。
6. **冒烟失败/超时泄漏（P2，已修）**：outDir 无 finally、强杀不收束子进程、不断言资源释放。r1 finally 清理 outDir；超时先 SIGTERM 优雅关闭再 SIGKILL；断言本次 mock PID 退出、runRoot 删除、端口释放。
7. **大样本延迟汇总 RangeError（P2，已修）**：`Math.min(...values)` 撞参数数量上限，24h×64 会话约 37 万样本会在跑完后无法出报告。r1 改循环求值，补 >200000 样本测试。
8. **历史 28 个孤儿 mock 进程的来源（定位，部分修复）**：孤儿均为 PPID=1、启动时间 2026-11-04~11-06、参数与 `scripts/demo.ts` 及 `tests/restart-echo.test.ts` 一致。定位到两条会在失败/挂起时遗留 mock 的路径并修复：① demo.ts 的 `process.on("exit")` 兜底注册在 `waitForPort` 之后，启动窗口失败即孤儿化（已前移注册）；② restart-echo 的 `once(mock.stdout,"data")` 在 mock 启动即败时永不 resolve，测试挂到超时、mock 被留给 PID 1（改为带 exit 竞速+超时的守卫等待，整个启动窗口纳入 try/finally），补失败路径回归断言。**未修项记「后续」**：父进程被 SIGKILL（如 `timeout` 杀挂死的 npm test）时，子进程孤儿化无法在子进程内防御，需进程组/守护收束纪律（detached+进程组 kill 或共享守卫 fixture），涉及面大不属小而确定修复。历史 28 个进程不清理（交 owner），r1 全程基线未变。

## 7.6 r2 修复轮发现与处置（闭合 codex round-2，只修生命周期不扩功能）

1. **deadline 耗尽仍跳过服务关闭（P1，已修）**：r1 的 teardown 中优雅关闭预算耗尽时在 `run()` 前抛错，Gateway.shutdown/ModelGateway.close 根本不执行却仍关审计、删 runRoot 并返回（评审探针实测：两端口 59461/59462 返回后仍接受 TCP 连接）。r2 在 grace 内预留固定 force 窗（3s）：优雅收束只可用 deadline 之前的预算；预算耗尽/步骤超时**不得跳过关闭**——未优雅关闭的组件直接 `close()` 强制收束（预算下限 1s，越限部分计入 hardDeadlineExceeded），等待组件与 worker 汇合后才关审计、删 runRoot；「预算耗尽未执行优雅收束」如实计入 `cleanupFailures`；清理期间越过总上限或进入强制收束均置 `hardDeadlineExceeded=true`（r1 该标记只在 teardown 前检查，清理期间到期不记）。负控入测：worker 等待耗尽 deadline（静默吞帧）→ 返回时两端口拒绝连接、无 mock/目录遗留、hardDeadlineExceeded=true；shutdown 挂起负控加强为断言 hardDeadlineExceeded 与总耗时 ≤ 预算+小容差（不再是 +15s）。
2. **SIGINT/SIGTERM 仅启动完成后才注册（P2，已修）**：r1 信号处理器在 mock/ModelGateway/Gateway 全部启动后才注册，启动窗口中断按 Node 默认行为退出，不执行异步 finally，runRoot 遗留（评审探针实测：beforeGatewayListen 注入点发 SIGINT，子进程 SIGINT 退出、临时目录遗留）。r2 信号处理器从创建 runRoot 起即注册：启动期信号取消启动等待（withDeadline 增 abort 源）走同一 finally teardown，run 期置 stopping 走同一收尾，处理器在最外层 finally 移除。负控入测：beforeGatewayListen 注入点发 SIGINT → runSoak 拒绝、mock 退出确认、runRoot 删除。
3. **冒烟异常兑底直接强杀且不清理 runRoot（P2，r2 部分修复、r3 补完）**：r1 只有正常走到等待 exit 的路径才建立 TERM→等→KILL 计时器，启动日志断言失败等提前异常直接 SIGKILL 不等待、runRoot 只在 try 内 finally 无法清理。r2 runRoot/PID/端口提升到外层记录，所有异常共用同一条 TERM→等待→KILL→等待退出收束链，finally 中清理并核验（原始断言失败先收束再上抛，不遮蔽）；soak-negative 的 WS 负例资源（server/socket）也统一 finally 清理。**r2 遗留缺口（round-3 问题 2）**：SIGKILL 强杀路径 harness 的 finally 不执行，r2 外层只 rmSync(outDir)，runRoot 只断言「已删」并不清理（评审探针实测：runRoot 遗留）。r3 补完：确认 harness/mock 退出后由外层兜底 rmSync 已记录的本次专属 runRoot 再核验；收束、目录清理、核验放进互不跳过的 finally 链，核验失败单独记录不覆盖原始失败；并以 SIGSTOP 冻结 harness + 注入异常的负控真实触发 SIGKILL 分支（见 §7.7 第 2 条）。
4. **restart-echo 孤儿回归覆盖缺口（P2，已修）**：r1 新增的「run 回调抛错」用例在该阶段原本就在 try/finally 内，防不住启动窗口修复被撤回。r2 改为注入启动窗口故障（mock 端口报告前即退出），等待确切 mock PID 退出并断言专属目录删除；`ownMockChildren` 在 ps 不可用时直接抛错让测试失败（不再返回空集退化）；端口等待增加已退出前置检查（mock 启动即败时不再等满 10s 超时）。
5. **文档措辞（r2 修订）**：§4「均为预热分配非泄漏证据」、§6.2/§7.4「预期产物/仍处启动爬坡段」改为「可能受启动瞬态影响，需长跑验证」；「拐点在 N=16→32 之间」改为「N=16→32 延迟上升、每会话吞吐略降的观察（不称拐点）」；梯度采样间隔按实测写「最大 5204ms（N=32）」。
6. **证据归档决策**：r2 未改判定/统计逻辑（`soak-report.ts` 纯函数、阈值、判据均未动；`hardDeadlineExceeded` 仅新增「进入强制收束/清理越限」置位路径，r1 五份归档的优雅收束均在远早于 force 窗前完成，该路径未触发，输入不变），**五份 `20261110-r1-*` verdict 与简表逐字有效，归档保留不重跑**；r2 验证以新负控 + 有界冒烟覆盖。开工前后的 28 个历史 mock PID 集合不变（未 kill，交 owner）。
7. **r2 负面验证（手工改坏→红→手工改回，未用 git 恢复）**：①强制收束整体跳过（forceCloseComponents 直接 return）→ shutdown 挂起与 worker 等待两个负控红（端口未释放/硬上限标记缺失）；②信号窗口失效（startupSettled 初始 true，启动期信号不走取消路径）→ 启动期 SIGINT 负控红；③runRoot 清理跳过 → 冒烟 finally 核验红（并真实遗留一个 perimeter-soak-* 目录，已手工删除）；④withModel finally 收束跳过 → 启动窗口回归红（真实遗留 4 个 restart-echo-* 目录，已手工删除）。均手工改回后全绿 + typecheck 0 错。

## 7.7 r3 修复轮发现与处置（闭合 codex round-3，只修生命周期）

1. **末次/在途采样绕过总预算（P1，已修）**：r2 的 worker 汇合耗尽 deadline 后，进入 finally 关闭服务前仍无条件 `await takeSample()`，且 lsof/du 各有独立 5s 超时、不接受剩余总预算（评审探针实测：总预算 2s 的负控 7058ms 才返回，关闭服务被末次采样阻塞约 5s；du 卡住还可继续叠加）。r3：deadline 已到 → 跳过末次采样直接收尾（不再启动探针）；未到 → 探针超时取 min(5s, 剩余总预算)；周期采样改为在途 promise 登记（重叠保护不变），teardown 强杀本次拥有的探针子进程（lsof/du 统一经 `execLine` 登记）、有界等待在途采样汇合并确认探针子进程退出——采样收束不得把探针进程留过总预算。负控入测（soak-negative）：`hooks.fdProbeCommand` 把 fd 探针注入为记录自身 PID 后永不退出的子进程，worker 挂起耗尽 deadline，断言总耗时 ≤ 预算+2s、hardDeadlineExceeded、两端口拒绝连接、mock/runRoot 无遗留、全部探针子进程已退出。
2. **冒烟强杀兜底不清理 runRoot（P2，已修，补完 §7.6 第 3 条）**：r2 的停止链在 SIGKILL 后 harness 无法执行 finally，外层只 rmSync(outDir)，runRoot 只断言「已删」并不清理。r3：确认 harness/mock 退出后由外层兜底 rmSync 已记录的本次专属 runRoot 再核验；收束、目录清理、核验放进互不跳过的 finally 链，核验失败单独记录、不覆盖原始失败。负控入测（soak-smoke 第 2 例）：SIGSTOP 冻结 harness 后注入异常 → 断言 TERM 等待超时真实升级 SIGKILL（`boundedStop` 返回 killed、`signalCode === "SIGKILL"`）、冻结下 runRoot 仍在（证明外层兜底真实必要）、外层清理后 mock/端口/runRoot/outDir 均无遗留；`boundedStop` 早退守卫（`exitCode`/`signalCode` 任一非空即已退出，正常退出 signalCode 为 null）由该负控的 killed 断言守护。
3. **shutdown 挂起回归未真实进入优雅路径（测试加强）**：r2 的用例 planned=3s/grace=2s，等计划运行结束优雅预算已尽，挂起钩子实际未被调用（只覆盖无优雅预算的 force 分支）。r3 改为 planned=1s/grace=5s（W19 更正：force 窗 = min(3000ms, grace) = 3s——本行原写「force 窗 1s，优雅预算约 4s」与实现不符，仅文档数值错误，测试行为不受影响；「优雅预算约 3s」是**总口径**：run 起点（总上限起点）到 softDeadline = deadline − force 窗的全程预算，planned（1s）运行结束时尚余约 2s——planned 内正常收尾的 run 都能走完整优雅路径），挂起钩子真实进入，断言钩子恰好调用 1 次、hardDeadlineExceeded、FAIL、cleanupFailures ≥1、两端口释放、mock/runRoot 无遗留、总耗时 ≤ 预算(6s)+小容差。
4. **r3 负面验证（手工改坏→红→手工改回，未用 git 恢复）**：①`probeTimeoutMs` 改回固定 5s + 末次采样改为无条件执行 → 慢采样负控红（实测 7048ms > 预算+2s，复现评审 7058ms 场景）；②冒烟第 2 例 finally 删去外层 runRoot 兜底清理 → 强杀兜底负控红（「本次 runRoot 必须由外层兜底清理」）；③shutdown 挂起回归预算改回 planned=3s/grace=2s → 钩子调用次数断言红（实测 0 次，暴露优雅路径覆盖退化）。均手工改回后全绿 + typecheck 0 错。
5. **证据归档决策**：r3 未改判定/统计逻辑（`soak-report.ts` 纯函数、阈值、判据均未动；`runSoak` 只收紧采样与收尾时序，正常完成的 run 报告输入不变），**五份 `20261110-r1-*` 归档 verdict 与简表仍逐字有效，保留不重跑**；r3 验证以新负控 + 有界冒烟覆盖。改动仅 `scripts/soak.ts`、`tests/soak-smoke.test.ts`、`tests/soak-negative.test.ts`、本文档，§10 COPY 口径不变（不重建不重扫）；r3 验证全程 28 个历史 mock PID 集合不变、无遗留目录/端口。

## 8. 局限（不能外推）

- mock 模型单通道、纯文本回复：无工具执行、无审批流、无 DLP 扫描体量、无 git clone/push、无大 prompt 载荷；磁盘与内存增长与该负载形态绑定，不代表真实任务分布；
- 单实例单进程：无 TLS 终结、无多副本、无真实浏览器前端并发（驱动是 WS 协议客户端，不含渲染面）；驱动与网关同进程共抢资源，单节点饱和点测得比「网关独占进程 + 远程客户端」形态更早；
- 时长 30min + 梯度 12min（4 档 × 3min），非 24h；资源趋势按线性回归首末对比，不能证明长期行为；RSS 斜率超阈值的归因是**待验证假设**（无 sqlite 缓存测量、无 native/堆外 profiling、无事件循环利用率数据），不能确认具体来源也不能据此排除泄漏；
- 首批 r0 证据已被 r1 重跑替换（判定语义/重连计数/session.end 确认语义均不同，不与 r1 数字直接对比）；
- production-readiness 第 10/11 项定性不变：仍 external_blocked / accepted-limitation，本包只补工具与本地证据。

## 9. 测试守卫与负面验证

- `tests/soak-report.test.ts`（9 例，纯函数）：percentile 空集/单值/线性插值/乱序、latencyStats（空集/小样本/**>200000 样本不抛 RangeError**，r1 起 min/max 循环求值）、linSlope（完美线/两点/样本不足/x 无变异/最小二乘）、sampleSlopePerMin（null 跳过/预热窗排除）、evaluateSoak（全过/rejection 超限/阈值 off 仍剩结构判据/**errorsTotal·promptLoss·cleanupFailures·hardDeadline 四类结构判据 FAIL**/有阈值无样本 FAIL/短跑跳过斜率/长跑斜率超限）、renderSummary（关键行/错误合计行/短跑 skipped）；
- `tests/soak-negative.test.ts`（r4 起 14 例，进程内负控，`SoakHooks` 注入故障不依赖改坏源码）：parseSoakArgs 默认值/阈值 override（含 off）/非法拒绝；endSessionBounded 判定语义（4003+精确原因才算成功/吞掉 end 超时拒绝/其他关闭码拒绝，负例资源统一 finally 清理）；**send 抛错 → FAIL（errorsTotal/promptLoss 判据命中）且退出码映射 1**；**Gateway.listen 失败 → runSoak 拒绝且 mock 子进程退出确认、runRoot 已删**；**shutdown 挂起 → 优雅路径真实进入后预算耗尽即强制收束：钩子恰 1 次、上限内返回、FAIL、hardDeadlineExceeded、两端口拒绝连接（r2 加强；r3 改用能进入优雅路径的预算 planned=1s/grace=5s 并断言钩子调用次数，防止覆盖退化）**；**worker 等待耗尽 deadline → 强制收束不跳过：端口拒绝连接、无 mock/目录遗留、hardDeadlineExceeded=true（r2 新增）**；**启动期 SIGINT → 取消启动、同一 teardown（r2 新增）**；**慢采样负控：不退出的 fd 探针（`fdProbeCommand` 注入）→ deadline 耗尽末次采样跳过、在途探针收尾强杀，总耗时 ≤ 预算+2s、两端口与探针子进程均释放（r3 新增）**；**win32 平台拒绝（r4 新增，评审 round-3 P1）：内存改写 `process.platform=win32` → runSoak/CLI 在创建任何资源前拒绝（tmp 无新 runRoot；CLI 非零退出、stderr 写明仅支持 POSIX）**；
- `tests/soak-smoke.test.ts`（r3 起 2 例，有界 <60s，合计实测 ~15s）：第 1 例子进程跑 CLI（N=2、T=12s、reconnect-every=1），断言 exit 0、跑满计划时长、prompt 全完成、**重连数≈完成数−显式终止数（游标重连保留 sessionId 的行为断言）**、报告字段完整、判据全过、产物无 token 键；runRoot/PID/端口外层记录，所有异常（提前断言失败/超时）共用 TERM→等待→KILL→等待退出收束链，finally 中清理并核验 runRoot、outDir、端口、mock 均无遗留（r3 起核验入互不跳过的 finally 链，核验失败单独记录不覆盖原始失败）；第 2 例（r3 新增）强杀兜底负控：SIGSTOP 冻结 harness + 注入异常 → 断言真实走 SIGKILL 分支、冻结下 runRoot 仍在、外层兜底清理后 mock/端口/runRoot/outDir 无遗留；
- `tests/restart-echo.test.ts` 增 1 例（r1 孤儿回归，r2 加强为启动窗口故障注入）：mock 端口报告前即退出 → 等待确切 mock PID 退出、断言专属目录删除；ps 不可用时测试失败不退化（r2）；
- 负面验证（r1，手工改坏→红→手工改回，未用 git 恢复）：①errorsTotal 判据改坏恒过 → 报告测试 2 红；②session.end 成功判定改坏（任意关闭算成功）→ endSessionBounded 红；③重连不保留 sessionId → 冒烟「重连数≈完成」红；④启动失败跳过 runRoot 清理 → listen 失败负控红。均手工改回后全绿 + typecheck 0 错。r0 负面验证（percentile 改坏）同法已验，记录保留。r2 负面验证见 §7.6 第 7 条；**r3 负面验证（3 组：末次采样探针预算、冒烟外层 runRoot 兜底清理、shutdown 挂起回归预算）见 §7.7 第 4 条**。

## 10. 镜像 COPY 范围说明（r1 更正）

本包改动：`scripts/soak.ts`、`scripts/soak-report.ts`、`tests/soak-*.test.ts`、`tests/soak-negative.test.ts`、`tests/restart-echo.test.ts`（r1）、`scripts/demo.ts`（r1）、`docs/**`、`package.json`（新增 `soak` npm script）。

**更正 r0 的错误推理**：r0 称「全部变更不在镜像 COPY 范围」，但 `deploy/control-plane.Dockerfile` 明确 COPY `package.json`，该说法不成立。准确口径：本包新增 `soak` script 未改依赖、锁文件与 `src/`、`web/` 运行代码；soak 脚本本体不在 COPY 具名清单内。因此**本次未重建镜像、未重扫**：现有已扫描镜像的运行内容不变，container-smoke / image-supply-chain 门禁无需重跑；若以后重建镜像，manifest 字节与镜像身份会变化，届时旧扫描身份不得冒称新镜像身份，须重扫并绑定新身份。r1 修复轮的 scripts/tests/docs 改动沿用同一口径；r2 修复轮同理（仅 scripts/soak.ts、tests/soak-*、tests/restart-echo.test.ts、docs，未改依赖/锁文件/src/web，不重建不重扫）；r3 修复轮同理（仅 scripts/soak.ts、tests/soak-smoke.test.ts、tests/soak-negative.test.ts、本文档，未改依赖/锁文件/src/web，不重建不重扫）；W19（gateway-rss-investigation）同理：仅 scripts/soak.ts、scripts/soak-gateway-child.ts（新增）、scripts/soak-report.ts、tests/soak-*、docs，未改依赖/锁文件/src/web，不重建不重扫，详见 docs/implementation/gateway-rss-investigation.md §7。
