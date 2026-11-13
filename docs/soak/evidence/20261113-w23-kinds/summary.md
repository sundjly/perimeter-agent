# W23-r2 审计条目 writer/kind 计数（辅助短跑）

- 目的：为 [audit-group-commit](../../../implementation/audit-group-commit.md) §5 提供「按 writer/kind 的审计计数」来源（codex round-1 P2 修订：原文「网关侧 88%+ 属关键事件」无来源，删除）。
- 口径：mock 文本通道、split-process、N=128、60s、窗口=0（缺省）；**辅助短跑，非 3min 基准档**，只读条目类别分布，不与 `20261113-w23-split-n*` 的吞吐/延迟对比。原始计数见 [kind-counts.json](kind-counts.json)。

| writer | 总条数 | 类别分布 | 关键（逐条 fdatasync） | 普通（可攒批） |
|---|---|---|---|---|
| gateway | 4688（全流 75.6%） | prompt 3152、session.create 768、session.start 512、session.end 256 | 4688（**网关内 100%**） | 0 |
| modelgw | 1512（全流 24.4%） | usage 1512 | 0 | 1512（全部） |
| 合计 | 6200 | — | 4688（全流 75.6%） | 1512（全流 24.4%） |

- 读法：mock 文本形态下网关条目全部是关键事件（设计上必须逐条），可合并的普通事件全部在 modelgw usage——group commit 的收益上限由这条流决定。**网关内 100% 是本形态观察值**：文本 mock 不触发工具（无 tool.call/policy.verdict/tool.result），真实工具负载分布不同，不外推。与 3min 归档档位方向一致（N=128：网关 16650 / modelgw 5697，网关占合计 74.5%）。
- 原始 run 证据：[../20261113-w23r2-kinds-run/](../20261113-w23r2-kinds-run/summary.md)（同 run 的 CLI 默认归档报告；辅助短跑，非 3min 基准档）。
- 临时 runRoot（--keep）已在计数提取后删除；判定斜率等资源指标 run<2min 不判定，与本归档无关。
