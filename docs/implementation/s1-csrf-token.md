# S1：浏览器会话显式 CSRF 防护（signed double-submit）

依据：`docs/handoff.md` §5.2 浏览器凭证、§10.2-1 第三条；README 原「未实现 double-cookie 或 Header CSRF token」缺口。
范围：Cookie 会话下所有状态变更 HTTP 端点（`/auth/logout`）与基于 cookie 认证的 WS upgrade，在 SameSite=Strict + Origin 白名单之外补第二道显式 CSRF；Bearer（CLI）与 demo query-token 路径不引入 CSRF，行为保持。
验证：`npm run typecheck` 0 错误；`npm test` 911/911 pass、0 fail、0 skip；负面验证含用例级负面集与两轮真实路径变异（见下）。

## 已实现

- `src/gateway/auth.ts`：纯函数 `issueCsrfToken` / `csrfTokenOk`。令牌 = `HMAC-SHA256(csrfSecret, "perimeter-csrf:" + sid)` 的 base64url（43 字符）：与会话绑定（他会话令牌必然失配）、无状态可签发可校验、校验为长度检查 + `timingSafeEqual` 常量时间比较。
- `src/gateway/server.ts`：
  - 构造期 `#csrfSecret = randomBytes(32)`（仅进程内存，与 `#pkceSecret` 同口径；重启轮换）。
  - 新端点 `GET /auth/csrf`（demo/production 同一口径）：持有效会话 Cookie（且主体未吊销）才签发 `{"csrf": "…"}`，`cache-control: no-store`；无会话/坏 sid/已登出 401；非 GET 405。
  - `POST /auth/logout`：存在会话 sid 时必须携带与该会话绑定的 `X-Perimeter-CSRF` 头，缺失/错误/他会话令牌 403，且失败不销毁会话；无 cookie 的 logout 保持原幂等 204 清 cookie 不变。
  - WS upgrade cookie 认证路径（demo 与 production 同一规则）：令牌经 `Sec-WebSocket-Protocol` 头提交（浏览器侧 `new WebSocket(url, [token])`），缺失/错误/他会话令牌 401；`#wsCsrfOk` 两个校验点（demo 腿、production 腿）都被测试独立钉住。
- `web/app.js`：每次 `connect()` 先 `fetch("/auth/csrf")`（401 忽略），持有令牌则以子协议携带发起 WS。令牌只存 JS 内存、只进握手头，不进 URL；无 DOM 注入，CSP/textContent 约束不变。网关重启后 csrfSecret 轮换，客户端重取即可恢复（与旧 Cookie 重启重连的既有测试同路径验证）。
- `tests/csrf-token.test.ts`（新增 5 项）：纯函数绑定/常量时间/畸形输入；`/auth/csrf` 签发与拒绝面；WS cookie 握手负面集（缺失/错误/他会话令牌 401、跨 Origin 403、正确令牌过、query-token 不受影响）；production logout 全面负面（缺失/错误/他会话令牌/跨 Origin 403 且不销毁会话、正确 204 + `Max-Age=0`、登出后取令牌与握手均拒、无 cookie 幂等 204、Bearer 零影响）；app.js 源码级防回归（自动获取、子协议携带、禁止写进 query）。
- 既有 6 处 cookie WS 用例按新流程更新（先取令牌再握手）：`enterprise-s1.test.ts` cookie 方案/s1-bearer-page-query/s1-pkce/持久吊销 Bob 重启/子进程 Bob，`wiring.test.ts` R76 demo 入口主窗口与审批人第二窗口。

## 方案取舍

- **signed double-submit（HMAC 绑定 sid）而非同步令牌表**：无服务端存储、logout 撤会话即令牌失配、`#csrfSecret` 重启轮换只影响客户端重取一次；与 PKCE cookie 的 HMAC 既有手法一致。
- **WS 携带位置选 Sec-WebSocket-Protocol（握手头）而非首帧**：升级阶段即拒（复用既有 401 拒绝路径），无需缓存首帧前的会话 attach 状态；令牌不进 URL（demo 的既有 query token 是已声明的历史取舍，CSRF 令牌不得效仿），网关无访问日志、子协议头不落任何日志。
- **不适用 CSRF 的面（保持不变，非放宽）**：`POST /auth/session`（demo/production）凭证在 `Authorization` 自定义头（非 ambient cookie，跨站简单请求/表单发不出，自定义头触发预检而本网关不答 CORS），且 Origin 白名单前置；`GET /auth/oidc/login|callback` 为 GET 且由 `state` + HMAC 化 HttpOnly PKCE cookie 绑定（double-submit 形态）；`/internal/git/registry` 凭证在 Authorization 头且 query 即 403。Cookie 会话下的状态变更面仅 logout 与 cookie WS 握手，均已覆盖。
- **demo 无 `/auth/logout` 路由为既有事实**：本包不改路由面（"demo 共享 token 模式行为保持"），demo 的 CSRF 覆盖点为 `/auth/csrf` 与 cookie WS 握手。
- `/auth/csrf` 不限速：GET 只读、HMAC 便宜、256-bit 密钥不可猜测，且跨站 JS 读不到响应（网关不答 CORS 头，跨源 fetch 响应不透明）。

## 守卫负面验证（改坏实际路径 → 变红 → 恢复）

- 变异 A：`csrfTokenOk` 恒真（架空比较）→ `csrf-token.test.ts` 3 项红（纯函数、WS 握手负面、production logout 负面）。恢复后绿。
- 变异 B：拆掉 demo WS 腿的 `#wsCsrfOk` 校验点 → 恰好仅「W4 WS cookie 握手」1 项红（production logout 项仍绿），证明两个校验点各自被独立断言。恢复后绿。
- 恢复确认：`grep -c MUTATION src/gateway/*.ts` 全 0；`tests/csrf-token.test.ts` 5/5，`enterprise-s1`+`wiring` 45/45。

## 测试命令与结果

- `npm run typecheck`：退出 0。
- `npm test`：911 tests / 911 pass / 0 fail / 0 skipped（全量两轮，末轮全绿）。首轮出现 1 项 `bounded-runner`（短 deadline 超时用例）失败，属满负载时延抖动：该文件单跑 45/45（改动前后各一次），与本包改动无交集。
- 变异轮：见上节。

## 遗留 / 残余

- double-cookie 形态未实现（选择了 Header signed double-submit，第二道目标等价达成）。
- csrfSecret 不持久化：网关重启后旧令牌全部失效，客户端按既定流程重取（app.js 每次 connect 重取；无会话时静默 401）。不视为缺口。
- demo 模式无 logout 端点：如后续为 demo 补 logout，其 CSRF 校验已由同一 `#authRoute` 代码路径天然继承（该路由目前仅 production 触达）。
- 外部环境依赖：无（本包全部本地可验证，无 external_blocked 项）。
