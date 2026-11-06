VERDICT: changes_requested

审查范围：工作区相对 HEAD 的 k8s-e2e 改动、未跟踪交付、简报 r2/round-3、实现记录 §9 与新归档。仅写本报告；未修改源码或测试，未运行 e2e、kubectl 或变异验证。集群结论来自已有归档，不代表 reviewer 独立复验。

问题列表：

1. **P1 — down 没有检查当前 context，切换集群后仍执行删除。**
   - 文件:行：`scripts/k8s-local-e2e.sh:1835`、`:1852`；错误记录：`docs/implementation/k8s-e2e.md:232`。
   - 问题：up/test 调用 `require_context`，down 没有。down 比较的是 state.context 与常量 CTX，两者正常情况下恒为 orbstack，未比较 `kubectl config current-context`；并且核验前已经停止 port-forward、删除 pid 文件。
   - 失败场景：成功 up 后切到其他 context 再 down，仍会通过显式 `--context orbstack` 删除演练资源及最终状态，而不是按要求拒绝并保留现场。显式 context 避免了删错集群，却未实现简报要求的“不删任何东西”。
   - 建议修复：down 在任何变更前校验当前 context、state.context 与固定允许 context；不匹配非零退出并保留完整状态。补实际切换 current-context 的负控，不能只伪造 state.context。

2. **P1 — 首个 stage 写入前失败，down 仍因 pipefail 提前退出，无法清理部分 up。**
   - 文件:行：`scripts/k8s-local-e2e.sh:1783`、`:1855`；同类读取 `:1295`；错误记录：`docs/implementation/k8s-e2e.md:233`。
   - 问题：最小 state 没有 stage；归档中的 `stage_now=$(grep ... | tail ... | cut ...)` 仍无容错。grep 无匹配退出 1，经 pipefail/set -e 使 down 在删除资源之前退出。记录声称“已改为 || true”，当前文件没有该修复。
   - 失败场景：registry 的 docker run 已创建容器但启动失败，或创建后被中断，尚未追加 `stage=registry`。随后 down 在 archive_evidence 读取 stage 时退出，容器与 state 持续残留。
   - 建议修复：初始 state 写明确 stage，且读取缺失 stage 能按 unknown 继续清理；补首个 stage 之前失败的演练。同步更正记录与 progress，不能用 stage=secrets 的演练替代此分支。

3. **P2 — 失败清理保留含私钥的 render，却宣称恢复状态“不含秘密”。**
   - 文件:行：`scripts/k8s-local-e2e.sh:729`、`:1914`、`:1928`；记录：`docs/implementation/k8s-e2e.md:243`。
   - 问题：render/mocks.yaml 含 base64 编码的完整 IdP 私钥及 mock SCM Basic 凭据。归档不齐全时仅删除 secrets，render 被条件分支保留；资源删除/归属检查中途 fail 时更直接退出，连 secrets 清理也不会执行。
   - 失败场景：up 在 mocks 后失败，或必需 transcript 缺失，down 即使成功删除集群资源，也留下可解码私钥的 mocks.yaml，并输出“E2E_ROOT 保留（不含秘密）”。namespace 删除超时同样留下秘密。
   - 建议修复：所有清理失败出口都执行秘密清除，render 应视为含秘密目录无条件删除或可靠脱敏；恢复只保留最小 state 和脱敏日志。删除失败如实报出，不能仅清空 values.txt 就保证其余秘密消失。

4. **P2 — driver 的认证和 CSRF 请求没有超时，错误收尾仍不覆盖挂起请求。**
   - 文件:行：`scripts/k8s-local-e2e.sh:444`、`:482`、`:489`、`:498`。
   - 问题：httpJson 没有请求期限；240s 计时器直到认证、CSRF 完成并创建 WebSocket 后才启动。认证 401 负控只证明返回错误的情况，不能证明超时收尾。
   - 失败场景：端口转发仍接受连接，但 /auth/session 或 /auth/csrf 不结束响应，driver 永久等待，attempt JSON 不落盘，test 也无外层有界退出。
   - 建议修复：在首个网络操作前启用统一期限，或给每次 HTTP 请求设置会销毁请求并 reject 的有界超时，统一经脱敏 finish 落盘；补接受连接但不响应的认证/CSRF 负控。

5. **P2 — 必需 transcript 被 Git 忽略，当前交付不能持久保存完整证据。**
   - 文件:行：`.gitignore:2`；引用：`docs/k8s-e2e/evidence/20261106-151546-15827/MANIFEST.md:11`。
   - 问题：up-transcript.log/test-transcript.log 在当前磁盘确实存在，能够核对最终 31 PASS/0 FAIL/4 SKIP；但二者未跟踪且命中 `*.log`。`git check-ignore` 确认两者均被忽略，`git ls-files` 均无结果，普通 git add 不会交付它们。
   - 失败场景：协调者正常提交当前改动后，干净 checkout 再次缺少 MANIFEST/实现记录声称齐全的必需 transcript，重现 round-2 的证据缺口。
   - 建议修复：给脱敏归档日志增加精确例外，或改用不被忽略的扩展名并更新引用；提交前核对必需证据均进入待提交文件集。

核对结果：clone 日志已先脱敏后截尾；外部预建 Pod+repoUrl 已拒绝；Session 成功审计依赖 cloneVerified，相关测试有真实正负断言。现存归档含 8 份只读错误 stderr、普通文件写入对照、逐目标网络变异结果和认证失败 attempt；metadata 如实 UNKNOWN。§9.8d 已明确 45s 重试无自然成功样本，未将推断写成已验证保证。凭据模式只读扫描未命中私钥明文、未脱敏 x-session 长凭据或 Bearer 长凭据；该扫描不等同于持有原始随机值的完整核验。

独立验证：`npm run typecheck` 退出 0；四个改动测试文件以 `node --test --test-timeout=60000` 运行，98 pass / 0 fail / 0 skip；`npm test` 退出 0，1049 pass / 0 fail / 0 skip（133s）。现有测试通过不覆盖上述脚本失败分支；未做改坏验证，以遵守只读审查约束。
