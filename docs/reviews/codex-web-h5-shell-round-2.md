# web-h5-shell round-2（codex）

VERDICT: approve

审查范围：当前工作区相对 HEAD 的 diff 与未跟踪文件；依据 `/tmp/pa-briefs/w8-all.md`、`common.md` 及 round-1 报告。未修改源码、测试或实现记录，仅写本报告。未发现阻断问题，round-1 三条 P1 已闭合。

## 问题列表

1. **P2 — `web/app.css:357`：浅色主题拒绝按钮文字对比度偏低（视觉问题，不阻断）。**
   - 问题：danger 背景在亮色主题为 `#cf222e`，文字固定 `#2a0a0a`，对比度约 3.2:1，低于普通小字号文字常用的 4.5:1；现存审批截图也显示深字红底。实现记录已如实披露此项。
   - 失败场景：手机亮色主题、强光或低视力环境下，“拒绝”比蓝底浅字的“批准”更难辨认。
   - 建议修复：在亮色主题为 danger 按钮采用白色文字，或改为红边浅底，并核对暗色主题对比度。

## round-1 闭合核对

- **P1-1 已闭合**：`web/app.js:26` 用 `notifyUi(Notification.permission).enabled` 初始化；granted 加载即启用，default 才显示按钮，denied 隐藏。请求权限仍仅在点击处理器内；后台审批分支实际读取该开关。新增纯函数测试覆盖三种 permission 及 undefined，预期值明确，可以失败。
- **P1-2 已闭合**：`web/app.css:423` 在 ≤720px 对 button/input/select 设置 min-height 44px，覆盖提醒、芯片、审批和 Tab；未见后续规则覆盖该高度。已查看现存 390px 审批、360px 协作及 1280px 桌面截图，主要布局与记录相符。工具卡 summary 的例外已由 r2 简报明确保留，记录和 progress 也已说明。
- **P1-3 已闭合**：`web/app.js:244` 的独立按钮读取并 trim 输入 actor，空值返回，发送既有 unshare；按钮 type=button，在线列表快捷撤销保留。服务端现有分支按 actor 删除 ACL 成员，不要求在线，且继续校验 owner 权限。新增接线测试在同一处理器块内检查输入来源、空值分支及发送变量，可以捕获记录中的写死 actor 变异。

## 验证与安全边界

- `npm run typecheck`：退出 0。
- `node --test tests/web-h5-ui-model.test.ts tests/web-h5-credentials.test.ts tests/web-injection.test.ts`：17 pass、0 fail、0 skip。
- `npm test`：退出 0；930 pass、0 fail、0 skip，约 132.6 秒。本轮无需单独重跑竞态项。
- 协议、server.ts、依赖及既有 web-injection 断言未修改；新增纯模块适配现有零构建模块加载。未见新增 HTML 注入接口、运行时凭据进入通知/标题/复制链接、storage 写入或 approve 缓存/自动重放。share/unshare/approve 继续交由服务端裁决。
- 新测试并非恒真断言；凭据守卫仅扫描 sink 所在单行，不能证明跨行或间接数据流安全。本轮另人工检查当前通知摘要、标题及复制调用路径，未发现引用运行时凭据。
- 实现记录与 progress 的 r2 功能描述能对应源码及现存截图；真机键盘、系统通知/振动和模拟 document.hidden 的验证边界已明确披露。历史负面变异、CDP spy 结果及历史两次全绿无法由当前文件独立复证，本轮遵守只读要求，未改坏源码重做，亦未将其作为本轮实测。当前全量结果独立支持 930 项全绿。
- 本轮未启动 demo、未重拍截图、未验证真机。progress 内容变化集中在 S5 evidence 与更新时间，但文件整体缩进被改动，属于可避免的无关格式噪声。
- 根目录未跟踪的 `pi_durable_flutter_collaborative_architecture.md` 与 W8 无关，归属未知，未作为本包交付或据此推定越界实现。
