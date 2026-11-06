VERDICT: changes_requested

审查范围：当前工作区相对 HEAD 的 k8s-e2e diff、未跟踪交付、round-1 报告与简报 r1/round-2 要求。只写本报告；未修改源码或测试，未执行集群操作、镜像重建或变异验证。下述实跑记录仅来自已有归档，不视为 reviewer 独立集群复验。

问题列表：

1. **P1 — up 失败或重复执行会丢失资源归属状态，down 无法清理已创建资源。**
   - 文件:行：`scripts/k8s-local-e2e.sh:883`、`:1088`、`:1646`。
   - 问题：每次启动生成新 RUN_ID，先删除唯一的 state.env，直到所有创建、rollout、JWKS 和 port-forward 成功才写回。down 无 state 时仅列资源并退出 0。owner 校验防止误删，但没有解决失败路径的生命周期。
   - 失败场景：首次 up 在创建 registry/namespace/Secret 后、写 state 前失败，随后 down 不清理。更直接的是成功 up 后再次 up：新 run 删除旧 state，发现 5000 上的旧 registry 不属于新 run 而拒绝，旧部署仍运行且清理状态已丢失。切换 context 后执行 down 的分支（1667–1670）也会在跳过集群清理时删除整个状态目录。
   - 建议修复：任何资源创建前持久化最小 run/owner/资源名状态，逐阶段补充；已有未清理 run 时先拒绝且保留旧状态，或明确恢复原 run。失败和 context 不匹配均保留可恢复的清理状态，down 能核验归属后清理部分完成的 up。

2. **P1 — clone 错误日志先截断后脱敏，截断边界可以破坏凭据匹配。**
   - 文件:行：`src/gateway/execution-backend.ts:992`；传播位置 `src/gateway/session.ts:317`。
   - 问题：`log.stdout.slice(-300).trim().replace(...)` 只匹配仍包含 `//...@` 的 userinfo。git 失败日志可能包含 insteadOf 重写后的代理凭据 URL，这也是该行注释明确处理的输入；但尾部截断落在协议前缀与 @ 之间时，正则无法识别剩余凭据。返回文本随后进入 error 审计及客户端事件。
   - 失败场景：较长的仓库 URL/错误行使最后 300 字符从 `x-session:TOKEN@...` 或 TOKEN 中间开始。短代理 token 可完整残留，长 grant 可泄漏尾部；当前单测没有覆盖此边界。
   - 建议修复：对完整日志先脱敏再截断；最好对已知代理 token 显式替换，并限制可公开诊断类别。补长 URL、截断落入 userinfo、长 grant 的负面测试，确认审计和 WS 中均无凭据或其残片。

3. **P2 — 正常 down 没有销毁临时私钥、凭据及渲染文件，清理确认也可能假报 PV 清零。**
   - 文件:行：`scripts/k8s-local-e2e.sh:1688`、`:1703`、`:1705`；相关说明 `docs/operations/deployment.md:153`。
   - 问题：正常清理路径在 DOWN-DONE 后直接返回，没有删除 E2E_ROOT 或 secrets/render。唯一的 `rm -rf E2E_ROOT` 反而在跳过集群清理的分支。PV 查询/解析失败又通过 `|| echo 0` 被转换为“0 个残留”。
   - 失败场景：本次已有归档宣称 down 完成，但只读检查仍发现 `/tmp/perimeter-k8s-e2e/secrets/idp.key`、`secrets/values.txt` 和 `render/mocks.yaml` 存在；没有读取或输出其秘密内容。API 查询失败也能生成“PV 残留 0”的确认。
   - 建议修复：归档及资源清理成功后删除秘密和渲染目录，最终清理状态目录；清理失败时保留不含秘密的恢复状态。PV 查询失败应标 unknown/失败，不能当作零残留，确认语句只能记录实际完成的动作。

4. **P2 — 交付归档没有声明的完整 transcript，保护路径的 EROFS 结论也未被断言或留证。**
   - 文件:行：`docs/implementation/k8s-e2e.md:116`、`:117`、`:127`；`scripts/k8s-local-e2e.sh:1296`、`:1616`、`:1634`。
   - 问题：归档实际只有 MANIFEST、state 和七份日志，缺少 MANIFEST/实现记录引用的 up-transcript.log、test-transcript.log。归档器会整文件删除命中凭据的日志，却仍无条件声称 transcript 存在。保护写探针丢弃全部输出，只要命令非零便标“EROFS”；没有保存错误类别。现有 Pod JSON 证明挂载规格，driver JSON 证明会话结果，不能替代全部 35 PASS、准入负控、无主资源拒绝和实际写保护错误的原始证据。
   - 失败场景：任一写探针因 exec 故障或其他文件错误失败，也会计为该项保护 PASS；down 归档后仍无法从交付复核完整验收及声称的 EROFS。此前要求的“每项断言原始证据”尚未闭合。
   - 建议修复：在采集时脱敏，保留可核对的命令、退出码、逐项输出及汇总；保护负控校验实际 EROFS/等价只读错误，并给第二工具链配成功写入对照。归档缺必要文件时拒绝宣称证据齐全；重新实跑留证后再同步实现记录/progress，不能补写摘要替代原始证据。

5. **P2 — 网络矩阵宣称的逐目标变异与实际探测不符。**
   - 文件:行：`scripts/k8s-local-e2e.sh:1411`、`:1478`；`docs/implementation/k8s-e2e.md:144`、`:146`。
   - 问题：变异1只验证沙箱到同 ns listener；没有在删除策略时测沙箱到 peer/public。变异2只验证三个控制面到 public，没有测 peer。文档却写上述目标删除策略后“全部可达，恢复后再阻断”。归档 netpol.txt 与代码一致，只能支持实际测过的变异目标。此外控制面负控直接使用 BLOCKED 判 PASS，没有按 ctl_pub/ctl_peer 的对照结果分别门控；probe 也未保留实际 kubectl 退出码。
   - 失败场景：跨 ns 目标在对照完成后失去监听/路由，受限源 ECONNREFUSED 仍通过，而对其他目标的变异不能证明这条连接失败由策略造成；文档会继续宣称它已经逐目标归因。
   - 建议修复：按要求对每个拒绝目标完成同目标的对照、受限探测、放宽后可达及恢复后拒绝，保存退出码与错误；无法归因写 UNKNOWN。至少先删除文档中未执行的“全部可达”结论，并避免无条件输出业务允许面 PASS（1516）。metadata 保持 UNKNOWN 的现有口径合理。

6. **P2 — 外部预建 Pod 模式不再 clone，却无条件记录 clone 成功。**
   - 文件:行：`src/gateway/session.ts:262`、`:266`；`src/gateway/execution-backend.ts:920`、`:922`。
   - 问题：KubectlBackend 仍公开支持无 templatePath、Pod 由外部编排的路径；该路径不启用 repo-clone，也不验证它的退出状态。Session 删除旧 clone 后，仅凭 backend.kind 就追加“repo-clone init，Pod Ready=init exit 0”，甚至不再检查 .git。
   - 失败场景：无 templatePath 的既有用法连接一个 Ready 但工作区为空的 Pod，传 repoUrl；prepare 只等 Ready/cp HOME，Session 不 clone，仍写成功审计。新 `tests/session-host-git.test.ts:118` 的 fake 环境恰好没有任何 clone 证据，却要求这条成功审计，因而不能防止此回归。
   - 建议修复：在该组合没有受信任初始化证据时 fail-closed 拒绝，或让后端明确返回已验证的 clone 结果，Session 据此写审计。补外部 Ready 空工作区的拒绝测试；不要恢复删保护的容器内 clone 回退。

7. **P2 — driver 的认证失败路径引用尚未初始化的 result，丢失该次失败证据。**
   - 文件:行：`scripts/k8s-local-e2e.sh:419`、`:431`。
   - 问题：POST /auth/session 的 catch 在 `const result` 初始化之前访问 result，触发 temporal dead zone 的 ReferenceError。未获取 Cookie 和 CSRF 请求失败同样没有统一写证据路径。
   - 失败场景：JWKS 尚未就绪或认证返回 401，driver 非零退出，但原始 HTTP 错误被 ReferenceError 遮蔽，driver-phase*-attempt*.json 不生成，违反逐尝试保留脱敏证据的要求。不会误重试，但诊断和记录不完整。
   - 建议修复：在首次可失败操作之前初始化结果，统一认证、CSRF、连接及超时的错误收尾与脱敏落盘；补认证失败的 driver 验证。

已闭合/部分闭合核对：默认模板 clone 已前移至受信任 init，agent 的 subPath 未再整组移除；init 继承非 root/seccomp，显式只读根、禁提权、drop ALL，写卷限 workspace/HOME。凭据经指定 init 投递，Pod 生命周期结束应销毁 emptyDir，宿主临时凭据另见问题3。渲染器只按名增删 repo-clone；但仍无条件改写所有自定义 init/sidecar 的镜像（pod-template.ts:101），因此“其他组件一律不碰”不能按字面理解为完全保持其配置。runtimeClass 最终 manifest 门和显式启动告警已有可失败的单测/进程测试。重试已区分退出码并核对新增快照 deny；本轮无自然重试样本的限制已明确，initStatus/argv 单测不等于重试行为测试。runbook 已补轮换重启与快照窗口人工重试，progress 已移除本机 context 未配置 blocker，并保留生产 external_blocked。

验证：`npm run typecheck` exit 0；`node --test --test-timeout=60000 tests/pod-template.test.ts tests/deploy-manifests.test.ts tests/session-host-git.test.ts` exit 0（60 pass / 0 fail / 0 skip）；`npm test` exit 0（1046 pass / 0 fail / 0 skip，133.1 秒）。未为证明缺陷改坏任何源码或测试。测试绿灯不能覆盖上述清理失败路径、日志截断边界及缺失的集群证据。
