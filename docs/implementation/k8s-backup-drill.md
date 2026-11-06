# W15：K8s 上的备份→恢复演练（k8s-backup-drill）

- 日期：2026-11-06；仓库基线：main @ 07b04a3（W14 已提交），工作区含本包改动；执行者：Pi。
- 依据：`docs/handoff.md` §3.3（SQLite/工作区一致备份、恢复到隔离目录、恢复校验）、§7 S3/S6、
  `docs/operations/s6-runbook.md` §4（备份恢复，前提＝网关已停止）、`docs/implementation/k8s-e2e.md`
  （W13 演练框架与 owner/state/证据归档纪律）、`docs/implementation/image-supply-chain.md`（W14-r1
  把审计入口改为 `node scripts/audit-verify.ts`，遗留缺口"k8s-e2e 脚本仅 bash -n 未重跑集群"）。
- 交付概要：`scripts/k8s-local-e2e.sh` 新增 `drill` 子命令（停网关 → 备份 Job → 恢复 Job 到新建空 PVC →
  切换 claimName → scale 1 → 五项校验，含两个固定类别负控）；backup/restore CLI 进控制面镜像
  （.dockerignore + Dockerfile + deploy-manifests 守卫）；以 W14-r1 新镜像完整重跑 `up && test && drill`
  闭合"新审计入口未在集群重跑"缺口。全部断言只写实测。

## 1. 改动清单

| 文件 | 改动 |
|---|---|
| `.dockerignore` | 白名单增加 `!scripts/backup.ts`、`!scripts/backup-common.ts`、`!scripts/restore.ts` |
| `deploy/control-plane.Dockerfile` | COPY 三个备份/恢复 CLI 进镜像（附"容器内补不了文件"注释，与 audit-verify 同型约束） |
| `tests/deploy-manifests.test.ts` | Dockerfile 测试增 3 条 COPY 断言 + dockerignore 测试增 3 条白名单断言（KISS：并入既有 test，净增 0 个测试文件） |
| `scripts/k8s-local-e2e.sh` | 新增 `cmd_drill`（drill/0–9 全流程）、`render_drill_pvcs` / `render_drill_jobs`（PVC×3 + Job×4 渲染，owner 标签齐全）、`wait_job_done`、`drill_ws_hash`；`run_driver` 加 tag 参数（drill 的 phase2 证据文件名带 `-drill` 后缀，不覆盖 test 的同 phase 证据）；`archive_evidence` 扩展（stage=drill-done 时 drill 证据 10 件为必需，stage ∈ {test-done, drill-done} 时 test 证据必需；MANIFEST 增 drill 说明行）；case 分支增 `drill`（采集时脱敏管道同 up/test）；头部用法注释同步 |
| `docs/implementation/k8s-e2e.md` | 顶部 W15 横幅 + 新增 §11（流程、实测结果、缺陷修复、形态偏差、负面验证、external_blocked） |
| `docs/operations/s6-runbook.md` | §4 补 K8s 下五步操作（scale 0 → backup Job → restore Job 到新 PVC → 切换 claimName → scale 1 → 校验）与本地形态偏差 |
| `docs/operations/deployment.md` | §9 补 W15 演练引用 |
| `docs/implementation-progress.json` | S3/S6 的 evidence/missing/nextTask 更新（2 空格缩进+末尾换行，未重排） |
| `docs/k8s-e2e/evidence/20261106-180204-01581/` | 新归档（down 自动产出；旧归档 20261106-160556-22315 已删除替换） |

产品代码（src/）零改动；四个 Pi 包版本、package.json/锁文件未动；无新增运行时依赖。

## 2. drill 流程与实测断言（只写实测）

前提与门禁：`drill` 要求 stage=test-done（必须接在 `up && test` 之后；重复 drill 拒绝，提示先 down）。
owner 标签、state 逐段追加、采集即脱敏、down 统一清理全部沿用 W13 纪律；drill 资源（PVC×3、Job×4）
全部在演练 ns 内，随 down 的 ns 删除回收（本轮 down 实测 PV 归零）。

最终验收实跑（本轮收尾基线，脚本均 exit 0）：

- `up`：镜像构建/推送（control-plane `sha256:57d35e26…`、sandbox `sha256:f10a7040…`，均为当前工作区
  HEAD 构建并经 container-smoke）→ canary fallback → 渲染 apply → JWKS 200 → readyz 200。
- `test`：**32 PASS / 0 FAIL / 4 SKIP**（与 W13-r3 基线一致；test/8 的
  `node scripts/audit-verify.ts` 在网关 Pod 内 exit 0——W14-r1 缺口闭合）。
- `drill`：**11 PASS / 0 FAIL**：
  1. drill/0 基线：会话 w13e2e01 durable 状态与审计在案；lastSeq=17、链头 `efeea5b9…`；工作区清单 0
     文件（sha256 已取，空清单为 K8s 形态如实记录，见 §4 偏差 2）。
  2. drill/1：三块演练 PVC 创建（restored-state 与生产同规格 10Gi）。
  3. drill/2 负控：网关运行中备份 → 固定类别拒绝 `stateRoot 由活实例持有（网关未停止）`（gateway_running），
     Job 日志 + GUARD-RC:1 在档。
  4. drill/3：scale 0 → Pod 真正消失（内核锁释放）。
  5. drill/4：备份 Job exit 0，manifest.json 在案（BACKUP-DIR/BACKUP-MANIFEST-OK 标记行 + sha256）；
     备份时点审计链自洽（BACKUP-AUDIT 行，lastSeq=17）。
  6. drill/5 负控：非空目标恢复被拒（`非空，拒绝恢复（固定类别`，target_not_empty），NEGCTL-RC:1 在档。
  7. drill/6：恢复 Job exit 0 到新建空 PVC；恢复后审计链以备份时点链头为 `--expected-head` 校验一致
     （RESTORE-VERIFY-OK，lastSeq=17 = 备份时点锚点）。
  8. drill/7：JSON patch 仅替换 live Deployment 的 state 卷 claimName → scale 1 → rollout 就绪 +
     readyz 200（切换后 live spec 断言指向 restored PVC）。
  9. drill/8：同会话 id attach durable 恢复（driver phase2-drill exit 0，历史可读）；工作区文件 sha256
     逐一对照一致（diff 空，清单在档）；Pod 内 audit-verify exit 0 且 lastSeq=20 ≥ 备份时点 17（恢复链已续写）。
- `down`：归档齐全（MANIFEST「证据齐全: yes」，含 drill 证据 10 件 + transcript 脱敏核验无残留）→
  registry 容器/ns×3 删除并确认消失 → 关联 PV 归零（查询成功）→ secrets/render/E2E_ROOT 删除；
  `kubectl config current-context` = orbstack；`/tmp/perimeter-k8s-e2e` 不存在；集群无演练 ns/PV。

## 3. 发现的真实缺陷与最小修复（前后证据；不放宽任何安全语义）

| # | 发现（真实集群实证） | 修复与理由 | 修复前 → 修复后证据 |
|---|---|---|---|
| 1 | **backup/restore CLI 不在控制面镜像**：.dockerignore 白名单只放行 pi-env-patch/audit-verify；容器只读根补不了文件，K8s 下备份 Job 直接 Cannot find module（W13 发现 4 的同型缺口，属"backup/restore 需要的文件不在镜像"的简报命中项） | 三文件进白名单 + Dockerfile COPY + deploy-manifests 守卫钉住。理由：这是 K8s 落地 runbook §4 的硬前提，属最小装配修复，无安全语义变化 | 修复前：镜像内无 scripts/backup*.ts（docker run 实证）；修复后：usage 正常输出，演练全链路跑通（evidence logs/drill-backup.log） |
| 2 | **local-path 为 WaitForFirstConsumer**：无消费者 Pod 的新 PVC 永不 Bound，drill 首版空等 `phase=Bound` 180s 超时失败 | 改为创建后仅核验资源存在，Bound 随首个消费者（备份/恢复 Job、切换后的网关）调度触发。理由：这是 storageClass 行为适配，非产品缺陷 | 修复前：`E2E-FAIL: PVC perimeter-drill-backup 未 Bound`（drill 首跑中断）；修复后：drill/1 PASS，Job 消费时正常 Bound（drill/4/6） |
| 3 | **恢复锚点取错时点**：restore 的审计锚点断言首版锚在 drill/0 基线链头；scale 0 的 drain 可能向审计链写入新条目，备份时点链头已前进 → `--expected-head` 必败（首跑 restore Job failed：RESTORE-DONE 后 audit-verify 非零退出）。修复=备份 Job 内采集备份时点链头（BACKUP-AUDIT 行）作为恢复/切换后断言的统一锚点。理由：锚点语义是"恢复后的审计==备份时点的审计"，锚必须取自备份时点本身 | 修复前：drill/6 FAIL（终态=failed，lastSeq 解析失败 vs 基线 16）；修复后：恢复后锚点一致（lastSeq=17）+ 切换后 lastSeq=20 ≥ 17 |
| 4 | **演练脚本断言自身两处缺陷**（drill 脚本非产品）：①负控备份断言误要求 Job 终态 failed，而负控语义是"expect 失败后 Job 成功退出"（succeeded）→ 误报 FAIL；②工作区空清单对照只在 pre 端放行、post 端残留 `[ -s ]` 恒失败且 diff 未落盘 | ①改 succeeded + 固定类别文案 + GUARD-RC:1 三重核对；②对照改纯 diff（0 文件对 0 文件一致即 PASS，diff 文件无条件落盘）。理由：断言必须能失败也能如实通过，不改产品 | 修复前：drill/2、drill/8 误报 FAIL（实现者过程记录，修复前原始日志未归档）；修复后：全部 PASS，drill/8 diff 空在档 |
| 5 | **`$var` 紧跟全角字符吃进变量名**（W13-r1/r2 已知坑在 W15 新增代码复现：`$NEGCTL_PVC；` → unbound variable，drill 两次中断） | drill 新增段 12 处统一加花括号；python 全文扫描 drill 段零残留。理由：既有脚本纪律的延续 | 修复前：`line 2057: NEGCTL_PVC\ufffd: unbound variable`；修复后：扫描零残留，drill 完整跑通 |

## 4. 演练暴露的本地形态偏差（如实记录，不修产品）

1. **镜像无 git CLI**：备份/恢复 manifest 的会话 git 事实（gitHead/unpushed/dirty）在镜像内优雅降级
   （spawnSync ENOENT → null；restore 报告 headMatches=true，证据 logs/drill-restore.log）。不阻塞备份/
   恢复；补齐 git 事实需给控制面镜像装 git（扩大供应链面、需重跑 W14 扫描门禁），不做默认。生产若
   依赖恢复报告的 unpushed/dirty 决策，属部署决策项。
2. **网关 PVC 的 workspaceRoot 实测空清单**：kubectl 流形的代码工作区在沙箱 Pod 的 emptyDir（runbook
   §7 与 handoff 缺口表既有记录），网关 PVC 侧仅 `.homes`（凭据目录，设计排除不入备份）。备份保护的是
   durable state + 审计链 + workspaceRoot 元数据；**沙箱 emptyDir 内未推送改动不在本演练保护范围**
   ——这正是既有缺口的集群实证，Pod 工作区上 PVC 属范围外，维持 external_blocked。
3. **manifest 里会话 workspacePresent=false**：与偏差 2 同源，restore 报告如实呈现（不虚构）。

## 5. 负面验证（改坏→红→手工改回；未用 git checkout/restore/stash）

| # | 改坏点 | 变红证据 | 恢复 |
|---|---|---|---|
| N1 | `.dockerignore` 删 `!scripts/backup.ts` 行 | `timeout 300 node --test --test-timeout=60000 tests/deploy-manifests.test.ts` → 35 pass / 1 fail：`AssertionError: 构建上下文必须含备份 CLI` | cp 备份恢复；cmp 逐字节一致；复跑 36/36 绿 |
| N2 | Dockerfile 删 `COPY scripts/backup.ts scripts/` 行 | 同测试（test-name-pattern Dockerfile）→ 0 pass / 1 fail：COPY 断言失败 | 同上 |
| N3 | drill 三处实跑失败（§3 #2/#3/#4）均为真实集群暴露后按最小修复闭环，修复后 PASS 行在归档中；修复前原始日志未归档，属实现者过程记录（非注入式演练） | 见 §3 各行 | — |

守卫说明：deploy-manifests 的断言在删除实际 COPY/白名单行时变红（N1/N2），证明守卫真实咬合；
非"按构造不可能失败"的断言。

## 6. 测试命令与结果

- `npm run typecheck`：退出 0。
- 改动测试单跑：`timeout 300 node --test --test-timeout=60000 tests/deploy-manifests.test.ts`
  → 36 pass / 0 fail（改动后基线 36 不变：断言并入既有 test）。
- `npm test` 全量：**1096 pass / 0 fail / 0 skip**（与 W14-r1 基线一致，净增 0）。
- 镜像：`scripts/container-smoke.sh`（重建后）exit 0（SMOKE-PASS）；演练镜像为当前工作区构建并在
  `up` 阶段以 digest 推送（control-plane `sha256:57d35e2656…`、sandbox `sha256:f10a704059…`）。
- 集群实跑：`scripts/k8s-local-e2e.sh up && test && drill` 均 exit 0（test 32/0/4、drill 11/0/0），
  `down` 清理确认完整（ns/PV/容器/秘密目录/E2E_ROOT 全清，context=orbstack）。
- `bash -n scripts/k8s-local-e2e.sh`：通过（每次修改后）。

## 7. 未解决风险与 external_blocked

1. **生产存储介质**：本演练在 OrbStack local-path（Delete 回收、单节点、WaitForFirstConsumer）实证；
   生产 storageClass 的加密/快照/备份介质要求与真实集群演练仍 external_blocked（control-plane.yaml
   PVC 注释与 runbook §9 口径不变，不因本包宣称闭环）。
2. **沙箱工作区不在备份范围**（§4 偏差 2）：Pod 工作区上 PVC/快照是独立工作包；本演练如实呈现该缺口。
3. **git 事实降级**（§4 偏差 1）：镜像内 git 事实为 null；生产部署决策项，不在本包强加。
4. 其余生产集群项（gVisor/生产 CNI/多节点/DNS）同 k8s-e2e.md §6.1，维持不变。

## 8. 证据索引

- 归档：`docs/k8s-e2e/evidence/20261106-180204-01581/`（MANIFEST.md 记齐全性；旧归档已替换删除）。
  drill 关键证据：`logs/drill-transcript.log`（全流程 PASS/FAIL 与命令）、`logs/drill-backup.log` /
  `drill-backup-guard.log` / `drill-restore.log` / `drill-restore-negctl.log`（四个 Job 实测日志，
  含固定类别拒绝文案）、`logs/drill-audit-pre.json` / `drill-audit-post.json`（备份前/切换后审计链
  lastSeq 与链头）、`logs/drill-workspace-hash-pre/post.txt` + `.diff`（对照清单）、
  `logs/driver-phase2-drill-attempt1.json`（切换后 durable 恢复）。
- 文档：`docs/implementation/k8s-e2e.md` §11；`docs/operations/s6-runbook.md` §4；`docs/operations/deployment.md` §9；供应链复扫产物见 `docs/supply-chain/2026-11-06/`（§9 R1）。

## 9. W15 r1（codex round-1 修复轮，只写实测）

审查报告：`docs/reviews/codex-k8s-backup-drill-round-1.md`。不需要重跑集群（演练镜像未变，见 R1 身份核对）。

| # | 修复 | 实测证据 |
|---|---|---|
| R1 控制面镜像复扫（P1） | W15 把 backup/restore CLI 加入控制面镜像并重建（id `sha256:aba3b1fea821…` → `sha256:80ba5159a5af…`），旧扫描产物（09:22:23Z）不再代表演练镜像；复跑 `scripts/image-supply-chain.sh`（同日目录覆盖，脚本既有行为），不沿用旧通过结论 | exit **0**（PASS，豁免命中 3），generatedAt 2026-11-06T10:37:20Z；run-metadata `imageIdentities`：control-plane `id=sha256:80ba5159a5af… digest=localhost:5000/perimeter-control-plane@sha256:57d35e265644…`、sandbox `id=sha256:548c1d216851… digest=…@sha256:f10a7040595f…`，与本轮演练归档 MANIFEST 记录的两条镜像 digest 逐一对应（docker inspect 复核 ：smoke/:build 与推送 digest 一致；sandbox 与 W14-r1 同 id 未变）；门禁简表 `summary.md` 与 W14-r1 扫描逐字节一致（git diff 为空，漏洞结果本体不变、报告 diff 仅镜像 id/层 digest/时间戳），详见 image-supply-chain.md §10 |
| R2 记录口径勘误（P2） | §3 #4 与 §5 N3 原"失败 transcript 在归档中"与事实不符——归档仅有最终成功 run 的 drill transcript（0 个 FAIL 行）；两处改为"实现者过程记录，修复前原始日志未归档" | 见 §3/§5 修改后文本；归档 `logs/drill-transcript.log` grep FAIL 为 0 |
