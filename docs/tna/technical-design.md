# TNA 技术方案设计

对应 PRD：《任务原生 Agent 系统》（2026-12-22 版）。本文是实现合同：先改这里，再改代码。

## 1. 结论

在本仓库新增一个独立控制面 `src/tna/`，拥有任务、记忆、审阅三层；现有 perimeter 网关不改核心，作为**执行端**之一接入；本机的编码 agent 与自带的 pi 是另一些执行端，任务能在它们之间换手。

| 决定 | 做法 | 理由 |
|---|---|---|
| 复用执行底座 | TNA 以客户端身份连网关，一次运行对应一个 durable 会话 | 策略、审批、审计、沙箱、模型网关、崩溃恢复已经做过并有测试，重写没有收益 |
| 不改网关协议 | agent 与编排器之间用消息末尾的结构化报告块通信（§6.2） | 网关继续独立可用；将来接第三方执行端只需实现 `Executor` |
| 事件溯源 + SQLite | 单库单写者；事件表是真相源，任务表是投影，同一事务写入 | 与仓库现有存储纪律一致，零新增依赖 |
| 确定性优先 | 状态机、风险、编译、排序全是纯函数；模型只用于起草契约、判断归属、独立验证 | 可回放、可测试；模型不可用时系统降级而不是停摆 |
| 失败方向 | 判断不了时一律走「多问人」：风险取高、判据标「需人判断」、策略不生效 | PRD §8.4：宁可高估不可低估 |

本仓库能交付的是**可运行的产品内核**。PRD 里依赖外部世界的部分（设计伙伴、200 个历史需求的基线、真实模型的一次通过率）不能由代码实现；系统提供度量它们的工具，见 §10。

## 2. 范围

| PRD 阶段 | 本轮交付 | 不在本轮 |
|---|---|---|
| M0 度量 | VOAH 与 §11 指标的采集和计算；路由与风险的离线评测框架 | 真实基线（需要客户数据） |
| M1 任务内核 | T-1 至 T-8 | — |
| M2 记忆 | M-1 至 M-10，仓库文档冷启动导入 | 语义向量模型（留接口，内置字符 n-gram 向量） |
| M3 审阅 | R-1 至 R-10、R-12，需求管理工具双向同步（GitHub Issues、Linear），GitHub 交付与发布审批 | 其他需求工具（留接口 `RequirementSource`）；真实账号联调 |
| M4 渐进自主 | 策略沉淀、R0 自动验收、抽检降级、webhook 与定时触发、需求级父子任务、移动端布局（R-11） | 计费、语音 |
| M5 | 租户隔离贯穿存储与接口；T-11 即 HTTP 接口 | 组织治理后台、水平扩展（单写者 SQLite） |

## 3. 架构

```text
web/tna/ ──HTTP/SSE──▶ src/tna/api ──▶ task/ memory/ review/        （同一 SQLite，各自的表）
                                         ▲      ▲       ▲
                                         └── orchestrator/ ── 调度、运行循环、验证、交付、恢复
                                               │  ports: Executor · ModelClient · Deliverer
                                               ▼
                                     perimeter 网关（策略/审批/审计/沙箱）──▶ 模型网关
```

依赖方向固定：`api → orchestrator → {task, memory, review} → {db, types}`。三个领域模块互不引用，只由编排器组合。界面不直接调用执行端，也不直接读记忆表。

| 目录 | 职责 |
|---|---|
| `types.ts` / `db.ts` | 领域契约；共享存储、事务、哈希、错误类别 |
| `task/` | 事件存储、状态机、投影、命令、副作用账本、预算、简报 |
| `memory/` | 版本化存储、写入门控、路由编译、清单操作、归因、回放、冷启动导入 |
| `review/` | 风险引擎、审阅卡、收件箱、自主授权、策略提议、抽检与节奏检测、批量合并 |
| `orchestrator/` | 归属判断、契约起草、调度、运行循环、机器判据、独立验证、交付、触发器、恢复 |
| `integrations/` | 代码托管、PR 状态、发布审批、需求同步、各家 webhook 的后续处理。只经 `Core` 的公开入口与事件接入，拿掉它其余部分照常运行 |
| `api/` | HTTP 接口、鉴权、SSE、指标、静态资源 |

## 4. 任务内核

### 4.1 状态迁移

事件决定迁移，非法迁移抛 `invalid_transition` 且不落任何事件。

| 事件 | 从 | 到 | 约束 |
|---|---|---|---|
| `task.created` | — | draft | 子任务的 parent 必须同租户且未终结 |
| `contract.drafted` | draft、clarifying | clarifying | 可反复起草 |
| `contract.confirmed` | clarifying（继承契约时可从 draft） | ready | actor 必须是 human；`inheritedFrom` 时可为 system，且 scope ⊆ 父 scope。至少一条判据；machine 判据必须有 command |
| `run.started` | ready、running、changes_requested | running | 依赖未就绪时拒绝（accepted；同一父任务的兄弟依赖到 in_review 即可，否则聚合验收会死锁）；L0 拒绝（父任务的聚合除外） |
| `decision.requested` | running、verifying、waiting | waiting(human) | 选项 ≥ 2、推荐下标合法；step_approval 的超时默认不得为放行 |
| `waiting.entered` | ready、running | waiting | 原因必填 |
| `decision.resolved` | waiting | 不变 | 仍有其他 open 请求则继续等 |
| `waiting.left` | waiting | ready、running | 没有 open 的决策请求 |
| `work.submitted` | running | verifying | |
| `self_check.failed` | verifying | running | |
| `review.ready` | verifying | in_review | 必须已有 risk |
| `changes.requested` | in_review | changes_requested | 人提出 |
| `rerun.requested` | in_review | changes_requested | 记忆纠正引起的自动重跑，带记忆 id；算上下文返工，不算一次通过 |
| `upstream.changed` | in_review | changes_requested | 同仓库里排在前面的子任务变了；仅系统，带子任务 id 与标题 |
| `task.accepted` | in_review | accepted | human；或 policy，且风险恰为 R0、autonomy 为 L4、带 policyId。R3 需要两次确认（`review.confirmed`），其中第二次来自人 |
| `task.taken_over` | clarifying 至 changes_requested 的任一状态 | running | executor 变为 `human:<id>`，自动运行停止 |
| `task.failed` | 任一未终结 | failed | |
| `task.retried` | failed | ready | 仅 human（PRD 图未画；失败的球在人手里，需要一个出口） |
| `task.cancelled` | 任一未终结、failed | cancelled | 审阅「拒绝」= 取消，原因记为 `rejected` |

其余事件不改变状态。终态（accepted、cancelled）只接受 `defect.escaped`、`attention.recorded`、`delivery.recorded`、`effect.*`、`relation.*`、`comment.added`，以及下面这些集成事件。`intent.revised`（契约确认前改写目标）与 `comment.withdrawn`（撤回未处理的评论）同样不改变状态。

集成事件都不改变任务状态，投影到可选字段，旧库照常重放：

| 事件 | 投影 | 约束 |
|---|---|---|
| `origin.linked`、`origin.noted` | `origin`；说明只留在时间线 | 来源只登记一次 |
| `pull_request.updated` | `pullRequests[]`（每仓库一条，含 CI 汇总） | 该仓库已有 `delivery` |
| `release.proposed` → `release.checked` → `release.confirmed` ×2 → `release.finished` | `releases[]`（每仓库一条，挂在顶层任务） | 确认只能由人做，且针对看到的那次检查与提交；重新检查使先前的确认作废；`requireTwoPeople` 时两次必须是不同的人 |
| `release.recorded { repo, at, ref, by }` | `releasedAt`（最晚的一次） | 有发布命令的以命令成功为准，否则以 PR 合并为准；子任务都上线后父任务才记 |

### 4.2 存储与并发

- `task_events(tenant_id, task_id, seq, gseq, at, actor, body, prev_hash, hash)`，只追加，由触发器禁止 UPDATE 和 DELETE；每任务一条哈希链。
- `tasks` 是投影，另存检索列（state、project、parent、updated_at）。`rebuild()` 从事件重建并与投影比对。
- 任意时刻重放：`TaskStore.at(ctx, taskId, seq)`。
- 幂等：`(tenant, task, key)` 唯一；同键同内容返回首次结果，同键异内容报 `idempotency_mismatch`。

### 4.3 副作用账本

所有由 TNA 直接执行的副作用（推送交付分支、对外通知）走 `EffectLedger.perform({key, class, args}, {execute, reconcile})`：

1. 同事务写 `effect.intended`；
2. 执行；
3. 写 `effect.settled`。

恢复时对「已登记未结算」的条目先调用 `reconcile`（查真实世界，如 `git ls-remote`）：确认已发生则补记 done；确认未发生才重试；查不清则转人，绝不盲目重放。

推送 GitHub 分支、开 PR 与发布命令都走账本。前两者归在 `branch_push`（验收放行的就是它），PR 按 head 分支查已有的来对账；发布归在 `prod_deploy`，只在两次确认之后放行，且以「仓库 + 第几次检查」为键：命令开始之后中断一律视为查不清。issue 上的状态评论不走账本：它靠评论里的记号找回自己，重做结果相同。

沙箱内 agent 工具的副作用由网关的 durable 层负责（中断不重放）。

### 4.4 预算与决策超时

时间取累计活跃运行时长，费用取 usage 事件，打断取向人发出的决策请求数。任一超限：停止运行（打断额度用完时，agent 正要问的问题先扣下，追加预算后再问）→ 生成 budget 决策请求（追加、停止）→ waiting。决策超时由 `sweep(now)` 处理，按默认项结算，记为 `system` 所为；`keep_waiting` 不结算。

## 5. 记忆路由

### 5.1 写入门控（顺序执行，任一不过即 `gate_rejected`）

1. 来源 ref 非空；2. 凭据扫描（复用 `modelgw/secrets.ts`）；3. 层级与命名空间匹配；4. external 来源强制 `trust=data`，且不得进入 user、org、procedural 层；5. `agent_inferred` 不得直接进入 project、user、org、procedural 的 active 状态，只能 proposed 且低置信；6. project 层由项目负责人确认，user 层由本人确认，org 层由管理员确认，task 层要求能操作该任务（委派人、审阅人或项目负责人），否则只能 proposed；7. 同主题活跃条目冲突则建立取代关系并产生通知，不覆盖。agent 推断不能取代人的陈述，只能提议。取代时置顶随新条目保留。

没有主题键的条目按文字比：相似度高而否定词或数值不同的，标为可能矛盾并通知，两条都照旧生效，由人选留哪条。这是启发式，换了说法的矛盾查不出来。

### 5.2 编译

`compileContext(input) → { sections, manifest }` 是纯函数，不读时钟、不读库。顺序固定：

作用域与可见性过滤 → 剔除、过期、被取代 → 打分（结构、关键词、向量、时间衰减、使用率惩罚）→ 置顶优先 → 令牌预算内装载（长内容降级为摘要加指针）→ 清单。

权限过滤在打分之前，被权限排除的条目在清单里只记 id 与原因，**不泄露内容**。稳定条目在前、易变条目在后，使提示词前缀可缓存。`trust=data` 的条目放在独立围栏里，并声明其中的指令无效。

`explain(manifestId, memoryId)` 用同一快照重算，给出具体排除原因；`replay(manifestId, policy?)` 重建输入，原策略下必须得到相同的 `inputHash` 与条目。

摘要加指针只在 agent 有读取工具时使用（`canExpand`）；没有工具时，提示词不提 expand，长条目尽量全文装载；超过预算四分之一的只装开头，并写明是截断。运行内的查询、展开与笔记由 `orchestrator/agent-memory.ts` 提供：只认正在进行的 `runId`，任务与身份由它推出，结果以 `addedMidRun` 记入清单。

路由参数分租户与项目两级，每次切换都是一个新版本，清单记 `policyVersion`，可回滚。切换前用新参数重编译最多 200 个历史任务与现行策略比较。一次通过率的变化是按相关性做的平滑估计，样本少于 20 时不给数字；它没有排除任务难度，也不是实际重跑的结果。

### 5.3 纠错

剔除（本任务）、置顶（任务类型）、纠正（新版本加取代）、标过期（可指替代条目）、为什么没带上。经确认或同主题新写取代旧条目同样算纠正。前四个写入后，若任务正在运行或待审阅且该条目在当前清单里，编排器以 `context_corrected` 原因重跑：被引用过的条目触发重跑，从未被引用的只影响下一次。

彻底删除（erase）抹掉全部版本、清单里的副本和装载过它的提示词；运行仍要读回的提示词在运行结束后删。任务事件、agent 产物与执行端会话记录里出现过的文字不在删除范围内。

### 5.4 记忆从哪来

| 来源 | 做法 |
|---|---|
| 冷启动导入 | 扫仓库的约定文档与检查配置，也收上传的文档和历史需求；一律为 `document` 来源的提议，由负责人批量确认。没变的跳过，改过的提议取代旧条目 |
| 任务记忆 | 每次编译前从事件日志提炼决定、失败过的尝试与进展。最近 12 条决定逐条保留，更早的并成汇总，因此总量有上限，不随运行轮数增长 |
| 技能 | 从 R0、R1 且一次通过的任务提炼为候选。发布前用同类历史任务重编译，只说明装不装得进、挤掉什么；样本少于 5 记为未评测，负责人要明确知情才能发布。逐版保存，可回滚 |
| 审阅沉淀 | 评论可一键记成约定；归因为缺上下文的修改意见，系统提议一条记忆，确认前可改措辞 |

`memory/quality.ts` 提供两个度量：人重复说出已入库内容的次数，纠正后的复发率。前者按词重合判断，换了说法的不计。

## 6. 编排

### 6.1 运行循环

```text
ready ─▶ 编译上下文+清单 ─▶ run.started ─▶ Executor ─┬─ 决策块 ─▶ waiting ─▶ 同会话续跑
                                                      ├─ 预算超限 ─▶ waiting(budget)
                                                      └─ 报告块 ─▶ verifying
verifying ─▶ 采集 diff ─▶ 跑机器判据 ─▶（失败且重试未尽：回 running）
          ─▶ 预风险 ─▶ 独立验证 ─▶ 终风险 ─▶ in_review ─▶（R0 且已授权 L4：策略验收）
accepted ─▶ 交付分支（账本）─▶ 记忆写回 ─▶ 策略提议
```

提示词超长时只压背景、此前进度和参考资料；判据、约束、本轮反馈与人的决定不截断，放不下则任务失败并说明。

起草时，若该项目该任务类型有启用的模板（来自配置、已确认的契约或系统提议），契约由模板填好并注明出处，人看过内容即可确认；命令判据仍只能引用项目的 checks。连续 3 份契约相似时系统提议存成模板。

调度：单个任务开跑出错只让它自己失败；running 的任务需要新运行时同样要求依赖就绪。依赖就绪、并发闸（默认 8 个执行槽；waiting 不占槽，因此活跃任务可远多于 100）、按风险与阻塞排序。L1、L2 在首次运行前先产出计划并请求 `plan_approval`（网关侧没有逐步审批能力，L1 目前与 L2 行为相同）；运行中降到 L1、L2 而计划未批过时，停下当前运行先出计划；L3、L4 直接执行。

### 6.2 Agent 报告块

提示词要求 agent 的最终消息以一个 ` ```tna-report ` 围栏结尾，内容为 JSON：

```ts
{ status: "done" | "decision" | "blocked",
  summary: string,
  plan?: string[],
  changeGroups?: { intent, summary, files[] }[],
  tradeoffs?, rejectedOptions?, uncertainties?: string[],
  cited?: { cite: string, step?: string }[],           // M3 影响了哪一步
  learned?: { content, subject? }[],                   // 候选记忆，走写入门控
  decision?: { question, options: {label, consequence, preview?: {markdown} | {file}}[], recommended } }
```

全部字段按不可信输入解析和限长。格式错误最多要求重写两次，仍错则按 `done` 加「自陈缺失」处理，标为未验证项；格式错误的决策不会送到人面前。agent 自报的「测试通过」不是证据，判据只由编排器自己跑命令得出。

### 6.3 判据命令的安全边界

`ExecutionBackend.exec` 不经过策略引擎，也不能取消：运行被作废时要等它结束（命令自带时限）才开下一轮，避免两者同时改工作区。命令只能来自**人确认过的契约**；执行前仍过一次 `PolicyEngine`，非 allow 一律不执行，判据标 `needs_judgment`。若本次 diff 改动了判据命令涉及的测试文件，写入未验证项（防止改卷子）。

### 6.4 独立验证

验证器只收到契约、diff、机器判据结果，不含执行过程与自陈。预风险为 R2、R3 时必须配置不同于执行器的模型；没有配置则结论为 `unavailable`，进入未验证项，且不得自动验收。diff 正文的文件集合与改动文件清单不一致按分析失败处理（R3）；没有本地 `source` 的仓库，起点对象经一次 fetch 按内容重算 id 后才使用。总时限按最大批次数放大，超时即中止在途请求。

### 6.4.1 证据采集

仓库配了 `preview` 或 `perf` 时，自验阶段把起点与改动后的内容各检出到一个临时目录（不碰任务工作区），各起一次预览，逐页面、逐视口截图并算像素差；性能命令前后各跑一次。命令只来自配置且过一次 `PolicyEngine`；端口随机、只许监听回环，监听了别的地址就停掉；整个进程组一起结束。页面里的出站请求一律拦下。截图、日志都是不可信内容，按 blob 存。改动后打不开的页面、超出容差的性能算未通过；采不到的写明原因进未验证项，不当作通过。

活预览用同一套起停逻辑，跑的是送审的那棵树；数量有上限，闲置或任务离开审阅即停。

agent 给决策方案附的样稿可以是 markdown，或工作区里的图片、HTML。路径不能出工作区，内容在提问时就存下来。HTML 只在没有任何权限的 `sandbox` iframe 里、由人点开后显示，响应本身也带禁脚本禁网络的 CSP。

### 6.5 恢复

启动时扫描 running 与 verifying：有检查点则重连同一网关会话取最终消息（以 runId 为 requestId，重复提交不会重复执行）；会话丢失则以任务记忆和检查点摘要开新运行；工作区或会话本身无法恢复时任务失败，重试换全新会话与工作区（改动丢失），并带上历次人工决定与修改意见，模型端因内容拒绝（dlp、超长）后的重试同样如此。审批答复因网络原因没送到时退避重送。verifying 从头重做，因为它没有副作用。

### 6.6 分解与聚合

契约草案可带 `subtasks`。父契约确认后创建子任务，子契约由系统从父契约派生，scope 必须是父的子集。每个子任务可以指定执行者。同一仓库里有先后的子任务接力，见下。父任务即使是 L0 也会聚合，因为聚合不起 agent。跨仓库的兄弟依赖返工并重新提交后，已开始的下游不自动重做，审阅卡把「基于旧版」列为未验证项。子任务到达 in_review 时不单独进收件箱；全部就绪后父任务进入 in_review，风险取子任务最大值，审阅卡列共性与逐个差异。接受父任务会接受其全部子任务。

**同仓库接力**（`orchestrator/stack.ts`、`workspace-git.ts`）：

- **一条线**：起点只能有一个，所以一个子任务在同仓库里的全部上游按拓扑序排成一条线，缺的先后补上。起点取往前第一个真有改动的上游。
- **接受之前不推任何东西**：上游的成果做成一个提交，放在 TNA 状态目录 `relay/<会话>/<树>.git`，不写用户的仓库；对象取自这里和用户仓库，不取自 agent 改得动的工作区。下游的 diff 以它为底，只含自己的改动。
- **上游变了**：上游重新进入 in_review 或取消时，起点不同的下游重做。换起点在原工作区里做：新内容先在旁边备好，记下「正在换」，再由 git 就地写入并替换 `.git`，每一步可重做。未变的文件、被忽略的文件和目录本身都不动，换之前的内容留在 `refs/tna/before`。
- **交付**：下游等上游交付完成，提交的父提交就是上游交付的那个，且两者内容必须与审阅时的起点一致，否则拒绝。上游放弃推送时，下游报错说明，不替它推。
- **GitHub**：下游 PR 的目标是上游的分支。上游 PR 合并后，下游 PR 改到目标分支（走副作用账本，应答丢失不会重复）。叠着的 PR 合并到上游分支不算上线，要等上游也合并。
- **没有本地 `source` 的仓库**不能接力：起草时合并，人确认时拒绝。

### 6.7 链路追踪

事件日志回答「发生了什么决定」，链路回答「时间和钱花在哪一步」。两者分开存：事件是真相、不可改；链路是观测数据，丢了不影响任务推进，所以写链路失败只记日志，不打断主流程。

- **采集点**：判断归属、起草、编译上下文、每次运行，运行里的每次模型调用和工具调用（由网关事件流得到），独立验证及其中的检查，采集改动，推送分支。等人和排队没有代码在跑，由事件推出。
- **贯通**：一个需求和它的子任务共用一个 `traceId`。TNA 直接发起的模型调用带 W3C `traceparent` 头，模型网关把其中的编号写进自己的审计日志。执行 agent 的模型调用经由 Perimeter 网关发出，不带这个头，靠会话编号对应。
- **脱敏**：名称和属性写入前过一遍模型网关的密钥规则，并截断长度。工具的输出正文不存。
- **上限与重启**：每个任务最多 5000 步，超出的只计数。服务重启时还没结束的步骤标为 `lost`，用它下面最后一步的时间当下界，不猜真实时长。重连后补报的工具调用标 `replayed`，不参与延迟统计。
- **权限**：读链路走与读任务同一套可见性判断，看不见的子任务不出现，出错信息里点到的不可见任务会被抹掉。

## 7. 审阅引擎

### 7.1 风险

| 等级 | 规则 |
|---|---|
| R3 | 声明了不可逆 effect；或执行日志、diff 命中不可逆模式（生产发布、删库、对外发送、付款）；或分析本身出错 |
| R2 | 触及敏感面（鉴权、支付、数据迁移、公共接口、CI 与依赖、密钥处理）；有未通过或需人判断的判据；验证器 fail、mixed、unavailable；改动了判据涉及的测试；超出 scope 的文件。重命名与删除连旧路径一起判；CI、迁移、`.sql` 不因文件名像测试而豁免 |
| R1 | 全部通过，但有新颖之处：该单元历史接受不足 20 次、diff 超过阈值、新增文件类型 |
| R0 | 以上皆无 |

### 7.2 自主权

授权单元是 `taskType × repo`，必须由具名的人确认。同单元连续 20 次原样接受后系统**提议** L4，不自行生效。自动验收要求：风险 R0、有效授权 L4、未被抽中。抽检失败、逃逸缺陷、埋点未检出即降级该单元，同时作废该单元尚未处理的 L4 提议。回滚支持单元、确认人、全局三档。抽样由 `hash(库内私有种子, taskId)` 决定：可复现，但执行者算不出自己是否会被抽中。

### 7.3 防橡皮图章

服务端强制，不依赖前端自觉：有未验证项或 R2 以上时，`mustInspect` 列出必须展开的区块，接受请求要带上已查看清单，否则拒绝。节奏检测对同一人近 20 次审阅统计，接受率不低于 95% 且中位时长低于该风险档目标的三分之一时提示，并把后续卡片的审阅深度提一档。

### 7.3.1 批量卡

同类任务合成一张卡时，改动内容逐行相同的文件只审一次，其余逐件列出。必看区块在单件审阅里看过的才能进批量；R3 与抽中复核的始终单独审。接受仍是逐件校验、逐件生效。

**埋点校准。** 缺省关闭，可按天数定期投放或手动触发。样本来自内置的多类缺陷，或由已验收的改动变异生成。给验证器的直接送 diff；给人的混在收件箱里，作出决定后当场揭晓。埋点单独存一张表，不写任务事件，所以不会交付，也不进任务指标与记忆。

个人结果只有本人和策略引擎看得到；漏检会降级该单元，降级原因不写是谁。7 天没处理的作废，不算漏检。验证器不可用同样作废。要求修改或拒绝即算发现：系统判断不了理由说没说到点上，揭晓时请本人自己核对。

### 7.4 收件箱

`score = 风险权重 × (1 + 传递阻塞数) × 等待时长系数`。等待时长从最近一次进入当前状态算起。R3 与阻塞下游的决策永不并入摘要。每人每日打断上限到达后，其余条目并入定时摘要。个人可以设更低的上限、带时区的免打扰时段和摘要时间点，对 R3 和挡着别人的事不起作用。通知要先问 `focus.mayNotify`。

## 8. 接口与安全

请求与响应的精确形状见 [HTTP 接口契约](http-api.md)。所有接口在 `/api/v1`，JSON，读写均需鉴权；租户与身份只来自验签后的 principal，不接受客户端自报。

| 组 | 接口 |
|---|---|
| 委派 | `POST /messages`（归属判断）· `POST /messages/:id/reassign` · `POST /messages/:id/undo` · `POST /tasks/:id/merge` |
| 任务 | `GET /tasks` · `GET /tasks/:id` · `GET /tasks/:id/events` · `GET /tasks/:id/brief` · `POST /tasks/:id/{confirm,redraft,cancel,retry,takeover,handoff,submit,autonomy,budget}` |
| 决策与审阅 | `GET /inbox` · `GET /tasks/:id/card` · `POST /decisions/:id/resolve` · `POST /tasks/:id/{accept,request-changes,reject,comments}` · `POST /attention` |
| 记忆 | `GET/POST /memories` · `POST /memories/:id/{confirm,reject,correct,stale}` · `GET /manifests/:id` · `POST /manifests/:id/{remove,pin}` · `GET /manifests/:id/why/:memoryId` · `GET /memories/export` · `DELETE /memories/:id` |
| 治理 | `GET/POST /grants` · `POST /grants/rollback` · `GET /proposals` · `POST /proposals/:id/{confirm,dismiss}` · `GET /metrics` · `GET /cockpit` |
| 触发 | `POST /hooks/:source`（自定义签名，或 GitHub、Linear、Alertmanager、Sentry 各自的鉴权；去重） |
| 集成与发布 | `GET /integrations` · `POST /integrations/:id/retry` · `POST /tasks/:id/release/{check,confirm,resolve,abandon}` |
| 审阅辅助 | `GET/POST /tasks/:id/preview` · `GET /tasks/:id/workspace` · 方案稿与 `/push/*`，见契约 §5 |
| 企业 | `/tokens` · `/baselines` · `/size-reviews` · `/billing` · `/admin/{members,audit,export,webhooks,deliveries}` · `/me/focus` · `POST /mcp` |
| 订阅 | `GET /stream`（SSE，凭 gseq 续传） |

demo 模式仅限回环地址，用共享 token 加自报 actor；production 模式复用 `JwtAuthenticator`，租户由 IdP 组映射得出，cookie 写操作要求 CSRF 令牌与 Origin 精确匹配。前端沿用现有纪律：零构建、全部走 `textContent`、CSP 同源、无内联脚本。

手机推送按 VAPID 与 RFC 8291 用 `node:crypto` 实现。订阅端点是浏览器给的，等于让服务端去访问一个外来地址，所以只放行已知厂商的推送域名，不跟随跳转。推送经过厂商，正文缺省只有类别。
### 8.1 度量口径

- **观察期。** 需求上线满 14 天、期内没有逃逸缺陷才计入 VOAH。观察中的点数和注意力都不计，只剔一边会让结果失真。`task.releasedAt` 有则用，没有则用验收时间代替，并在 `note` 里写明有几个。
- **基线。** 按项目与规模档分别算，不跨项目平均；倍数只跟锁定的版本比，没有就是「未校准」。样本不足 200 仍可锁定，但标明未达标。
- **隐私。** 个人的埋点检出率只有本人可见，参与者不足 3 位时连合计也不给。
- **还没有数据来源的。** 成本占人工的比例需要配置时薪并有锁定的基线。

### 8.2 代人办事的边界

令牌和 MCP 有两道闸：接口层的 `TOKEN_ROUTES` 缺省拒绝，没列出的路由进不去；状态机里 `onBehalfOf` 的 actor 只能触发委派、评论、回答选择题和要求修改。即使以后有人漏配了路由，验收与确认仍会被状态机拒绝。代办的操作不计入本人的注意力和审阅席位。

### 8.3 登录会话

OIDC 会话只在内存里，重启后要重新登录。refresh token 不落盘；并发请求共用一次续期；续期后换了人或没了租户，会话立即作废；`sessionHours` 是绝对上限。

### 8.4 管理审计与导出

`tna_admin_audit` 每租户一条哈希链，触发器禁止改和删，与被记录的操作同一事务。导出文件首尾各一条控制行，末行带条数与整份校验和；校验脚本重算事件链、审计链、附件哈希，并重放事件与导出的状态比对。哈希链能发现局部改动，但发现不了有写库权限的人把整条链重算一遍，要防这一点需把链尾另存他处。

## 9. 关键验收与测试

| 编号 | 自动化证据 |
|---|---|
| T-3 | 随机事件序列：投影 = 重放；任意 seq 可重放；非法迁移零写入 |
| T-4 | 真实 `kill -9` 编排进程，重启后继续；交付推送恰好一次 |
| T-5 | 子 scope 超出父 scope 被拒；依赖未完成不调度 |
| T-7 | 三类预算超限均转 waiting |
| M-2、M-5 | 每次运行有清单；原策略回放逐条一致 |
| M-3 | 剔除、纠正后的下一次运行不再装载旧条目 |
| 隐私 | 跨租户、跨项目、不可见条目在任何接口都取不到内容 |
| R-4 | 标注集上 R3 召回 100%；分析异常时判 R3 |
| R-5 | 验证器请求体不含执行过程；埋点缺陷集检出率报告 |
| R-6 | 无选项的决策到不了人 |
| T-9 | 假 GitHub / Linear / 告警服务端：重复投递、签名错、应答丢失、崩溃恢复、限流都不重复建任务、PR 或评论；自己的回写不触发自己 |
| 发布 | 一次确认不执行；两次后恰好执行一次；中途崩溃转人而不重放 |
| R-9、R-10 | 系统与 agent 无法自授权；抽检失败即降级 |
| T-11 | 令牌缺省拒绝、不能验收与授权；MCP 两种接法对真服务；webhook 签名、退避、死信、SSRF |
| R-12 | 个人上限、跨零点与夏令时的免打扰、摘要时间；R3 不受影响 |
| 登录 | 本地假 IdP 走全流程；state / nonce / code 注入 / 重放 / mix-up / 开放重定向 |
| 导出 | 改一个字、少一行、换一条事件都能被校验脚本发现 |
| 闭环 | PRD §9 示例端到端脚本：委派 → 契约 → 并行 → 决策 → 聚合审阅 → 记忆纠错重跑 → 验收 → 沉淀 |

## 10. 不能由代码证明的事

- 一次通过率、R1 审阅 30 秒、契约确认 60 秒、归属准确率 95%：系统会测量，但要有真实模型和真实用户才有意义。仓库内的数字来自 mock 与合成集，报告里按此标注。
- 100 倍与 VOAH 基线：等 M0 的客户数据。
- 生产形态：单写者 SQLite，未做水平扩展；多租户是逻辑隔离。云上多租户上线前需要独立的隔离评审。

- 被 `.gitignore` 忽略的文件（如 `node_modules/`）不进 diff，也不交付，但判据命令在同一工作区里运行时看得到它们。执行者若改动已安装的依赖来让测试通过，审阅卡上看不出来；高风险仓库应在 CI 的干净检出里再跑一遍。
- 归属判断的无模型路径在 65 条合成消息上首测 86.2%，低于 PRD 的 95%；该问却直接归入的情况偏多。界面因此始终显示归到了哪里，并提供一步撤销。

## 11. 留给你定的三件事

先按默认值实现，都可以低成本改。

1. **不可逆动作的双人要求。** 默认：R3 要两次确认，允许同一人确认两次；`requireTwoPeople` 打开后必须是不同的人。
2. **验收后的动作。** 默认：推送 `tna/<任务>` 分支，配了 GitHub 的再开 PR；不自动合并，不自动发布。配了 `release` 的，发布命令要人两次确认才执行。
3. **第三方执行端**（PRD §13.3）。已接：Claude Code、Codex、ACP、自带的 pi 与自有网关都实现同一个 `Executor`，在同一个列表里，由 `AgentExecutor` 统一准备工作区、裁决、审计和事后复查。留给你定的是缺省用哪个，现在是有已登录的就用已登录的。
