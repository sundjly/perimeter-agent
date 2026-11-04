VERDICT: changes_requested

审查范围：当前工作区相对 HEAD 的 web-rich 改动，含未跟踪的模块、测试、实现记录及 round-1 报告。只读审查，未修改源码或测试、未执行变异；唯一写入为本报告。无关未跟踪文件 pi_durable_flutter_collaborative_architecture.md 不据此归责。

问题列表：

1. **P1 — web/app.js:395：在线提交绕过同步门与尚未冲完的队列。**
   - 问题：onopen（321 行）立即设置 connected=true，但 synced 此时仍为 false；prompt() 仅判断 connected 就直接 send。恢复同步等待期间，以及每批冲刷之间的 250ms 等待期间，新提交均绕过 completeSync 和原队列。
   - 失败场景：断线暂存 A1…A8，重连冲刷 A1…A4 后用户提交 B，实际发送顺序成为 A1…A4、B、A5…A8，后提交的命令抢在旧待发消息之前执行。更早在 onopen 与恢复快照之间提交 C，则 C 又进入 round-1 已定位的“会话启动前入队、overflow 解锁前广播被跳过”窗口；当前页面可能直到再次重连才看到 C。输入此时保留原 owner/editor 角色且未禁用，属于可达路径。
   - 建议修复：prompt/steer 在尚未 synced 或仍有待发条目时统一追加到队尾，沿同一同步门及节流路径发送；保留原 requestId、容量限制和取消能力。补实际发送路径测试，覆盖 onopen 后快照前提交，以及两批之间提交新命令的顺序；避免仅测试一个另写的循环。

2. **P1 — tests/web-rich-queue.test.ts:112：新增批次上限断言按构造恒真，且行为驱动未验证真实节流。**
   - 问题：sentLog.slice(i, i + 4).length <= 4 对任何数组都成立，即使真实代码一次性发出全部消息也无法失败。driveFlush 是测试内另写的同步循环，未调用 app.js 的冲刷调度、未观测发送时间或真实批次；batch:4 也由测试自身传入。源码接线测试只要求 setTimeout 调用和常量名称存在，不约束常量值或真正的发送间隔。
   - 失败场景：将实际 PENDING_FLUSH_BATCH 改为 32，或将 PENDING_FLUSH_INTERVAL 改为 0，当前新增行为测试及源码接线断言仍满足，但 25 条待发会再次撞服务端每秒 20 条限制。将实际发送循环改为逆序，测试内驱动仍按正序运行。通用约束明确禁止按构造不可能失败的断言；“全部绿”不足以证明批次上限和实际冲刷顺序。
   - 建议修复：删除恒真切片断言，捕获实际每次发送所属批次及时间；通过可控时钟/假 WS 驱动真实调度路径，或提取并直接调用生产使用的调度逻辑。至少保证生产批次上限变为 32、间隔变为 0、发送逆序时对应测试会失败。实现记录与 progress 应据实际覆盖范围描述证据。

3. **P2（功能）— web/app.js:154：thinking 展开状态绑定可变、复用的临时 id，round-1 尚未完全闭合。**
   - 问题：thinkingOpen 只按 message.id 存取，没有在 message.end 的 entryId 固化时迁移，也未清除下一条消息复用的临时标识。src/protocol/translate.ts:95 将每条 assistant 的临时 id 都设为 live；125 行发送 entryId；web/view-model.js:43 随后把 message.id 改为 entryId。因此实现记录“消息 id 稳定”的依据不成立。
   - 失败场景：生成中展开 live 的“思考过程”，message.end 后 id 变为持久条目 id，新 details 因集合中只有 live 而收起；下一条 assistant 再使用 live，又因旧集合残留而默认展开，即同时违反保留用户选择与新消息默认折叠。当前正则测试只确认有集合，无法捕获生命周期错误。
   - 建议修复：在处理 message.end 时把展开状态从 messageId 迁移到 entryId 并清除临时键；在新的 message.start 时确保复用临时 id 不继承前一消息状态。补“生成中展开→结束仍展开→下一条默认折叠”的事件序列测试，并修正实现记录中标识稳定的说法。

核查与验证：

- npm run typecheck：退出 0。
- npm test：退出 0；957 pass、0 fail、0 skip、0 cancelled；486264.9ms。未单独重跑。输出出现故障注入审计错误及 Docker 清理重入告警，但测试最终无失败；本轮耗时不替代实现者历史运行的 132 秒记录。
- 富渲染：解析器输出结构化 token，标签种类由固定代码选择，agent 文本仅进入 textContent/createTextNode；未发现 HTML 解释、动态 URL 或执行路径。CSP 与 tests/web-injection.test.ts 未修改；未新增依赖或修改协议、server.ts、transport.ts。approve 不可进入白名单队列，仍仅由在线人工按钮发送。prompt/steer 的同 actor+requestId 幂等账本位于 session.ts:685、716 起；没有逐条 requestId 确认事件，send 成功出队符合简报允许的取舍，不将传输成功等同服务端受理。
- round-1 P1-1 的队列自身现已按 4 条/250ms 分批，逐条核对 OPEN，仅 send 返回后计数出队，剩余保留；但实际调度测试存在问题 2，且在线新提交存在问题 1。
- completeSync 三路读码：全量快照由 server.ts:2633 先解锁 overflow 后发送；正常 resume 在 2619 行先解锁，再同步排入补发帧，客户端收到追平帧后发送不会插入服务端该同步段。attach 会先 publish presence（2481 行），故正常重连目标 seq 通常严格高于客户端旧游标，第三条“无新帧”分支通常不会使用；当前代码未发现正常恢复必然永不触发的路径。start 失败时无同步帧、灰卡保留的边界已在记录承认。上述不消除 prompt() 绕过同步门的问题。
- 已读取 /tmp/w9r2-flush-real.log 及对应脚本：日志记录原页面真实断线后两张灰卡、重启后本连接 snapshot 在 send A/B 之前、A/B 各一次且顺序正确、FINAL PASS；/tmp/w9-flush-real-r2-offline.png 与 /tmp/w9-flush-real-r2-desktop.png 均存在。本轮未自行重跑 CDP、未独立重做负面变异，不扩大日志证明范围到 resume、恢复中人工提交或跨批次新增命令。
- progress 保持局部 evidence 追加及原 2 空格缩进；r2 已明确撤回先前“既有服务端快照缺陷”的归因，现有日志支持 A/B 重启验收成功。thinking 标识稳定的断言及测试覆盖强度仍需按问题 2、3 修正。r0/r1 原有记录视为历史，后续修复节有明确覆盖说明的部分不重复列缺陷。
