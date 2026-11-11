VERDICT: approve

# W19 gateway-rss-investigation 第四轮评审

基点：main @ 53e6ecc 的未提交工作区。只读评审，唯一持久写入为本报告；未修改源码、测试或旧证据，未提交/push。未跑全量长测或长 soak。

## 问题（均非阻断）

1. **P2 — 历史段仍保留已删除的 win32 退化描述。** 文件：`docs/implementation/gateway-rss-investigation.md:19`、`:72`。两处仍写“win32 组探测不可用退回已知 mock pid 单进程兜底”，随后注明 r4 已删除。当前限制及 §6.3 已明确 POSIX-only，因此不构成仍然有效的 win32 保证；但扫读旧修复段容易误解。建议直接删除该旧分支描述，历史细节仅保留在评审报告。源码已无该退化路径。

2. **P2 — GC 观察的解释仍可进一步收敛。** 文件：`docs/implementation/gateway-rss-investigation.md:39`、`:44`。两处已删“大头不在任何驻留对象”，但仍称“只支持记账内驻留对象非主要解释”，同时又明确 GC/heapTotal 不能直接测量 V8 实际驻留页。未测得驻留变化时，这个“非主要解释”仍略强。建议只保留“本组 GC 对照未降低 RSS 增长，不能据此确定来源或份额”。标题及总论已明确来源未证实，报告 GC declaration 已正确收敛，本项不阻断。

## 逐项核验

- **win32 创建资源前拒绝：闭合。** 独立内存改写 `process.platform=win32`；导入后分别包装 `fs.mkdtempSync`、`child_process.spawn`、`net.Server.prototype.listen`，同步内建 ESM 导出，调用 `runSoak({splitProcess:true})`。收到“仅支持 POSIX”拒绝，三个资源调用计数均为 **0**。入口检查位于 `scripts/soak.ts:577`，早于第一项 runRoot 创建；不仅验证“创建后清理”。CLI win32 拒绝负控亦通过。本次为 macOS 上控制流模拟，不冒称原生 Windows 端到端验证。
- **split 进程组收束：闭合。** 独立监督进程经 stdin 运行隔离父进程，`--import data:` 只作内存注入；父进程返回结果后保持存活，监督者先检查资源，再允许退出。因此下列结果由 runSoak 收尾完成，非父进程 exit 回调代劳。运行期 SIGSTOP：**6219ms 返回 FAIL**，gateway **89049**、mock **89050** 均退，runRoot 删除，端口 **51984** 释放。拦截 ready 且不向 stdout 交付后 SIGSTOP：**5014ms 启动拒绝**，gateway **89835**、mock **89836**、目录及端口 **51999** 均释放。相同 ready 前窗口 leader 自行 SIGKILL：**376ms 启动拒绝**，gateway **89877**、mock **89878**、目录及端口 **52014** 均释放。实现按组存在性收束，覆盖 mockPid 尚未知、leader 已死窗口。
- **自有组边界与 exit 兜底：闭合。** 全部独立探针旁运行一个无关 detached 哨兵，检查时始终存活，最后仅由监督者清理。正常 runSoak **1458ms 返回 PASS**，gateway **88849**、mock **88850**、目录与端口 **51976** 均释放；返回后包装 `process.kill` 并触发 exit 事件，信号调用为 **空数组**，确认已清退组身份不再用于兜底。另一次 ready 后父进程直接 `process.exit(17)`：gateway **90352**、mock **90353** 均退，端口 **52098** 释放，独立哨兵仍活。直接 exit 绕过 finally 会留下 runRoot，已仅清理本次目录；不把 exit 兜底表述为目录清理保证，也不外推至父进程 SIGKILL。
- **非零/异常信号判定：闭合。** 内存注入“收到收尾 TERM 即 exit(23)”：**1443ms 返回 FAIL**，唯一错误 `gatewayChildExit: code=23`，无资源遗留。运行期 SIGKILL：**1480ms 返回 FAIL**，明确记录 `gatewayChildExit: signal=SIGKILL`，采样全为 null；gateway **90095**、mock **90096**、目录与端口 **52036** 均释放。正常短跑 PASS、errors 为空，未把正常收尾信号误判。代码对非零退出始终计错，仅对收尾阶段的信号终止豁免；子进程收束失败以非零退出反馈。
- **陈旧采样：闭合。** 先检查子进程退出状态，再按同一行 tMs 首次观察后超过两个周期判停更；保留 gatewaySampleTMs。运行期冻结探针首两个点有效，此后全为 null；正常探针全部有效，split GC 冒烟也断言全部采样有效。允许正常双定时器相位差，不会无限复制旧观测。此规则是停更判据，并非绝对采样年龄认证。
- **五档归档口径：未受影响。** 当前 sampleSlopePerMin 去 60s 预热重算 RSS/heap/fd，再 evaluateSoak 重算完整 verdict，按 JSON 序列化精度与归档完全一致。baseline/gc30s/n8t30m 仅 RSS 失败；no-end 另有 heapSlope；no-reconnect 另有 reconnectOperableP95Ms 无样本。样本数分别 180/180/360/180/180，RSS null 均为 0。旧报告不含 gatewaySampleTMs，不能追溯认证采样新鲜度；这里只核对内部一致性，不认证生成来源。
- **文档与生产边界：通过，余项见 P2。** vmmap 原始输出未归档、不可复核已明示；malloc 滞留、SQLite 排除及 57% 来源份额均降级为未证实假设；五档失败判据列全，no-end heapUsed 与 #terminating 持续增长如实披露。handoff/progress/production-readiness 总论一致，均保留“末段减速、泄漏未证实亦不排除”，第 10 项仍 external_blocked。当前 POSIX-only 限制明确，无仍有效的 win32 清理保证声明。
- **W18 回归边界：通过。** DEFAULT_SOAK_THRESHOLDS 与 evaluateSoak 相对 HEAD 逐字一致；60s 预热窗及 2min 趋势门槛未变。同进程 send/listen/shutdown/worker/启动信号/慢探针生命周期负控全部通过。未改 src/web/依赖，本轮无需重建镜像。

## 验证与收尾

- `timeout 600 npm run typecheck`：退出 0。
- `timeout 600 node --test --test-timeout=60000 tests/soak-report.test.ts tests/soak-negative.test.ts tests/soak-smoke.test.ts`：**26 pass / 0 fail / 0 skip**，55968ms。
- 独立探针均由 `timeout 600 node --input-type=module` 监督，计划运行 1–2.2s，无文件注入、无源码突变。首遍直接 exit 探针因父进程在日志前退出，监督者缺少 mock PID 而断言失败；已确认该 gateway 退出并清理其目录，改为转发 ready 身份后重验通过，未将首遍计作通过证据。
- 最终无 soak.ts / soak-gateway-child.ts / mock-model.mjs 遗留；tmpdir 无 perimeter-soak-* / soak-smoke-* / soak-probe-*；web/escaped-test-link.txt 不存在。独立探针端口 **51976、51984、51999、52014、52026、52036、52044、52098** 全部拒绝连接。未触碰历史进程。
