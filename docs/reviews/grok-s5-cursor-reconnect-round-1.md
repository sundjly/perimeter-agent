# Review：s5-cursor-reconnect（round 1，reviewer：grok，2026-10-26）

审查对象：工作区未提交 diff（基线 HEAD `09885a6`）。改动文件：`src/gateway/session.ts`、`src/gateway/server.ts`、`web/app.js`、`README.md`、`docs/implementation-progress.json`；新增未跟踪 `tests/cursor-reconnect.test.ts`、`docs/implementation/s5-cursor-reconnect.md`；另有杂散未跟踪文件见附注 N3。

VERDICT: approve

## 结论与依据

核心算法正确，简报要求全部达成，未发现 P0/P1：

- **窗口与地板**：`#recordBroadcast`（session.ts:842）只记 `#emit` 广播（定向应答 history/tools.page 不进窗口，正确——分页应答是请求时刻的点位数据，不该重放）；200 项 / 1MiB 双限、至少保留最新一项、`#windowFloor` 记已淘汰最大 seq。`resumeEvents`（session.ts:889）三类回退（地板之下 / 区间跨 ACL 世代 / lastSeq 非法或超前 `#seq`）边界核对无误：广播 seq 连续，`lastSeq == #windowFloor` 合法（floor 事件客户端必已收到）；`lastSeq > #seq` 拒绝防伪造超前。
- **不重不漏与快照栅栏**：关键在连接注册到补发下发之间不得双投。实测代码路径：连接以 `overflow: true` 注册（server.ts:2476），attach 时发布的 presence 与 start 未决期间的任何广播对该连接一律 skip（broadcast :2663 overflow 分支），只进窗口；resume-ok 分支先置 `overflow = false` 再同步逐帧补发（:2609-2623，无 await，`#emit` 不可能插入）。已启动会话 `start()` 走 `#starting ??=` 快路径（session.ts:196），`.then` 为微任务，gap 内无宏任务事件。因此重放恰为 `(lastSeq, now]` 各一帧，随后实时广播无缝衔接。附带 presence 经重放恰好补上一帧（测试 1 明确钉住该帧合法存在）。
- **ACL 世代**：share/unshare 均写 `aclVersion+1` 并 `setAclVersion`（server.ts:2556-2561）；窗口条目按签发时 `aclVersion` 快照、resume 时与当前值比对（session.ts:894）。失去权限者根本到不了补发（attach 复核 + revoked/closed 检查与原快照路径逐字一致）；bump 后签发的事件对新世代成员补发无泄漏面。
- **epoch**：`randomBytes(12)` 经 URL 变体 6-bit 编码（字母表 `[A-Za-z0-9_-]`，12 字节 → 16 字符，session.ts:153，字节级 od 核对过）；比对在服务端（server.ts:2606），伪造/重建实例固定回退（测试 3 实证 1012 回收后新 epoch）。epoch 非凭据，时序安全比较无必要。
- **游标语义（易错点，处理正确）**：定向应答占用同一 `#seq`（session.ts:771/:805 `++this.#seq`），客户端把带 seq 的定向帧也计入 lastSeq（app.js:151-155）是必要的——同连接 FIFO 保证收到应答 D 前已收齐全部 seq ≤ D 的广播，故 resume 以 D 为基准不漏；若不计入，`(B, D]` 的增量会被误判为未收而重放（流式 delta 追加语义下会重复计字）。快照回退帧复用当前 `#seq` 不自增（session.ts:865-879，既有语义），与 resume 判定兼容。
- **reducer 幂等性**：补发帧全部经共享 reducer；除 `message.text`/`message.thinking`/`audit.entry`/`error` 为追加语义外均幂等。按上文路径分析，重放与实时广播零交集，追加语义事件无双投输入。
- **协议纪律**：`CLIENT_EVENT_TYPES` 25 个未动（types.ts 未在 diff 中），共享 reducer 未动，protocol-coverage 在套件内绿；attached 控制帧新增 `epoch` 字段——控制帧本无类型定义（server.ts:2601 内联 JSON），CLI `scripts/attach.ts` 忽略未知字段（attach.ts:90-92 实查），旧客户端双兼容（新客户端对旧服务端 `frame.epoch ?? ""`）。URL 新增 `lastSeq`/`epoch` 参数均字符集白名单（`/^\d{1,15}$/` + `[A-Za-z0-9_-]{1,64}`），非凭据、不参与路径/命令拼接，无注入面。
- **简报附加重点（宿主侧命令）**：本包未新增任何网关宿主侧命令（无 git clone/init/filter/hooks 面），攻击面变化仅两个握手查询参数，已白名单化且有界（补发 ≤ 窗口 200 项 / 1MiB，重复重连受 maxConnections/maxConnectionsPerPrincipal 与 Outbox 限额约束）。
- **简报逐项达成**：窗口内补增量 ✓（测试 1，含实时衔接与定向 seq 穿插）；溢出回退 ✓（测试 2，40 轮 ≈300+ 事件）；Hub 重建/伪造 epoch 回退 ✓（测试 3，真实空闲回收 1012）；权限变化回退、权限稳定恢复补发 ✓（测试 4，bob viewer 正控）；旧客户端/非法形状/seq 超前行为不变 ✓（测试 5 负控）；不重新引入 replay/gap（服务端决定、有界）✓。

## 实证

- `npm run typecheck` 退出 0。
- `npm test`：916 pass / 0 fail / 0 skipped（132.8s，与 progress 声称的 911+5 一致）。
- `node --test tests/cursor-reconnect.test.ts` 连跑 3 次：5/5 × 3，零 not-ok。
- 断言可失败性（只读分析）：测试 1 的「0 快照帧」「seq 全部 > 基准」「Set 去重」「deepEqual 全量快照」分别击杀恒回退、补发越界、重复补发、状态错乱四类变异；测试 2/3/4 分别钉住地板判定、epoch 比对、ACL 世代核对；测试 5 钉住旧客户端负控。实现记录的变异 1–3 与此对应且记录了变红实证；变异 4（客户端基准规则）如实记录未变红，属客户端自伤面，接受。

## 问题列表

**P2-1 overflow 丢帧盲区：resume 少了一道既有自愈**（server.ts:2667-2676 + session.ts:889-896）
上一条连接进入 overflow（outbox ≥100）后广播被 skip，但 error/session.ready 帧仍带 seq 转发，客户端 lastSeq 越过被丢帧的 seq；若连接在紧随其后的自愈快照送达前断开，重连 resume 按游标判定可覆盖（被丢帧仍在窗口、floor 之上），`(lastSeq, now]` 不含被丢帧 → 缺口保留到下一次全量快照广播（增量会话可能很久没有）。S5e 之前每次重连全量快照必然自愈该缺口，本包收窄了自愈机会。触发需「慢端 overflow + 丢帧后仍收到带 seq 的 error 帧 + 自愈快照前掉线」三重条件，error 广播本身低频。失败场景：UI 缺消息/工具卡直到下次快照。建议（后续片，不阻断）：attached 控制帧附「自上次快照以来本会话无连接进入 overflow」健全性标志，为假则拒绝增量补发；或 overflow 恢复快照改走窗口记录路径使补发可覆盖。实现记录「溢掉线场景由服务端 skip + 补发快照自愈」的表述在「自愈快照未及送达即断开」分支下偏乐观，建议补一句限定。

**P2-2 热路径双倍序列化**（session.ts:842-845）
每条广播事件在 `#recordBroadcast` 里 `JSON.stringify` 一次计字节，broadcast 再逐连接序列化。流式 delta 高频路径开销翻倍量级。实现记录已披露且称无可测量开销；接受为已知取舍，若成热点可改惰性估算（如以 event 类型 + 字段长度估算，截断事件已有 originalBytes）。

**P2-3 overflow 恢复快照分支未并入 personalizeFor**（server.ts:2680-2682）
`personalizeFor` 已统一三处个性化中的两处（resume 补发、attach 快照），overflow 恢复快照仍是内联 view 展开（语义等价）。纯一致性风格，顺手可并。

## 附注（非问题）

- N1 会话级竞态核查：两连接并发 attach、resume 期间 `start()` 拒绝路径、停止后的会话重连、跨会话 id 变化（epoch 必异）均走安全侧；Outbox 死连接上 `send` 返回 false 不抛。
- N2 杂散未跟踪文件：`pi_durable_flutter_collaborative_architecture.md`（1002 行，handoff §10 引用的调研原文）躺在仓库根且未跟踪。非本包产物，协调者决定提交归档（建议 docs/ 下）或另行处置；勿随本包误提交。
- N2b 实现记录与 progress 只写有证据事实：抽查全部关键声明（窗口尺寸、正则、epoch 编码、CLI 不改、协议零新增、测试数字、变异做法与第四轮未变红的披露）与代码/实跑一致。负面验证按 common.md 记录了做法与恢复（含一次误用 `git checkout` 后完整重放并 diff 核对的披露）。
- N3 显示层过滤注意：本报告按记忆库惯例以字母表/正则描述编码名，未直接书写编码名字面量；写入后复查占位符前缀（`SECRET_`）仅命中本注自述一处，正文零污染。
