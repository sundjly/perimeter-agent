VERDICT: changes_requested

审查范围：当前工作区相对 HEAD 的 restart-echo 改动及新增测试、实现记录、progress；未修改源码或测试文件。

问题列表：

1. **P1 — src/runtime/harness-host.ts:216：排队文本缺少合计出口预算，合法输入可使整个会话断连且无法正常重连。**
   - 问题：每项仅按原始 UTF-8 文本截到 64KiB，随后全部装入 `inbox.update` 和快照。`Session.#outboundView` 只限制 messages/tools，增量路径也未限制 inbox；`Outbox.send` 对超过默认 2MiB 的帧关闭连接（1009）。这不是仅有内存增长的理论风险，而是新增的会话可用性回归。
   - 失败场景：任务仍忙时，以不超过每秒 20 条的速度排队 33 条不同 requestId、各 65536 字节的 ASCII prompt。仅文本已有 2162688 字节，超过 2097152 字节；全量 `inbox.update` 广播会关闭所有接收连接，随后 attach 的快照仍超限。JSON 转义还会降低门槛：6 条合法的 `"x" + "\u0001".repeat(65535)` 输入就可超过 2MiB。审计先行不限制队列累计字节，限速也不能避免此场景。以上为代码路径与字节预算静态推导，本轮未新增复现脚本。
   - 建议修复：在快照、实时增量、补发/overflow 恢复的共同出口限制 inbox 的合计序列化字节，并计入 messages/tools 的总帧预算；给未展示的文本提供明确的截断/省略信息，保留 durable 队列及受理语义。补充真实网关测试，验证大队列下现有连接、新连接及重连不被 1009/1013 关闭。同步修正 `docs/implementation/restart-echo.md:68` 与 progress：不能将此描述为仅“极限逼近”且可单靠快照裁剪解决的风险。

2. **P2 — src/runtime/harness-host.ts:181：用较新的 InboxDoc 替换已捕获快照的队列成员，破坏快照内部一致性。**
   - 问题：`watchEvents` 原子捕获转写、运行态和队列，并注册后续事件；`#view(snapshot)` 却额外读取当前 InboxDoc，直接覆盖 `snapshotView(snapshot).inbox`。该读取与原快照不是同一提交版本。`docs/implementation/restart-echo.md:69` 所称“快照路径无此竞态”不成立。
   - 失败场景：捕获快照时 A 尚在队列、转写中没有 A；在后续 `#queuedView()` 读取前 A 被 placed，读取返回空队列。最终快照既没有 A 的排队卡，也没有 A 的用户消息，直到缓存的 placed 增量送达才恢复。反向时序也可能把快照时点之后的输入提前放进快照。当前测试没有在快照捕获与补齐之间控制这个边界。
   - 建议修复：以传入快照的 inbox 成员和顺序为准，仅按 id 补齐展示字段（缺项按已有回退规则处理），或从同一提交版本捕获完整展示数据。增加边界交错测试，并修正实现记录中的无竞态表述。

核对结果与证据边界：

- vendor `dist/harness/inbox.js` 的 `applyBoundary` 确实仅在 final 边界选择 followUp；重启与非重启用例均检查受理可见早于 placed，支持根因结论。文本/actor、忙碌状态和最终转写断言有实际失败条件；动态 id 的自引用仅用于忽略不固定的 id，不会使整项断言恒真。
- 未发现本次改动绕过既有命令授权、审计先行、幂等、审批、CSRF 或限速。新增文本继续走原广播/attach/resume 通道，广播仍检查连接权限，快照仍逐连接设置 role/participants；viewer/approver 原本可读会话消息。网页卡片通过 `node()` 的 textContent 输出，现有注入守卫和外壳摘要绑定测试通过。
- 每次含 `inbox_update` 的批次会扫描该会话全部 submission 历史，复杂度随历史增长；本轮没有性能压测证据，不能据此声称长会话受理延迟仍有固定上限。
- 实现记录中的人工时间线、修复前红及手工变异结果，本轮只能核对其与代码/断言相容，未独立复做；遵守只读限制，没有改坏实际路径。新增测试没有覆盖上述帧预算和快照交错问题。未跟踪的架构材料不作为本包实现或运行证据。

本轮执行结果：

- `npm run typecheck`：退出 0。
- `node --test --test-timeout=60000 tests/restart-echo.test.ts`：4 pass，0 fail，0 skip。
- `npm test`：退出 0；994 pass，0 fail，0 skip，耗时约 132.7 秒。
