# 发布

推一个 `v<版本号>` 标签，`.github/workflows/release.yml` 就会：跑完整 CI；构建并冒烟测试 npm 包 → 发 npm、推容器镜像 → 建 GitHub Release。桌面与手机应用同时在三个系统和两种手机模拟器上打包并真的走一遍，打出来的安装包挂到同一个 Release 上。版本号必须与根目录、`apps/desktop`、`apps/mobile` 三份 `package.json` 一致，更新日志里必须有同名的一节（`## 1.0.0`），缺一样都会停下。

**npm 和镜像不等应用。** 应用打包失败时，包照样发出去，Release 照样建，说明里会写明安装包不全，整次运行显示为失败。修好后在 Actions 里重跑失败的任务，补出来的安装包会挂到已有的 Release 上，npm 不会重发。

## 第一次发布前

这几件事只有仓库和 npm 账号的主人能做：

1. **占住包名。** npm 上 `tna` 已被一个不相干的包占用，所以包名是 `tna-cli`（写这份文档时还没有人用），装好后的命令仍是 `tna`。可信发布要求包已经存在，第一次得手动发：

   ```bash
   npm run build
   ```

   ```bash
   npm publish ./dist --access public
   ```

2. **登记可信发布者。** npmjs.com → 包的 Settings → Trusted Publisher → GitHub Actions，填仓库、工作流 `release.yml`、环境 `npm`。之后的发布不需要任何令牌，并自动带来源证明。
3. **仓库改名（可选）。** 产品叫 TNA，仓库仍是 `sundjly/perimeter-agent`。在 GitHub 的 Settings → General 里改名后旧地址会自动跳转；之后把 `package.json` 里的 `homepage`、`repository`、`bugs` 换成新地址，并在可信发布者里同步仓库名。
4. **建 GitHub 环境 `npm`**，按需要加审批人：发布会停在这里等人点头。

手动发过 1.0.0 之后，再推 `v1.0.0` 标签时 npm 那一步会因为版本已存在而失败。要么第一次手动发 `1.0.0-rc.1`（`--tag next`），登记好可信发布者再推 `v1.0.0`；要么接受这一次的 GitHub Release 与镜像由重跑剩余步骤补上。推荐前者。

## 应用的签名与上架

都是 GitHub 仓库的 Settings → Secrets and variables → Actions 里的条目。**一项都不配也能发布**，只是少掉对应的东西。苹果的几项可以一直不办：Mac 用户第一次打开时多放行一步，iPhone 用户经[中转](../tna/relay.md)扫码、把网页版添加到主屏幕。

| 条目 | 从哪来 | 不配会怎样 |
|---|---|---|
| `MAC_CSC_LINK`、`MAC_CSC_KEY_PASSWORD` | Apple Developer 账号（每年 99 美元）的 Developer ID Application 证书，导出 `.p12` 后转 base64，以及它的密码 | macOS 首次打开会被拦下，要到「隐私与安全性」里放行；不能自动更新 |
| `APPLE_ID`、`APPLE_APP_SPECIFIC_PASSWORD`、`APPLE_TEAM_ID` | 同一账号；专用密码在 account.apple.com 生成 | 不做公证，同上 |
| `WIN_CSC_LINK`、`WIN_CSC_KEY_PASSWORD` | 代码签名证书 | Windows SmartScreen 会警告 |
| `ANDROID_KEYSTORE_BASE64`、`ANDROID_KEYSTORE_PASSWORD`、`ANDROID_KEY_ALIAS` | `keytool -genkeypair` 自己生成，**丢了就再也不能升级已装的应用** | 发布里没有 Android 安装包 |
| `APP_STORE_CONNECT_KEY`、`APP_STORE_CONNECT_KEY_ID`、`APP_STORE_CONNECT_ISSUER_ID` | App Store Connect → 用户与访问 → 集成，角色选 App Manager；`.p8` 文件的内容原样填 | 不上传 TestFlight，iPhone 上没法装 |
| 变量 `TNA_EXPO_PROJECT_ID` | expo.dev 建一个免费项目，并在那里填好苹果与谷歌的推送密钥 | 没有系统推送，改由手机隔一阵自己来问 |
| `GOOGLE_SERVICES_JSON` | Firebase 项目里 Android 应用的 `google-services.json` 内容 | Android 没有系统推送 |

- 上架前先在 App Store Connect 建好应用，包名是 `io.github.sundjly.tna`，另要登记应用组 `group.io.github.sundjly.tna`（从别的应用分享文字进来要用）。Google Play 用发布里的 `.aab` 手动上传。
- 模板自带的 Android 签名钥匙是公开的，拿它签的包谁都能冒充升级，所以没配自己的钥匙时不放进发布。
- 签名、公证、TestFlight 这几步还没有用真实账号跑过。先推一个 `v1.0.0-rc.1` 试一遍。

## 每次发布

1. 改三份 `package.json`（根目录、`apps/desktop`、`apps/mobile`）的 `version`，在 `CHANGELOG.md` 顶部写这一版的变化。
2. 合并到默认分支，等 CI 通过。
3. 推标签：

   ```bash
   git tag v1.0.0 && git push origin v1.0.0
   ```

`1.1.0-beta.1` 这样的预发布版发到 npm 的 `next`，不影响 `latest`。

## 本地检查安装包

```bash
npm run build && node scripts/package-smoke.ts dist
```

会打出真实的 tgz、装进空目录，只用命令行走完委派、确认、审阅、验收到交付，约 20 秒。

## 撤回

npm 发布 72 小时内可以 `npm unpublish tna-cli@<版本>`，但版本号不能再用。更稳妥的是 `npm deprecate`，再发一个修复版。数据库只向前迁移：退回旧版前先还原升级前的备份。
