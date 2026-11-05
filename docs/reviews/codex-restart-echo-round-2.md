VERDICT: approve

审查范围：工作区相对 HEAD 的 restart-echo 改动、新增测试、实现记录与 progress，以及 round-1 两项问题。仅写入本报告，未修改源码或测试。未跟踪的架构调研材料不作为本包实现证据。

问题列表：

1. **P2 — docs/implementation/restart-echo.md:79（同 src/runtime/harness-host.ts:55）：预算结论超过推导与测试的证据范围，非阻断。**
   - 问题：约 96KiB 是前 8 项预览文本的最坏 JSON 转义体积，不是整个 inbox 或快照的绝对上界。其余成员仍逐项输出 id/mode，另有 actor、消息、工具、审计等字段；33 条输入的测试不能证明“排队多少条……都不会撞 1009/1013”。progress 已承认队列没有独立硬帽，这与上述无条件结论不一致。
   - 失败场景：将该结论用于提高 promptLedgerMaxEntries 或调整快照预算后的容量评估，可能错误地把全部 inbox 当成固定约 96KiB，遗漏随成员数增长的元数据。默认幂等账本实际上另有 10000 条拒新限制，不能据此推导任意配置、任意队列长度都安全。本轮未实证新的默认配置断连回归。
   - 建议修复：改为“预览文本部分约 ≤96KiB；33 条最坏转义输入下实时、attach 与 resume 实测通过”，保留元数据 O(n)、整体快照绝对帧界尚未建立的限制。同步收窄源码注释；无需为本轮通过额外扩展实现。

复审核对：

- **round-1 P1 已闭合本轮指定场景。** `queuedInputView` 统一限制队列前 8 项、单项 UTF-8 预览 2048 字节，码点边界截断并保留 truncated/originalBytes。实时 inbox.update、初始/恢复快照均复用此出口；Session 保存已发布视图，连接 overflow 快照也沿用该受限数据。真实网关预算测试排队 33 条 64KiB 控制字符输入，检查现有连接、attach 快照及带游标 resume；预算断言比 2MiB 硬限更严，去条目限制的约 405KiB 输出会失败，去单项限制则可触发超帧。overflow 分支本轮为静态核查，未单独诱发溢出实跑。
- **round-1 P2 已闭合。** `#view` 将捕获快照的 inbox 传给 `queuedView`，后者只补齐、不增删成员。交错测试使用真实 durable 存储：捕获甲后加入乙、等待甲 placed，再补齐原成员，精确断言只保留无文本的甲；改回读取最新成员会使 deepEqual 失败。
- **单键归属查询可靠。** lookup 使用 InboxDoc 中原始数值 item.id 调 `storage.submission`；SQLite 实现是 `WHERE id = ?`，submissions.id 为 INTEGER PRIMARY KEY。requestId 与 AuthorsDoc 中提交前写入的 scopedId 对应。每批至多 8 次 submission 查询；仍读取完整 InboxDoc/AuthorsDoc，且既有完整快照消息归属路径仍扫描 submission 历史，不能据此宣称整个快照为常数复杂度。
- **根因及重启测试成立。** vendor inbox.js 的 applyBoundary 只在 final 边界选择 followUp；重启及不重启用例均验证排队文本早于 placed、且任务仍忙。kill 前等待首条文本并追加 400ms，与 vendor 默认 100ms 部分生成持久化节流相容，没有改变待验证的受理/放置性质；固定等待本身不构成任意负载下持久化完成的形式保证。
- **未发现安全边界放宽。** submit 的守卫、审计、AuthorsDoc 提交与 durable.submit 顺序未改；S3b 幂等、审批、CSRF、限速仍走既有路径。新字段沿原广播、attach、resume 通道下发，持续授权及 ACL 世代检查保留，快照仍逐连接设置 role/participants。viewer/approver 原本有会话内容读取权。网页卡片及计数提示经 node() 的 textContent 输出，SW 版本串已更新，注入及外壳摘要守卫随全量通过。
- **实现记录证据边界。** 人工时间线、12 轮稳定性及手工负面变异记录与当前实现/断言相容；遵守只读约束，本轮未独立复做这些变异，也未把记录中的人工次数当作本轮实跑结果。除上述预算措辞外，未发现应阻断的事实性记录问题。

本轮执行结果：

- `npm run typecheck`：退出 0。
- `node --test --test-timeout=60000 tests/restart-echo.test.ts`：7 pass，0 fail，0 skip，约 20.7 秒。
- `npm test`：退出 0；997 pass，0 fail，0 skip，约 132.6 秒。过程中有容器并发清理的诊断日志，未导致测试失败。

结论：无 P0/P1；保留上述 P2 文档修正建议，approve。
