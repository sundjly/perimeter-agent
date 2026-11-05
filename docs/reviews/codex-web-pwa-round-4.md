VERDICT: approve

审查范围：当前工作区相对 HEAD 的 web-pwa 改动（含未跟踪交付文件），依据 /tmp/pa-briefs/w10-all.md 与 common.md，重点复核 round-3 P1。全程未修改源码或测试，仅写本报告。

## 问题列表

无新增阻断问题；round-3 P1 已闭合。

## 复审核验

- `tests/web-pwa-sw.test.ts:135`：no-store、No-Store、set-cookie、404 四个 install 夹具均经 basic() 工厂构造，成功状态、非重定向及 basic 类型不再形成额外拒绝原因。按真实处理器执行路径分析：去掉大小写归一化后 No-Store 安装会成功；删除 set-cookie 或状态检查后对应安装也会成功，因而 assert.rejects 会失败，不再被 default 类型掩盖。本次未修改生产文件实跑变异。
- `tests/web-pwa-sw.test.ts:271`：升级用例正常资源为 basic("ok")，仅 labels.js 为 basic 500；第 288–291 行断言精确请求序列、失败前四次写入、新缓存删除和旧缓存完整保留，随后驱动旧控制器逐项核验旧外壳响应。测试已实跑通过，确实覆盖先写入再失败。
- `docs/implementation/web-pwa.md:173` 与 progress 的 r3 记录说明三项负控及预期失败数；执行路径支持所述 1、1、2 项失败，r2 的假绿覆盖描述已加注修正。现存 /tmp/w10r3-npmtest.log 支持历史 990 项通过，sw-policy.js 与 /tmp/w10r3-sw-policy.orig.js 经 cmp 一致。三次历史变异过程未在本次独立重演，不将实现者记录冒充本次实测。
- SW 仍只路由固定外壳白名单；导航限根路径/index.html 和单个合法 session 参数，缓存键固定为 /index.html，查询 URL 不写缓存。安装逐项过滤，网络请求显式 credentials omit、redirect error；默认 waiting 生命周期、整版 cache-first 与外壳摘要守卫均保留。Set-Cookie 浏览器不可见及反代不得注入该头的部署约束已有记录。
- server.ts 仅新增 MIME 与 sw.js/manifest 的 no-cache，CSP、路径/符号链接防护、既有 web-injection 断言及依赖未放宽。manifest、图标、离线状态、安装接线及 README 交付已检查。
- 现存 /tmp/w10r2-smoke-result.json 支持首次首页不受控、第二次导航受控、无 Cookie 预缓存及页面带 Cookie 正控、离线外壳、waiting 升级和关闭页面后激活等历史记录。本次未重跑会改仓库文件的升级脚本；真机安装/iOS 仍为 external_blocked。

## 本次验证

- `npm run typecheck`：退出 0。
- `timeout 300 node --test --test-timeout=60000 tests/web-pwa-policy.test.ts tests/web-pwa-sw.test.ts tests/web-pwa-server.test.ts tests/web-pwa-wiring.test.ts`：退出 0，30 pass、0 fail、0 skipped、0 cancelled。
- `npm test`：退出 0，990 pass、0 fail、0 skipped、0 cancelled，耗时 133.03 秒，无重试。
