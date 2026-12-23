/**
 * TNA 桌面应用。界面就是服务器给的网页；这里负责网页做不到的：起停本机服务、多台服务器各开一个窗口、
 * 托盘与角标、关窗后继续提醒、菜单、深链、开机启动、自动更新。
 */
import { appendFileSync, existsSync, mkdirSync, readFileSync, renameSync, statSync } from "node:fs";
import { homedir } from "node:os";
import { join } from "node:path";
import { pathToFileURL } from "node:url";
import { randomUUID } from "node:crypto";
import { app, BrowserWindow, dialog, ipcMain, Menu, nativeImage, nativeTheme, Notification, powerMonitor, powerSaveBlocker, screen, session, shell, Tray } from "electron";
import { autostart, setAutostart } from "./autostart.js";
import { installCli } from "./cli-shim.js";
import { keys, locale, setLocale, t } from "./i18n.js";
import { Bridge, findPath } from "./bridge.js";
import { createNavigation, isTunnel, pairUrl, parseOpen, parseTarget, preferred, shown } from "./links.js";
import { LocalServer, nativeRunner, wslRunner } from "./local.js";
import { openSettings, visibleBounds } from "./settings.js";
import { loginEnv } from "./shell-env.js";
import { createUpdater } from "./updater.js";
import { newer } from "./version.js";

const ROOT = import.meta.dirname;
const WELCOME = join(ROOT, "ui/welcome.html");
const DOCS = "https://github.com/sundjly/perimeter-agent/blob/main/docs/tna/README.md";
const LOCAL = "local";
const RETRY_MS = 10_000;
const MAC = process.platform === "darwin";
const WINDOWS = process.platform === "win32";
/** 交接给编辑器打开工作区用的 */
const EDITORS = new Set(["vscode:", "vscode-insiders:", "cursor:", "windsurf:", "zed:"]);
const serverDir = app.isPackaged ? join(process.resourcesPath, "server") : join(ROOT, "../build/server");
const cli = join(serverDir, "src/tna/cli.js");
const bundled = () => JSON.parse(readFileSync(join(serverDir, "package.json"), "utf8")).version;

app.setName("TNA");
if (WINDOWS) app.setAppUserModelId("io.github.sundjly.tna");
if (!app.requestSingleInstanceLock()) app.exit(0);

let settings;
let local;
let updater;
let tray;
let quitting = false;
let awake;
/** 启动时就点开的深链，窗口好了再处理 */
const pendingLinks = [];
/** 服务器 id → ServerWindow */
const windows = new Map();
/** 服务器 id → Bridge：经加密隧道连的那些 */
const bridges = new Map();

/** 隧道代码和网页用的是同一份 */
async function tunnelFetch() {
	const { createTunnelFetch, webSuite } = await import(pathToFileURL(join(serverDir, "web/tna/tunnel.js")).href);
	return createTunnelFetch({ suite: webSuite(), WebSocket });
}
/** 打开这台服务器的本机转发，并记住端口 */
async function bridge(server) {
	if (!server.urls || bridges.has(server.id)) return;
	const opened = new Bridge(server.urls, await tunnelFetch());
	bridges.set(server.id, opened);
	const port = await opened.listen(Number(new URL(server.url).port));
	remember(server, { url: `http://127.0.0.1:${port}` });
}
function remember(server, patch) {
	Object.assign(server, patch);
	const servers = settings.get("servers");
	settings.set({ servers: servers.some((s) => s.id === server.id) ? servers.map((s) => (s.id === server.id ? { ...s, ...patch } : s)) : [...servers, server] });
}

const asset = (name) => nativeImage.createFromPath(join(ROOT, "../assets", name));
const message = (win, options) => (win && win.isVisible() ? dialog.showMessageBox(win, options) : dialog.showMessageBox(options));
const errorText = (err) => ({ message: err.message, detail: err.detail ?? "" });
const openable = (url) => URL.canParse(url) && (/^(https?|mailto):$/.test(new URL(url).protocol) || EDITORS.has(new URL(url).protocol));

function log(line) {
	try {
		const file = join(app.getPath("userData"), "tna.log");
		mkdirSync(app.getPath("userData"), { recursive: true });
		if (existsSync(file) && statSync(file).size > 10 << 20) renameSync(file, `${file}.1`);
		appendFileSync(file, `${line}\n`, { mode: 0o600 });
	} catch {
		// 磁盘满了也不能让应用跟着挂
	}
}

// ───────────────────────────── 窗口 ─────────────────────────────

class ServerWindow {
	waiting = 0;
	working = 0;
	/** 向导页要显示的 */
	view = { screen: "busy", title: "" };
	#base;
	#nav = createNavigation("");
	#timer;
	#hash = "";
	#crashedAt = 0;
	#learned = false;

	constructor(server) {
		this.server = server;
		const partition = session.fromPartition(`persist:server-${server.id}`);
		this.#guard(partition);
		const saved = visibleBounds(settings.get("bounds")[server.id], screen.getAllDisplays());
		this.win = new BrowserWindow({
			width: 1240, height: 820, ...saved, minWidth: 380, minHeight: 480, show: false, title: this.name,
			backgroundColor: nativeTheme.shouldUseDarkColors ? "#161618" : "#fbfbfa", ...(process.platform === "linux" ? { icon: asset("icon.png") } : {}),
			webPreferences: { preload: join(ROOT, "preload.cjs"), session: partition, contextIsolation: true, sandbox: true, nodeIntegration: false, backgroundThrottling: false, spellcheck: MAC },
		});
		const { win } = this;
		if (saved && settings.get("bounds")[server.id].maximized) win.maximize();
		win.on("page-title-updated", (event) => { event.preventDefault(); win.setTitle(this.name); });
		win.on("close", (event) => {
			this.#remember();
			// 什么都没连上时没有要在后台等的东西
			if (quitting || (this.server.id === LOCAL && !this.#base && !MAC && windows.size === 1)) return;
			event.preventDefault();
			win.hide();
			if (!settings.get("toldBackground") && this.#base) {
				settings.set({ toldBackground: true });
				notify(t("TNA 还在后台"), t("窗口关了，任务继续做，有事会通知你。要停下来，从图标菜单里退出。"));
			}
		});
		win.on("closed", () => {
			clearTimeout(this.#timer);
			if (windows.get(server.id) === this) windows.delete(server.id);
		});
		win.on("focus", () => settings.set({ last: server.id }));
		const { webContents } = win;
		webContents.setWindowOpenHandler(({ url }) => {
			if (openable(url)) void shell.openExternal(url);
			return { action: "deny" };
		});
		const guard = (event) => {
			// 向导页是主进程自己装进来的，页面不能带人去本地文件
			if (event.isMainFrame === false || this.#nav.allow(event.url)) return;
			event.preventDefault();
			if (openable(event.url)) void shell.openExternal(event.url);
		};
		webContents.on("will-navigate", guard);
		webContents.on("will-redirect", guard);
		webContents.on("did-fail-load", (_event, code, reason, url, isMain) => {
			// -3：被另一次跳转打断，不是失败
			if (isMain && code !== -3 && !url.startsWith("file:")) this.#unreachable(reason);
		});
		webContents.on("render-process-gone", (_event, { reason }) => {
			log(`page gone: ${reason}`);
			if (quitting || Date.now() - this.#crashedAt < 60_000) return;
			this.#crashedAt = Date.now();
			webContents.reload();
		});
		// 别的系统上拼写检查要从 Google 下载词典，不替人发这个请求
		webContents.on("context-menu", (_event, params) => contextMenu(win, params));
		windows.set(server.id, this);
	}

	get name() {
		return this.server.id === LOCAL ? "TNA" : `${this.server.name} — TNA`;
	}

	get base() {
		return this.#base;
	}

	/** 只给这台服务器的页面开它用得到的权限 */
	#guard(partition) {
		const ALLOWED = new Set(["notifications", "clipboard-sanitized-write", "fullscreen"]);
		const own = (url) => this.#base !== undefined && URL.canParse(url) && new URL(url).origin === this.#base;
		partition.setPermissionRequestHandler((_contents, permission, done, details) => done(ALLOWED.has(permission) && own(details.requestingUrl)));
		partition.setPermissionCheckHandler((_contents, permission, origin) => ALLOWED.has(permission) && own(origin));
	}

	#remember() {
		const { win } = this;
		settings.set({ bounds: { ...settings.get("bounds"), [this.server.id]: { ...win.getNormalBounds(), maximized: win.isMaximized() } } });
	}

	show() {
		const { win } = this;
		if (win.isMinimized()) win.restore();
		win.show();
		win.focus();
		if (MAC) app.focus({ steal: true });
		settings.set({ last: this.server.id });
	}

	/** 切到应用自带的向导页 */
	async screen(view) {
		clearTimeout(this.#timer);
		this.view = view;
		if (view.screen !== "busy") this.#base = undefined;
		if (this.win.webContents.getURL().startsWith("file:")) return this.win.webContents.send("shell:state", this.state());
		await this.win.loadFile(WELCOME).catch(() => {});
	}

	state() {
		return { ...this.view, locale: locale(), log: this.server.id === LOCAL, strings: Object.fromEntries(keys.map((k) => [k, t(k)])) };
	}

	async load(url) {
		clearTimeout(this.#timer);
		this.#base = new URL(url).origin;
		this.#nav = createNavigation(this.#base);
		// 失败由 did-fail-load 接手
		await this.win.loadURL(url).catch(() => {});
	}

	/** 去某个页面；还没连上就记着，连上后再去 */
	go(hash) {
		if (!this.#base || !this.win.webContents.getURL().startsWith(this.#base)) return void (this.#hash = hash);
		void this.win.webContents.executeJavaScript(`location.hash = ${JSON.stringify(hash)}`);
	}

	/** 打开服务器的首页，或启动本机服务后带着登录信息打开 */
	async connect() {
		const hash = this.#hash;
		this.#hash = "";
		if (this.server.id !== LOCAL) {
			await bridge(this.server);
			return this.load(`${this.server.url}/tna/${hash}`);
		}
		await this.screen({ screen: "busy", title: t("正在启动 TNA…") });
		await this.opening(() => local.start());
		if (hash) this.#later(hash);
	}

	/** 登录完、页面自己把 #login 换掉之后才能去别的页面 */
	#later(hash) {
		const { webContents } = this.win;
		const go = (_event, url) => {
			if (url.includes("login=")) return;
			webContents.off("did-navigate-in-page", go);
			this.go(hash);
		};
		webContents.on("did-navigate-in-page", go);
	}

	/** work 返回 { link } 就打开，返回 undefined 说明还没有配置 */
	async opening(work) {
		try {
			const run = await work();
			if (!run) return this.screen({ screen: "welcome" });
			settings.set({ localUsed: true });
			await this.load(run.link);
			if (run.outdated && newer(bundled(), run.outdated)) void offerSwitch(this, run.outdated);
		} catch (err) {
			// 从没在本机用过的人可能只想连别处：先给两个选择，选了本机再说缺什么
			if (err.setup && !settings.get("localUsed")) return this.screen({ screen: "welcome" });
			log(`${err.message}\n${err.detail ?? err.stack}`);
			await this.screen({ screen: "error", title: err.message, detail: err.detail ?? "" });
		}
	}

	#unreachable(reason) {
		const base = this.#base;
		this.tell({ type: "waiting", count: 0, working: 0 });
		void this.screen({ screen: "error", title: t("连不上 {0}", this.server.id === LOCAL ? "TNA" : this.server.name), detail: this.server.urls ? this.server.urls.map(shown).join("\n") : `${base ?? ""} ${reason}` });
		// 笔记本合盖、换网都会断；隔一会儿自己再试，不用人来点
		const probe = async () => {
			if (this.win.isDestroyed() || this.view.screen !== "error") return;
			const up = await this.win.webContents.session.fetch(`${this.server.url ?? base}/auth/config`, { signal: AbortSignal.timeout(5_000) }).then((r) => r.ok, () => false);
			if (up) return void this.connect();
			this.#timer = setTimeout(probe, RETRY_MS);
		};
		this.#timer = setTimeout(probe, RETRY_MS);
	}

	/** 电脑换了网段、装了中转：趁连着时把新地址记下来 */
	async #learn() {
		if (!this.server.urls || this.#learned) return;
		this.#learned = true;
		const res = await this.win.webContents.session.fetch(`${this.server.url}/api/v1/remote`).catch(() => undefined);
		if (!res?.ok) return void (this.#learned = false);
		const urls = (await res.json()).addresses?.filter(isTunnel) ?? [];
		if (urls.length === 0) return;
		remember(this.server, { urls });
		bridges.get(this.server.id)?.update(urls);
	}

	retry() {
		if (this.view.screen === "error") void this.connect();
	}

	/** 页面说了什么；不认识的一律忽略 */
	tell(note) {
		if (note.type === "waiting") {
			this.waiting = Number.isSafeInteger(note.count) && note.count > 0 ? note.count : 0;
			this.working = Number.isSafeInteger(note.working) && note.working > 0 ? note.working : 0;
			refresh();
			void this.#learn();
		} else if (note.type === "show") this.show();
		else if (note.type === "signed-out" && this.server.id === LOCAL) void this.opening(() => local.start());
	}
}

function serverWindow(id) {
	const known = windows.get(id);
	if (known) return known;
	const server = id === LOCAL ? { id: LOCAL, name: t("这台电脑") } : settings.get("servers").find((s) => s.id === id);
	if (!server) return undefined;
	const opened = new ServerWindow(server);
	void opened.connect();
	return opened;
}

/** 最近用的那个窗口 */
const current = () => [...windows.values()].find((w) => w.win.isFocused()) ?? serverWindow(settings.get("last")) ?? windows.values().next().value ?? serverWindow(LOCAL);

let connectWindow;
/** 「连接别的 TNA」单独开一个小窗 */
function askTarget(error) {
	if (connectWindow && !connectWindow.isDestroyed()) return connectWindow.focus();
	const win = connectWindow = new BrowserWindow({ width: 560, height: 420, resizable: false, minimizable: false, maximizable: false, title: t("连接别的 TNA…").replace("…", ""), webPreferences: { preload: join(ROOT, "preload.cjs"), sandbox: true } });
	win.removeMenu();
	win.shell = { view: { screen: "connect", ...(error ? { error } : {}) } };
	win.webContents.on("will-navigate", (event) => event.preventDefault());
	win.webContents.setWindowOpenHandler(() => ({ action: "deny" }));
	void win.loadFile(WELCOME);
}

// ───────────────────────────── 做事 ─────────────────────────────

/** 连上一台服务器：挑一个通的地址，开窗口去配对或登录 */
async function connectTo(input, report) {
	let target;
	try {
		target = parseTarget(input);
	} catch {
		return report({ message: t("公网地址必须是 https") });
	}
	if (!target) return report({ message: t("这不是有效的地址或配对链接") });
	const tunnels = target.urls.filter(isTunnel);
	const reachable = await Promise.all(preferred(target.urls.filter((u) => !isTunnel(u))).map(async (url) => ({ url, up: await fetch(`${url}/auth/config`, { signal: AbortSignal.timeout(6_000) }).then((r) => r.ok, () => false) })));
	const url = reachable.find((r) => r.up)?.url;
	// 有自己的 https 地址就直接开；不然走加密隧道
	const path = url ?? (tunnels.length ? await findPath(tunnels, await tunnelFetch()) : undefined);
	if (!path) return report({ message: t("连不上 {0}", target.name ?? new URL(shown(target.urls[0])).host), detail: target.urls.map(shown).join("\n") });
	const key = path.split("#")[1];
	const known = settings.get("servers").find((s) => (url ? s.url === url : s.urls?.some((u) => u.endsWith(`#${key}`))));
	const server = known ?? { id: randomUUID(), url: url ?? "http://127.0.0.1:0", name: target.name ?? new URL(shown(path)).hostname };
	if (!url) {
		remember(server, { urls: tunnels });
		await bridge(server);
		bridges.get(server.id).update(tunnels);
	} else if (!known) remember(server, {});
	const opened = windows.get(server.id) ?? new ServerWindow(server);
	opened.show();
	await opened.load(target.code ? pairUrl(server.url, target) : `${server.url}/tna/`);
	if (connectWindow && !connectWindow.isDestroyed()) connectWindow.destroy();
	rebuildMenus();
}

async function pickRepo(owner) {
	const options = { title: t("选择一个 git 仓库"), properties: ["openDirectory"] };
	const { canceled, filePaths: [dir] } = owner?.isVisible() ? await dialog.showOpenDialog(owner, options) : await dialog.showOpenDialog(options);
	if (!canceled && dir) await addRepo(dir);
}

async function addRepo(dir) {
	const target = serverWindow(LOCAL);
	target.show();
	const first = !target.base;
	if (first) await target.screen({ screen: "busy", title: t("正在看看这个仓库和本机的 agent…") });
	try {
		await local.add(dir);
	} catch (err) {
		if (first) return target.screen({ screen: "welcome", error: errorText(err) });
		return void message(target.win, { type: "warning", message: err.message, detail: err.detail ?? "" });
	}
	if (first) return target.opening(() => local.start());
	await target.opening(() => local.restart());
	notify(t("已添加 {0}", dir.split(/[\\/]/).filter(Boolean).at(-1)), "");
}

async function restartLocal() {
	const target = serverWindow(LOCAL);
	await target.screen({ screen: "busy", title: t("正在启动 TNA…") });
	await target.opening(() => local.restart());
}

/** 终端里早就启动着的旧版本：问过人再换，不擅自打断 */
async function offerSwitch(target, old) {
	const { response } = await message(target.win, { type: "question", message: t("后台运行的 TNA 是 {0}，这个应用带的是 {1}", old, bundled()), detail: t("换过去会重启它，没做完的任务会接着做。"), buttons: [t("换过去"), t("先不换")], defaultId: 0, cancelId: 1 });
	if (response === 0) await restartLocal();
}

async function forget(server) {
	const { response } = await message(windows.get(server.id)?.win, { type: "warning", message: t("要断开 {0} 吗？", server.name), detail: t("这台电脑会忘掉它的登录。"), buttons: [t("断开"), t("取消")], defaultId: 1, cancelId: 1 });
	if (response !== 0) return;
	windows.get(server.id)?.win.destroy();
	await session.fromPartition(`persist:server-${server.id}`).clearStorageData();
	bridges.get(server.id)?.close();
	bridges.delete(server.id);
	settings.set({ servers: settings.get("servers").filter((s) => s.id !== server.id), ...(settings.get("last") === server.id ? { last: LOCAL } : {}) });
	refresh();
	if (![...windows.values()].some((w) => w.win.isVisible())) serverWindow(LOCAL).show();
}

function notify(title, body, onClick = () => current().show()) {
	if (!Notification.isSupported()) return;
	const note = new Notification({ title, body });
	note.on("click", onClick);
	note.show();
}

async function offerUpdate({ asked = false } = {}) {
	const { status, version } = asked ? await updater.check() : updater.state;
	const owner = current().win;
	if (status === "ready") {
		const { response } = await message(owner, { type: "info", message: t("有新版本 {0}", version), detail: t("下载好了，重启就用上。没做完的任务会接着做。"), buttons: [t("重启并更新"), t("以后再说")], defaultId: 0, cancelId: 1 });
		if (response === 0) await leave(() => updater.install());
	} else if (status === "available") {
		const { response } = await message(owner, { type: "info", message: t("有新版本 {0}", version), detail: t("这一版要手动下载安装。"), buttons: [t("去下载"), t("以后再说")], defaultId: 0, cancelId: 1 });
		if (response === 0) void updater.download();
	} else if (asked) {
		const found = status === "downloading";
		void message(owner, { type: "info", message: status === "error" ? t("没能检查更新") : found ? t("有新版本 {0}", version) : t("已经是最新的"), detail: found ? t("正在下载，好了会告诉你。") : t("当前是 {0}", app.getVersion()) });
	}
}

function installCommand() {
	try {
		const { file, dir, onPath } = installCli({ home: homedir(), execPath: process.execPath, cli });
		void message(undefined, { type: "info", message: t("tna 命令装好了"), detail: onPath ? t("位置：{0}", file) : t("把 {0} 加进 PATH，新开的终端里就能用。", dir) });
	} catch (err) {
		void message(undefined, { type: "warning", message: t("没能装上 tna 命令"), detail: `${err.message}\n${t("可以改用 npm i -g tna-cli。")}` });
	}
}

function openLink(url) {
	const hash = parseOpen(url);
	if (hash) {
		const target = current();
		target.show();
		return target.go(hash);
	}
	void connectTo(url, (error) => askTarget(error));
}

// ───────────────────────────── 菜单、托盘、角标 ─────────────────────────────

const servers = () => [{ id: LOCAL, name: t("这台电脑") }, ...settings.get("servers")];
const waitingTotal = () => [...windows.values()].reduce((n, w) => n + w.waiting, 0);
const page = (hash) => () => {
	const target = current();
	target.show();
	target.go(hash);
};
const updateItems = () => (updater.state.status === "ready" || updater.state.status === "available" ? [{ label: t("有新版本 {0}", updater.state.version), click: () => void offerUpdate() }] : []);

function contextMenu(win, { editFlags, isEditable, selectionText, linkURL, misspelledWord, dictionarySuggestions }) {
	const items = [
		...(misspelledWord ? dictionarySuggestions.map((word) => ({ label: word, click: () => win.webContents.replaceMisspelling(word) })) : []),
		...(isEditable ? [{ role: "cut", enabled: editFlags.canCut }] : []),
		...(isEditable || selectionText ? [{ role: "copy", enabled: editFlags.canCopy }] : []),
		...(isEditable ? [{ role: "paste", enabled: editFlags.canPaste }] : []),
	];
	if (items.length && !linkURL) Menu.buildFromTemplate(items).popup({ window: win });
}

function rebuildMenus() {
	const about = { label: t("关于 TNA"), role: "about" };
	const prefs = { label: t("设置…"), accelerator: "CmdOrCtrl+,", click: page("#/settings") };
	const quit = { label: t("退出 TNA"), accelerator: "CmdOrCtrl+Q", click: () => app.quit() };
	const check = { label: t("检查更新…"), click: () => void offerUpdate({ asked: true }) };
	const switches = [
		{ label: t("开机时启动"), type: "checkbox", checked: autostart(), click: (item) => { setAutostart(item.checked); rebuildMenus(); } },
		{ label: t("有任务在做时不让电脑睡着"), type: "checkbox", checked: settings.get("keepAwake"), click: (item) => { settings.set({ keepAwake: item.checked }); refresh(); rebuildMenus(); } },
	];
	// AppImage 每次挂载的位置都变；Windows 的 tna 在 WSL 里：这两种不给装
	const command = WINDOWS || process.env.APPIMAGE ? [] : [{ label: t("安装 tna 命令"), click: installCommand }];
	Menu.setApplicationMenu(Menu.buildFromTemplate([
		...(MAC ? [{ label: "TNA", submenu: [about, check, { type: "separator" }, prefs, ...switches, ...command, { type: "separator" }, { role: "hide", label: t("隐藏 TNA") }, { role: "hideOthers", label: t("隐藏其他") }, { role: "unhide", label: t("全部显示") }, { type: "separator" }, quit] }] : []),
		{
			label: t("文件"), submenu: [
				{ label: t("交办新任务"), accelerator: "CmdOrCtrl+N", click: page("#/new") },
				{ label: t("搜索"), accelerator: "CmdOrCtrl+P", click: page("#/search") }, { type: "separator" },
				{ label: t("添加仓库…"), accelerator: "CmdOrCtrl+O", click: () => void pickRepo(windows.get(LOCAL)?.win) },
				...(MAC ? [] : [{ type: "separator" }, prefs, ...switches, ...command, { type: "separator" }, quit]),
			],
		},
		{ label: t("编辑"), role: "editMenu" },
		{ label: t("显示"), submenu: [{ label: t("重新载入"), accelerator: "CmdOrCtrl+R", click: () => BrowserWindow.getFocusedWindow()?.webContents.reload() }, { type: "separator" }, { role: "resetZoom" }, { role: "zoomIn" }, { role: "zoomOut" }, { type: "separator" }, { role: "togglefullscreen" }, { role: "toggleDevTools" }] },
		{
			label: t("服务器"), submenu: [
				...servers().map((s, i) => ({ label: s.name, ...(i < 9 ? { accelerator: `CmdOrCtrl+${i + 1}` } : {}), click: () => serverWindow(s.id)?.show() })),
				{ type: "separator" }, { label: t("连接别的 TNA…"), click: () => askTarget() }, { label: t("重启本机的 TNA"), click: () => void restartLocal() },
				...settings.get("servers").map((s) => ({ label: t("断开 {0}", s.name), click: () => void forget(s) })),
			],
		},
		{ label: t("窗口"), role: "windowMenu" },
		{ label: t("帮助"), role: "help", submenu: [{ label: t("使用说明"), click: () => void shell.openExternal(DOCS) }, { label: t("查看日志"), click: openLog }, ...(MAC ? [] : [check, about])] },
	]));
	refresh();
}

const openLog = () => void shell.openPath(join(app.getPath("userData"), "tna.log"));

/** 待办数、运行数变了：角标、托盘、防休眠一起跟上 */
function refresh() {
	const total = waitingTotal();
	const summary = total ? t("{0} 件事等你", total) : t("没有事等你");
	if (WINDOWS) for (const { win, waiting } of windows.values()) win.setOverlayIcon(waiting ? asset("overlay.png") : null, waiting ? t("{0} 件事等你", waiting) : "");
	else app.setBadgeCount(total);
	if (tray) {
		tray.setToolTip(`TNA — ${summary}`);
		if (MAC) tray.setTitle(total ? String(total) : "");
		tray.setContextMenu(Menu.buildFromTemplate([
			{ label: summary, enabled: total > 0, click: () => ([...windows.values()].find((w) => w.waiting) ?? current()).show() }, { type: "separator" },
			...servers().map((s) => ({ label: s.id === LOCAL && settings.get("servers").length === 0 ? t("打开 TNA") : s.name, click: () => serverWindow(s.id)?.show() })),
			{ label: t("交办新任务"), click: page("#/new") }, { type: "separator" }, ...updateItems(), { label: t("退出 TNA"), click: () => app.quit() },
		]));
	}
	// 只有本机的任务靠这台电脑醒着
	const busy = settings.get("keepAwake") && (windows.get(LOCAL)?.working ?? 0) > 0;
	if (busy && awake === undefined) awake = powerSaveBlocker.start("prevent-app-suspension");
	else if (!busy && awake !== undefined) {
		powerSaveBlocker.stop(awake);
		awake = undefined;
	}
}

// ───────────────────────────── 页面来的消息 ─────────────────────────────

const ownerOf = (event) => [...windows.values()].find((w) => w.win.webContents === event.sender);
const fromShell = (event) => event.senderFrame === event.sender.mainFrame && event.senderFrame?.url.startsWith("file:");
/** 向导页归谁：某台服务器的窗口，或「连接」小窗 */
const shellOwner = (event) => {
	if (!fromShell(event)) return undefined;
	const small = connectWindow && !connectWindow.isDestroyed() && connectWindow.webContents === event.sender ? connectWindow : undefined;
	return ownerOf(event) ?? small?.shell;
};

function listen() {
	ipcMain.handle("shell:state", (event) => {
		const owner = shellOwner(event);
		return owner && (owner.state?.() ?? smallState(owner));
	});
	ipcMain.on("shell:act", (event, name, value) => {
		const owner = shellOwner(event);
		if (!owner) return;
		const report = (error) => {
			if (owner instanceof ServerWindow) return owner.screen({ screen: "welcome", error });
			owner.view = { screen: "connect", error };
			event.sender.send("shell:state", smallState(owner));
		};
		if (name === "connect" && typeof value === "string") {
			void (owner instanceof ServerWindow ? owner.screen({ screen: "busy", title: t("正在连接…") }) : undefined);
			void connectTo(value, report).then(() => {
				// 本机这个窗口只是用来连别处的，收起来
				if (owner === windows.get(LOCAL) && owner.view.screen === "busy") {
					void owner.screen({ screen: "welcome" });
					owner.win.hide();
				}
			});
		} else if (name === "key" && owner === windows.get(LOCAL) && /^[a-z]+$/.test(value?.provider) && typeof value.key === "string") {
			void owner.screen({ screen: "busy", title: t("正在用它问模型一句话…") });
			void local.key(value.provider, value.key).then(() => owner.screen({ screen: "welcome", ready: true }), (err) => owner.screen({ screen: "welcome", error: errorText(err) }));
		} else if (name === "pick" && owner === windows.get(LOCAL)) void pickRepo(owner.win);
		else if (name === "retry" && owner instanceof ServerWindow) void owner.connect();
		else if (name === "log") openLog();
	});
	ipcMain.on("shell:drop", (event, path) => {
		const owner = ownerOf(event);
		if (owner?.server.id === LOCAL && typeof path === "string" && path) void addRepo(path);
	});
	ipcMain.on("page:tell", (event, text) => {
		const owner = ownerOf(event);
		if (!owner?.base || event.senderFrame !== event.sender.mainFrame || event.senderFrame?.origin !== owner.base) return;
		try {
			const note = JSON.parse(text);
			if (note && typeof note === "object") owner.tell(note);
		} catch {
			// 不是约定的格式
		}
	});
}
const smallState = (owner) => ({ ...owner.view, locale: locale(), strings: Object.fromEntries(keys.map((k) => [k, t(k)])) });

// ───────────────────────────── 退出与启动 ─────────────────────────────

/** 先停自己启动的服务再走；终端里启动的那个不归这里管 */
async function leave(then) {
	quitting = true;
	if (local?.owned) await Promise.race([local.stop(), new Promise((done) => setTimeout(done, 20_000))]).catch((err) => log(String(err)));
	then();
}

let asking = false;
app.on("before-quit", (event) => {
	if (quitting) return;
	event.preventDefault();
	if (asking) return;
	asking = true;
	void (async () => {
		const working = local?.owned ? windows.get(LOCAL)?.working ?? 0 : 0;
		if (working && !shuttingDown) {
			const { response } = await message(current().win, { type: "question", message: t("还有 {0} 个任务在做", working), detail: t("退出后它们会停下，下次打开接着做。"), buttons: [t("退出"), t("取消")], defaultId: 1, cancelId: 1 });
			if (response !== 0) return;
		}
		await leave(() => app.quit());
	})().finally(() => { asking = false; });
});
let shuttingDown = false;
for (const signal of ["SIGINT", "SIGTERM"]) process.on(signal, () => { shuttingDown = true; app.quit(); });

app.on("open-url", (event, url) => {
	event.preventDefault();
	if (settings) openLink(url);
	else pendingLinks.push(url);
});
const linkIn = (argv) => argv.find((a) => /^tna:/i.test(a));
app.on("second-instance", (_event, argv) => {
	const link = linkIn(argv);
	if (link) openLink(link);
	else current().show();
});
app.on("activate", () => current().show());
app.on("window-all-closed", () => app.quit());

/** Electron 要等这个文件加载完才会就绪，所以不能在顶层 await */
void app.whenReady().then(async () => {
	setLocale(process.env.TNA_LANG ?? app.getLocale());
	settings = openSettings(join(app.getPath("userData"), "settings.json"));
	updater = createUpdater((state) => {
		refresh();
		if (state.status === "ready" || (state.status === "available" && settings.get("skippedVersion") !== state.version)) {
			settings.set({ skippedVersion: state.version });
			notify(t("有新版本 {0}", state.version), "", () => void offerUpdate());
		}
	});
	if (app.isPackaged) app.setAsDefaultProtocolClient("tna");
	const env = await loginEnv({ execPath: process.execPath });
	local = new LocalServer({ runner: WINDOWS ? wslRunner(cli) : nativeRunner(process.execPath, cli), env: { ...env, TNA_LANG: locale() }, version: bundled(), onLog: log });
	let lastCrash = 0;
	local.on("crash", (code) => {
		log(`local server exited: ${code}`);
		const target = windows.get(LOCAL);
		if (quitting || !target) return;
		// 第一次悄悄拉起来；一分钟内又挂就别反复试了
		if (Date.now() - lastCrash > 60_000) void target.connect();
		else void target.screen({ screen: "error", title: t("本机的 TNA 意外停了"), detail: local.log.split("\n").slice(-8).join("\n") });
		lastCrash = Date.now();
	});
	listen();
	tray = new Tray(asset(MAC ? "trayTemplate.png" : "tray.png"));
	tray.on("click", () => MAC || current().show());
	app.setAboutPanelOptions({ applicationName: "TNA", applicationVersion: app.getVersion(), website: "https://github.com/sundjly/perimeter-agent", copyright: "Apache-2.0" });
	rebuildMenus();

	const hidden = process.argv.includes("--hidden") || (MAC && app.getLoginItemSettings().wasOpenedAtLogin);
	pendingLinks.push(...[linkIn(process.argv)].filter(Boolean));
	// 每台连着的服务器都在后台开着，有事才能提醒
	for (const { id } of settings.get("servers")) serverWindow(id);
	const state = await local.status().catch(() => undefined);
	// 只连别处的人，本机没有配置就不打扰
	if (state?.configured || settings.get("servers").length === 0) serverWindow(LOCAL);
	if (!hidden && pendingLinks.length === 0) current().show();
	for (const link of pendingLinks.splice(0)) openLink(link);
	powerMonitor.on("resume", () => { for (const b of bridges.values()) b.reset(); for (const w of windows.values()) w.retry(); });
	powerMonitor.on("shutdown", () => { shuttingDown = true; app.quit(); });
	updater.watch();
}).catch((err) => {
	dialog.showErrorBox("TNA", String(err?.stack ?? err));
	app.exit(1);
});
