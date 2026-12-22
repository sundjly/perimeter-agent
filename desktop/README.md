# Perimeter 桌面壳

[mygo](https://github.com/egoist/mygo) 纯显示壳：只加载网关上已有的 PWA，代码与状态留在 Data Plane。无本地文件、无离线编辑。

## 使用

需要 Go ≥ 1.27.5。拉依赖慢时设 `GOPROXY`。

```bash
go test ./...
go tool mygo build        # 产物在 dist/
open -n dist/darwin-arm64/Perimeter.app --args -url https://gw.corp -allow-origin https://idp.corp
```

| 参数 | 环境变量 | 说明 |
|---|---|---|
| `-url` | `PERIMETER_URL` | 网关地址，必填；https（http 仅限回环地址） |
| `-allow-origin` | `PERIMETER_ALLOW_ORIGINS` | OIDC IdP 源，逗号分隔；不配则登录跳转被拦 |

分发时可在构建期固化：`MYGO_LDFLAGS="-X main.gatewayURL=… -X main.allowOrigins=…"`。

OIDC 登录从菜单「会话 → 登录（OIDC）」进入。

## 安全边界

- 页面按 Untrusted 处理，无任何 Go 绑定。
- 只能在网关与 IdP 源内导航（含服务端 302）；用户点击的其他 http(s) 链接交给系统浏览器。
- 不下载文件到本机；只给网关源通知权限。

## 已知限制

- **macOS 上连不了本机 http demo**：WKWebView 在 http 上丢弃网关的 `Secure` 会话 Cookie，页面停在「重连中」。需走 https 网关。
- 未验证：Windows / Linux、真实 IdP 登录、签名与公证、系统通知实际弹出。
