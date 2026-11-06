VERDICT: changes_requested

审查范围：当前工作区相对 HEAD 的修改与未跟踪交付物；依据 `/tmp/pa-briefs/w12-all.md`、`common.md`。仅写本报告，未修改源码、测试或清单，未执行负面变异。

验证：`npm run typecheck` exit 0；`node --test --test-timeout=60000 tests/deploy-manifests.test.ts` 16 pass / 0 fail / 0 skip；`npm test` exit 0，1013 pass / 0 fail / 0 skip，132.26 秒。以下失败场景来自静态调用链核对，未冒充容器或集群实测。

问题列表：

1. **P1 — deploy/control-plane.Dockerfile:36：复制 vendor 不等于安装 pi-env 补丁。**
   - 问题：镜像先 `npm ci --omit=dev` 安装原版依赖，之后仅复制 vendor，整个 Dockerfile 没有调用 `applyPatch`；package.json 也没有安装补丁的生命周期脚本。
   - 失败场景：gateway 健康探针可通过，但第一次 kubectl 远端会话进入 `src/runtime/execution-env.ts:56` 的 `verifyPiEnvPatchInstalled()` 时，安装态为 original，被明确拒绝，无法打开会话。
   - 建议修复：在构建期复制 vendor 后通过既有补丁 API 应用并验证安装态为 patched，保持运行期只读；增加镜像内补丁核验与远端环境正控，不能仅以健康探针作为会话可用证据。

2. **P1 — src/gateway/server.ts:2878：gitGrants 装配遗漏 repoUrl，生产会话必然被拒绝。**
   - 问题：新增入口传入 gitGrants，但整个启动块没有配置 `GatewayConfig.repoUrl`；清单也没有 `PERIMETER_GIT_REPOS` 的登记配置。
   - 失败场景：按清单配置 gitGrants、补全 IdP 组映射后，授权用户创建会话仍会在 `server.ts:1358` 调用 `scmGrantRepo(undefined, ...)` 返回 null，报“repoUrl 未配置或未在 gitGrants.repos 登记”。即使手动补登记环境变量，repoUrl 仍无接线入口。
   - 建议修复：补服务端可信 repoUrl 配置、对应仓库登记与部署说明，启动期验证组合完整；以真实入口进程验证授权用户能创建并使用 scoped git 会话。

3. **P1 — deploy/control-plane.yaml:470：registry 服务地址与 gateway Host 白名单不匹配。**
   - 问题：gitproxy 访问 `http://perimeter-gateway:8787/internal/git/registry`，gateway 的 `PERIMETER_ALLOWED_HOSTS` 只有 `gw.example.invalid:8443`。gitproxy 的 registry fetch 仅设置 Authorization，不覆盖 Host；gateway 在路由 registry 前先检查 Host（`server.ts:1604` 附近）。
   - 失败场景：每次轮询均返回 421，gitproxy 永远没有有效登记快照，所有生产 git grant 请求被拒绝；`/healthz` 仍可返回 200。
   - 建议修复：将精确的内部 service Host 纳入可信配置或提供明确的内部 Host 接线，保留外部 Host 守卫；测试实际 registry 轮询成功及错误 Host 被拒绝。

4. **P1 — src/modelgw/server.ts:996、src/gitproxy/server.ts:1138：退出未关闭入口自身创建的 AuditLog，持久卷重启后被遗留锁阻断。**
   - 问题：两个入口用 `AuditLog.open()` 打开日志，SIGTERM 后仅调用服务 `close()` 就 `process.exit(0)`；两个服务的 close 都不关闭 audit。只有 `AuditLog.close()` 才移除 `.lock`。
   - 失败场景：镜像 entrypoint 使用 exec，Node 为容器 PID 1；第一次正常停止留下内容为 1 的锁。下一容器挂载同一 PVC 后，`acquireLock()` 对 PID 1 的存活检查命中新进程自身，拒绝启动。现有“SIGTERM exit 0”冒烟未检查同卷再次启动。
   - 建议修复：入口持有 audit 实例，在服务停止后显式关闭并释放锁；同时明确处理容器崩溃遗留锁的安全恢复方案，增加同卷停止→重启验证。

5. **P1 — deploy/control-plane.yaml:323、deploy/control-plane.yaml:437：两个持久单写服务仍使用默认 RollingUpdate。**
   - 问题：modelgw/gitproxy 都挂载同一持久审计文件，modelgw 还共享单实例预算账本，但仅 gateway 配置了 Recreate。ReadWriteOnce 允许同节点多个 Pod 挂载，不是单 Pod 锁。
   - 失败场景：更新镜像时，默认 maxSurge 会先起新 Pod；新实例因旧实例持有审计锁而启动失败，旧 Pod 又因新 Pod 未 Ready 而不能退出，滚动更新停滞。跨节点还可能先遇到卷多重挂载阻塞。即使修复问题 4，该更新问题仍存在。
   - 建议修复：两个服务也显式采用单实例 Recreate，并加入相应清单断言；文档不应把它们称作可无状态滚动回滚的服务。

6. **P1 — src/gateway/server.ts:2844：缺省 runtimeClass 环境变量会静默移除模板的 gVisor 边界。**
   - 问题：`process.env.PERIMETER_SANDBOX_RUNTIME_CLASS || null` 将“未设置”也转成 null；`renderPodManifest()` 对 null 明确删除模板的 `runtimeClassName`，而模板默认是 gvisor。
   - 失败场景：操作者通过新入口配置 kubectl 后端但漏配该变量，生产仍可启动，之后创建的 Pod 自动使用集群默认 runtime，而非保留 gVisor 或明确失败。这违反不放宽既有隔离边界和配置错误不得静默降级的约束。
   - 建议修复：未设置时保留模板默认值或启动拒绝；降级只能由明确、受约束的部署配置表达，并覆盖遗漏变量的进程级负测。

7. **P1 — deploy/control-plane.yaml:554、deploy/control-plane.yaml:591：NetworkPolicy 放行面不满足“只放必要流向”。**
   - 问题：gateway 入站 8787 未指定任何来源；三服务外联均允许除少数地址段外的全部 IPv4 443；DNS 也允许 kube-system 全部 Pod 的 53 端口。modelgw 注释“只放已批准上游”与实际 CIDR 不符。
   - 失败场景：任意 namespace 的 Pod 可直接访问 gateway；控制面可向任意公网 HTTPS 目的地址出站。应用 hostname allowlist 无法提供独立网络层目的地址限制，已有代码也明确不宣称防 DNS 重绑定。标记真实 CNI external_blocked 不能使这些已知宽放规则成为最小权限。
   - 建议修复：默认使用拒绝或必须人工替换的精确 ingress、resolver、IdP/SCM/模型目的端点规则；需要 FQDN 扩展时明确选择部署配置，未配置前不得默认放通公网。同步修正文档和 progress 的边界描述。

8. **P2 — tests/deploy-manifests.test.ts:176、tests/deploy-manifests.test.ts:214：断言标题覆盖范围大于实际验证，新增生产入口无对应进程级回归。**
   - 问题：网络断言只检查 policyTypes 与特定 JSON 子串，添加 `ingress: [{}]` / `egress: [{}]` 仍可通过；“缺配置走 fail-closed”仅检查 YAML 的 mode。restricted 检查只遍历普通 containers，未覆盖 initContainers 或容器层覆盖 Pod 安全字段的情况。凭据 env 测试也只核对已经存在的 secretKeyRef 名字，改成明文 value 会跳过检查。
   - 失败场景：上述安全属性被改坏后测试仍绿；删除新入口的生产守卫或造成问题 1–6 的装配错误，也不会被这 16 项测试发现。已有 lifecycle 进程测试不能覆盖这次三入口新增配置组合。
   - 建议修复：按真实语义检查允许流向、所有容器及敏感 env；增加三个实际入口的完整配置正控、缺配置/错误配置负控、同卷重启及 registry 联通测试。保留现有能失败的断言，不把 mode 字符串检查当运行时验证。

9. **P2 — scripts/audit-verify.ts:22：参数解析静默忽略重复参数与游离参数。**
   - 问题：`indexOf` 只读取首次 flag；校验循环仅拒绝未知 `--` 参数，没有完整消费 argv。
   - 失败场景：`--file A --file B` 实际只验证 A；`--expected-head <旧锚点> --expected-head <新锚点>` 静默丢弃后者；额外位置参数也不返回承诺的参数错误退出码 2。包装脚本追加新文件或新锚点时可能核验错误对象。
   - 建议修复：严格消费参数，拒绝重复 flag、游离 token 和缺失值；为 CLI 退出码、篡改及带锚点截尾增加进程级测试。

证据与交付说明：基础镜像 digest、kubectl 固定版本/sha256 校验、非 root、普通容器只读根、SA 默认不挂 token、gateway Recreate、RBAC 当前动词集合、审计 CLI 调既有 verify 均有代码依据。`wiring.proxyToken = base.model.token` 对应既有模型代理域，git 凭据另走 gitProxyToken/scoped grant，不能仅因该赋值判定为跨域复用。审计截尾依赖外部 expected-head，runbook 已如实说明。

实现记录的 9 组负面变异与本机容器冒烟仅有叙述性结果，本轮没有重做，不能独立确认历史执行；所列 N1–N9 从断言逻辑看能够触发失败。文档中的 modelgw/gitproxy 命令仍包含省略号和不匹配引号，不是可直接复跑的完整证据；“httpGet 不能自定义 Host”也不准确，Kubernetes 探针支持 httpHeaders。建议保存脱敏的完整命令、退出码和输出，并修正说明。progress 的本轮测试计数得到复核，但“最小网络放行/生产装配完成”的表述应在上述问题修复前收窄。

未跟踪的 `pi_durable_flutter_collaborative_architecture.md` 与本工作包无关，未作为交付证据；真实集群、CNI、IdP/KMS、镜像扫描等仍属未验证边界。镜像构建及真实版本来源未在本轮重跑或联网复核。
