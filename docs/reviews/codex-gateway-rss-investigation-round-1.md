VERDICT: changes_requested

# W19 gateway-rss-investigation 第一轮评审

基点：main @ 53e6ecc 的未提交工作区。只读评审，唯一持久写入为本报告；未改源码、测试、既有证据及根目录架构文档，未提交或 push。未跑全量长测或长 soak。

## 阻断问题

1. **P1 — 强杀网关子进程会遗留它拥有的 mock。** 文件：`scripts/soak.ts:663`、`:644`，关联 `scripts/soak-gateway-child.ts:101`。父进程仅 kill/确认 gatewayChild，ready.mockPid 只存为局部日志变量；子进程被 SIGKILL 时不会执行其 exit 回调，无法替父进程清理 mock。注释声称“整棵树另有兜底”与实现不符，也没有对 mock 存活作失败检查。独立短负控：planned=1s、grace=5s，在 onPorts 后 SIGSTOP 网关子进程，真实触发超时强杀；6021ms 返回，网关 43275 已退、runRoot 已删，但 mock 43276 **仍活着**。这违反 W18 的退出前无自有 mock 遗留保证；现有 split 冒烟仅覆盖正常关闭。建议父进程持有并有界收束整棵自有进程树（覆盖 ready 前的启动失败窗口），TERM→KILL 后确认全部退出；补 split 模式冻结/挂起清理与启动中断负控，断言退出、目录和端口释放。本轮只清理了自己产生的 43276，没有触碰历史进程。

2. **P1 — 子进程异常退出仍可生成 PASS。** 文件：`scripts/soak.ts:717`、`:644`。waitForExit 只确认退出事件，不检查子进程退出码；已经退出的 child 也直接被跳过。子进程的异常/收束失败没有反馈到父进程 counters，父进程注册的 rejection/exception 监听器只监控驱动。独立负控用内存中的 spawn 包装器为 child 加临时 `--import data:`，仅注入 SIGTERM 时 `process.exit(23)`，不修改文件；planned=1s，8/8 prompt 完成，关闭重连延迟判据以排除无重连样本干扰。实测 child 43834 exitCode=23，而报告 **PASS、cleanupFailures=0、unhandledRejection=0、uncaughtException=0**。建议记录整个生命周期的非预期退出及非零退出码，汇入恒定失败判据；子进程内异常与收束失败也须可靠上报/非零退出，不能用驱动的零计数冒称网关健康。补异常退出和收束失败负控。

3. **P2 — 陈旧采样被当作新样本，冻结/退出未返回 null。** 文件：`scripts/soak.ts:847`、`:868`，关联 `scripts/soak.ts:482`。lastJsonLine 永远读取末行，但 takeSample 不检查 child 是否存活、行是否更新，也丢弃 childLine.tMs，换成父进程当前时间。同一次 SIGSTOP 负控中，内存采样停更后仍反复得到 RSS=142.7MiB、heapUsed=34.6MiB 的有效数值，报告整窗 RSS 斜率为 0，而非采样缺失。长跑中若采样失效，会人为拉平趋势，削弱 null 不冒充数值的保证。建议保留可核对的子进程采样时间/序号，检查退出状态和合理的新鲜度，过期置 null，避免把同一观测无限复制成新点；补停更/子进程退出负控。正常双定时器的一周期偏移可以明确允许。

## 证据与结论问题

4. **P2 — 归因结论超出归档支持范围。** 文件：`docs/implementation/gateway-rss-investigation.md:41`、`:43`、`:47`，并传播到 `docs/operations/production-readiness.md:22`、handoff 与 progress。五档目录只有 report.json/summary.md 共 10 文件，未归档 vmmap 原始输出、采样命令、准确时间和 PID，不能复核文中两份快照。即使 malloc resident 增长属实，也不能仅凭两点区分“仍存活的原生分配”与“释放后分配器滞留”，更不能证明增速放缓；WAL 文件大小有界不能排除 SQLite 原生页缓存贡献。heapTotal/RSS 斜率比约 57% 可作为相关指标，不能直接充当 RSS 来源份额。no-end 的 heapUsed +1.59MiB/min 和设计上持续增长的 #terminating，也不支持概括“全部可观测面有界”或“互证无害”。建议保留“30min baseline 末段减速、未发现可确定修复的缺陷、泄漏仍未证实”，将 malloc 滞留/SQLite 排除/57% 来源份额降为未证实假设；若保留实测 vmmap 数值，应补已有原始证据及身份、口径。同步收敛所有摘要，不能仅在末尾用“不排除泄漏”抵消前文确定性归因。

5. **P2（文档事实错误）— 并非每档只有 RSS 判据失败。** 文件：`docs/implementation/gateway-rss-investigation.md:22`。no-end 还失败 heapSlopeBytesPerMin（1669214.84 > 1048576 bytes/min）；no-reconnect 还失败 reconnectOperableP95Ms（无样本，默认阈值仍开）。JSON 和 summary 实际均如实记录了这两项，错误在实现记录的概括。建议列全每档失败项，解释禁用重连时仍保留延迟判据造成不可判；不要修改旧证据伪装通过，也不要放宽默认阈值。后续专用实验可显式关闭不适用判据并记录配置。

## 已核实事项

- `timeout 600 npm run typecheck`：退出 0。
- `timeout 600 node --test --test-timeout=60000 tests/soak-report.test.ts tests/soak-negative.test.ts tests/soak-smoke.test.ts`：**20 pass / 0 fail / 0 skip**，墙钟 55937ms。现有测试通过不足以覆盖上述 split 异常路径。
- evaluateSoak、默认阈值、60s 预热窗和 2min 趋势门槛未修改。sampleSlopePerMin 跳过 null、有效点不足返回 null，长跑判据会失败，计算层语义正确；问题 3 在生产采样端。
- split 正常路径的 memoryUsage 来自网关子进程，fd 探针也使用其 PID；未把驱动 RSS 混入。GC 在 split 子进程通过显式 --expose-gc 启动；0 禁用 end/reconnect 的循环条件正确。mock 仍是另一个进程，其 RSS 不计入被采样 PID。
- 五档报告全部以当前纯函数复算去预热 RSS/heap/fd 斜率和完整 verdict，一致；summary 包含当前 renderSummary 生成的完整简表。表格中主要斜率/完成数/重连数/终止数与归档一致。长跑末 10min RSS +0.2358MiB/min 与文中 +0.24 一致，支持减速趋势，不能证明渐近上界。

| 档 | startedAt → endedAt（UTC） | 墙钟 ms | actualDurationMs | 样本数 |
|---|---|---:|---:|---:|
| baseline | 15:17:22.043 → 15:32:23.494 | 901451 | 900227.253 | 180 |
| gc30s | 15:32:54.379 → 15:47:55.847 | 901468 | 900333.094 | 180 |
| no-end | 15:48:37.148 → 16:03:38.003 | 900855 | 900284.673 | 180 |
| no-reconnect | 16:03:49.536 → 16:18:51.275 | 901739 | 900371.827 | 180 |
| n8t30m | 16:27:30.694 → 16:57:31.545 | 1800851 | 1800356.879 | 360 |

日期均为 2026-11-10。四个 15min 档末样本均超过 900000ms，30min 档末样本超过 1800000ms；四档各 180 点、长跑 360 点，与 5s 采样周期一致，无 RSS null。归档时间线从第一档启动到最后一档结束跨 **100min 9.502s**，并非 14min；没有“从报告内发现实验缩水”的证据。上述属于归档内部一致性核对，不是对真实执行时间的独立认证；只有报告时间戳和样本不能证明其生成来源。

- 10 份证据文件未发现明显密钥、私钥或长 Bearer 凭据模式；未发现敏感 prompt 正文。未将本轮短探针归档为长跑证据。
- production-readiness 第 10 项仍为 external_blocked；未变更 src/web、依赖或镜像身份，本轮未重建镜像。
- W18 r4 的 force 窗已改为 min(3000ms, grace)=3s；文档“优雅预算约 3s”指总起点到 softDeadline，实际运行结束后只剩约 2s，建议明确口径（非阻断说明）。

## 本轮负控与收尾

两次独立负控均用 `timeout 600 node --input-type=module`，planned 均 1s，无文件注入、无源码突变。第一遍参数误用 CLI 不接受的 1s，在创建资源前退出；改为解析合法 5s 后仅在内存中覆写 plannedDurationMs=1000 再执行。冻结负控返回后由评审显式清理确切 mock PID，随后确认 43275/43276 均不存在、runRoot 已删、网关 54801 拒绝连接。异常退出负控的 43834/43835 均已退、runRoot 已删。收尾检查 tmpdir 下无 perimeter-soak-* 或 soak-smoke-*；无本轮 node soak/mock 遗留，web/escaped-test-link.txt 不存在。未跑、也不冒称复验实现者记录的全量 1178 项测试。
