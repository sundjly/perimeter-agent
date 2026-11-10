VERDICT: approve

# W18 local-soak-harness 第四轮评审

基点：main @ b90ab1c 的未提交工作区；2026-11-10。只读评审，唯一持久写入为本报告；未修改源码、测试、既有证据或根目录架构文档。未运行全量长测、长 soak、提交或 push。

## 结论

round-1～3 的阻断问题已闭合，本包可以提交。批准的是本地 soak 工具、异常路径收束及如实保留的本地证据，不代表生产 24h soak 或真实模型 SLO 通过。五份归档仍为 FAIL，production-readiness 第 10/11 项仍为 external_blocked / accepted-limitation。

## round-3 与本轮重点核对

- **末次采样与探针预算：已修。** `scripts/soak.ts:847` 到期跳过末次采样；`:387` 的 `probeTimeoutMs` 取 min(5000ms, 剩余总预算)，fd 与 du 均使用该预算，耗尽时不再 spawn。`execLine` 登记自有子进程，teardown 清除采样定时器、强杀登记探针、等待在途采样与探针退出，然后继续关闭服务。
- **独立复现原 lsof 卡住场景：通过。** 在独立 Node 进程内替换真正的 `spawn("lsof", ...)` 为永不退出的 Node 子进程，保留实现原有的超时、登记和 kill，不改文件。planned=1s、grace=1s，吞帧耗尽 worker deadline 的版本 **2048ms** 返回；正常完成 prompt、末次采样进入剩余预算的版本 **2050ms** 返回，均 ≤2000ms+2000ms。两次均 hardDeadlineExceeded=true、FAIL；探针 41773、41840、41843 均已退出，mock 41757、41823 已退出，runRoot 已删，两组 Gateway/ModelGateway 端口 55491/55490、55503/55502 在返回后均拒绝连接。
- **强杀后的冒烟清理：已修。** `tests/soak-smoke.test.ts` 外层在停止 harness、收束 mock 后实际 rmSync 已记录 runRoot，再清理 outDir；各清理操作单独保护，原始失败优先上抛。SIGSTOP 负控真实触发 TERM 超时→SIGKILL，断言 stopMode=killed、signalCode=SIGKILL、外层清理前 runRoot 仍在，清理后 mock/端口/目录均释放。本轮该例通过，约 **2429ms**。
- **shutdown 挂起回归：覆盖有效。** planned=1s、grace=5s，钩子调用次数恰为 1 的断言通过；约 **3027ms** 返回，hardDeadlineExceeded=true、FAIL、cleanupFailures≥1，双端口、mock、runRoot 均释放。已不再只验证“无优雅预算而跳过钩子”的分支。
- **boundedStop 早退守卫：正确。** `tests/soak-smoke.test.ts:57` 用 exitCode 或 signalCode 任一非 null 判断已经退出，运行中的两者均为 null，不会误判早退。上述 SIGSTOP 负控也实际守护了运行中必须继续 TERM→KILL 的路径。

## round-1～2 回顾

- 错误、prompt 丢失、清理失败、硬上限均进入恒定 FAIL 判据；发送错误负控同时命中 errorsTotal/promptLoss，退出码映射为 1；大于 20 万延迟样本汇总通过。
- 普通启动异常、启动期 SIGINT、worker 等待耗尽 deadline 均进入统一 teardown；本轮相关负控通过，端口、确切 mock PID 与专属目录均有行为断言。
- session.end 仅接受服务端 4003 且原因精确为“会话已终止”；吞帧超时与其他关闭原因均拒绝。游标重连保留 sessionId，连续重连冒烟通过。
- restart-echo 的启动窗口故障回归通过，确认确切 mock 退出及专属目录删除；ps 失败不会退化为空集。demo 的退出兜底已前移，父进程被 SIGKILL 的广义进程组治理仍如实列为后续，未扩称全面解决历史孤儿问题。
- 五份 `20261110-r1-*` 报告以当前函数复算去预热斜率和 verdict，经 JSON 序列化口径比较全部一致，summary.md 均包含当前完整简表。四档梯度墙钟 180332/180439/180612/181018ms，N=8 墙钟 1801626ms，均在各自 force 预留窗前结束，cleanupFailures=0、hardDeadlineExceeded=false；本轮保留归档、不重跑长证据的理由成立。
- RSS 归因与瓶颈定位仍为待验证假设，不排除泄漏；本地/mock/单实例/非 24h 的边界明确。package.json 被镜像 COPY、脚本本体未 COPY、依赖/锁文件/src/web 未改及未来重建须绑定新扫描身份的说明合理，本轮未重建或重扫。

## 非阻断措辞问题

1. **P2（仅说明文字）— force 窗数值写错。** `tests/soak-negative.test.ts:172`、`docs/implementation/local-soak-harness.md:139` 写“force 窗 1s、优雅预算约 4s”，但 `scripts/soak.ts:69` 固定值为 3000ms，`:469` 取 min(3000ms, grace)。该用例 grace=5s，实际预留 force 3s，softDeadline 在总起点后约 3s；运行结束后仅剩约 2s 的优雅等待预算（再扣启动等开销）。失败场景只是读者据说明预测约 5s 才触发 force，而实际约 3s；不影响钩子确实调用一次、强制关闭和 6s+2s 总耗时断言。建议修正注释与文档数值，不改预算实现。

## 验证与收尾

- `timeout 600 npm run typecheck`：退出 0。
- `timeout 600 node --test --test-timeout=60000 tests/soak-report.test.ts tests/soak-negative.test.ts tests/soak-smoke.test.ts tests/restart-echo.test.ts tests/cursor-reconnect.test.ts tests/session-end.test.ts`：**46 pass / 0 fail / 0 skip**，墙钟 **40507ms**。正常 CLI 冒烟约12699ms，慢探针负控约2031ms，worker 耗尽负控约2035ms。
- 独立负控、归档复算及收尾命令均以 timeout600 包裹；短 run planned 均 1s，未落盘新增探针。首次归档比较因内存对象含 note:undefined 而 JSON 省略该属性报错，改按 JSON 序列化口径复算后五份全部通过，非产品或证据失败。未把历史全量结果冒称本轮实测。
- 收尾确认历史 **28 个 mock PID 集合完全不变**，未向其发信号：8442、11267、11329、19783、20045、23661、24991、25422、48252、48567、65243、69584、72723、73733、74958、75613、76049、76657、77283、77532、77538、92720、93091、93131、93171、93208、93244、93247；没有本轮 mock 遗留。
- 临时目录集合与开工时一致：既有 `perimeter-soak-20261110022346-hQOXup`、`perimeter-soak-20261110045713-dOvqs3`、`restart-echo-gyXkSd`、`restart-echo-ug64B4` 保留未动。本轮没有新增 perimeter-soak-*、soak-smoke-*、restart-echo-* 或 soak-probe-* 遗留；`web/escaped-test-link.txt` 不存在。
