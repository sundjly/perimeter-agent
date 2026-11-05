VERDICT: changes_requested

审查范围：当前工作区相对 HEAD 的 web-pwa 改动，含未跟踪交付文件；依据 /tmp/pa-briefs/w10-all.md（含 r1/r2 澄清）及 common.md。全程未修改源码或测试，仅写本报告。未运行变异或会修改仓库的 CDP 升级脚本。

## 问题列表

1. **P1 — `tests/web-pwa-sw.test.ts:132`、`tests/web-pwa-sw.test.ts:267`：响应夹具被非 basic 过滤提前拒绝，安全判定与中途失败的行为验证存在假绿。**
   - 问题：r2 新增 `res.type !== "basic"` 拒绝后，no-store、No-Store、set-cookie、404 四个 install 用例仍使用 Node `new Response()`，其 type 为 `"default"`。这些用例同时违反目标条件与 basic 条件，因此即使对应的响应头/状态检查失效，install 仍因非 basic 拒绝，`assert.rejects` 和缓存清理断言继续通过。纯函数测试用 basic 形状覆盖了目标条件，但不能替代简报要求的 install 行为验证。
   - 失败场景：将 no-store 检查恢复成大小写敏感判断时，名为“No-Store（大小写变体）”的 install 用例仍绿，无法证明真实 basic 网络响应被拒绝；删除 set-cookie 或状态检查同样被夹具的 default 类型掩盖。另一个“新版本 install 中途失败”用例在第 267 行对正常资源也返回 `new Response("ok")`，实际首个 `/` 就被拒绝，根本到不了声称失败的 `/labels.js`，没有产生该场景声称的先写入再失败过程。此结论来自现有执行路径分析，本次未修改文件做变异。
   - 建议修复：no-store、No-Store、set-cookie 用例通过已有 `basic()` 工厂构造响应；404 夹具也保持 basic，仅改变状态。失败升级用例的正常资源改用 `basic("ok")`。增加断言确认确实请求到 `/labels.js`、失败前已写入预期四个条目，并逐项隔离拒绝原因（目标保护去掉时，相应用例必须失败）。同步核对 `docs/implementation/web-pwa.md:147` 及 `docs/implementation-progress.json:123` 的 install 覆盖描述；当前绿色不能证明该覆盖。

## 复审核验

- round-2 三项生产实现已落实：移除 skipWaiting/clients.claim；install 与两条缓存缺失 fetch 均显式 credentials omit、redirect error；安装响应拒绝 redirected/非 basic；Cache-Control 指令名按逗号拆分、trim、小写精确匹配 no-store。上述测试夹具问题仍需闭合。
- waiting 交错测试实际调用生产 install/fetch 处理器，并断言不调用 skipWaiting、旧模块体未替换；activate 测试断言不 claim。现存 `/tmp/w10r2-smoke-result.json`、日志与脚本支持首页不受控、第二次导航受控、新版 waiting、刷新仍 waiting、关闭页面后激活、离线取得新版标记等记录。无 Cookie 请求具有页面带 Cookie 的正向对照。未把这些历史观测当作本次重跑。
- 导航仅允许固定外壳路径与单个合法 session 参数；其他请求在 respondWith 前直接放行。导航始终使用固定 `/index.html` 缓存键，不持久化 session URL。manifest start_url 为 `/`。当前外壳依赖均在白名单内，摘要守卫读取全部白名单文件并与 sw.js 本体的版本串比较。
- server.ts 仅增加 MIME 与 sw.js/manifest 的 no-cache；CSP、路径/符号链接保护、既有 web-injection 断言和依赖均未放宽。未发现新的生产授权或凭据边界回退。Set-Cookie 浏览器不可见的限制、反代静态路径禁止注入 Set-Cookie、首次安装不受控、升级等待关闭页面及真机 external_blocked 均已有记录。
- 本次实跑：`npm run typecheck` 退出 0；`npm test` 退出 0，**990 pass、0 fail、0 skipped、0 cancelled**，耗时 **133.95 秒**，未重试。本包含服务端测试共 30 项（policy 7、sw 17、wiring 4、server 2）。绿色结果不消除上述测试盲区。
