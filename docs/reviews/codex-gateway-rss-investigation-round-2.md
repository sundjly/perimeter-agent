VERDICT: changes_requested

# W19 gateway-rss-investigation 第二轮评审

基点：main @ 53e6ecc 的未提交工作区。只读评审；唯一持久写入为本报告，未修改源码、测试、既有证据或根目录架构文档，未提交/push。未跑全量测试或长 soak。

## 阻断问题

1. **P1 — ready 前 gateway 已被强杀时，收尾仍跳过存活的 mock（r1 第一项未完全闭合）。** 文件：`scripts/soak.ts:683`、`:689`，关联 `scripts/soak.ts:842`、`:846`、`tests/soak-negative.test.ts:375`。`stopChildBounded` 仅在 gateway 尚活时发送组信号；gateway 已退且 ready 尚未返回时，`gatewayChildMockPid` 为 null，第二个分支也跳过。因此 startup reject 返回前不会清理残存的自有进程组。独立负控通过现有 wrapGatewayChildCommand 的 `--import data:` 在内存中把子进程 `console.log` 替换为“向 stderr 报告原 ready JSON，然后 SIGKILL 自己”，确保 mock 已启动而父进程未收到 ready，不改任何文件。实测 **349ms** 拒绝返回：gateway **72516 已退**、runRoot **已删**，但 mock **72555 仍活着**。父进程 exit 兜底要等调用者整个进程退出才执行，不能补足 runSoak 返回前的生命周期保证。评审随后只向该自有组发送 SIGKILL，确认 72555 已退。

   新增的“ready 前启动中断”测试没有覆盖此窗口：`onGatewayChild` 实际在 `await waitForChildReady` 成功、mock PID 已登记后才调用（`:846`），测试的冻结必然发生在 ready 后；它允许返回 FAIL 而不要求启动拒绝，因此仍能通过。建议：收尾对仍存在的自有进程组实施有界 TERM→KILL 和消失确认，不以 leader 存活或已知 mock PID 为必要条件；正确清退后解除相应 exit 兜底，避免长期保留旧组身份。启动负控必须真实阻止 ready 交付，并分别覆盖 leader 冻结与 leader 已被 SIGKILL 两条路径，断言 runSoak 返回前 mock、端口和目录全释放。

## 非阻断文档问题

2. **P2（措辞，可随修复同步）— 尚有确定性排除残留。** 文件：`docs/implementation/gateway-rss-investigation.md:39`、`:40`、`:41`，以及 `docs/implementation-progress.json:156` 的 W19 摘要。主结论已收敛，但“每会话残留 → 否定”“重连路径不是来源”、progress 的“session.end 无残留”“WS churn 非来源”仍强于证据。关闭某项行为后总增长未下降，不能排除该路径同时存在较小贡献；no-end 更快也不能证明 end 路径没有残留。GC 对照与 heapTotal 也不能直接测量 V8 实际驻留页。建议改成“本组对照未显示其为主要解释，未证实具体来源”，保留实际斜率。此项为文档措辞问题，单独存在不阻断批准。

## r1 逐项核验

- **进程树：部分闭合。** 独立 ready 后 SIGSTOP：6846ms 返回 FAIL，gateway 73383/mock 73384 均退、runRoot 删除、网关端口拒绝连接。独立真正 ready 前 SIGSTOP（拦截 ready 输出后冻结）：6813ms 启动拒绝，gateway 73859/mock 73860 均退、runRoot 删除、端口释放。ready 前 leader 已死仍失败，见 P1。
- **退出判定：已闭合所报问题。** 原三文件测试覆盖 exit 23；另独立复现 r1 的“收到收尾 TERM 时 exit(23)”：2324ms 返回，1/1 prompt 完成、cleanupFailures=0，仅 gatewayChildExit code=23 就使 verdict FAIL。运行期 SIGKILL 也记录 gatewayChildExit signal=SIGKILL 并 FAIL，退出后内存置 null，gateway/mock/目录/端口最终全释放（本探针 9295ms 返回、硬上限如实判失败）。正常 split 冒烟 PASS，未误记正常收尾信号。
- **陈旧采样：已闭合。** 先检查 child 退出状态；相同子进程 tMs 在首次观察后超过两周期才置 null，正常相位偏移有余量。独立冻结探针初期两点有效、随后均为 null；保留 gatewaySampleTMs 供核对。正常 split 冒烟所有样本非 null。此判据是相对“首次看到该行”的停更检查，允许有限重复，不是绝对采样年龄认证。
- **结论：大部分收敛。** malloc 滞留、SQLite 排除、57% 来源份额均明确降为未证实假设；vmmap 明确原始输出未归档、不可复核；no-end heapUsed 与 #terminating 持续增长均披露。主结论为“30min 末段减速、未发现可确定修复的缺陷、泄漏未证实亦不排除”。production-readiness 第 10 项仍 external_blocked；handoff/progress 的主结论一致。残留措辞见非阻断 P2。
- **各档失败项：已闭合。** 当前纯函数复算五份归档完整 verdict（按 JSON 序列化口径比较）全部一致：baseline/gc30s/n8t30m 仅 RSS；no-end 另有 heapSlope；no-reconnect 另有 reconnectOperableP95Ms 无样本。分别 180/180/360/180/180 点，RSS null 均为 0。旧报告无 gatewaySampleTMs，不能追溯验证当时的新鲜度，但本轮修改未改变其已有数据和判定口径。

## 验证与收尾

- `timeout 600 npm run typecheck`：退出 0。
- `timeout 600 node --test --test-timeout=60000 tests/soak-report.test.ts tests/soak-negative.test.ts tests/soak-smoke.test.ts`：**23 pass / 0 fail / 0 skip**，56161ms。
- 独立短探针均使用 `timeout 600 node --input-type=module`，每次计划运行不超过 2.2s；注入只发生在内存，无源码/测试突变。五档复算第一次比较因内存对象含 note:undefined、JSON 无该键而触发评审脚本断言；改为 JSON 序列化口径后全部一致，非产品失败。
- 父进程正常 exit 事件兜底独立验证：ready 后直接 process.exit(17)，gateway **75440**、mock **75493** 均退、网关端口释放；同一监督进程另起的独立哨兵 **75438** 仍活着，组信号未误伤。该兜底只负责杀进程，直接 exit 绕过 finally 会留下 runRoot，评审已清理本次目录；不声称 SIGKILL 父进程会触发 exit 回调。
- evaluateSoak、默认阈值、60s 预热窗、2min 趋势判定门槛未修改；同进程 W18 生命周期相关负控均通过。未改 src/web/依赖，无需本轮重建镜像；不冒称复验实现者记录的全量测试。
- 最终进程检查无 soak.ts/soak-gateway-child.ts/mock-model.mjs 遗留；tmpdir 下无 perimeter-soak-*/soak-smoke-*/soak-probe-*，web/escaped-test-link.txt 不存在。本轮发现的孤儿和哨兵均已按确切自有身份收束；未触碰历史进程。
