# S5e 游标化轻量重连（W5 s5-cursor-reconnect）

依据：`docs/handoff.md` §10.2.3 第 3 条（游标化轻量重连）、§1 timeline-sync 契约（保留 snapshot + 增量，不重新引入旧 replay/gap 协议）、坑表「快照读取期间仍可能来事件」（快照栅栏）；S5a–c 有界 tail/分页（commit `e2d69a6`/`9a603d8`/`c66c785`）。

## 已实现

- **服务端窗口（`src/gateway/session.ts`）**
  - `Session` 新增每实例随机 `epoch`（`randomBytes(12)` base64url，16 字符）：会话 Hub 实例标识。网关重启或会话回收重建后新实例新 epoch，旧 `lastSeq` 不可比对新实例的 seq 计数。
  - `#emit` 的每条广播事件记入有界补发窗口（条数 200 / 序列化字节 1MiB 取更严，淘汰最旧、最新一项恒保留；`RESUME_WINDOW_MAX_ITEMS/BYTES` 导出）。窗口只记 `#emit`（恒为广播）；定向应答（`history.page`/`tools.page`）从 `handle` 直发不占窗口——未被点名的连接本就不少数据。每个窗口条目快照签发时的 `aclVersion`。
  - `resumeEvents(lastSeq)`（同步方法）：返回 `seq∈(lastSeq, now]` 的全部广播增量。`ok=false`（调用方必须回退全量快照）的三种情形：**窗口溢出**（地板 `#windowFloor` 判定——已淘汰的最大广播 seq > lastSeq 时所需增量可能已被淘汰）、**补发区间跨 ACL 世代**（区间内任一事件签发时的 aclVersion ≠ 当前值，权限变化永不增量补发）、**lastSeq 非法**（负数/非安全整数/超前当前 seq）。同步读取窗口与 seq 与快照栅栏同语义（同一同步段内 `#emit` 不可能插入），返回值之后的增量走实时广播，衔接处天然不重不漏。
- **网关 attach（`src/gateway/server.ts`）**
  - 握手 query 可选携带 `lastSeq`（`^\d{1,15}$`）与 `epoch`（`^[A-Za-z0-9_-]{1,64}$`，与 Session.epoch 同尺）；缺失或形状非法一律视为未携带 → 走原全量快照路径（**旧客户端行为不变**）。两参数非凭据，仍做字符集白名单。
  - `attach` 的 attached 控制帧附带 `epoch`；`start()` 完成后：epoch 一致且 `resumeEvents` ok → 以当前 meta 逐连接个性化（presence 补 role、snapshot 补 role/participants——与 broadcast 同一把尺，抽为 `personalizeFor` 供 attach 快照帧、broadcast、resume 补发三处共用）后逐帧定向补发；否则原样回退 `snapshotFrame` 全量路径（含既有的授权复核与 4003 关闭语义）。
- **网页客户端（`web/app.js`）**
  - 跟踪 `lastSeq`：只在快照基准之后记 seq（快照覆盖 ≤seq 全部事件；基准前的 ready 等事件不构成补发基准），无 seq 的帧（定向错误）不推进；跟踪 `hubEpoch`：attached 帧 epoch 变化即作废旧游标。重连时自动携带 `lastSeq`+`epoch`；服务端窗口溢出/epoch 变化时回退快照，客户端无感。
- **协议零新增事件/命令**：补发复用既有 ClientEvent 类型，`CLIENT_EVENT_TYPES`（25 个）、共享 reducer、protocol-coverage 测试均无需改动；`scripts/attach.ts` 不改——CLI 无自动重连（close 即退出），重连语义只存在于网页端，为单发进程补游标属过度工程化。

## 不重不漏与快照栅栏

`seq` 为会话级单调计数，快照帧 seq=N 表示视图含 ≤N 全部事件效应（`snapshotFrame` 栅栏保证）。客户端 lastSeq 语义 =「已处理的最大帧 seq」（单连接 FIFO 有序；溢掉线场景由服务端 skip + 补发快照自愈——该表述在 r1 已按修复后事实修正，见下方「修复轮 r1 → 对既有表述的修正」）。补发 = 窗口内 `(lastSeq, now]` 的广播增量，与随后实时广播在同一同步段后衔接，无 gap 无重叠。定向 seq（history/tools.page 应答）只推进发起连接的游标，不进窗口也不参与其他连接的补发范围，穿插后覆盖判定不受影响（测试覆盖）。

## 修复轮 r1（依据 docs/reviews/grok-s5-cursor-reconnect-round-1.md + 协调者补充）

### 改动（src/gateway/server.ts，三处）

1. **grok P2-1（overflow 丢帧盲区）**：broadcast 的 overflow 分支转发 `error`/`session.ready` 时不再携带 `seq`（改发 `{ event }`）。此前转发帧带 seq，客户端 lastSeq 越过被 skip 丢掉的广播帧，若连接在自愈快照送达前断开，带游标重连的 `(lastSeq, now]` 补发不含被丢帧 → 缺口保留到下一次快照。**取舍**：选简报给出的最简方案（无 seq 帧：web/app.js 与共享 reducer 均已正确处理——`typeof frame.seq === "number"` 才推进 lastSeq，事件本身照常应用；scripts/attach.ts 只读 `frame.event` 不受影响）。代价：重连补发覆盖到该 error 时（追加语义）会重复显示一条错误文案，纯客户端展示、可接受。未采用 grok 建议的「无 overflow 健全性标志」方案：需新增控制帧字段与更复杂的拒绝语义，收益不成比例。
2. **协调者发现（补发超字节 → 反复 1013）**：resume-ok 分支补发前先序列化全部补发帧并累计字节，超过 `limits.maxQueuedBytes` 的一半即放弃增量、落回既有全量快照路径。`maxQueuedBytes` 可配置且可小于补发窗口上限（1MiB），逐帧塞入超限会触发 Outbox 1013，客户端带同一游标重连 → 反复断连。阈值取一半：剩余额度容纳 attached 控制帧与实时增量；快照本身有界（单帧 maxFrameBytes + 尾页裁剪）且为既有回退路径。payload 只序列化一次（先算后发，不重复 stringify）。
3. **grok P2-3**：overflow 恢复快照分支的内联 view 展开改为 `personalizeFor`（语义等价，三处个性化统一）。

### 对既有表述的修正

原「不重不漏与快照栅栏」节中「溢掉线场景由服务端 skip + 补发快照自愈」的表述偏乐观：修复前，若连接在自愈快照送达前断开且游标已被 overflow 转发帧推进，缺口不被任何机制覆盖。修复后事实：overflow 期间被 skip 的帧不再被游标越过——带游标重连时，或补发覆盖被丢帧（窗口内、地板之上），或地板/字节判定拒绝增量而回退全量快照；两条路都不缺帧。运行时 overflow 本身（队列 ≥100）依然可能丢帧（skip 语义不变），修复的是「丢帧被游标掩盖」这一半。

### 负面验证（手工编辑实际路径 → 确认变红 → 手工改回；未用 git checkout/restore）

1. fix-1：把 overflow 转发临时改回带 `seq` → 新测试「overflow 丢帧不推进游标」变红（victim 游标跳到 142、resume 增量补发 123 帧、`syncView` deepEqual 不一致：audit 缺被丢帧）→ 恢复后复绿。
2. fix-2：把字节阈值临时改为恒通过（`if (true || …)`）→ 新测试「补发总字节超 maxQueuedBytes」变红（v2 被逐帧塞入超限，Outbox terminate，closeCode=1006、状态不一致）→ 恢复后复绿。

### 新增测试（tests/cursor-reconnect.test.ts，5 → 7 项）

- 「overflow 丢帧不推进游标」：`promptLedgerMaxEntries=1` 占满账本后，flood（editor 的 120 个新 requestId prompt）每条在 `#command` 抛错 → audit + error 广播；audit 波同步级联把 victim 队列推过 100 触发运行时 overflow（丢帧），异步 throw 波的 error 在 overflow 下转发（修复后不带 seq）；victim 收到首个 error 帧即断开（`closeOn` 钩子 + `dead` 标志：close 后同批未处理帧视作不可达，与 TCP RST 语义一致），自愈快照不得在断开前被应用（前提断言显式失败优于虚假的绿）；带游标重连后状态与全量快照 `deepEqual`。
- 「补发总字节超 maxQueuedBytes」：`maxQueuedBytes=64KB` + `historyTail.maxItems=2`（快照帧 ≈12KB 可送达、5 轮大文本补发 ≈100KB 超阈值一半）→ 重连必须走快照回退、closeCode 为空、状态一致。
- 场景构造说明：运行时 overflow 的确定性触发依赖「单事件批次内同步级联的广播帧数 > 100」（audit 波），不依赖 TCP 背压时序；前提断言（丢帧确实发生、自愈快照未应用）在环境差异导致场景不成立时显式变红。

### 测试

- `npm run typecheck` 退出 0。
- `npm test`：**918 pass / 0 fail / 0 skipped**（916 + 新增 2，132s）。
- `node --test tests/cursor-reconnect.test.ts` 连跑 3 次：7/7 × 3，零 not-ok。

### 取舍与已知问题（r1 后仍成立）

- **P2-2（热路径双倍序列化）记为已知取舍，本轮不改**：`#recordBroadcast` 的每事件 `JSON.stringify` 计字节维持现状，若成为热点可改惰性估算。
- overflow 转发的 error 在重连补发覆盖到时会重复显示一条（追加语义），纯展示层面。
- fix-2 的「一半」阈值是保守经验值：低于它仍有充足队列余量（attached 帧 + 实时增量），高于它退化为快照回退（既有路径，有界）。


## 负面验证（初版；变异均实证后恢复）

1. `resumeEvents` 移除地板判定（`#windowFloor` 失效）→「窗口溢出：缺失增量已被淘汰 → 回退全量快照」变红（40 轮 ≈300+ 事件后旧游标被误判为可补发）。
2. 服务端 epoch 比对恒真（`opts.resume !== undefined`）→「Hub 重建（空闲回收后重建实例）：epoch 变化 → 回退快照；伪造 epoch 同样回退」变红。
3. `resumeEvents` 移除 ACL 世代核对 →「补发区间跨 ACL 世代（share bump）→ 回退快照」变红。
4. `web/app.js` 移除快照基准语义（无基准也记 seq）→ **未变红**，如实记录：可暴露该缺陷的场景是「首连 start 期收到 ready 后、快照前掉线并携带 ready 的 seq 重连」，该窗口毫秒级且不可在测试中确定性触发；服务端正确性不依赖此客户端规则（恶意/错误游标本就在服务端三类回退判定内，最坏自伤为陈旧视图），规则保留作为与补发契约一致的客户端加固。

做法：python 精确替换实际代码路径 → 跑 `node --test tests/cursor-reconnect.test.ts` 确认恰对应测试变红（其余保持绿）→ 从备份恢复原文件 → 复跑全绿。（第一轮变异时误用 `git checkout` 回退了 session.ts 全部改动，已完整重放并经 diff --stat 核对与原改动一致、全量测试复跑通过。）

## 测试（初版；修复轮 r1 后见上方 r1 节，最新为 918/0/0）

- 新增 `tests/cursor-reconnect.test.ts`（5 项）：窗口内补增量不重不漏（含与实时增量衔接、定向 seq 穿插，最终状态与全量快照逐字段 deepEqual——role/participants/errors/phase 逐连接字段除外）；窗口溢出回退；Hub 重建（真实空闲回收 1012 → 新实例新 epoch）与伪造 epoch 回退；ACL 世代回退与权限稳定后恢复补发（bob viewer 正控）；旧客户端/非法形状/seq 超前行为不变。断言均可失败（补发缺漏/重复/私货事件、快照帧出现与否、状态 deepEqual、close code）。
- `npm run typecheck` 退出 0。
- `npm test`：**916 pass / 0 fail / 0 skipped**（基线 911 + 新增 5）；`node --test tests/cursor-reconnect.test.ts` 连跑 3 次 5/5 稳定。

## 取舍与未解决风险

- 补发窗口固定 200 项 / 1MiB（与 tail 默认同尺，未开放配置）：闪断窗口内的增量基本全覆盖，超窗回退快照（有界 tail ≤200 项）也远轻于旧全量语义；需要调参时再加配置面。
- `#recordBroadcast` 对每条广播事件做一次 `JSON.stringify` 计字节（hot path 单次、与 broadcast 逐连接序列化同量级），未观测到可测量开销；若成为热点可改为惰性字节估算。
- 游标信任模型与既有 cursor 一致：客户端谎报 lastSeq（更低）只会收到自身已应用过的增量（自伤重复），谎报更高被 `lastSeq > #seq` 拒绝回退快照；服务端状态不受影响。
- 网关进程重启（epoch 必变）恒走全量快照——窗口本就在进程内存，跨重启补发需要持久化 ring，属 S7 蓝图范畴，本片不做。
- 变异 4 的客户端基准规则无可确定性触发的回归测试（见负面验证 §4）；缺口是客户端自伤面，不是服务端正确性缺口。
