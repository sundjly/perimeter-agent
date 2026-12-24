import { uuid } from "./browser.js";
import { createApi } from "./api.js";
import { h, icon, visit } from "./dom.js";
import { bindStatic, currentLang, labels, LANGS, onLang, tr } from "./i18n.js";
import { createAttention, createInspection, createLatest, isStale } from "./model.js";
import { createAppearance, MODES, THEMES } from "./appearance.js";
import { createDevices } from "./devices.js";
import { createFocus } from "./focus.js";
import { markHost, tellHost } from "./native.js";
import { createReminders } from "./notify.js";
import { createPush } from "./push.js";
import { createPalette } from "./palette.js";
import { railItems } from "./rail.js";
import { formatHash, parseCommand, parseHash, parseLogin } from "./router.js";
import { createSide } from "./side.js";
import { connectStream } from "./sse.js";
import { createTip } from "./tip.js";
import { delegateBar } from "./views/delegate.js";
import { batchView } from "./views/batch.js";
import { adminView } from "./views/admin.js";
import { cockpitView } from "./views/cockpit.js";
import { contextView } from "./views/context.js";
import { recallView } from "./views/recall.js";
import { contractView } from "./views/contract.js";
import { inboxView } from "./views/inbox.js";
import { cliView } from "./views/cli.js";
import { integrationsView } from "./views/integrations.js";
import { knowledgeView, TAB_LABELS } from "./views/knowledge.js";
import { memoryView } from "./views/memory.js";
import { metricsView } from "./views/metrics.js";
import { observeView } from "./views/observe.js";
import { reviewView } from "./views/review.js";
import { reviewKey } from "./views/review-keys.js";
import { taskView } from "./views/task.js";
import { traceView } from "./views/trace.js";

const VIEWS = { inbox: inboxView, task: taskView, contract: contractView, review: reviewView, context: contextView, recall: recallView, memory: memoryView, cockpit: cockpitView, trace: traceView, observe: observeView, knowledge: knowledgeView, integrations: integrationsView, batch: batchView, metrics: metricsView, admin: adminView, cli: cliView };
const SURFACE = { review: "review", contract: "contract" };
const TITLES = labels({ inbox: "收件箱", memory: "记忆库", cockpit: "驾驶舱", context: "上下文清单", recall: "追回", observe: "运行观测", knowledge: "项目知识", integrations: "集成", batch: "批量审阅", metrics: "度量", admin: "管理", cli: "登录命令行" });
/** 委派框常驻在这些页的底部；其余页的底部留给操作条，按需弹出 */
const DOCKED = ["inbox", "task"];

const $ = (id) => document.getElementById(id);
const drafts = new Map();
const openState = new Map();
const busy = new Set();
const resources = new Map();
const latest = createLatest();
const after = [];
const attention = createAttention(Date.now);

/** 启动链接里带的登录信息。先从地址栏拿掉再做别的：地址会被截图、分享、留在历史里 */
function takeLogin() {
	const link = parseLogin(location.hash);
	if (link) history.replaceState(history.state, "", location.pathname);
	return link;
}
let linkLogin = takeLogin();
// 上一页退出时只留下原因，记在本条历史记录上：不写浏览器存储，也不拼地址跳转
const left = history.state?.signout;
/** 登录前在这一页选的语言；登录后存到服务端 */
let pickedLang = history.state?.lang;
if (left) history.replaceState(pickedLang ? { lang: pickedLang } : null, "");
let me;
let projects = [];
/** 登录前就带着动作打开的（桌面壳菜单、外部链接），登录后再执行 */
let pendingCommand = parseCommand(location.hash);
let route = parseHash(location.hash);
let data;
let loadError = "";
let notice;
let flash;
let flashTimer;
let stream;
let composing = false;
/** 正拖着滑杆或在截图上框选：这时换掉元素，拖动就断了 */
let dragging = false;
let frame = 0;
let reloadTimer;
let refreshTimer;
let sheetOpen = false;
let waitingCount = 0;

const api = createApi({
	fetch: (url, init) => fetch(url, init),
	auth: () => ({ csrfToken: me?.csrfToken }),
	uuid,
	onUnauthenticated: () => signOut(),
});

const ctx = {
	api,
	attention,
	inspection: createInspection(),
	get me() { return me; },
	get projects() { return projects; },
	get route() { return route; },
	get data() { return data; },
	get notice() { return notice; },
	project: (id) => projects.find((p) => p.id === id),
	/** 侧栏读到过的任务才知道标题；更早结束的退回编号 */
	titleOf: (id) => side.titleOf(id) ?? id,
	draft(key, initial) {
		if (!drafts.has(key)) drafts.set(key, initial);
		return drafts.get(key);
	},
	setDraft: (key, value) => drafts.set(key, value),
	clearDraft: (...keys) => keys.forEach((k) => drafts.delete(k)),
	isOpen: (key, fallback = false) => openState.get(key) ?? fallback,
	setOpen(key, value) {
		openState.set(key, value);
		render();
	},
	isBusy: (key) => busy.has(key),
	render,
	reload,
	get sheetOpen() { return sheetOpen; },
	compose,
	closeSheet() {
		sheetOpen = false;
		render();
	},
	/** 收件箱里的条目：审阅页据此知道下一件是哪件 */
	get inbox() { return side.items(); },
	/** 收件箱页读到的内容同时喂给侧栏 */
	shareInbox: (items, digest) => side.setInbox(items, digest),
	go(next) {
		// 刚弹出的提示是说给跳转后的页面看的
		if (flash && Date.now() - flash.at < 1000) flash.carry = true;
		const hash = formatHash(next);
		if (location.hash === hash) void reload();
		else location.hash = hash;
	},
	/** 下一次渲染完成后执行（挂观察器、移动焦点、滚到可见处）；渲染中和操作里都能登记 */
	afterRender: (fn) => after.push(fn),
	say(text, tone = "") {
		flash = { text, tone, at: Date.now() };
		clearTimeout(flashTimer);
		flashTimer = setTimeout(() => {
			flash = undefined;
			renderFlash();
		}, 6000);
		renderFlash();
	},
	/** 只读资源按键缓存；读到后重绘 */
	lazy(key, load) {
		let res = resources.get(key);
		if (!res) {
			const retry = () => {
				resources.delete(key);
				render();
			};
			res = { state: "loading", retry };
			resources.set(key, res);
			load().then(
				(value) => Object.assign(res, { state: "ok", value }),
				(err) => Object.assign(res, { state: "error", error: err.message }),
			).then(render);
		}
		return res;
	},
	forget(prefix) {
		for (const key of resources.keys()) if (key.startsWith(prefix)) resources.delete(key);
	},
	/**
	 * 所有写操作走这里：在途时按钮禁用；409 时重读并说明什么变了，输入保留。
	 * 返回 fn 的结果；失败返回 undefined。
	 */
	async act(key, fn) {
		if (busy.has(key)) return undefined;
		busy.add(key);
		const view = VIEWS[route.view];
		const before = view.snapshot?.(data);
		notice = undefined;
		render();
		try {
			const result = await fn();
			return result ?? true;
		} catch (err) {
			if (err.status === 409) {
				await reload();
				const changes = view.describe?.(before, view.snapshot?.(data)) ?? [];
				notice = { tone: "warn", title: tr`${err.message}。没有执行你的操作。`.replace(tr`。。`, tr`。`), changes, foot: tr`你写的内容还在，核对后再试。` };
			} else {
				ctx.say(err.message ?? tr`操作失败，请重试。`, "bad");
				if (!err.status) console.warn(err);
			}
			return undefined;
		} finally {
			busy.delete(key);
			side.refresh();
			render();
		}
	},
	setNotice(value) {
		notice = value;
		render();
	},
};

async function reload() {
	if (!me) return;
	const current = latest("view");
	const forRoute = route;
	const view = VIEWS[forRoute.view];
	// 本人的操作还在途时发起的重读，带回来的变化是自己造成的
	const own = busy.size > 0;
	try {
		const next = await view.load(ctx, forRoute);
		if (!current()) return;
		if (isStale(data?.version, next?.version)) return;
		const changed = JSON.stringify(next) !== JSON.stringify(data) || loadError !== "";
		if (data !== undefined && changed) view.changed?.(ctx, data, next, own);
		data = next;
		loadError = "";
		if (changed) render();
	} catch (err) {
		if (!current() || err.status === 401) return;
		// 已经有内容时，刷新失败不清空屏幕
		if (data === undefined || err.status === 404) {
			data = undefined;
			loadError = err.status === 404 ? tr`找不到这个对象，或你没有权限查看。` : err.message;
			render();
		} else ctx.say(err.message, "bad");
	}
}

function scheduleReload() {
	side.refresh();
	clearTimeout(reloadTimer);
	reloadTimer = setTimeout(() => (composing ? scheduleReload() : void reload()), 150);
}

/** 下一帧重绘；输入法组字、拖动期间不动 DOM */
function render() {
	if (frame || composing || dragging) return;
	frame = requestAnimationFrame(() => {
		frame = 0;
		if (!composing && !dragging) paint();
	});
}

function paint() {
	const active = document.activeElement;
	const focusKey = active?.dataset?.key;
	const caret = focusKey && typeof active.selectionStart === "number" ? [active.selectionStart, active.selectionEnd] : undefined;
	const scrolls = new Map([...document.querySelectorAll("[data-scroll]")].map((el) => [el.dataset.scroll, [el.scrollLeft, el.scrollTop]]));

	$("shell").hidden = !me;
	$("login").hidden = Boolean(me);
	if (!me) return;
	$("who").textContent = me.actor;
	$("logout").hidden = !me.csrfToken;
	for (const link of document.querySelectorAll("#nav a")) {
		const here = link.dataset.view === route.view;
		// 刚进「更多」里的页面时展开；之后收不收由人
		const fold = here && link.ariaCurrent !== "page" && link.closest("details");
		if (fold) fold.open = true;
		link.ariaCurrent = here ? "page" : "false";
	}
	const docked = DOCKED.includes(route.view);
	const composer = $("delegate");
	composer.hidden = !docked && !sheetOpen;
	composer.className = !docked ? "sheet" : route.view === "task" ? "docked on-task" : "docked";
	composer.replaceChildren(...(composer.hidden ? [] : [delegateBar(ctx)]));
	$("rail").replaceChildren(...railItems(ctx, data));
	setTitle();

	const view = VIEWS[route.view];
	const children = [];
	if (notice) {
		children.push(h("div", { className: `notice ${notice.tone}`, role: "alert" },
			h("strong", null, notice.title),
			notice.changes?.length ? h("ul", null, notice.changes.map((c) => h("li", null, c))) : null,
			notice.foot && h("span", null, notice.foot)));
	}
	if (loadError) {
		children.push(h("div", { className: "notice bad", role: "alert" }, h("strong", null, loadError),
			h("button", { type: "button", className: "btn", on: { click: () => void reload() } }, tr`重试`)));
	} else if (data === undefined) children.push(h("p", { className: "empty" }, tr`读取中…`));
	else children.push(view.render(ctx, data, route));
	$("view").dataset.view = route.view;
	$("view").replaceChildren(...children);
	renderFlash();

	for (const el of document.querySelectorAll("[data-scroll]")) {
		const at = scrolls.get(el.dataset.scroll);
		if (at) [el.scrollLeft, el.scrollTop] = at;
	}
	if (focusKey) {
		const target = document.querySelector(`[data-key="${CSS.escape(focusKey)}"]`);
		if (target) {
			target.focus({ preventScroll: true });
			if (caret && target.setSelectionRange && target.type !== "number") target.setSelectionRange(...caret);
		}
	}
	for (const fn of after.splice(0)) fn();
	tip.refresh();

	// 正在变化的页面自己定多久重读一次；页面不可见时不排，切回来的那次重绘会接上
	clearTimeout(refreshTimer);
	const every = data !== undefined && !loadError && document.visibilityState === "visible" ? view.refresh?.(data) : undefined;
	if (every) refreshTimer = setTimeout(() => void reload().finally(render), every);
}

function renderFlash() {
	const box = $("flash");
	box.textContent = flash?.text ?? "";
	box.className = flash ? `flash show ${flash.tone}` : "flash";
}

/** 离开审阅或契约页时，把没有随操作提交的查看时间记下来 */
function flushAttention(from, init) {
	const ms = attention.take();
	const surface = SURFACE[from.view];
	if (surface && me && ms >= 1000) api.write("/attention", { taskId: from.id, surface, ms }, "POST", init).catch(() => {});
}

/** 丢掉缓存的只读资源；解码过的截图要显式释放 */
function release() {
	for (const res of resources.values()) res.value?.close?.();
	resources.clear();
}

function onRoute() {
	// 已经开着页面时又点了启动链接：换成链接里的人重新登录，整页重来
	const link = takeLogin();
	if (link) {
		void api.login(link.token, link.actor).then(() => location.reload(), (err) => ctx.say(err.message, "bad"));
		return;
	}
	const command = parseCommand(location.hash);
	if (command) {
		// 动作不留在地址里：刷新不该再执行一次
		history.replaceState(history.state, "", formatHash(route));
		if (me) DO[COMMAND_DO[command]]();
		else pendingCommand = command;
		return;
	}
	const next = parseHash(location.hash);
	if (formatHash(next) === formatHash(route)) return;
	flushAttention(route);
	route = next;
	// 提示只属于弹出它的页面
	if (flash?.carry) flash.carry = false;
	else flash = undefined;
	data = undefined;
	loadError = "";
	notice = undefined;
	release();
	window.scrollTo(0, 0);
	sheetOpen = false;
	$("shell").dataset.side = narrow() ? "" : $("shell").dataset.side ?? "";
	render();
	side.render();
	void reload();
}

const narrow = () => window.matchMedia("(max-width: 900px)").matches;
const sideVisible = () => getComputedStyle($("side")).display !== "none";
let wasLive = false;

function toggleSide() {
	$("shell").dataset.side = sideVisible() ? "closed" : "open";
}

function setTitle() {
	const name = TITLES[route.view] ?? data?.task?.title ?? tr`任务`;
	document.title = `${waitingCount ? `(${waitingCount}) ` : ""}${name} · TNA`;
	tellHost({ type: "title", title: name });
}

/** 从任何一页开始交办：常驻的直接聚焦，其余页弹出来 */
function compose() {
	if (!me) return;
	sheetOpen = !DOCKED.includes(route.view);
	if (narrow()) $("shell").dataset.side = "";
	ctx.afterRender(() => document.querySelector(".delegate-text")?.focus());
	render();
}

const side = createSide(ctx, {
	box: $("tasks"),
	count: $("nav-count"),
	onCount: (n) => {
		waitingCount = n;
		setTitle();
		// 装成独立窗口时，数字显示在程序坞或任务栏图标上
		navigator.setAppBadge?.(n).catch(() => {});
		tellHost({ type: "waiting", count: n, working: side.rows().working.length });
	},
	onItems(items) {
		reminders.update(items);
		// 完成卡上的「下一件」跟着收件箱走
		if (document.querySelector("#view .done-card")) render();
	},
});

function paletteEntries() {
	const { needs, working, settled } = side.rows();
	const project = (id) => ctx.project(id)?.name ?? id;
	const tasks = (group, rows) => rows.map((t) => ({ group, title: t.title, hint: `${project(t.project)} · ${t.status}`, keywords: t.id, run: () => ctx.go(t.route) }));
	const page = (view, keywords) => ({ group: tr`页面`, title: TITLES[view], keywords, run: () => ctx.go({ view }) });
	return [
		...tasks(tr`需要你`, needs),
		{ group: tr`操作`, title: tr`交办新任务`, hint: "C", keywords: tr`new compose 委派`, run: compose },
		{ group: tr`操作`, title: tr`记一条记忆`, keywords: tr`memory 规范`, run: () => {
			openState.set("mem:add", true);
			ctx.go({ view: "memory" });
		} },
		{ group: tr`操作`, title: sideVisible() ? tr`收起侧栏` : tr`展开侧栏`, hint: "⌘B", keywords: "sidebar", run: toggleSide },
		{ group: tr`操作`, title: tr`设置`, hint: tr`语言、配色、提醒`, keywords: "settings theme appearance language notification 外观 主题 换肤 语言 提醒", run: () => appearance.open() },
		...Object.entries(THEMES).map(([theme, name]) => ({ group: tr`操作`, quiet: true, title: tr`配色：${name}`, keywords: tr`theme 主题 ${theme}`, run: () => appearance.set({ theme }) })),
		...Object.entries(MODES).map(([mode, name]) => ({ group: tr`操作`, quiet: true, title: tr`深浅：${name}`, keywords: `dark light mode ${mode}`, run: () => appearance.set({ mode }) })),
		...Object.entries(LANGS).map(([lang, name]) => ({ group: tr`操作`, quiet: true, title: tr`语言：${name}`, keywords: `language 语言 english chinese ${lang}`, run: () => appearance.set({ lang }) })),
		page("inbox", tr`inbox 待办`), page("memory", "memory"), page("cockpit", tr`cockpit 指标 花费 授权`), page("observe", tr`observability 观测 延迟 出错 排队 接口`), page("metrics", tr`metrics 指标 基线 趋势 目标`), page("integrations", tr`integrations 集成 github linear webhook 同步`), page("admin", tr`admin 令牌 账单 审计 导出 成员 基线`),
		...Object.entries(TAB_LABELS).map(([tab, name]) => ({ group: tr`页面`, quiet: true, title: tr`项目知识：${name}`, keywords: tr`knowledge ${tab} 模板 导入 技能 策略 校准`, run: () => ctx.go({ view: "knowledge", id: tab }) })),
		...(data?.task ? [{ group: tr`页面`, title: tr`这个任务的链路`, keywords: tr`trace 耗时 步骤`, run: () => ctx.go({ view: "trace", id: data.task.id }) }] : []),
		...tasks(tr`进行中`, working),
		...tasks(tr`已结束`, settled),
	];
}
const palette = createPalette($("palette"), paletteEntries);
const tip = createTip($("tip"));
const reminders = createReminders({ enabled: () => appearance.current.notify, go: ctx.go });
let installPrompt;
window.addEventListener("beforeinstallprompt", (e) => {
	e.preventDefault();
	installPrompt = e;
});
window.addEventListener("appinstalled", () => (installPrompt = undefined));
const install = {
	ready: () => Boolean(installPrompt ?? globalThis.tnaShell?.install),
	home: () => Boolean(globalThis.tnaShell?.install),
	async run() {
		if (globalThis.tnaShell?.install) return globalThis.tnaShell.install((await api.write("/session/web?for=home-screen")).code);
		const prompt = installPrompt;
		installPrompt = undefined;
		await prompt?.prompt();
	},
};
const push = createPush({ api, onOpen(category) {
	if (!me) return;
	ctx.setDraft("inbox:only", category ?? "");
	ctx.go({ view: "inbox", ...(category ? { id: category } : {}) });
} });
bindStatic(document.documentElement);
markHost(document.documentElement);
const appearance = createAppearance($("appearance"), { api, say: ctx.say, root: document.documentElement, preferred: navigator.language, reminders, install, push, focus: createFocus({ api, say: ctx.say }), devices: createDevices({ api, say: ctx.say, me: () => me, isOpen: () => $("appearance").open }) });
if (pickedLang) appearance.preview(pickedLang);

/** 公司账号登录的结果由服务端带在地址上；说完就从地址里拿掉，刷新不再出现 */
const LOGIN_FAILED = labels({
	denied: "你取消了登录，或公司账号没有批准。", expired: "登录过程超时或已经用过，请重新登录。", failed: "登录没有通过校验，请重新登录。",
	unavailable: "暂时连不上公司的登录服务，请稍后重试。", no_tenant: "你的账号没有可访问的团队，请联系管理员。",
});
const loginResult = new URLSearchParams(location.search).get("login");
if (loginResult) history.replaceState(history.state, "", `${location.pathname}${location.hash}`);

/** 没登录时才问：这个站点有没有接公司账号 */
let oidc;
/** 从设备通道进来的只能配对，共享令牌在这里不管用 */
let unpaired = false;
async function offerOidc() {
	if (oidc !== undefined) return;
	oidc = false;
	try {
		const config = await (await fetch("/auth/config", { cache: "no-store" })).json();
		oidc = config.oidc === true;
		unpaired = config.pairing === true;
	} catch {
		// 问不到就只留粘贴凭证那条路
	}
	$("oidc-login").hidden = !oidc;
	$("login-form").hidden = oidc || unpaired;
	$("credential-form").closest("details").hidden = unpaired;
	$("pair-link").hidden = !unpaired;
}
$("pair-link").addEventListener("click", () => visit("/pair"));
// 点的时候再取地址：打开页面后可能换过要去的任务
$("oidc-login").addEventListener("click", () => visit(`/auth/oidc/login?return=${encodeURIComponent(location.hash)}`));

/** 登录前没有个人设置可读，也得能换语言。按钮上写的是要换成的那种语言 */
function syncLoginLang() {
	const next = currentLang() === "zh" ? "en" : "zh";
	$("login-lang").textContent = LANGS[next];
	$("login-lang").lang = next === "zh" ? "zh-CN" : "en";
}
$("login-lang").addEventListener("click", () => {
	pickedLang = currentLang() === "zh" ? "en" : "zh";
	history.replaceState({ ...history.state, lang: pickedLang }, "");
	$("login-error").textContent = "";
	appearance.preview(pickedLang);
});
syncLoginLang();
onLang(() => {
	syncLoginLang();
	setStatus($("conn").dataset.status);
	side.render();
	render();
});

for (const el of document.querySelectorAll("[data-icon]")) el.prepend(icon(el.dataset.icon));
const DO = { side: toggleSide, search: () => palette.toggle(), compose, settings: () => appearance.open(), back: () => history.back(), forward: () => history.forward() };
const COMMAND_DO = { new: "compose", search: "search", settings: "settings" };
for (const el of document.querySelectorAll("[data-do]")) el.addEventListener("click", DO[el.dataset.do]);

function setStatus(status) {
	const el = $("conn");
	el.dataset.status = status;
	el.title = status === "live" ? tr`实时更新中` : tr`连接断开，正在重连`;
	$("conn-text").textContent = status === "live" ? tr`实时` : tr`重连中`;
	$("offline").hidden = status === "live" || !wasLive;
	if (status === "live") wasLive = true;
}

async function start() {
	try {
		me = await api.get("/me");
		[{ projects }] = await Promise.all([api.get("/projects"), appearance.load(pickedLang)]);
	} catch (err) {
		me = undefined;
		if (err.status !== 401) $("login-error").textContent = err.message;
		void offerOidc();
		paint();
		return;
	}
	pickedLang = undefined;
	push.load().catch((err) => err.status !== 401 && console.info(err.message));
	render();
	side.refresh();
	if (pendingCommand) {
		history.replaceState(history.state, "", formatHash(route));
		DO[COMMAND_DO[pendingCommand]]();
		pendingCommand = undefined;
	}
	await reload();
	stream?.stop();
	stream = connectStream({
		open: (since, signal) => api.stream(since, signal),
		onEvent: scheduleReload,
		onReset: () => {
			release();
			scheduleReload();
		},
		onStatus: (status) => {
			setStatus(status);
			// 订阅建立前和断线期间的变化靠一次重读补上
			if (status === "live") scheduleReload();
		},
	});
}

/** 点了退出、服务端还没回话：这时后台请求先收到 401，也算本人退出 */
let leaving = false;

/**
 * 各视图有自己的模块级状态（导出的记忆、已查看记录、批量结果……），逐个清迟早漏掉一个，
 * 在途请求回来还会写回去。整页重来，上一个人的东西一样不留。
 */
function signOut(reason = leaving ? "user" : "expired", away) {
	if (!me) return;
	me = undefined;
	stream?.stop();
	$("shell").hidden = true;
	// 应用里嵌的网页登录过期：由应用拿设备凭证换一个新的
	tellHost({ type: "signed-out", reason });
	// 路由也清掉：下一个人不该落在上一个人看的任务上
	history.replaceState({ signout: reason, lang: currentLang() }, "", location.pathname);
	// 公司账号那边的会话也要退，不然下一个人点一下就又是你
	if (!away || !visit(away)) location.reload();
}

$("logout").addEventListener("click", async () => {
	leaving = true;
	try {
		// 退出之后，这台设备不该再替这个人收推送
		await push.disable();
		const { logoutUrl } = await api.write("/session", undefined, "DELETE");
		signOut("user", logoutUrl);
	} catch (err) {
		if (err.status !== 401) ctx.say(err.message, "bad");
	} finally {
		leaving = false;
	}
});

/** 凭证只用来换会话 cookie，换完就丢：页面里不留，刷新也不用重输 */
async function login(credential, actor, invalid) {
	$("login-error").textContent = "";
	try {
		await api.login(credential, actor);
	} catch (err) {
		$("login-error").textContent = err.status === 401 ? invalid : err.message;
		paint();
		return;
	}
	await start();
}

$("credential-form").addEventListener("submit", (e) => {
	e.preventDefault();
	const credential = $("credential").value.trim();
	$("credential").value = "";
	void login(credential, undefined, tr`凭证无效或已过期。`);
});

$("login-form").addEventListener("submit", (e) => {
	e.preventDefault();
	const token = $("token").value.trim();
	$("token").value = "";
	void login(token, $("actor").value.trim(), tr`访问令牌无效，请重新输入。`);
});

window.addEventListener("hashchange", onRoute);
// 关页面、刷新、跳走时路由不变，看卡的时长在这里补发；keepalive 让请求在页面卸载后仍能送达
window.addEventListener("pagehide", () => flushAttention(route, { keepalive: true }));
document.addEventListener("compositionstart", () => (composing = true));
document.addEventListener("compositionend", () => {
	composing = false;
	render();
});
document.addEventListener("pointerdown", (e) => (dragging = Boolean(e.target.closest?.(".compare-range, .region-layer"))), true);
for (const type of ["pointerup", "pointercancel", "blur"]) {
	window.addEventListener(type, () => {
		if (!dragging) return;
		dragging = false;
		render();
	});
}

const syncActive = () => attention.setActive(document.visibilityState === "visible" && document.hasFocus());
document.addEventListener("visibilitychange", () => {
	syncActive();
	if (document.visibilityState !== "visible") return;
	stream?.kick();
	render();
});
window.addEventListener("focus", syncActive);
window.addEventListener("blur", syncActive);
window.addEventListener("online", () => stream?.kick());
for (const type of ["pointerdown", "keydown", "scroll", "pointermove"]) {
	document.addEventListener(type, () => attention.touch(), { passive: true, capture: true });
}

const typing = (el) => el.matches?.("input, textarea, select");

document.addEventListener("keydown", (e) => {
	if (!me || e.isComposing) return;
	const mod = (e.metaKey || e.ctrlKey) && !e.altKey && !e.shiftKey;
	const key = e.key.toLowerCase();
	if (mod && key === "k") palette.toggle();
	else if (mod && key === "b") toggleSide();
	else if (e.key === "Escape" && sheetOpen && !$("palette").open) ctx.closeSheet();
	else if (key === "c" && !e.metaKey && !e.ctrlKey && !e.altKey && !typing(e.target) && !$("palette").open) compose();
	else return;
	e.preventDefault();
});

/**
 * 决策选项的键盘操作：数字只把焦点移过去，回车才生效 —— 决定不能撤销，按错一个键不该算数。
 * 焦点在哪一条就认哪一条；页面上只有一条决策时不用先选中它。
 */
document.addEventListener("keydown", (e) => {
	if (e.ctrlKey || e.metaKey || e.altKey || typing(e.target)) return;
	const lists = [...document.querySelectorAll("#view .options")];
	const list = document.activeElement?.closest("#view li.item, #view .decision")?.querySelector(".options") ?? (lists.length === 1 ? lists[0] : undefined);
	if (!list) return;
	const options = [...list.querySelectorAll("button")];
	const at = options.indexOf(document.activeElement);
	let next;
	if (/^[1-9]$/.test(e.key)) next = options[Number(e.key) - 1];
	else if (at >= 0 && (e.key === "ArrowDown" || e.key === "ArrowUp")) next = options[at + (e.key === "ArrowDown" ? 1 : -1)];
	if (!next) return;
	next.focus();
	e.preventDefault();
});

/** 审阅页的键盘流，见 views/review-keys.js */
document.addEventListener("keydown", (e) => {
	// 换一件不用等这件读完
	if (route.view !== "review" || (!data && e.key !== "j" && e.key !== "k") || e.ctrlKey || e.metaKey || e.altKey || e.shiftKey || e.isComposing || typing(e.target) || document.querySelector("dialog[open]")) return;
	if (reviewKey(ctx, e.key)) e.preventDefault();
});

/** j / k 在列表行之间移动，Enter 由按钮原生处理 */
document.addEventListener("keydown", (e) => {
	if ((e.key !== "j" && e.key !== "k") || e.ctrlKey || e.metaKey || e.altKey) return;
	if (typing(e.target) || $("palette").open) return;
	const rows = [...document.querySelectorAll("#view [data-row]")];
	if (rows.length === 0) return;
	const at = rows.findIndex((r) => r === document.activeElement || r.closest("li")?.contains(document.activeElement));
	const next = at < 0 ? 0 : Math.max(0, Math.min(rows.length - 1, at + (e.key === "j" ? 1 : -1)));
	rows[next].focus();
	rows[next].scrollIntoView({ block: "nearest" });
	e.preventDefault();
});

// 底部委派框的高度会变，决策卡要停在它上面
new ResizeObserver(([entry]) => {
	document.documentElement.style.setProperty("--dock", `${$("delegate").classList.contains("docked") ? Math.ceil(entry.target.offsetHeight) : 0}px`);
}).observe($("delegate"));

if (loginResult) $("login-error").textContent = LOGIN_FAILED[loginResult] ?? LOGIN_FAILED.failed;
else if (left) $("login-error").textContent = left === "user" ? tr`已退出。` : tr`登录已失效，请重新登录。`;
if (linkLogin) void login(linkLogin.token, linkLogin.actor, tr`这个登录链接已经失效，请重新运行 tna。`);
else void start();
linkLogin = undefined;
