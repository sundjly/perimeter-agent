# TNA HTTP 接口契约

前端与服务端的唯一约定。类型名指 `src/tna/types.ts`；改接口先改这里。

## 1. 通则

- 前缀 `/api/v1`，请求与响应都是 JSON（UTF-8）。请求体上限 256 KiB。时间一律是毫秒时间戳。
- 文本上限（按字符）：`/messages` 的 `text`、`background` 与触发器、定时任务的正文 16384；触发标题 500（Webhook 为 200），链接 2000；审阅意见、提交说明、各类原因 4000。超出回 400 并指出字段。
- 身份：demo 模式用 `Authorization: Bearer <共享 token>` 加 `X-Actor: <名字>`；production 模式用 JWT（Bearer 或登录会话 cookie）。**请求体里的任何身份字段都不被采信。**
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
| `GET /me` | — | `{ actor, tenantId, mode: "demo"\|"production", csrfToken?, admin: boolean }` |
| `GET /projects` | — | `{ projects: ProjectView[] }` |
| `POST /session` | 无请求体；须带 Bearer 凭证且 Origin 命中 | `{}` 并下发会话 cookie（仅 production） |
| `DELETE /session` | — | `{}` 并清除 cookie（仅 production） |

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
}
```

`taskId` 给定时直接归入，不做判断。`action=ask` 时前端让人在 `options` 与「新任务」之间选，再调 `reassign`。

`newTask` 建任务要有项目：依次取 `project`、消息自带的项目、本人最近任务的项目；都没有且不止一个项目时回 400 `invalid_input`「请指明项目」，前端让人选一个再发。闲聊判断（`chat`）也可以这样改成任务。

## 4. 任务

```ts
TaskSummary = Pick<Task, "id"|"kind"|"taskType"|"project"|"title"|"state"|"ball"|"waitingOn"|"size"|"createdAt"|"updatedAt"|"version">
  & { risk?: RiskLevel, parent?: string, children: number, blocking: number, autonomy?: AutonomyLevel, costUsd: number, delegator: string }
```

| 方法与路径 | 请求 | 响应 |
|---|---|---|
| `GET /tasks?project=&state=a,b&parent=&kind=&limit=&before=` | — | `{ tasks: TaskSummary[], next?: string }` |
| `GET /tasks/:id` | — | `{ task: Task, summary: TaskSummary, draftHash?: string, progress?: AggregateProgress, rollup?: { activeMs, costUsd, interruptsUsed, decisions }, children: TaskSummary[] }`（`rollup`：有子任务时，父子合计；`draftHash`：当前契约草案的标识） |
| `GET /tasks/:id/events?from=` | — | `{ events: TaskEvent[] }` |
| `GET /tasks/:id/brief` | — | `{ brief: TaskBrief, markdown: string }` |
| `GET /tasks/:id/artifacts/:artifactId` | — | `text/plain`，强制 `nosniff`、`Content-Disposition: attachment`；正文超过 1 MiB（截图 8 MiB）时截断并带 `X-Truncated: 1`；父任务路径也能取到可见的直接子任务的产物，同号不同内容返回 409 |
| `GET /tasks/:id/evidence/:evidenceId` | — | 同上；截图为 `image/png` |
| `POST /tasks/:id/confirm` | `ConfirmRequest` | `{ task }` |
| `POST /tasks/:id/redraft` | `{ goal?, background? }` | `{ task }` |
| `POST /tasks/:id/cancel` | `{ reason }` | `{ task }` |
| `POST /tasks/:id/retry` | `{ reason }` | `{ task }` |
| `POST /tasks/:id/takeover` | — | `{ task }` |
| `POST /tasks/:id/submit` | `{ summary }`（接管人提交） | `{ task }` |
| `POST /tasks/:id/handoff` | `{ to, note }` | `{ task }` |
| `POST /tasks/:id/autonomy` | `{ level, reason }` | `{ task }` |
| `POST /tasks/:id/defects` | `{ description }`（验收后发现的缺陷） | `{ task }` |

```ts
ConfirmRequest = {
  expectedVersion: number, tookMs?: number, size?: RequirementSize,
  draftHash?: string,   // 人看的是哪一版草案；criteria 里沿用草案判据（带 id）时必填，不符返回 409
  // 以草案为底的编辑；缺省 = 原样确认
  criteria?: { id?: string, text: string, check: "machine"|"human", checkId?: string, repo?: string }[],
  constraints?: string[], budget?: Budget, autonomy?: AutonomyLevel,
  subtasks?: SubtaskPlan[],
}
```

机器判据的命令不能由请求直接给出：`id` 指向草案里已有的判据则沿用其命令；新增机器判据只能用 `checkId` 引用项目配置里的检查。

## 5. 收件箱、决策、审阅

| 方法与路径 | 请求 | 响应 |
|---|---|---|
| `GET /inbox` | — | `{ items: InboxItem[], digest: InboxItem[], groups: { taskType, project, taskIds }[], interruptsToday: number, interruptLimit: number }` |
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
- `delivery/abandon` 表示人已经自己处理掉了：不再尝试，原因记进任务日志；正在尝试时返回 409 `conflict`。

## 6. 记忆与上下文清单

| 方法与路径 | 请求 | 响应 |
|---|---|---|
| `GET /memories?layer=&namespace=&status=&q=` | — | `{ memories: MemoryView[] }` |
| `POST /memories` | `{ layer, namespace, content, subject?, tags?, visibleTo?, summary?, expiresAt? }` | `{ memory: MemoryView, superseded? }` |
| `GET /memories/:id/history` | — | `{ versions: MemoryEntry[] }` |
| `POST /memories/:id/confirm` · `/reject` | — | `{ memory }` |
| `POST /memories/:id/correct` | `{ content }` | `{ memory, superseded?, rerun: boolean }` |
| `POST /memories/:id/stale` | `{ replacementId? }` | `{ memory, rerun: boolean }` |
| `DELETE /memories/:id` | — | `{}` |
| `GET /memories/export` | — | `{ owner, entries, history }` |
| `GET /memories/notices` | — | `{ notices: MemoryNotice[] }` |
| `GET /memories/review-queue?project=` | — | `{ items: { entry: MemoryView, reason }[] }`；不带 `project` = 本人负责的全部项目 |
| `GET /manifests/:id` | — | `{ manifest: ContextManifest, removed: string[], citedBy: Record<string, string[]> }`（`removed`：本任务内已被人剔除的记忆 id，只含看得见的；`citedBy`：记忆 id 到引用过它的子任务标题） |
| `POST /manifests/:id/remove` | `{ memoryId }` | `{ rerun: boolean }` |
| `POST /manifests/:id/pin` | `{ memoryId, on: boolean }` | `{ memory }` |
| `GET /manifests/:id/why/:memoryId` | — | `{ included, cause?, detail }` |

`MemoryView = MemoryEntry & { canDecide: boolean }`。`rerun=true` 表示这条记忆影响过当前结果，任务已带着修正后的上下文重跑。经 `/confirm` 或 `POST /memories` 同主题新写取代旧条目时同样重跑（响应不带 `rerun`）。任务层记忆只有能操作该任务的人能生效、确认、置顶、标过期，其他人写入或纠正只成为提议。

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
           target?: string, numerator: number, denominator: number, note?: string }[],
  generatedAt: number,
}
```

## 8. 触发器

`POST /hooks/:source`：不走用户鉴权，只认签名。头 `X-TNA-Timestamp`（毫秒，偏差 ≤ 5 分钟）、`X-TNA-Delivery`（去重 id）、`X-TNA-Signature: sha256=<hex>`，签名内容为 `<timestamp>.<delivery>.<原始请求体>`。请求体 `{ title, body?, url?, taskType? }` 一律按外部资料处理：可以创建待确认契约的任务，不能自动开始执行。成功返回 `202 { taskId }`，重复投递返回同一 `taskId`。上限见 §1。

定时任务的来源记为 `schedule.<id>`（Webhook 来源名不含点，两者不会撞）；标题与正文超限时启动即报错。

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

## 12. 项目知识：导入、模板、技能、装载策略、校准

除注明外，写接口只对项目负责人开放；看不见的项目、任务、记忆一律 404。

| 方法与路径 | 请求 | 响应 |
|---|---|---|
| `GET /projects/:id/import` | — | `{ imports, pending: MemoryView[], vanished: MemoryView[] }`（`vanished`：来源文档里已经没有的条目） |
| `POST /projects/:id/import/repos` | `{ repos?: string[] }`（缺省 = 全部） | `{ imports }` |
| `POST /projects/:id/import/documents` | `{ files: { path, text }[] }` | `{ imports }` |
| `POST /projects/:id/import/requirements` | `{ file, format: "csv"\|"json", text }` | `{ imports }` |
| `POST /memories/batch` | `{ items: { id, action: "confirm"\|"reject"\|"stale"\|"keep", content? }[] }`，最多 200 条 | `{ done, failed: { id, code, message }[] }`，逐条生效，权限同单条接口 |
| `POST /memories/:id/amend` | `{ visibleTo?, tags?, expiresAt?: number\|null }` | `{ memory }` |
| `POST /memories/notices/:id/resolve` | `{ keep?: "new"\|"old"\|"both" }` | `{ rerun }`；`keep` 只用于「可能矛盾」的通知，不带则只关闭 |
| `POST /tasks/:id/comments/:commentId/remember` | `{ content? }` | `{ memory, rerun }`；能看见任务的人都可以提，未经负责人的只成为提议 |
| `GET /projects/:id/templates` | — | 模板与待确认的系统提议 |
| `POST /projects/:id/templates/:taskType` | `{ name, criteria, constraints, budget?, autonomy?, subtasks }` | `{ template }` |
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
- `change` 只写要改的参数：`tokenBudget`、`minScore`、`recencyHalfLifeDays`、`fullFormMaxTokens`、`usagePenalty`、`weights`。会让标注样本装进不该装的记忆的参数不能切换。
- 埋点混在本人的 `GET /inbox` 里，形状与真任务相同，走同一组 `/tasks/:id…` 接口。作出决定（`accept`、`request-changes`、`reject`，含 `/batch/accept` 的单条结果）时，响应多一个 `calibration` 字段，说明这是埋点、缺陷是什么、有没有发现。对埋点做其他写操作会让它作废，不计入结果。其他人访问同一编号得到 404。
