import { initialState, reduce } from "./view-model.js";
import { approvalRemaining, canManage, connectionStatus, notifySummary, notifyUi, sessionHref, shortId, titleWithBadge } from "./ui-model.js";
import { labels } from "./labels.js";
const $ = (id) => document.getElementById(id);
const params = new URLSearchParams(location.search);
params.delete("bearer");
params.delete("token");
params.delete("actor");
let state = initialState();
let ws;
let connected = false;
// S5e：游标化轻量重连。lastSeq 是客户端最后确认的帧 seq（只在快照基准之后才记，
// 快照覆盖 ≤seq 的全部事件，作为补发基准）；hubEpoch 是服务端 attach 控制帧附带的
// Session 实例标识，变化（网关重启/会话回收重建）即作废旧游标回退全量快照
let lastSeq = null;
let hubEpoch = "";
// W4：与会话绑定的 CSRF 令牌（signed double-submit）；HTTP 侧 WS 握手经 Sec-WebSocket-Protocol
// 携带，不进 URL。网关重启后密钥轮换，因此每次 connect() 重新获取（无会话时 401，忽略即可）。
let csrfToken = "";
const expanded = new Set();
let loadingOlder = false;
let loadingOlderTools = false;
// W8：后台提醒开关。W8-r2：已授权（granted）的浏览器加载即启用（依据既有授权，本页面不再
// 发起新请求所以无需新手势）；仅 default 显示「开启提醒」按钮并在手势中 requestPermission；
// denied / 不支持的环境静默关闭
let notifyEnabled = "Notification" in window ? notifyUi(Notification.permission).enabled : false;

function node(tag, text, className = "") {
	const element = document.createElement(tag);
	element.textContent = text;
	element.className = className;
	return element;
}
function send(command) { if (ws?.readyState === WebSocket.OPEN) ws.send(JSON.stringify(command)); }
function render(state) {
	// W8：状态栏——连接状态文字、agent 阶段/streaming、inbox 队列；streaming 复用 busy 点
	$("conn-dot").className = `dot ${!connected ? "off" : state.streaming ? "busy" : "on"}`;
	$("conn-label").textContent = connectionStatus(connected, reconnectAttempts, labels);
	const phaseText = state.phase || (state.streaming ? labels.streaming : "");
	$("phase-label").hidden = !phaseText;
	$("phase-label").textContent = phaseText;
	$("inbox-count").hidden = !state.inbox.length;
	$("inbox-count").textContent = `${labels.inboxPrefix} ${state.inbox.length}`;
	const supported = "Notification" in window;
	// W8-r2：按钮显隐交给 notifyUi——granted 时 notifyEnabled 已为 true，仅 default 显示
	$("notify").hidden = notifyEnabled || !supported || !notifyUi(Notification.permission).showButton;
	// W8：会话短 id 芯片，点按复制只含 ?session= 的会话链接（sessionHref，无凭据）
	$("session-chip").hidden = !state.sessionId;
	$("session-chip").textContent = shortId(state.sessionId);
	$("model").textContent = `${state.model ?? "—"} · ${state.participants.map((person) => `${person.actor} (${person.role}, ${person.clients})`).join(" · ")} · ${state.sessionId}`;
	$("usage").textContent = `token ${state.usage.total} · 缓存 ${state.usage.cacheHitRate == null ? "—" : (100 * state.usage.cacheHitRate).toFixed(1) + "%"}`;
	const stream = $("stream");
	const children = [];
	// S5a：还有更早的历史时置顶「加载更早」（textContent + onclick，CSP 同源约束不变）
	if (state.history?.cursor) {
		const older = node("button", labels.loadOlder, "ghost");
		older.disabled = !connected || loadingOlder;
		older.onclick = () => {
			if (loadingOlder || !state.history?.cursor) return;
			loadingOlder = true;
			send({ type: "history.page", sessionId: state.sessionId, cursor: state.history.cursor });
			render(state);
		};
		children.push({ order: -Infinity, element: older });
	}
	// S5c：还有更早的工具时置顶「加载更早工具」（与「加载更早」同一渲染纪律：textContent +
	// onclick 属性赋值，不拼 HTML 标记、无内联事件，CSP 约束不变）；排序稳定，紧随历史按钮之后
	if (state.toolsHistory?.cursor) {
		const olderTools = node("button", labels.loadOlderTools, "ghost");
		olderTools.disabled = !connected || loadingOlderTools;
		olderTools.onclick = () => {
			if (loadingOlderTools || !state.toolsHistory?.cursor) return;
			loadingOlderTools = true;
			send({ type: "tools.page", sessionId: state.sessionId, cursor: state.toolsHistory.cursor });
			render(state);
		};
		children.push({ order: -Infinity, element: olderTools });
	}
	for (const message of state.messages) if (message.text || message.thinking) children.push({ order: message.order ?? 0, element: node("div", `${message.actor ?? (message.role === "user" ? "用户" : "助手")}\n${message.text}`, `msg ${message.role}`) });
	for (const tool of state.tools) {
		const card = node("details", "", `tool ${tool.ok === false ? "deny" : "info"}`);
		card.open = expanded.has(tool.callId);
		card.ontoggle = () => { if (card.open) expanded.add(tool.callId); else expanded.delete(tool.callId); };
		// S5b：截断标记走 textContent 拼接（CSP 约束不变）；originalBytes 缺省时只报截断
		const clipNote = tool.truncated ? `\n（已截断${tool.originalBytes ? `，原始 ${tool.originalBytes} 字节` : ""}）` : "";
		card.append(node("summary", `${tool.action.tool}: ${tool.action.command ?? tool.action.path ?? ""}`), node("pre", tool.output + clipNote));
		children.push({ order: tool.order ?? Number.MAX_SAFE_INTEGER, element: card });
	}
	for (const error of state.errors) children.push({ order: Number.MAX_SAFE_INTEGER, element: node("div", error, "deny") });
	stream.replaceChildren(...children.sort((a, b) => a.order - b.order).map((item) => item.element));
	$("audit").replaceChildren(...state.audit.map((entry) => node("div", `${entry.at} ${entry.kind} ${entry.actor ?? ""} ${entry.approver ? "审批人 " + entry.approver : ""} ${entry.summary}`, "audit-row")));
	$("audit-count").textContent = `${state.audit.length} 条`;
	// W8：审批移出消息流，进常驻置顶托盘（窄屏在所有 Tab 上方可见）；倒计时由每秒
	// setInterval 重渲染驱动，过期整卡置灰。按钮显隐只是 UX，服务端仍是唯一裁决
	const tray = $("approval-tray");
	tray.hidden = !state.approvals.length;
	tray.replaceChildren(...state.approvals.map((approval) => {
		const { seconds, expired } = approvalRemaining(approval, Date.now());
		const card = node("div", `${labels.pending} · ${approval.actor ?? "用户"}\n${approval.action.tool}: ${approval.action.command ?? approval.action.path ?? ""}\n${approval.reason}\n${expired ? labels.expired : `${seconds} ${labels.secondsSuffix} · ${labels.noResponseDeny}`}`, `approval pending${expired ? " expired" : ""}`);
		if (state.role === "approver") {
			// W8-r1：按钮独立成行不与倒计时挤在一行；拒绝用 danger 色系与批准区分
			const actions = node("div", "", "approval-actions");
			for (const decision of ["allow", "deny"]) {
				const button = node("button", labels[decision], decision === "deny" ? "danger" : "");
				button.disabled = !connected || expired;
				button.onclick = () => send({ type: "approve", approvalId: approval.approvalId, decision });
				actions.append(button);
			}
			card.append(actions);
		}
		return card;
	}));
	// W8：协作面板——参与者列表；share/unshare 操作面只对 owner 显示（发既有 share/unshare 命令）
	$("share-form").hidden = !canManage(state.role);
	$("participants").replaceChildren(...state.participants.map((person) => {
		const row = node("div", `${person.actor} · ${person.role} · ${person.clients} ${labels.clientsSuffix}`, "participant");
		if (canManage(state.role) && person.role !== "owner") {
			const unshare = node("button", labels.unshare, "ghost small");
			unshare.onclick = () => send({ type: "unshare", actor: person.actor });
			row.append(unshare);
		}
		return row;
	}));
	$("send").textContent = state.streaming ? labels.queue : labels.send;
	const canExecute = state.role === "owner" || state.role === "editor";
	$("send").disabled = $("input").disabled = !canExecute || !connected;
	$("steer").hidden = !state.streaming || !canExecute;
	$("abort").hidden = !state.streaming || !canExecute;
	// W8：页面不可见时标题带待审批角标，可见即清
	document.title = document.hidden && state.approvals.length ? titleWithBadge(labels.appTitle, state.approvals.length) : labels.appTitle;
}
let reconnectAttempts = 0;
async function connect() {
	// 生产页面严禁从 location.search (params) 读取 bearer、token 或 actor！
	// 支持从一次性 hash (#bearer=... 或 #token=...) 引导；读到后立即从地址栏抹除
	const rawHash = location.hash.startsWith("#") ? location.hash.slice(1) : location.hash;
	const hashParams = new URLSearchParams(rawHash);
	const bearer = hashParams.get("bearer") || hashParams.get("token");
	const hashActor = hashParams.get("actor"); // R76-R3：审批人第二窗口以 #actor= 自报身份换 Cookie

	// 抹除地址栏遗留凭据：先清空 hash，且即使地址栏在 search 中误带了 bearer/token/actor 也一并抹除
	const cleanSearch = new URLSearchParams(location.search);
	let searchChanged = false;
	for (const key of ["bearer", "token", "actor"]) {
		if (cleanSearch.has(key)) {
			cleanSearch.delete(key);
			searchChanged = true;
		}
	}
	if (rawHash || searchChanged) {
		const cleanQuery = cleanSearch.toString() ? `?${cleanSearch.toString()}` : "";
		history.replaceState(null, "", location.pathname + cleanQuery);
	}

	let authed = false;
	if (bearer) {
		try {
			// R76-R3：hash 引导 token（及可选 #actor=）经 /auth/session 换同生产形态的会话
			// Cookie（demo 专用路径；production 走 IdP 验签，行为不变）。WS 本体不带凭据。
			const res = await fetch("/auth/session", {
				method: "POST",
				headers: { Authorization: `Bearer ${bearer}`, ...(hashActor ? { "x-demo-actor": hashActor } : {}) },
			});
			authed = res.ok;
		} catch {}
	}
	try {
		const res = await fetch("/auth/csrf");
		if (res.ok) csrfToken = (await res.json()).csrf ?? "";
	} catch {}
	const query = new URLSearchParams();
	const sid = state.sessionId || params.get("session");
	if (sid) query.set("session", sid);
	// S5e：携带最后确认的 seq 与 Hub 标识；服务端内存窗口仍覆盖且权限未变时只补缺失增量，
	// 否则回退全量快照（服务端决定，客户端不能要求无界回放）。首连/游标作废时不携带
	if (sid && lastSeq !== null && hubEpoch) {
		query.set("lastSeq", String(lastSeq));
		query.set("epoch", hubEpoch);
	}
	ws = new WebSocket(`${location.protocol === "https:" ? "wss" : "ws"}://${location.host}/?${query}`, csrfToken ? [csrfToken] : undefined);
	ws.onopen = () => { connected = true; reconnectAttempts = 0; render(state); };
	ws.onmessage = ({ data }) => {
		const frame = JSON.parse(data);
		// S5e：Hub 标识变化（服务端重建会话）→ 旧游标作废，本次连接由服务端回退全量快照
		if (frame.control === "attached") {
			if (frame.epoch !== hubEpoch) { hubEpoch = frame.epoch ?? ""; lastSeq = null; }
			return;
		}
		if (frame.event) {
			state = reduce(state, frame.event);
			// S5e：快照帧重置基准（覆盖 ≤seq 全部事件）；其余帧按序推进游标。
			// 无 seq 的帧（定向错误等）不推进
			if (typeof frame.seq === "number") {
				if (frame.event.type === "session.snapshot") lastSeq = frame.seq;
				else if (lastSeq !== null && frame.seq > lastSeq) lastSeq = frame.seq;
			}
			// S5a/S5c：分页应答（或失败）后恢复按钮；错误也算一次失败尝试，不把按钮卡死
			if (frame.event.type === "history.page" || frame.event.type === "tools.page" || frame.event.type === "error") {
				loadingOlder = false;
				loadingOlderTools = false;
			}
			if (state.sessionId) {
				params.set("session", state.sessionId);
				history.replaceState(null, "", "?" + params.toString());
			}
			render(state);
			// W8：后台新审批 + 已授权提醒 → 系统通知（正文只有工具名与截断摘要，textContent 语义）+ 短振；
			// approve 依然只能人工点按发出，绝不缓存或自动重放
			if (frame.event.type === "approval.request" && document.hidden && notifyEnabled) {
				try { new Notification(labels.pending, { body: notifySummary(frame.event.action), tag: frame.event.approvalId }); } catch {}
				navigator.vibrate?.(150);
			}
		} else if (frame.control === "error") {
			state = reduce(state, { type: "error", message: frame.message });
			render(state);
		}
	};
	ws.onclose = ({ code }) => {
		connected = false;
		// W8：先推进重连计数再渲染，「重连中 第N次」才与计划中的下一次一致；
		// 4001/4003 不再重连，保持「已断开」（延迟基数同旧版 = 断开前已尝试次数）
		if (code !== 4001 && code !== 4003) reconnectAttempts++;
		render(state);
		if (code === 4001 || code === 4003) return;
		const delay = Math.min(30000, 1000 * Math.pow(1.5, reconnectAttempts - 1)) + Math.random() * 500;
		setTimeout(connect, delay);
	};
	ws.onerror = () => ws.close();
}
function prompt(type) { const text = $("input").value.trim(); if (!text) return; send({ type, text, requestId: crypto.randomUUID() }); $("input").value = ""; }
$("composer").onsubmit = (event) => { event.preventDefault(); prompt("prompt"); };
$("steer").onclick = () => prompt("steer");
$("abort").onclick = () => send({ type: "abort" });
// W8：share 表单——owner 给 actor 授角色，发既有 share 命令
$("share-form").onsubmit = (event) => {
	event.preventDefault();
	const actor = $("share-actor").value.trim();
	if (!actor) return;
	send({ type: "share", actor, role: $("share-role").value });
	$("share-actor").value = "";
};
// W8-r2：按输入 actor 直接撤销（离线/未连接成员不在 participants 列表里，
// 只有这条路能撤销其授权）；发既有 unshare 命令，空输入不发，协议零新增
$("share-unshare").onclick = () => {
	const actor = $("share-actor").value.trim();
	if (!actor) return;
	send({ type: "unshare", actor });
	$("share-actor").value = "";
};
// W8：会话链接复制（只含 ?session=，凭据在 Cookie/WS 子协议里，不进 URL）
$("session-chip").onclick = () => {
	navigator.clipboard?.writeText(sessionHref(location.origin, location.pathname, state.sessionId)).catch(() => {});
};
// W8：后台提醒——Notification.requestPermission 必须由用户手势触发（此 onclick 即是）
$("notify").onclick = () => {
	if (!("Notification" in window)) return;
	Notification.requestPermission().then((permission) => {
		if (permission !== "granted") return;
		notifyEnabled = true;
		render(state);
	});
};
document.addEventListener("visibilitychange", () => render(state));
// W8：窄屏（≤720px）Tab 切换「对话/审计/协作」，宽屏三栏并排不响应；审计用 details
// 承载，切过去时展开，避免「切了却什么都没有」
const TABS = ["conversation", "audit", "collab"];
function selectTab(tab) {
	if (tab === "audit") $("audit-pane").open = true;
	for (const name of TABS) {
		$(`tab-${name}`).classList.toggle("active", name === tab);
		$(`${name}-pane`).classList.toggle("active", name === tab);
	}
}
for (const name of TABS) $(`tab-${name}`).onclick = () => selectTab(name);
selectTab("conversation");
// W8：软键盘遮挡的择简方案——visualViewport 高度同步进 body（CSS 基线 100dvh 在 iOS
// 上不随键盘收缩，靠这里收窄）；不支持的环境保持 dvh 基线
if (window.visualViewport) {
	const vv = window.visualViewport;
	const syncViewport = () => { document.body.style.height = `${Math.round(vv.height)}px`; };
	vv.addEventListener("resize", syncViewport);
	syncViewport();
}
setInterval(() => { if (state.approvals.length) render(state); }, 1000);
connect();
window.login = async (bearerToken) => {
	try {
		const res = await fetch("/auth/session", {
			method: "POST",
			headers: { Authorization: `Bearer ${bearerToken}` },
		});
		if (res.ok) {
			reconnectAttempts = 0;
			connect();
			return true;
		}
	} catch {}
	return false;
};
