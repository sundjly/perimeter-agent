VERDICT: approve

审查范围：当前工作区相对 HEAD 的 web-rich 改动，含未跟踪模块、测试与实现记录；对照 w9-all/common 简报及 round-1/2 报告。仅写入本报告，未修改源码或测试，未执行变异或重启 demo。无关未跟踪文件 pi_durable_flutter_collaborative_architecture.md 不据此归责。

问题列表：

1. **P2（记录措辞，非阻断）— docs/implementation/web-rich.md:215、docs/implementation-progress.json:123：应区分关键事实已观测与验收脚本完整通过。**
   - 问题：记录称加固复跑“通过”，但 /tmp/w9r3-flush-real.log 在 step5 后记录 `FATAL: Unexpected non-whitespace character after JSON at position 3`，没有 step6 判定或 FINAL PASS。脚本把 `__TL__` 前缀用 slice(7) 去除，实际前缀长 6，丢掉 JSON 首字符；随后解析时间线失败。日志与截图确实支持 A/B 各一次、灰卡清空、已连接，以及重连快照先于 send A/B，故不否定本次功能验收的关键观察。
   - 失败场景：后续读者把“通过”理解为脚本所有断言完成、退出 0，遗漏证据采集脚本自身异常。216 行及 progress 又把首次延迟归因为恢复任务链；同 commit_seq 至多支持该推断，不能单独证明当时 echo 的广播时点或排除客户端/CDP 问题（225 行也承认失联根因未定位）。
   - 建议修复：改为“关键 UI/帧事实符合验收；脚本在最终时间线判定前解析失败”，补记异常；首次延迟保留为待验证推断并给出原始 durable 查询证据位置。若需宣称脚本完整通过，修复外部脚本后重新取得 FINAL PASS 与退出码。同步收窄 progress 用词。

复审结论与证据：

- round-2 问题 1 已闭合：app.js:394 的 prompt/steer 经 shouldQueue 判断，未连接、未同步或队列非空均追加队尾；仅连接且同步完成且空队列时直发。原 requestId、32 条容量上限与单条取消保留，approve 不走该路径。
- round-2 问题 2 已闭合：测试直接调用生产 createFlusher，假时钟记录发送时间与内容；第 5 条 t=250、第 25 条 t=1500、完整顺序和速率比值均可失败。生产 batch→32、interval→0 或循环逆序，会分别违反这些断言；原恒真 slice 长度断言已删除。两批间追加与快照前入队有行为测试，并以源码接线断言约束 app。中途失败测试模拟 send 抛错；不扩大其覆盖为真实网络故障或 isOpen 中途变 false 的行为实证。
- round-2 问题 3 已闭合：nextThinkingOpen 在 message.end 将 live 展开键迁到 entryId，在 message.start 清除复用临时键；app 在 reduce 前调用，事件序列测试覆盖结束后仍展开、下一条默认折叠。r2“消息 id 稳定”的错误已明确更正。
- 调度重入专项：createFlusher 的 flush 本身不幂等，存在 timer 时再次调用会立即多发一批并遗失旧 timer 句柄，cancel 只能取消最新句柄。但当前正常单连接接线仅由 completeSync 启动，synced 守卫保证一次；续批只自调度一个 timer，onclose 取消后才重连。本轮未发现当前该路径可达的重复启动，故不将 helper 的非重入设计列为产品阻断缺陷；当前测试也未验证重复 flush/cancel 后残留回调。
- 同步门专项：服务端 attach 先设 overflow 并发布 presence，再发送 attached；start 完成后的 resume/快照分支先解锁 overflow，再同步发送恢复帧。客户端以快照或追平 attached.lastSeq 完成同步，正常路径未发现必然永不触发或过早触发。start 失败无同步帧时灰卡保留的边界已有记录。
- 安全边界：富解析器输出结构化 token，DOM 标签来自固定分支，agent 文本仅进入 textContent/createTextNode；未发现 HTML 解释、外链或动态执行路径。CSP、web-injection 守卫、协议、server.ts、transport.ts、依赖均未修改。队列白名单只收 prompt/steer，无持久化存储；approve 仍仅在线人工发送。session.ts:685、716 的 actor+requestId 幂等账本覆盖 prompt/steer；没有逐条 requestId 确认事件，send 成功即出队符合简报明确允许的取舍，不代表服务端已受理。
- 实现记录与 progress 的四项负面验证属于实现者记录；本轮只读分析确认对应断言有失败能力，未独立执行变异。progress 为局部 evidence 追加，保留两空格缩进与末尾换行。首次真链路失败的归因不能扩大为已定位事实，见问题 1。
- 已读取 r3 真链路脚本、日志，并查看 /tmp/w9r3-final.png 和 /tmp/w9-mobile.png：最终图显示原会话 A 在 B 前、各一次；移动图含代码块、折叠 thinking、待发卡与居中跳转按钮，未见取消按钮被覆盖。未独立重测 CDP 矩形或真机行为；r1 的矩形测量与其他截图证据按实现记录理解。

本轮实跑：

- `npm run typecheck`：退出 0。
- `node --test --test-timeout=60000 tests/web-rich-queue.test.ts tests/web-rich-parser.test.ts tests/web-rich-keys.test.ts tests/web-injection.test.ts`：36 pass、0 fail、0 skip，退出 0。
- `npm test`：960 pass、0 fail、0 skip、0 cancelled，退出 0，133251.375667ms；未重跑。输出有故障注入审计错误及 Docker 清理重入告警，最终无失败，不隐去这些运行噪声。

未发现 P0/P1 或其他阻断性缺陷；上述 P2 为证据表述修订建议。
