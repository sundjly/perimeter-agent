# TNA HTTP 接口契约

前端与服务端的唯一约定。类型名指 `src/tna/types.ts`；改接口先改这里。

## 1. 通则

- 前缀 `/api/v1`，请求与响应都是 JSON（UTF-8）。请求体上限 256 KiB。时间一律是毫秒时间戳。
- 文本上限（按字符）：`/messages` 的 `text`、`background` 与触发器、定时任务的正文 16384；触发标题 500（Webhook 为 200），链接 2000；审阅意见、提交说明、各类原因 4000。超出回 400 并指出字段。
- 身份：demo 模式用 `Authorization: Bearer <共享 token>` 加 `X-Actor: <名字>`；production 模式用 JWT（Bearer 或登录会话 cookie）。两种模式都可以用访问令牌（`Authorization: Bearer tna_tok_…`，见 §12），只能调用 §12 列出的那些接口。**请求体里的任何身份字段都不被采信。**
- cookie 会话的写请求必须带 `X-CSRF-Token`，且 Origin 精确匹配。
- 写请求可带 `Idempotency-Key`（≤ 128 字符）：同键同内容返回首次结果（会话接口除外）。记忆写接口只记结果里的 id 与标志位，重发时返回该条目的现状；账本不存记忆正文，删除记忆时一并清掉相关记录。
- 乐观并发：会改变审阅结论的写请求带 `expectedVersion`（= `Task.version`），不匹配返回 409。
- 错误体：`{ "error": { "code": TnaErrorCode, "message": string } }`。`message` 可直接给用户看。

| code | 状态码 | 前端应当 |
|---|---|---|
| `invalid_input`、`gate_rejected` | 400 | 显示 message |
| 未登录 | 401，code=`unauthenticated` | 回到登录 |
| `forbidden` | 403 | 显示 message |
| `not_found` | 404 | 对象不存在或无权查看，两者不区分 |
| `conflict`、`invalid_transition`、`idempotency_mismatch` | 409 | 刷新对象后重试 |
| `unavailable` | 503 | 稍后重试 |
| 传输层拒绝 | 405 / 413 / 415（`invalid_input`）、421（`forbidden`）、429 / 500（`unavailable`） | 按 code 处理 |

## 2. 会话与项目

| 方法与路径 | 请求 | 响应 |
|---|---|---|
| `GET /me` | — | `{ actor, tenantId, mode: "demo"\|"production"\|"token", csrfToken?, admin: boolean, agent?, scopes?, practice? }`（`agent`、`scopes` 只在用访问令牌时有；`practice: true` 表示这是 `tna try` 的练习） |
| `GET /projects` | — | `{ projects: ProjectView[] }` |
| `POST /session` | 无请求体；须带 Bearer 凭证且 Origin 命中 | `{}` 并下发会话 cookie |
| `DELETE /session` | — | `{ logoutUrl? }` 并清除 cookie。给了 `logoutUrl` 就把浏览器带过去，退掉公司账号那边的会话 |
| `POST /session/cli` | `{ challenge }`（verifier 的 SHA-256，base64url） | `{ code }`，60 秒内有效、只能用一次。只有浏览器会话能调，给 `tna login` 用 |
| `POST /auth/cli`（不在 `/api/v1` 下） | `{ code, verifier }` | `{ session }`：与浏览器同一份会话，浏览器退出它也失效。带 `Origin` 的请求一律 403 |
| `GET /auth/config`（不在 `/api/v1` 下） | — | `{ oidc: boolean }`，不用登录 |
| `GET /auth/oidc/login?return=#/…` | — | 303 到公司登录页（Authorization Code + PKCE S256）。`return` 只接受本站的界面路由，别的一律回首页 |
| `GET /auth/oidc/callback` | 由 IdP 跳回 | 303 回界面；失败时地址带 `?login=denied\|expired\|failed\|unavailable\|no_tenant` |

`ProjectView = { id, name, owner, repos: { id, name, checks: { id, label }[] }[], taskTypes: string[], defaults: { budget: Budget, autonomy: AutonomyLevel }, isOwner: boolean }`

## 3. 委派与归属

| 方法与路径 | 请求 | 响应 |
|---|---|---|
| `POST /messages` | `{ text, project?, taskId?, kind?: "task"\|"requirement", background? }` | `MessageResult` |
| `POST /messages/:id/reassign` | `{ taskId }` 或 `{ newTask: true, project? }` | `MessageResult` |
| `POST /messages/:id/undo` | — | `MessageResult` |
| `POST /tasks/:id/merge` | `{ into }` | `{ task }`（`into` 的新状态） |

```ts
MessageResult = {
  messageId: string,
  action: "attached" | "created" | "ask" | "chat" | "undone",
  task?: TaskSummary,                 // attached / created
  options?: { taskId: string, title: string, confidence: number, reason: string }[],  // ask
  reason: string,                     // 一句话：为什么这样归
  canRecreate?: true,                 // 仅 undo：可直接 reassign { newTask: true } 另建任务
}
```

撤销或改归属时，照这句话做过事的任务会回到执行中把那部分拿掉（已验收、已取消的不动）。撤销后的消息只能再 `reassign { newTask: true }`。

`taskId` 给定时直接归入，不做判断。`action=ask` 时前端让人在 `options` 与「新任务」之间选，再调 `reassign`。

`ask` 没人回答时也在 `GET /inbox` 里：`id` 为 `route:<messageId>`，`category: "decision"`，`routes` 是前几个决策选项对应的任务 id（其后一项是新任务），`decision.timeout` 到了按新任务处理。回答：`POST /decisions/<taskId>/<messageId>/resolve { option }`，或照常调 `reassign`。已回答再答回 409。

`newTask` 建任务要有项目：依次取 `project`、消息自带的项目、本人最近任务的项目；都没有且不止一个项目时回 400 `invalid_input`「请指明项目」，前端让人选一个再发。闲聊判断（`chat`）也可以这样改成任务。

## 4. 任务

```ts
TaskSummary = Pick<Task, "id"|"kind"|"taskType"|"project"|"title"|"state"|"ball"|"waitingOn"|"size"|"createdAt"|"updatedAt"|"version">
  & { risk?: RiskLevel, parent?: string, children: number, blocking: number, autonomy?: AutonomyLevel, costUsd: number, delegator: string, executor: string, pullRequests?: PullRequest[], releasedAt?: number }
```

| 方法与路径 | 请求 | 响应 |
|---|---|---|
| `GET /tasks?project=&state=a,b&parent=&kind=&limit=&before=` | — | `{ tasks: TaskSummary[], next?: string }` |
| `GET /tasks/:id` | — | `{ task: Task, summary: TaskSummary, draftHash?: string, progress?: AggregateProgress, rollup?: { activeMs, costUsd, interruptsUsed, decisions }, children: TaskSummary[] }`（`rollup`：有子任务时，父子合计；`draftHash`：当前契约草案的标识） |
| `GET /tasks/:id?at=` | 事件序号，或带时区的 ISO 时间 | `{ task, history: { seq, time, version, readOnly: true } }`：按事件重放出当时的任务；只读，权限同现查；那时任务还不存在返回 404。命令行 `tna show <id> --at <…>` |
| `GET /tasks/:id/events?from=` | — | `{ events: TaskEvent[] }` |
| `GET /tasks/:id/brief` | — | `{ brief: TaskBrief, markdown: string }`：`nextStep` 写明谁做什么；含不确定、取舍、按意图的改动、验证与风险、成果位置、返工原因；`context` 是最近一次运行装了全文、只列标题、agent 自己读的条数；`markdown` 约一页 |
| `GET /tasks/:id/artifacts/:artifactId` | — | `text/plain`，强制 `nosniff`、`Content-Disposition: attachment`；正文超过 1 MiB（截图 8 MiB）时截断并带 `X-Truncated: 1`；父任务路径也能取到可见的直接子任务的产物，同号不同内容返回 409 |
| `GET /tasks/:id/evidence/:evidenceId` | — | 同上；截图为 `image/png` |
| `POST /tasks/:id/confirm` | `ConfirmRequest` | `{ task }` |
| `POST /tasks/:id/redraft` | `{ goal?, background? }` | `{ task }` |
| `POST /tasks/:id/cancel` | `{ reason }` | `{ task }` |
| `POST /tasks/:id/retry` | `{ reason }` | `{ task }` |
| `POST /tasks/:id/takeover` | — | `{ task }` |
| `POST /tasks/:id/submit` | `{ summary }`（接管人提交） | `{ task }` |
| `POST /tasks/:id/handoff` | `{ to, note }` | `{ task }` |
| `POST /tasks/:id/executor` | `{ executor: { agent, model? }, reason }`；换 agent 或模型，从现有改动接着做 | `{ task }` |
| `POST /tasks/:id/autonomy` | `{ level, reason }` | `{ task }` |
| `POST /tasks/:id/steps/:stepId/flag` | —：`card.stepReview` 里的这一步不该自动放行（只限本人）。过滤 agent 放的：关掉这个项目的过滤 agent；人允许过的：收回这个任务里的允许 | `{ task }` |
| `POST /projects/:id/step-filter` | `{ on: boolean }`：过滤 agent 开关（只限项目负责人本人） | `{ on }` |
| `POST /tasks/:id/findings/dismiss` | `{ expectedVersion, evidenceId, reason }`：把验证方的一条阻断意见标为误报（只限本人） | `{ task }` |
| `POST /tasks/:id/defects` | `{ description }`（验收后发现的缺陷） | `{ task }` |

```ts
ConfirmRequest = {
  expectedVersion: number, tookMs?: number, size?: RequirementSize,
  draftHash?: string,   // 人看的是哪一版草案；criteria 里沿用草案判据（带 id）时必填，不符返回 409
  // 以草案为底的编辑；缺省 = 原样确认
  criteria?: { id?: string, text: string, check: "machine"|"human", checkId?: string, repo?: string }[],
  constraints?: string[], budget?: Budget, autonomy?: AutonomyLevel,
  // 拆成几步，每步一个 agent（缺省随 executor）。同一仓库里有 dependsOn 的，后一步从前一步的成果起步
  subtasks?: { key: string, goal: string, repo: string, criteriaIds: string[], dependsOn: string[], executor?: { agent: string, model?: string } }[],
  rivals?: { agent: string, model?: string }[],   // 比稿：再找这几个各做一份，最多 3 个
}
```

**接力。** 同一仓库里有先后的子任务排成一条线（两个不相干的都要被第三个接着做时，它们也会分先后），各自的 diff 只含自己的改动。前一步重新送审或被取消后，后面已经动过手的收到 `upstream.changed`，改动搬到新起点上重做；有冲突时文件里留 `<<<<<<<` 标记。人接管着的不自动重做，提交时才搬，有冲突就退回并列出文件。没有配置 `source` 的仓库做不到，返回 400。`criteriaIds` 没分到的判据：机器检查每一步都跑，要人判断的归最后一步。

**比稿。** 带 `rivals` 时同一份契约复制成几个任务，执行者各不相同（同一个 agent 的同一个模型返回 400），互相记在 `task.relations.rivals`。各自执行、各自检查、各自独立验证，不参与自动验收与批量接受。都送审时收件箱只占一格；`ReviewCard.rivals` 列出每一份的验证结论、通过的标准、风险、文件数与花费，证据更足的在前。接受其中一份，其余的自动取消。拆成子任务的需求、来自 issue / 流水线 / 告警的任务、`L0` 任务不能比稿。

机器判据的命令不能由请求直接给出：`id` 指向草案里已有的判据则沿用其命令；新增机器判据只能用 `checkId` 引用项目配置里的检查。

## 5. 收件箱、决策、审阅

| 方法与路径 | 请求 | 响应 |
|---|---|---|
| `GET /inbox` | — | `{ items: InboxItem[], digest: InboxItem[], groups: { taskType, project, taskIds }[], interruptsToday: number, interruptLimit: number, quietUntil?, nextDigestAt?, budget?: { month, ratio, total, limit, currency } }`（`interruptLimit` 已按个人设置取小；`budget` 只给管理员） |
| `POST /decisions/:taskId/:requestId/resolve` | `{ option: number, note? }` | `{ task }` |
| `GET /tasks/:id/card` | — | `{ card: ReviewCard, version: number }` |
| `POST /tasks/:id/accept` | `{ expectedVersion, inspected: string[], attentionMs? }` | `{ task, confirmed: number, required: number }` |
| `POST /tasks/:id/request-changes` | `{ expectedVersion, summary, commentIds?: string[], cause?, theme?, attentionMs? }` | `{ task }` |
| `POST /tasks/:id/reject` | `{ expectedVersion, reason, attentionMs? }` | `{ task }` |
| `POST /tasks/:id/comments` | `{ text, anchor?, cause? }` | `{ task, commentId }` |
| `POST /tasks/:id/comments/:commentId/withdraw` | — | `{ task }` |
| `POST /tasks/:id/delivery/retry` | `{ repo? }`（缺省 = 全部卡住的仓库） | `{ task, pending: boolean }` |
| `POST /tasks/:id/delivery/abandon` | `{ repo, reason }` | `{ task }` |
| `POST /batch/accept` | `{ items: { taskId, expectedVersion, inspected }[] }` | `{ results: { taskId, ok: boolean, error? }[] }` |
| `POST /attention` | `{ taskId, surface: "contract"\|"decision"\|"review"\|"other", ms }` | `{}` |

- R3 的 `accept` 第一次只记确认（`confirmed: 1, required: 2`，任务仍在 `in_review`），第二次才验收。前端必须把两次操作做成两个明确动作，不得自动补发。
- `inspected` 必须包含 `card.mustInspect` 的全部区块，否则 403。区块 id：`criteria`、`unverified`、`risk`、`notes`、`changes`、`verifier`。
- 批量接受逐条校验、逐条生效；R3 与抽中复核的任务不允许进批量。
- 抽中复核的任务：`card.sampled = true`，`mustInspect` 至少含 `criteria`、`changes`、`verifier`，不出现在收件箱的 `groups` 里。
- `card.irreversible: EffectClass[]`：本次改动里的不可逆操作类别（父任务为子任务的并集），供第二步确认逐项列出。验收本身只推送分支，不执行这些操作。
- 撤回评论：评论作者或能操作该任务的人，只限 `open` 的评论；撤回后 `ReviewComment.status` 为 `"withdrawn"`，仍出现在卡片里，但不能再带进要求修改。`:id` 可以是父任务（卡片里含子任务的评论）。
- 交给 agent 的评论只限能操作该任务的人写的未处理评论；要求修改时带了 `commentIds` 的，当时未勾选的评论不再带给 agent。
- 卡住的交付：收件箱条目带 `InboxItem.delivery?: { repo, status: "conflict"|"failed"|"manual" }`（`manual` = 查不清推没推出去）。只对已验收任务；重试从不强推。
- `delivery/retry` 最多等 10 秒（不超过处理超时的一半）。`pending: false` 表示这次尝试已结束，是否成功看收件箱里该条目还在不在（成功的同时有 `delivery.recorded` 事件与 `task.delivery` 记录）；`pending: true` 表示推送仍在后台进行，结果从收件箱和事件流得知，重复提交不会并发推送。
- 评论锚点 `anchor`：`{ artifactId, path?, line?, quote? }` 指 diff 的一行；`selector: "block:N"` 加 `quote` 指文档第 N 段（从 0 数）；`region: { x, y, w, h }`（0–1，相对图片宽高）加 `viewport` 指截图上的一块，此时 `artifactId` 填截图证据的 id。位置会原样写进返工提示词。处理过的评论带 `addressedIn`（在第几次提交里处理的）。
- 证据 `kind: "counter"` 是反证的结果（没有正文）：`counter: { repo, old?, fresh?: "pass"|"fail", dropped[], idle[], unreached[], tried, caught, missed: { path, line, from, to }[], left, held[], live, skipped? }`；有 `skipped` 时其余不作数。
- 证据除测试与截图外还有 `kind: "perf"`（`perf: { before?, after, unit, changePct?, better, tolerancePct }`，变差超过容差时 `ok: false`）与 `kind: "repro"`（没有正文，`repro` 里是起点、分支、要跑的命令和预览地址）。截图的 `shot: { path, viewport, diffRatio?, changed? }` 里 `diffRatio: 0` 表示没有可见变化。改过的文档全文是 `kind: "document"` 的产物。
- `delivery/abandon` 表示人已经自己处理掉了：不再尝试，原因记进任务日志；正在尝试时返回 409 `conflict`。

### 预览、接管、方案稿、推送

| 方法与路径 | 请求 | 响应 |
|---|---|---|
| `GET /tasks/:id/preview` | — | `Preview` |
| `POST /tasks/:id/preview` | —（起送审那一版；已在跑就返回现状） | `Preview` |
| `POST /tasks/:id/preview/stop` | — | `Preview` |
| `GET /tasks/:id/workspace` | — | `{ available: true, path }` 或 `{ available: false, reason: "remote"\|"not_yours"\|"missing" }` |
| `GET /tasks/:id/decisions/:requestId/options/:n` | — | 方案稿正文：图片，或 `text/plain` 的 markdown / HTML 源码 |
| `POST /tasks/:id/decisions/:requestId/options/:n/open` | —（仅 HTML 稿） | `{ url: "/tna-sandbox/<票据>" }`，10 分钟内有效 |
| `GET /push` | — | `{ enabled, publicKey?, native }`，`native` = 手机应用能登记推送 |
| `POST /push/subscriptions` | `{ endpoint, keys: { p256dh, auth }, lang: "zh"\|"en" }` | `{}` |
| `POST /push/unsubscribe` | `{ endpoint }` | `{}` |
| `POST /push/test` | — | `{ devices: number }` |

```ts
Preview = { available: boolean, sameMachine: boolean, state: "off"|"starting"|"running"|"failed",
  origin?, urls?: string[], since?, idleStopMs?, reason? }
```

预览地址的主机名总与你打开 TNA 用的不同（`localhost` ↔ `127.0.0.1`）：TNA 的会话 cookie 是 `SameSite=Strict`，被审的页面跨站发请求时带不上它。

- 预览只绑回环；`sameMachine: false` 时浏览器打不开它，要先转发端口。任务离开待审阅就自动停。
- 工作区路径只在 demo 模式、从本机访问、且本人正是接管人时给出。
- `/tna-sandbox/*` 不需要登录态，凭限时的随机票据取；响应自带 `sandbox; default-src 'none'`，脚本、表单、网络都不可用，只能嵌在本站页面里。
- 推送端点只接受已知浏览器厂商的推送域名；正文缺省只有类别，不含标题。

## 6. 记忆与上下文清单

| 方法与路径 | 请求 | 响应 |
|---|---|---|
| `GET /memories?layer=&namespace=&status=&q=` | — | `{ memories: MemoryView[] }` |
| `POST /memories` | `{ layer, namespace, content, subject?, tags?, visibleTo?, summary?, expiresAt? }` | `{ memory: MemoryView, superseded? }` |
| `GET /memories/:id/history` | — | `{ versions: MemoryEntry[] }` |
| `POST /memories/:id/confirm` · `/reject` | — | `{ memory }` |
| `POST /memories/:id/correct` | `{ content, manifestId?, was? }` | `{ memory, superseded?, rerun: boolean, recall? }` |
| `POST /memories/:id/stale` | `{ replacementId?, manifestId?, was? }` | `{ memory, rerun: boolean, recall? }` |
| `POST /memories/:id/recall` | — | `{ recall? }`；要能对这条记忆拍板 |
| `GET /recalls/:id` | — | `RecallView`：受影响任务（`cited` = agent 展开读过或说用过，`loaded` = 内容进过上下文）、学到的记忆、看不见的个数、是否截断 |
| `POST /recalls/:id` | `{ taskId, action: "fine"\|"fix" }` | `RecallView`；要能操作该任务；访问令牌不可用 |
| `DELETE /memories/:id` | — | `{}`；记着自己原话的条目，作者可删，负责人会收到通知 |
| `GET /memories/export` | — | `{ owner, entries, history }` |
| `GET /memories/notices` | — | `{ notices: MemoryNotice[] }` |
| `GET /memories/review-queue?project=` | — | `{ items: { entry: MemoryView, reason }[] }`；不带 `project` = 本人负责的全部项目 |
| `GET /manifests/:id` | — | `{ manifest: ContextManifest, removed: string[], citedBy: Record<string, string[]> }`（`removed`：本任务内已被人剔除的记忆 id，只含看得见的；`citedBy`：记忆 id 到引用过它的子任务标题） |
| `POST /manifests/:id/remove` | `{ memoryId }` | `{ rerun: boolean }` |
| `POST /manifests/:id/pin` | `{ memoryId, on: boolean }` | `{ memory }` |
| `GET /manifests/:id/why/:memoryId` | — | `{ included, cause?, detail }` |
| `GET /manifests/:id/open/:cite` | — | `{ rendered }`：清单里某个编号的全文；外部内容带数据围栏；剔除过、现在读不到的按不存在 |
| `POST /memories/session` | `{ commonDir, origin?, session, run }` | `{ manifestId?, count?, text? }`：给本机会话开始钩子用。认不出项目或没有内容时是 `{}`。访问令牌不能调 |

自己开的会话的清单（`taskId` 以 `session:` 开头）没有任务，只有本人能看和剔除。

`q` 按词查：顺序不限，命中多、词稀有的排前面，一个词都没对上的不返回。

清单条目的 `form`：`full`、`summary_with_pointer`、`index`（上下文里只有一行标题）、`native`（没装，agent 自己从仓库文件读，`tokens=0`）。`opened`＝本次运行里展开或查出来读过；`usage.cited`＝agent 在报告里说用到了；`outdated`＝来源文件里已经没有这句话；`scores` 是打分明细。清理队列的 `reason`：`often_removed`、`source_changed`、`no_sign_of_use`、`long_unused`。指标 `memory_cite_rate` 的分母是装了全文、被展开或被引用的条目（目录行与 `native` 不算），分子是 agent 自称引用的。

清单里同时带上、还没人给结论的矛盾对在 `conflicts`（`[后写的, 先有的][]`）。

`was` 取 `wrong`（原来就是错的）或 `outdated`（从今以后不适用，缺省）。`recall` 是追回记录的 id，收件箱里对应一项（`InboxItem.recall`）。登记逃逸缺陷也会建。

`MemoryView = MemoryEntry & { canDecide: boolean }`。`rerun=true` 表示有任务带着修正后的上下文重跑。带 `manifestId` = 人是在那个任务的清单上动手的：能操作该任务时，它装过这一条就重跑，不看 agent 自述引用。经 `/confirm` 或 `POST /memories` 同主题新写取代旧条目时同样重跑（响应不带 `rerun`）。任务层记忆只有能操作该任务的人能生效、确认、置顶、标过期，其他人写入或纠正只成为提议。

## 7. 治理与度量

| 方法与路径 | 请求 | 响应 |
|---|---|---|
| `GET /grants` | — | `{ grants: AutonomyGrant[] }` |
| `POST /grants` | `{ taskType, repo, level, sampleRate }` | `{ grant }` |
| `POST /grants/rollback` | `{ by: "unit", taskType, repo, reason }` · `{ by: "confirmer", confirmer, reason }` · `{ by: "all", reason }` | `{ grants }` |
| `GET /proposals` | — | `{ proposals: PolicyProposal[] }` |
| `POST /proposals/:id/confirm` · `/dismiss` | `{ content? }`（只对 `confirm` 的记忆提议有意义：确认前改过措辞） | `{ proposal }` |
| `POST /spot-checks/:taskId` | `{ pass: boolean, note? }` | `{ task }` |
| `GET /cockpit?project=` | — | `Cockpit` |
| `GET /metrics?project=&from=&to=` | — | `Metrics` |
| `GET /metrics/trend?project=&weeks=` | `weeks` 2–26，缺省 12 | `{ from, to, series: { id, label, unit, target?, goal?, points: { from, to, value, numerator, denominator }[] }[] }` |

授权、回滚与策略确认只对项目负责人或管理员开放。

```ts
Cockpit = {
  byState: Partial<Record<TaskState, number>>, active: number, waitingOnHuman: number,
  slots: { used: number, total: number },
  requirements: { task: TaskSummary, progress: AggregateProgress }[],
  blocked: { task: TaskSummary, reason: string }[],
  spend: { todayUsd: number, totalUsd: number },
}
Metrics = {
  // 分母为零时 value 为 null，前端显示「暂无数据」，不得显示 0
  items: { id: string, label: string, value: number | null, unit: "ratio"|"count"|"ms"|"usd"|"points_per_hour",
           target?: string, goal?: { op: ">="|"<=", value: number },   // goal 只在目标写得成一个数时有，画目标线用
           numerator: number, denominator: number, note?: string }[],
  // 按项目与规模档分别报告，不跨项目平均。size=null 是该项目全部规模
  groups: Record<"voah"|"cycle_ms"|"escaped_rate", { project, size: "S"|"M"|"L"|null, value, numerator, denominator,
           baseline: { version, value, samples, sufficient } | null,   // 没有锁定的基线时为 null，界面显示「未校准」
           multiple: number | null }[]>,
  generatedAt: number,
}
```

## 8. 触发器、集成与发布

### 8.1 触发器

`POST /hooks/:source`：不走用户鉴权，只认签名。头 `X-TNA-Timestamp`（毫秒，偏差 ≤ 5 分钟）、`X-TNA-Delivery`（去重 id）、`X-TNA-Signature: sha256=<hex>`，签名内容为 `<timestamp>.<delivery>.<原始请求体>`。请求体 `{ title, body?, url?, taskType? }` 一律按外部资料处理：可以创建待确认契约的任务，不能自动开始执行。成功返回 `202 { taskId }`，重复投递返回同一 `taskId`。上限见 §1。

配置里 `kind` 不是 `generic` 的来源用各家官方的鉴权，请求体上限 2 MiB，成功返回 `202 { accepted: true, duplicate: boolean }`：先落库再应答，处理在后台，失败会重试。签名不对与来源不存在同样回 401。

| kind | 鉴权 | 去重 | 认得的事件 |
|---|---|---|---|
| `github` | `X-Hub-Signature-256` | `X-GitHub-Delivery`；CI 按仓库 + 流水线 + 分支 | `workflow_run`、`check_suite`、`issues`、`pull_request`、`status` |
| `linear` | `Linear-Signature`，`webhookTimestamp` 偏差 ≤ 5 分钟 | `Linear-Delivery` | `Issue` |
| `alertmanager` | `Authorization: Bearer <密钥>` | `fingerprint` + `startsAt` | 每次最多 100 条告警 |
| `sentry` | `Sentry-Hook-Signature` | `Request-ID`；按 issue id | `issue`、`event_alert`、`metric_alert` |

投递 id 不在各家的签名范围内，所以换 id 重放旧内容仍会被接收；后续处理按内容的时间与「第几次发生」判断，不会因此多建任务。不认得的事件照样回 202。

定时任务的来源记为 `schedule.<id>`（Webhook 来源名不含点，两者不会撞）；标题与正文超限时启动即报错。

### 8.2 集成状态

| 方法与路径 | 请求 | 响应 |
|---|---|---|
| `GET /integrations` | — | `{ connections: Connection[] }`（只含看得见的项目） |
| `POST /integrations/:id/retry` | — | `{ connection }`；只限项目负责人与管理员 |

```ts
Connection = {
  id: string, kind: "delivery"|"requirement"|"hook", provider: "github"|"linear"|"alertmanager"|"sentry"|"generic",
  project: string, name: string, status: "ok"|"error"|"waiting", lastAt: number | null, error?: string, errorAt?: number,
  linked?: number, problems: { taskId?: string, label: string, error: string }[],
}
```

任务上的 `Task.origin`（来源）、`Task.pullRequests`、`Task.releases`、`Task.releasedAt` 见 `types.ts`。其中的 `url` 来自外部，前端只对 http(s) 给链接。卡在 GitHub 这一段的交付沿用 §5 的 `delivery/retry` 与 `delivery/abandon`。

### 8.3 发布

| 方法与路径 | 请求 | 响应 |
|---|---|---|
| `POST /tasks/:id/release/check` | `{ repo }` | `{ task }`；检查在后台跑，结果见 `release.checked` 事件 |
| `POST /tasks/:id/release/confirm` | `{ repo, attempt, commit, confirmed }` | `{ task, confirmed, required: 2 }` |
| `POST /tasks/:id/release/resolve` | `{ repo, released: boolean, note }` | `{ task }`；只用于 `status: "unknown"` |
| `POST /tasks/:id/release/abandon` | `{ repo, reason }` | `{ task }` |

- 确认的是看到的那一次检查：`attempt`、`commit` 与当前不符，或 `confirmed`（页面上已有的确认次数，0 或 1）已经变了，返回 409。前端必须把两次确认做成两个明确动作。
- 第二次确认后立即在后台执行配置里的命令；请求不能指定或改动命令。
- 收件箱条目带 `InboxItem.release?: { repo, status }`：等确认的是 `decision`，检查没过、失败与查不清的是 `exception`。

## 9. 事件流

`GET /stream?since=<gseq>`：SSE。因为 `EventSource` 不能带头，前端用 `fetch` 读流。每条：

```text
id: <gseq>
event: task
data: { "gseq", "taskId", "type", "state", "version", "at" }
```

只通知变化，不带内容，收到后按需拉取。每 20 秒一条注释行保活。断线后用最后的 `gseq` 续传；`event: reset` 表示缺口过大，应整体刷新。

## 10. 链路、观测与外观

| 方法与路径 | 说明 |
|---|---|
| `GET /tasks/:id/trace` | 这个任务（含看得见的子任务）从提问到交付的每一步 |
| `GET /tasks/:id/trace?format=otlp` | 同样的内容，OTLP/JSON 格式；进行中的步骤不导出 |
| `GET /observability?project&hours` | 一段时间内的汇总，`hours` 1–168，缺省 24。只统计本人看得见的任务 |
| `GET /observability/integrity?project` | 重算事件日志的哈希链。一次最多查 500 个任务，`total` 大于 `checked` 说明没查全 |
| `GET /me/preferences` | `{ preferences }`；没设过为 `null` |
| `POST /me/preferences` | `{ theme, mode, glass, lang?, notify? }`，整份覆盖。`lang` 为 `auto` / `zh` / `en`，`notify` 为是否弹系统提醒；不传的按 `auto` 和开处理 |

```ts
Span = {
  id, traceId, taskId, parentId?, runId?, name,
  kind: "route"|"draft"|"context"|"run"|"model"|"tool"|"verify"|"check"|"diff"|"deliver"|"human"|"queue",
  status: "running"|"ok"|"error"|"denied"|"cancelled"|"lost",   // denied = 策略拦下；lost = 服务重启时断掉
  startedAt, endedAt?, attrs: Record<string, string|number|boolean>,
}
Trace = { now, traceId, spans: Span[], tasks: { id, title, state, events, dropped, chain: { ok, brokenAt? } }[] }
Observability = {
  now, from, truncated, slots: { used, total }, queue: { waiting, oldestSince: number|null }, denied,
  kinds: { kind, count, failed, p50, p95, max }[], series: { at, count, failed }[],   // 固定 24 段
  running: Brief[], failures: Brief[],                                               // 各最多 20 条
  api?: { since, routes: { route, count, failed, p50, p95 }[] },                      // 只给管理员（demo 令牌也给）
}
Preferences = { theme: "graphite"|"ocean"|"forest"|"dusk"|"amber"|"rose", mode: "auto"|"light"|"dark", glass: boolean }
```

`human` 和 `queue` 由事件推出，不单独存。`dropped` 是超过单任务上限（5000 步）没记下来的步数，大于 0 时合计偏小。

每个响应都带 `x-request-id`；5xx 时服务端日志里是同一个编号，界面的报错里也会显示它。

## 11. 静态页面

`GET /` 与 `/tna/*` 提供 `web/tna/`，带同源 CSP（`default-src 'self'`，无内联脚本与样式）、`nosniff`、`Referrer-Policy: no-referrer`、`frame-ancestors 'none'`。

## 12. 令牌、MCP 与管理

**访问令牌。** 明文 `tna_tok_<id>.<随机串>` 只在创建时返回一次，库里只存 sha256。令牌能做的不超过建它的人，管理员的令牌也没有管理权限。没列在下表里的接口一律 403：验收、确认契约、授权、发布、导出都必须本人在界面上做。R3 决策、计划与预算放行同样拒绝。以令牌做的事，事件里 `actor` 是 `{ kind: "agent", id: "agent:<名称>/<令牌 id>", onBehalfOf: <本人> }`。

| 作用域 | 能调用 |
|---|---|
| `read` | `GET` 的 `/me`、`/projects`、`/tasks…`、`/inbox`、`/memories`、`/memories/:id/history`、`/manifests/:id`、`/cockpit`、`/metrics`、`/stream`、`/openapi.json` |
| `delegate` | `POST /messages`、`/tasks/:id/comments`、`/memories/propose` |
| `review` | `POST /decisions/:taskId/:requestId/resolve`（只限选择题）、`/tasks/:id/request-changes` |

限定了项目的令牌看不到别的项目，也看不到个人记忆。

| 方法与路径 | 请求 | 响应 | 谁能用 |
|---|---|---|---|
| `GET /tokens?all=1` | — | `{ tokens, scopes }` | 本人；`all` 只给管理员 |
| `POST /tokens` | `{ kind: "personal"\|"service", name, scopes, projects?, days }`（1–365 天） | `{ token, secret }` | 本人；`service` 只给管理员且必须限定项目 |
| `POST /tokens/:id/revoke` | — | `{ token }` | 本人或管理员 |
| `POST /memories/propose` | `{ namespace, content, key? }` | 只作提议，等人确认后才生效 | 成员 |
| `GET /admin/members` | — | `{ admins, projects, outbound }` | 负责人、管理员 |
| `GET /baselines?project=` | — | `{ projects: { project, versions, current, calibration }[] }` | 负责人、管理员 |
| `POST /baselines` | `{ project, format: "csv"\|"json", content, note? }`，≤ 4 MiB、5000 条 | `{ baseline }`；有一条不合格就整份拒绝并点名 | 同上 |
| `POST /baselines/:project/:version/lock` | — | `{ baseline }`；锁定后不可改、不可删 | 同上 |
| `GET /size-reviews` · `POST /size-reviews/:taskId` | `{ size, note? }` | 本月抽中的 5% 需求与复核结果 | 项目负责人 |
| `GET /billing?month=2026-01&format=csv\|json` | — | `{ bill, alerts, payment: "none" }`；带 `format` 时是下载文件 | 管理员 |
| `GET /admin/audit?before=&limit=&action=` · `/admin/audit/verify` | — | `{ entries, more }` · `{ ok, checked, brokenAt? }` | 管理员 |
| `POST /admin/export` | `{ blobs? }` | NDJSON 流；先留痕再开始传 | 管理员 |
| `GET/POST /admin/webhooks` · `POST /admin/webhooks/:id/disable` | `{ url, events, projects? }` | `{ subscription, secret }`，密钥只返回一次 | 管理员 |
| `GET /admin/deliveries?subscription=&status=` · `POST /admin/deliveries/:id/redeliver` | — | `{ deliveries }` · `{ delivery }`；只有死信能重投 | 管理员 |
| `GET/POST /me/focus` | `{ dailyLimit?, quiet?: { from, to }, digestAt: string[], timeZone }`，时刻写 `HH:MM` | `{ focus, adminLimit }` | 本人 |
| `GET /openapi.json` | — | OpenAPI 3.1，由路由表生成 | 登录即可 |

基线 CSV 的列：`id,proposed_at,released_at,size,escaped_defects`，加至少一个 `hours_<角色>`。JSON 是 `{ id, proposedAt, releasedAt, size, hours: { 角色: 小时 }, escapedDefects }` 的数组。带时刻的时间必须写时区。

**出站 webhook。** 请求体 `{ id, event, at, task: { id, project, kind, state, version } }`，不含标题和正文。头 `x-tna-event`、`x-tna-delivery`（重试不变，用来去重）、`x-tna-timestamp`（毫秒）、`x-tna-signature: sha256=<hex>`，签名内容 `<timestamp>.<delivery>.<原始请求体>`。只发 https 与配置里列出的主机，不跟随跳转，解析到内网地址不连。失败后等 1、5、15、60、240、720 分钟重试，用尽进死信。

**MCP。** `POST /mcp`：JSON-RPC 2.0，协议版本 2025-06-18，无会话、不推流（`GET` 回 405），只认访问令牌，每次调用走同样的权限检查。工具：`delegate_task`、`list_tasks`、`get_task`、`get_brief`、`list_inbox`、`get_review_card`、`resolve_decision`、`comment`、`search_memory`、`propose_memory`。stdio 版见 [README](README.md#让别的-agent-委派给-tna)。

## 13. 项目知识：导入、模板、技能、装载策略、校准

除注明外，写接口只对项目负责人开放；看不见的项目、任务、记忆一律 404。

| 方法与路径 | 请求 | 响应 |
|---|---|---|
| `GET /projects/:id/import` | — | `{ imports, pending: MemoryView[], vanished: MemoryView[] }`（`vanished`：来源文档里已经没有的条目） |
| `POST /projects/:id/import/repos` | `{ repos?: string[] }`（缺省 = 全部） | `{ imports }` |
| `POST /projects/:id/import/documents` | `{ files: { path, text }[] }` | `{ imports }` |
| `POST /projects/:id/import/requirements` | `{ file, format: "csv"\|"json", text }` | `{ imports }` |
| `POST /memories/batch` | `{ items: { id, action: "confirm"\|"reject"\|"stale"\|"keep", content? }[] }`，最多 200 条 | `{ done, failed: { id, code, message }[] }`，逐条生效，权限同单条接口 |
| `POST /memories/:id/amend` | `{ visibleTo?, tags?, expiresAt?: number\|null }` | `{ memory }` |
| `POST /memories/notices/:id/resolve` | `{ keep?: "new"\|"old"\|"both", scope? }` | `{ rerun }`；`keep` 只用于「可能矛盾」的通知，不带则只关闭；`both` 带 `scope` 时把适用范围写进后写那条 |
| `POST /tasks/:id/comments/:commentId/remember` | `{ content? }` | `{ memory, rerun }`；能看见任务的人都可以提，未经负责人的只成为提议 |
| `GET /projects/:id/templates` | — | 模板与待确认的系统提议 |
| `POST /projects/:id/templates/:taskType` | `{ name, criteria, constraints, budget?, autonomy?, subtasks, autoConfirm? }`（`subtasks[].executor?` 指定由谁做；`autoConfirm: { sources, dailyLimit }` 让这些触发来源的任务按模板自动确认契约） | `{ template }` |
| `POST /projects/:id/templates/:taskType/status` · `DELETE /projects/:id/templates/:taskType` | `{ active }` · — | `{ template }` · 删除结果 |
| `POST /tasks/:id/template` | `{ name? }` | `{ template }`，非负责人得到 `{ proposal }`，等负责人确认；限能操作该任务的人，契约须已确认 |
| `POST /template-proposals/:id/confirm` · `/dismiss` | `{ body? }`（改过的模板）· — | `{ template }` · `{}` |
| `GET /projects/:id/skills` | — | `{ skills }`，含全部版本与评测结果 |
| `POST /skills/:id/revise` · `/evaluate` | `{ content }` · — | `{ skill }` · `{ evaluation }` |
| `POST /skills/:id/publish` | `{ acknowledged? }` | 未评测（样本少于 5）时必须带 `acknowledged: true`，否则拒绝 |
| `POST /skills/:id/rollback` · `/retire` | `{ version? }` · — | 发布后的技能与是否重跑 |
| `GET /routing-policy?project=` | — | 现行参数、来源与切换记录；不带 `project` = 整个租户，只限管理员 |
| `POST /routing-policy/compare` | `{ project?, change }` | 装载差异、被引用条目保留率、标注样本结果、一次通过率估计（含方法与样本量） |
| `POST /routing-policy/activate` · `/rollback` | `{ project?, change, note }` · `{ project?, note }` | `{ version }` |
| `GET /calibration` | — | 本人的校准记录，任何人都只能看自己的 |
| `GET /projects/:id/calibration` | — | `{ settings, verifier }`；不含任何人的个人结果 |
| `POST /projects/:id/calibration` | `{ everyDays, verifier, humans }`，`everyDays: 0` = 不定期投放 | `{ settings }` |
| `POST /projects/:id/calibration/start` | `{ verifier, humans }` | `{ started }` |

- `/import/` 下的请求体上限 2 MB；历史需求只提炼常见验收标准与术语，原文不入库。
- `change` 只写要改的参数：`tokenBudget`、`minScore`、`recencyHalfLifeDays`、`fullFormMaxTokens`、`usagePenalty`（只对没有 `indexBudget` 的旧版策略）、`indexBudget`、`weights`。比现行参数让标注样本装进更多不该装的记忆的，不能切换。
- 埋点混在本人的 `GET /inbox` 里，形状与真任务相同，走同一组 `/tasks/:id…` 接口。作出决定（`accept`、`request-changes`、`reject`，含 `/batch/accept` 的单条结果）时，响应多一个 `calibration` 字段，说明这是埋点、缺陷是什么、有没有发现。对埋点做其他写操作会让它作废，不计入结果。其他人访问同一编号得到 404。

## 14. 手机与桌面设备

配对过的设备用自己的凭证代表**本人**（和访问令牌不同：访问令牌的动作记在 agent 名下、只能做列出的几件事）。凭证 30 天不用作废；生产部署里满 90 天也要重新配对。随时能单独移除，立即生效。

| 方法与路径 | 请求 | 响应 |
|---|---|---|
| `GET /remote` | — | `{ configurable, mode: "off"\|"network"\|"proxy"\|"relay", listening, port?, url?, routes: { url, kind: "lan"\|"tailscale"\|"url"\|"relay" }[], addresses: string[], relay?: { url, state: "connecting"\|"online"\|"failed", error?, web, key: boolean }, error? }`；生产部署 `configurable: false`，`routes` 是公开地址。`addresses` 是应用实际用的地址，直连与中转都带着加密钥匙，写法见 [relay.md](relay.md#地址) |
| `POST /remote` | `{ mode, url? }`（`url` 必须是 https，`proxy` 时必填） | 同上；只限管理员，不能从设备上改 |
| `POST /remote/relay` | `{ url?, key? }`；`key` 是中转的登记口令，不给 `url` 就是不用中转了 | 同上；最多等 8 秒看连没连上，权限同 `POST /remote` |
| `POST /devices/pairings` | — | `{ code, expiresAt, link, urls, name }`；一次性，10 分钟。`link` 就是二维码内容，`#` 后面的 `k` 是隧道钥匙、`r` 是中转地址，都不会发给任何服务器；`urls` 只有手输得动的直连地址。不能从设备上发 |
| `GET /devices?all=1` | — | `{ devices: { id, owner, name, platform, createdAt, lastSeenAt, expiresAt, push, current }[] }`；`all` 只限管理员 |
| `POST /devices/:id/revoke` | — | `{}`；本人或管理员 |
| `POST /devices/push` · `DELETE /devices/push` | `{ token, lang: "zh"\|"en" }`（Expo 推送令牌）· — | `{}`；只有设备自己能调 |
| `POST /session/web` | — | `{ code }`，60 秒内打开 `/auth/web?code=…&to=#/…` 换网页会话；只有设备自己能调。`?for=home-screen` 的码给 iPhone「添加到主屏幕」用，10 分钟内有效 |

登录之前的三个地址，不在 `/api/v1` 下：

- `POST /auth/device`：`{ code, name, platform: "ios"\|"android"\|"macos"\|"windows"\|"linux"\|"web" }` → `{ device, credential, server: { id, name, urls } }`。只有 `ios`、`android` 返回 `credential`，其余下发 HttpOnly cookie（一直在用就自动续期）。一分钟内猜错 20 次后全部拒绝一分钟。
- `GET /auth/hello?device=…&nonce=…` → `{ server, proof }`，`proof = base64url(HMAC-SHA256(SHA-256(credential), "tna-hello\0" + device + "\0" + nonce))`。局域网地址会换主人，设备换到一个地址时先核对它，对上了才发凭证。
- `GET /auth/web`：见上。
- `GET /tna/app.json`：整个网页界面打成一份。浏览器经中转打开时，壳页面用它从电脑取界面代码。

**独立端口。** 本机模式的主端口始终只听回环，共享令牌只在那里有效。打开手机访问后另开一个端口（首次选定后不变）：只认设备凭证，只接受内网、链路本地与 Tailscale（`100.64.0.0/10`）来源，Host 只认内网 IP、`.local`、单段主机名、`*.ts.net` 与配置的公开地址；没有 `/hooks`、`/mcp`、`/auth/cli`。`proxy` 模式只听回环，由 `tailscale serve` 或自己的反向代理接入。`relay` 模式不开端口，只经中转。应用的接口在局域网里也走加密隧道，内嵌的网页界面仍是明文 http，见 [relay.md](relay.md#谁看得到什么)。

**手机应用的推送。** 每台手机自己开，经 Expo 转给苹果和谷歌，这条路没有端到端加密，缺省只含类别、任务编号、待办数和服务器编号；`push.includeTitle: true` 才带标题，`push.mobileApp: false` 整个关掉。
