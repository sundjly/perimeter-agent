VERDICT: approve

只读评审当前工作区相对 HEAD 的 W16 包，回顾 round-1～4 及实现记录。未修改源码、测试或归档；唯一主动写入为本报告。既有阻断项已闭合，可作为一个包提交。以下仅余非阻断措辞问题。

1. **P2（非阻断）｜docs/implementation/sandbox-workspace-pvc.md:32、:117；src/gateway/server.ts:1288｜意图写失败的旧说明仍称“不删任何资源”。**
   - 失败场景：意图无法落盘后调用不带释放意图的 session.stop，仍会 cleanup 删除 Pod，只有 workspace PVC 保留。实际连接关闭原因已正确改为“终止意图未落盘、工作区 PVC 未释放”，但上述文字及附近“资源未删状态自洽”、server.ts:1319 审计的“资源未释放”仍会误导排障；实现记录后加的 r4 括注也未清除前面的矛盾表述。
   - 建议：统一写成“停止执行并清理 Pod，工作区 PVC 保留，不摘表，保持终止闸”；重启可恢复的依据是 PVC 与旧 durable 元数据仍在。此项不影响已验证的行为与 PVC 保留边界。

最终镜像与门禁：

- 独立读取本地 Docker 元数据：控制面 ImageID `sha256:7deb8f9c9c396c103f9116dbaefc3c3a373f9ad943c5a58822d465c30764b72a`，RepoDigest `localhost:5000/perimeter-control-plane@sha256:73f82432e2ffe19e5c64e5c80fecb49eb338c472a310d6fc3ed47e15d3c70a13`。前者等于 run-metadata.json 与 Trivy Metadata.ImageID，后者等于新归档 MANIFEST.md:6 和 state.env.archive:11。扫描时尚未 push 的 local-build 记录可以通过本地内容身份闭合，无须把 ImageID 与 registry digest 当成同一种摘要。
- 镜像 Created 为 `2026-11-09T13:20:08.351Z`；当前 src 最晚 mtime 为 `13:15:21.052Z`。通过无网络、只读、自动删除的临时容器，逐个 SHA-256 比较镜像内与工作区全部 **52 个 src 文件，零差异**，比单靠时间戳更直接证明扫描镜像包含当前源码。e2e 脚本的 glob 修复发生在 `13:29:03Z`，该脚本不被控制面 Dockerfile COPY，不改变已扫描镜像源码。
- SBOM 的 metadata.component.version 是 Syft 的目标标识，不能直接误当 Docker ImageID。独立读取本地扫描 tar 的 manifest，其 config 指向上述 7deb8f9c ImageID；用归档指定的同一 Syft digest 对该 tar 重新输出到内存，metadata.component 与归档完全一致（version=`sha256:53ea0774…`），**3373 个 components 逐项完全一致**。Syft 禁网运行时提示无法检查最新版本，但扫描正常 exit 0，未影响上述比较。
- 对最终 **ImageID** 实跑 `timeout 600 scripts/container-smoke.sh sha256:7deb8f9c…`，exit 0 / **SMOKE-PASS**。三入口、崩溃恢复、同卷重启、互斥与 production 负控均通过。本轮结果补足历史 smoke 仅在实现记录中声明、没有专属归档 transcript 的可复核性限制。
- `run-metadata.json` 的 gateExit=0；本轮对归档 Trivy 报告与当前 allowlist 独立重跑门禁（不传 summary-out），exit 0 / **PASS，失败数 0，豁免命中 4**。未联网刷新漏洞库；结论针对归档扫描，不等于零漏洞。round-4 P1 的最终镜像身份缺口已闭合。

deadline 与负控：

- execution-backend.ts:1373 起在循环开始先算 remaining，≤0 不发 get；get timeout 取 min(15000, remaining)，get 后重算预算，sleep 取 min(500, leftAfterGet)。确认阶段不再额外启动一个固定 15s 查询；前置归属 get 15s 和 delete 30s 仍在窗口外，文档已明确另计。墙钟上限仍存在正常进程退出与事件循环调度开销，不应解读成硬实时保证。
- 慢 get 用例实跑 **3546.7ms**：包括窗口外约 1.5s 归属查询，加 2s 确认窗口；delete 后只发起一次 get，满足 <4s 断言。finalizer 不清和 delete 后查询非 NotFound 的错误用例也通过。round-4 P2 已修复。
- ⑯所述旧循环会在 sleep 后再发一个完整慢 get，超出 4s 断言；⑰旧关闭原因不满足当前“工作区 PVC 未释放”及不得称“资源未删除”的断言。代码与测试支持两组负控的判别机制。本轮未改坏产品代码；历史“1 红、md5 恢复一致”的过程仅据实现者记录，未冒称独立重演。

证据与脚本：

- 新归档 `20261109-212116-05578` 的 MANIFEST 标题已改 W16；三份 test transcript 和 phase1 原名/run2/run3 attempt JSON 全部在档。首跑 JSON 明确 ok=false、clone init 非零退出，transcript 记录 gitproxy 快照过期 deny 0→0 后立即失败；第二轮 transcript 明确保留工具 Pod 输出 glob 断言失败；第三轮 `test-transcript-3.log:138` 为 **49 pass / 0 fail / 4 skip**。首跑失败本身可复核，但“上游 fetch 瞬时失败”的更细根因没有独立日志充分支持，仍属实现者归因。
- `drill-transcript.log:35` 为 **17 pass / 0 fail**。PVC 注解、未推送文件保留、首启/复用 Git、复用日志、EROFS、空闲留卷、显式终止 NotFound 与 state=terminated、再次 attach 拒绝均有对应证据。fallback 和 metadata UNKNOWN=4 已披露，不能外推为生产隔离验证。
- run_driver 为后续调用选择 runN 前缀，transcript_log 为后续调用选择 -N 后缀；首次名称不变，保留现有归档必需文件。test/3 glob 已改 `driver-phase1-*attempt*.json`，覆盖首次及 runN 命名，当前三份 phase1 文件均可匹配；第三轮实际通过也支持修复有效。该断言允许复用历史成功输出，单独不能证明本次 driver 成功，但本次 phase1 另有独立成功/失败断言，未发现由本改动造成的假绿放行。
- 扫描归档 **58 个文件**的私钥头、带口令 URL、JWT、常见 GitHub/OpenAI/AWS token 模式，无命中；人工抽查使用脱敏占位。这是模式扫描与抽查结论。
- 独立读取集群现场：context=orbstack，仅默认/系统 namespace，无演练 namespace，PV 列表为空；E2E_ROOT 不存在。对应 MANIFEST 的清理声明成立。

前轮问题闭合情况：round-1 的可信 PVC 注解绑定、完整 session-id 碰撞拒绝、固定 safe.directory、owner 专属 session.end、行为级 origin 负例均保留并通过；round-2 的同步终止闸、意图先落盘与重启恢复、明确 cloned/reused/unknown 审计已闭合；round-3 的旧连接分派闸、不摘表生命周期管理、失败后同进程单飞重试与执行中确定性测试均通过；round-4 的最终镜像门禁及确认预算问题见上。生产存储/快照 external_blocked、PVC 不在网关备份范围、既有 Pod 短摘要命名等已披露限制继续保留，不作为本轮新完成能力。

本轮验证：`timeout 600 npm run typecheck` exit 0；`timeout 600 node --test --test-timeout=60000 tests/session-end.test.ts tests/sandbox-workspace-pvc.test.ts tests/pod-template.test.ts tests/deploy-manifests.test.ts tests/k8s-schema.test.ts tests/wiring.test.ts` exit 0，**129 pass / 0 fail / 0 skip**，约 49s；`timeout 600 bash -n scripts/k8s-local-e2e.sh` exit 0。未跑全量长测或重演集群，未独立确认实现记录的全量 1143/0/0。收尾确认 fake-bin 与 escaped-test-link（含悬空链接检查）不存在，定向测试/smoke/Syft 无遗留运行进程，smoke 容器及卷均已清理；工作区未见本轮新增源码或测试遗留。
