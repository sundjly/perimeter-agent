VERDICT: changes_requested

只读评审当前工作区 W16 改动、round-3 裁定、实现记录及新证据；唯一主动写入为本报告。round-3 两条主要代码修复通过核对；最终交付镜像缺少对应供应链门禁，仍阻断验收。

1. **P1｜docs/supply-chain/2026-11-09/run-metadata.json:6｜扫描产物绑定旧控制面镜像，不能证明最终交付镜像通过门禁。**
   - 归档扫描绑定 ImageID `sha256:6477cebb…` / registry digest `sha256:fdd42955…`，Trivy 报告 :17 也为 6477cebb；新演练 MANIFEST.md:6 与 state.env.archive:11 的控制面镜像却是 `sha256:151d8454a96b1442ec8e204f9b9bf14a376b427f7c701f2f1fa24b0edf5b4634`。实现记录 :92 明确承认 r3 源码重建后未复扫。
   - 失败场景：交付包含新 server.ts / execution-backend.ts 的 r3 镜像，却沿用 r2 镜像的 SBOM、漏洞报告和 PASS。deploy/control-plane.Dockerfile:34 明确 COPY src；这次是镜像内容发生变化，不能仅凭依赖声明未改，把旧镜像的结论迁移至新镜像。实现记录 :88 的“最终镜像、三方一致”也已失效。
   - 裁定：**阻断验收，不是可接受的记录项**。W16 原始要求及 r1/r2 验收持续要求镜像变化后 smoke + image-supply-chain 并绑定最终身份；r3 未重述不等于撤销。披露缺口值得保留，但不能替代门禁。
   - 建议：对最终交付的同一控制面镜像运行 container-smoke 和 image-supply-chain，归档其真实 ImageID/RepoDigest、SBOM、Trivy 报告及门禁退出码，核对与演练镜像一致；若重新构建又产生不同内容，须重新闭合身份关系。同步更正实现记录 :88/:92，保留旧扫描仅作历史证据。

2. **P2（非阻断）｜src/gateway/execution-backend.ts:1372｜确认循环有界，但 releaseConfirmTimeoutMs 仍不是严格墙钟上限。**
   - 每次 get 固定允许 15s，deadline 仅在 get 返回后检查；sleep 后也不先检查剩余时间。例：60s 窗口接近耗尽时再启动一次慢 get，可超出约 15s，另有最多 500ms 间隔。前置归属 get（15s）及 delete（30s）也不计入确认窗口。
   - 当前比旧的 20 次循环明显收敛，默认确认阶段约有 75.5s 的命令预算上界（不计调度/进程退出开销），整个方法还须另计前置调用；不会再出现旧的约 310s 确认循环。故本项保持非阻断，但不能写成“60s 到点立即返回”。
   - 建议：循环开始先检查剩余预算，将 get timeout 和 sleep 限制为剩余时间；或如实记录确认窗口的最大超出量。tests/sandbox-workspace-pvc.test.ts:264/:277 已补 finalizer 持续存在、delete 后 get 非 NotFound 两个负例并通过，但 fake 快速返回，尚未验证慢 get 对墙钟上限的影响。

round-3 修复核对：

- **旧连接命令闸已修复。** server.ts 的 AttachOpts 传入 `内存 terminating ∨ durable terminating/terminated`；message 回调在 create、history/tools、命令审计、ACL 和 Session 分派前统一检查，只有 session.end 继续走授权及幂等处理。意图写失败分支不摘表，调用 stop 不携带释放意图，关闭全部连接并保留闸；#reap 对闸内会话不释放 PVC，Gateway.close 仍能遍历该实例。
- **同进程重试已可达。** 初次失败置 #terminationFailed，闸内 attach 和重复 end 都可触发 #retryPendingTermination；开始重试即同步置入 in-flight 并清失败标记，失败再置回，成功后转 terminated 并关闭残留连接。首次释放挂起时尚无失败标记，不启动第二次清理；重试挂起时 in-flight 阻止叠加。
- **确定性测试已补。** tests/session-end.test.ts 用 release/cleanup 可控 Promise 卡住意图写失败、释放多连接命令窗口，核验 prompt/share 被 4003 拒绝、ACL 不变、不摘表、不释放及回收收束。执行中测试等待 agent.start，mock delayMs 延迟响应，再挂起释放；比上一轮连续发送 prompt/end 有实质改进。真实 end 首次失败后，测试先用 attach 触发再次失败，再恢复故障用重复 end 成功收口；另一个用例恢复后由 attach 启动挂起重试，后续两个 attach 全部被拒且释放总计仅“初次失败 + 一次重试”。这些覆盖了两种触发入口和实际重试窗口。
- **失败文案已二分。** 释放失败明确写“释放未确认完成，Pod/PVC 可能部分删除”。意图写失败仍称“资源未删除”（server.ts:1325），但 stop 会走 backend.cleanup 删除 Pod；准确口径应是“终止意图未落盘、工作区 PVC 未释放”。实现记录 :114 的“不删任何资源”同样应收窄。此为非阻断文案问题，实际 PVC 保留断言通过。

证据归档核对：20261109-204029-03073 的 test-transcript.log:138 支持 **49 pass / 0 fail / 4 skip**；drill-transcript.log:35 支持 **17 pass / 0 fail**。未推送文件、PVC creationTimestamp、复用日志、首启/复用 git 操作、EROFS、空闲留卷，以及终止 NotFound / state=terminated / 再 attach 4003 均有对应文件。fallback 与 metadata UNKNOWN 已披露，不能外推为生产隔离结论。MANIFEST 记载 down 清理完成、PV=0、临时目录删除；本轮未重跑集群或独立确认清理现场。

首跑失败的口径：实现记录 :92 明确写“首跑 phase1 失败，同 run 重跑全绿”，并非宣称一次全绿；但归档仅剩成功的 phase1-attempt1.json 和成功 transcript。scripts/k8s-local-e2e.sh:2787 的 tee 覆盖 transcript，driver 同名 attempt 文件也覆盖，因而**最终成功可验证，原失败原因/次数与未改代码重跑只能归为实现者记录，无法由此归档独立复核**。建议后续按 invocation 保留失败日志，当前作为非阻断证据完整性说明。MANIFEST 标题仍写 W13-r3 也属遗留措辞。

对归档 52 个文件扫描私钥头、带口令的 URL、JWT、常见 GitHub/OpenAI/AWS token 模式未命中；所查日志/配置使用脱敏占位，未发现明文认证凭据。这是模式扫描与抽查结论。

负面验证⑫—⑮可信度：当前代码及断言支持破坏分派闸导致窗口内命令不关闭、破坏 attach 重试导致第二次释放不可达、意图失败摘表导致 sessionCount 断言失败、硬编码 60s 导致 finalizer 用例超过自身 30s 超时。文档所列红测机制合理；⑮验证的是配置被采用及快速 fake 下能超时，不证明严格墙钟 deadline。没有归档这四组原始负控输出/改前校验记录，本轮遵守只读限制未重演修改，因此“2 红/1 红、手工恢复、md5 一致”的历史过程不能称为 reviewer 独立确认。

本轮验证：`timeout 600 npm run typecheck` exit 0；`timeout 600 node --test --test-timeout=60000 tests/session-end.test.ts tests/sandbox-workspace-pvc.test.ts tests/pod-template.test.ts tests/deploy-manifests.test.ts tests/k8s-schema.test.ts tests/wiring.test.ts` exit 0，**128 pass / 0 fail / 0 skip**，约 49s。未跑全量长测，未独立确认实现记录的 1142/0/0。测试后 lstat 确认 web/escaped-test-link.txt（含悬空链接）与 .tmp-w16-fake-bin 均不存在，git status 对照未见本轮新增源码/测试遗留。
