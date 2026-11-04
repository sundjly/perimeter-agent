# web-h5-shell round-1（codex）

VERDICT: changes_requested

审查对象：当前工作区相对 HEAD 的改动及未跟踪文件；依据 `/tmp/pa-briefs/w8-all.md`（含修复轮 r1）与 `common.md`。本轮未修改源码、测试或实现记录，仅写本报告。

## 问题列表

1. **P1 — `web/app.js:43`：通知已授权后刷新，提醒功能永久关闭且没有开启入口。**
   - 问题：`notifyEnabled` 每次加载初始化为 false（第 24 行），只在按钮回调中置 true；但按钮在 `Notification.permission !== "default"` 时隐藏。因此 granted 状态下既不能点击开启，又无法通过第 206 行的通知条件。
   - 失败场景：首次点击「开启提醒」并授权，刷新页面或打开同源另一标签，再切后台收到新审批。标题角标正常，但系统通知与短振都不会触发，用户也无法重新开启。
   - 建议修复：已 granted 时仍提供用户手势开启入口，或依据既有授权初始化提醒状态；仅在 default 时请求权限，保持无手势不请求权限。补充 default→granted→刷新、已 granted 首次加载的行为测试。

2. **P1 — `web/app.css:410`：移动端关键按钮未达到简报要求的 44px 触控高度，交付记录却声称已达成。**
   - 问题：44px 规则只覆盖 `.pane h2` 与 `.pane > summary`，没有覆盖 button。按现有字体/行高及 padding，批准、拒绝、发送约 36.4px，提醒约 33.2px，会话芯片约 27.2px。此问题独立于记录中披露的工具 summary 取舍。
   - 失败场景：390px 手机审批托盘上，批准/拒绝实际高度低于 44px；现存 `/tmp/w8-tray-mobile.png` 也显示按钮约 37 CSS px。`docs/implementation/web-h5-shell.md:10` 声称 button 有 min-height 44px，与源码不符；progress 的「44px 触控目标」交付表述同样过满。
   - 建议修复：窄屏为实际交互控件落实 min-height/min-width 44px，重新核对 360–430px header 的布局和输入区；记录按最终实测更新。增加关键按钮尺寸验证，避免只检查标题高度。

3. **P1 — `web/app.js:112`：无法撤销离线或尚未连接的共享成员。**
   - 问题：unshare 入口只为 `state.participants` 中的人生成。服务端 `src/gateway/server.ts:2698` 的 participants 只统计 transports 中的已连接 actor，既有 ACL 成员并不等于在线参与者；页面的 actor 输入又只发送 share（第 236 行）。
   - 失败场景：owner 给 B 共享后，B 尚未连接，或 B 关闭最后一个标签。B 不出现在协作面板，owner 无法在网页撤销其权限；B 此后仍能凭原授权重新接入。服务端已有的按 actor unshare 能力没有完整暴露到网页。
   - 建议修复：在 owner 的 actor 输入旁提供明确的 unshare 操作，直接发送既有命令；保留在线列表快捷撤销，不新增协议或把本地列表当权限事实。覆盖「share 后目标从未连接」及「目标离线后撤销」场景。

## 验证与边界

- `npm run typecheck`：退出 0。
- `node --test tests/web-h5-ui-model.test.ts tests/web-h5-credentials.test.ts tests/web-injection.test.ts`：15 pass、0 fail、0 skip。
- `npm test`：退出 1；928 tests，927 pass、1 fail、0 skip，约 132.7 秒。失败为未改动的 `tests/bounded-runner.test.ts:416`，期望 `verified_same_generation`，实际 `not_needed`。
- 随后 `node --test tests/bounded-runner.test.ts`：45 pass、0 fail、0 skip。该失败单跑未复现，不归因于 W8；本轮全量结果仍记录为 1 fail，不能改称全量通过。
- CSP、既有 web-injection 断言、协议、server.ts、依赖均未修改；新增模块可由现有静态服务提供。未见新增 HTML 注入接口、凭据 URL/storage 出口或 approve 缓存/自动重放；权限操作仍走服务端裁决。
- 新增纯函数测试有明确预期值与边界断言，可以失败。凭据守卫仅扫描 sink 所在单行，不能证明跨行或间接数据流安全；当前通知/标题/复制调用路径经人工检查未发现引用运行时凭据。
- 已查看现有移动审批及桌面截图；未启动 demo、未重拍截图、未验证真机键盘或系统通知。实现记录中的历史负面变异及历史全绿结果无法由当前文件独立证明，本轮未改坏源码复做。
- 实现记录与 progress 的主要功能描述可对应源码及现存截图，但 44px 表述存在上述明确反证。根目录未跟踪的 `pi_durable_flutter_collaborative_architecture.md` 与 W8 无关，无法确认其归属，未将它当成本包实现成果。
