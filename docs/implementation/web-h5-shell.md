# W8：web-h5-shell（H5 适配 + 操作面增强，第 1/2 包）

日期：2026-11-04。范围：仅 `web/`（index.html / app.js / app.css / labels.js / 新增 ui-model.js 及其 .d.ts）与 `tests/web-h5-*.test.ts`。不改协议、不改 server.ts、零构建、零新依赖。

## 改动

### 1. H5 布局（app.css / index.html）
- `viewport-fit=cover` + `env(safe-area-inset-*)`：header 顶部、composer 底部、`#tabs` 底部安全区。
- 高度 `100dvh`（回退 `100vh`）；软键盘遮挡取择简的 visualViewport 方案：`resize` 时把 `visualViewport.height` 同步进 `body.style.height`（CSSOM 设置不受 CSP 管控；不支持的环境保持 dvh 基线）。
- 触控目标：窄屏（≤720px）`.pane h2 / .pane > summary` 与全部实际交互控件（`button / input / select`，含会话芯片、提醒按钮、底部 Tab）min-height 44px（按钮等控件由修复轮 r2 落实；工具卡折叠 summary 为明确例外，见 r1/r2 节）；textarea/input/select 字号 16px（防 iOS 聚焦缩放）。
- 窄屏 ≤720px：「对话 / 审计 / 协作」底部 Tab 切换（`#tabs` + `.pane.active`），切到审计 Tab 时强制展开 `details`；宽屏三栏并排（`main` grid 三列，900px 断点改堆叠），Tab 栏宽屏 `display:none` 不响应。
- `prefers-color-scheme`：默认 :root 暗色变量不变，文件末尾追加亮色 media 覆盖块（置于末尾以覆盖前文同特异性定义）。
- `prefers-reduced-motion`：streaming 呼吸点动画（`.dot.busy` pulse）在 reduce 下静止。
- 挤压防线（负面验证驱动出的修复）：全局 `.brand strong / #conn-label / #phase-label` `white-space: nowrap`（防逐字竖排撑高 header）；窄屏 `#notify` 紧凑尺寸 + `.brand{flex-shrink:2}`（保证 header 最小宽之和 ≤390，不产生横向滚动，CDP 实测 `docSW==390==innerWidth`）。

### 2. 状态栏（index.html / app.js / ui-model.js）
- 新增：`#conn-label`（已连接 / 重连中 第N次 / 连接断开）、`#phase-label`（state.phase 即 agent.status detail，缺省 streaming 时显示「生成中」）、`#inbox-count`（state.inbox 条数）、`#session-chip`（sessionId 截断显示 `shortId`，点按经 `navigator.clipboard.writeText(sessionHref(...))` 复制会话链接）、`#notify`（开启提醒，见 §4）。
- 连接状态文案纯函数 `connectionStatus(connected, attempts, text)`；`reconnecting` 模板「重连中 第{n}次」进 labels.js。
- `ws.onclose` 重排：先推进 `reconnectAttempts` 再 render（「重连中 第N次」与计划中的下一次一致），延迟基数用旧值（`attempts-1`）保持原指数退避语义；4001/4003 计数不增、显示「已断开」。
- header 窄屏单行：`#model` ellipsis 截断吸收挤压，`#usage` 窄屏隐藏（桌面不变）。

### 3. 审批托盘（index.html / app.js / app.css）
- 待审批卡从消息流移入常驻置顶 `#approval-tray`（header 之下、`main`/Tab 之上，窄屏在所有 Tab 上方可见），空时 hidden，`max-height:40vh` 可滚。
- 倒计时纯函数 `approvalRemaining(approval, now)`：剩余秒向上取整不为负，`expired = now >= expiresAt`；每秒由既有 `setInterval` 重渲染驱动，过期整卡 `.expired` 置灰、按钮禁用。
- approver 才显示批准/拒绝按钮（保留现有逻辑与 `approve` 命令；**approve 不缓存不自动重放**，仍只能人工点按）。

### 4. 后台提醒（app.js / ui-model.js）
- 「开启提醒」按钮（用户手势）→ `Notification.requestPermission`；授权后置 `notifyEnabled`。不支持的环境按钮隐藏，静默降级。
- 新 `approval.request` 事件且 `document.hidden && notifyEnabled`：`new Notification(labels.pending, { body: notifySummary(action), tag: approvalId })` + `navigator.vibrate?.(150)`。正文只有工具名 + 截断摘要（`notifySummary`，80 字符确定性截断），textContent 语义纯文本。
- 标题角标：`titleWithBadge(base, n)`（`(N) ` 前缀），render 末尾按 `document.hidden && state.approvals.length` 同步 `document.title`；`visibilitychange` 时重渲染清角标。

### 5. 协作面板（index.html / app.js）
- `#collab-pane`：参与者列表（actor · role · N 端，来自 state.participants）；owner 时（纯函数 `canManage`）显示 share 表单（actor 输入 + editor/approver/viewer 下拉 + 共享）与每行 unshare 按钮，发送既有 `share` / `unshare` 命令，协议零新增；非 owner 只读（表单 hidden，无 unshare 按钮）。owner 行不提供 unshare。
- 显隐只是 UX，服务端仍是唯一裁决。

### 6. 文案（labels.js）
- 新增 key：`reconnecting / streaming / inboxPrefix / secondsSuffix / noResponseDeny / expired / appTitle / clientsSuffix / unshare`。app.js 无新硬编码中文串（沿用既有「用户」回退）。

### 7. 新纯模块 web/ui-model.js（+ .d.ts）
`connectionStatus / approvalRemaining / titleWithBadge / notifySummary / canManage / sessionHref / shortId` —— 无 DOM、无协议依赖，node --test 直接单测。`sessionHref(origin, pathname, sessionId)` 只产 `?session=` 链接（encodeURIComponent，无 hash、无凭据；凭据只走 Cookie / WS 子协议）。

## 测试

- `tests/web-h5-ui-model.test.ts`（7）：连接状态三分支+模板、倒计时取整/到点过期、角标 0/n、摘要截断上限（80/可调）、share 控件四角色、会话链接只含 session 参数（行为级解析 URL）、shortId 截断边界。
- `tests/web-h5-credentials.test.ts`（2，web-injection 风格源码级守卫）：
  1. 逐行扫描 app.js：凡命中 `new Notification | document.title | writeText | sessionHref` 的行，断言不含凭据标识符（子串匹配 `/bearer|token|csrf/i`，不设词边界）；并断言 sink 行数 ≥4 防解析假设失效空转。
  2. `sessionHref` 行为级：URL searchParams keys == ["session"]、无 hash、无凭据字样。

## 负面验证（手工改坏实际路径 → 红 → 手工改回，未用 git checkout/restore）

1. **通知摘要去截断**：`notifySummary` 改为 `return text;` → `web-h5-ui-model.test.ts` 1 fail（「通知摘要…超长确定性截断」）→ 恢复 7/7 绿。
2. **复制链接夹带 hash**：`sessionHref` 返回值追加 `#${sessionId}` → `web-h5-credentials.test.ts` 1 fail（「链接不得夹带 hash」）→ 恢复 2/2 绿。
3. **标题行引用凭据**：render 的 `document.title = ...` 行拼接 `csrfToken` → **首轮守卫未变红**——暴露守卫正则 `\b(bearer|token|csrf)\b` 的词边界漏掉驼峰变量 `csrfToken`；收紧为子串匹配后重做：变红（`web/app.js:122 在凭据可达处…`）→ 恢复 2/2 绿。此条同时是守卫本身的加固记录。

## 测试命令与结果

- `npm run typecheck`：退出 0。
- `npm test`：**928/928 pass，0 fail，0 skip**（基线 919 + 本包净增 9），duration 132s。
- 过程记录：全量首轮曾出现 `bounded-runner.test.ts` 时延抖动 1 fail（142ms 即失败），单独重跑该文件 45/45 全过，与改动无关（progress S1 证据中已有同类抖动记录；本包改动仅 web/ 与新增测试，不触碰 runner 路径）。
- 相关既有守卫全绿：web-injection（含 CSP/内联脚本/URL sink）、csrf-token 的 web/app.js 防回归、enterprise-s1 的 params 凭据防回归。

## 手动冒烟（`npm run demo`，127.0.0.1:8787）

无头 Chrome（CDP `Emulation.setDeviceMetricsOverride` 真实 390x844 / 1280x800）四张：
- `/tmp/w8-mobile.png`、`/tmp/w8-desktop.png`：390 单行 header（品牌+model 截断+已连接+开启提醒+会话芯片）、底部 Tab 三等分（CDP 实测 129/130/130px）、输入区吸附、桌面三栏并排（对话/审计/协作含 share 表单）、亮色主题生效。
- `/tmp/w8-tray-mobile.png`、`/tmp/w8-tray-desktop.png`：真实审批端到端（owner 发 prompt → bash push → approval.request → approver 页面）：置顶托盘 + 倒计时逐秒递减（CDP 读到 109→88→9 秒）+ 批准/拒绝按钮（approver 角色）、状态栏「已连接/生成中/token 330·缓存 0.0%」、审计流、协作面板双参与者、消息流无审批卡。

环境侧记录（与改动无关，但影响复现）：
- macOS Chrome headless 最小窗宽 500px，`--window-size=390` 被钳位；必须用 CDP 设备模拟才能真 390px 布局。
- demo 的 mock 脚本按**实例**消耗：同一 demo 实例的第二个会话 prompt 得到「no more script」，不会触发审批；复现审批托盘需重启 demo 或用首个会话。
- 冒烟中我曾误删运行中网关的 stateRoot（audit-data/state）且 pkill 模式未匹配到相对路径 cmdline 的旧实例，导致 grant registry fail-closed（clone 失败、审批 42s 即过期）的污染环境；按「杀净进程 → 清 state → 单实例重启」恢复后全链路 120s TTL 正常。属环境操作事故，非产品缺陷。

## 未解决风险 / 边界

1. visualViewport 键盘方案未在真机 iOS Safari / Android Chrome 上实测（无真实设备，属 external_blocked 性质）；桌面/无头环境行为正常，不支持 visualViewport 的环境保持 dvh 基线静默降级。
2. Notification/vibrate/clipboard 交互仅无头 Chrome 可验证 API 存在性与按钮显隐；系统通知的实际弹出与振动未真机验证。
3. `document.hidden` 角标逻辑依赖 visibilitychange，后台切回时机由浏览器决定；未验证 iOS 后台回到前台的精确时序。
4. 窄屏断点 720px 与既有 900px 断点并存（900-720 之间为三行堆叠无 Tab），与「窄屏」定义一致，未做 720-900 的 Tab 化（避免过度工程化）。

# 修复轮 r1（2026-11-04，视觉回归修复）

协调者审看首轮四图后反馈五项视觉问题。范围同首轮（web/ 与既有测试，不放宽 CSP/注入守卫）。

## 改动（对应反馈逐项）

1. **390px header 挤压**：连接点被压成竖线、`#phase-label` 只剩半字。根因：`.brand` 上的 `min-width:0; flex-shrink:2` 使其可被压到内容宽以下，且 `.dot`（空元素 min-width:auto=0）与 `#phase-label` 在嵌套收缩中被牺牲。修复：`.dot{flex-shrink:0}`、窄屏 `#model` 直接 `display:none`（让位）、`#conn-label/#phase-label{flex-shrink:0}`、header 加 `gap:8px`，移除窄屏 brand 压缩规则。窄屏点/品牌/连接状态/阶段完整可读，chip 承担剩余收缩。
2. **审批按钮**：批准/拒绝同蓝色实心且贴死。修复：拒绝按钮加既有 `danger` 类（红底），两按钮包进 `.approval-actions`（flex + gap 8px + margin-top），独立成行不与倒计时同行（app.js 托盘渲染同步调整）。
3. **工具卡折叠空白**：窄屏 `summary{min-height:44px}` 把折叠态工具卡撑高留白。修复：44px 选择器收窄为 `.pane h2, .pane > summary`（审计栏标题），工具卡 summary 恢复自然行高（实测折叠态 45px ≈ 一行+内边距）。取舍：工具卡折叠态触控目标 <44px，与「折叠态只占一行」的要求二选一，按协调者要求取后者。
4. **审计栏标题统一**：`#audit-pane > summary` 并入 `.pane h2` 同一规则（padding/字号/字重/颜色/底边线/flex 布局），`list-style:none` 去折叠三角（点击仍可折叠）；窄屏 44px min-height 同步覆盖 `.pane > summary`。
5. **三栏宽度**：`main` 由 `1fr 360px 320px` 改 `minmax(0,2fr) minmax(0,1fr) minmax(0,1fr)`——对话列恒为主列（1280 下 640/320/320），任意宽下侧栏不反客。

## 追加修复（截图验收中暴露，同属 header 单行问题）

- 桌面 `#model` 长文本换行把「开启提醒/token 计数」挤成两行：`#model` 全局 nowrap+ellipsis；`#usage` nowrap；button 全局 nowrap（原窄屏规则提升），移除窄屏重复块。
- **flexbox 陷阱（本轮核心发现）**：model 在 `.brand` 内时，Chrome 把 model 的完整文本宽计入 brand 的 min-content 贡献（`#model{min-width:0}` 不改变容器 min-content），brand 被"自动最小尺寸"钳在全内容宽，flex-shrink 比例分配失效——deficit 全部落到 status-line，chip 被饿死成 2 字符（CDP 实测捕获时刻 brand 869 不缩、chip 116→35）。修复：`#model` 提升为 header 直接子项（index.html），`flex:1 1 0` 作为纯余量吸收器——品牌/状态行永不压缩，model 自然先让位。修复后 CDP 实测：chip 116 全宽、brand 129 原宽、model 651 截断吸收。

## 验证

- 守卫负面验证（沿用首轮收紧后的子串匹配）：临时把 `document.title` 行拼接 `csrfToken` → `web-h5-credentials.test.ts` 1 fail（凭据可达处引用凭据标识符）→ 手工恢复后 2/2 绿。r1 未新增守卫断言，既有守卫未放宽。
- `npm run typecheck`：退出 0。
- `npm test`：**928/928 pass，0 fail，0 skip**（与首轮相同，r1 无新增测试）。

## 截图（CDP 设备模拟重摄，覆盖原文件）

无头 Chrome + CDP（`Emulation.setDeviceMetricsOverride` 先定视口再导航，避免捕获过渡态布局；切换视口后强制同步重排再捕获）：
- `/tmp/w8-tray-mobile.png`（390x844，approver）：header 点/品牌/已连接/生成中/开启提醒/chip 单行全可读；托盘倒计时+独立行批准（蓝）/拒绝（红 danger）；工具卡折叠单行；底部 Tab。
- `/tmp/w8-tray-desktop.png`（1280x800，approver）：header 单行 model 截断、chip 全宽 `3ef8758a-528…`；同上托盘；三栏 2fr/1fr/1fr；审计标题与 h2 同款无三角。
- `/tmp/w8-desktop.png`（1280x800，owner，审批通过后）：同上 header/三栏；协作面板 owner 视角（取消共享 + share 表单）。
- `/tmp/w8-mobile.png`（390x844，owner）：同上窄屏 header；消息流与输入区正常。

复现注意：mock 脚本按 demo 实例消耗，每轮截图需杀净进程→清 `audit-data/state`→单实例重启；approver 未连接时不出现在 `session.presence`（participants 只统计已连接端），驱动脚本不能用它断言 share 成功，用审计「命令 share」落地或 approver 侧按钮出现断言。

## 未解决风险 / 边界

1. 工具卡折叠态触控目标约 35px（<44px 指南），为满足「折叠只占一行」的明确要求而取舍；展开/收起误触风险低（流内非关键操作）。
2. 窄屏 chip 在极限宽（≈360px）会缩到 2–3 字符；完整会话 id 仍在地址栏与桌面端可见，复制功能不受影响。
3. 桌面 header model 余量随窗口宽度变化，极窄桌面（<900px 与移动断点之间）chip 同样优先让位；未逐一验证 720–900 档位截图（ Tab 化范围之外，同首轮边界 4）。

# 修复轮 r2（2026-11-04，闭合 codex round-1 三条 P1 + 主按钮对比度）

对象：`docs/reviews/codex-web-h5-shell-round-1.md`。范围同前（仅 `web/` 与 `tests/web-h5-*`），协议/server.ts/CSP/注入守卫零改动，不重做 r1 成果。

## 改动（对应逐条）

### P1-1 通知授权后刷新即失效（ui-model.js / .d.ts / app.js）
- 新纯函数 `notifyUi(permission)` → `{ enabled, showButton }`：granted → `{true, false}`；default → `{false, true}`；denied/其他 → `{false, false}`。
- `notifyEnabled` 初始化改为 `"Notification" in window ? notifyUi(Notification.permission).enabled : false`——已授权的浏览器加载即启用提醒（依据既有授权，本页面不再发起新请求，故无需新手势）；render 中按钮显隐改用 `notifyUi(...).showButton`（仅 default 显示按钮）；denied 隐藏不变。
- 单测三种 permission + undefined 兜底（tests/web-h5-ui-model.test.ts）。

### P1-2 窄屏 44px 触控（app.css）
- ≤720px 媒体块新增 `button, input, select { min-height: 44px }`——覆盖批准/拒绝、发送/插话/中止、加载更早、底部 Tab、会话芯片、提醒按钮、share 表单控件与取消共享；芯片/提醒保持紧凑宽度、高度达标。工具卡折叠 summary 维持 r1 取舍（`.pane > summary` 是直接子选择器，不命中 `.tool summary`）。
- share 行四控件挤压：`#share-form .row { flex-wrap: wrap }`（全局）+ `#share-actor { min-width: 110px }`——本轮实测 1280 桌面输入框曾被挤到 23px 宽，修复后 119px（390/360 为 183/153px，放不下时「取消共享」自动换行）。
- CDP 实测（headless Chrome，`Emulation.setDeviceMetricsOverride` 先定视口再导航）：390 与 360 下 session-chip / Tab / 发送 / 批准 / 拒绝 / share-actor / 取消共享全部 44px 高；`docScrollWidth == innerWidth`（390/360/1280 三档均无横向溢出）。桌面（1280）按钮 36–40px，不受窄屏规则影响。
- 本记录与 progress 的 44px 表述按实测更正：44px 适用「pane 标题 + 窄屏全部实际交互控件」；工具卡折叠 summary 是明确例外（一行自然高度，约 35px）。

### P1-3 离线成员无法撤销（index.html / app.js）
- owner 的 share 表单新增「取消共享」按钮（`type="button"` 防默认 submit 误发 share；ghost 样式与行内快捷撤销一致），点击直接按输入框 actor 发既有 `unshare` 命令（空输入不发，发送后清空输入）；在线列表快捷撤销保留。服务端 unshare 本就按 actor 删 members（与在线状态无关），协议零新增。
- 新测试（源码级接线，tests/web-h5-ui-model.test.ts）：断言按钮存在、type=button、处理器绑定、发送既有 unshare、actor 取输入值、空输入不发、发送用的是输入变量。

### 附带：主按钮对比度（app.css）
- `button { color: #06121f }` → `color: var(--bg)`：亮色主题 accent 是深蓝 #0969da，深色字对比仅约 3.7:1，改后为近白 #f6f8fa（约 4.9:1）；暗色主题 accent 是亮蓝 #4a9eff，深色字对比约 6.9:1（本来就好，保持）。danger 按钮自有配色未动（实测仍 rgb(42,10,10)/rgb(207,34,46)）。

## 负面验证（改坏实际路径 → 红 → 手工恢复，未用 git checkout/restore）
1. `notifyUi` 改为恒 `{enabled:false, showButton:true}` → 「通知授权状态」测试 1 fail → 恢复 9/9 绿。
2. `share-unshare` 退化为默认 submit（去掉 type="button"）→ 源码级接线测试红 → 恢复绿。
3. 处理器写死 `actor: "bob"` → 首轮断言**未红**（暴露断言不严：`$("share-actor").value` 因 trim 行而误匹配）→ 收紧为钉住发送语句必须是 `send({ type: "unshare", actor })` → 重做变红 → 恢复绿。守卫本身借此加固。

## 测试命令与结果
- `npm run typecheck`：退出 0。
- `npm test`：**930/930 pass，0 fail，0 skip**（928 + 2 项新测试），duration 约 133s；本轮共跑两次全量均此结果，bounded-runner / S3c-4a 抖动未复现，无需单独重跑。

## 截图（CDP 重摄，覆盖/新增）
demo 清态重启（杀净进程 → 清 audit-data/state → 单实例）后五图：
- `/tmp/w8-tray-mobile.png`（390x844，approver）：托盘倒计时 + 44px 批准（白字/蓝底）/拒绝（danger 红底）；header 单行；granted 环境下「开启提醒」按钮按 notifyUi 正确隐藏。
- `/tmp/w8-tray-desktop.png`（1280x800，approver）：三栏 + 托盘。
- `/tmp/w8-mobile.png`（390x844，owner，协作 Tab）：参与者行快捷取消共享 + share 表单（输入 183px、共享/取消共享 44px、放不下自动换行）。
- `/tmp/w8-mobile-360.png`（360x780，owner，协作 Tab，**新增**）：同上，无横向溢出。
- `/tmp/w8-desktop.png`（1280x800，owner）：三栏 2fr/1fr/1fr；协作面板含取消共享；托盘常驻（owner 无批准/拒绝，防自批不变）。

### P1-1 granted 行为级验证（headless 内完成）
`Browser.setPermission({name:"notifications"}, "granted")` 后加载页面：`Notification.permission == "granted"`、加载即 `notify.hidden == true`（notifyEnabled 已由既有授权初始化为 true）。headless 页面恒 `document.hidden == false`，为观测事件门控，仅在页面内用 `Object.defineProperty(document, 'hidden', { get: () => true })` 模拟这一个环境标志（浏览器真实可见性行为不在验证范围）：注入 spy 替换 `Notification` 构造器与 `navigator.vibrate`，owner 发 prompt 触发 approval.request 后 spy 实捕 `{title:"需要人工审批", body:"bash: git … git push origin main", tag:<approvalId>}` + vibrate 150——证明 granted 初始化后无需任何新手势即走通「后台审批 → 系统通知 + 短振」完整代码路径。`default`（prompt）→ 按钮可见、`denied` → 隐藏，均实测。系统通知的真实弹出与振动仍需真机（external_blocked，同首轮）。

## 未解决风险 / 边界
1. danger 按钮（拒绝）浅色主题下为深色字/红底（实测对比约 3.2:1）；本轮范围只要求蓝色主按钮，未动。
2. 工具卡折叠 summary 触控高度仍 <44px（r1 既定取舍）。
3. 真机系统通知/振动/软键盘行为未实测（external_blocked，同首轮）。
4. granted 分支的行为验证依赖页面内模拟 `document.hidden`；浏览器真实后台可见性时序未验证。
