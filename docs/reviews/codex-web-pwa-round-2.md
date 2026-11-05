VERDICT: changes_requested

审查范围：当前工作区相对 HEAD 的 web-pwa 未提交改动（含未跟踪交付文件），按 /tmp/pa-briefs/w10-all.md 的 r1 澄清复审。未修改源码或测试，未运行变异脚本；仅写本报告。

## 问题列表

1. **P1 — `web/sw.js:35`、`web/sw.js:43`、`web/sw.js:45`：成功升级仍可在同一次页面加载中切换版本，整版一致性未闭合。**
   - 问题：cache-first 只固定了“每个控制器读哪个缓存”，没有固定“同一个页面始终由哪个版本服务”。install 无条件 skipWaiting，activate 删除旧缓存并 claim；新控制器可在旧页面尚未完成模块加载时接管。缓存缺失又允许直接取网络（第 79 行），也无法保护旧控制器在旧缓存删除后的请求。内容摘要守卫只核对磁盘文件与缓存名，不约束控制器切换时序。
   - 失败场景：已有 v1 控制器，在线刷新得到 v1 HTML/app.js；其中一个模块请求较慢。后台 v2 安装完成并立即激活接管，后续模块请求获得 v2 的 ui-model.js。若 v2 删除/改名了 v1 app.js 仍导入的导出，模块链接失败，页面无法启动。单个缓存内没有混版，页面仍发生跨缓存混版。这是可由当前生命周期推导的竞态，本次未改文件制造浏览器复现。[Service Worker 规范说明 skipWaiting 可在客户端仍使用注册时激活新 worker](https://www.w3.org/TR/service-workers/#service-worker-global-scope-skipwaiting)。
   - 测试与记录：`tests/web-pwa-sw.test.ts:232` 的升级测试仅覆盖新 install 失败；现存 CDP 升级仅向 labels.js 追加无害注释，等待激活后再离线导航，无法排除此竞态。`docs/implementation/web-pwa.md:102`、第 105 行及 `docs/implementation-progress.json:123` 的“同一次加载 HTML 与模块必属同一版本”超出证据。
   - 建议修复：采用不会在旧客户端加载途中替换控制器的更新生命周期（例如保留默认 waiting，旧客户端退出后再激活、清旧缓存），或实现按客户端固定版本并保留其资源。补成功升级的交错测试：旧 HTML/app 已返回、暂停依赖加载、触发新版本就绪，再验证依赖与 HTML 仍同版；用不兼容导出变化验证，而非仅追加注释。同步收窄实现记录与 progress。

2. **P1 — `web/sw-policy.js:35`、`web/sw.js:27`：Set-Cookie 拒绝判定在真实浏览器 fetch 上不可用，凭据响应缓存边界未闭合。**
   - 问题：同源网络 fetch 返回 basic filtered response，Set-Cookie 属于浏览器过滤掉的响应头，`res.headers.has("set-cookie")` 看不到真实网络头。此判定能拒绝 Node 手工构造的 Response，却不能拒绝真实浏览器中的同类响应。Cache.put 也没有“遇到 Set-Cookie 必抛 TypeError”的通用保证；源码注释与实现记录中的该说法不成立。[Fetch 规范：basic filtered response](https://fetch.spec.whatwg.org/#concept-filtered-response-basic)、[禁止暴露的响应头](https://fetch.spec.whatwg.org/#forbidden-response-header-name)、[Cache.put 算法](https://www.w3.org/TR/service-workers/#cache-put)。
   - 失败场景：生产反向代理对 `/` 或某个白名单文件返回 200、Set-Cookie（不带 no-store），真实 SW 看不到该头，仍把响应体交给 cache.put。安装 fetch 默认携带同源凭据且跟随重定向，若入口代理返回个性化页面或跳转后的登录页，也没有响应来源/内容校验阻止其以静态路径键持久化。当前 Gateway 自身的静态响应没有 Set-Cookie，因此这是简报明确要求覆盖的代理/响应边界缺陷，不是声称现有成功冒烟已泄露会话。
   - 测试与记录：`tests/web-pwa-sw.test.ts:114` 用 `new Response(...headers...)` 构造可见 Set-Cookie，不能模拟浏览器网络响应过滤；相应纯函数测试同样有此盲区。`docs/implementation/web-pwa.md:98` 与 progress 中“set-cookie 响应拒绝”尚不能据此判定为真实浏览器实证。
   - 建议修复：不能继续以 headers.has 作为浏览器中的安全保证。建立可信服务端/代理对静态外壳响应的约束（在该层拒绝或为含 Set-Cookie 的响应提供可见的禁止缓存标志），预缓存请求显式省略凭据并拒绝重定向，确保只接收已验证的静态外壳。涉及简报最小 server 改动边界时需协调明确方案。补真实浏览器网络响应带 Set-Cookie 的负向验证，检查安装失败与 Cache Storage 零残留；修正“Cache.put 会抛错”的记录。

3. **P1 — `web/sw-policy.js:37`：no-store 指令按大小写敏感子串判断，合法大小写变体仍被缓存。**
   - 问题：`cacheControl.includes("no-store")` 只识别小写；HTTP Cache-Control 指令名不区分大小写，Headers 不会自动将字段值转成小写。[RFC 9111 §5.2](https://www.rfc-editor.org/rfc/rfc9111.html#section-5.2)。
   - 失败场景：白名单资源返回 `Cache-Control: No-Store` 或 `private, NO-STORE` 且状态 200，当前函数返回 true，install 随后 cache.put 并可完成安装，违反“任何 no-store 响应不进缓存”的硬约束。请求选项 `cache: "no-store"` 只控制网络 fetch 的 HTTP 缓存行为，不能替代对手工 Cache.put 的过滤。
   - 建议修复：按不区分大小写的指令名解析/匹配 Cache-Control；增加大小写变体的纯函数及 install 行为测试，确认 reject 且本轮缓存清理。现有测试只覆盖小写 no-store，不能发现此缺口。

## 复审核验

- round-1 导航问题已按协调者澄清落实：同源 GET、无 Upgrade、固定 `/` 或 `/index.html`、无查询或单个合法 session；其他请求在 respondWith 前 passthrough。导航使用固定 `/index.html` 缓存键，不把 session URL 写入缓存；manifest start_url 为 `/`。未发现该澄清本身引入凭据缓存。
- 安装已从 addAll 改成逐响应检查，失败时清理新缓存；可见的小写 no-store、合成 Set-Cookie、404 行为测试具有实际可失败断言。但浏览器响应过滤与大小写边界仍见问题 2、3。
- 版本摘要测试实际读取全部 SHELL_FILES 内容（`/` 与 `/index.html` 去重），覆盖当前 HTML、全部应用模块、CSS、策略、manifest 和图标；版本常量位于 sw.js 本体。忘记 bump 守卫已补，生命周期一致性仍见问题 1。
- server.ts 仅增加 MIME、指定文件 no-cache 和 basename 导入；路径/符号链接防护与 CSP 未放宽。tests/web-injection.test.ts、依赖文件无 diff。安装按钮、PWA meta、离线状态与 online 重连接线存在。
- round-1 立即重连的过强因果结论已撤回，记录明确未证明立即性；该 P2 已闭合。现存 `/tmp/w10r1-smoke-result.json` 支持首次安装、合法 session 离线导航、升级后缓存与 labels 标记的观测；三张截图文件存在。本次没有重跑会修改仓库的 CDP 升级脚本，也没有复做写入式负面验证。真机安装保持 external_blocked。
- 本次实跑：`npm run typecheck` 退出 0；`npm test` 退出 0，**986 pass、0 fail、0 skip、0 cancelled**，耗时 **133.11 秒**，无需重试。本包 26 项全绿。未发现按构造必然为真的断言；绿色结果没有覆盖上述竞态及浏览器语义边界。
