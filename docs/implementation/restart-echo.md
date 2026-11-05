# S11/W11：服务端重启恢复后新消息回显延迟（restart-echo）

日期：2026-11-05。范围：`src/protocol/{types,translate,validate}.ts`、`src/runtime/harness-host.ts`、`src/gateway/session.ts`（仅常量归位）、`web/{app.js,app.css,labels.js,sw.js}`；新增 `tests/restart-echo.test.ts`（4 项）。不提交、不 push（协调者负责）。

## 1. 现象（用户报告）

网关重启恢复时，会话里有未完成任务（durable 恢复后继续跑的任务链）。此时发新消息，消息的回显（前端可见的用户消息）要等整条任务链跑完才出现。

## 2. 复现方法与逐段定位证据

### 2.1 复现（网关级，确定性）

`tests/restart-echo.test.ts` 第一项用例：mock 模型脚本按请求次数取条目（网关重启后续跑消费下一条），kill -9 网关 → 同 `PERIMETER_TEST_ROOT`（workspaceRoot+stateRoot）重启 → 恢复后立即发 prompt → 记录事件时间线。人工取证脚本（同构，事件逐帧打印）：

- 重启场景实测时间线（`+ms` 为相对起点）：
  - `+367ms` r1（长任务）空闲即 placed，回显立即到达（`message.start role=user`）；
  - `+1392ms` kill -9（r1 生成中，mock 持住请求）；
  - `+1655ms` 重启 ready；`+1669ms` 恢复快照 `streaming=true`（续跑 run 已被调度器复活）；
  - `+1675ms` 发 r2 → `+1680ms` 审计 prompt → **`+1681ms` `inbox.update [{id:"14",mode:"followUp"}]`（受理，排队）**；
  - `+6760ms` 续跑 run 结束（"r1-恢复后续跑"）→ `+6768ms` **r2 的用户回显（`message.start role=user` + `message.end`）才到达**。回显延迟 ≈ **5.0s = 整个续跑 run 的剩余时长**。
- 对照（不重启，同会话活 run 中发 prompt）：r2 受理 `+385ms`，回显 `+4383ms`，延迟 ≈ **4.0s = 当前 run 剩余时长**。

### 2.2 逐段定位（沿候选线索，事实证据）

1. **`session.ts` `#queued`（线索①）**：命令在 `#host` 就绪前进 `#queued`、`#start` 完成后才 `handle`。实测重启场景受理发生在 ready 后 ~25ms（审计 + inbox.update 时间戳），**#queued 只延迟"受理"，不构成回显滞后**（回显滞后发生在受理之后）。
2. **`harness-host.ts` `submit`（线索②）**：`assertGuard` → 审计 → `root.commit(AuthorsDoc)` → `root.submit({whenBusy:"followUp"})`。恢复期 `HarnessHost.open` 的 audit replay/env 启动在受理之前完成；受理后 ~1ms 内 durable 发出 `inbox_update`（watch 转发可见）。**commit/submit 未被恢复中的任务链 measurable 阻塞**。`harness.resume()` 为同步 void，恢复快照在 watch attach 时已含运行中 run（`streaming=true`，见 2.1 时间线）。
3. **durable followUp 语义（线索③，根因）**：`node_modules/@earendil-works/pi-durable/dist/harness/inbox.js`：繁忙会话的 followUp 输入只存 `pi.inbox`（InboxDoc），在 run 的 **final 边界**才 `applyBoundary` 放置（`followUpMode` 默认 `"one-at-a-time"`，steer 才在 postTools 边界放置）；放置时才 `appendEntry(UserEntry)` 产生用户消息 → `message_start(role=user)`。**因此"回显"的可见性由放置时机决定 = 当前 run（及其前面排队的逐条 followUp）全部跑完**。2.1 的对照证明这与重启无关，是 followUp 通用语义；重启只是让链更长、更易被感知。附带发现：恢复后客户端不会收到续跑 run 的 `agent.start`（run_start 发生在 attach 前已并入快照，`runChanged` 不再触发），但恢复快照 `streaming=true` 已如实反映忙碌态，非缺陷。
4. **前端（线索④）**：`web/` 无在线提交的本地回显；W9 pending-queue 仅离线暂存，`completeSync` 只门冲刷不门显示；修复前客户端对排队消息只有 `inbox-count` 计数徽标（`inbox.update`/快照的 items 只有 `{id,mode}`，无文本）。**"看不到自己发的消息"的直因是排队输入的文本从未下发给前端**。

### 2.3 根因结论

durable（vendor，版本锁定 1.1.0）的 followUp 输入放置时机（final 边界）决定用户消息事件的产生时机，回显因此滞后整条任务链；通用语义、非重启特有，本层无法也不应更改放置时机。前端此前从未收到排队输入的文本，受理后完全不可见。

## 3. 修复（KISS：不触碰 durable 语义，把"排队输入"变成可见数据）

排队中输入的 text/actor 本就持久在 durable 存储里（InboxDoc 的 `content` + submission 的 `requestId`=scopedId 经 AuthorsDoc 反查归属），补齐到既有下发通道即可，受理即随 `inbox_update`/快照到达：

- `src/runtime/harness-host.ts`：新增 `#queuedView()`（InboxDoc + AuthorsDoc + scanSubmissions，write 类条目不带 text）；`#view()` 用它覆盖 `view.inbox`（快照路径全走这里：attach 快照、durable overflow 快照、`view()`）；`watch()` 的 listener 在批内出现 `inbox_update` 时取 `#queuedView()` 并按 id 补齐转换后的 `inbox.update` 事件（读不到对应项回退 id+mode，与并发放置竞态下自愈）。不改变受理/放置/幂等/审批任何语义；S3b 审计先行的 submit 路径零改动。
- `src/protocol/types.ts`：`inbox.update` 与 `SessionView.inbox` 的条目类型改为 `QueuedInputView`（`{id,mode}` 恒有，`text/actor/truncated/originalBytes` 可选）。协议零新增事件/命令，`CLIENT_EVENT_TYPES` 不变。
- `src/protocol/translate.ts`：新增 `queuedInputText()`（字符串原样、块数组取 text 块拼接；超限按码点边界截断并带标记）。
- `src/protocol/validate.ts` + `src/gateway/session.ts`：`HISTORY_MAX_ITEM_BYTES`（64KiB，消息/工具单项展示截断尺）定义移到协议层，session.ts 保持既有导出面（re-export），避免 runtime → gateway 反向依赖。（r1 起排队文本不再按此尺下发，见 §r1）
- `web/`：`app.js` 对带 text 的排队条目渲染「已受理 · 排队中」灰卡（`node()`=textContent，CSP/注入面不变；流底部、离线待发灰卡之上；纳入滚动跟随签名）；`labels.js` 新增 `queuedMessage/queuedTruncated`；`app.css` `.msg.queued` 与 pending-send 同视觉语言。
- `web/sw.js`：外壳文件改动后按既定规则重算 `SHELL_CACHE` 版本串（`7bb3c60b6892` → `bdce4b3b34ab`，sha256 前 12 位；`web-pwa-policy.test.ts` 的绑定守卫如实变红后 bump 恢复绿）。

效果（修复后实测，对照场景）：受理事件 `+18ms` 携带 `{"id":"13","mode":"followUp","text":"对照新消息","actor":"owner"}` 到达前端，此时 run 仍在跑；placed 回显时机不变（任务链跑完照常出现，排队条目随放置清空）。刷新/重连/网关重启恢复后排队文本仍在（数据在 durable）。

## 4. 测试

`tests/restart-echo.test.ts`（4 项）：

1. **重启恢复**（复现用例，修复前红修复后绿）：kill -9 → 同 stateRoot 重启 → 续跑（mock 持住 6s）中发 prompt；断言带 text/actor 的排队事件在受理即到（<3s）、此刻 placed 回显未到且续跑未结束、`streaming=true`；随后 placed 回显照常到达、排队条目清空、消息以 owner 归属进 transcript。
2. **对照（不重启）**：活 run 中发 prompt，同一性质（证明通用语义，非重启特有）。
3. **HarnessHost 层**：`submit` 后 `view().inbox` 带 `text/actor`（`followUp`），placed 后清空、归属进 transcript。
4. **web 源码级守卫**：排队卡片走 `node()`（textContent）渲染、截断标记与 labels 文案接线存在。

负面验证（手工改坏实际路径，未用 git checkout/restore/stash）：将 `#queuedView()` 临时改为只返回 `{id,mode}`（剥掉 text/actor，即回退到修复前行为）→ 上列 1–3 共 **3 项全部变红**（重启用例与对照用例等待"带 text 的排队事件"超时；HarnessHost 用例 deepEqual 失败），源码守卫不受影响；手工改回后 4/4 恢复绿。

测试命令与结果：

- `npm run typecheck` → 退出 0。
- 新测试单跑 `timeout 300 node --test --test-timeout=60000 tests/restart-echo.test.ts` → 4 pass 0 fail。
- `npm test` 全量（Docker/OrbStack 在线）→ **994 pass 0 fail 0 skip**（基线 990 + 本包 4）。首跑出现 1 fail：W10 外壳摘要绑定守卫（本包改了 app.js/app.css/labels.js 而未 bump 版本串，属该守卫设计内的"改 X 忘改 Y"，按规则重算 bump 后全绿，见 §3）。
- 与本包无关的已知偶发竞态（S3c-4a zombie.pid、bounded-runner 时延）本次全量未复现。

## 5. 未解决风险 / 边界（如实）

- **placed 回显时机不变**：本包让“受理即可见”，排队消息仍按 durable 语义等当前任务链跑完才进模型上下文/产生助手回复；改变放置时机属 vendor 语义，未动（也不应在本层硬改）。
- **排队输入文本的出口预算**：r0 按单项 64KiB 截断、条目数无上限，评审（round-1 P1）指出合法输入可使 inbox.update/快照帧超 maxFrameBytes(2MiB) 触发 1009 断连（“极限逼近”的说法不成立，是可达的可用性回归）；r1 已收口为预览预算（前 8 项×2KiB，预览文本部分上界 ≈96KiB；元数据 O(n)），见 §r1。
- **watch 补齐的竞态自愈**：`inbox_update` 批次与补齐读取之间若有并发放置，个别事件可能回退为无 text 的 id+mode，下一事件自愈。r0 称“快照路径无此竞态”不成立：r0 的 `#view` 用最新 InboxDoc 覆盖快照成员，同样有竞态（round-1 P2）；r1 已改为以传入快照成员为准、仅按 id 补齐，见 §r1。
- 真机浏览器上的卡片视觉与长文本换行未实测（external_blocked，同 W8/W9/W10/W11 边界）；本包全部验证在本地 mock 模型/真实网关进程完成，未依赖真实 K8s/IdP/模型。

## r1（round-1 评审修复，2026-11-05）

评审报告：`docs/reviews/codex-restart-echo-round-1.md`（P1 出口预算、P2 快照一致性）。

### P1 出口预算：排队文本只作预览下发（不再按 64KiB 单项尺）

- `QUEUED_PREVIEW_BYTES = 2048`：每项预览按 UTF-8 码点边界截断（沿用 S5a 同款算法），带 `truncated/originalBytes`；`QUEUED_PREVIEW_ITEMS = 8`：按队列顺序前 8 项带 text/actor，其余只给 `{id,mode}`（前端对无 text 项渲染「另有 N 条排队」灰提示卡，`labels.queuedMore`；计数徽标不变）。
- 序列化上界推导：8×2KiB×6（JSON 最坏转义，控制字符每字节膨胀为 `\u00XX` 六字节）≈ 96KiB，这是**预览文本部分**的上界，不是整个 inbox/快照的绝对上界：其余条目的 `{id,mode}` 元数据随成员数 O(n) 增长，快照另含消息/工具/审计等字段，整体快照绝对帧界尚未建立。实证范围：33 条 64KiB 最坏转义输入下实时、attach 与 resume 均未撞 1009/1013（round-2 P2 修正措辞）。
- 单一出口：`queuedInputView()`（harness-host.ts 导出）同时供 ① attach/`view()` 快照、② 实时 `inbox.update`（watch listener）、③ durable overflow/resume 快照（watch 的 snapshot 分支走 `#view`）三条路径；`#queuedView`/`queuedInputText` 的 64KiB 尺取消，`queuedInputText` 改为显式传 `maxBytes`。
- 复杂度：补齐不再全量扫描 submission 历史（r0 每次 inbox_update 批对全会话 `scanSubmissions` 分页扫描，复杂度随历史线性增长），改为只对前 8 项按 id 调 `storage.submission(id)` 单键查询 + InboxDoc/AuthorsDoc 各一次快照。
- 测试：`出口预算（r1）` 用例 —— 忙时以 16.7 条/秒（低于 20 条/秒限速）分批排队 33 条各 65536 字节 `"\u0001"` 重复 prompt（JSON 转义最坏情况，入站帧 ≈400KiB < 1MiB maxInboundBytes），断言：现有连接不被 1009/1013 关闭、所有帧 < maxFrameBytes、最大帧 ≤ 预算推导上界（8×2KiB×6+96KiB 余量，该断言对两个上限各自敏感：去条目数上限 → 33 项预览 ≈405KiB 即红；去单项预览上限 → 8×64KiB 转义 ≈3.1MiB 直接 1009）；新连接 attach 快照恰 33 项且只有前 8 项带 2KiB 预览（truncated/originalBytes/actor 齐全）；带 lastSeq/epoch 的 resume 重连只补缺失增量（断开期间的排队事件）不回退全量快照。
- HarnessHost 级：`预览预算（r1）` 用例 —— 10 条排队（第 6 条为 2700 字节中文）断言前 8 项带 text/actor、第 9/10 条仅 `{id,mode}`、2KiB 码点边界截断（2048 字节落在「长」的续字节上回退到 2046，不劈开字符）。

### P2 快照一致性：补齐以传入快照成员为准

- `#view(snapshot)`/watch 不再用最新 InboxDoc 覆盖成员：`queuedView(members)` 以传入的快照 `inbox`（或批内最新 `inbox_update` 事件的 items）成员与顺序为准，仅按 id 补齐 text/actor，绝不增删成员；查不到（已 placed/撤回）回退 `{id,mode}`。快照捕获与补齐之间的并发放置/新入队不再影响快照内容。
- 交错测试：`快照一致性（r1）` 用例 —— 真实 fixture 上捕获快照（队列只有甲）后让乙入队、甲被 placed，再用捕获成员调同一出口补齐，断言快照成员甲仍保留（placed 后查不到 content 回退 `{id,mode}`）且乙不混入。

### web 与版本串

- `web/app.js`：无 text 排队项渲染「另有 N 条排队」灰提示卡（`labels.queuedMore`，`{n}` 占位；仍走 `node()`=textContent）；`web/labels.js` 新增 `queuedMore`。
- `web/sw.js`：外壳文件改动后按摘要绑定规则重算 `SHELL_CACHE`（`bdce4b3b34ab` → `3a4adc820cbe`，绑定守卫先红后 bump 恢复绿）。

### r1 附带：重启复现用例的确定性加固（非评审项）

r0 的重启用例隐含假设「kill -9 时 mock 已消费脚本第 1 条且部分生成已提交」，实测存在三路竞态（曾以 1/5～1/8 概率偶发红）：kill 落在①请求未到 mock（续跑重新消费第 1 条，`RESUMED_TEXT` 永不出现）、②部分生成未提交（同①）、③部分已提交（恢复时转为 aborted entry、续跑重新请求下一条，即预期路径）。取证方法：临时插桩事件时间线 + mock 请求到达时刻（如 kill +31ms 时请求 +313ms 才到 mock 的那轮失败即路径①），逐轮循环至复现。加固：等首条文本已流式到达再撐 400ms（部分生成持久化节流窗 100ms，vendor generation.js）才 kill，钉死为路径③，加固后连续 12 轮全绿（加固前 3 次实红）。取证期间的 GatewayLockError 均为插桩编辑一度误删 kill 序列（同 stateRoot 起第二网关）所致，已修正，非测试特性。附带把 launchGateway 改为「端口行与提前退出竞速」：网关启动即败时秒级报可辨认错误，不再等满测试超时。

### 负面验证（r1，手工改坏实际路径，未用 git checkout/restore/stash）

1. 去条目数上限：`queuedInputView` 的 `index >= QUEUED_PREVIEW_ITEMS` 改为恒假 → 预算用例的「帧 ≤ 预览预算推导上界」断言红（33 项预览 ≈405KiB > 192KiB 上界，其余断言不变绿）；手工改回恢复绿。
2. 去单项预览上限：`QUEUED_PREVIEW_BYTES` 临时改回 `65536`（=r0 的 64KiB 单项尺）→ 8×64KiB 转义 ≈3.1MiB 超 maxFrameBytes，现有连接被 1009 关闭、预算用例红；手工改回恢复绿。
3. 改回用最新 InboxDoc 覆盖成员：`queuedView` 忽略传入 `members` 改用当前 InboxDoc items → 交错用例红（placed 的甲被丢、快照后入队的乙被混入，deepEqual 失败）；手工改回恢复绿。

### r1 测试结果

- `npm run typecheck` → 退出 0。
- 新测试单跑 `timeout 300 node --test --test-timeout=60000 tests/restart-echo.test.ts` → 7 pass 0 fail（r0 的 4 项 + r1 新增 3 项）。
- `npm test` 全量 → 997 pass 0 fail 0 skip（基线 994 + 本包 r1 新增 3；Docker 在线，132s）。
