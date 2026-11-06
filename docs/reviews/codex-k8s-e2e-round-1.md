VERDICT: changes_requested

审查范围：当前工作区相对 HEAD 的 k8s-e2e 改动及未跟踪交付文件，对照 common.md、w13-all.md 和既有实现。全程未修改源码或测试文件，未执行集群变更，也未自行进行变异验证。仅写本报告。

问题列表：

1. **P1 — clone 成功的代价是整个会话永久失去保护路径的 OS 写保护。**
   - 文件:行：`src/deploy/pod-template.ts:97`、`src/gateway/execution-backend.ts:821`；相关测试 `tests/pod-template.test.ts:123`；记录 `docs/implementation/k8s-e2e.md:49`、`docs/implementation-progress.json:71`。
   - 问题：repoUrl 非空即删除全部 initContainers 和全部 subPath 挂载，随后 `Session.#clone` 只 clone 和写审计，没有补保护的步骤。只读根不保护可写 workspace emptyDir。Docker 在 `execution-backend.ts:525` 明确采用先宿主 clone、再派生只读挂载，已经不存在所谓同款 repoUrl 让位门控。当前新增测试会在移除保护时通过，验证的是降级发生，而非安全属性成立。文档的“同源、非放宽、已收口”及 progress 删除缺口记录不符合实现。
   - 失败场景：正常 repoUrl 会话启动后，bash 重定向可改 `AGENTS.md`、`.git/config`、`.github/workflows/*` 等。策略引擎不检查 bash 内部路径（`src/policy/engine.ts:59`），所以现有路径规则不能替代这些已删除的只读挂载。
   - 建议修复：在 agent 工具可运行前完成 clone 和保护，例如受信任 init 阶段 clone 到共享工作区，再启动带只读 subPath 的 agent；妥善安排代理 grant 投递及清理。未完成前应拒绝该生产组合，并明确记录安全缺口，不能将删除保护称作收口。补真实 clone 后通过 bash/python 写保护文件失败、普通文件写成功的正负对照测试；只移除指定初始化组件，勿无差别删除自定义模板的所有 init/subPath。

2. **P1 — up/down 会删除或覆盖并非本次演练创建的资源。**
   - 文件:行：`scripts/k8s-local-e2e.sh:33`、`:668`、`:738`、`:782`、`:1193`。
   - 问题：使用固定的生产 namespace `perimeter` 和固定 probe namespace，无存在性/归属检查。up 会先删 probe namespace、apply 到已有生产 namespace、删除同名 Secret/mock Pod；down 无条件删除两个 namespace。校验 context 不能证明这些资源属于脚本。registry 同样可被复用，却在 down 按固定容器名删除。
   - 失败场景：用户的 orbstack 已有 perimeter 部署，运行演练会覆盖凭据和工作负载，down 随后删除原有 PVC 及其他业务资源；只运行 down 也会触发删除。违反“不动集群其他内容”。
   - 建议修复：使用独立演练 namespace 并一致渲染 namespace 引用，记录本次创建的资源及 owner 标识；遇到非本脚本拥有的 namespace/容器立即拒绝，down 仅清理核验归属后的资源。异步删除不能作为 PV 已回收、无残留的证明。

3. **P1 — 网络负控不能证明 NetworkPolicy 执行，且未完成控制面矩阵。**
   - 文件:行：`scripts/k8s-local-e2e.sh:1051`、`:1064`、`:1068`、`:1072`；相关结论 `docs/implementation/k8s-e2e.md:73`、`docs/implementation-progress.json:71`。
   - 问题：公网一次 nc 失败就标记 enforced；metadata 和跨 namespace 探针也把连接失败直接归因于策略，没有无该限制的对照源及已知监听目标。nc 缺失/参数错误、无路由、目标不监听均会输出 BLOCKED。kube-dns Service 的 9153 端口是否实际暴露也未检查。mock-model 到 gateway 的失败同样可能来自源端出口。20 秒等待不是执行层验证。此外只从 sandbox 做公网/metadata/跨 namespace 拒绝探针，没有简报要求的控制面 Pod 对应矩阵。
   - 失败场景：CNI 完全不执行策略，但 metadata 不存在、公网不可达、kube-dns 未暴露 9153，脚本仍可给多项安全 PASS。只放宽控制面的公网出口，当前 test 也不会发现。DNS example.com 成功和模型调用成功不能排除这些假阳性。
   - 建议修复：建立可控监听端及无目标限制的对照源，分别证明目标/探测程序可用，再验证受限源阻断；记录 exec 状态、实际错误和 CNI 沉降结果，无法归因时记 unknown/external_blocked。补 gateway/modelgw/gitproxy 的拒绝面和允许面，验证去掉实际策略后负控变红，再更新文档/progress 的执行结论。

4. **P2 — runtimeClass 回退已经证明 production 存在去掉 runtimeClass 的配置路径，记录却宣称不存在。**
   - 文件:行：`docs/implementation/k8s-e2e.md:47`；实现路径 `scripts/k8s-local-e2e.sh:227`、`:641`，生产入口 `src/gateway/server.ts:2861`。
   - 问题：回退通过 production 的 PERIMETER_SANDBOX_TEMPLATE 接受无 runtimeClassName 的模板，渲染器不会拒绝。此可信配置途径此前即存在，本轮实际使用了它；“production 不提供去掉 runtimeClass 的途径这一 fail-closed 语义未动”并不成立。已有生产入口测试仅证明默认模板漏配 env 时保留 gvisor，未覆盖模板覆盖。
   - 失败场景：生产复制此回退配置后，网关照常启动并创建没有 RuntimeClass 的沙箱，现有测试仍绿。
   - 建议修复：准确区分“默认模板漏配不降级”和“管理员可以覆盖模板取消隔离”，同步更正部署文档/progress；若产品承诺生产绝不允许该降级，则在生产最终 manifest 入口拒绝缺失 runtimeClass，并为本地演练设计明确的受限例外及负控。

5. **P2 — 恢复重试未按退出码或快照过期类别筛选，成功记录可能掩盖其他启动故障。**
   - 文件:行：`scripts/k8s-local-e2e.sh:366`、`:1143`；对应记录 `docs/implementation/k8s-e2e.md:53`。
   - 问题：driver 把任意“clone 失败”都归为快照窗口；shell 没有读取退出码，任何失败都会重试六次。grep 结果被 `|| true` 丢弃。每次 driver 写同一个 JSON，前面失败证据会被覆盖。因此“按固定类别、仅 exit 75 重试”和“第 3 次成功说明 maxStale”超出代码保证。
   - 失败场景：首次认证错误、WS 错误、超时，或 SCM 自身短暂故障，之后成功也会被输出为“clone 撞 gitproxy 快照窗口”。
   - 建议修复：保存实际退出码，仅对有可核对快照过期证据的可重试类别重试，其余立即失败；分尝试保留脱敏证据。暂不改产品自动重试可以接受，但应把首次恢复可能失败及人工重试条件写进运维步骤，不把所有 clone 失败归为 maxStale。

6. **P2 — 原始证据随 down 删除，部分实现记录/运维陈述无法核对。**
   - 文件:行：`scripts/k8s-local-e2e.sh:1198`、`docs/implementation/k8s-e2e.md:63`、`:52`、`docs/operations/deployment.md:160`、`docs/implementation-progress.json:73`。
   - 问题：断言表仅引用临时 logs/，down 对 E2E_ROOT 整目录删除，本次审查该默认目录已不存在，交付中没有脱敏原始日志/归档及完整镜像 digest。“轮换 runbook 本就有重启步骤”也与当前 `s6-runbook.md` §5 不符（只有轮换范围、泄露处置与 token 校验，没有重启步骤）。progress 仍列“kubectl context 未配置”，同时又记载真实集群完成。
   - 失败场景：按交付要求 down 后，审查者无法复核 19 PASS、失败前后证据、重试原因和资源清理结果；运维人员按所引轮换章节操作会遗漏本轮发现的进程重启要求。
   - 建议修复：down 前导出持久、脱敏、无密钥的证据归档，清理 secrets/render 等敏感材料但保留允许核对的日志；记录版本/digest/命令/退出码和明确的清理确认。补齐实际轮换重启步骤，未知的根因明确标为推断，并清除与 W13 实测冲突的旧 blocker。不得用补写摘要替代丢失的原始证据。

补充核对：新增 prepare-protected-files init 当前继承非 root UID/seccomp，显式禁提权、只读根、drop ALL，唯一显式写卷为 workspace；未发现该 init 自身放宽 restricted。渲染器确实替换 init 镜像，既有“无占位符”测试可捕获遗漏。audit CLI 进入镜像的修复与构建上下文白名单一致。新增测试能因删除门控/列表项/COPY 而失败，但这不能证明 clone 后的保护边界成立。

验证：`npm run typecheck` exit 0；`node --test --test-timeout=60000 tests/pod-template.test.ts tests/deploy-manifests.test.ts` exit 0（49 pass / 0 fail / 0 skip）；全量 `npm test` exit 0（1039 pass / 0 fail / 0 skip，133.2 秒）。未复跑 e2e（避免只读审查中写集群及临时驱动文件），实现者所述真实集群结果不视为本 reviewer 独立复验结果。
