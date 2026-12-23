/** 桌面外壳自己的文案：以中文原文为键，英文查表。页面里的文案由服务端的网页自己管。 */
const EN = {
	"在这台电脑上用": "Use it on this computer", "选一个 git 仓库，用你已经登录的 Claude Code、Codex 等 agent 开始干活。": "Pick a git repository and start with the agents you're already signed in to, such as Claude Code or Codex.",
	"没装 agent？用自带的 pi": "No agent installed? Use the built-in pi", "填一把模型的 API 密钥就能开始，费用由那家服务商按量收。密钥只存在这台电脑上。开着 Ollama 或 LM Studio 就不用填。": "All it needs is a model API key. The provider bills you by usage, and the key stays on this computer. With Ollama or LM Studio running, you don't need a key.",
	"模型服务商": "Model provider", "API 密钥": "API key", "存好": "Save", "密钥没有存": "The key wasn't saved", "密钥可以用了。选一个仓库就能开始。": "The key works. Choose a repository to start.", "正在用它问模型一句话…": "Trying it with a quick question to the model…",
	"选择仓库文件夹…": "Choose a repository…", "连接别处的 TNA": "Connect to TNA elsewhere", "另一台电脑或团队服务器上的 TNA。把配对链接或地址粘进来。": "TNA on another computer or your team's server. Paste a pairing link or its address.",
	"配对链接或地址": "Pairing link or address", "连接": "Connect", "正在启动 TNA…": "Starting TNA…", "正在看看这个仓库和本机的 agent…": "Checking the repository and the agents on this computer…", "正在连接…": "Connecting…",
	"再试一次": "Try again", "查看日志": "Open log", "把仓库文件夹拖到这里也行。": "You can also drop a repository folder here.",
	"TNA 没有启动成功": "TNA didn't start", "没有输出": "No output", "这不是有效的地址或配对链接": "That isn't a valid address or pairing link", "公网地址必须是 https": "Addresses on the public internet must use https", "连不上 {0}": "Can't reach {0}",
	"添加仓库…": "Add a repository…", "选择一个 git 仓库": "Choose a git repository", "已添加 {0}": "Added {0}", "没有添加成功": "The repository wasn't added",
	"文件": "File", "编辑": "Edit", "显示": "View", "窗口": "Window", "帮助": "Help", "服务器": "Servers",
	"交办新任务": "New task", "搜索": "Search", "设置…": "Settings…", "连接别的 TNA…": "Connect to another TNA…", "这台电脑": "This computer",
	"断开 {0}": "Disconnect from {0}", "重启本机的 TNA": "Restart TNA on this computer", "安装 tna 命令": "Install the tna command", "开机时启动": "Open at login", "有任务在做时不让电脑睡着": "Keep this computer awake while tasks run",
	"检查更新…": "Check for updates…", "使用说明": "Documentation", "重新载入": "Reload", "关于 TNA": "About TNA", "退出 TNA": "Quit TNA", "打开 TNA": "Open TNA", "隐藏 TNA": "Hide TNA", "隐藏其他": "Hide others", "全部显示": "Show all",
	"{0} 件事等你": "{0} waiting for you", "没有事等你": "Nothing is waiting for you", "TNA 还在后台": "TNA is still running", "窗口关了，任务继续做，有事会通知你。要停下来，从图标菜单里退出。": "The window is closed, but tasks keep going and you'll be notified. To stop, quit from the icon's menu.",
	"还有 {0} 个任务在做": "{0} tasks are still running", "退出后它们会停下，下次打开接着做。": "They stop when you quit and resume next time.", "退出": "Quit", "取消": "Cancel",
	"后台运行的 TNA 是 {0}，这个应用带的是 {1}": "The TNA running in the background is {0}, but this app includes {1}", "换过去会重启它，没做完的任务会接着做。": "Switching restarts it. Unfinished tasks resume.", "换过去": "Switch", "先不换": "Not now",
	"有新版本 {0}": "Version {0} is available", "下载好了，重启就用上。没做完的任务会接着做。": "It's downloaded and ready after a restart. Unfinished tasks resume.", "重启并更新": "Restart and update", "以后再说": "Later", "去下载": "Download", "正在下载，好了会告诉你。": "It's downloading. You'll be told when it's ready.", "这一版要手动下载安装。": "This version has to be downloaded and installed by hand.",
	"已经是最新的": "You're up to date", "没能检查更新": "Couldn't check for updates", "当前是 {0}": "You have {0}",
	"tna 命令装好了": "The tna command is installed", "没能装上 tna 命令": "Couldn't install the tna command", "位置：{0}": "Location: {0}", "把 {0} 加进 PATH，新开的终端里就能用。": "Add {0} to your PATH, then open a new terminal.", "可以改用 npm i -g tna-cli。": "You can run npm i -g tna-cli instead.", "{0} 已经存在，而且不是这个应用装的": "{0} already exists and wasn't installed by this app",
	"要断开 {0} 吗？": "Disconnect from {0}?", "这台电脑会忘掉它的登录。": "This computer forgets its sign-in.", "断开": "Disconnect",
	"要先装好 WSL": "WSL is required", "Windows 上，本机的 TNA 在 WSL 里运行。以管理员身份打开终端，运行 wsl --install，重启后再试。": "On Windows, TNA runs inside WSL. Open a terminal as administrator, run wsl --install, restart, and try again.",
	"WSL 里要有 Node.js 22.19 或更新的版本": "WSL needs Node.js 22.19 or newer", "在 WSL 里装好 Node.js、git 和你用的 agent，再试一次。现在是：{0}": "Install Node.js, git and your agents inside WSL, then try again. Currently: {0}", "没有": "none",
	"本机的 TNA 意外停了": "TNA on this computer stopped unexpectedly",
};
let lang = "en";
export const setLocale = (locale) => (lang = /^zh\b/i.test(locale) ? "zh" : "en");
export const locale = () => lang;
export const t = (zh, ...args) => (lang === "zh" ? zh : EN[zh] ?? zh).replace(/\{(\d)\}/g, (_, i) => String(args[i]));
export const keys = Object.keys(EN);
