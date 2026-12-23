# 桌面应用与手机应用

两种应用用的是同一套服务和同一个收件箱：在电脑上交办，在手机上拍板，回到电脑上验收。

## 桌面应用

| 系统 | 安装包 | 说明 |
|---|---|---|
| macOS（Apple 芯片与 Intel） | `.dmg` | |
| Windows 10 / 11 | `.exe` | 本机的 TNA 跑在 WSL 里：编码 agent 与策略钩子都要 POSIX 环境。没有 WSL 也能装，用来连接别处的 TNA |
| Linux | `.AppImage`、`.deb` | |

安装包随每次发布挂在 [GitHub Releases](https://github.com/sundjly/perimeter-agent/releases)。自带运行时，不用另装 Node.js；仍需要 git 和一个已登录的 agent。

- 第一次打开会找出装好的 agent、让你选仓库，之后直接进收件箱。把文件夹拖进窗口就能再登记一个仓库。
- 关掉窗口，agent 接着干活；有任务在跑时不让电脑睡着。角标是等你处理的件数。
- 和 `tna` 命令共用 `~/.tna`：命令行里建的任务，应用里也看得到。应用里可以把 `tna` 命令装进终端。
- 可以再连几台服务器（团队的，或另一台电脑），每台一个窗口，登录互不相通。
- 有新版会在后台下载，退出后装上；`.deb` 用系统的方式更新。

## 手机应用

iOS 与 Android。收件箱、任务、交办、设置四个标签；要你选的事就地作答，看证据和 diff 时打开网页版，自动登录。

### 配对

1. 电脑上打开「设置 → 手机与设备」，选怎么连过来，就会出现二维码。用终端的话：

   ```bash
   tna remote set network
   ```

   ```bash
   tna device pair
   ```

2. 手机应用里扫码。扫不了就手动输入地址和配对码。码只能用一次，10 分钟内有效。

没装应用也行：用手机相机扫同一个码，会在浏览器里打开网页版。

### 不在同一个网络时

TNA **没有自己的中转服务器**，手机要能直接连到你的电脑。最省事的是两边都装 [Tailscale](https://tailscale.com)，应用会自己换到能通的地址。有自己的域名和反向代理时：

```bash
tna remote set proxy --url https://tna.example.com
```

局域网直连是明文 http，在不信任的 Wi-Fi 上请走 Tailscale 或 https。公网地址只接受 https。

### 断线时

看得到上次的内容和时间。这时交办的事先存在手机里，连上后按顺序发出，不会重复；要你选归到哪个任务的，会留着等你选。决策不能离线回答，因为它可能已经过期。

### 通知

在应用的「设置」里打开。

- **系统推送**：经 Expo 转给苹果和谷歌，没有端到端加密，所以缺省只含类别、任务编号和待办数，不带任务内容。配置见 [http-api.md](http-api.md#14-手机与桌面设备)。
- **没有系统推送的构建**（自己编译的、没有 Google 服务的手机）：由手机隔一阵自己来问，多久一次由系统定，可能晚十几分钟到几十分钟。

### 安全

- 每台设备有自己的凭证，存在系统钥匙串里，不进云备份，网页里也拿不到。以你本人的身份登录，在电脑上随时能单独移除，立即失效。
- 局域网地址会换主人。应用换到一个地址时，先让对方证明认得这台设备，对上了才把凭证发过去。
- 可以打开应用锁：打开时、离开一分钟后再回来，都要面容、指纹或锁屏密码。
- 从手机上不能改远程访问的开关，也不能再给别的设备发配对码。

## 自己编译

```bash
cd apps/desktop && npm ci && npm run dist
```

```bash
cd apps/mobile && npm ci && npx expo run:ios
```

Android 用 `npx expo run:android`。需要 Xcode 26.4 以上或 Android SDK 37。推送要自己的 Expo 项目：编译前设 `TNA_EXPO_PROJECT_ID`，Android 再加 `GOOGLE_SERVICES_JSON` 指向 `google-services.json`。

每次改动，三个系统的桌面应用和两种手机模拟器都会在 CI 里真的装好、打开、走一遍；做法见 [`apps.yml`](../../.github/workflows/apps.yml)。
