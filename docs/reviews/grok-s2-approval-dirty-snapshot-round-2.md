# Review：s2-approval-dirty-snapshot（round 2，修复轮复验）

- 审查者：grok（只读）
- 日期：2026-10-26
- 对象：工作区相对 HEAD 的未提交 diff（含新增 `docs/implementation/s2-approval-dirty-snapshot.md`）；简报 `/tmp/pa-briefs/w3-s2-dirty-snapshot.md`
- 前置：round 1（`docs/reviews/grok-s2-approval-dirty-snapshot-round-1.md`）approve，附 3 项 P2；本轮复验修复轮

## 结论

`VERDICT: approve`

round 1 三项 P2 全部闭合，实现与记录、测试三方一致，未发现新的 P0/P1 问题。

### 逐项复验

- **P2-1（stderr 混入指纹输入）已闭合**：`src/gateway/session.ts:337` 的 `onOutput` 加 `if (info.stream !== "stdout") return;` 过滤，与 `src/runtime/path-guard.ts:153`（「stderr 只弃不读」）写法逐字同规。新测试用 `FingerprintSpyBackend` 在 decide 期对 `git diff` 注入 `{stream:"stderr"}` 噪声，断言干净审批仍放行——decide/verify 经 `getContext`（session.ts:283、664）现算指纹，若过滤被去掉，噪声进入 hash → 决断失效 → `package.json` 不落盘 → 断言必红。可失败性成立。
- **P2-2（指纹 exec 无超时 + N 次 hash-object）已闭合**：`session.ts:336` 每次 exec 传 `timeout: Math.max(1, Math.ceil(DIRTY_FINGERPRINT_TIMEOUT_MS / 1000))`（常量 10_000 → 实际 10 秒，秒级语义与 path-guard 一致）；超时/失败/异常统一归零值占位（`res.ok && exitCode===0` 短路 + catch），生产零值 fail-closed 由既有测试钉住（真实 Durable 单测第 3 步零值请求拒不建 pending）。逐文件 N 次 hash-object 收敛为单次 `git hash-object -- <p1>…<pN>`（argv 直传、`--` 防选项注入、路径↔hash 按输入序配对、行数不匹配即零值不降级为部分指纹）。超时降级测试注入与 SDK 同形的 `{ok:false, code:"timeout"}` 失败，断言落盘成功（零值不误报）；`fingerprintTimeouts.every(t => number && > 0)` 在 timeout 未传时必红。可失败性成立。热路径 exec 2+N→3 属实。
- **P2-3（子模块盲区未声明）已闭合**：`docs/implementation/s2-approval-dirty-snapshot.md` §6 新增「子模块内部未提交变化为指纹盲区」规格边界，与 ignored 文件盲区同类声明，受保护路径由派发期 canonical 复检兜底的口径一致。
- **核心安全性质回归确认**（round 1 结论在修复后仍成立）：
  - `dirtyHash` 仅出现在 `session.ts`（计算）与 `approvals.ts`（绑定/比对，16 处 grep 全量核对）；`harness-host.ts` 审计挑字段、`src/audit/log.ts` `INPUT_KEYS`、SIEM 白名单、`CLIENT_EVENT_TYPES` 零改动——hash-only 承诺与「改了 X 要记得改 Y」核对属实。
  - `request` 记录（approvals.ts:140,162）、`decide` 复核（:267，置于 gitRevision 之后 policyHash 之前）、`verifyApproved` 复核（:443，上下文由 perimeter-extension.ts:149 派发期现算）三处齐全；`missingBinding` 纳入 dirtyHash（旧 doc 缺字段一律拒）；生产零值 fail-closed（:248,414）；`isContextReliable` 生产分支要求 64 位 hex 非零值（:31）。原因码不回显 hash 原文，与既有失效风格一致。
  - 自批/跨凭证/系统代批检查（approvals.ts:229-239）先于指纹比对且未改动；`tests/fixtures/durable.ts`、`tests/durable-runtime.test.ts` 仅补零值占位标记，语义不变。
- **专项重点（宿主侧命令攻击面）**：本包零新增宿主侧命令。`#dirtyFingerprint` 全部走 `this.#env.env.exec`（与 `git rev-parse HEAD` 同一沙箱执行通道；kubectl 流形即容器内），argv 数组直传无 shell 插值、不注入环境变量、stderr 全弃、stdout 只进 SHA-256 摘要无任何出口、单 exec 10 秒预算+零值占位（有界）。`git diff --binary`/`hash-object` 可被 textconv/clean filter 注入命令的前提是 filter driver 定义于 `.git/config` 或 HOME gitconfig——两者均为上一工作包收口的可信 RO 挂载面，仓库内 `.gitattributes` 单独无法定义 driver；即便执行也只落在沙箱内、不越任何权限边界。deny_reads 文件内容只以 digest 形式存在，符合简报「只记 hash」。
- **测试实跑（独立复现，非转抄）**：`npm run typecheck` exit 0；`npm test` **906 tests / 906 pass / 0 fail / 0 skipped / 0 cancelled**（墙钟 ≈132s），与记录 §7「904+2」及 progress 宣称一致；聚焦 `--test-name-pattern="dirty"`（four-eyes + protected-paths）9/9 pass，覆盖干净正控、改已跟踪/增未跟踪/删已跟踪失效、stderr 噪声、超时降级、真实 Durable 四场景、decide 失效与派发期兜底两层。
- **记录与 progress**：`docs/implementation/s2-approval-dirty-snapshot.md` §7 与 progress S2 evidence/nextTask 所述修复内容逐条与代码对得上，无夸大；两轮负面验证（去 stdout 过滤、去 timeout）的预期红点与本轮独立可失败性分析吻合。README 补「未提交内容指纹/工作区未提交内容变化」描述准确。

## 问题列表

无 P0/P1/P2。

观察（不阻断）：

- `session.ts:336` 对编译期常量 10_000 做 `Math.max(1, Math.ceil(…/1000))` 换算略冗余，但保持了「常量记毫秒、exec 收秒」的声明式写法，与 path-guard 惯例呼应，可不改。
- 超大未跟踪集合（数万文件）超系统 argv 上限时整次 hash-object 失败 → 零值占位 → 生产不可批准（fail-closed）。记录 §7 已如实声明为权衡取舍，届时可分批。
- verify 通过到工具真正 open 之间的 TOCTOU 残余窗口为既有语义（gitRevision 同窗口），受保护路径由派发期 canonical 复检兜底，记录 §6 已声明。
- 仓库根未跟踪文件 `pi_durable_flutter_collaborative_architecture.md` 仍不属本包改动（round 1 已提），提交归属请协调者决定，避免混入本包提交。

## 判定依据

三项 P2 的修复均可独立复现且各有能在修复被撤除时变红的测试钉住；全量 906/906 绿、typecheck 0；修复未放宽任何既有授权/审批/出口面，未触碰审计与 SIEM 白名单，未新增宿主侧命令。round 2 无新增阻断项。
