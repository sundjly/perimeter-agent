# Review：s2-approval-dirty-snapshot（round 1）

- 审查者：grok（只读）
- 日期：2026-10-23
- 对象：工作区相对 HEAD 的未提交 diff（8 个已跟踪文件 + 新增 `docs/implementation/s2-approval-dirty-snapshot.md`）；简报 `/tmp/pa-briefs/w3-s2-dirty-snapshot.md`
- 结论先行：`VERDICT: approve`（3 项 P2，均不阻断）

## 结论

`VERDICT: approve`

简报要求逐项核实达标：

- **指纹定义**：SHA-256(`git diff HEAD --binary` stdout + "\0" + 排序后的「未跟踪未忽略文件路径\0blob hash」串)（`src/gateway/session.ts:316-347`）。已跟踪改/删/暂存由 diff 覆盖，新增文件由 `ls-files --others --exclude-standard -z` + 逐文件 `git hash-object` 覆盖，与简报定义一致；`-z` 规避路径引用歧义，`--` 防路径当选项，序列化格式因 hash 定长、路径不含 `\0` 而无二义。
- **同一执行通道**：`#dirtyFingerprint` 与 `git rev-parse HEAD` 同用 `this.#env.env.exec`（`session.ts:330` vs `session.ts:358`），kubectl 流形即容器内；**本包零新增宿主侧命令**（S2 专项重点：宿主 clone/init 为上一包范围，本轮未触碰），且命令数组直传无 shell 插值。`git diff`/`hash-object` 的 filter/textconv 均需 `.git/config` 定义驱动命令，config 属 RO 挂载面，恶意仓库无法借指纹计算扩大执行面；即使 sandbox 内可达，也在同一非特权通道，无跨边界升权。
- **hash-only**：diff/hash-object 文本只在沙箱内参与摘要，digest 之外无任何出口（见 SIEM 核查）。
- **记录/复核**：request 记录（`approvals.ts:140,160`）、decide 复核（`approvals.ts:255-267`）、verifyApproved 复核（`approvals.ts:442-444`）三处；decide/verify 均经 `getContext()` 现算新指纹（`session.ts:278,649`、`perimeter-extension.ts:149`）。
- **失效语义**：`missingBinding` 纳入 dirtyHash（旧 doc 缺字段一律不可 allow）、生产零值 fail-closed、比对顺序在 gitRevision 之后 policyHash 之前，原因码 `工作区未提交内容已变化（dirty 指纹不一致）` 不回显 hash 原文，与既有 policyHash/aclVersion 失效同风格（`approvals.ts:242-267,409-444`）。
- **批准人/请求者规则未动**：自批/跨凭证/系统代批检查（`approvals.ts:229-239`）先于指纹比对且本轮零改动，全量回归绿。
- **审计/SIEM 白名单（"改了 X 要记得改 Y"）**：实现记录「零改动」声明属实——`harness-host.ts:132-137` 的 `approval.decision` 审计与 `audit.entry` 事件只挑既有字段；`src/audit/log.ts` `INPUT_KEYS` 无 dirtyHash；客户端快照 `view.approvals` 只挑白名单字段（`harness-host.ts:177-178`）；`approval.request` 事件不含指纹。协议事件类型无变化。
- **测试**：干净→allow+verify 通过；改已跟踪/增未跟踪/删已跟踪→decide 失效+verify 拒+不落盘+审计无 allow；生产零值请求 fail-closed 不建 pending；旧 doc 缺指纹不可批准；ignored symlink 漂移按规格不入指纹、由派发期 canonical 复检拒绝（原断言保留）。断言可失败性成立（负面验证两轮描述具体：漏比对、指纹恒常量，分别令失效组变红而正控仍绿——若特性被移除，集成失效测试的 error 等待必超时变红）。
- **记录与 progress**：`docs/implementation/s2-approval-dirty-snapshot.md` 与 progress S2 的可复现声明全部复现属实（见下）；「基线 898+6=904」账目相符（four-eyes +5、protected-paths 拆分净 +1）。

### 独立验证（非转抄实现记录）

- `git status`/`git diff HEAD` 全量审阅。
- `npm run typecheck` exit 0；`npm test` **904 tests / 904 pass / 0 fail / 0 skipped / 0 cancelled**（墙钟 ≈132s），与记录宣称一致。
- symlink 确入指纹为绿色集成测试端到端实证：protected-paths 首测中 symlink 改指触发 decide 失效，若 `ls-files --others` 不列 symlink 则指纹不变、decide 必成功、该测试必红。
- /tmp 实证 `git ls-files --others` 不列出 FIFO（特殊文件不入未跟踪列表），排除 `hash-object` 挂起于 FIFO 的场景。
- 不可复验项：记录 §4 两轮负面验证为历史运行（恢复后状态由本轮全量绿佐证）；超大工作区延迟未基准（记录已如实标注）。

## 问题列表

### P2-1 stderr 混入指纹输入，破坏确定性（session.ts:330）

SDK `ShellExecOptions.onOutput` 语义为「stdout 与 stderr 的每个解码块**按到达顺序**混排投递」（`@earendil-works/pi-durable/dist/env/index.d.ts:200-204`，`info.stream` 区分来源）。`#dirtyFingerprint` 的 `run()` 未按 stream 过滤，stderr 文本进入 hash 输入。失败场景：仓库存在任一使 `git diff`/`hash-object` 在 exit 0 下仍写 stderr 的状态（warning/advice/本地化诊断），或两流并发时交错顺序 run-to-run 抖动，则工作区内容零变化而指纹漂移 → 误报「dirty 指纹不一致」→ 干净审批被误失效。方向为 fail-closed（不可能借噪声伪造等价），无安全绕过，常规仓库 stderr 为空，故不阻断；但违背简报「确定性 hash」且偏离本仓库自身惯例（`path-guard.ts:151` 明确 `if (info.stream !== "stdout") return;`，注释「stderr 只弃不读」）。建议：过滤 `info.stream !== "stdout"`（`gitRevision` 分支同一写法因输出经严格正则白名单校验而天然免疫，可不改）。

### P2-2 指纹 exec 无超时，热路径挂起无逃生（session.ts:329-340）

`#dirtyFingerprint` 三类 exec（diff、ls-files、N×hash-object）均未传 `timeout`，SDK 语义为无超时（`node.js resolveTimeoutMs: timeout === undefined → ok(undefined)`）。`gitRevision` 同模式属既有面，但本包在审批热路径新增 N+1 次无界 exec；且 request 的 abort signal 监听在指纹算完之后才挂上，指纹挂起期间 /abort 无法传播。失败场景：沙箱内异常 FS（stalled FUSE/NFS 上的未跟踪大文件读阻塞）或 daemon 卡死 → getApprovalContext 永不返回 → 审批管线 fail-stuck（拒绝都不发生）。建议：仿 `path-guard.ts:145` 传 `timeout`（秒），超时按失败路径归零值占位。

### P2-3 子模块内部未提交变化是指纹盲区，记录 §6 未声明（docs/implementation/s2-approval-dirty-snapshot.md §6）

`git diff HEAD --binary` 对子模块只见指针 delta，`git ls-files --others` 不进入子模块工作树 → 子模块内部未提交改/增/删对指纹不可见。属简报定义的规格边界（简报所列命令本就不覆盖）且非回归（本包之前 dirty 内容整体不可见），受保护路径另有派发期 canonical 复检兜底；但记录 §6「边界与未解决风险」未列此项，与「ignored 文件盲区」同类应声明。建议：§6 补一行规格边界说明，不要求改实现。

### 观察（不阻断，非本包缺陷）

- 仓库根未跟踪文件 `pi_durable_flutter_collaborative_architecture.md` 不属本包改动，来源为其它工作流，建议协调者决定提交归属或移出，避免混入本包提交。

## 判定依据

三项 P2 的失败方向均为 fail-closed/可用性（误失效、挂起、文档缺口），核心安全性质——工作区内容变化必使旧审批失效、生产缺指纹 fail-closed、hash 不外溢、白名单不扩——全部成立且经独立复现。P2 按约定不阻断 approve。
