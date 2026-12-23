/** 手机与设备：设置、配对页、服务端提示的英文 */
export const UI_DEVICES_EN = {
	"iPhone 或 iPad": "iPhone or iPad", "安卓手机": "Android phone", "Windows 电脑": "Windows computer", "Linux 电脑": "Linux computer", "手机浏览器": "Browser",
	"局域网": "Local network", "公开地址": "Public address",
	"手机与设备": "Phones and devices", "让手机连到这台电脑": "Let phones reach this computer", "只接受同一 Wi-Fi 或 Tailscale 里、配对过的设备。这台电脑睡着时连不上": "Only paired devices on the same Wi-Fi or Tailscale can connect. They can't connect while this computer is asleep",
	"在外面也要用": "Use it away from home", "两边都装上 Tailscale 最省事：同一条配对在家里和外面都能用，流量全程加密。": "The easiest way is Tailscale on both ends. One pairing then works at home and away, and all traffic is encrypted.",
	"有自己的 https 地址（反向代理或 tailscale serve），把它转到本机的 {0} 端口，再填在这里。": "If you have your own https address (a reverse proxy or tailscale serve), forward it to port {0} on this computer and enter it here.",
	"只走这个地址，不对局域网开放": "Use only this address, not the local network",
	"配对二维码": "Pairing QR code", "用手机相机或 TNA 应用扫一扫。10 分钟内有效，只能用一次。": "Scan it with your phone's camera or the TNA app. It works once and expires in 10 minutes.", "应用里手动输入：": "Or type this in the app: ",
	"谁扫到都会以你的身份登录，别把它发出去。": "Anyone who scans it signs in as you, so don't share it.", "复制链接": "Copy link", "配对手机": "Pair a phone", "已配对 {0}": "Paired {0}", "二维码过期了，再点一次重新生成。": "The QR code expired. Create a new one.",
	"已移除 {0}，它不能再连上来了": "Removed {0}. It can no longer connect", "移除": "Remove", "就是这台": "this device", "最近使用 {0}": "last used {0}", "推送已开": "push on", "手机访问没有开起来：": "Phone access didn't start: ", "这台电脑现在没有连上任何网络。": "This computer isn't connected to any network.",
	"连接": "Connect", 	"配对这台设备": "Pair this device", "连接到 {0}": "Connect to {0}", "连接到 TNA": "Connect to TNA", "在 TNA 应用里打开": "Open in the TNA app", "配对码（电脑上「设置 → 手机与设备」里）": "Pairing code (on your computer, under Settings → Phones and devices)", "这台设备叫什么": "Name this device", "在浏览器里使用": "Use in this browser",
	"配对后这台设备会以你的身份登录，能审阅和验收。在电脑上随时可以移除它。": "Once paired, this device is signed in as you and can review and accept work. You can remove it from your computer at any time.",
};
export const SERVER_DEVICES_EN = {
	"试错太多，请一分钟后再试": "Too many wrong attempts. Try again in a minute", "配对码不对或已经过期，请在电脑上重新生成": "That pairing code is wrong or has expired. Create a new one on your computer", "设备名称为空、过长或含有特殊字符": "The device name is empty, too long, or has special characters",
	"配对的设备太多，请先移除不用的": "Too many paired devices. Remove the ones you don't use", "这台设备已经移除过": "This device was already removed", "推送地址格式不对": "The push address isn't valid",
	"这个部署本来就能从外面访问，不需要打开": "This deployment is already reachable from outside, so there's nothing to turn on", "公开地址必须是 https，且只到域名为止": "The public address must be https and end at the domain", "走反向代理时要填它的 https 地址": "Enter the https address of your reverse proxy",
	"端口 {0} 被别的程序占用": "Port {0} is used by another program", "端口 {0} 打不开": "Port {0} can't be opened", "只接受同一网络里的设备": "Only devices on the same network are accepted",
	"请在电脑上做这件事": "Do this on your computer", "只有配对过的设备能做这件事": "Only a paired device can do this", "手机访问没有开起来：{0}": "Phone access didn't start: {0}", "这台电脑没有连着局域网或 Tailscale，手机连不过来；连上网络再配对": "This computer isn't on a local network or Tailscale, so a phone can't reach it. Connect to a network, then pair.", "先打开手机访问，再配对": "Turn on phone access first, then pair",
};
