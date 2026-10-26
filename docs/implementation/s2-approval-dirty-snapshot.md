# S2 审批 dirty 快照（工作区未提交内容指纹）实现与验证报告

> **工作包**：w3-s2-dirty-snapshot　**日期**：2026-10-23
> **依据**：handoff §5.2 四眼（"参数/策略/成员变化使旧审批失效"）、§10.2.1 第二条；`docs/implementation/s2-four-eyes.md`
> **状态**：已完成（本地可测部分；未引入新运行时依赖，未改四个 Pi 包版本，未 commit/push）

---

## 1. 目标与指纹定义

审批上下文快照在既有 `gitRevision`（HEAD）、`policyHash`、`aclVersion` 之外增加**工作区未提交（dirty）内容指纹** `dirtyHash`，使审批窗口期内的未提交文件变化（改/增/删）令旧审批失效——堵住"审批看的是快照、执行的是另一个工作区状态"的窗口。

**指纹定义**（确定性、只出 hash）：

```
dirtyHash = SHA-256( `git diff HEAD --binary` 的 stdout + "\0" + Σ(未跟踪且未忽略文件路径 + "\0" + `git hash-object -- <path>` 输出) 按路径排序后以 "\0" 连接 )
```

- 已跟踪文件的修改/删除/暂存由 `git diff HEAD --binary` 覆盖；新增文件由 `git ls-files --others --exclude-standard -z` + 逐文件 `git hash-object` 覆盖（内容不离开沙箱，只取 blob hash）。
- **同一执行通道**：在 `Session.getApprovalContext()` 获取 HEAD 的同一个 `this.#env.env.exec` 通道内计算（`src/gateway/session.ts` `#dirtyFingerprint()`），kubectl 流形下即容器内，不新增宿主侧读工作区的路径。
- **deny_reads 铁律**：diff/hash-object 输出只参与摘要，不进模型上下文、事件、审计（审计与客户端事件仅含既有 hash 字段）；模型/审计可见面为零变化。
- **规格边界**：仅"未跟踪且未忽略"文件入指纹（`.gitignore` 文件不进）。该盲区由既有的**派发期 canonical 复检**（`perimeter-extension.ts` 获批后 `guardPath` 重解析比对）兜底，两层互补，见 §4 测试。

## 2. 代码变更

| 文件 | 变更 |
|---|---|
| `src/runtime/approvals.ts` | `ApprovalContext`/`Approval` 增加 `dirtyHash: string`；`isContextReliable` 生产分支要求 64 位 hex 且非零值占位；`request` 记录指纹（缺省零值 `"0"×64`）；`decide`/`verifyApproved` 将 `dirtyHash` 纳入 missingBinding（旧 doc 缺字段一律不可 allow）与生产零值 fail-closed，并在 gitRevision 之后逐项比对，不一致原因码 `工作区未提交内容已变化（dirty 指纹不一致）`（与 policyHash/aclVersion 失效风格一致，不回显 hash 原文） |
| `src/gateway/session.ts` | 新增 `#dirtyFingerprint()`（同通道 2+N 次 exec；任一步失败返回零值占位，与 gitRevision 零值同语义：demo 兼容、生产 fail-closed）；`getApprovalContext` 返回值带 `dirtyHash` |
| `tests/four-eyes.test.ts` | 新增 1 项真实 Durable 存储单测（干净→allow+verify 通过；指纹变化→decide 失效+verify 拒；生产零值请求 fail-closed；旧 doc 缺指纹不可批准）与 4 项 demo 网关集成测试（干净正控、改已跟踪/增未跟踪/删已跟踪 → 失效拒绝且不落盘、审计无 allow）；`prodCtx()` 补 `dirtyHash` |
| `tests/protected-paths.test.ts` | 原等待期漂移测试按新行为拆分：①symlink 改指属内容变化 → decide 阶段被指纹失效（更强，更早拒绝）；②新增 ignored symlink 场景（指纹规格外）仍由派发期 canonical 复检拒绝——原"仅一条 allow 决策审计 + 漂移拒绝 + 文件未变"断言原样保留 |
| `tests/fixtures/durable.ts`、`tests/durable-runtime.test.ts` | 无 git fixture 的固定 context 补 `dirtyHash: "0"×64`（显式 unreliable 标记，非生产兼容语义不变） |
| `README.md` | 审批绑定描述补"未提交内容指纹"，失效条件补"工作区未提交内容变化" |

**审计/SIEM 白名单（"改了 X 要记得改 Y"核对）**：`AuditInput`/`INPUT_KEYS`/`siem.ts` 白名单**零改动**——`harness-host.ts` 的 `approval.decision` 审计只挑既有字段，`Approval` 新增的 `dirtyHash` 不会进入审计、SIEM 导出或客户端事件/快照。协议事件（`CLIENT_EVENT_TYPES`）无变化。

## 3. 失效语义（与既有路径对齐）

- **请求时**记录指纹；**decide（批准执行前）**与 **verifyApproved（工具下发前）**双重复核。
- 不一致 → 走既有失效路径：`decide` 置 `invalidated` + waiter 收 false + 抛 `审批意图上下文已失效：工作区未提交内容已变化（dirty 指纹不一致）`；`verifyApproved` 返回 `{ ok:false, reason:同风格 }` 阻断执行。审计留 deny 决策（非 allow 提交后留痕）。
- 生产模式缺失指纹（零值占位/非法格式）→ `request` 直接拒不创建 pending（`isContextReliable` fail-closed）、存量记录 decide/verify 拒 `生产审批绑定不可靠（代码版本、策略哈希或工作区指纹为零值占位）`——与 gitRevision/policyHash 零值处理完全一致；demo 无 git 兼容（零值 + `reliable:false`）不变。
- **批准人与请求者规则不变**：自批/跨凭证/系统代批检查位于指纹比对之前且未改动（既有测试全量回归通过）。

## 4. 负面验证（临时改坏实际路径 → 确认变红 → 恢复）

做法：`perl`/`edit` 临时破坏后运行 `node --test --test-name-pattern="dirty 快照" tests/four-eyes.test.ts`，再从备份恢复并 `diff` 确认逐字节一致。

| 轮次 | 破坏点 | 结果 |
|---|---|---|
| 1 | `decide`/`verifyApproved` 的 `dirtyHash` 比对改为 `false && …`（模拟漏掉复核） | 3 项集成失效测试 + 1 项单测全部 ✖（各 20s 超时）；干净正控仍 ✔（符合预期）；恢复后 5/5 ✔ |
| 2 | `session.ts #dirtyFingerprint` 恒返回"干净"指纹常量（模拟指纹不反映真实工作区） | 3 项集成失效测试 ✖；单测仍 ✔（其 context 直 注、不经 session.ts，符合预期）；恢复后 5/5 ✔ |

另：`tests/protected-paths.test.ts` 原漂移测试在我改动后变红，经基线 `git stash` 验证为**策略加固导致的期望变化**（工作区漂移现在更早在 decide 失效），按 handoff"边界变红若是策略加固，更新期望，不回退策略"拆分为 §2 所述两层守卫，两层断言均能失败（负面验证 1/2 分别令其变红）。

## 5. 测试命令与结果（实测）

- `npm run typecheck`：exit 0，0 错误。
- `npm test`：**904 tests / 904 pass / 0 fail / 0 skipped / 0 cancelled**（基线 898 + 净增 6；含 DockerBackend 生产链路测试，容器内 `git diff/hash-object` 通道实测可用）。
- `npm run test:serial` / `test:bounded` 未单独复跑（本次改动未触碰并发/资源面；全量默认并发已绿）。

## 6. 边界与未解决风险

- **TOCTOU 残余窗口**：指纹在 request/decide/verifyApproved 各算一次，verify 通过到工具真正 open 之间仍有理论竞态；该窗口由派发期 canonical 复检兜住受保护路径，与 s2-four-eyes-standalone 的残余声明同口径，不声称消除全部竞态。
- **性能**：每次上下文计算为 2+N 次 exec（N=未跟踪未忽略文件数），每次审批流最多算 3 次（request/decide/verify）。测试规模下无感知；超大工作区（海量未跟踪文件）的延迟未做基准，必要时可改为沙箱内单脚本聚合（未做，KISS）。
- **ignored 文件盲区**：按规格指纹不含 `.gitignore` 文件；对受保护路径由派发期复检兜底（新增测试固定），对非受保护路径的 ignored 内容变化不在本能力声明范围。
- **子模块内部未提交变化为指纹盲区**（规格边界）：`git diff HEAD --binary` 对子模块只见指针 delta，`git ls-files --others` 不进入子模块工作树，故子模块内部的未提交改/增/删对指纹不可见；子模块指针本身变化仍入指纹。受保护路径由派发期 canonical 复检兜底；子模块内部内容的细粒度防护不在本能力声明范围。
- **`.git` 缺失/无 HEAD 仓库**：指纹零值占位 → 生产 fail-closed，demo 兼容（与既有 gitRevision 语义一致）。
- 未涉及真实 K8s/IdP/模型外部环境，无 external_blocked 项；主仓库未 commit/push。

---

## 7. 修复轮（grok round-1 P2-1/P2-2/P2-3，2026-10-23）

对 `docs/reviews/grok-s2-approval-dirty-snapshot-round-1.md` 三项 P2 的修复（不动架构分析文档）：

| 项 | 修复 | 位置 |
|---|---|---|
| P2-1 | `#dirtyFingerprint` 的 `run()` 只收 stdout：`if (info.stream !== "stdout") return;`（仿 `path-guard.ts`「stderr 只弃不读」），exit 0 下的诊断噪声不再进入 hash 输入 | `src/gateway/session.ts` |
| P2-2 | ① 指纹 exec 全部传 `timeout`（`DIRTY_FINGERPRINT_TIMEOUT_MS = 10_000`，仿 path-guard 秒级写法），超时/失败统一走既有零值占位失败路径（生产 fail-closed 语义不变）；② 逐文件 N 次 `git hash-object` 改为**单次** `git hash-object -- <p1> <p2> …`（argv 直传，路径↔hash 按输入序配对，行数不匹配即零值占位、不静默降级为部分指纹），指纹语义（路径+blob hash 排序）不变，热路径 exec 次数由 2+N 收敛为 3 | 同上 |
| P2-3 | §6 补「子模块内部未提交变化为指纹盲区」规格边界说明（不改实现） | 本记录 §6 |

**测试**（`tests/four-eyes.test.ts`，均可在无修复时变红）：新增 `FingerprintSpyBackend`（包一层 LocalBackend 的 Proxy，只干预指纹的 git exec，其余透传）与 2 项集成测试：

- **stderr 噪声测试**：请求上下文算完后打开噪声开关，decide/verify 期对 `git diff` 注入 stderr 噪声 → 干净审批仍必须放行（无 stream 过滤时 hash 混入噪声 → 失效拒绝 → 断言变红）；同时断言观测到的**每一次**指纹 exec（diff/ls-files/hash-object，含预置未跟踪文件触发的 hash-object）都带正 `timeout`。
- **超时降级测试**：请求起就把 diff 短路成超时形失败（`{ok:false, error:{code:"timeout"}}`，与 SDK 超时同形）→ 指纹降级零值占位，demo 下工作区再变不误报失效（request/decide 同为零值）；未传 timeout 时短路仍会发生，但 timeout 断言变红。生产对零值 fail-closed 由既有测试钉住（真实 Durable 存储单测第 3 步：零值请求拒不创建 pending；Docker 生产链路「无 git 工作区」E2E：零值直接拒绝）——超时→零值→生产拒的链路由既有证据与本次「超时→零值」测试衔接；不重复 Docker E2E 的原因：production 模式禁止 kind=local 后端，无法在本地注入指纹 exec 超时。

**负面验证**（临时改坏 `session.ts` → 确认变红 → 从备份恢复，`diff` 确认逐字节一致）：

| 轮次 | 破坏点 | 结果 |
|---|---|---|
| 1 | 去掉 `info.stream !== "stdout"` 过滤（stderr 混回指纹输入） | stderr 噪声测试 ✖（干净审批被误失效），超时降级测试仍 ✔；恢复后 2/2 ✔ |
| 2 | 去掉 exec 的 `timeout` 参数（回退 P2-2） | 两项修复轮测试均 ✖（timeout 断言：实际 `undefined`）；恢复后 2/2 ✔ |

**测试命令与结果（实测）**：`npm run typecheck` exit 0；`npm test` **906 tests / 906 pass / 0 fail / 0 skipped / 0 cancelled**（基线 904 + 净增 2）。

**新增边界声明**：单次 hash-object 传全部未跟踪路径作为 argv，路径数超出系统 argv 上限时该次 exec 失败 → 零值占位（生产 fail-closed），不静默降级为部分指纹；此前逐文件方式无此上限但为 N 次无界 exec。两害相权取后者，超大脏工作区（数万未跟踪文件）在极端平台上可能退化为不可批准（fail-closed），届时可再分批（未做，KISS）。
