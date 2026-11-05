# W10：web-pwa（可安装 + 离线外壳）

日期：2026-11-05。范围：`web/`（新增 manifest.webmanifest / sw.js / sw-policy.js(.d.ts) / icon.svg / icon-192.png / icon-512.png；修改 index.html / app.js / labels.js / ui-model.js(.d.ts)）、`src/gateway/server.ts`（最小改动）、新增 `tests/web-pwa-*.test.ts`（12 项）。CSP 零改动，不新增路由，零构建、零新依赖。

## 改动

### 1. web/manifest.webmanifest + index.html PWA meta
- manifest：`name`/`short_name`（Perimeter Agent / Perimeter）、`start_url` 与 `scope` 均为 `"/"`（铁律：manifest 是公开静态文件，带 session/token 即凭据外泄，守卫钉死）、`display: standalone`、`theme_color`/`background_color` 与暗色主题 `--bg` 同值（#0f1419）、icons 192/512 各一份 `any` + `maskable`（同源 PNG）。
- index.html：`link rel=manifest`、`theme-color` 两套 media（dark #0f1419 / light #f6f8fa，与 app.css 变量同值）、`apple-touch-icon`（icon-192.png）、`apple-mobile-web-app-capable` / `mobile-web-app-capable` / `apple-mobile-web-app-status-bar-style: black-translucent` / `apple-mobile-web-app-title`、SVG favicon（icon.svg）。
- 状态栏新增「安装」按钮 `#install`（默认 hidden，文案风格同 #notify 硬编码于 HTML）。

### 2. 图标（自制，零外部资源）
- `web/icon.svg`：手工绘制——满版深色底 + accent 描边盾形 + 钥匙孔；主体全部落在 maskable 安全圆内（满版背景在圆形裁切下不缺角）。
- `web/icon-512.png` / `web/icon-192.png`：由该 SVG 经无头 Chrome（CDP `Emulation.setDeviceMetricsOverride` 512/192 + `Page.captureScreenshot`）渲染转出，非手工 substitute；sips 实测 512x512 / 192x192。转出脚本 /tmp/w10-icon.mjs（不入库），产物入库。

### 3. 缓存策略纯函数 web/sw-policy.js（+ .d.ts）
- `SHELL_FILES`：同源静态外壳固定白名单 14 项（/、index.html、app.js、app.css、labels.js、ui-model.js、view-model.js、rich.js、pending-queue.js、sw-policy.js、manifest.webmanifest、icon.svg、icon-192.png、icon-512.png）；sw.js 自己由浏览器更新协议拉取，不在名单内。
- `SHELL_CACHE = "perimeter-shell-v1"`：版本常量，bump 后 activate 清旧缓存。
- `isCacheableRequest(req, origin)`：仅同源 + GET + 无 Upgrade（WebSocket 握手）+ 无查询串 + 白名单路径，且显式排除 `/auth/*`、`/livez`、`/readyz`（即使有人把它们塞进白名单也先红）。
- `isCacheableResponse(res)`：仅 200 且无 `set-cookie` 且 `cache-control` 不含 `no-store`（r2 修正：「Cache.put 对 set-cookie 会抛 TypeError」不实，已撤回；set-cookie 对浏览器真实网络响应不可见，见修复轮 r2）。`no-cache`（sw.js/manifest 的响应头）不算 no-store，外壳预缓存不受影响。
- `isShellFallbackAllowed(url, origin)`：导航回落外壳的白名单外排除——`/auth/*`、`/livez`、`/readyz` 的导航绝不拦截；带查询串的导航（`/?session=…`）允许回落，但回落的永远是固定 `/index.html`，不按请求 URL 键写缓存。（r1 修正：该函数已被更精确的 `routeFetch` 取代——回落只限 pathname `/`、`/index.html` 且查询串为空或仅含单个合法 session 参数，见修复轮 r1）
- 模块无 DOM、无 Cache API 依赖，node --test 直接单测；凭据（bearer/token/csrf/cookie）只在文件注释里出现（说明禁令），代码经剥注释扫描零命中。

### 4. web/sw.js（ES module service worker）
- **ES module SW 择简**（简报允许 importScripts 或 ES module 二选一）：`import` sw-policy 纯函数，与仓库零构建 ESM 风格一致；注册必须带 `{ type: "module" }`（Chrome 91+ / Firefox 99+ / Safari 15+，现代浏览器均支持，首次冒烟曾因漏带而 evaluation failed，已修）。
- install：`cache.addAll(SHELL_FILES)` 预缓存（addAll 原子，任一失败整个安装失败，下次导航重试，不会出现半个外壳）+ `skipWaiting()`。（r1 修正：codex round-1 P1 指出 addAll 绕过响应过滤——install 已改为逐个 fetch（no-store）+ 逐响应过 `isCacheableResponse` + 任一不合格删本轮缓存，见修复轮 r1；本段是 r0 历史描述，不再成立）
- activate：遍历 `caches.keys()`，非当前 `SHELL_CACHE` 全部 `caches.delete`（新版本清旧缓存）+ `clients.claim()`。
- fetch：非白名单/跨源/非 GET/Upgrade/查询串/API → **不 respondWith 不缓存不触碰响应**（默认浏览器路径）；导航（经 isShellFallbackAllowed）网络优先，失败回落固定 `/index.html`，成功且白名单内才 `cache.put`；白名单静态资源 stale-while-revalidate——命中缓存立即返回、后台更新（`event.waitUntil` 保住更新不被提前回收）、无缓存时等网络，写缓存前一律过 `isCacheableResponse`。`respondWith` 全文件恰 2 处（守卫钉死）。（r1 修正：codex round-1 P1 指出导航分支先于白名单早退、SWR 可造成跨版本模块混用——fetch 已改为 `routeFetch` 三分类在一切 respondWith 之前早退 + 外壳导航/资源一律整版快照 cache-first、零回写零后台更新，见修复轮 r1；本段是 r0 历史描述，不再成立）
- 凭据：SW 与策略模块代码不读取任何凭据；外壳本身不含会话数据；回落文件是公开 index.html。

### 5. 离线外壳（app.js / ui-model.js / labels.js）
- `connectionStatus(connected, attempts, text, online = true)`：connected 优先；断开且 `navigator.onLine === false` → `labels.offline`（「离线」，文案进 labels.js）；其余保持既有「重连中 第N次 / 已断开」。
- `online` 事件：置 `online = true` 渲染；未连接且无握手中的 WS 时，`clearTimeout` 取消计划中的退避定时器并复用既有 `connect()` 立即重连——`reconnectAttempts` 不动，退避语义不重置。退避定时器句柄化（`reconnectTimer` + `fireConnect` 自清），正常触发路径行为不变。`offline` 事件：置 `online = false` 渲染。
- 断网且 WS 断开时 W9 待发队列照常工作（`shouldQueue` 门不涉网络状态，灰卡/取消/容量上限不变；冒烟实测离线提交 2 条出 2 张灰卡）。

### 6. 安装提示（app.js）
- `beforeinstallprompt`：`preventDefault()` 后，若 `matchMedia("(display-mode: standalone)")` 已安装则不显示；否则存 `deferredInstall` 并显示 `#install`。
- `#install.onclick`（用户手势）：`deferredInstall.prompt()`（失败静默）→ 清引用并隐藏。`appinstalled`：清引用并隐藏。不支持的环境按钮恒 hidden（beforeinstallprompt 不触发）。
- SW 注册：`navigator.serviceWorker?.register("/sw.js", { type: "module" }).catch(() => {})`——失败静默，无 SW 只影响离线与安装。仅 https 或 localhost 生效属浏览器 secure context 行为，如实记录。

### 7. server.ts 最小改动
- MIME 表加 `.webmanifest → application/manifest+json`、`.png → image/png`（PNG 图标）。
- `#serveStatic` 响应头对 `basename(file) === "sw.js"` 或 `.webmanifest` 追加 `cache-control: no-cache`（HTTP 缓存不得钉住旧版本，否则 SW 更新与 manifest 变更可能长期不可达）；其余静态资源不带 cache-control（既有响应头逐字节不变，测试钉住）。不新增路由，`#serveStatic` 路径/符号链接防护零改动。
- CSP 零改动：`worker-src`/`manifest-src` 回落 `default-src 'self'`（CSP3 回落链 worker-src→child-src→script-src→default-src），浏览器接受 module SW 与 manifest，无需显式写出。

## 测试

- `tests/web-pwa-policy.test.ts`（6）：白名单 14 项逐一可缓存；/auth/session、/auth/csrf、/livez、/readyz、API 路径、`?session=`、POST/DELETE、Upgrade、跨源、白名单外路径一律不可缓存；200/no-cache/public 可缓存，no-store、set-cookie、304/404/500 不可缓存；导航回落 `/auth/*`、`/livez`、`/readyz` 排除而 `/?session=` 允许；SHELL_CACHE 版本常量与白名单形状（绝对路径、无查询串、无凭据段、无鉴权路径、无重复）；manifest 行为级解析（start_url==="/"'、scope、standalone、图标 192/512 + any/maskable、全文件无凭据字样）。
- `tests/web-pwa-server.test.ts`（2，仿 web-injection 起真实 Gateway）：/manifest.webmanifest 与 /sw.js 的 content-type、`cache-control: no-cache`、CSP 含 default-src 'self' 且无 unsafe-*、nosniff；icon-512.png → image/png、icon.svg → image/svg+xml；app.js/index.html/app.css 不带 cache-control（其余静态头不变）。
- `tests/web-pwa-wiring.test.ts`（4，源码级守卫）：sw.js/sw-policy.js 剥注释后无凭据标识符（"set-cookie" 字面量是保护判定，剔除后扫描且钉住其存在）；sw.js 必须 import sw-policy、预缓存白名单、activate 清旧缓存、白名单外直接放行、导航回落经排除名单、回落固定 /index.html、respondWith 恰 2 处；app.js 的 SW 注册（type module + 失败静默）、connectionStatus 带 online、offline/online 接线、online 取消退避定时器复用 connect()、beforeinstallprompt 手势 prompt() + standalone 守卫 + appinstalled；labels.offline 与 index.html 全部 meta/manifest/图标。
- 断言全部可失败：请求/响应判定表驱动（每行独立失败路径）、源码正则钉实际语句、负面验证见下。

## 负面验证（手工改坏实际路径 → 红 → 手工恢复；未用 git checkout/restore）

1. **白名单放行 /auth/\\***：`web/sw-policy.js` 的 `SHELL_FILES` 临时插入 `"/auth/session"` → `web-pwa-policy.test.ts`「缓存名带版本常量；白名单形状合法」1 fail（`/auth/*` 形状守卫拦下）→ 恢复后 6/6 绿。注：`isCacheableRequest` 内的显式 `/auth/` 排除使请求判定仍返回 false（纵深防御），形状守卫首先变红。
2. **manifest start_url 带会话**：`start_url: "/?session=abc"` → 「manifest 行为级」1 fail（start_url !== "/"，断言信息即凭据外泄理由）→ 恢复后 6/6 绿。
3. **server.ts 去掉 sw.js 的 no-cache**：cache-control 条件临时只留 `.webmanifest` → `web-pwa-server.test.ts` 1 fail（「/sw.js 必须 no-cache，否则 HTTP 缓存钉住旧版本」）→ 恢复后 2/2 绿。
4. **app.js 去掉 SW 注册**：注册语句临时替换为注释 → `web-pwa-wiring.test.ts` 1 fail（首次用旧语句验证，改 `{ type: "module" }` 后按新语句重做：1 fail「SW 注册必须带 type module 且失败静默」）→ 恢复后 4/4 绿。

## 测试命令与结果

- `npm run typecheck`：退出 0。
- `npm test`：**972/972 pass，0 fail，0 skip**（W9 基线 960 + 本包净增 12），duration 约 133s，无抖动项。
- 相关既有守卫全绿：web-injection（CSP/内联脚本/URL sink/innerHTML 扫描覆盖新增 sw.js/sw-policy.js）、web-h5、web-rich、csrf-token、enterprise-s1 的 app.js 防回归。

## CDP 冒烟（无头 Chrome，demo 单实例清态重启）

脚本 /tmp/w10-smoke.mjs（不入库），390x844 设备模拟，owner hash 登录：

- **manifest**：`Page.getAppManifest` errors 空，url=…/manifest.webmanifest，解析 start_url="/"、display standalone、icons 4。
- **SW**：scope "/"、active、controlling（clients.claim 后首访即被接管）；`caches.keys()` 恰 `perimeter-shell-v1`，预缓存 14 条（= SHELL_FILES 全量）。
- **页面**：manifest link / 双 theme-color / apple-touch-icon / iOS meta 全在；**安装按钮可见**——headless Chrome 满足可安装性判定真实触发了 beforeinstallprompt，接线端到端工作；`navigator.onLine === true`。
- **离线队列**（`Network.emulateNetworkConditions offline` + `kill -9` demo 网关，WS 真实 onclose 且 onLine=false）：状态栏「离线」，断线提交两条出 2 张灰卡 + 提示行（W9 队列在外壳内照常工作）。
- **离线 reload**（网关已 kill -9 + offline 模拟，导航网络优先必失败）：外壳照常打开且状态栏「离线」，composer/三 Tab 齐全、无横向溢出；URL 带 `?session=…`（查询串导航回落固定外壳、不写缓存）。外壳只能来自 SW 缓存——网关已死，网络路径不存在。
- **恢复**：重启网关 → `offline: false` → online 事件 800ms 内 `__wsCount` 增量 1 → 状态栏回「已连接」；在线提交不再入队（同步门放行直发，灰卡 0）。（r1 修正：「该连接只能是 online 处理器触发」的因果表述撤回——退避间隔下限不等于回网时剩余时间下限，恰在恢复后到期的退避定时器是未排除的替代解释；本冒烟仅支持「观察到恢复联网后出现一次 WS 连接」，online → 清退避定时器 → `connect()` 的接线由 tests/web-pwa-wiring.test.ts 源码级钉住，立即性未做受控时钟证明）
- 截图：/tmp/w10-mobile.png（390x844 正常态，含「安装」按钮）、/tmp/w10-offline-mobile.png（离线 reload 外壳，「离线」状态栏）、/tmp/w10-offline-queue-mobile.png（离线 + 2 张待发灰卡）。数据 /tmp/w10-smoke-result.json。

## 未解决风险 / 边界

1. **真机安装与 iOS「添加到主屏幕」未实测**（external_blocked）：无真实设备。headless 已实证 beforeinstallprompt 触发与按钮接线，但桌面/Android 安装流程、iOS 主屏图标与 standalone 启动画面（iOS 用 apple-touch-icon，无 manifest icon）需真机复核。SW 注册仅 https 或 localhost 生效亦属浏览器行为，生产部署必须 TLS。
2. module SW 兼容性：Chrome 91+ / Edge 91+ / Firefox 99+ / Safari 15+；更老浏览器 `register` 失败走静默路径（在线功能不受影响，仅无离线/安装）。
3. （r2 已移除 skipWaiting/clients.claim，本条为 r0 历史描述）`skipWaiting + clients.claim` 立即接管：新版本激活时旧页面继续跑内存中的旧 JS，直到下一次 reload 才用新外壳；未做「新版本可用，点击刷新」提示（KISS，避免过度工程化）。（r1 修正：r0「跨版本风险低」的说法不成立——r0 的逐文件后台更新可致同一次加载 HTML 与模块跨版本混用（codex round-1 P1），已改整版原子快照消除；「未做提示」维持 KISS 取舍，旧页面在新 SW 激活后仍跑内存旧 JS 属预期，下次导航即得新版）
4. 离线外壳内的消息流/审计为空（快照需要 WS）：外壳只保证「打得开、能提交、可取消」；断线期间的完整交互面（审批托盘、历史）仍需连接，与 W9 语义一致。
5. 预缓存 addAll 失败（如某白名单文件 404）会阻塞 SW 激活：离线外壳缺失但在线功能不受影响；白名单由守卫钉死，文件增删需同步维护（「改了 X 要记得改 Y」：增删 web/ 静态文件 → bump SHELL_CACHE 版本并同步 SHELL_FILES）。

## 修复轮 r1（2026-11-05，闭合 codex-web-pwa-round-1）

范围：`web/sw.js`、`web/sw-policy.js(.d.ts)`（新增 `web/sw.d.ts`）、三个 `tests/web-pwa-*.test.ts`（policy 重写为 routeFetch 三分类 + 版本摘要绑定，新增行为级 web-pwa-sw.test.ts 13 项，wiring 结构断言随新架构更新）。app.js / server.ts / manifest / 图标 / CSP 零改动。

**协调者规格澄清（r1 导航回落白名单，据此实现）**：导航回落外壳只允许同源、GET、无 Upgrade、pathname 为 `/` 或 `/index.html`、查询串为空或仅含单个 session 参数且值匹配 `^[A-Za-z0-9_-]{1,64}$`（与 server.ts `SESSION_ID` 同形，server.ts:160；会话 id 不是凭据——回落永远返回固定外壳文件且不写缓存，参数只随请求走网络）；其余一切（任何其他查询参数、`/api/*`、`/auth/*`、探针、POST 导航、跨源）在所有 `respondWith` 之前早退、根本不调用 respondWith。r0「带查询串的导航允许回落」的旧断言按此收窄。

### 1. P1 导航绕过白名单 → routeFetch 三分类
- `sw-policy.js` 新纯函数 `routeFetch(req, origin) -> "shell-nav" | "shell-asset" | "passthrough"`：同源→GET→无 Upgrade→显式排除 `/livez`、`/readyz`、`/auth/*`（纵深：即使有人塞进白名单也先 passthrough）→ 导航限 `/`、`/index.html` 且查询串经 `shellNavSearch`（空，或恰好一个参数、名为 session、值同 SESSION_ID 形；重复 session/其他参数/大小写不符一律 false）→ `shell-nav`；非导航无查询串且在 SHELL_FILES → `shell-asset`；其余 `passthrough`。
- `sw.js` fetch 处理器只按其结果分发：`passthrough` 直接 return（在任何 respondWith 之前）；`shell-nav` 与 `shell-asset` 各一个 respondWith（全文件恰 2 处不变）。删除 `isCacheableRequest` / `isShellFallbackAllowed`（无死代码）。
- 测试：新增 `tests/web-pwa-sw.test.ts` 驱动真实 fetch handler（假 self/caches/fetch，记录 respondWith 调用次数）——14 类 passthrough 请求（API、auth、探针、`?foo=1`、非法/重复/超长 session、POST 导航、Upgrade、跨源、白名单外、非导航查询串）断言 respondWith 零调用且零网络行为；policy 测试重写为三分类表驱动。

### 2. P1 安装预缓存绕过响应过滤 → 逐文件过滤 + 失败删本轮缓存
- install 不再用 `addAll`：逐个 fetch 白名单（`cache: "no-store"` 绕 HTTP 缓存取最新），每个响应过 `isCacheableResponse`（no-store / set-cookie / 非 200 拒绝）后才 `cache.put`；任一不合格/失败 → `caches.delete(SHELL_CACHE)` 删除本轮新缓存并让 install 失败（旧版本缓存名字不同故完整保留；同名重装失败时旧缓存本就完整，`existed` 守卫下也不删）。
- 测试（行为级）：假 fetch 返回 no-store / set-cookie / 404 各一例且不合格文件在名单中段（前面已有 4 个写入）→ install reject 且本轮缓存零残留、预置旧版本缓存 14 条完整保留；全部合格 → 恰写入 SHELL_FILES 全集 + skipWaiting；同名重装失败 → 预存在缓存原样保留。

### 3. P1 跨版本模块混用 → 整版原子快照 + 内容摘要版本绑定
- 删除逐文件 stale-while-revalidate 与导航网络优先写缓存：外壳导航与白名单资源一律从当前版本缓存 cache-first（导航永远回落固定 `/index.html`，不按请求 URL 键）；缓存缺失走网络（`cache: "no-store"`，不碰 HTTP 缓存防陈旧混版）且**不回写**——`cache.put` 全文件只存在于 install（wiring 守卫钉死恰 1 处，fetch 处理器无 `waitUntil`）。更新只经新 SW 版本整体安装（sw.js 响应 no-cache 保证每次导航检查更新）→ activate 删旧缓存。（r2 修正：「同一次加载 HTML 与模块必属同一版本」在 r1 的 skipWaiting+claim 下不成立——新版本可在加载途中接管；r2 改默认 waiting 生命周期后才成立，据实表述见修复轮 r2）
- **版本绑定**：`SHELL_CACHE = "perimeter-shell-<sha256 前 12 位>"`，版本串 = 除持有该常量的文件（sw.js 本体）外全部 SHELL_FILES 文件内容的 sha256 前 12 位（`/` 与 `/index.html` 同文件去重）；`tests/web-pwa-policy.test.ts` 计算摘要比对，改外壳文件忘记 bump 即红。
- **版本常量放 sw.js 本体的依据**：SW 更新检查对主脚本逐字节比对（浏览器 update 算法对经典与模块 SW 均先拉取并比对主脚本；模块 SW 的 import 模块再验证行为各浏览器实现有差异且历史上曾有不检测的缺陷）。版本串在 sw.js 内 ⇒ 任何外壳变更的 bump 必改主脚本字节 ⇒ 更新检查必发现新版本，不依赖 import 模块的更新检查行为。
- 已知行为（记录在案）：在线导航拿到的是**已安装版本**的外壳，新 HTML 随新 SW 安装激活后的下一次导航到达——整版快照以「更新晚一次导航」换「同版本一致性」。activate 后已打开页面不强刷；controllerchange「新版本已就绪」轻提示仍不做（KISS：旧页面跑内存旧 JS 属预期，下次导航即得新版）。
- 测试（行为级）：cache-first 命中返回缓存体且零网络零回写（缓存条目不被网络响应覆盖——恢复 SWR 即红）；缺失走网络不回写；缺失且网络失败 → `Response.error()`（绝不失败到旧版本缓存）；**整版升级**用例——以旧版本串复刻「旧 SW 控制器」模块（常量替换 + import 改绝对路径，临时文件不入库），新版本 install 中途失败（labels.js 500）→ 失败的新版本缓存不存在、旧缓存 14 文件完整保留、旧控制器 fetch handler 对全部外壳资源仍整版返回旧缓存体（导航 `?session=` 回落固定旧外壳）。

### 4. P2 立即重连证据过满 → 记录收窄
- 撤回「800ms 内重连只能是 online 处理器触发」的因果表述（依据只是退避间隔下限 1s，不排除恰在恢复后到期的退避定时器——间隔下限 ≠ 回网时剩余时间下限）。CDP 冒烟结论收窄为「观察到恢复联网后出现一次 WS 连接」；online → 清退避定时器 → `connect()` 的接线由 tests/web-pwa-wiring.test.ts 源码级断言钉住；未做受控时钟/入口来源记录的确定性证明（如实记录，不补过度工程化的产线探针）。

### 测试与负面验证
- `npm run typecheck` 退出 0；`npm test` **986/986 pass，0 fail，0 skip，0 cancelled**（r0 基线 972 + 净增 14：policy 6→7、新增行为级 13），132.5s。负面验证四项均手工改坏实际路径实证变红后逐字节恢复（备份比对 cmp，未用 git checkout/restore）：
  1. `shellNavSearch` 恒真（放行 `?foo=1` 导航）→ policy「外壳导航/passthrough」2 fail → 恢复 7/7 绿。
  2. install 去掉 `isCacheableResponse` 过滤 → 行为级 no-store/set-cookie/404 三例 + wiring 结构 5 fail → 恢复 13/13 绿。
  3. 恢复逐文件后台更新（SWR：网络回写 + waitUntil）→ 行为级 cache-first「零网络/条目未被覆盖」+ wiring「cache.put 恰 1 处/无后台任务」3 fail → 恢复 17/17 绿。
  4. 改 labels.js 加注释不 bump 版本串 → policy 版本摘要绑定 1 fail → 恢复 7/7 绿。

### CDP 冒烟复跑（headless Chrome 390x844，demo 清态单实例，脚本 /tmp/w10r1-smoke.mjs，数据 /tmp/w10r1-smoke-result.json；结束 try/finally 逐字节恢复被改仓库文件，cmp 验证）
- **首次安装**：缓存恰 `perimeter-shell-9e594cf4cb78`（= 当时 SHELL_FILES 摘要）预缓存 14 条、SW controlling；`Page.getAppManifest` errors 空、start_url `/`。截图 /tmp/w10-mobile.png。
- **离线 reload（/?session=）**：网关 `kill -9` + offline 模拟 → 导航 `/?session=sess-r1smoke01` → 外壳照常打开（conn-label「离线」、composer/三 Tab 齐全、无横向溢出），只能来自 SW 缓存（网关已死）；URL 查询串仅含合法 session 参数。截图 /tmp/w10-offline-mobile.png。
- **升级**：改 labels.js（追加标记注释）→ 重算摘要 bump 版本串（9e594cf4cb78 → db420a92b95a）→ 在线加载 → 新 SW 安装激活后缓存恰 `[perimeter-shell-db420a92b95a]`（旧缓存已删）、缓存内 labels.js 含标记、预缓存 14 条 → 网关 kill -9 + offline 再次导航 `/?session=` → 外壳照常打开且页面内 `fetch("/labels.js")` 返回**含标记的新版本**（经 SW cache-first，网关已死）——升级后离线得到新版本整版。截图 /tmp/w10r1-upgrade-offline-mobile.png。

### 未解决风险 / 边界（增量）
1. 在线导航返回已安装版本（非网络最新 HTML）：新版本要经「SW 安装激活 → 下一次导航」两步才可见；单用户私有部署语义下可接受，已在上文记录为已知行为。
2. 立即重连「立即性」未做受控时钟证明（见上文 §4）；如需可后续在 app.js 引入入口来源标记 + 负控，r1 判定为过度工程化不做。
3. 真机（iOS Safari / Android Chrome）安装与添加主屏仍 external_blocked（同 r0）。

## 修复轮 r2（2026-11-05，闭合 codex-web-pwa-round-2）

范围：`web/sw.js`、`web/sw-policy.js(.d.ts)`、`tests/web-pwa-{sw,policy,wiring}.test.ts`、README。server.ts / app.js / labels.js / manifest / CSP 零改动。外壳文件变更后按摘要重算版本串：`9e594cf4cb78 → 7bb3c60b6892`（sw-policy.js 内容变化）。

### 1. P1 成功升级可在同一次加载中换控制器 → 回默认 waiting 生命周期
- 去掉 install 中的 `skipWaiting()` 与 activate 中的 `clients.claim()`。v2 装完只进 waiting；受旧控制器控制的页面**全部关闭**后才激活，activate 才删旧缓存——此时已无页面可读旧缓存。等待期旧控制器继续整版服务 v1 缓存，页面从加载起控制器固定，HTML 与模块同版本（该表述至此才成立；r1 的「同一次加载必同版本」在 skipWaiting+claim 下不成立，已就地标注并在 progress 中修正）。
- **如实记录的行为变化**：① 首次安装不 claim → 首个页面**不受控**（请求不经 SW，全走网络），下次导航才受控；冒烟实测 `controllerAtLoad=false`、第二次导航 `controller=true`。② 新版本需关闭**全部**标签/窗口后才生效；单纯刷新不激活（冒烟实测刷新后仍 waiting）。常驻不关的 standalone PWA 窗口会一直停留旧版本。
- 「新版本已就绪，关闭所有标签后生效」轻提示**未做**（KISS，可选项）；已知取舍，记录在案。
- 外壳导航/资源缓存缺失走网络的分支，现仅在缓存被浏览器逐出等异常时出现（正常时序下受控页面的本版本缓存必在）；注释已改。
- 测试：新增行为级「整版升级交错」——复刻旧控制器（旧版本串模块）；v1 缓存含 `app.js: import { translate } from "/ui-model.js"`，v2 的 `ui-model.js` 删掉 `translate` 导出（不兼容数据，断言数据有效性）。v2 install 成功后断言：`skips===0`（未 skipWaiting）、v1 缓存 14 条完整且 `app.js` 未被覆盖（未 activate/未删缓存）、旧控制器后续导航返回 v1 HTML、`/app.js` 返回 v1、`/ui-model.js` 返回 v1（而非 v2 的不兼容版）、服务过程不触碰旧缓存。activate 测试改为断言 `claims===0`；wiring 守卫钉死 sw.js 代码不得出现 `skipWaiting|clients.claim`。

### 2. P1 Set-Cookie 在浏览器 SW 中不可见 → 请求侧凭据边界
- 预缓存与缓存缺失的网络 fetch（install、shell-nav、shell-asset 三处）一律 `{ cache: "no-store", credentials: "omit", redirect: "error" }`；`isCacheableResponse` 追加拒绝 `res.redirected === true` 与 `res.type !== "basic"`。无凭据请求 Gateway 不会签发会话 Cookie，也拿不到个性化页/登录跳转页（Gateway 的 `/` 直接映射 index.html，无重定向，server.ts:2396，故 `redirect: "error"` 不影响正常安装）。
- `headers.has("set-cookie")` 保留**仅作纵深**：浏览器把 `Set-Cookie` 列为禁止暴露的响应头，basic 响应上该判定对真实网络响应恒 false，只能拦合成/手工构造的 Response，**不是安全保证**。删除「Cache.put 遇 Set-Cookie 必抛」的不实说法（源码注释、policy 注释、本记录 r0 段、progress 均已改）。
- **部署约束（残余风险）**：前置反向代理**不得对 web 静态路径注入 Set-Cookie**——对无凭据静态请求注入 Cookie 的 200 响应在浏览器 SW 里不可见，仍会被缓存体。Gateway 自身静态响应无 Set-Cookie。已写入 README。
- 测试：install / 缓存缺失导航 / 缓存缺失资源的 fetch options 断言 `credentials: "omit"` 与 `redirect: "error"`（deepEqual 整个选项对象）；install 遇 `redirected`、`opaque`（非 basic）响应 → reject + 本轮缓存零残留 + 旧缓存完整；policy 表驱动补 redirected/opaque/opaqueredirect/cors。合格响应用 `basic()` 工厂（Node 构造的 Response 其 `type` 为 `default`，需 defineProperty 为 basic）。

### 3. P1 no-store 大小写
- `Cache-Control` 按逗号拆分、取 `=` 前部分、trim、小写后精确匹配 `no-store`：`No-Store`、`private, NO-STORE`、`no-store="x"` 均拒；`no-cache`、`no-storage` 仍可缓存（精确匹配，不是子串）。
- 测试：policy 纯函数表驱动补上述全部变体；install 行为测试补 `No-Store` 变体（reject + 零残留 + 旧缓存保留）。（r3 修正：该 install 用例当时用 Node `new Response()` 夹具、type 为 `"default"`，被非 basic 检查提前拒绝——目标检查失效也绿，属假绿；r3 起四个 install 用例改 `basic()` 工厂、拒绝原因逐项隔离，见「修复轮 r3」）

### 负面验证（手工改坏实际路径 → 红 → 恢复，备份 cmp 逐字节核对；未用 git checkout/restore）
1. install 末尾恢复 `await self.skipWaiting()` → `web-pwa-sw.test.ts` 2 fail（install 的 `skips===0`、整版升级交错）→ 恢复后绿。
2. install 预缓存 fetch 去掉 `credentials`/`redirect`（改回 `{ cache: "no-store" }`）→ install 的 options 断言 1 fail → 恢复后绿。
3. `isCacheableResponse` 的 no-store 改回大小写敏感子串 `includes("no-store")` → policy「不可缓存响应」红 + 版本摘要绑定红（改了 sw-policy.js 未 bump，守卫按预期同时触发）共 2 fail → 恢复后 policy 7/7。
   - 过程缺陷如实记录：第一次变异用 perl 多行替换未匹配，测试 0 fail（当时源码未被改动，不是守卫失效）；改 python 精确替换后确认「mutated」才得到上述红色结果。

### 测试命令与结果
- `npm run typecheck`：退出 0（过程中修了两次测试里 `handlers.*[0]` possibly undefined 的类型错误）。
- `npm test`：**990 pass、0 fail、0 skip、0 cancelled**（r1 基线 986 + 净增 4：install 变体 No-Store/redirected/opaque 3 项 + 整版升级交错 1 项），duration 约 132s。本包 28 项（policy 7 / sw 17 / wiring 4）。
- 本包单跑：`node --test tests/web-pwa-policy.test.ts tests/web-pwa-sw.test.ts tests/web-pwa-wiring.test.ts` 28/28。

### CDP 冒烟复跑（headless Chrome 390x844，demo 清态单实例；脚本 /tmp/w10r2-smoke.mjs，数据 /tmp/w10r2-smoke-result.json，日志 /tmp/w10r2-smoke.log；finally 逐字节恢复被改仓库文件，cmp 验证 CLEAN）
- **首次安装**：首页 `controller=false`（不受控，如实）；SW active、缓存恰 `perimeter-shell-7bb3c60b6892`、预缓存 14 条；第二次导航 `controller=true`。
- **预缓存请求未携带 Cookie**：先 `Network.setCookie` 种 probe cookie，浏览器级 `Target.setAutoAttach`（filter 仅 service_worker，waitForDebuggerOnStart）抓 SW target 的 `requestWillBeSent`/`requestWillBeSentExtraInfo`：SW 侧同源请求 15 条（14 预缓存 + 另 1 条，推测为 SW 主脚本自身，未逐条核对），**0 条带 Cookie**，0 条缺 ExtraInfo；正向对照：页面自身 `fetch("/livez")`（passthrough）的 ExtraInfo **带** probe cookie（`pageControlHasCookie=true`），证明探针有效。
- **离线 `/?session=`**：网关 kill -9 + offline → 导航 `/?session=sess-r2smoke01` → 外壳打开（「离线」、composer、三 Tab、无横向溢出、controlled=true）。截图 /tmp/w10r2-offline-mobile.png。
- **升级（waiting 生命周期）**：改 labels.js 追加标记并 bump（`7bb3c60b6892 → ddd32f642473`）→ 在线导航触发更新 → `waiting=true`、缓存同时含新旧两个名字、旧控制器仍在、页面取到的 `/labels.js` **不含**新标记（仍 v1）→ 再刷新一次仍 waiting（刷新不激活）→ 关闭全部页面、等 4s、新开页面 → 缓存只剩新名字、`waiting=false` → 网关 kill -9 + offline 导航 `/?session=sess-r2smoke02` → 外壳可用且页内 `fetch("/labels.js")` 含新标记（离线得新版）。截图 /tmp/w10r2-upgrade-offline-mobile.png、/tmp/w10r2-first.png。
- 冒烟脚本首轮两次失败（`Network.setCookie` 误发到浏览器级；`waitForDebuggerOnStart` 无 filter 暂停了所有新页面）均为脚本缺陷，已修，不涉及产品代码。

### 未解决风险 / 边界（增量）
1. 反代对无凭据静态请求注入 Set-Cookie 的 200 响应在浏览器 SW 里不可见，会被缓存体（部署约束：反代不得对 web 静态路径注入 Set-Cookie）；未造反代做真实浏览器负向验证（简报明确不必）。
2. waiting 生命周期下，不关闭全部标签就不升级；无「新版本已就绪」提示（KISS 未做）。首次安装首页不受控，该页内的请求不经 SW。
3. 缓存缺失分支的 `fetch(req, { redirect: "error", credentials: "omit" })` 在真实浏览器中只有行为级假 fetch 测试，冒烟未触发（需缓存被逐出的异常场景）。
4. 激活时机的浏览器行为（关闭全部页面后约 4s 内激活）为一次冒烟观测，未做多浏览器/多次统计；真机安装仍 external_blocked。

## 修复轮 r3（2026-11-05，闭合 codex-web-pwa-round-3）

只改测试与文档；生产代码（web/sw.js、web/sw-policy.js、server.ts）零改动（变异验证前后 `cmp` 与备份逐字节一致）。

### P1 install 用例假绿 → basic() 夹具 + 拒绝原因逐项隔离
- 问题（reviewer 由执行路径分析指出）：r2 后 `isCacheableResponse` 已拒绝非 basic 响应，而 no-store、No-Store、set-cookie、404 四个 install 用例仍用 Node `new Response()` 构造（type 为 `"default"`）——用例同时违反目标条件与 basic 条件，即使目标检查失效 install 仍被非 basic 检查拒绝，`assert.rejects` 与缓存清理断言继续通过（假绿）。「整版升级 install 中途失败」用例的正常资源同为 default 夹具：首个文件 `/` 即被拒，根本到不了声称失败的 `/labels.js`，没有产生「先写入再失败」过程。
- 修复（tests/web-pwa-sw.test.ts）：①四个用例改用既有 `basic()` 工厂构造（basic 形状=真实同源无凭据网络响应的形状），各自只保留目标条件不同（404 仅 `status: 404`，工厂加 status 选项）；②升级用例正常资源改 `basic("ok")`、失败资源改 `basic("boom", { status: 500 })`（basic 形状，失败原因只有状态，失败仍在第 5 个文件 /labels.js）。
- 新增断言（升级用例）：`calls.fetch` 恰为 `/、/index.html、/app.js、/app.css、/labels.js`（确实请求到 /labels.js）；`calls.put` 恰为前 4 个条目的绝对 URL（失败前已写入预期条目）；失败后本轮缓存不存在；旧缓存 14 条完整保留（原有断言）。

### 负面验证（手工改坏实际路径 → 红 → 手工编辑恢复；备份 cmp 逐字节核对；未用 git checkout/restore/stash）
对 `web/sw-policy.js` 的 `isCacheableResponse` 逐项变异，单跑 `timeout 300 node --test --test-timeout=60000 tests/web-pwa-sw.test.ts`（17 项）：
1. no-store 判断去掉 `toLowerCase()`（大小写敏感）→ 恰 1 fail：install「No-Store（大小写变体）」→ 手工恢复。
2. 删除 `headers.has("set-cookie")` 检查 → 恰 1 fail：install「set-cookie」→ 手工恢复。
3. 删除 `res.status !== 200` 检查 → 2 fail：install「404」+「整版升级 install 中途失败」（后者因 /labels.js 的 basic 500 变为可缓存而安装成功，同属删除状态检查的预期后果）→ 手工恢复。
三次恢复后 `cmp` 与备份逐字节一致，单跑复绿 17/17。

### install 覆盖描述核对（codex 指出 web-pwa.md:147 / progress:123）
- r2 记录与 progress 中「install 行为测试补 No-Store 变体」「纯函数与 install 行为测试覆盖」在当时不成立（夹具 default 类型被非 basic 检查掩盖，属假绿）——两处已就地加注修正。
- 修复后实际覆盖：install 行为测试 6 个不合格变体（no-store、No-Store、set-cookie、404、redirected、opaque）全部 basic 形状、拒绝原因逐项隔离（redirected/opaque 两例 r2 起即如此），外加「全合格恰写全集」「同名重装失败不删旧缓存」「整版升级中途失败先写入后失败」。policy 纯函数表驱动继续覆盖全部指令变体。

### 测试命令与结果
- `npm run typecheck`：退出 0。
- 本包单跑（外层 timeout 包裹）：`timeout 300 node --test --test-timeout=60000 tests/web-pwa-{policy,sw,server,wiring}.test.ts` → 30/30 pass（policy 7 / sw 17 / server 2 / wiring 4）。
- `npm test`：**990 pass、0 fail、0 skip、0 cancelled**（与 r2 基线同数：本轮只改夹具与断言，无新增测试），约 133s。

### 未解决风险 / 边界（增量）
- `set-cookie` 检查的隔离验证只能证明合成响应路径（浏览器对真实网络响应不暴露该头，r2 已记录）；状态检查的负控同轮连带红了升级用例，两用例共享该检查，无法在单用例内进一步隔离（接受，如实记录）。
