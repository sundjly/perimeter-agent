VERDICT: approve

# W17 production-readiness-closeout：第 3 轮评审

基点：main / HEAD `2f65e74`；范围：当前未提交 W17 包及 r2 修复。只读评审，唯一主动写入为本报告；未修改源码、测试、扫描产物或根目录架构文档，未提交、未 push。

## 问题与结论

未发现需修复的 P1/P2。round-2 的阻断 P2 已修复，W17 可以作为一个包提交；根目录原有未跟踪架构文档不属于本包，应排除。此结论是代码包评审通过，不代表生产环境放行。

## 核实结果

- `web/app.js:436` 成功仅接受 `reasonText === SESSION_END_OK_REASON`，常量精确为“会话已终止”，与 `src/gateway/server.ts:1344`、`:1374` 成功收尾一致。`:2763` 终止闸实际拒绝原因“会话已终止（终止中/已终止），拒绝命令（固定类别）”不再显示完成横幅；保持已断开、不重连。失败仍按“会话终止未完成”前缀识别，`:1325` 意图写失败原因原样显示；`:2828` 释放失败错误帧与重试路径通过。
- `tests/web-session-end.test.ts:272` 新增用例先确认发送 end，再注入上述真实终止闸原因。该文件 14 例中 12 例动态 import 工作树真实 `app.js`，执行点击、收帧、关闭及渲染；另 2 例为 HTML/labels 接线守卫。原因串经人工逐字核对与服务端一致，前端测试没有直接启动服务端；独立运行的 `session-end.test.ts` 覆盖真实网关终止窗口和拒绝行为。
- 独立负控全程只在内存中进行：通过 Node `registerHooks` 将加载中的成功精确判定替换为旧 `startsWith`，保持磁盘源码及测试不变。14 例得到 **13 pass / 1 fail**，唯一失败为新增终止闸用例（`:283`，“不得显示终止完成横幅”断言），exit 1；与实现记录 §7 的负控记录一致。正常源码运行该文件 **14 pass / 0 fail**，证明用例能检出旧问题。
- `web/sw.js` 缓存串为 `perimeter-shell-04f89e5fc1c0`；独立运行外壳内容 SHA-256 绑定测试通过。
- Docker inspect 当前控制面 **ImageID `sha256:afe1dfa08aac3286fb19107f8dd8ba0591f3634a706dfe60c116015134a49f01`**，与 `run-metadata.json` 及控制面 Trivy `Metadata.ImageID` 完全一致；RepoDigests 为空，local-build 口径准确。沙箱 ImageID `sha256:548c1d216851c76ad1ecf086f124153ca3c56e848896cbdd10ba58e5f701b991` 及 registry digest `f10a7040…` 亦与记录一致。
- 对当前三个 Trivy 报告和 allowlist 独立重算门禁：**PASS / 失败数 0 / 豁免命中 4**。控制面仍为 CRITICAL 1（有效豁免），不是镜像零漏洞。实现记录 §7 记载最终镜像 container-smoke 为 SMOKE-PASS；本轮未重新构建、复扫或运行容器冒烟及集群演练。
- W16 历史演练扫描固定引用 `2f65e74:docs/supply-chain/2026-11-09/`，与当前 W17 构建扫描区分；生产清单保留真实 IdP、生产 CNI/存储/gVisor、真实模型账单、DLP 流量基线及 24h soak 等外部条件。服务端差异仍限注释与审计文案，未改协议或控制流。progress 保持 2 空格缩进及末尾换行。

## 有界验证

- `timeout 600 npm run typecheck`：exit 0。
- `timeout 600 node --test --test-timeout=60000 tests/web-session-end.test.ts tests/session-end.test.ts tests/sandbox-workspace-pvc.test.ts tests/web-pwa-sw.test.ts tests/web-injection.test.ts`：**80 pass / 0 fail / 0 skip**。
- `timeout 600 node --test --test-timeout=60000 tests/web-pwa-policy.test.ts tests/web-h5-ui-model.test.ts tests/web-rich-queue.test.ts`：**30 pass / 0 fail / 0 skip**。
- 内存负控使用同样的 `timeout 600` 和 `--test-timeout=60000`；供应链门禁使用 `timeout 600`，简表仅输出 stdout，未覆盖产物。
- `git diff --check`：exit 0。未运行全量长测；实现记录所述全量 1157/0/0 本轮未独立重跑。跑后工作树状态与评审前一致（除本报告外），无新增测试遗留文件，`web/escaped-test-link.txt` 及根目录/web/tests 的 `.tmp-*` 均不存在。
