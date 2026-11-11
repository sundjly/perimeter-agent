# W19：gateway-rss-investigation（网关 RSS 增长来源定位）

> 日期：2026-11-10~11。基点：main @ 53e6ecc（W18）。工具扩展 + 分解实验 + 归因结论；不构成生产放行，不改 production-readiness 两项的外部阻塞定性。KISS：只在 soak 工具上做最小扩展（`--split-process` / `--gc-every-ms` / `--end-every 0` / `--reconnect-every 0` / 采样字段扩展），未改 `src/`、`web/`。

## 1. 背景与目标

W18 本地 soak（docs/implementation/local-soak-harness.md §6.1）N=8×30min：heap 去预热斜率 ≈0、fd ≈0、RSS 去预热斜率 +2.05MB/min 超默认 1MiB/min 阈值判 FAIL，末 5min 趋缓至 0.23MiB/min 但非零；当时归因（sqlite/WAL 原生缓存与分配器滞留）为**待验证假设**，且 W18 中驱动与网关同进程、RSS 混入驱动自身。

本包目标：定位 RSS 增长来源，给出事实结论。四个分解假设逐档验证：JS 堆驻留（强制 GC 对照）、每会话残留（不做 session.end）、WS 连接 churn（不做重连）、sqlite 缓存（WAL 有界性测量）。

## 2. 工具扩展（scripts/soak.ts、scripts/soak-gateway-child.ts 新增、scripts/soak-report.ts）

- **`--split-process`**：网关栈（mock + ModelGateway + Gateway，W18 同款接线）整体移入 `scripts/soak-gateway-child.ts` 子进程；父进程只驱动 WS 会话循环。**仅支持 POSIX**：依赖进程组收束整棵子进程树，win32 在 runSoak 入口、创建任何资源（runRoot/端口/子进程）之前明确拒绝，无退化分支（评审 r4 P1）。采样（RSS/heap/external/arrayBuffers/sqlite WAL/sessionCount）全部取子进程（子进程每 `--sample-interval` 向 runRoot 下 `gateway-mem.jsonl` 追加一行，父进程取末行；首行即落盘），RSS 不再混入驱动。
- **子进程生命周期**：纳入统一 teardown 与总时长硬上限——优雅路径 SIGTERM（子进程自行收束它的 mock/审计后退出）→ 预算耗尽/超时由 forceCloseComponents 升级 SIGKILL，`stopChildBounded` 在 teardown 第④步兜底确认退出（与 mock 同款 TERM→KILL 逐级）；父进程 `process.on("exit")` 兜底 SIGKILL 子进程；子进程自身 `process.on("exit")` 兜底 SIGKILL 它的 mock。子进程启动即败时经 stdout 就绪行的 exit 竞速快速报错（不等满 10s）。
- **`--gc-every-ms`**：周期强制 GC 对照。split 模式父进程以 `node --expose-gc <child>` 显式 CLI 参数启动子进程（spawn 无 fork 的 execArgv 语义，实测 execArgv 选项不生效），GC 在子进程内执行；同进程模式要求以 `--expose-gc` 运行 soak 自身，否则参数错误。
- **`--end-every 0` / `--reconnect-every 0`**：0 = 禁用该项节奏（W18 的 min=1 不允许 0）。
- **采样字段扩展**：`process.memoryUsage()` 全字段（rss/heapUsed/heapTotal/external/arrayBuffers）+ state 目录内 `*.sqlite-wal` 总字节；`rssBytes` 等 null = 未采到（子进程退出/探针失败），不冒充数值。报告新增 external/arrayBuffers/sqliteWal 去预热斜率（不参与判定，透明入报告）；简表按字段有无自动增行。
- 判定逻辑未动：evaluateSoak 判据、阈值、预热窗（60s）、≥2min 判定门槛与 W18 完全一致。
- **r2 修复轮（闭合 codex round-1）**：①子进程以 detached（进程组 leader）启动，父进程收束以**进程组存在性**为准（kill -pgid 0 探测，评审 r3 P1 修正：不以 leader 存活或已知 mock pid 为前提，覆盖 ready 前 leader 已死窗口）：leader 仍活时组 TERM→KILL 逐级，组仍在即整组 KILL + 消失确认，正确清退后解除 exit 兜底旧组身份（防 pid 复用误杀）；②子进程整个生命周期的非零退出/非收尾期信号终止计入 `gatewayChildExit` 键（errorsTotal 恒定 FAIL 判据），子进程内收束失败经非零退出上报（父进程按退出码记录）；③split 采样保留子进程行 tMs（`gatewaySampleTMs` 字段），检查子进程存活与末行新鲜度（同一行持续 >2 个采样周期 = 停更，置 null；约一个周期偏移允许），子进程退出同样置 null——陈旧观测不再被复制成新样本；④子进程采样首行先于就绪通告落盘（消除 ready 即冻结时 memFile 未创建的竞速）。

## 3. 实验矩阵与数据（全部 N=8、split-process、mock 通道、caffeinate -s、基点 53e6ecc）

证据目录 `docs/soak/evidence/20261110-w19-split-*`（各档实跑满、0 rejection/exception/命令错误/清理失败。失败判据逐档（评审 r2 P2 修正「唯一超阈项均为 rssSlope」的错误概括；JSON 与简表本就如实记录）：baseline / gc30s / n8t30m 仅 rssSlopeBytesPerMin 超阈；no-end 另有 heapSlopeBytesPerMin（+1.59MiB/min > 1MiB/min）；no-reconnect 另有 reconnectOperableP95Ms（无样本——禁用重连后该延迟判据仍默认开启，按「要求了门槛却没有证据」判 FAIL；判据未关闭、阈值未放宽，后续专用实验须显式 `--reconnect-p95-ms off` 并记录配置））。

| 档 | 时长 | prompt 完成（重连/显式终止） | RSS 去预热斜率 | RSS 末10min | heapUsed 去预热 | heapTotal 去预热 | external 去预热 | arrayBuffers 去预热 | sqlite WAL 去预热 |
|---|---|---|---|---|---|---|---|---|---|
| baseline | 15m | 3956（986/490） | **+3.13MiB/min** | +1.86MiB/min | +0.07MiB/min | **+1.77MiB/min** | +0.06MiB/min | +0.06MiB/min | +0.02MiB/min |
| gc30s（--gc-every-ms 30000） | 15m | 3963（986/491） | **+4.25MiB/min** | +3.84MiB/min | +0.36MiB/min | +1.57MiB/min（末段走平） | +0.12MiB/min | +0.11MiB/min | +0.005MiB/min |
| no-end（--end-every 0） | 15m | 3376（841/0） | **+8.32MiB/min** | +5.26MiB/min | **+1.59MiB/min** | +3.85MiB/min | +0.08MiB/min | +0.07MiB/min | +0.01MiB/min |
| no-reconnect（--reconnect-every 0） | 15m | 3949（0/491） | **+4.01MiB/min** | +2.96MiB/min | +0.33MiB/min | +1.71MiB/min | +0.14MiB/min | +0.14MiB/min | +0.08MiB/min |
| **长跑 baseline** | **30m** | 7823（1953/974） | **+2.16MiB/min** | **+0.24MiB/min（末5min +0.15）** | +0.06MiB/min | +0.56MiB/min（末段回落） | +0.04MiB/min | +0.04MiB/min | −0.009MiB/min |

水位（30m 长跑）：RSS 140.3 → 308.3MB（308.3MB 即全窗峰值）；heapTotal 平台 ~174MB（峰值 179.9）；heapUsed 峰值 93.3MB → 末值 53.1MB（回落）；external 峰值 20.8 → 末值 13.4MB；WAL 有界振荡 9.8–13.8MB（no-end 档 8 条长活会话峰值 33.8MB，同样振荡回落）。

分段斜率（30m 长跑 RSS）：0–1min 预热段陡升；去预热整窗 +2.16MiB/min；**15–30min 窗 +0.42MiB/min；末 10min +0.24MiB/min；末 5min +0.15MiB/min**——单调减速、趋向平台。

## 4. 逐假设证据链

1. **JS 堆驻留（强制 GC 对照）→ 本组对照未显示其为主要解释，未证实具体来源（评审 r3 措辞，原「否定为主因」过强）**：每 30s 强制 GC 的 RSS 斜率（+4.25MiB/min）不低于基线（+3.13），且 gc30s 档 heapTotal 末段已走平（−0.11MiB/min）而 RSS 末段仍 +5.44MiB/min，heapUsed/external/arrayBuffers 全部亚 MB 斜率。强制 GC 无改善、反有开销。限定（评审 r3）：GC 对照与 heapTotal 只覆盖 V8 记账内对象，**不能直接测量 V8 实际驻留页**——GC 释放后页滞留分配器不还 OS 的情形下 RSS 不降，故本组 GC 对照未降低 RSS 增长，不能据此确定来源或份额。
2. **每会话残留（session.end 路径）→ 本组对照未显示其为主要解释，未证实具体来源（评审 r3 措辞，原「否定」过强）**：不做 session.end 的档 RSS +8.32MiB/min、heapUsed +1.59MiB/min，远高于基线——对照方向相反：会话终止+重建与更低总增长并存（终止即关 durable 连接、摘表、checkpoint TRUNCATE WAL），不终止才持续累积（长活会话的 transcript/快照随历史增长）。但关闭某项行为后总增长未下降，不能排除该路径同时存在较小贡献；no-end 更快也不能证明 end 路径没有残留。基线 heapUsed 去预热斜率仅 +0.07MiB/min（≈0，与 W18 同），30m 档 +0.06MiB/min。
3. **WS 连接 churn（游标重连）→ 本组对照未显示其为主要解释，未证实具体来源（评审 r3 措辞，原「否定」过强）**：no-reconnect 档 +4.01MiB/min ≈ 基线量级；禁用重连后总增长未下降，不能排除重连路径的较小贡献。
4. **sqlite → WAL 文件有界；「sqlite 非增长来源」为未证实假设**：pi-durable `openNodeSqliteStorage` 仅暴露 `walAutoCheckpointPages`/`busyTimeoutMs`，**无 sqlite cache 配置项**（「缩小 cache」档不可行，如实记录）；改测 WAL 有界性：`wal_autocheckpoint` 默认 1000 页（≈4MB/连接），实测 8 会话下 WAL 在 0–13.8MB 振荡（no-end 档 ≤33.8MB），session.end 时 checkpoint(TRUNCATE) 收敛，30m 档 WAL 去预热斜率 −9KB/min（≈0）。边界（评审 r2）：WAL **文件**大小有界不能排除 sqlite 原生页缓存等进程内原生内存的贡献，不能据此把 sqlite 从 RSS 来源中排除。
5. **V8 堆预留（heapTotal）→ 未证实假设**：基线 heapTotal 去预热 +1.77MiB/min ≈ RSS 斜率的 57%，30m 档 heapTotal 平台 ~174MB 后不再增长（末段 −0.23MiB/min），对应 RSS 进入平台——这是**相关观察**；heapTotal/RSS 斜率比不能直接充当 RSS 来源份额（heapTotal 含预留非驻留、两者也非简单加和），「堆预留 ≈57% 份额」降级为未证实假设（评审 r2）。
6. **原生分配器滞留（V8 记账之外）→ 未证实假设**：归档目录未保存 vmmap 原始输出（五档目录只有 report.json/summary.md 共 10 文件，无采样命令、准确时间与 PID），下列数值**不可复核**（评审 r2；不伪造补档）：vmmap 对 30m 长跑子进程两时点采样（启动后 ~5min vs ~25min）Physical footprint 218.1MB → 237.5MB（峰值 245.9）；V8（App-Specific Tag 16）resident 160.5 → 185.0MB；Malloc Small 区 43.9 → 53.2MB resident（dirty 38.9 → 44.5MB）+ Malloc Small (empty) 5.4 → 8.7MB。即使 resident 增长属实，两时点快照也无法区分「仍存活的原生分配」与「释放后分配器滞留」，更不能证明增速放缓——「malloc 滞留为主要构成之二」降级为未证实假设，不复作为 gc30s 档观察的互证。gc30s 档「heapTotal 走平、RSS 仍涨」本身是归档可复核的对照观察，本组 GC 对照未降低 RSS 增长，不能据此确定来源或份额（评审 r4 措辞）。

## 5. 结论（如实；评审 r2 收敛口径）

- **实测事实（归档可复核）**：split-process 30min 长跑 RSS 去预热斜率 +2.16MiB/min，**末 10min +0.24MiB/min、末 5min +0.15MiB/min**，15–30min 窗 +0.42MiB/min——30min 末段明确减速、呈平台趋势（W18 同进程形态末 5min 0.23MiB/min 与此一致：split 基线 140→308MB vs W18 186→311MB 轨迹几乎重合）。基线档 heapUsed/external/arrayBuffers 去预热斜率均 ≈0（+0.06~0.07MiB/min），fd ≈0，WAL 文件有界振荡。**减速是实测；平台趋势不是渐近证明。**
- **泄漏未证实，也不能排除**：30min 不足以证明完全渐近，24h 级趋势须生产/准生产长跑验证（external_blocked 不变）。
- **未发现可确定修复的缺陷**：无未释放监听器/无界内部表/无界 ring 的证据，本包无「小而确定」修复项。两点**设计上的持续增长须如实写明**（评审 r2，不得以「全部可观测面有界」概括）：①no-end 档 heapUsed 去预热 +1.59MiB/min 持续增长——不终止会话时 transcript/快照随历史增长，属未终止路径的设计行为（也是该档 RSS 更高的直接来源之一）；②Gateway `#terminating` 终止闸按设计保留到进程结束（W16-r2，双保险拒绝已终止会话重接入），每终止一会话增一条小字符串，30m 974 次终止的量级与基线 heapUsed ≈0 一致，但它在进程生命周期内只增不减。
- **未证实假设（不作为结论引用）**：①「RSS 增长 ≈57% 来自 V8 堆预留」；②「原生分配器滞留（malloc 区）为主要构成之二」（vmmap 两时点快照不可复核，详见 §4.6）；③「sqlite 已从来源中排除」（WAL 文件有界 ≠ 页缓存无贡献）——三者均由 §4 对照观察提出，归档证据不支持其原表述的确定性（评审 r2 降级）。
- **阈值处置**：不放宽默认阈值（维持 owner 判定权）。事实依据供决策：默认 1MiB/min 对「mock 文本回显、N=8、~4.3 prom/s」负载形态的网关进程，在 15–30min 窗口会把爬坡期高位水位效应判为 FAIL；同配置下末半窗斜率 ≈0.2–0.4MiB/min。若 owner 接受该负载形态，可评估改用「末半窗斜率」判据或调 `--rss-slope-max`；本包不改默认值。

## 6. 测试守卫与负面验证

- `tests/soak-smoke.test.ts` 新增第 3 例（有界 ~13s，纳入 npm test）：`--split-process --gc-every-ms 3000` CLI 全链路——断言 report.config.splitProcess/gcEveryMs/gatewayPid=子进程 pid、全部采样的 RSS/heap 三字段/WAL/sessionCount 非 null、declaration 标注 split 口径、判定 PASS；收束后网关栈子进程、子进程 mock、端口、runRoot 无遗留（finally 链兜底，r3 同款）。
- `tests/soak-negative.test.ts` parse 用例扩展：`--split-process`/`--gc-every-ms`/`--end-every 0`/`--reconnect-every 0` 解析与默认值、gc 下限拒绝；soak-report 纯函数层扩展字段直测（W18 用例全保留通过）。
- **负面验证（手工改坏→红→手工改回，未用 git）**：把 teardown 中子进程优雅收束分支改为恒真 + `stopChildBounded` 改为直接 return（父进程对子进程的收束整体失效）→ split 冒烟红（子进程收束断言失败）；手工改回后该冒烟全绿 + typecheck 0 错。
- 验收：`npx tsc --noEmit` 0 错；soak 三测试文件单跑（timeout 300 + --test-timeout=60000）0 fail；**有界全量 `npm run test:bounded` 1178 pass / 0 fail**（natural_exit）。环境事实如实记录：期间一次普通 `npm test` 曾在 enterprise-s1.test.ts 挂起（该文件 32 例全走 DockerBackend 且无 docker 缺失守卫；当时 OrbStack 未运行，node --test 默认无逐测试超时，父进程 idle 挂死并遗留自身 mock 子进程，已确认收束）；启动 OrbStack（docker 29.8.2、perimeter-sandbox:test 在）后有界全量通过。此为环境+无界跑法问题，与 soak 工具链无耦合（enterprise-s1 不 import soak 任何模块）。
- 历史 mock PID 基线：开工时 `ps` 全量核对 **0 个** mock-model.mjs 进程（W18 记录的 28 个已在此前被 owner 侧清理）；W19 全程未新增孤儿（收尾确认退出），结束后集合仍为空。

### 6.1 r2 修复轮（闭合 codex-gateway-rss-investigation-round-1：P1×2、P2×3）

1. **P1 强杀遗留 mock（已修）**：父进程持有 `gatewayChildMockPid`，收束走进程组 TERM→KILL（覆盖 ready 前窗口），`stopChildBounded`/`forceCloseComponents` 逐 pid 确认 gateway 与 mock 退出、未退出计清理失败；父进程 `process.on("exit")` 兜底改组 SIGKILL。负控入测（soak-negative）：运行期冻结（ready 后 SIGSTOP → 优雅路径超时 → 组强杀 → 断言 FAIL、有界返回、mock 已退、runRoot 删除、端口释放、冻结后采样 null）与启动中断（ready 前冻结 → 启动等待耗尽 → 组收束收走已 spawn 的 mock → mock/runRoot 无遗留）。负面验证：把全部组信号降级为单进程 kill（评审发现的原始缺陷形态）→ 冻结负控红且真实遗留一个 PPID=1 孤儿（复现评审 43276 场景；已手工清理该孤儿）→ 手工改回（cmp 逐字节一致，未用 git）。
2. **P1 异常退出仍 PASS（已修）**：spawn 后注册整个生命周期的 exit 观测——非零退出（含启动失败/子进程内收束失败）恒计入 `gatewayChildExit`（errorsTotal 恒定 FAIL），非收尾期被信号终止同计；子进程 teardown 失败逐项收集并**非零退出**上报，不再静默 exit 0。负控入测：`--import data:` 注入子进程 1.2s 后 exit(23)（不改文件）→ 断言 FAIL、gatewayChildExit 锁定 errors、退出后采样 null、mock/runRoot/端口无遗留。负面验证：exit 观测改为空操作 → 该负控红 → 手工改回（cmp 一致）。
3. **P2 陈旧采样（已修）**：见 §2 末条 ③④。负面验证：停更检查改为空操作 → 冻结负控的「冻结后采样必须 null」断言红 → 手工改回（cmp 一致）。
4. **P2 结论收敛**：§3 逐档失败判据列全（no-end 另有 heapSlope、no-reconnect 另有 reconnectOperableP95Ms 无样本）；§4.4/4.5/4.6 与 §5 把 malloc 滞留、SQLite 排除、57% 份额降级为未证实假设，vmmap 数值标注不可复核（原始输出未归档、不伪造补档）；no-end heapUsed 增长与 `#terminating` 设计上增长如实写明，删除「全部可观测面有界/互证无害」式概括。production-readiness 第 10 项、handoff §8、progress、local-soak-harness §6.1 摘要同步收敛。既有五档证据目录（20261110-w19-split-*）**未改、未重跑**。
5. **r2 验收**：typecheck 0 错；改动测试单跑（timeout 300 + --test-timeout=60000）0 fail（soak-negative 11/11、soak-smoke 12/12、soak-report 合并跑）；npm run test:bounded 有界全量 0 fail；未改 `src/`、`web/`、依赖与镜像（soak 脚本不在 control-plane COPY 具名清单），不重建不重扫（§7 口径不变）；负控与改坏实验产生的孤儿/mock 全部确认收束，tmp 下无 perimeter-soak-*/soak-smoke-*/soak-probe-* 遗留，历史 mock PID 集合仍为空。

### 6.2 r3 修复轮（闭合 codex-gateway-rss-investigation-round-2：P1×1、P2×1）

1. **P1 ready 前 leader 已死收尾跳过存活 mock（已修）**：`stopChildBounded`/`forceCloseComponents` 改按进程组存在性收尾——`kill -pgid 0` 探测组仍在即整组 KILL + `waitGroupGone` 消失确认，不以 leader 存活或已知 mock pid 为前提（覆盖 ready 前 leader 已退/已死、`gatewayChildMockPid=null` 而 mock 仍属本组的窗口）；正确清退（组消失确认）后置 `gatewayGroupSettled` 解除父进程 `exit` 兜底中的旧组身份（防 pid 复用误杀）。启动中断负控重做（评审发现旧用例冻结实际发生在 ready 之后：`onGatewayChild` 在 ready 成功后才回调，且旧断言允许 FAIL 不要求启动拒绝）——改经 `wrapGatewayChildCommand` 的 `--import data:` 内存注入拦截子进程 `console.log` 的 ready 行（真实阻止 ready 交付、写探针文件留证后按 sig 处置 leader），分别覆盖 leader 冻结（SIGSTOP，实测 5.0s）与 leader 已 SIGKILL（实测 453ms）两条路径，均断言 runSoak 以启动拒绝返回且返回前 mock（按拦截 ready 行中的 mockPid）/网关端口/runRoot 全释放。负面验证：`killProcessGroup` 组信号降级单进程 kill → 两条新负控红（SIGKILL 路径复现评审 mock 孤儿场景，孤儿已按确切身份收束）→ 手工改回（cmp 逐字节一致，未用 git）。
2. **P2 措辞收敛**：§4.1/4.2/4.3「否定为主因/否定/不是来源」改「本组对照未显示其为主要解释，未证实具体来源」，保留实际斜率；写明 GC 对照与 heapTotal 不能直接测量 V8 实际驻留页；关闭某项行为后总增长未下降不能排除该路径较小贡献、no-end 更快不能证明 end 路径无残留。§2 r2 修复轮 ① 同步为组存在性口径。progress W19 摘要同步（session.end/WS churn 两处 + r3 记录）。既有五档证据目录与判定口径未动。
3. **r3 验收**：typecheck 0 错；改动测试单跑（timeout 300 + --test-timeout=60000）0 fail（soak-negative 12/12、soak-smoke 3/3、soak-report 9/9）；npm run test:bounded 有界全量 0 fail；未改 src/、web/、依赖与镜像（§7 口径不变）；无遗留进程/目录/端口。

### 6.3 r4 修复轮（闭合 codex-gateway-rss-investigation-round-3：P1×1、P2×1）

1. **P1 win32 退化路径不终止 gateway（已修，KISS：平台前置拒绝）**：评审独立复现确认 win32 上 `killProcessGroup` 恒 false 且优雅/强制/兕底三处收尾均无单进程兑底，runSoak 返回后 gateway 子进程与端口仍存活。修复采用最小方案：`--split-process` 依赖 POSIX 进程组（detached 组 leader + kill -pgid 收束整棵树），改为**仅支持 POSIX**——win32 在 `runSoak` 入口、创建任何资源（runRoot/端口/子进程）之前明确拒绝（CLI 经 main 拒绝路径非零退出）；删除 `stopChildBounded` 的「win32 组探测不可用退回已知 mock pid 单进程兑底」分支、`groupAlive`/`killProcessGroup` 的 win32 恒 false 短路与 spawn `detached: process.platform !== "win32"` 条件（改为恒 detached），`pidAlive`/`waitPidGone` 随之无引用一并删除；§2/§6.2 与 progress 中「win32 退回」保证声明同步删除，限制写入 §2。负控入测（soak-negative，共 14 例）：内存改写 `process.platform=win32` → runSoak 拒绝且拒绝先于第一项资源（tmp 下无新 runRoot，端口/子进程必然未创建）；CLI 经 `--import data:` 同样注入 → 非零退出、stderr 写明 POSIX 限制、无目录遗留。负面验证：guard 条件改坏（恒不命中）→ 两条负控红（改坏态下 runSoak 真实运行完整生命周期，runSoak 用例实测 4.5s 才在断言处失败）→ 手工改回（cmp 逐字节一致，未用 git）。
2. **P2 措辞**：报告 GC declaration 改「GC 对照的斜率差仅为观察，不能据此量化来源份额」（原文「对照 RSS 斜率差即 V8 堆未释放贡献的份额」与本轮「GC/heapTotal 不能直接测 V8 驻留页」限定矛盾）；§4.1 删除「RSS 增长大头不在 V8 记账内的任何驻留对象」式确定说法（保留可复算斜率与测量边界），§4.6 弱结论对齐 §4.1 措辞；local-soak-harness §6.1 W18 摘要标题改「W19 补充调查」。旧归档（20261110-*）未改。
3. **r4 验收**：typecheck 0 错；改动测试单跑（timeout 300 + --test-timeout=60000）0 fail；npm run test:bounded 有界全量 0 fail；未改 src/、web/、依赖与镜像（§7 口径不变）；无遗留进程/目录/端口。

## 7. 镜像 COPY 口径

本包改动：`scripts/soak.ts`、`scripts/soak-gateway-child.ts`（新增）、`scripts/soak-report.ts`、`tests/soak-smoke.test.ts`、`tests/soak-negative.test.ts`、`tests/soak-report.test.ts`、`docs/**`。未改依赖/锁文件/`src/`/`web/` 运行内容，soak 脚本本体不在 control-plane 镜像 COPY 具名清单内——**未重建镜像、未重扫**；沿用 W18 §10 口径：若以后重建，manifest 字节与镜像身份变化须重扫绑定新身份。

## 8. 局限（不能外推）

- mock 通道、本机单实例、15–30min 窗口：负载形态与时长绑定本实验；「平台趋势」非渐近证明；无 native 级 profiling（vmmap 分区采样为两级快照非连续曲线）、无事件循环利用率数据；真实模型通道、真实 prompt 载荷、生产拓扑（网关独占+远程客户端）下的 RSS 行为未测；
- 分解实验每档 15min，各档差异（如 gc30s 的 heapUsed 斜率升高）可能含运行间方差，结论取「方向一致的多档互证」而非单档数值；
- 强制 GC 对照只覆盖 `--gc-every-ms 30000` 一个节奏；WAL 有界性依赖默认 autocheckpoint 配置，改配置的行为未测。
