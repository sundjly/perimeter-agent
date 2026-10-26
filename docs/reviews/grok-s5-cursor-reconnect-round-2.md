# Review：s5-cursor-reconnect（round 2，reviewer：grok，2026-10-26）

审查对象：工作区未提交 diff（基线 HEAD `09885a6`），round 1（approve）之后的修复轮 r1：三处改动（均在 `src/gateway/server.ts`）+ 新增 2 项测试（`tests/cursor-reconnect.test.ts` 5→7）。session.ts / web/app.js / README / progress 相对 round 1 无新改动。

VERDICT: approve

## 结论与依据

r1 三处修复逐一核实正确，简报要求全部维持达成，未发现 P0/P1：

1. **fix-1（overflow 转发帧去 seq）正确，且不变量在所有通道成立**。核对了定向应答的完整路由：Session 的 `send` 回调统一走 `broadcast(session, ev, seq, target)`（server.ts:1427），因此 overflow 连接的定向分页应答（history.page/tools.page）在 overflow 分支本就整帧丢弃（既有行为，本包未改变）；定向 error（session.ts:637/643/650）走 fix-1 后的无 seq 转发。三条通道（广播 skip、分页应答丢弃、error/ready 无 seq 转发）下，overflow 连接的游标都无法越过被丢帧——实现记录「overflow 期间被 skip 的帧不再被游标越过」的表述经路由级核对成立。帧形 `{ event }`（无 seq）有既有先例（attach 级 `sendError`，server.ts:2482），两个消费方实测兼容：web/app.js `typeof frame.seq === "number"` 才推进游标、事件照常 reduce（app.js diff 实查）；scripts/attach.ts 只读 `frame.event`（attach.ts:79-81 实查，未在 diff 中）。代价（重连补发覆盖该 error 时重复显示一条，追加语义、纯展示层）已在记录与 progress 中如实披露。
2. **fix-2（补发字节预算）与 Outbox 语义吻合**。`Outbox.send` 逐帧检查 `queuedBytes + bytes > maxQueuedBytes` 即 `#kill(1013)` 并 terminate（transport.ts:67-75 实查）——修复前逐帧塞入确会半途 1013，客户端同游标重连成死循环，协调者发现的问题真实。修复后先整批序列化、算总字节，超过 `maxQueuedBytes / 2` 即回退既有全量快照路径；payload 只序列化一次。阈值一半的余量论证成立：运行中会话 `start()` 走 `#starting ??=` 微任务快路径，attach 注册到 resume 下发之间无宏任务插入，outbox 残留只有 attached 控制帧（百字节级）；新会话/Hub 重建场景 epoch 必变、游标作废，不叠加。单体帧不会触发 1009：窗口条目即原广播事件（tool 事件已经 64KiB 裁剪），原广播能出 Outbox 则同尺寸补发亦能。回退路径的授权复核与 4003 语义与原快照路径逐字一致，授权边界无放宽。
3. **fix-3（personalizeFor 三处统一）语义等价**。snapshot 分支 `roleOf(meta, actor)!`、presence 分支不带 `!`、其余透传，与三处原内联展开逐一对上；broadcast 入口捕获的 `meta` 引用与原代码同一（meta.data 就地变更），overflow 恢复快照的异步回调用捕获 meta 也与原代码一致。
4. **新增两项测试有击杀力且防虚假绿**。测试 6（overflow 丢帧）：前提断言显式钉住场景复现（自愈快照未被应用、丢帧 ≥30），变异回带 seq 转发时游标跳到洪泛后段（高于窗口地板）→ resume 只补 `(E, now]` → 被丢 audit 缺失 → `syncView` deepEqual 失败，击杀机制与记录描述吻合；`dead` 标志（close 后同批帧不可达）合理建模 RST。测试 7（字节超限）：64KB 限额 + 5 轮 ≈100KB 增量，变异恒通过时 Outbox 中途 1013 → `closeCode` 断言失败，直接钉住修复点。
5. **简报附加重点（宿主侧命令攻击面）**：本包零新增宿主侧命令。攻击面变化仅握手查询参数 `lastSeq`（`^\d{1,15}$`）与 `epoch`（`[A-Za-z0-9_-]{1,64}` 白名单，与 Session.epoch 同尺）；非凭据、不参与路径/命令拼接；`resumeEvents` 侧另有 safe-integer 与 `lastSeq > #seq` 拒绝兜底。伪造 epoch 落在 fail-safe 方向（回退全量快照）。补发量受窗口 200 项/1MiB 与 maxQueuedBytes/2 双重有界，重复重连受既有 maxConnections/RateLimiter 约束。
6. **协议纪律维持**：types.ts 未在 diff 中（CLIENT_EVENT_TYPES 25 个不变）、共享 reducer 未动、protocol-coverage 套件绿；旧客户端（不携带/形状非法/seq 超前）路径与 r1 审定一致。handoff §10.2.3 的 snapshotHash 由简报明确授权为「快照标识/epoch」，epoch 方案符合简报。

## 实证

- `npm run typecheck` 退出 0。
- `npm test`：918 pass / 0 fail / 0 skipped（132.3s，与 progress 声称一致）。
- `node --test tests/cursor-reconnect.test.ts` 连跑 3 次：7/7 × 3，零 not-ok。
- 断言可失败性（只读分析）：两项新测试的击杀机制见上文第 4 点，与实现记录的变异实证描述吻合；记录如实披露本轮变异为手工改坏实际路径后手工改回（未用 git checkout/restore），做法合规。
- 实现记录与 progress 只写有证据事实：抽查 r1 三处改动描述、918/918、7/7×3、typecheck 0、「对既有表述的修正」节、missing 中的已知取舍（重复 error 展示、S7 持久化缺口）均与代码/实跑一致。

## 问题列表

**P2-1 overflow 分支被 skip 的帧多付一次序列化**（server.ts:2667-2671）
`payload` 在 overflow 判定前已 `JSON.stringify`，overflow 分支改发自建的 `{ event }` 后该值弃用——被 skip 的每帧每连接白付一次全量序列化，且恰恰发生在制造 overflow 的洪泛路径上（如测试 6 的 240 帧级联）。失败场景：仅性能，无正确性影响。建议：把 `payload` 的计算移入 overflow 判定之后的非 overflow 分支，或 overflow 分支复用 `{ seq, event }` 剥 seq 的轻量路径。不阻断。

**P2-2 热路径双倍序列化（round 1 遗留，记录为已知取舍）**（session.ts:842-845）
`#recordBroadcast` 每广播事件一次 `JSON.stringify` 计字节，维持现状。已有披露，接受；若成热点可改惰性估算。不阻断。

## 附注（非问题）

- N1 路由级核查记录：定向 history.page/tools.page 应答对 overflow 连接整帧丢弃为既有行为（本包前后一致），客户端 `loadingOlder` 卡死风险属 S5a/S5c 既有面，本包未改变、未扩大。
- N2 `metas.delete` 全仓不存在（仅 `metas.set`），resume 路径 `metas.get(session)!` 的非空断言与原快照路径同风险等级，无新增面。
- N3 杂散未跟踪文件 `pi_durable_flutter_collaborative_architecture.md` 仍在仓库根（round 1 N2 已提，非本包产物），协调者处置时勿随本包误提交。
- N4 显示层过滤注意：本报告按记忆库惯例以字母表/正则描述 epoch 编码（`[A-Za-z0-9_-]`，12 字节 → 16 字符），未直接书写编码名字面量；写入后已复查占位符前缀仅命中本注自述，正文零污染。
