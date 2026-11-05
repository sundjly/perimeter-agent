VERDICT: changes_requested

审查范围：当前工作区相对 HEAD 的 web-pwa 改动及未跟踪交付文件。审查期间未修改源码或测试，未做写入式变异验证；仅写本报告。

## 问题列表

1. **P1 — `web/sw.js:36`、`web/sw-policy.js:34`：导航绕过请求白名单，违反“不拦截查询串、非 GET、任何 API”的硬约束。**
   - 问题：导航分支先于 `isCacheableRequest` 执行；`isShellFallbackAllowed` 只排除跨源、auth 与两类探针，其余路径全部允许，没有检查查询串或方法。后面的白名单早退保护不到此分支。“不写缓存”不能代替“不拦截”。
   - 失败场景：导航到 `/?session=x`、`/api/sessions`，或 POST 导航到 `/`，均进入 `respondWith`；断网时返回 200 的 index.html，掩盖原请求失败并把 API/POST 导航替换成外壳。`tests/web-pwa-policy.test.ts:71` 甚至要求查询串导航放行，与简报相反。
   - 建议修复：在所有 `respondWith` 之前统一落实方法、查询串、Upgrade、同源与固定路径白名单，导航回落仅覆盖获准的外壳导航。带会话查询串的离线打开若必须支持，应先调整入口设计或取得明确规格变更，不能自行豁免硬约束。补驱动真实 fetch handler 的测试，断言被排除请求根本不调用 `respondWith`；同步修正实现记录与 progress 中“一律不 respondWith”的不实描述。

2. **P1 — `web/sw.js:15`：安装预缓存绕过响应过滤，无法保证 no-store 响应不进入 Cache Storage。**
   - 问题：install 直接 `cache.addAll(SHELL_FILES)`，没有经过 `isCacheableResponse`。运行期 `cache.put` 前的过滤不能保护安装路径；纯函数测试验证的是未被该路径调用的函数。
   - 失败场景：首次安装或版本升级时，某个白名单文件返回 200 且带 `Cache-Control: no-store`，安装仍把它交给 Cache API 写入。当前 Gateway 的静态响应没有该头，因此现有成功冒烟不能证明此禁令成立；生产代理加头时会触发。带 set-cookie 的禁令也没有在预缓存路径落实，不能依赖记录中未经验证的“Cache.put 会抛错”说法作为边界。
   - 建议修复：安装阶段显式拉取白名单资源，逐个检查响应后再写入；任一不合格则安装失败并清理本轮未完成缓存，保留旧版本。补安装事件行为测试，验证 no-store/set-cookie 响应零写入；不要只测试纯函数或正则要求必须调用 addAll。同步修正实现记录、progress 对所有缓存写入均受过滤的表述。

3. **P1 — `web/sw.js:39`、`web/sw.js:55`、`web/sw-policy.js:29`：逐文件后台更新可造成跨版本模块混用，手工 bump 缺少内容守卫。**
   - 问题：导航立即使用网络上的新 HTML，脚本与 CSS 却先返回当前缓存；后台请求又分别覆盖同一缓存的每个文件。即使每次发布都 bump，新 SW 安装完成前旧控制器仍走此路径。`SHELL_CACHE` 只有人工约定，`tests/web-pwa-policy.test.ts:81` 仅检查名字匹配版本格式，无法发现外壳变化而版本不变。
   - 失败场景：已有 v1 缓存，发布的新 app.js 从 ui-model.js 导入新增导出。一次加载后后台 app.js 更新成功、ui-model.js 更新失败；下次离线加载得到新 app.js 与旧 ui-model.js，模块链接报错，整个操作面无法启动。新 HTML 配旧脚本也有类似 DOM/接口不匹配风险；首次安装的清态冒烟没有覆盖升级过程。
   - 建议修复：使用完整、不可逐资源改写的版本外壳快照，保证一次加载中的 HTML 与模块来自同一版本，并明确激活/页面刷新策略。以外壳内容摘要或等价守卫绑定缓存版本；补“部分资源更新失败→再次离线加载”及“忘记 bump”验证。实现记录第 82 行将风险简化为旧页面继续运行内存 JS，未覆盖这里的跨文件混用，应修正。

4. **P2 — `docs/implementation/web-pwa.md:75`、`docs/implementation-progress.json:123`：立即重连的因果结论超过现有证据。**
   - 问题：记录称回网后 800ms 内出现 WS，“该连接只能来自 online 处理器”，依据只是退避间隔至少 1s。已有定时器的剩余时间可以小于 800ms；间隔下限不等于回网时剩余时间下限。
   - 失败场景：计划中的退避定时器恰在恢复联网后 100ms 到期，即使 online 处理器不调用 connect，当前冒烟也可能观察到一次连接。现存 `/tmp/w10-smoke.mjs:154` 到第 157 行只回网、等待并读取计数，没有记录调用来源或定时器剩余时间；结果 JSON 支持“观察到恢复连接”，不能排除上述替代解释。
   - 建议修复：将记录收窄为实际观测；若要证明立即重连，使用受控时钟或记录 online/fireConnect 两个入口的时间与来源，并让禁用 online 重连的负控确定性失败。源码确实存在 online→connect 接线，本条不否认该实现。

## 核验说明

- `server.ts` 仅增加 MIME 与指定静态响应的 no-cache；未发现本次改动放宽 CSP、路径或符号链接防护。`tests/web-injection.test.ts` 无 diff。
- manifest 根路径、图标、亮暗 meta、安装按钮与注册接线已具备。现存 `/tmp/w10-smoke-result.json` 支持 manifest 解析、SW 控制、14 条预缓存、离线外壳和两张待发卡的记录；本次未重跑 CDP。真机安装仍按 external_blocked 处理。
- 新测试有可失败的实际断言，未发现按构造恒真的断言；但纯函数与正则测试没有覆盖上述安装/导航/升级执行路径，绿色结果不能证明这些边界成立。实现者记录了四项负面验证，本次遵守只读约束未复做。
- 本次实跑：`npm run typecheck` 退出 0；`npm test` 退出 0，972 pass、0 fail、0 skip、0 cancelled，耗时 133.13s。本包 12 项全部通过，无需单跑重试。以上 P1 为绿色测试未覆盖的边界缺陷，不是测试失败归因。
