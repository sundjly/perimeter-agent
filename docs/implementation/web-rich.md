# W9：web-rich（操作面增强，第 2/2 包）

日期：2026-11-05。范围：仅 `web/`（app.js / app.css / index.html / labels.js / ui-model.js(.d.ts) / 新增 rich.js(.d.ts) / pending-queue.js(.d.ts)）与新增 `tests/web-rich-*.test.ts`。协议、server.ts、CSP、既有守卫零改动；零构建、零新依赖。

## 改动

### 1. 安全的消息富渲染（web/rich.js + app.js 组装）
- `parseRich`/`parseSpans`（纯函数，无 DOM）：只支持 ``` 围栏代码块（info string 首词作语言标签）、`行内代码`、**粗体**、无序/有序列表（标记类型变化即另起列表）、段落换行（连续行同段）。刻意不支持链接与图片（外链/跟踪像素是注入面，CSP 也不允许）。未闭合的围栏到文本末尾都算代码；未闭合的行内标记原样保留为文本，不吞字。
- 输出是结构化 token 树（`p`/`list`/`code` 三种块，`text`/`code`/`bold` 三种 span），token 里只有纯文本字符串，不存在任何 HTML 解释。DOM 组装在 app.js 的 `appendRich`/`appendSpans`：全部 createElement + textContent/createTextNode；恶意输入（`<script>`、`<img onerror>`、`javascript:` 伪链接）只能以文本形态出现。
- 代码块带语言标签（空则隐藏）与「复制」按钮（`navigator.clipboard.writeText`，失败静默）；`**` 与反引号互不嵌套解析（粗体里的反引号、代码里的星号均保持字面）。

### 2. thinking 折叠
- `message.thinking` 非空时渲染默认折叠的 `<details class="thinking-box">`（summary「思考过程」取 labels，正文复用既有 `.thinking` 样式）。消息卡结构变为 `.who`（actor 行，既有样式）+ 可选 thinking 折叠 + `appendRich` 富正文。

### 3. 工具卡复制输出 + 长输出横向滚动
- 工具卡 details 展开态输出区（`.tool-body`）加「复制输出」按钮（复制 `tool.output`，失败静默）。
- `.tool pre` 由 `white-space: pre-wrap` 改为 `pre` + `overflow-x: auto` + `max-width: 100%`：长输出横向滚动不撑破窄屏（截图实测 390 下 `docScrollWidth == innerWidth`）。

### 4. 滚动跟随与「↓ 新消息」
- `#stream` 包进 `#stream-wrap`（relative），悬浮 `#jump` 按钮 absolute 右下（`labels.jumpNew`）。
- `stickToBottom`：距底 ≤32px 视为在底部（scroll 监听维护）；render 后在底部则贴底并隐藏按钮；不在底部且「内容签名」有增长才亮按钮。签名 = 消息/工具/错误条数 + pending 条数 + 文本字节和（pending 是本地队列变化，不经服务端事件，必须计入）。
- 点按 `#jump` 回到底部并复位 stick。渲染周期内签名不变（如审批倒计时的每秒重渲染）不会误亮按钮。
- `#stream { padding-bottom: 56px }`：给悬浮按钮留呼吸空间，末条内容不被遮挡；同时使「完整露出末条待发卡」与「保持 32px 阈值之外（stick=false）」可以同时成立。

### 5. 断网暂存重发（handoff §5.2）
- 新纯模块 `web/pending-queue.js`：`isQueueable`（白名单只认 prompt/steer）、`enqueue`（非白名单抛错，不静默）、`cancelPending`（按 requestId）。数据本体是 app.js 模块变量 `pending`，仅内存，刷新即丢（UI 常驻提示 `labels.pendingHint`；源码级守卫禁止 web/ 出现任何 storage API）。
- `prompt(type)`：连接时仍直接 `send()`；断线时 `enqueue`（锁定创建时的原 `requestId`，即 `crypto.randomUUID()` 只此一处生成）并 render 灰卡（`待发送 · 发送/插话` + 文本 + 单条「取消」）。输入框/发送键断线不再禁用（禁用只由角色决定），approve/abort 等仍只在连接时可用（托盘审批按钮保持 `!connected` 禁用的既有语义）。
- 冲刷：`ws.onopen` 整批取出按原序原样 `ws.send(JSON.stringify(batch[i]))`，**send 成功即出队**；中途抛错把余量留在队列。依据（查证 `src/gateway/session.ts` 与 `src/runtime/harness-host.ts`）：prompt 无 requestId 级确认事件（`session.created` 的 requestId 只属 create 命令），无法按确认出队；服务端 S3b prompt 幂等账本对「同 actor+requestId」重复提交固定拒绝且不重复生成（同键异内容同样拒绝），原样重发在「首条已送达」的最坏情形下不会双生成，只可能多一条固定类别错误——因此原 requestId 重发安全。
- approve 绝不入队：队列模块白名单物理拒收（测试钉死）+ 托盘按钮断线禁用（守卫钉住）。

### 6. 快捷键
- `ui-model.enterSends(event, coarse)`（纯函数）：仅「Enter 且非 Shift 且非 IME 组合（isComposing）且非 coarse 指针」为真。app.js 在 textarea keydown 上接线，命中即 `preventDefault()` 并发送。
- 移动端（pointer: coarse）Enter 换行、按钮发送；Shift+Enter 恒换行。
- Esc 不做中止：streaming 时误触中止任务代价大，中止仍走按钮（keydown 处理器源码级守卫断言无 abort）。

### 7. W8 遗留 P2：亮色主题 danger 按钮白字
- 亮色 media 块内 `button.danger { color: #ffffff }`：白 #ffffff 对 `--danger: #cf222e` 对比约 5.4:1（≥4.5）；暗色保持 `#2a0a0a` 对 `--danger: #f87171` 约 6.6:1 不变。CDP 实测两主题 computed color：light `rgb(255,255,255)`、dark `rgb(42,10,10)`。

### 8. 文案
- labels.js 新增：`thinking`（思考过程）、`copyCode`（复制）、`copyOutput`（复制输出）、`jumpNew`（↓ 新消息）、`pendingSend`（待发送）、`cancel`（取消）、`pendingHint`（未连接暂存提示）。app.js 无新硬编码中文。

## 测试

- `tests/web-rich-parser.test.ts`（11）：纯文本/段落换行/空行分段、行内标记切分、嵌套边界（粗体内的反引号、代码内的 `**`）、未闭合标记原样保留、围栏语言标签与逐字内容、未闭合围栏、列表三态（无序/有序/标记切换另起列表）、组合顺序、恶意输入整树 deepEqual（`<script>`/`<img onerror>`/`javascript:` 只能是 text 字面，token 树无 tag/attr/href/src/html 结构字段）、空输入与空标记。
- `tests/web-rich-queue.test.ts`（7）：白名单（approve/abort/share/undefined 拒）、入队保序+requestId 锁定+不改传入数组、approve/abort 入队抛错、按 requestId 取消、**源码级**：onopen 冲刷块必须整批取出+原样发 `batch[i]`+失败留余量+块内无 randomUUID+全文件 randomUUID 生成点恰 1 处；web/ 全目录无 `localStorage|sessionStorage|indexedDB`；pending-queue.js 剥离注释后不得出现 approve（大小写不敏感）+ 托盘审批按钮 `!connected` 禁用守卫。
- `tests/web-rich-keys.test.ts`（4）：enterSends 五分支、keydown 接线（enterSends/coarse/无 abort）、断线入队与单条取消接线（`enqueue`/`cancelPending`/发送禁用只由角色决定）、富渲染与 thinking 折叠接线（parseRich 组装、details、两处 clipboard、#jump 存在、stickToBottom 状态）。
- 断言全部可失败：deepEqual 钉树形/字段、源码正则钉语句、负面验证见下。

## 负面验证（手工改坏实际路径 → 红 → 手工改回；未用 git checkout/restore）

1. **解析器拼 HTML**：向 `web/rich.js` 的 `parseRich` 注入 `const el = { innerHTML: "" }` 一行 → `tests/web-injection.test.ts`「不得用 innerHTML 一类的 HTML 注入接口」1 fail（HTML 注入接口扫全 web/）→ 恢复后 6/6 绿。
2. **冲刷重新生成 requestId**：把 app.js 冲刷语句改为 `JSON.stringify({ ...batch[i], requestId: crypto.randomUUID() })` → `tests/web-rich-queue.test.ts`「冲刷语义（源码级）」1 fail（钉住 `JSON.stringify(batch[i])` 原样发送 + randomUUID 生成点计数）→ 恢复后 7/7 绿。
3. **approve 可入队**：`pending-queue.js` 白名单追加 `|| command?.type === "approve"` → 3 项红（白名单单测、approve 抛错单测、源码级「队列模块不得引用审批命令」）→ 恢复后 7/7 绿。第 3 项同时验证了守卫本身有效。

## 测试命令与结果

- `npm run typecheck`：退出 0。
- `npm test`：**952/952 pass，0 fail，0 skip**（W8 基线 930 + 本包净增 22），duration 约 132s，无抖动项，未单独重跑。
- 相关既有守卫全绿：web-injection（含 CSP/内联脚本/URL sink，扫描覆盖新增 rich.js/pending-queue.js）、csrf-token 与 enterprise-s1 的 app.js 防回归、web-h5 全部。

## 冒烟与截图（CDP 无头 Chrome，`Emulation.setDeviceMetricsOverride` 先定视口再导航）

驱动脚本（/tmp，不入库）：`w9-shot.mjs`（合成快照两视口 + danger 探针）、`w9-flush.mjs`（真链路断线冲刷）、`w9-verify.mjs`（冲刷边界观测 + 重连页面截图）、`w9-inject.js` / `w9-inject-mobile.js`（Page.addScriptToEvaluateOnNewDocument 注入的假 WebSocket：首个实例 open 并下发合成 attached+snapshot，之后实例永不 open 即断网模拟；`window.__sent` 抓取客户端实际发出的帧）。**服务端帧是合成的，但客户端 reduce→render→DOM 组装、队列、冲刷代码路径全部真实**；真链路部分另行单独验证（见下）。

- `/tmp/w9-desktop.png`（1280x800）与 `/tmp/w9-mobile.png`（390x844）：各含「思考过程」折叠（默认收起）、围栏代码块（语言标签 ts + 复制按钮）、行内代码/粗体/无序列表、断线提示行、待发送灰卡 ×2（各带取消）、↓新消息按钮、状态栏「重连中 第1次」。实测：`thinkingOpen:false`、`copyButtons:1`、`jumpHidden:false`、无横向溢出（390/1280 下 `docScrollWidth == innerWidth`）、thinking 与两卡均在流视窗内。
- `/tmp/w9-real-desktop.png`：真链路（npm run demo + 真实登录）owner 发送含围栏的 prompt，真实用户消息经解析器渲染出代码块。
- `/tmp/w9-offline-real-desktop.png`：**真实断线**（kill -9 demo 网关进程，页面真实 onclose 1006 → 「重连中 第1次」）后排队两条，真实灰卡 ×2（`sendDisabled:false`、hint 显示）。
- 亮色主题 danger 按钮：`Emulation.setEmulatedMedia` 分别置 light/dark，探针按钮 computed color = `rgb(255,255,255)` / `rgb(42,10,10)`。

### 真链路冲刷证据（真实 WS 断开 + durable 恢复 + 审计）

流程：真页面已连接 → 在线直发一条（真实代码块渲染，审计 prompt 16 字符）→ `kill -9` 网关（页面显示 重连中 第1次）→ 页面排队 A/B（真实灰卡 ×2）→ 重启网关（不清 stateRoot，durable 恢复）→ 页面自动重连冲刷。

- 审计（audit-data/demo.jsonl，清态单实例）：重启受理后同秒出现两条「命令 prompt」（seq 20/21，即页面 onopen 冲刷发出）+「prompt prompt（14 字符）」×2（seq 26/27，幂等账本受理）→ 随后 mock 脚本工具链真实执行（write allow / CI deny / push 审批 120s 超时拒绝）。
- durable 快照（raw WS 附带会话读取）：冲刷的两条 user 消息已持久化且保序（条目 id 40「断线排队第 A 条（真链路）」< id 43「…B 条…」），此后再发的在线对照消息同样走 message.start/text/end 实时事件。
- 客户端冲刷边界（假 WS 驱动真实 onopen 路径，`__sent` 抓帧）：入队 甲(prompt)/乙(prompt)/丙(steer) 三条，open 后发出的帧原序、原 requestId、type 忠实（`[甲, 乙, 丙(steer)]`），灰卡清空。

### 已知边界（如实记录）

1. **页面在「重启恢复」后未即时显示冲刷回流的消息**：页面 onopen 冲刷发出后，服务端对恢复会话下发的首份快照缓存尚未包含刚受理的条目（server.ts 域，超本包范围）；此后无新一代成事件则快照不重建。raw WS 对照实证同一会话稍后读取即完整（id=40/43），页面重连后经重建快照可见回流消息（`/tmp/w9-flush-real-desktop.png`：aCount=1、bCount=1、A 先于 B、已连接）。客户端按协议信任快照，行为正确；该服务端快照陈旧窗口记为既有边界，不在本包修。
2. CDP `Network.emulateNetworkConditions(offline)` 不会掐断已建立的 WebSocket（实测 WS 保持已连接），真断线改用 kill -9 网关进程触发真实 onclose；真机弱网行为未测（external_blocked，同 W8）。
3. 冒烟里两视图截图内容为合成快照帧（mock 模型不产生 thinking delta，真链路无法造出 thinking 折叠状态）；渲染管线真实，已在图中与记录注明。

## 未解决风险 / 边界

1. 滚动签名为「条数+文本字节和」的近似：极端情况下等长的文本替换（服务端不会对同一消息改写历史，风险仅理论）不触发「↓ 新消息」。贴底跟随不受影响。
2. `enterSends` 依赖 `isComposing`（各主流浏览器 keydown 事件均携带）；未在真机 IME 上实测（external_blocked，同 W8）。
3. 待发队列无条数上限（KISS：仅内存、用户手速触发）；服务端对排队命令自有 32 条上限与固定类别错误兜底。
4. 真机（iOS Safari / Android Chrome）的软键盘 Enter 行为、clipboard 权限弹窗、横向滚动手感未实测（external_blocked，同 W8）。

## 修复轮 r1（2026-11-04）：web-rich 视觉问题

协调者看了 /tmp/w9-mobile.png 与 /tmp/w9-desktop.png 后反馈三项，逐项最小修复（仅 web/app.css、web/app.js、web/labels.js 与 tests/web-rich-keys.test.ts 补 3 断言）：

### 1. 「↓ 新消息」不再遮盖待发卡按钮
- 原右下 `absolute right:16px` 会盖住末张待发卡的「取消」（390px 下几乎完全重叠）。改流底部居中悬浮：`left: 50%; transform: translateX(-50%); bottom: 16px`。
- `#stream` padding-bottom 56→80px：覆盖按钮占位（窄屏 16px 偏移 + 44px 触控高 = 60px）+ 20px 呼吸间距，保证不遮任何可交互控件。
- **实测（CDP getBoundingClientRect，1280x800 与 390x844 两视口）**：按钮与 `#stream` 内全部 3 个按钮（2 个待发卡「取消」+ 代码块「复制」）无相交（矩形分离判定，空集）；水平居中偏差 <2px；距流底缘 16px。脚本 /tmp/w9r1-shot.mjs（不入库）。

### 2. 待发卡 flex 布局，正文不再被挤压
- 原「取消」按钮内联 append 在 pre-wrap 文本后，窄屏下紧贴正文并错位。改卡片内 flex：正文独立子项 `.pending-text`（`flex: 1 1 200px; min-width: 0`，占满可换行），「取消」`margin-left: auto` 固定右侧；`flex-wrap: wrap` 使放不下时按钮另起一行右对齐；间距由 `gap: 8px` 统一（删原 `margin-top: 8px`）。
- **实测（/tmp/w9r1-probe.mjs，1280/390/320 三视口）**：「取消」右缘=卡片内容盒右缘（差 0px）、与正文同 gap 8px 无相交、320px 超窄屏无横向溢出。

### 3. 待发卡标题语义化
- prompt 显示「待发送 · 消息」、steer 显示「待发送 · 插话」：labels.js 新增 `pendingPrompt: "消息"`（原复用 `labels.send`「发送」语义不清），app.js 无新硬编码中文。

### 测试与守卫
- tests/web-rich-keys.test.ts「断线待发与单条取消」补 3 断言：标题语义正则（`labels.steer : labels.pendingPrompt`）、labels.js 存在 `pendingPrompt: "消息"`、`card.append(text, cancel)` flex 子项接线。全部可失败。
- **负面验证（三条新断言各自独立实证变红后手工恢复；未用 git checkout/restore）**：① app.js 待发卡改回 `labels.send` → 标题语义断言红（同测试后续断言因首个失败中止未达，其失效路径与 ③ 同为 `card.append(text, cancel)` 行）；②同①把 `card.append(text, cancel)` 改回 `card.append(cancel)` → flex 子项断言红；③ labels.js `pendingPrompt` 改为「发送」→ 「labels 必须提供 pendingPrompt 文案」红。恢复后均 4/4 绿。

### 命令与结果
- `npm run typecheck`：退出 0。
- `npm test`：952/952 pass，0 fail，0 skip（与 r0 相同总数：本轮只扩已有测试断言，不增用例），132s 无抖动项。
- /tmp/w9-mobile.png（390x844）、/tmp/w9-desktop.png（1280x800）已 CDP 重摄覆盖（合成快照同 r0，内容含两张待发卡与亮起的 ↓ 新消息），实测 `docScrollW == innerWidth` 无横向溢出，标题显示「待发送 · 消息」。

### 风险 / 边界
1. 320px 以下文字列按 `flex-basis 200px` 与按钮同排放不下时按钮换行右对齐（预设路径）；实测 Chrome 无头最小视口宽 334px，未触发换行，换行分支仅为 CSS 既有行为未单独实证。
2. 真机（iOS Safari / Android Chrome）视觉效果未实测（external_blocked，同 W8）。
3. jump 与按钮无相交结论基于合成快照的「两张待发卡 + 代码块」状态；真实会话中流内交互控件同类（待发卡/代码块复制），padding 80px 覆盖的是按钮占位几何，与内容来源无关。

## 修复轮 r2（2026-11-05）：闭合 codex-web-rich-round-1（P1-1 / P1-2 / P2）

约束同本包：仅改 `web/app.js`、`web/pending-queue.js(.d.ts)`、`web/labels.js` 与 `tests/web-rich-queue.test.ts`、`tests/web-rich-keys.test.ts`；协议、server.ts、transport.ts、CSP、服务端限速零改动，零新依赖。

### P1-1 冲刷分批节流（原 onopen 一次性整批全发会撞服务端限速丢消息）

- 限速依据：`src/gateway/transport.ts:26` `DEFAULT_LIMITS.maxCommandsPerSecond = 20`（每连接每秒入站命令数），超限 `ws.close(1008)`（server.ts:2504 `rate.allow()` 分支）且命令不执行。旧实现 onopen 同步循环整批 send，暂存 >20 条时第 21 条起必丢且灰卡已删、无从重发。
- 新实现：冲刷改分批节流——每 `PENDING_FLUSH_INTERVAL = 250ms` 至多 `PENDING_FLUSH_BATCH = 4` 条（远低于 20/秒）；发送前逐条核对 `ws.readyState === OPEN`；**只有真正调用过 `ws.send` 的条目才出队**（`dropSent(pending, sent)` 按队头数量出队）；中途断线/send 抛错即停，余量保留灰卡、可单条取消，下次同步完成后继续。
- 纯函数化：`web/pending-queue.js` 新增 `takeBatch(queue, max)`（下一批 = 队头 max 条）与 `dropSent(queue, sent)`（发出后从队头移除 sent 条）。按数量而非 requestId 出队：发送顺序 = 队列顺序，天然兼容重复 requestId 且严格保序。
- 容量上限：`PENDING_MAX = 32`（对齐服务端排队命令 32 条上限，session.ts:659）。队列满时 `prompt()` 拒绝入队（提前 return，输入保留可重试），提示行随满队列常驻显示（labels 新增 `pendingFull`，`.deny` 样式）。
- 行为级单测（驱动器忠实模拟 flushPending 循环：takeBatch → 逐条 send → dropSent）：25 条（>20 限速）分 7 批全发出、顺序与 requestId 逐字段不变；第 7 次发送尝试断线 → 已发出的 6 条出队、剩余 19 条保序保留、重连后从断点续冲、两轮拼接 = 原全序；1 条/4 条批次边界。

### P1-2 冲刷触发点挪到本连接同步完成之后（重启恢复回流，同一原页面验收）

服务端时序定位（读码结论，未改它）：
- attach 尾部**同步**发 `control:"attached"`（携带 attach 时刻 `session.lastSeq` 与 epoch）：`src/gateway/server.ts:2601`；连接以 `overflow: true` 登记（server.ts:2476）。
- 快照/增量补发在 `void session.start().then(...)` 的**异步** then 里（server.ts:2602）：重启后 epoch 必不一致 → 回退全量 `session.snapshotFrame`，直发前置 `conn.overflow = false`（server.ts:2633）。
- `session.start()` 完成前（`!this.#host`）命令**不受理**、进 `#queued`（≤32）且**无任何广播**（session.ts:657-660）；start 尾部发 session.ready/snapshot 后才 `#queued` 重放受理（session.ts:305-315）。
- broadcast 对 overflow 连接 skip 除 error/session.ready 外的一切帧（server.ts:2667-2676）。

r0 失败根因（修正 r0 记录「已知边界 1」与 progress 中「首份快照缓存不含刚冲刷条目（server.ts 域既有边界）」的归因——该归因未经证实且不成立）：旧客户端在 onopen（attached 之前、start 完成之前）就冲刷，A/B 进服务端 `#queued` 无受理广播；start 完成后 `#queued` 重放受理 A/B，但其 message.* 广播发生在本连接 overflow 解锁（快照直发）之前，被 broadcast skip；页面只能靠下一次重连的重建快照才看到 —— 与「客户端按协议信任快照」无关，纯属客户端冲刷时点错误。**服务端无需任何改动**。
- 客户端修复：冲刷触发从 onopen 挪到 `completeSync()`（本连接同步完成的可判定信号）——①全量路径：收到本连接 `session.snapshot` 事件帧即完成；②resume 增量路径（epoch 一致、服务端无结束信号帧）：收到 `seq ≥ attached.lastSeq`（attached 帧 server.ts:2601 携带）的帧即追平；③attached 时 `lastSeq ≤ 客户端已有 lastSeq`（服务端无新事件可补、不会再有帧）直接视为完成。onopen 只标记 `synced=false`，严禁直接 send（源码守卫钉死）。
- 真链路验收（简报第 2 项）：同一原页面（同一 CDP target 全程，无 reload、无第二窗口、无人工重连）→ 在线直发建立会话 → `kill -9` demo 网关（真实 onclose，页面「重连中 第1次」）→ 暂存 A/B（真实灰卡 ×2）→ 重启网关（不清 stateRoot，durable 恢复）→ 自动重连。timeline（CDP 注入包裹 WebSocket 记录 send/recv，页面代码路径全真）：`attached(lastSeq=1)` → `session.snapshot(seq=3)` → `send A` → `send B`（冲刷严格在快照之后）→ 42ms 后 `message.text(seq=9)/message.end(seq=11)` 含 A → 120s 后 `message.text(seq=53)/message.end(seq=55)` 含 B。最终：aCount=1、bCount=1、aIdx=45 < bIdx=470（顺序正确）、灰卡 0、状态「已连接」——**A/B 各出现一次、顺序正确、不需要再次重连**。B 延迟 120s 是 mock agent 串行执行（B 须等 A 的任务链跑完，含 push 审批 120s 超时拒绝），与消息通道无关。日志 `/tmp/w9r2-flush-real.log`，截图（原页面）`/tmp/w9-flush-real-r2-offline.png`（断线灰卡 ×2）、`/tmp/w9-flush-real-r2-desktop.png`（回流完成）。

### P2 思考过程展开状态被重渲染清除

- 按消息 id 记住手动展开状态：`const thinkingOpen = new Set()`（与工具卡 `expanded` 集合同法）。渲染 `thinking.open = thinkingOpen.has(message.id)`（默认折叠只用于首次），`ontoggle` 双向回写。thinking delta、presence、审批倒计时每秒重渲染均不再清除用户选择。
- 消息 id 稳定：message.start 建立 messageId，message.end 后固化为 entryId（view-model.js），快照/历史分页同 id。（r3 修正：此说法错误——translate.ts 每条 assistant 临时 id 都是 "live"，message.end 才固化为 entryId，临时 id 既可变也跨消息复用；生命周期迁移见修复轮 r3 P2）
- 源码级断言 3 条（集合存在 / 初值来自集合而非恒 false / ontoggle 双向回写）+ 工具卡 expanded 做法不变守卫。

### 测试

- `tests/web-rich-queue.test.ts` 7→12 项：原「冲刷语义（源码级）」重写为「冲刷接线（源码级）」（flushPending 必须 takeBatch/dropSent + setTimeout 续批 + ≥2 处 OPEN 核对；onopen 块严禁出现 ws.send；onmessage 必须 snapshot/`seq ≥ attachTargetSeq` 两路触发 completeSync；randomUUID 全文件生成点仍恰 1 处）；新增 takeBatch/dropSent 单元、>20 条行为级、中途断线+续冲行为级、批次边界行为级、容量上限源码级（拒绝入队提前 return、labels.pendingFull 存在）。原 randomUUID 计数、storage 禁令、approve 禁令守卫保持。
- `tests/web-rich-keys.test.ts` 4 项不变，断言扩充：thinking 展开状态 3 断言 + expanded 对照守卫。
- 断言可失败性：行为级测试的驱动器对队列空/批次边界/断点续冲都有独立失败路径；源码正则钉实际语句。

### 负面验证（手工改坏实际路径 → 红 → 手工改回；未用 git checkout/restore）

1. **冲刷改回一次性全发**（flushPending 变异：去节流、去 takeBatch、去逐条 OPEN 核对、无 setTimeout 续批）→ `tests/web-rich-queue.test.ts`「冲刷接线（源码级）」1 fail（takeBatch/dropSent/setTimeout/OPEN 计数全不匹配）→ 恢复后 12/12 绿。
2. **thinking 恒折叠**（`thinking.open = false`、删 ontoggle）→ `tests/web-rich-keys.test.ts`「消息富渲染与 thinking 折叠」1 fail → 恢复后 4/4 绿。
3. **冲刷挪回 onopen**（onopen 里直接 `for (const entry of pending) ws.send(...)`）→ 「冲刷接线（源码级）」1 fail（onopen 严禁 ws.send 守卫）→ 恢复后绿。

### 命令与结果

- `npm run typecheck`：退出 0。
- `npm test`：**957/957 pass，0 fail，0 skip**（952 基线 + 净增 5），duration 132s，无抖动项。
- 真链路：见 P1-2 节；脚本 /tmp/w9r2-flush-real.mjs（不入库）。

### 未解决风险 / 边界

1. `session.start()` 失败路径（session.ts:314-320 catch）既无快照也无 resume 帧，客户端 `synced` 永不置位、灰卡保留不冲刷——fail-safe（消息不丢、可取消），需会话恢复后再触发；属服务端异常路径，未单独实证（external_blocked：需构造 start 失败的恢复环境）。
2. 容量上限 32 与冲刷节流相互独立：满 32 条后重连仍按 4 条/250ms 分批发出（约 2 秒发完，远低于 20/秒限速）。
3. B 条回流延迟 120s 为 mock agent 串行 + 审批超时的演示环境行为；真实模型下 B 的 user 消息回流在 A 任务结束后即达，通道层无排队丢失（audit seq 28/29 受理与 timeline seq 53/55 广播佐证）。
4. 真机行为未实测（external_blocked，同 r0）。

## 修复轮 r3（2026-11-05）：闭合 codex-web-rich-round-2（P1 在线提交同步门 / P1 真实调度测试 / P2 thinking 键生命周期）

约束同 r2：仅改 `web/app.js`、`web/pending-queue.js(.d.ts)`、`web/ui-model.js(.d.ts)` 与 `tests/web-rich-queue.test.ts`、`tests/web-rich-keys.test.ts`；协议、server.ts、transport.ts、CSP、服务端限速零改动，零新依赖。

### P1 在线提交绕过同步门/队列（round-2 问题 1）

- 原实现 `prompt()` 仅判 `connected` 就直发：恢复同步等待期（onopen→快照/追平）与每批冲刷之间的 250ms 间隙里，新提交绕过 completeSync 与待发队列，发送顺序变成旧待发中插新命令（codex 场景：A1…A8 冲到一半，B 抢在 A5…A8 之前；更早在 onopen 后快照前提交还会撞 round-1 已定位的「入队解锁前广播被 skip」窗口）。
- 修复：入队判定纯函数化 pending-queue.js `shouldQueue({ connected, synced, queueLength })`——未 connected、未 synced、队列非空任一成立一律追加队尾，经同一同步门（completeSync）与节流路径（createFlusher）发送；仅三者都不成立才直发。原 requestId（crypto.randomUUID 仅 prompt 一处，守卫保持）、容量上限（PENDING_MAX=32 拒绝入队输入保留）、单条取消不变；approve 不走此路径不受影响（托盘按钮断线禁用守卫保持）。
- 行为测试用同一生产驱动覆盖「两批之间提交新命令排在队尾」「onopen 后快照前提交入队、completeSync 后才经同一节流路径发出」。

### P1 冲刷调度提取到生产模块（round-2 问题 2：恒真断言/未测真实调度）

- 原行为驱动是测试内另写的同步循环（driveFlush），`slice(...).length <= 4` 按构造恒真，batch/interval 由测试自身传入——生产改 32/0/逆序测试全绿，违反「断言必须能失败」。
- 修复：冲刷调度提取为 pending-queue.js `createFlusher({ getQueue, setQueue, isOpen, send, schedule, cancel, batch, interval })`：flush 一轮 = 取队头 batch 条逐条核对 isOpen + send、只有真正 send 出去的条目按数量出队（dropSent）、批次不足/断线/send 抛错即停余量保留、发完不再排程否则 schedule 按 interval 节流续批；cancel 供断线撤销已排程续批；队列本体留在调用方（getQueue/setQueue），模块不持状态。`PENDING_FLUSH_BATCH=4` / `PENDING_FLUSH_INTERVAL=250` 由该模块导出，app.js 仅做接线（导入并显式传参；源码守卫禁止 app.js 重定义常量或另写冲刷循环）。
- 行为测试重写：makeClock 假时钟 + wireFlusher 直接驱动生产 createFlusher，记录每条 send 的时刻与批次——25 条第 i 条恰在第 floor(i/4) 批（t=floor(i/4)*250ms）发出、第 5 条必在 t=250、末条 t=1500（时刻钉死不随常量自适应）；另断言导出常量满足 `batch*1000/interval < 20`（对齐 transport.ts:26 maxCommandsPerSecond=20）。恒真断言删除。
- r3 过程中发现并修复首版行为驱动的自身缺陷：「续冲」用例误用第二个假时钟且 `while` 驱动无上限 → 同步死循环（观测 78 分钟 88% CPU 后被协调者杀掉）。修复后续冲与首冲同一假时钟，且全部驱动循环设 100 轮上限——驱动 bug 呈现为断言红而非挂死。

### P2 thinking 展开状态随 id 生命周期（round-2 问题 3）

- 事实：translate.ts 每条 assistant 临时 id 都是 "live"，message.end 才携带 entryId（view-model 随即把 message.id 换成 entryId，历史/快照用 entryId）——r2 记录「消息 id 稳定」说法错误，已在该节原句标注修正；展开键只按 message.id 存取时，end 后新 details 因集合中只有旧 id 收起、下一条复用 "live" 又因残留默认展开。
- 修复：ui-model.js 新纯函数 `nextThinkingOpen(open, event)`——message.end 带 entryId 时把展开键从 messageId 迁到 entryId（生成中展开→结束后仍展开）；message.start 删除该 messageId 残留键（下一条 assistant 复用 "live" 不继承上一条展开态，默认折叠）；其余事件原集合返回（渲染热路径不重建集合，纯函数不改传入）。app.js 在 onmessage 里 reduce 前接线（源码守卫钉住调用存在与「先于 reduce」先后顺序——reduce 的 message.end 会替换 id，迁移晚了找不到临时键）。
- 事件序列测试：「生成中展开 → end 后仍展开（键迁到 entryId）→ 下一条 live 默认折叠」，并用 reduce 验证 message.id 确实被 entryId 替换；另覆盖 end 无 entryId 的残留键兜底、无关事件返回同一集合、不改传入。

### 测试

- tests/web-rich-queue.test.ts 12→14：新增「两批之间提交的新命令排在队尾」「onopen 后快照前提交入队」；25 条节流/中途断线/批次边界改驱动生产 createFlusher（假时钟记录每次 send 时刻）；「冲刷接线（源码级）」重写：生产模块导出 createFlusher/常量/shouldQueue、app.js 导入接线且禁止重定义常量与另写冲刷循环、onopen 严禁 ws.send、completeSync 两路触发（快照 / seq≥attachTargetSeq）、flusher.cancel 断线撤销、prompt 必经 shouldQueue 门、randomUUID 生成点恰 1 处。
- tests/web-rich-keys.test.ts 4→5：prompt 接线断言改为 shouldQueue 同步门；新增 thinking 键生命周期序列测试；富渲染接线补 nextThinkingOpen 迁移存在且先于 reduce 两条源码断言。
- 断言可失败性：行为断言钉死具体时刻/顺序/常量比值，变异即红（见下）。

### 负面验证（手工改坏实际路径 → 红 → 手工改回；未用 git checkout/restore；单测一律 timeout 包裹 + --test-timeout）

1. **生产 batch 4→32**（pending-queue.js PENDING_FLUSH_BATCH）：「行为级（生产调度 + 假时钟）：25 条…」1 fail（比值 32*1000/250=128≥20、第 5 条 t=0≠250、末条 t=0≠1500）→ 恢复后 14/14 绿。
2. **生产 interval 250→0**：同一测试 1 fail（比值 Infinity、全部 send 时刻 t=0）→ 恢复后绿。
3. **发送改逆序**（createFlusher 循环改 `[...taken].reverse()`）：4 项行为级全红（25 条顺序、中途断线拼接全序、两批之间 B 位次、批次边界内容）→ 恢复后 14/14 绿。
4. **thinking 迁移去掉**（删 app.js onmessage 里 nextThinkingOpen 接线两行）：tests/web-rich-keys.test.ts「消息富渲染与 thinking 折叠的 DOM 组装」1 fail（迁移断言 + 先于 reduce 断言）→ 恢复后 5/5 绿。

### 真链路复跑（改动了冲刷调度实现，按简报复跑）

- 原样复跑 /tmp/w9r2-flush-real.mjs 一次：kill -9 → 灰卡×2 → 重启 durable 恢复均真实发生，冲刷发出且服务端同秒受理（audit「命令 prompt」×2 +「prompt（13 字符）」×2）；但页面存活期内未见 A/B 回流，约 165s 后 CDP evaluate 失联（一次性环境异常，后续未复现），脚本被外部终止未出结论。durable 侧无丢失：A/B 及各自 mock 回复全部持久化（session.sqlite entries id=40/43）。
- 加固复跑（/tmp/w9r3-flush-real.mjs：帧时间线经 console 通道镜像落盘、evaluate 包 8s 超时、finally 必 dump）：**关键 UI/帧事实符合验收；脚本在最终时间线判定前解析失败**（日志 step5 后 `FATAL: Unexpected non-whitespace character after JSON at position 3`，系脚本 `__TL__` 前缀用 slice(7) 多截 1 字符，无 step6/FINAL PASS；codex round-3 P2 指出）——timeline 实测 attached(新 epoch, lastSeq=1) → session.snapshot(seq=3) → send A/B（同毫秒，冲刷严格在本连接快照之后，completeSync 触发）→ 24ms 后 message.text(seq=7)/message.end(seq=9) 含 A；step5 实测 aCount=1、bCount=1、灰卡 0、已连接（waited=122s，B 等 mock 串行链含 push 审批 120s 超时，与 r2 一致）。日志 /tmp/w9r3-flush-real.log，截图（原页面）/tmp/w9r3-offline.png、/tmp/w9r3-final.png。
- 首次复跑回流延迟的定位（依据 durable 时序推断，非本包范围）：A 的 user 消息 durable entry（id=40）与恢复中任务链尾的 assistant 终文（id=39）同 commit_seq 提交——恢复重放的工具链占住 mock agent，user 消息 entry/echo 排到链尾（两个 120s 审批超时之后）才产生；**待验证推断**：同 commit_seq 只支持该推断，不能单独证明当时 echo 的广播时点，也不能排除客户端/CDP 问题（失联根因未定位，见风险 1）；原始依据为该次 demo stateRoot 下 session.sqlite 的 entries id=39/40。第二次复跑中冲刷严格在快照之后发出、A 回流 24ms，支持 r3 客户端冲刷时点正确。

### 命令与结果

- `npm run typecheck`：退出 0。
- `npm test`：**960/960 pass，0 fail，0 skip**（957 基线 + 净增 3），duration 约 134s，无抖动项。

### 未解决风险 / 边界

1. 首次真链路复跑中页面/CDP 失联未复现也未定位根因（当时无帧级留痕；加固脚本即为此补的观测通道），若复现需页面侧 watchdog，超本包范围。
2. 「echo 广播排在恢复中任务链之后」为服务端/演示环境（mock 串行 + 审批 120s）行为，真实模型路径未实证（external_blocked）。
3. 真机行为未实测（external_blocked，同 r0/r2）。
