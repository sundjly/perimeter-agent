VERDICT: changes_requested

# W17 production-readiness-closeout：第 1 轮评审

评审基点：main / HEAD `2f65e74`，范围为当前未提交 W17 改动。只读评审，唯一写入为本报告；未修改源码、测试、扫描产物与根目录架构文档，未提交或 push。

## 需修复的问题

### P2：终止失败被前端标记为“会话已终止”，现有测试反而锁定了错误判断

- 位置：`web/app.js:414`、`web/app.js:210`；测试 `tests/web-session-end.test.ts:52`、`:60`。
- 失败场景：owner 确认结束会话后，网关因磁盘满/权限等原因无法写入终止意图。服务端 `src/gateway/server.ts:1325` 按既有语义关闭 4003，原因是“会话终止未完成：终止意图未落盘、工作区 PVC 未释放”。前端只用 `code === 4003 && endingSession` 判定成功，再无条件加上 `labels.sessionEnded`。
- 独立复现：通过 Node VM 执行当前 `web/app.js`（使用真实 view-model/ui-model/labels/pending-queue 模块，模拟 DOM/WebSocket），依次触发 owner 点击确认与上述关闭事件，实际横幅为 **“会话已终止：会话终止未完成：终止意图未落盘、工作区 PVC 未释放”**。此时 PVC 保留，重启后还可按未终止恢复，不能显示终止成功。
- 同一判断还不能保证注释所说的“撤权不误报”：只要本页曾发送 end，随后收到撤权类 4003，也会加上成功前缀；`control:error` 分支没有清理该等待标记。
- 六项新增测试全部是读文件后的正则断言，没有实际点击、收帧、关闭或渲染。`:55` 和 `:62` 正在要求上述错误实现存在，因此测试全绿不构成失败处理的行为证据。
- 建议：将“已请求终止”和“终止完成”分开；仅明确成功关闭显示成功，失败关闭直接显示失败原因，其他 4003 保持断开语义。补执行生产代码的行为级测试：owner/非 owner、取消/确认、断连不发送且不入队、成功关闭、意图写失败、释放失败错误帧、撤权关闭及恶意原因串按纯文本渲染。无需新增依赖，可沿用仓库 SW 测试的 VM/模拟对象方式。

## 非阻断 P2 文档问题

### P2：W16 历史门禁与演练的引用需要明确固定到提交

- 位置：`docs/operations/production-readiness.md:19`；`docs/implementation/sandbox-workspace-pvc.md:92`；`docs/implementation/production-readiness-closeout.md:38`。
- 当前日期目录已覆盖为 W17 `8c478060…`，W16 演练 `docs/k8s-e2e/evidence/20261109-212116-05578/MANIFEST.md:6` 仍绑定 registry digest `73f82432…`。直接沿当前工作树的扫描目录读取，已不能重建 W16 声称的三方绑定。
- 但历史证据并未丢失：独立读取 `git show 2f65e74:docs/supply-chain/2026-11-09/run-metadata.json` 得到 `7deb8f9c9c396c103f9116dbaefc3c3a373f9ad943c5a58822d465c30764b72a`，同提交仍有旧 SBOM/Trivy/门禁简表，W16 round-5 报告记录该 ImageID 与 `73f82432…` 的对应关系。因此不裁定为新镜像未扫描，也不要求重跑 W16 集群演练。
- 建议：明确写“W16 演练与扫描绑定见 `2f65e74:docs/supply-chain/2026-11-09/`；当前目录仅为 W17 新构建扫描，该构建未跑集群演练”。也可改为按构建/批次独立目录并保留旧目录；固定提交引用已足够，不强制重复保存产物。

### P2：handoff 中“CRITICAL 0”未区分 npm 与整镜像结果

- 位置：`docs/handoff.md:71`。
- 新增“npm 真修复后 CRITICAL 0”紧接镜像门禁描述，容易被读成镜像零 CRITICAL。当前及 W16 的 `summary.md` 均明确 control-plane **CRITICAL 1**，为有效豁免的 `CVE-2023-45853`；门禁 PASS 不等于零发现。
- 建议：限定为 npm 工具链漏洞已消除，并列出“控制面 CRITICAL 1（豁免）、有效豁免命中 4”，或删除没有清晰目标限定的“CRITICAL 0”。

### P2：仍有两处“意图写失败资源未动”的旧注释

- 位置：`src/gateway/server.ts:2695`、`:2822`。
- 注释仍称终止意图写失败“资源未动”，与本包正确修订的“停执行并清理 Pod、PVC 保留”不一致。
- 建议：同口径替换；仅注释，不影响本轮服务端行为结论。

## 已核实的通过项

- `server.ts` 改动仅注释及一条审计 summary，没有改变控制流、调用或授权。实现记录主段与 §5.8 已正确说明意图写失败时停执行、清 Pod、保留 PVC、不摘表、保持终止闸；上述两处旧注释仍需收尾。
- 服务端授权边界仍在 `src/gateway/server.ts:2826`，逐命令要求 owner；实际 session-end 服务端测试包含 editor 拒绝与无释放副作用。前端 owner 显示、其他角色隐藏，断连禁用；隐藏属于 UX，不构成服务端授权替代。
- VM 探针实测取消确认发送 0 条，确认发送恰好 `{"type":"session.end"}`，待发队列长度 0；断连后点击未增加发送或队列。服务端错误帧走 reducer 的 error 展示路径，原因串通过 `node()` 的 `textContent`，未新增 HTML 注入 sink。
- `sw.js` 缓存名已从 `3a4adc820cbe` 改为 `43c6e0cfa5da`；实际内容摘要绑定测试通过。
- README、handoff 缺口表及 §10.2 的主要修订与 dirty 快照、保护路径、游标恢复、W9 队列、W13/W15/W16 本地实证相符。生产 IdP/CNI/存储/gVisor、真实模型与计费、DLP 真实流量和 soak 残余仍披露，没有将本机演练等同生产放行。
- progress 差异为局部字段更新；实测文件等于 `JSON.stringify(parsed, null, 2) + "\n"`，保持 2 空格及末尾换行，无字段重排。
- 生产清单含要求的 12 项，每项均有状态、指针、解锁条件和责任方；所有 Markdown 本地指针存在，所列提交号均可解析且主题对应。混合项使用 done-local 并明确列出外部缺口，汇总仍列 external_blocked；不据此认定生产已完成。vendor partial、workspace PVC 不在网关备份范围和 S7 单实例限制仍披露。
- 独立 Docker inspect：控制面 `sha256:8c478060401eaf0c2f64785b9f233ab87ee66f3ca26ce018d16f44a243e566bc`，RepoDigests 空；沙箱 `sha256:548c1d216851c76ad1ecf086f124153ca3c56e848896cbdd10ba58e5f701b991`，registry digest `f10a7040…`。均与当前 run-metadata 及各 Trivy `Metadata.ImageID` 一致。控制面 local-build 口径准确，不能与 W16 registry digest 混用。
- 对当前报告独立重算漏洞门禁，结果 **PASS / 失败数 0 / 豁免命中 4**；四条 allowlist expiry 均为 `2027-02-06`。本轮没有重新生成扫描产物或运行集群演练。

## 有界验证

- `timeout 600 npm run typecheck`：exit 0。
- `timeout 600 node --test --test-timeout=60000 tests/session-end.test.ts tests/sandbox-workspace-pvc.test.ts tests/web-session-end.test.ts tests/web-pwa-sw.test.ts tests/web-injection.test.ts`：**72 pass / 0 fail / 0 skip**。
- `timeout 600 node --test --test-timeout=60000 tests/web-pwa-policy.test.ts tests/web-h5-ui-model.test.ts tests/web-rich-queue.test.ts`：**30 pass / 0 fail / 0 skip**。
- `timeout 600 node scripts/image-supply-chain-gate.ts`，传当前三个报告、allowlist，summary 输出 `/dev/stdout`：PASS，无产物改写。
- `timeout 600 node --input-type=module` 内存行为探针：复现上述失败横幅，并验证确认/取消、角色显隐和断连不入队。
- `git diff --check`：exit 0；未运行全量长测。结束时确认测试未遗留 `web/escaped-test-link.txt` 或 `.tmp-*`；原有未跟踪文件保持原状。

结论：无 P1。前端失败状态误报及行为测试缺失属于需修复 P2，故本轮 changes_requested；单独的文档措辞和历史引用问题不构成阻断。
