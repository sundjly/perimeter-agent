VERDICT: changes_requested

# W17 production-readiness-closeout：第 2 轮评审

基点：main / HEAD `2f65e74`；范围：当前未提交 W17 包及 r1 修复。只读评审，唯一写入为本报告；未修改源码、测试、扫描产物及根目录架构文档，未提交或 push。

## 需修复的问题

### P2：成功原因使用前缀匹配，仍把服务端“终止中”的拒绝关闭当作完成

- 位置：`web/app.js:434`；对应服务端 `src/gateway/server.ts:2758`、`:2763`；覆盖缺口 `tests/web-session-end.test.ts:266`。
- 失败场景：owner 发出 `session.end`，后端仍在停止/释放窗口内，页面连接保持且 `endingSession=true`。此时用户再点中止、共享或历史分页等非 end 操作，服务端逐命令终止闸立即关闭 4003，原因是 **“会话已终止（终止中/已终止），拒绝命令（固定类别）”**。该原因以成功前缀开头，前端立即渲染 **“会话已终止”**，但 Pod/PVC 释放尚未确认，之后也可能失败。即使终止意图写入失败、正在停执行的窗口，也可能先命中该关闭路径。
- 服务端实际成功收尾用的是精确原因 **“会话已终止”**（`:1344`、重试完成 `:1374`）；终止闸原因明确同时涵盖“终止中”，不能作为明确完成信号。服务端现有行为测试 `tests/session-end.test.ts:325` 已用挂起释放验证：owner 发 end 后，在释放未放行时发 share，其连接即被闸关闭。这不是假设的新服务端行为。
- 独立复现：仅在内存中复用行为测试的 DOM/WebSocket 模拟，加载工作树真实 `web/app.js`；owner 点击结束后投递上述实际终止闸关闭原因，将成功用例断言改为“不得显示完成”。探针 exit 1，实际 `会话已终止`，预期空横幅。源码与测试文件均未改写。
- 建议：成功仅接受现有明确完成原因的精确匹配（`reasonText === SESSION_END_OK_PREFIX` 即足够，无需改服务端行为）；终止闸拒绝类保持断开语义，或如实显示终止中。补一个“已发 end + 终止闸关闭原因”的真实前端行为用例，断言不出现完成横幅；保留正常成功、意图写失败与释放失败重试覆盖。

## 已核实的通过项

- r1 已修复原来的直接误报：意图写失败 4003 原样显示失败原因，撤权/共享撤销不再仅因曾发送 end 就冠成功语；任何关闭及 `control:error` 都清等待标记。服务端 diff 只有注释和审计文案，未改控制流。
- 新文件共 13 例，其中 11 例通过全局浏览器模拟、唯一查询串动态 import 真实 `web/app.js`，执行实际点击、收帧、关闭和渲染路径；另 2 例为 HTML/labels 接线守卫。角色显隐、取消/确认、断连不发送不入队、正常成功、意图写失败、释放失败帧与重试、撤权及恶意原因纯文本场景均实际执行通过。不是首轮那种仅源码正则断言。
- 独立负控：只在内存中将真实 app 的关闭判定变回“4003 + endingSession 即成功”，其余生产代码与测试断言保持；13 例得到 **10 pass / 3 fail**，红项为意图写失败、请求后的撤权、恶意失败原因串，与实现记录 §6 的负控记录一致。没有在磁盘上改坏源码。
- 文档已明确 W16 演练与扫描绑定 `2f65e74:docs/supply-chain/2026-11-09/`，当前同日目录是 W17 新构建且未跑集群演练。handoff 已限定 npm 工具链 CRITICAL 0，并列控制面 CRITICAL 1（CVE-2023-45853 豁免）与豁免命中 4；两处 server 旧注释已改为停执行、清 Pod、保留 PVC、不摘表和保持终止闸。
- 生产清单覆盖所需 12 项，并保留真实 IdP、生产 CNI/存储/gVisor、模型与账单、真实 DLP 基线、24h soak 等外部缺口。progress 保持 `JSON.stringify(parsed, null, 2) + "\n"` 格式。
- `web/sw.js:22` 为 `perimeter-shell-70b76f2c17eb`，实际外壳内容摘要绑定测试通过。
- 独立 Docker inspect：控制面 ImageID **`sha256:9e8c175c97c917301c8a710fb51218ea32e04aca65ed79da8eae0e791c107328`**、RepoDigests 空；沙箱 **`sha256:548c1d216851c76ad1ecf086f124153ca3c56e848896cbdd10ba58e5f701b991`**。均与 run-metadata 和各 Trivy `Metadata.ImageID` 一致；控制面 local-build 口径准确。
- 对已有三个扫描报告独立重算门禁：**PASS / 失败数 0 / 豁免命中 4**，控制面 CRITICAL 1、HIGH 37，未将 PASS 等同零漏洞。未重新构建、生成扫描产物或跑集群演练；container-smoke 通过记录见实现记录 §6，本轮未重新运行。

## 有界验证

- `timeout 600 npm run typecheck`：exit 0。
- `timeout 600 node --test --test-timeout=60000 tests/session-end.test.ts tests/sandbox-workspace-pvc.test.ts tests/web-session-end.test.ts tests/web-pwa-sw.test.ts tests/web-pwa-policy.test.ts tests/web-injection.test.ts`：**86 pass / 0 fail / 0 skip**。
- `timeout 600 node scripts/image-supply-chain-gate.ts`，传当前三个报告与 allowlist，`--summary-out /dev/stdout`：PASS，exit 0，无扫描产物改写。
- 两个 `timeout 600 node --input-type=module` 内存探针：实际终止闸原因复现误报（断言 exit 1）；恢复旧判定的负控 3 红。探针不写文件。
- `git diff --check`：exit 0。未跑全量长测；测试完成后检查无 `web/escaped-test-link.txt` 或 `.tmp-*` 遗留，工作树原有修改及未跟踪文件保持原状。

结论：无 P1；仍有上述功能性 P2，W17 尚不宜作为完整包提交。其余本轮重点通过；收窄成功原因判定并补对应行为测试后即可复评。
