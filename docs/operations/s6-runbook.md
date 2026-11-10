# S6 运维 Runbook（本机可执行口径）

- 日期：2026-10-22；依据：`docs/handoff.md` §3.1/§3.3/§9 与 `package.json` 实际入口。**本文不构成企业放行**（真实 CNI/IdP/KMS/DPA/WORM/soak/真实成本/客户具名批准均未闭环）。
- 标记约定：【已实现】＝本仓已有代码入口与测试，命令可直接执行；【人工】＝外部/运维手工步骤，本仓没有自动化，不得用文档勾选冒充完成。

## 0. 入口速查（均为 package.json 实际脚本）

| 目的 | 命令 |
|---|---|
| 启动网关 / 模型网关 / git 代理 | `npm run gateway` / `npm run modelgw` / `npm run gitproxy` |
| 演示（零凭据，mock 模型走真实网关链路） | `npm run demo`（真实模型：`PERIMETER_DEMO_REAL=1`，需 `PERIMETER_MODEL_GATEWAY_URL`、`PERIMETER_MODEL_PROXY_TOKEN`、`PERIMETER_MODEL`） |
| 连接会话冒烟 | `npm run attach -- --session <id> --url http://127.0.0.1:8787 --token demo-token --actor demo@local`（生产用 `--bearer <jwt>`） |
| 全量测试 / 类型检查 | `npm run test:bounded` / `npm run typecheck` |
| 策略生成物再生成（含漂移守卫） | `npm run gen:deploy` |
| 备份 / 恢复 | `npm run backup` / `npm run restore`（见 §4） |
| SIEM 导出 | `npm run export:siem` |
| 本地 soak 压测（W18） | `npm run soak -- --sessions 8 --duration 30m --output docs/soak/evidence/<runid>`（mock 通道；长跑加 `caffeinate -s` 防休眠；参数与判读见 [local-soak-harness](../implementation/local-soak-harness.md)） |
| 审计链校验（W12） | `node scripts/audit-verify.ts --file <audit.jsonl> [--expected-head <sha256>]`（见 §1；W14-r1 起镜像内无 npm，统一用 node 直调；宿主侧 `npm run audit:verify` 仍等效） |
| SBOM 生成（S6） | `node scripts/s6-supply-chain.ts --lock package-lock.json --out <file>`（见 §8） |
| 镜像/vendor 供应链扫描与门禁（W14） | `scripts/image-supply-chain.sh`（见 §10） |

## 1. 审计或磁盘故障【已实现边界 + 人工处置】

- 【已实现】网关侧行为：清理失败不中断后续清理；审计唯一写入者是网关；SIEM 导出走 `npm run export:siem`（白名单字段）。
- 【人工】按 §9 纪律：停止新任务与高风险批准（保留 abort/deny/清理）；**不删审计文件腾磁盘**；扩容/清理由运维执行；恢复写入后核对链头再放流量。核对入口（【已实现，W12】）：`node scripts/audit-verify.ts --file <audit.jsonl> [--expected-head <sha256>]`（调既有 `AuditLog.verify`；退出码 0=通过 / 1=篡改截尾损坏缺失 / 2=参数错误；输出只有链元数据无条目内容；W14-r1 起镜像内统一 node 直调，`npm run audit:verify` 在宿主仍等效）。定期核对**必须带外部锚点的链头**（`--expected-head`），否则验不出整链重写与尾部截断。
- 【人工】磁盘判满：`df -h <stateRoot>`；审计文件路径以部署配置为准（backup 时经 `--audit-file` 显式给出）。
- 【已实现，W12-r2/r3】审计锁为内核级独占锁（`<审计文件>.lock.sqlite`，node:sqlite；判定与 state-lock 同一原语 `src/kernel-lock.ts`）：互斥由内核持有、进程死亡自动释放——**正常崩溃（SIGKILL/OOM）无需人工解锁**，同 Pod 容器重启（hostname/PID 1 不变）与 Pod 重建都直接可取锁（容器冒烟实测：容器外 `docker kill --signal=KILL`（State=exited/ExitCode=137）后 `docker start` 即就绪；两容器同卷同时启动恰一个就绪）。活实例在位时第二实例固定类别拒绝启动（fail-closed），**活锁永远拒绝，不得删锁强拉**。锁文件里 holder 表的 pid/hostname/nonce/startedAt 只是诊断元数据，不参与判定。
- 【已实现，W12-r3】**失锁检测接入写入与健康判定**：AuditLog 在每次 append 前、healthy、checkWritable 都做 stillHeld()（锁文件 inode 比对）——锁文件被外力删除/替换后，本实例粘滞标记不健康并拒绝后续写入（固定类别 AuditLockLostError，唯一恢复=重启）；gateway readyz 据此翻红并拒新工具调用，modelgw/gitproxy 的 /healthz 同样反映审计健康（失锁 503，K8s 摘流）。进程级实测：A 持锁 → 删 A 的锁文件 → B 在新锁文件上取得锁写入 → A 的 append 被拒、healthy=false，链不分叉（verify 通过）。这不豁免「不得删除活实例锁文件」的纪律：删除/替换后的新实例可写、旧实例必拒，但锁文件被删的窗口本身是运维事故，要按事件处理。
- 【已实现，W12-r3】**旧版锁文件升级口径（准确表述）**：旧版 JSON 锁（`gateway.lock`、`<审计>.lock`）对新版**无效**——新版只读 `*.lock.sqlite` 锁库，不读旧文件，旧文件残留**不阻塞**新版启动；backup 已排除新旧两代锁文件（`*.lock`、`*.lock.sqlite` 及 `-journal`）且**绝不自动删除任何锁文件**。升级前提是旧实例已全部停机：**新旧两代锁协议互不互斥**（旧版锁不是内核锁库，新版也不读旧文件），必须从进程/容器/Pod 层确认旧实例全部停止，新版启动成功**不能**证明旧实例已停（W12-r5 勘误）；确认无活实例后旧文件可人工删除，不删也不影响运行（进程级实测：真实旧名残留 → 新版启动成功 → 停机 backup 成功 → restore 成功）。仍需人工的场景只有两类：①新版锁库 `*.lock.sqlite` 本身不是有效 SQLite 锁库（损坏，错误类别 corrupt）——核对无活实例后人工删除；②**存储层不支持 POSIX 锁**（NFS 等，部署约束见 deployment.md §7）——表现为互斥失效或误 BUSY。崩溃重启后仍必须用 `node scripts/audit-verify.ts --file <审计文件>` 核链完整（崩溃可能留下半行，尾部损坏会拒绝启动，见 AuditLog.readLastEntry 注释）。
- 【已实现边界】并发的存活与互斥要分开说：互斥=至多一个实例取得锁（内核保证，实测两容器同时启动恰一个就绪）；瞬时竞争下两方都 BUSY 失败在本地开发机出现过（SQLite 并发怪癖，fail-closed 方向）——此后再次启动必成功有测试覆盖，K8s 对 CrashLoop 的重启会自愈；**真实集群上的表现未验证（external_blocked）**，未加自动重试掩盖。

## 2. 服务就绪与独占锁【已实现】

- 【已实现，W12-r2/r3】stateRoot 单实例独占：第二实例启动失败是**预期行为**，不是故障。锁原语为内核级独占锁（`src/kernel-lock.ts`，锁文件 `<stateRoot>/gateway.lock.sqlite`；backup 复用同一原语——判定=能否取得该锁，取不到=有活实例固定拒，取得后持有到备份结束；**restore 不做取锁判定**，它只接受「新的空目录」并逐文件校验，不与活实例互斥）：活实例在位一律拒绝（无 pid/hostname 推断；锁文件 holder 表只作诊断），进程死亡内核释放锁——崩溃后同卷重启无需人工（容器冒烟：容器外 `docker kill --signal=KILL` 后 `docker start` 即就绪；两容器同卷同时启动恰一个就绪，失败方固定类别 `stateRoot 独占锁由其他活实例持有…拒绝启动`）。锁文件被外力删除/替换时 `/readyz` 翻红（fail-closed）。新版锁库 `*.lock.sqlite` 损坏 → 固定拒，核对无活实例后人工删除；**旧版 JSON `gateway.lock` 对新版无效（不读取、不阻塞启动、不自动删除）**，升级口径见 §1。**正常停止（SIGTERM）释放 stateRoot 锁与审计锁**：同卷重启成功是验收过的行为（进程级测试 + 容器冒烟）。modelgw 预算账本无跨进程锁（SQLite WAL，单写者由部署面 replicas:1+Recreate 保证）；崩溃残留 reserved 在启动时标 `usage_unknown`（§3）。
- 【已实现】ready 前网关自检策略/凭据/模型目录/stateRoot 可写（stateRoot 下的 `.readyz-probe-*` 瞬态探针文件；backup 已排除）。liveness 不依赖模型厂商。
- 【人工】双实例疑议时：先确认同卷上哪些 Pod/容器仍在挂载（`kubectl get pods -o wide`、`crictl ps`），停掉多余实例——**锁由内核判定，不读锁文件内容猜身份，也不得删锁强拉**。锁库 holder 表的 pid/hostname 仅作事后对账参考。

## 3. 未知副作用与预算【已实现接口 + 人工对账】

- 【已实现】unsafe 工具执行意图已落盘的，崩溃恢复为 `interrupted`，**可能已有部分副作用**：不自动重放；操作者查看 callId、意图 hash、工作区 diff 后人工确认。git push 恢复先查远端 ref/commit，不"再推一次"。
- 【已实现】模型预算账本（`src/modelgw/budget-ledger.ts`，WAL+FULL，`BEGIN IMMEDIATE` 原子预留）：上游 4xx→release；5xx/2xx 无 usage/我方中止→`usage_unknown`（保留预留，不写 0，不自动重试）；启动时崩溃残留 reserved 标 `usage_unknown`；`strictBudget=true` 缺 `ledgerFile` 启动即炸。
- 【人工】`usage_unknown` 释放：`reconcile()` 接口已就位但外部对账源未接——拿供应商账单/usage 人工对账后调用释放；一个账本文件只允许一个网关进程写。

## 4. 备份与恢复【已实现，前提＝网关已停止】

```bash
# 备份（能取得 stateRoot 内核锁=网关已停才继续；取不到固定拒；锁库损坏固定拒）
npm run backup -- --state-root <dir> --workspace-root <dir> --out <备份根> [--audit-file <审计文件>]
# 恢复（只进"新的、空的隔离目录"，绝不覆盖既有状态）
npm run restore -- --backup <backup-<时间戳>> --state-root <新空目录> --workspace-root <新空目录> [--audit-file <out>] [--report <file>]
```

- 产物：`state/`（SQLite 经 `VACUUM INTO` 单文件自洽，双侧 integrity_check+行数比对）、`workspaces/`、`audit/<文件>`（给了 `--audit-file` 才有）、`manifest.json`（sha256+大小+每会话 git HEAD/未提交改动/收据数，最后写）。锁文件（新旧两代：`*.lock` 旧 JSON、`*.lock.sqlite` 及残留 `-journal`）与 `.homes`（沙箱 HOME，内含 git 代理凭据）**不入备份**，也**绝不自动删除**；凭据由网关在会话启动时重写。
- 恢复报告解读：`unpushed`（未推送提交数）、dirty（未提交改动，**原样保留，绝不 reset/checkout**）、`outcome_unknown`/非终态收据、`pendingApprovals`——审计未随备份时审批状态如实标 `unknown`（不虚构）。
- 【人工】恢复后先在隔离目录核对报告与抽查文件，再切流量；不得把 metadata 空缺当新 owner（corrupt/quarantined 交运维处理）。
- 【已实现，W15 集群实测（OrbStack，见 docs/implementation/k8s-e2e.md §11 与 docs/implementation/k8s-backup-drill.md）】K8s 下的具体操作步骤（脚本化入口 `scripts/k8s-local-e2e.sh drill`；本地 local-path 实证，生产 storageClass/备份介质仍 external_blocked）：
  1. `kubectl scale deploy/perimeter-gateway --replicas=0` 并等 Pod 真正消失（stateRoot 内核锁随进程终止释放，即备份前提）；
  2. 备份：一次性 Job（控制面镜像、restricted 同款安全上下文、与网关同 UID/fsGroup=10001、只读根、drop ALL、无 SA token、backoffLimit 0）挂 state PVC（stateRoot/workspace/审计同卷）与备份目标 PVC，运行 `node scripts/backup.ts --state-root /var/lib/perimeter/workspaces.state --workspace-root /var/lib/perimeter/workspaces --audit-file /var/lib/perimeter/audit/gateway.jsonl --out /backup`；断言 exit 0 + manifest.json 存在，并在同一 Job 里对源审计跑 `node scripts/audit-verify.ts` 取**备份时点链头**（drain 可能已写入新条目，锚点必须取备份时点而非更早基线）；
  3. 恢复：新建一组空 PVC（布局与生产一致：state/workspace/审计同根），一次性 Job 运行 `node scripts/restore.ts` 到空 PVC（`--report` 落备份 PVC）；随后以备份时点链头为 `--expected-head` 校验恢复后的审计链（锚点一致=逐字节还原）；负控：目标非空（哨兵文件）固定拒 target_not_empty；
  4. 切换：JSON patch 只替换 live Deployment 中 name=state 卷的 claimName 指向 restored PVC（仓库清单不动）→ `scale --replicas=1` → rollout 就绪 + readyz 200；
  5. 校验：同会话 id attach（durable 历史/快照重建）、工作区文件 sha256 逐一对照、Pod 内 `node scripts/audit-verify.ts` exit 0 且 lastSeq ≥ 备份时点值（恢复链续写）。
  - 本地形态偏差（实测，如实记录）：①控制面镜像无 git CLI，备份 manifest 的会话 git 事实优雅降级为 null（不阻塞；生产需要时是携带 git 的部署决策）；②kubectl 流形下沙箱工作区在每会话 workspace PVC 上（W16），网关 PVC 的 workspaceRoot 仅承载元数据（本地实测空清单）；**沙箱内未推送改动仍不在 backup.ts 备份保护范围**——W16 解决的是「删 Pod 不丢改动」（卷随会话持久），卷本身的备份需要**存储层快照**（VolumeSnapshot 等，属部署侧能力，backup.ts 范围不变；生产 storageClass/快照介质 external_blocked）；③local-path 为 WaitForFirstConsumer，新建 PVC 无消费者不 Bound，属正常（随首个消费者调度触发）；④W16-r1：显式终止（session.end）只删沙箱 workspace PVC 并写 durable 终止标记，durable 目录/审计链仍在备份范围——还原后该会话 attach 仍被拒（标记随备份还原）；W16-r1 的 e2e 在 drill 恢复校验**之后**才终止（drill/8.5），备份时点的会话未被终止。

## 5. 凭据轮换【人工为主】

- 范围：模型 key（含 `PERIMETER_MODEL_SCOPED_KEY`，hex/base64 且 ≥32 字节）、git 代理 token、浏览器 token、CLI 凭证。配置都在部署/环境侧，本仓无密钥管理实现——【人工】在 Secrets Manager/KMS 或客户等效方案轮换，**不写仓库/产物/日志**。
- 泄露处置（§9）：隔离入口与沙箱 → 吊销服务与客户端凭证 → 轮换 Git/模型 key → 定位日志/备份/产物暴露面 → 恢复前重跑出口/身份负面测试；**不把泄露的 secret 发给模型排查**。
- 【已实现】scoped token 校验：归属只取自 HMAC 签名（aud/tenant/team/sessionId/exp/jti），静态 token 只归 `defaultTeam`；签名密钥不进沙箱、客户端事件与审计。
- 【必须】轮换后滚动重启控制面进程（gateway/modelgw/gitproxy）：K8s 下 Secret/ConfigMap 更新不会重建未变更 spec 的 Pod，旧进程继续用旧凭据；且**进程级 TLS/CA 缓存使旧进程对新 CA 验签永久失败**（W13 实证：同 Pod 内新起进程一切正常、重启 Pod 立即恢复；根因推断为 Node 在首次 TLS 使用时缓存 CA bundle，未逐项证实）。处置：`kubectl rollout restart deploy/...` 后等 rollout 完成再恢复流量；不重启的轮换视同未完成。
- 网关（Recreate）重建后的首次 clone 可能因 gitproxy registry 快照窗口 fail-closed 拒绝（快照轮询 3s、maxStale 30s）：表现为会话启动失败且 gitproxy 审计 deny 类别为「快照缺失或超过 maxStale」。人工处置（W13-r2 实测更新）：**先等失败会话实例回收（分钟级窗口）再重试同会话**——回收窗口内的同 id attach 不会触发重建（无新 session.start 审计、僵尸快照，实测 4s 后重试得到僵尸实例永不完成；回收后 attach 即触发完整重建链）；仍失败则新建会话。**仅该固定类别的失败可重试**，认证错误/WS 错误等其他失败不得盲试（e2e 脚本已同步 45s 重试间隔）。

## 6. 发布回滚【人工纪律 + 已实现生成物】

- 【人工】发布前记录：镜像 digest、依赖锁（`package-lock.json`）、policy/schema/价格版本；先备份（§4）并 canary。
- 【人工】schema 不向后兼容时：恢复整套一致备份或前向修复，**不是只换旧镜像**；回滚不得放宽授权/出口/审批。
- 【已实现】policy.yaml 变更后 `npm run gen:deploy` 再生成 NetworkPolicy/ConfigMap（两侧均有漂移守卫）；egress 是部署承诺，生成物没有 apply——apply 与真实出口验证在部署侧（真实 CNI 仍未验证）。

## 7. 资源回收边界【已实现语义 + 人工红线】

- 【人工红线】只按稳定 deployment/session label 回收；**不得按模糊名称删除其他租户资源**。
- 【已实现，W16（r2 更新）】沙箱工作区在每会话 workspace PVC 上（名字 `perimeter-ws-<规范化片段>-<16位hex摘要>`，标签 `perimeter.dev/session` + `app.kubernetes.io/name=perimeter-sandbox-workspace`；**归属注解** `perimeter.dev/session-id`（完整原始 sessionId）与 `perimeter.dev/repo-url-sha256` 是复用/释放核验的信任锚）。回收边界：**空闲关闭/网关关停只删沙箱 Pod、保留 PVC**（durable 会话再次 attach 时复用卷，未推送改动不丢）；**owner 发协议命令 `session.end` 显式终止即释放卷**（顺序：先持久化终止意图 terminated.json state=terminating → 核验 session-id 注解后删 Pod/PVC → 转 terminated；r3：意图写失败不删任何资源、**不摘表**——停执行并关闭该会话全部连接（连接关闭原因串「终止意图未落盘、工作区 PVC 未释放」；r4 收窄：停执行仍删 Pod，只有 PVC 未释放），会话仍受空闲回收管理（回收对闸内会话不带释放意图）；**释放失败（意图已在案）时连接保持并向发起者回「释放未确认完成」错误，闸内 attach/重发 end 会自动触发同进程后台重试释放（单飞），成功转 terminated 并关闭残留连接；该会话 durable 标记终止，之后 attach 一律拒绝）；释放用 `kubectl delete pvc --wait=false` + get 轮询确认消失（kubectl delete 默认 --wait 需要无授权的 PVC list/watch 权限，集群实测阻塞，RBAC 不放宽）（r4：确认循环严格墙钟——循环开头查剩余预算，get timeout 与轮询间隔都截到剩余时间，慢 API 不把确认窗口顶穿；前置归属 get 与 delete 受理在本窗口之外另计）；启动失败的会话永不自动删卷（复用场景可能含上一生命周期数据）；新建空卷在启动失败时由后端自行回滚。**遗留 terminating 意图自愈**：attach/重发 end/网关重启发现 state=terminating 时拒绝接入并后台重试释放（删 PVC 前核验 session-id 注解；单飞防并发叠加），成功转 terminated；agent 容器内 git 可用（HOME .gitconfig 含 `[safe] directory = /workspace`，仅此固定挂载点，集群已实测 status/add/commit）。
- 【人工】孤儿/启动失败守卫保留的 workspace PVC **不自动删除**（可能含未推送改动；「会话显式结束即删卷」已由 session.end 产品路径覆盖）。列出：`kubectl --context <CTX> -n <ns> get pvc -l app.kubernetes.io/name=perimeter-sandbox-workspace`（读 `.metadata.annotations["perimeter.dev/session-id"]` 可核完整归属）；按会话核对后删除：`kubectl --context <CTX> -n <ns> delete pvc perimeter-ws-<…>`。删除前先查备份报告/工作区 unpushed 状态（卷不在 backup.ts 范围，删卷即丢未推送改动）。已显式终止会话（sessions/<sid>/terminated.json 在案：state=terminating 表示上次终止未完成——网关会在 attach/重启时自动重试释放并转 terminated，人工无需介入；state=terminated 表示已完成）attach 一律被拒，处置=核对后人工删卷；session.end 只删卷不删 durable 目录与审计链（SIEM 口径），目录清理属运维人工决策。**终止意图写失败**（审计含「终止意图写入失败」）：工作区 PVC 未释放（停执行已删沙箱 Pod）、会话已停执行、该会话连接已按 4003 关闭、本进程内拒绝接入且重发 end 幂等（不重试写）——处置=重启网关（无标记按未终止一致态恢复，资源未删状态自洽）后重新终止，或人工核对后按上法删卷（r3 起该会话仍受空闲回收收束，不脱管）。**释放失败**（审计含「重试释放失败」）：无需人工——attach/重发 end 自动触发重试（核验 session-id 注解不变），恢复后收口转 terminated。
- 【已实现】沙箱容器 `--rm` 收尾、临时目录 finally 清理；会话空闲关闭时关闭 attachment（网页自动重连）。
- 【人工】备份产物按保留策略清理；活跃 stateRoot 内的 sqlite/审计文件一律不手删，停机后走 backup/restore 通道。

## 8. SBOM 与漏洞扫描（S6）

- SBOM 生成【已实现，离线零子进程】：

```bash
mkdir -p scratch
s6_stamp=$(date -u +%Y%m%dT%H%M%SZ)
node scripts/s6-supply-chain.ts --lock package-lock.json --out "scratch/s6-sbom-${s6_stamp}.cdx.json"
```

  产物为 CycloneDX 1.6 JSON；licenses 仅在锁有证据时写；覆盖范围（vendor/镜像/扫描不在内）与仓库 revision 见其 `metadata.properties`。
- 漏洞扫描【人工/协调者执行，需网络；本包脚本不联网、不产漏洞结论】：

```bash
mkdir -p scratch
s6_scan_stamp=$(date -u +%Y%m%dT%H%M%SZ)
sha256sum package-lock.json > "scratch/npm-audit-${s6_scan_stamp}.locksum" # macOS 可用 shasum -a 256
npm --version >> "scratch/npm-audit-${s6_scan_stamp}.locksum"
npm audit --package-lock-only --ignore-scripts --json > "scratch/npm-audit-${s6_scan_stamp}-all.json" # 含 dev
npm audit --package-lock-only --ignore-scripts --omit=dev --json > "scratch/npm-audit-${s6_scan_stamp}-prod.json"
```

- 落盘规范：原始 JSON **原样落盘不编辑**；同目录 meta 记录 UTC 时间、仓库 revision（与 SBOM `s6:repo:revision` 同源）、lockfile sha256、npm 版本、命令原文；结论另写摘要并区分"扫描器报出"与"已核实可利用"；扫描失败/网络不通必须记 `scan_failed`，**不得写"无漏洞"**。
- 范围边界：容器镜像 SBOM/扫描与 vendor 组件 SBOM/注册表匹配已由 W14 `scripts/image-supply-chain.sh` 覆盖（§10；vendor 为具名 partial——注册表匹配只覆盖 manifest 声明的目标包已发布版本，本地补丁差异不在其内）；npm SBOM 本身仍不覆盖镜像。生产侧签名（cosign/KMS）与镜像仓库准入策略仍 external_blocked。
- 当前两份实际扫描及退出码/命令/锁哈希已归档 `docs/s6/evidence/`：全依赖与仅生产依赖均 0 个发现（exit 0）。这是注册表扫描范围内的结果。
- 历史发现 fast-uri 3.1.5（dev ajv 传递，6 条 advisory，记账见 `docs/implementation/s6-local-delivery.md` §6.5）已通过 `package.json` `overrides` 把 fast-uri 锁到 3.1.9（满足 ajv `^3.0.1`，全部 advisory range <3.1.8）后清零；负面验证：钉回 3.1.5 复扫 exit 1 且报出发现。修复与复扫细节见 `docs/implementation/s6-dev-vuln-fix.md`。

## 10. 镜像与 vendor 供应链扫描（W14，发布前门禁）【已实现，可复跑】

```bash
scripts/image-supply-chain.sh   # 退出码 0=门禁通过；非 0=门禁失败或扫描失败（都要处置，不得忽略）
```

- 覆盖：control-plane 镜像、sandbox 镜像、vendor/ 目录；镜像目标产出 CycloneDX 1.6 SBOM（syft）与 trivy 漏洞报告，vendor 目标产出 `scripts/vendor-sbom.ts` 从 `vendor/pi-env/manifest.json` 生成的可核对组件 SBOM（purl+产物 sha256，生成时重算磁盘哈希核对）+ syft 目录扫描 + `trivy sbom` 注册表匹配报告，写入 `docs/supply-chain/<UTC 日期>/`；单文件 >2MB 自动移 `/tmp/image-supply-chain/<日期>/`（run-metadata.json 记录）。扫描工具（syft/trivy）以容器运行且按 @sha256 digest 锁定，宿主不安装任何工具；扫描目标镜像经 docker save 导出 tar 只读挂载，扫描容器不挂 docker.sock（零特权）。工具 digest 与升级流程见 `docs/implementation/image-supply-chain.md` §1。
- **vendor 边界（W14-r1）**：注册表匹配只覆盖 manifest 声明的目标包已发布版本（`@earendil-works/pi-env@1.1.0`）；本地补丁差异、编译产物与 pi-env 二进制不在注册表匹配范围内——vendor 覆盖为具名 partial，不得称闭环。
- 门禁（`scripts/image-supply-chain-gate.ts`）：CRITICAL 或有修复版本的 HIGH → 非零退出；HIGH 无修复版本及以下级别只报告。报告信封必须与 `--target <名>:<image|fs>=<file>` 声明类型一致（SchemaVersion=2/ArtifactType 匹配/仅 fs 允许缺 Results；Severity/FixedVersion 字段损坏拒绝，fail-closed）。例外清单 `deploy/vuln-allowlist.yaml`（每条必填 id/target/reason/expiry；缺字段、日期不是真实日历日期或过期条目使门禁失败）。处置记录见 `docs/implementation/image-supply-chain.md` §4/§9。
- 漏洞 DB 联网下载（trivy cache，默认 `/tmp/trivy-cache`）；离线/下载失败 = 脚本失败，不跳过不写“无漏洞”；DB 版本/更新时间随产物落盘（trivy-db-metadata.json）。
- **发布前【人工】**：跑本脚本并归档当日产物；门禁失败时按简表处置（修复→重建镜像→重扫；不可修→allowlist 附理由与到期日，或如实标未处置风险）；基础镜像 digest 变更须同步 Dockerfile 注释并重建镜像、跑 `scripts/container-smoke.sh` 与沙箱运行验证。首次扫描（2026-11-06）：sandbox 基础镜像升级消掉 OS 包全部 HIGH/CRITICAL；W14-r1 真修复：两镜像最终层删除 npm 工具链（审计入口改 `node scripts/audit-verify.ts`），重扫 npm bundled HIGH 全消，allowlist 由 21 条减至 3 条（kubectl 2 + zlib1g will_not_fix 1，到期 2027-02-06 复核）；新 sandbox 镜像在部署等价限制下通过运行验证与 Docker 集成测试（见 image-supply-chain.md §9）。
- 生产侧镜像签名（cosign/KMS）与镜像仓库准入策略：external_blocked，不伪造。

## 9. 已实现接口 vs 人工外部步骤（总表）

| 已实现（可直接执行/有测试） | 人工外部（未自动化，不得冒充完成） |
|---|---|
| backup/restore 全流程与校验、state-lock 判读、预算账本与 usage_unknown 记账、审计哈希链+verify API、SIEM 导出、gen:deploy 生成物、SBOM 生成、镜像/vendor 供应链扫描与门禁（W14，§10） | 真实集群/CNI 出口验证、IdP 接入与凭证轮换、KMS/WORM/外部审计锚定、DPA 与零留存合同、隔离目录恢复演练、npm audit 执行与结论、镜像门禁失败时的处置决策与发布放行、镜像签名（cosign/KMS）与镜像仓库准入、发布 canary/回滚决策、资源回收审批、soak、成本对账、客户安全负责人具名批准 |
