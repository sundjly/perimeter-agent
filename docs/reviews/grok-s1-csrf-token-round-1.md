# Review：s1-csrf-token round 1（reviewer：grok）

- 日期：2026-10-26；审查对象：工作区相对 HEAD 的未提交 diff（8 个跟踪文件）+ 未跟踪文件（`docs/implementation/s1-csrf-token.md`、`tests/csrf-token.test.ts`）。
- 审查方式：只读。仓库源码/测试零改动；唯一写入为本报告。负面验证与变异复核全部在 `/tmp/grok-s1-csrf-review` 副本中完成（`git archive HEAD` 解包后覆盖为工作区版本），未触碰仓库文件（review-log F19 约束遵守）。

## VERDICT: approve

## 简报达成核对（/tmp/pa-briefs/w4-s1-csrf.md）

| 要求 | 结果 |
|---|---|
| Cookie 会话下所有状态变更端点补显式 CSRF | ✅ 覆盖面盘点见下节：cookie 会话状态变更面仅 `POST /auth/logout` 与 cookie 认证 WS upgrade，均已加校验；其余状态变更端点（`/auth/session`、OIDC、`/internal/git/registry`）凭证均在 Authorization 头或由 state+PKCE cookie 绑定，ambient cookie 不可达，实现记录已逐项说明取舍 |
| signed double-submit：令牌绑会话、HMAC 签名、常量时间比较 | ✅ 令牌 = SHA-256 HMAC(csrfSecret, `perimeter-csrf:`+sid) 的 URL 安全字母表编码（`[A-Za-z0-9_-]{43}`，测试正则钉住）；`csrfTokenOk` 长度检查 + `timingSafeEqual`；csrfSecret 为进程内独立 `randomBytes(32)`（与 pkceSecret 分离，重启轮换） |
| 自定义 Header 提交（HTTP） | ✅ `X-Perimeter-CSRF`（logout），重复头取首值有处理 |
| WS 握手携带、不进日志 | ✅ 走 `Sec-WebSocket-Protocol`（浏览器侧 `new WebSocket(url,[token])`）；WSS 无 `handleProtocols`，不回显子协议，令牌不进响应头；网关无访问日志，全仓无令牌落日志点（已 grep 审计） |
| Bearer（CLI）与 demo 共享 token 路径不破坏 | ✅ `#wsCsrfOk` 仅挂在两条 cookie 腿（demo/production）；query-token 腿与 Bearer 腿无校验，负面测试钉住「Bearer 无子协议必须开」「demo query-token 无令牌必须开」 |
| web 客户端自动获取并携带；CSP/textContent 不变 | ✅ app.js 每次 `connect()` 先 `fetch("/auth/csrf")`（401 静默忽略），以子协议携带；无 DOM/HTML 改动，CSP 约束不变；令牌只进握手头不进 URL（含源码级防回归断言禁止写进 query） |
| 负面测试齐全且能真失败 | ✅ 缺失/错误/他会话令牌/跨 Origin 均有独立断言；见下"变异复核"——两条校验点各自被独立钉住 |
| 实现记录 + progress S1 + handoff 企业身份行 | ✅ 三处均已更新且只写有证据的事实；README 同步；`git diff HEAD --check` 干净 |

## 独立验证（reviewer 实测，非转述）

1. **测试**：`npm run typecheck` exit 0；`node --test tests/csrf-token.test.ts` 5/5 pass；全量 `npm test` **911 pass / 0 fail / 0 skipped**，exit 0（约 133s 自然退出）。与实现记录及 progress 所载 911/911 一致。
2. **变异复核 A（/tmp 副本）**：`csrfTokenOk` 改为恒真 → 新测试恰 **3 红**（纯函数、WS 握手负面、production logout 负面），2 绿。与实现记录声明逐字一致。
3. **变异复核 B（/tmp 副本）**：恢复后拆掉 demo 腿 `#wsCsrfOk` 校验点 → 恰 **1 红**（仅「W4 WS cookie 握手」项），production logout 项仍绿——证明 demo/production 两个校验点各自被独立断言，与记录声明一致。
4. **真实浏览器端到端（ego-browser Chromium，reviewer 自起 demo 网关，状态目录全在 /tmp）**：`/#token=…` 引导后地址栏 hash 被抹除；`POST /auth/session` 换得 HttpOnly Cookie（`document.cookie` 为空）；`GET /auth/csrf` 200、43 字符令牌、`no-store`；**浏览器以子协议携带令牌发起握手、服务端不回显子协议，连接成功**（conn-dot on，`session.ready` 帧到达并渲染参与者与 sessionId）。单测用 `ws` 客户端无法证明的浏览器侧行为（RFC 6455 客户端接受「已提供但不被选择」的响应）由此实证。
5. **实现记录与 progress 事实性**：测试数字、变异结果、覆盖面描述逐条有证据支撑；首轮 bounded-runner 抖动失败被如实披露并附单跑佐证方式；未发现夸大。

## 安全边界复核

- **覆盖面盘点（全部路由枚举）**：`/livez`、`/readyz`、静态资源 GET/HEAD 只读；`/internal/git/registry` 凭证在 Authorization 头（query 即 403）；`POST /auth/session`（demo/production）凭证在 Authorization 自定义头且 Origin 白名单前置；OIDC login/callback 为 GET 且由 state + HMAC 化 HttpOnly PKCE cookie 绑定；demo 模式无 logout 路由（405）为既有事实且记录已披露。cookie 会话下的状态变更面确为 logout + cookie WS 握手两处，均已覆盖，无遗漏面。
- **比较逻辑**：`got.length === expected.length && timingSafeEqual(got, expected)`——长度短路泄露的仅是公开的固定长度（43），比较本身常量时间；畸形输入（空、超长、单字符差异、他会话）负面断言齐全。
- **令牌不外泄**：不进 URL（query 无 csrf、源码级断言防回归）、不进响应体以外任何日志（无访问日志；console.error 均为固定类别消息）、不进 `Set-Cookie`；`/auth/csrf` 响应 `no-store` 防共享缓存。
- **既有防线未放宽**：SameSite=Strict cookie 属性未动；`#onUpgrade` 的 Origin 白名单仍在 CSRF 校验之前（跨 Origin 测试断言精确 403，且变异 B 下该断言仍绿，证明 Origin 层独立生效）；production cookie 路径仍强制精确 Origin。
- **跨站读不到令牌**：网关不答 CORS，跨源 `fetch("/auth/csrf")` 响应不透明；自定义头与子协议均触发预检或非简单请求，跨站无法伪造。`/auth/csrf` 无 Origin 校验成立（GET 无副作用、响应不可读，记录已论证）。
- **额外重点（宿主侧新命令）**：本包未新增任何网关宿主侧命令执行（纯 crypto + HTTP 路由 + 头校验），该重点不适用。
- **重启轮换语义**：csrfSecret 不持久化，重启后旧令牌全部失效；既有「重启后 Bob 旧 Cookie 重连」测试已改为向新实例重取令牌再握手，与 app.js 每次 connect 重取同一口径，行为自洽。

## 问题列表

- **P2-1** `pi_durable_flutter_collaborative_architecture.md`（仓库根，未跟踪）：与本包无关的遗留草案文件（上轮 s6 审查已标记），仍在工作区，有被混入本包提交的风险。失败场景：协调者按 `git add -A` 式提交把无关文档带进 s1-csrf-token 提交。建议：协调者提交时显式排除或单独处置。不阻断本包。
- **P2-2（非阻断观察）** `src/gateway/auth.ts:435`：令牌为全会话期确定值（HMAC(sid)，无按请求/按周期轮换）。这是 signed double-submit 的标准形态且实现记录已在"遗留"中披露；如未来要求令牌前向隔离（例如会话固定攻击缓解深化），可在此基础上加时间窗参数，属后续增强而非缺陷。

## 结论

实现完整覆盖简报要求，方案（Sec-WebSocket-Protocol 携带 + 绑定 sid 的 HMAC double-submit）是既满足「不进 URL/日志」又复用既有 401 拒绝路径的最简可行选择；负面测试为真 oracle（两轮独立变异复核 + 真实浏览器端到端实证）；文档与 progress 更新忠实。无 P0/P1，approve。
