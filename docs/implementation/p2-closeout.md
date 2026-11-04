# 实现记录：p2-closeout

- 日期：2026-11-04
- 依据：docs/reviews/grok-s2-protected-paths-followups-round-1.md P2-1（timeout 回归钉）、
  docs/reviews/grok-s5-cursor-reconnect-round-2.md P2-1（overflow 分支白付序列化），
  均为 approve 报告中不阻断的 P2 收尾项。
- 范围：KISS 最小改动，不新增依赖，不动四个 Pi 包版本，不改授权/出口/审批/策略语义。

## 改动

### 1. 容器内 clone 的 timeout 预算补回归钉（followups round-1 P2-1）

- `tests/session-host-git.test.ts`：既有「kubectl 流形：容器内 #clone 必须前置与 runHostGit
  同款协议锁死旗标（P2-5 对称）」用例扩展——fake env 的 `exec` 记录第二个参数
  （`ShellExecOptions`，签名同步），新增断言 `execTimeouts[0]` 为正有限数
  （session.ts 默认 `cloneTimeoutMs ?? 30_000`，可覆盖）。注释同步说明删 timeout 必红。
  对照 `src/gateway/session.ts:431`：dirty 指纹套件已有同款「exec 带正 timeout」守卫先例。

### 2. overflow 分支被 skip 的帧不再全量序列化（cursor-reconnect round-2 P2-1）

- `src/gateway/server.ts` `broadcast`：`payload = JSON.stringify({ seq, event: personalized })`
  从 overflow 判定前移入下方非 overflow 分支（`conn.outbox.send(JSON.stringify({ seq, event: personalized }))`）。
  overflow 连接被 skip 的每帧每连接不再白付一次全量序列化，且恰恰省在制造 overflow 的
  洪泛路径上。纯性能改动，行为不变（overflow 分支本就自建 `{ event }` 帧发送）。
- round-2 P2-2（`#recordBroadcast` 热路径双倍序列化）维持已知取舍，本包不动。

### 3. 状态文件事实更新

- `docs/implementation-progress.json`：S2、S5 的 `nextTask` 按「已 grok approve 并本地提交
  （6ef42de / d7e3cb0 / bee9569，未 push）」的事实改写，去除已完成的待办表述。

## 负面验证（手工改坏 → 变红 → 手工恢复，未用 git 回退）

1. 第 1 项：临时把 `src/gateway/session.ts:431` 的
   `{ timeout: this.#opts.cloneTimeoutMs ?? 30_000 }` 手工替换为占位串
   `TEMP-PROBE-NO-TIMEOUT`（fake env 读 `options?.timeout` 得 undefined）→
   `node --test tests/session-host-git.test.ts` 该用例 ✖
   （断言「必须带正 timeout」失败），pass 3 / fail 1；手工改回后该文件 4 pass / 0 fail，
   `git diff src/gateway/session.ts` 为空确认无残留。
2. 第 2 项：性能改动，行为不变，按简报不做改坏验证；改跑
   `node --test tests/cursor-reconnect.test.ts` → 7 pass / 0 fail / 0 skipped，全过。

## 验证命令与结果

- `npm run typecheck` → 退出 0。
- `npm test` → **919 tests / 919 pass / 0 fail / 0 skipped / 0 cancelled**，退出 0（墙钟 ≈132s）。
- 预存竞态（tests/crash-side-effects.test.ts S3c-4a「pid 文件内容必须是正整数」偶发，文件
  已创建尚未写入即被读取）本轮全量跑**未复现**，无需单独重跑；如后续复现与本包无关。

## 未解决风险 / 边界

- 容器内 clone 真实集群行为仍 external_blocked：本包只钉 timeout 预算的回归面，
  kubectl 流形 FS/挂载面收口依赖 pod 模板与集群侧验证。
- round-2 P2-2（热路径双倍序列化）维持已知取舍未改；重连补发覆盖 overflow 期转发的
  error 时重复显示一条（追加语义）亦为既有取舍，均不阻断。
- 仓库根无关未跟踪文件 `pi_durable_flutter_collaborative_architecture.md` 仍未移出；
  协调者提交时请显式排除（followups round-2 P2-7 同项）。
- 三项代码改动均已在工作区（未提交），本包仅补验证与记录；不 push，不 commit。
