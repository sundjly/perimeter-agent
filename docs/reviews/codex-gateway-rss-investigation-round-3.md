VERDICT: changes_requested

# W19 gateway-rss-investigation 第三轮评审

基点：main @ 53e6ecc 的未提交工作区。只读评审，唯一持久写入为本报告；未修改源码、测试、既有证据或根目录架构文档，未提交/push。未跑全量长测或长 soak。

## 阻断问题

1. **P1 — win32 退化路径没有终止 gateway 本身，runSoak 返回后仍遗留监听进程。** 文件：`scripts/soak.ts:710`、`:712`、`:735`，关联 `scripts/soak.ts:802`、`:718`。`killProcessGroup` 在 win32 恒返回 false，但优雅、强制和最终 `stopChildBounded` 三处均忽略返回值，没有调用 `gatewayChild.kill(...)`。最终兜底只杀已知 mock，因此即使正常完成计划运行，gateway 仍存活，端口仍可连接，runRoot 却已删除。父进程 exit 回调里的单进程 fallback 要等整个调用进程退出才执行，不能替代 runSoak 返回前的生命周期保证。

   独立复现：在隔离的父进程中仅用 `Object.defineProperty(process, 'platform', { value: 'win32' })` 选择该退化分支，实际 gateway/mock 仍为本机真实进程；planned=1s、grace=4s、关闭无样本重连判据，无文件注入。**8596ms 返回 FAIL、cleanupFailures=3**；返回时 gateway **37835 仍活着**、网关 **60239 仍接受连接**、mock **37838 已退**、runRoot 已删。监督进程在被测父进程仍存活期间检查，随后仅清理本次 gateway，并确认退出及端口释放。这是 macOS 上的 win32 控制流模拟，未冒称原生 Windows 端到端验证；但 helper 明确返回 false、所有收尾调用均无单进程 fallback，缺陷不依赖信号平台差异。

   建议：组信号不可用时，对仍由 ChildProcess 持有的 gateway 实施单进程 TERM→KILL 并确认退出；同时处理已知 mock。ready 前尚未知 mock 身份时，应采用可清理整树的受支持方案，或在创建任何资源前明确拒绝不支持的平台，不能声明已保证整树收束。补退化分支负控，断言返回前 gateway/mock/端口/目录均释放，且正常短跑不因未发送停止信号而耗尽预算。

## 非阻断措辞问题

2. **P2 — 新生成报告仍包含确定性来源份额声明。** 文件：`scripts/soak.ts:1234`；相关措辞：`docs/implementation/gateway-rss-investigation.md:39`、`:44`、`docs/implementation/local-soak-harness.md:86`。启用 GC 时 declaration 仍写“对照 RSS 斜率差即 V8 堆未释放贡献的份额”，与本轮文档已补充的“GC/heapTotal 不能直接测量 V8 实际驻留页”矛盾。正文仍称“RSS 增长大头不在 V8 记账内的任何驻留对象”，W18 摘要标题仍称“RSS 斜率 FAIL 的定位（W19 已验证）”，容易超出“未证实具体来源”的结论。建议报告声明改为“GC 对照的斜率差仅为观察，不能据此量化来源份额”，正文保留可复算数值和测量边界，标题改为“W19 补充调查”。旧归档应保持原样，不回写伪装修正。本项单独存在不阻断批准。

## r1 / r2 逐项核验

- **ready 前 leader 已死：POSIX 已闭合。** 独立重建 round-2 探针：经现有 wrapGatewayChildCommand 的 `--import data:` 在内存替换子进程 console.log，把原 ready JSON 转写 stderr 后 SIGKILL 自己，真实阻止 ready 交付，不写探针文件。**392ms 启动拒绝**；gateway **36669**、mock **36670** 均已退出，runRoot 已删、端口 **60045** 已释放。此时父进程尚未退出，证明由 runSoak 收尾完成清退，而非 exit 回调代劳。
- **真正 ready 前冻结：已闭合。** 同样拦截 ready 后 SIGSTOP，**5014ms 启动拒绝**；gateway **36674**、mock **36677** 均已退，runRoot 删除、端口 **60049** 释放。
- **运行期冻结与陈旧采样：已闭合。** ready 后冻结，planned=2.2s/grace=4s，**6265ms 返回 FAIL**；gateway **36687**、mock **36688** 均退，目录删除、端口 **60059** 释放。最初两个点保留同一有效行，之后 RSS 与 gatewaySampleTMs 全为 null。实现先查 child 退出状态，再以同一行首次观察后超过两周期判停更；正常双定时器相位差有余量，不能无限复制旧观测。它是停更判据，非绝对采样年龄认证；正常 split 冒烟全部采样有效。
- **非零退出与异常信号：已闭合。** 独立注入“收到收尾 TERM 时 exit(23)”：**1471ms 返回 FAIL、cleanupFailures=0**，唯一错误 `gatewayChildExit: code=23`，不再出现 r1 的 PASS 漏判。运行期 SIGKILL：**6094ms 返回 FAIL**，明确记录 `gatewayChildExit: signal=SIGKILL`，退出后的样本为 null，gateway **37262**、mock **37263**、目录、端口 **60094** 均释放。正常短跑 PASS，未误报正常收尾信号。
- **父进程 exit 与组身份解除：POSIX 已闭合。** 隔离进程 ready 后直接 process.exit(17)，gateway/mock 均退、网关端口释放；独立 detached 哨兵仍活着，未误伤。直接 exit 绕过 finally 会留下 runRoot，本轮仅清理自己的该目录，不声称 exit 回调负责目录清理或覆盖父进程 SIGKILL。另一次正常 runSoak 返回 PASS 后，在内存包装 process.kill 并触发 exit 事件，记录信号调用为 **空数组**，说明正确清退后旧组身份不再用于兜底；哨兵仍活着，最后由监督进程清理。
- **文档与生产边界：主要结论已收敛。** session.end / WS churn 已改为“本组对照未显示其为主要解释，未证实具体来源”，补充不能排除较小贡献；vmmap 明确原始输出未归档、不可复核；malloc 滞留、sqlite 排除、57% 来源份额均降为未证实假设；no-end heapUsed 增长与 #terminating 持续增长如实披露。handoff/progress/production-readiness 主结论一致，第 10 项仍 external_blocked。剩余措辞见 P2。
- **五档归档口径：未受影响。** 用当前 sampleSlopePerMin 去预热重算 RSS/heap/fd，再以 evaluateSoak 重算完整 verdict，按 JSON 序列化口径与归档逐项一致。baseline/gc30s/n8t30m 仅 RSS 失败；no-end 另有 heapSlope；no-reconnect 另有 reconnectOperableP95Ms 无样本，文档已列全。样本数分别 180/180/360/180/180，RSS null 均为 0。旧报告没有 gatewaySampleTMs，无法追溯认证其采样新鲜度，不把内部一致性冒称生成来源认证。
- **W18 回归边界：** evaluateSoak 与 DEFAULT_SOAK_THRESHOLDS 相对 HEAD 逐字一致，60s 预热窗、2min 趋势门槛未变；同进程生命周期负控通过。未改 src/web/依赖，无需本轮重建镜像；未冒称复验实现者的全量测试。

## 验证与收尾

- `timeout 600 npm run typecheck`：退出 0。
- `timeout 600 node --test --test-timeout=60000 tests/soak-report.test.ts tests/soak-negative.test.ts tests/soak-smoke.test.ts`：**24 pass / 0 fail / 0 skip**，56145ms。
- 独立探针均由 `timeout 600 node --input-type=module` 监督，计划运行 1–2.2s；注入只在内存，未修改源码或测试。所有返回时状态均由监督进程在被测父进程退出前检查，随后确认自有 PID 已退。未做源码突变负面验证，以遵守只读约束。
- 最终无 soak.ts / soak-gateway-child.ts / mock-model.mjs 遗留；tmpdir 下无 perimeter-soak-* / soak-smoke-* / soak-probe-*；web/escaped-test-link.txt 不存在。六次故障探针的网关端口全部拒绝连接；本轮发现的 win32 分支遗留和独立哨兵均已按确切自有身份清理，未触碰历史进程。
