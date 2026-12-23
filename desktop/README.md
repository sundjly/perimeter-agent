# Perimeter 桌面壳

> 这是 Perimeter 网关的纯显示壳。TNA 的桌面应用在 [`apps/desktop`](../apps/desktop)，说明见 [apps.md](../docs/tna/apps.md)。

[mygo](https://github.com/egoist/mygo) 纯显示壳：只加载网关会话页或 TNA 任务页，代码与状态留在 Data Plane。无本地文件、无离线编辑。

## 使用

需要 Go ≥ 1.27.5。拉依赖慢时设 `GOPROXY`。

```bash
go test ./...
go tool mygo build        # 产物在 dist/
open -n dist/darwin-arm64/Perimeter.app --args -url https://gw.corp -allow-origin https://idp.corp
open -n dist/darwin-arm64/Perimeter.app --args -app tna -url https://tna.corp
```

| 参数 | 环境变量 | 说明 |
|---|---|---|
| `-url` | `PERIMETER_URL` | 网关或 TNA 的地址，必填；https（http 仅限回环地址） |
| `-app` | `PERIMETER_APP` | `gateway`（默认）或 `tna`，决定菜单 |
| `-allow-origin` | `PERIMETER_ALLOW_ORIGINS` | OIDC IdP 源，逗号分隔；不配则登录跳转被拦 |

分发时可在构建期固化：`MYGO_LDFLAGS="-X main.gatewayURL=… -X main.allowOrigins=… -X main.appKind=…"`。

## 菜单与网页的对应

功能都在网页里，壳只是给它们加系统入口，所以浏览器和壳里能做的事一样。

| 壳 | 网页里的同一件事 |
|---|---|
| 网关：会话 → 登录（OIDC） | 没登录时顶栏的「登录」 |
| TNA：任务 → 交办新任务（⌘N）、搜索（⌘K） | C、⌘K |
| TNA：任务 → 收件箱 / 记忆库 / 驾驶舱 / 观测（⌘1–4） | 侧栏 |
| TNA：任务 → 设置（⌘,） | 侧栏左下角的设置图标 |
| Dock / 任务栏角标 | 装成应用后的图标数字、标签页标题里的数字 |
| 系统通知 | 同一套网页通知 |
| 显示 → 缩放、全屏 | 浏览器自带 |

菜单有中英文：启动时跟随系统，页面载入后跟随页面的语言。TNA 没有 OIDC 登录页，用令牌或企业凭证登录。

## 安全边界

- 页面按 Untrusted 处理，无任何 Go 绑定。
- 只能在网关与 IdP 源内导航（含服务端 302）；用户点击的其他 http(s) 链接交给系统浏览器。
- 不下载文件到本机；只给网关源通知权限。

## 已知限制

- **macOS 上连不了本机 http demo**：WKWebView 在 http 上丢弃网关的 `Secure` 会话 Cookie，页面停在「重连中」。需走 https 网关。
- 页面里的下载在壳里不可用（TNA 的导出请用「复制」）。
- 未验证：TNA 菜单、角标在真机上的表现；Windows / Linux、真实 IdP 登录、签名与公证、系统通知实际弹出。
