# W23：audit-group-commit（审计批量落盘 / group commit）

> 日期：2026-11-13。基点：main @ b11e7c4（W22）。动机：W21（scaling-bottleneck）把「网关事件循环被审计同步 fdatasync 阻塞」列为首个限制组件**候选**（N=64 profile 中 fdatasync 占非空闲份额 31.8%，祖先栈 100% 归属审计模块；mock soak 实测 ≈87 条/s，远超 src/audit/log.ts 旧注释「每秒个位数低频事件」的设计假设）。owner 决定实施审计批量落盘（group commit），接受有界的崩溃丢失窗口。本包交付：关键事件清单、group commit 机制、配置项、守卫测试与四档复测；**production 默认按测量取 `PERIMETER_AUDIT_SYNC_WINDOW_MS=0`（维持逐条同步，不启用攒批）**，依据见 §5/§6。
> r2（同日，闭合 [codex round-1 评审](../reviews/codex-audit-group-commit-round-1.md) P2×3）：编程式配置与 env 统一校验前置到取锁/openSync 之前（P2-1）；close/beforeExit 的 fsync 失败显式上报、close 经返回值区分失败（P2-2）；W22 供应链证据恢复原目录、W23 扫描移入独立目录（P2-3）；本文 §4/§5 性能结论按「单次观察值」口径修订，关键事件占比以实测计数替换无来源说法。

## 1. 关键事件清单（「审计落盘后才执行动作」的调用点核对）

逐一核对全部 42 处 `append` 调用点（gateway/session、gateway/server、modelgw/server、gitproxy/server、runtime/harness-host、runtime/perimeter-extension、gateway/push-approvals）后的分类。**关键事件**在 `append` 返回前已 fdatasync，失败照旧抛出且 seq 不推进——与逐条同步时代逐语义一致，不放宽 fail-closed；**普通事件** write 同步进文件，fdatasync 按 `AUDIT_CRITICAL_KINDS` 之外的类别攒批。

| 类别 | kind | 依据（调用点） |
|---|---|---|
| 关键 | `policy.verdict`、`tool.call` | perimeter-extension beforeTool：先审计再放行/拒绝工具执行（denyBlock/allow 路径）；异常 block 即 fail-closed。`tool.call` 同时是「100% 工具调用有记录」承诺与崩溃恢复 outcome_unknown 标记（session.ts #start 回放）的事实来源 |
| 关键 | `approval.request`、`approval.decision` | 审批先留痕再等待（approvals.request）；allow **先审计成功再落状态**（approvals.ts / push-approvals.ts 铁律：审计失败 → invalidated，绝不留可用 allow） |
| 关键 | `prompt` | harness-host.submit：先审计再 `root.submit`（审计失败 → prompt 不提交） |
| 关键 | `session.start`、`session.end`、`session.create` | 会话生命周期门：审计失败 → 会话启动失败（#start catch → cleanup）/ stop 报错 / 创建受理留痕；低频 |
| 关键 | `repo.clone` | clone 结果审计失败 → 会话启动失败（fail-closed，W13-r2/W16 口径） |
| 关键 | `git.push` | gitproxy 放行/执行留痕（受保护路径放行审计在转发前；普通 push 审计失败维持既有拒绝/异常方向）；每 push 一条，低频 |
| 普通 | `tool.result` | 动作后的结果记录；崩溃窗口丢失由「tool.call 有 + result 无 → outcome_unknown」覆盖 |
| 普通 | `usage` | modelgw 每模型调用计量（soak 中 ≈13–32 条/s）；持久预算以 sqlite 账本为准，审计条目是 SIEM/对账证据 |
| 普通 | `error` | 诊断/固定类别留痕；调用点绝大多数已 try/catch 不阻塞动作 |

清单以常量 `AUDIT_CRITICAL_KINDS` 固化在 src/audit/log.ts，并有测试钉住恰好十类（防误重分类）。

## 2. group commit 语义（src/audit/log.ts）

- **write 不变**：每条仍 `appendFileSync(fd, line)` 同步写进文件——条目顺序、seq、prevHash/hash 哈希链与逐条同步时代完全一致（测试钉住混批后 `verify()` 全链通过）。
- **fdatasync 合并**：普通事件 write 后不立即 fdatasync，由窗口定时器（默认触发源）或条数阈值（`syncMaxEntries`，自上次同步起计）合并刷盘；定时器 `unref`，不阻止进程退出。
- **关键事件**：`appendFileSync` 后立即 `#flushSync(true)`（fdatasync，顺带把之前积压一起刷），失败照旧抛出、seq 不推进、`healthy` 粘滞置假——调用方的 fail-closed 门（checkWritable/healthy/auditHealthy）行为不变。
- **优雅退出**：`close()` flush+fdatasync+fsync 后才关闭 fd 释放内核锁；group commit 模式（窗口 >0）另注册 `process.once("beforeExit")` 兜底 flush+fsync（close 时移除，监听器不泄漏）——进程正常退出不丢窗口内普通事件。
- **失败语义（不放宽 fail-closed）**：
  - write 失败：与现状一致——`healthy=false` 粘滞 + 抛出。
  - 关键事件/`checkWritable`（同步探针走同一 `#flushSync(true)` 缝）fdatasync 失败：与现状一致——`healthy=false` 粘滞 + 抛出（seq 不推进）。
  - 普通事件攒批路径 fdatasync 失败（定时器/阈值触发）：`healthy=false` 粘滞（所有 fail-closed 门照旧关红：readyz/healthz 503、拒绝新任务、审批后执行拒绝）+ `console.error` 上报；条目已在文件里故 seq 正常推进；下次同步尝试再上报一次（不静默吞掉）。定时器回调绝不抛出（未捕获异常不进进程；r2 补 timer flush 失败分支守卫）。
  - **r2（P2-2）close/退出路径的 fsync 失败**：不再静默——`close()` 的 fdatasync/fsync 失败置粘滞不健康 + `console.error`，并经返回值 `AuditCloseResult`（`flushed=false` 或 `syncError`）向调用方区分于正常关闭（不读取返回值则调用形态与 void 兼容）；清理（移除监听器/关 fd/释放锁）无论同步成败都执行。`beforeExit` 退出路径 fsync 失败同样置不健康 + `console.error`（不静默、不阻塞退出）。
- **崩溃丢失窗口上界**：窗口=0 时无（逐条同步）；窗口=N ms 时，进程被 SIGKILL/内核 panic 最多丢失窗口内的**普通事件**（条数上界=`syncMaxEntries`，`0`=不按条数限制、仅按时间窗）；关键事件不丢（逐条同步）；优雅退出（close/beforeExit）不丢。**前提：同步成功且事件循环能及时调度**——setTimeout 非硬实时期限，同步 I/O 失败期间不保证 N ms 内落盘（该情形由上行失败语义覆盖，不静默）。

## 3. 配置

| 环境变量 | 缺省 | 含义 |
|---|---|---|
| `PERIMETER_AUDIT_SYNC_WINDOW_MS` | **0** | fdatasync 合并窗口 ms；`0`=每条同步（W23 前行为）；非负安全整数且 ≤2^31-1（setTimeout 表达上限，超界会被 Node 静默钟到 1ms 故显式拒绝） |
| `PERIMETER_AUDIT_SYNC_MAX_ENTRIES` | 64 | 攒批条数阈值；`0`=不按条数触发；非负安全整数（上界 MAX_SAFE_INTEGER） |

两类取值 env 与编程式覆盖走**同一校验**，且在取锁/openSync **之前**完成（r2，P2-1）：NaN/负数/Infinity/小数/超上界一律 fail-fast（固定类别，启动即拒），解析失败不遗留锁文件/fd。`AuditLog.open(path, sync?)` 另提供编程式覆盖与测试注入缝（`fdatasyncImpl`/`fsyncImpl`），缺省读 env。

## 4. 复测（mock 通道、split-process、`--perf`、caffeinate -s、本机 darwin-arm64 12 核 96GB、Node v24.21.0）

（过程如实记录：调研阶段误以 `node scripts/soak.ts --help` 触发一次默认 2 会话 600s soak——soak 无 --help 参数，按缺省参数实跑并正常收尾、无证据归档不入结论，已删除其自动写入的 evidence 空目录。）

证据：`docs/soak/evidence/20261113-w23-split-n{32,64,96,128}/`（**当时默认=50ms/64 候选参数下采集**）；同日归因对照 `docs/soak/evidence/20261113-w23r0-sync0-n{32,128}/`（同代码 `PERIMETER_AUDIT_SYNC_WINDOW_MS=0`，与 W21 r2 逐条同步行为一致）。全部 run 0 rejection/exception/命令错误/审计 error/清理失败/硬上限；判定 FAIL 项均为既有 3min 短跑资源斜率口径（与 W21 同），非本包改动引入。

与 W21 r2 基线（20261112）对比：

| N | 吞吐 prom/s W21→W23(50ms) | Δ | ttft p95 W21→W23 | 完成 p50 W21→W23 | 网关 ELU 占比 W21→W23 | timedAuditLog busy W21→W23 |
|---|---|---|---|---|---|---|
| 32 | 15.56→13.60 | **-12.6%** | 207→497ms | 179→459ms | 53.4%→38.6% | 30.8%→20.1% |
| 64 | 23.51→22.58 | -4.0% | 565→938ms | 799→929ms | 73.6%→60.0% | 45.3%→32.6% |
| 96 | 28.94→27.82 | -3.9% | 927→1420ms | 1302→1316ms | 88.9%→71.6% | 56.0%→40.5% |
| 128 | 29.40→32.14 | **+9.3%** | 1504→1635ms | 1752→1939ms | 91.5%→81.5% | 56.9%→46.0% |

同日对照（减少跨日差异；W21 历史基线与今日 sync0 亦有偏差，如 N=128 sync0 今日 31.43 vs W21 29.40，且 W21 N=128 当时有 5 条 session.ready 超时而今日 0）：

| N | 吞吐 prom/s sync0→gc(50ms) | Δ（同日） | 错误 |
|---|---|---|---|
| 32 | 15.40→13.60 | **-11.7%** | 均 0 |
| 128 | 31.43→32.14 | **+2.3%** | 均 0 |

**单次观察值口径（r2 修订，如实声明）**：上表所有 Δ（含 +2.3%/-11.7% 等）均为**本次单次观察值**——每配置仅 1 run、无重复与置信区间，且 N=64/96 无同日 sync0 对照；只能作为方向参考，**不能作为已证实的因果收益**（性能机制归因见 §5，待验证）。

**测量口径警告（如实声明）**：`--perf` 的 timedAuditLog 只包装 `append` 调用——gc 模式下 timer flush 的 fdatasync 与 checkWritable **均不在 busy 计时内**，故 busy/「网关审计 append p95」的下降（modelgw append p95 8.5ms→0.06–3.2ms）主要是**计时口径转移**而非等额的真实阻塞减少；跨同步模式比较 busy 不构成「阻塞减少」的证据。跨模式结论以同日吞吐/延迟对照与 ELU 为准（ELU 为事件循环整窗计量，不受该口径影响）。

微基准（独立验证，未归档脚本，数字入档）：按 modelgw 到达率 13.6 条/s 注入计数 fdatasync，窗口 50ms 下 500 条产生 **500 次 fdatasync**（到达间隔 73.5ms > 窗口 → 每条独占一窗，攒批完全退化为逐条+定时器开销，busy 7.6% vs 逐条 6.8%）。

## 5. 结论（按 已证实 / 部分证实 / 未证实）

### 已证实（归档可复核）

1. **机制与安全性**：write 顺序与哈希链不变（r2 后 54 例守卫 + 全量回归）；关键事件返回前已同步且失败 fail-closed；close/beforeExit flush+fsync，同步失败显式上报（close 经返回值区分失败，r2）；同步失败粘滞可观测。**行为差异口径（r2 收窄）**：窗口=0 时 append/checkWritable 的写入持久化策略与 W23 前一致（逐条 fdatasync）；新增行为差异仅 close 的 fsync 及其失败上报/返回值——不再称「窗口=0 逐字节复现/零行为变化」。
2. **本机 mock 满载点（N=128）本次单次观察值为正**：同日对照 +2.3%（31.43→32.14 prom/s），对 W21 历史基线 +9.3%（该基线含 5 条 session.ready 超时与环境噪声，折扣采信）——**每配置仅 1 run、无置信区间，不列为已证实收益**；事件循环余量释放（ELU 占比 91.5%→81.5%）是观察到的伴随现象，ELU 下降不能独立证明吞吐提升原因，**机制归因待验证**。
3. **未饱和档（N=32–96）本次单次观察值为负**：吞吐 -3.9%~-12.6%（同日 N=32 单次 -11.7%）、逐 prompt 延迟显著上升。机制（r2 修订为条件句 + 归因待验证）：固定间隔微基准只证明「**当实际相邻普通事件间隔均大于窗口时攒不出批**」（500 条间隔 73.5ms > 50ms 窗 → 500 次 flush）；N=32 档 modelgw **平均**到达间隔 ≈73.5ms 属此形态——但并发 soak 的平均到达间隔不代表实际逐条间隔（突发形态），不能据平均值得出「全档必然无批」；「批量 flush 更长、与逐 prompt 关键事件 fdatasync 串行把多次小暂停换成偶尔长暂停」**无逐窗同步时长/次数原始数据，归因待验证**；soak 驱动为同步往返形态（等 settled 才发下一条），延迟上升即吞吐下降（口径不变）。微基准脚本未归档，数字入档仅供参考。

### 部分证实

4. **「批量落盘能抬升满载吞吐」方向与观察值一致但幅度有限且未经重复验证**：满载本次单次 +2.3%（同日）远低于 W21 busy 份额（56.9%）暗示的想象空间。结构性上限以实测计数为准（r2，替代原「网关侧 88%+ 为关键事件」的无来源说法）：辅助短跑归档 [20261113-w23-kinds](../soak/evidence/20261113-w23-kinds/summary.md)（mock 文本形态，N=128/60s）——**网关条目 4688 条 100% 为关键事件**（prompt/session.*；文本 mock 不触发工具故无 tool.call/policy.verdict/tool.result），可攒批普通事件全部在 modelgw usage（1512 条，全流 24.4%，全流关键占比 75.6%）；与 3min 档方向一致（N=128：网关 16650 / modelgw 5697，网关占合计 74.5%）。**网关内 100% 是本形态观察值，真实工具负载 kind 分布不同，不外推**。关键路径保留逐条同步确实限制本方案收益，但不能用它证明审计本身不是 W21 的瓶颈候选，也不能据微小收益证伪 W21（W23 未移除关键事件的同步工作）。

### 未证实 / 不适用

5. **真实生产通道的收益未证实**：攒批需要普通事件到达率 ≫ 每 20 窗/秒（50ms 窗）；mock 满载 ≈32 条/s 勉强满足，真实模型通道的 usage 到达率受模型延迟支配（单实例 ≈ 并发会话数/平均响应时长），大概率低于该门槛（具体形态须按实际部署测量，不普遍断言）。**因此 production 默认取 `PERIMETER_AUDIT_SYNC_WINDOW_MS=0`（逐条同步，无崩溃丢失窗口）**——由本节单次观察值支持；`>0` 为显式 opt-in（如未来存储 fdatasync 明显更快、或出现高到达率形态），启用前须按部署实测并接受 §2 的丢失窗口上界。

## 6. 测试守卫与负面验证

- `tests/audit-group-commit.test.ts`（r2 后 22 例）：普通事件 write 同步可见且窗口内合并 fdatasync（计数注入缝）、窗口到期合并刷盘、条数阈值提前刷、阈值=0 仅窗口、关键事件返回前已同步（4 类关键 kind 逐一）+ 关键类别清单恰好十类、窗口=0 逐条同步、close 前 flush+fsync 且链可校验可续接、**子进程 timer unref 自然退出 + beforeExit 兜底落盘（同步计数经 exit 处理器上报，防 page cache 假绿）**、close 移除 beforeExit 监听器、关键事件同步失败 fail-closed（抛出/seq 不推进/粘滞不健康/探针失败）、普通事件同步失败不抛但可观测（console.error + 下次同步再上报）、混批顺序与哈希链 verify 通过、env 缺省/覆盖/非法 fail-fast、缺省值守卫。**r2 新增 6 例**：编程式覆盖非法值 fail-fast（负/NaN/Infinity/小数/超上界）且不遗留日志/锁文件、上界边界值（窗口 2^31-1 / 条数 MAX_SAFE_INTEGER）可接受 + env 超界负控（窗口 2^31 拒绝）、close 仅 fsync 失败（返回值区分 + 上报 + 清理照常）、close fdatasync 失败（flushed=false）、beforeExit 仅 fsync 失败（子进程：上报不静默、不阻塞退出）、timer flush 失败分支（不向进程抛未捕获异常、粘滞不健康、实例仍可 close）。
- **负面验证（手工改坏→红→手工改回，未用 git；备份逐字节比对确认恢复）**：
  ①攒批判定改坏（`AUDIT_CRITICAL_KINDS.has(entry.kind)` 条件改恒真——所有事件逐条同步）→「普通事件 write 同步可见」「close 前 flush+fsync」「普通事件同步失败」3 项红；
  ②close 刷盘改坏（close 内 flush+fsync 移除）→「close 前 flush+fsync」红；
  ③beforeExit 兜底改坏（兜底函数改恒返回）→ 首轮**未变红**（page cache 掩盖文件内容断言——暴露守卫弱点，如实记录）；随后加强该测试（子进程注入同步计数、exit 处理器上报、断言 fd/fs 计数 ≥1）→ 变红（`兜底未 flush+fsync（fd=0 fs=0）`）；
  ④r2：配置校验改坏（`assertSyncCount` 改恒放行）→ 4 例配置守卫红（env 非法×2、编程式非法值、env 超界负控）→ 手工改回逐字节一致。四组均手工改回（与改前逐字节一致）后全绿 + typecheck 0 错。
- 验收：`npm run typecheck` exit 0（本地 `node_modules/.bin/tsc`，同 W21 口径）；改动测试单跑（timeout 300 + `--test-timeout=60000`）r2 后 **audit-group-commit 22/22 + audit 27/27 + audit-gate 5/5 = 54/54 全绿**；`npm run test:bounded`：r1 时首跑 exit=1，失败用例不可考（输出未留存，如实记录）——**首跑归因未知，保持未知**（不推断为既有偶发）；复跑两次 **1280 pass / 0 fail**（natural_exit）。**r2 全量验收结果见 §7 末**（若有失败：留存用例名与原始输出并针对性单跑，不再以不可考输出带过）。src/ 改动 → 一次性重建控制面镜像 → container-smoke + image-supply-chain 门禁 PASS，产物入独立目录并绑定最终 ImageID（见 §7）。

## 7. 镜像与门禁

- **r2 最终镜像**（r2 修复 src/audit/log.ts 后一次性重建，src 在 COPY 范围）：`docker build -f deploy/control-plane.Dockerfile -t perimeter-control-plane:smoke .` → **ImageID `sha256:3a6c89522e8cb5926b2974be0fc81cc0adf406d75489208b00286970f19aa192`**（digest=local-build，push 后按 deployment.md §2 记 registry digest）→ `scripts/container-smoke.sh` **SMOKE-PASS** exit 0 → `scripts/image-supply-chain.sh` 门禁 **PASS（失败数 0，豁免命中 4**，与 W21/W22 同批）**。
- **产物归档（r2，P2-3）**：W23 全套扫描产物入独立目录 **`docs/supply-chain/2026-11-13-w23/`**，run-metadata `imageIdentities.control-plane` 绑定上述最终 ImageID，`gateCommand` 路径指向 -w23 目录并已在该路径只读复跑门禁（exit 0，失败 0 豁免 4）。**W22 同日目录 `docs/supply-chain/2026-11-13/` 已恢复为 W22 原始扫描记录**（逐文件 `git show HEAD:<path> >` 恢复，绑定 W22 ImageID `sha256:8ce8c9b2…`，见 protected-push-approval.md §5.4；其 summary.md 加「后继证据」链接指向 -w23 目录）——同日目录不再覆盖取代，历史绑定可沿文档链接读到与之一致的扫描记录。
- 如实记录：r1 首轮扫描（ImageID `sha256:4af12cf5…`）曾误写入 2026-11-13/ 目录后被移出，**未入库、已被 r2 重建镜像的扫描取代**——以 -w23 目录（绑定最终 ImageID）为准；sandbox 镜像未重建（源码未改），仍与 2026-11-12 同 ID `sha256:3970b179…`。
- 部署清单零改动（配置经 env，缺省 0 维持现行为；未跑集群演练，如实记录）。
- **r2 全量验收**：typecheck exit 0；改动测试单跑 54/54（见 §6）；`npm run test:bounded` **1286 pass / 0 fail，settlement=natural_exit，exit 0**（单跑，r2 新增 6 例后总数 1280→1286；原始输出留存 /tmp/w23r2-acceptance/bounded-r2.log，无失败用例需留存）。

## 8. 残余与后续

- 攒批若要产生真实收益需满足：普通事件到达率 ≫ 20/窗（50ms）或改用大窗口（丢失窗口按比例扩大）；pi-durable sqlite 写路径（W21 次要贡献者）不在本包范围。
- `--perf` 的 timedAuditLog 不覆盖 timer flush 耗时——若未来默认启用攒批，需先补计时缝（否则 busy 归因失真）；本包默认 0，口径缺口不阻塞现有判定。
- 测试执行器（bounded-runner）全量回归与镜像门禁结果见提交信息与 docs/supply-chain/2026-11-13-w23/（r2 独立目录，绑定最终 ImageID）。
