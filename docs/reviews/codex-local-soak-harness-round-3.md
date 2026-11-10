VERDICT: changes_requested

# W18 local-soak-harness 第三轮评审

基点：main @ b90ab1c 的未提交工作区；2026-11-10。只写本报告，未修改源码、测试、既有证据或根目录架构文档。故障注入与测试变体均在独立 Node 进程内存中执行，没有落盘改坏源码。未运行全量长测或长 soak。

## 阻断问题

1. **P1 — 总 deadline 已到，末次采样仍可推迟强制收束数秒。** `scripts/soak.ts:795`、`scripts/soak.ts:797`、`scripts/soak.ts:666`、`scripts/soak.ts:669`、`scripts/soak.ts:364`。worker 等待耗尽 deadline 后虽然 terminate 驱动连接，但进入 finally 关闭服务前仍无条件 `await takeSample()`；其中 lsof、du 各有独立 5s 超时，不接受剩余总预算。独立负控只在进程内将 lsof 子进程替换为不退出的 Node 子进程（沿用原 execLine 的 5s 超时和 kill），其余使用当前实现：N=1、planned=1s、grace=1s、swallowSends=true，**总预算 2000ms，实际 7058ms 才返回**，超过新回归要求的预算+2000ms。最终 hardDeadlineExceeded=true、目录和 mock 已释放，但关闭服务被末次采样阻塞约 5s；若 du 也卡住，还可继续叠加。建议到期立即进入 teardown；采样探针接受剩余 deadline 并取消/等待本次探针子进程，末次采样与尚在进行的周期采样都应纳入收束。补慢采样负控，断言总耗时≤预算+小容差及服务、探针子进程均已释放。当前普通采样下的 deadline 回归通过，不能据此声称总上限覆盖全部收尾。

2. **P2 — 冒烟强杀兜底仍只断言 runRoot 已删，没有实际清理它。** `tests/soak-smoke.test.ts:169`、`tests/soak-smoke.test.ts:172`、`tests/soak-smoke.test.ts:175`。公共停止链已补 TERM→等待→KILL→等待退出，但 SIGKILL 后 harness 无法执行 finally；外层只 rmSync(outDir)，没有清理已记录的本次 runRoot。独立探针在内存中执行现有冒烟回调，拿到 PID/端口/runRoot 后将 harness SIGSTOP 并抛出启动后异常，使真实公共兜底走 TERM 超时→SIGKILL。结果 harness signalCode=SIGKILL，mock 已退出、网关端口关闭、outDir 已删，**runRoot `perimeter-soak-20261110042650-y7l9GF` 仍存在**；测试最终报「本次 runRoot 已删（含异常路径） true !== false」，原异常也被该断言覆盖。探针随后显式删除了该专属目录。建议在确认 harness/mock 退出后，外层清理明确归属的 runRoot，再核验；收束、目录清理、核验应放在不会被前一项失败跳过的 finally 链中，并保留原始失败信息。补真实触发 KILL 分支的异常负控。round-2 第三条尚未完全闭合，文档 §7.6 第 3 条的「已修」也应随修复更新。

## round-2 逐项核对

- **deadline 耗尽不再跳过服务关闭：主要路径已修。** worker 吞帧回归实测约 2172ms 返回（预算 2s），hardDeadlineExceeded=true，两端口拒绝连接、mock/runRoot 释放。强制关闭调用现在不会被无剩余优雅预算的检查跳过，清理期间进入 force 路径也会记录标记。仍有上述末次采样绕过总预算的问题。
- **shutdown 挂起：实现的升级路径有效，但现有测试没有真正执行挂起钩子。** 当前测试 planned=3s、grace=2s，force 预留=min(3s,grace)=2s，因此 softDeadline=启动时间+3s；等计划运行结束再采样后已无优雅预算，decorateGatewayShutdown 被直接跳过。该用例本轮约 3218ms 返回，证明无优雅预算的 force 分支。另跑独立负控 planned=1s、grace=5s，使钩子确实被调用一次并永不 resolve：约 **3054ms** 返回（预算6s），hardDeadlineExceeded=true、FAIL、两端口65373/65374均关闭、mock76963退出、runRoot删除。建议现有回归改用能进入优雅路径的预算，并断言钩子调用次数，避免覆盖退化。
- **启动期信号：已修复原复现场景。** 信号处理器现在在第一次异步启动前注册，启动等待与 startupAbort 竞速；独立 SIGINT/SIGTERM 探针均在 beforeGatewayListen 发信号，分别约213/206ms以「启动期收到中断信号」拒绝，两次 mock 均退出、runRoot均删除，处理器数量恢复。没有发现原 round-2 启动信号遗留。
- **冒烟异常：部分修复。** runRoot/PID/端口提升到外层，提前异常也执行统一停止链，正常回归通过；KILL 后专属目录未清理的问题仍存在，见问题2。
- **WS 负例：已补 finally。** endSessionBounded 的成功、吞帧超时及非成功关闭场景通过，资源登记后在 finally 清理。

## restart-echo 回归有效性

- 当前新增用例在等待端口前杀死确切 mock 并等待 exit，之后断言专属目录删除；已不再只测试原本受 finally 保护的 run 回调异常。本轮正常测试通过。
- 独立内存变体仅把端口等待移回 try/finally 外，保留故障注入和当前测试断言：正常版本通过，撤回启动窗口清理保护的版本在「专属临时目录必须已删」断言变红，目录确实仍在。探针随后删除了自己的目录；没有改写测试文件。说明新回归能够拦住本次启动窗口修复被撤回。
- ownMockChildren 的 ps 调用不再 catch 并返回空集，ps 不可用会拒绝测试，不会静默退化。它的 ppid 文本前缀比较仍可改为精确字段比较，但当前还有确切 PID 与目录断言，本轮未列为阻断问题。

## 文档与证据

- 归因措辞已改为「可能受启动瞬态影响，需长跑验证」，保留不排除泄漏；N=16→32 改为延迟上升、每会话吞吐略降的观察，明确不能确认饱和点；采样间隔写为最大5204ms，原 round-2 的措辞修订基本完成。production-readiness 第10/11项仍为 external_blocked/accepted-limitation，没有升级生产放行。
- **保留 r1 证据而不重跑的理由成立。** 当前纯函数复算五份 `20261110-r1-*` 报告的去预热斜率和 verdict，五份 verdict 均逐字一致，summary.md 均包含当前 renderSummary 的完整结果。五份都为 FAIL，cleanupFailures=0、hardDeadlineExceeded=false；梯度总墙钟180332/180439/180612/181018ms，远小于210000ms预算；N=8总墙钟1801626ms，小于1830000ms预算，均在新增 force 预留窗之前完成。生命周期新失败路径没有改变这些既有样本的统计结果或判定输入；无需为了本轮纯生命周期修复重跑30min和四档梯度。
- 这不证明本轮生命周期实现已经完备：报告复算与历史成功收尾不能替代异常路径验证。文档 §7.6/§9 关于强杀后无目录遗留的陈述目前超出实现保证，见问题2。
- package.json 被镜像 COPY、脚本本体未 COPY、依赖/锁文件/src/web 未改及未来重建需重新绑定镜像身份的边界说明仍合理；本轮未重建或重扫镜像。

## 验证与收尾

- `timeout 600 npm run typecheck`：退出0。
- `timeout 600 node --test --test-timeout=60000 tests/soak-report.test.ts tests/soak-negative.test.ts tests/soak-smoke.test.ts tests/restart-echo.test.ts tests/cursor-reconnect.test.ts tests/session-end.test.ts`：**44 pass / 0 fail / 0 skip**，墙钟约40.50s（冒烟本体约12.64s）。未独立重跑全量 npm test，不把文档历史全量结果冒称本轮实测。
- 所有独立负控、证据复算与收尾命令均包裹 timeout600；没有新增文件形式的探针。短 run 计划时长均为1s（测试既有正常冒烟12s）；未运行长 soak。restart-echo 与冒烟变体通过 stripTypeScriptTypes 后以 data URL 在内存执行，不修改工作区源码或测试。
- 收尾确认历史 **28个 mock PID集合完全不变**，未向其发送信号：8442、11267、11329、19783、20045、23661、24991、25422、48252、48567、65243、69584、72723、73733、74958、75613、76049、76657、77283、77532、77538、92720、93091、93131、93171、93208、93244、93247。
- 探针mock76219、76376、76963、77202、77203已退出；探针端口65254、65288、65373、65374复查均关闭。本轮生成的 perimeter-soak-*、soak-smoke-*、restart-echo-* 已全部清理。系统仍有 round-2 已记录的历史 `perimeter-soak-20261110022346-hQOXup`、`restart-echo-gyXkSd`、`restart-echo-ug64B4`，未删除。`web/escaped-test-link.txt` 不存在。

结论：正向回归、主要强制关闭路径、启动信号与 restart-echo 回归已通过，r1证据可保留；仍有可复现的总预算和强杀清理问题，本包暂不建议提交验收。
