import { initialState, reduce } from "./view-model.js";
import { approvalRemaining, canManage, connectionStatus, enterSends, nextThinkingOpen, notifySummary, notifyUi, sessionHref, shortId, titleWithBadge } from "./ui-model.js";
import { parseRich } from "./rich.js";
import { cancelPending, createFlusher, enqueue, PENDING_FLUSH_BATCH, PENDING_FLUSH_INTERVAL, shouldQueue } from "./pending-queue.js";
import { fill, labels, pickLang, setLang } from "./labels.js";
const $ = (id) => document.getElementById(id);
const params = new URLSearchParams(location.search);
let lang = pickLang(params.get("lang"), navigator.language);
setLang(lang);
// index.html 里写死的文案：元素 id → labels 的键
const SHELL_TEXT = { notify: "notify", install: "install", login: "login", lang: "otherLang", "conversation-title": "conversation", steer: "steer", abort: "abort", "audit-title": "audit", "collab-title": "collab", "share-submit": "share", "share-unshare": "unshare", "session-end": "sessionEnd", "tab-conversation": "conversation", "tab-audit": "auditTab", "tab-collab": "collab", jump: "jumpNew" };
function applyLang() {
	document.documentElement.lang = lang === "zh" ? "zh-CN" : "en";
	for (const [id, key] of Object.entries(SHELL_TEXT)) $(id).textContent = labels[key];
	$("lang").lang = lang === "zh" ? "en" : "zh-CN";
	$("input").placeholder = labels.inputHint;
	$("share-actor").placeholder = labels.shareActor;
	$("session-chip").title = labels.copyLink;
}
applyLang();
params.delete("bearer");
params.delete("token");
params.delete("actor");
let state = initialState();
let ws;
let connected = false;
// W10：浏览器联网状态（navigator.onLine）。断网且 WS 连不上 → 状态栏「离线」；
// online 事件立即重连（只取消计划中的退避定时器，复用既有 connect，不重置其他状态）
let online = navigator.onLine;
// S5e：游标化轻量重连。lastSeq 是客户端最后确认的帧 seq（只在快照基准之后才记，
// 快照覆盖 ≤seq 的全部事件，作为补发基准）；hubEpoch 是服务端 attach 控制帧附带的
// Session 实例标识，变化（网关重启/会话回收重建）即作废旧游标回退全量快照
let lastSeq = null;
let hubEpoch = "";
// W4：与会话绑定的 CSRF 令牌（signed double-submit）；HTTP 侧 WS 握手经 Sec-WebSocket-Protocol
// 携带，不进 URL。网关重启后密钥轮换，因此每次 connect() 重新获取（无会话时 401，忽略即可）。
let csrfToken = "";
const expanded = new Set();
// codex round-1 P2：思考过程手动展开状态按消息 id 记住（同工具卡 expanded 做法），
// 默认折叠只用于首次；thinking delta / 审批倒计时的每秒重渲染不清除用户选择。
// r3 P2：键随 id 生命周期迁移（message.end 固化 entryId、message.start 清复用临时 id
// 残留），迁移纯函数见 ui-model.nextThinkingOpen（onmessage 里 reduce 前调用）
const thinkingOpen = new Set();
let loadingOlder = false;
let loadingOlderTools = false;
// W8：后台提醒开关。W8-r2：已授权（granted）的浏览器加载即启用（依据既有授权，本页面不再
// 发起新请求所以无需新手势）；仅 default 显示「开启提醒」按钮并在手势中 requestPermission；
// denied / 不支持的环境静默关闭
let notifyEnabled = "Notification" in window ? notifyUi(Notification.permission).enabled : false;
// W9：断线待发队列（仅内存，刷新即丢，UI 有提示；approve 绝不入队）。r2：服务端默认
// 每连接 20 条/秒限速（transport.ts DEFAULT_LIMITS，超限 1008 断连且不执行）→ 冲刷
// 分批节流：每 250ms 至多 4 条（远低于限额）；容量上限拒绝入队。r3：冲刷调度提取为
// pending-queue.js 的生产函数 createFlusher（批次/间隔常量同模块导出），app.js 只做
// 接线 —— 行为测试可用假时钟直接驱动生产函数验证真实节流与顺序
let pending = [];
const PENDING_MAX = 32;
const flusher = createFlusher({
	getQueue: () => pending,
	setQueue: (next) => { pending = next; render(state); },
	isOpen: () => ws?.readyState === WebSocket.OPEN,
	send: (entry) => send(entry),
	schedule: (fn, ms) => setTimeout(fn, ms),
	cancel: (handle) => clearTimeout(handle),
	batch: PENDING_FLUSH_BATCH,
	interval: PENDING_FLUSH_INTERVAL,
});
// codex round-1 P1-2：冲刷必须等本连接的恢复同步完成。时序（server.ts，不改它）：
// attach 先同步发 attached 控制帧（2601 行，携带 attach 时刻 session.lastSeq 与 epoch），
// 快照/resume 补发在 session.start() 完成后的异步 then 里（2611-2649 行）—— 旧实现
// 在 onopen（attached 之前）就冲刷，重启恢复场景下受理消息落在首份快照之后且无后续
// 成帧，原页面看不到回流。同步完成的可判定信号：全量路径的 session.snapshot 帧；
// resume 增量补发无结束信号帧，用「帧 seq ≥ attached.lastSeq」判定追平
let synced = false;
let attachTargetSeq = null;
// W9：滚动跟随。距底部 ≤32px 视为在底部，新内容自动跟随；上翻后不打断，内容有增长时
// 显示悬浮「↓ 新消息」按钮
let stickToBottom = true;
let streamSignature = "";
// W17-r1/r2：服务端 4003 关闭原因串的稳定类别（server.ts #handleSessionEndCommand 既有口径，
// 客户端只读、不改服务端行为）：终止失败 =「会话终止未完成…」（终止意图未落盘、工作区
// PVC 保留，重启后按未终止一致态恢复）；终止完成 = 精确「会话已终止」（server.ts 成功收尾
// 唯一原因；终止闸拒绝串「会话已终止（终止中/已终止），拒绝命令…」以其开头但未确认释放，
// r2 起精确匹配、不算完成）；撤权/共享撤销等其余 4003 非终止语义
const SESSION_END_FAILED_PREFIX = "会话终止未完成";
const SESSION_END_OK_REASON = "会话已终止";
// W17：session.end 入口状态。endingSession = 本页已确认发送终止（等待 4003 关闭）；
// sessionEndedReason ≠ "" = 已收到终止结果关闭（横幅常驻）；sessionEndFailed = 该
// 结果是失败（原因串原样展示，非完成态）。r1：区分「已请求终止」与「终止完成」——
// 只有服务端明确成功（4003 +「会话已终止」）才算终止完成，失败原因如实透传不冠成功语
let endingSession = false;
let sessionEndedReason = "";
let sessionEndFailed = false;

function node(tag, text, className = "") {
	const element = document.createElement(tag);
	element.textContent = text;
	element.className = className;
	return element;
}
// W9：把解析器输出的 token 树组装进 DOM —— 全部 createElement + textContent，
// token 不含任何标记语义，恶意输入只能以文本形态出现
function appendSpans(container, spans) {
	for (const span of spans) {
		if (span.kind === "bold") container.append(node("strong", span.text));
		else if (span.kind === "code") container.append(node("code", span.text));
		else container.append(document.createTextNode(span.text));
	}
}
function appendRich(container, blocks) {
	for (const block of blocks) {
		if (block.kind === "code") {
			const wrap = node("div", "", "codeblock");
			const head = node("div", "", "codeblock-head");
			const lang = node("span", block.lang, "codeblock-lang");
			lang.hidden = !block.lang;
			const copy = node("button", labels.copyCode, "ghost small");
			copy.type = "button";
			copy.onclick = () => navigator.clipboard?.writeText(block.text).catch(() => {});
			head.append(lang, copy);
			const pre = node("pre", "", "");
			pre.append(node("code", block.text));
			wrap.append(head, pre);
			container.append(wrap);
		} else if (block.kind === "list") {
			const list = document.createElement(block.ordered ? "ol" : "ul");
			for (const item of block.items) {
				const li = document.createElement("li");
				appendSpans(li, item.spans);
				list.append(li);
			}
			container.append(list);
		} else {
			const p = document.createElement("p");
			block.lines.forEach((spans, index) => {
				if (index) p.append(document.createElement("br"));
				appendSpans(p, spans);
			});
			container.append(p);
		}
	}
}
const clipText = (bytes) => (bytes ? fill(labels.clippedOf, { n: bytes }) : labels.clipped);
function send(command) { if (ws?.readyState === WebSocket.OPEN) ws.send(JSON.stringify(command)); }
function render(state) {
	// W8：状态栏——连接状态文字、agent 阶段/streaming、inbox 队列；streaming 复用 busy 点
	$("conn-dot").className = `dot ${!connected ? "off" : state.streaming ? "busy" : "on"}`;
	$("conn-label").textContent = connectionStatus(connected, reconnectAttempts, labels, online);
	const phaseText = (state.phaseKind && labels[state.phaseKind]) || state.phase || (state.streaming ? labels.streaming : "");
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
	$("usage").textContent = fill(labels.usage, { total: state.usage.total, rate: state.usage.cacheHitRate == null ? "—" : `${(100 * state.usage.cacheHitRate).toFixed(1)}%` });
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
	for (const message of state.messages) {
		if (!message.text && !message.thinking) continue;
		const card = node("div", "", `msg ${message.role}`);
		card.append(node("span", message.actor ?? (message.role === "user" ? labels.user : labels.assistant), "who"));
		// W9：thinking 非空 → 「思考过程」折叠；codex round-1 P2：手动展开态按消息 id
		// 记住（thinkingOpen），重渲染不清除，默认折叠只用于首次
		if (message.thinking) {
			const thinking = node("details", "", "thinking-box");
			thinking.open = thinkingOpen.has(message.id);
			thinking.ontoggle = () => { if (thinking.open) thinkingOpen.add(message.id); else thinkingOpen.delete(message.id); };
			thinking.append(node("summary", labels.thinking), node("div", message.thinking, "thinking"));
			card.append(thinking);
		}
		appendRich(card, parseRich(message.text));
		children.push({ order: message.order ?? 0, element: card });
	}
	for (const tool of state.tools) {
		const card = node("details", "", `tool ${tool.ok === false ? "deny" : "info"}`);
		card.open = expanded.has(tool.callId);
		card.ontoggle = () => { if (card.open) expanded.add(tool.callId); else expanded.delete(tool.callId); };
		// S5b：截断标记走 textContent 拼接（CSP 约束不变）；originalBytes 缺省时只报截断
		const clipNote = tool.truncated ? `\n${clipText(tool.originalBytes)}` : "";
		// W9：展开态输出区带「复制输出」（失败静默）；长输出 pre 横向滚动不撑破窄屏
		const copy = node("button", labels.copyOutput, "ghost small");
		copy.type = "button";
		copy.onclick = () => navigator.clipboard?.writeText(tool.output).catch(() => {});
		const body = node("div", "", "tool-body");
		body.append(node("pre", tool.output + clipNote), copy);
		card.append(node("summary", `${tool.action.tool}: ${tool.action.command ?? tool.action.path ?? ""}`), body);
		children.push({ order: tool.order ?? Number.MAX_SAFE_INTEGER, element: card });
	}
	for (const error of state.errors) children.push({ order: Number.MAX_SAFE_INTEGER, element: node("div", error, "deny") });
	// S11：服务端已受理、排队等待运行的输入（带 text 时渲染卡片；与快照/inbox.update 同源，
	// 刷新或重连后仍在）。textContent 渲染，CSP 约束不变
	for (const item of state.inbox) {
		if (!item.text) continue;
		const clipNote = item.truncated ? clipText(item.originalBytes) : "";
		const card = node("div", `${labels.queuedMessage}${item.actor ? " · " + item.actor : ""} · ${item.mode === "steer" ? labels.steer : labels.pendingPrompt}\n${item.text}${clipNote}`, "msg queued");
		children.push({ order: Number.MAX_SAFE_INTEGER, element: card });
	}
	// S11 r1：出口预算——服务端只随队列前 8 条下发文本预览，其余只带计数，用一条灰提示卡说明
	const queuedBare = state.inbox.filter((item) => !item.text).length;
	if (queuedBare) children.push({ order: Number.MAX_SAFE_INTEGER, element: node("div", labels.queuedMore.replace("{n}", String(queuedBare)), "msg queued") });
	// W17-r1：终止结果横幅（textContent 渲染，常驻）：成功 =「会话已终止」（服务端
	// 已确认完成）；失败 = 服务端原因串原样（以「会话终止未完成」开头，PVC 保留、非完成态）
	if (sessionEndedReason) children.push({ order: -Infinity, element: node("div", sessionEndFailed ? sessionEndedReason : labels.sessionEnded, "deny") });
	// W9：断线待发队列灰卡（仅内存；可单条取消；只可能是 prompt/steer）
	if (pending.length) {
		children.push({ order: Number.MAX_SAFE_INTEGER, element: node("div", labels.pendingHint, "pending-hint") });
		// W9-r2：容量上限提示（拒绝入队时输入保留，提示随满队列常驻显示）
		if (pending.length >= PENDING_MAX) children.push({ order: Number.MAX_SAFE_INTEGER, element: node("div", labels.pendingFull, "deny") });
		for (const entry of pending) {
			// W9-r1：标题语义化（prompt=消息/steer=插话）；正文与「取消」分属 flex 子项，不再内联拼接挤压正文
			const card = node("div", "", "msg pending-send");
			const text = node("div", `${labels.pendingSend} · ${entry.type === "steer" ? labels.steer : labels.pendingPrompt}\n${entry.text}`, "pending-text");
			const cancel = node("button", labels.cancel, "ghost small");
			cancel.type = "button";
			cancel.onclick = () => { pending = cancelPending(pending, entry.requestId); render(state); };
			card.append(text, cancel);
			children.push({ order: Number.MAX_SAFE_INTEGER, element: card });
		}
	}
	stream.replaceChildren(...children.sort((a, b) => a.order - b.order).map((item) => item.element));
	$("audit").replaceChildren(...state.audit.map((entry) => node("div", `${entry.at} ${entry.kind} ${entry.actor ?? ""} ${entry.approver ? `${labels.approver} ${entry.approver}` : ""} ${entry.summary}`, "audit-row")));
	$("audit-count").textContent = fill(labels.entries, { n: state.audit.length });
	// W8：审批移出消息流，进常驻置顶托盘（窄屏在所有 Tab 上方可见）；倒计时由每秒
	// setInterval 重渲染驱动，过期整卡置灰。按钮显隐只是 UX，服务端仍是唯一裁决
	const tray = $("approval-tray");
	tray.hidden = !state.approvals.length;
	tray.replaceChildren(...state.approvals.map((approval) => {
		const { seconds, expired } = approvalRemaining(approval, Date.now());
		const card = node("div", `${labels.pending} · ${approval.actor ?? labels.user}\n${approval.action.tool}: ${approval.action.command ?? approval.action.path ?? ""}\n${approval.reason}\n${expired ? labels.expired : `${seconds} ${labels.secondsSuffix} · ${labels.noResponseDeny}`}`, `approval pending${expired ? " expired" : ""}`);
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
	// W17：结束会话入口——owner 专属（canManage 同款判定，显隐只是 UX，服务端仍唯一裁决），断连即禁用
	$("session-end").hidden = !canManage(state.role) || !state.sessionId;
	$("session-end").disabled = !connected;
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
	// W9：断线不再禁用输入 —— 提交会进本页待发队列（approve/abort 等仍只在连接时可用）
	$("send").disabled = $("input").disabled = !canExecute;
	$("steer").hidden = !state.streaming || !canExecute;
	$("abort").hidden = !state.streaming || !canExecute;
	// W8：页面不可见时标题带待审批角标，可见即清
	document.title = document.hidden && state.approvals.length ? titleWithBadge(labels.appTitle, state.approvals.length) : labels.appTitle;
	// W9：滚动跟随 —— 在底部则贴底且隐藏「↓ 新消息」；不在底部且内容有增长才亮按钮。
	// 签名含 pending（本地队列变化不经过服务端事件）
	// S11：签名含 queued 卡（inbox 带 text 的条目变化同样经过服务端事件，纳入增长判定）
	const signature = `${state.messages.length}:${state.tools.length}:${state.errors.length}:${pending.length}:${state.inbox.length}:${state.messages.reduce((n, m) => n + m.text.length + m.thinking.length, 0) + state.tools.reduce((n, t) => n + t.output.length, 0) + state.inbox.reduce((n, item) => n + (item.text?.length ?? 0), 0)}`;
	const grew = signature !== streamSignature;
	streamSignature = signature;
	if (stickToBottom) {
		stream.scrollTop = stream.scrollHeight;
		$("jump").hidden = true;
	} else if (grew) $("jump").hidden = false;
}
let reconnectAttempts = 0;
// W10：退避重连定时器句柄 —— online 事件立即重连时取消计划中的下一次（reconnectAttempts
// 不动，保持既有退避语义）；正常触发时自清
let reconnectTimer = null;
function fireConnect() {
	reconnectTimer = null;
	connect();
}
// codex round-1 P1-1：冲刷经生产调度 createFlusher（见 pending-queue.js：分批节流、
// 逐条核对 OPEN、只有真正 send 出去的条目才出队）。原 requestId 原样重发安全：服务端
// S3b 幂等账本对同 actor+requestId 重发固定拒绝且不重复生成
// codex round-1 P1-2：本连接的快照/增量同步完成（见 synced 处时序注释）才首次冲刷
function completeSync() {
	if (synced) return;
	synced = true;
	if (pending.length) flusher.flush();
}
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
		// 没登录且网关配了企业登录时给出入口（桌面壳菜单里的「登录」是同一个地址）
		$("login").hidden = !(res.status === 401 && res.headers?.get("x-login") === "oidc");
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
	ws.onopen = () => {
		connected = true;
		reconnectAttempts = 0;
		// codex round-1 P1-2：连接打开 ≠ 可以冲刷 —— attached/快照/增量补发尚未到达，
		// 等 completeSync（flusher.flush 由它触发）；中途 send 抛错或断线余量保留在队列
		synced = false;
		attachTargetSeq = null;
		render(state);
	};
	ws.onmessage = ({ data }) => {
		const frame = JSON.parse(data);
		// S5e：Hub 标识变化（服务端重建会话）→ 旧游标作废，本次连接由服务端回退全量快照
		if (frame.control === "attached") {
			if (frame.epoch !== hubEpoch) { hubEpoch = frame.epoch ?? ""; lastSeq = null; }
			// codex round-1 P1-2：记录 attach 时刻的服务端 lastSeq 作为 resume 补发追平判定；
			// 服务端无新事件可补（attachTargetSeq ≤ 已有 lastSeq）时不会再有帧到达，直接视为同步完成
			attachTargetSeq = typeof frame.lastSeq === "number" ? frame.lastSeq : null;
			if (!synced && attachTargetSeq !== null && lastSeq !== null && attachTargetSeq <= lastSeq) completeSync();
			return;
		}
		if (frame.event) {
			// r3 P2：thinking 展开键随消息 id 生命周期迁移（"live" → entryId 固化、复用
			// 临时 id 不继承上一条），必须在 reduce 前 —— reduce 的 message.end 会把 id 换成 entryId
			const migrated = nextThinkingOpen(thinkingOpen, frame.event);
			if (migrated !== thinkingOpen) { thinkingOpen.clear(); for (const id of migrated) thinkingOpen.add(id); }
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
			// codex round-1 P1-2：全量快照 = 本连接同步完成；resume 增量补发无结束信号帧，
			// 收到 seq ≥ attach 时刻 lastSeq 的帧即追平。同步完成后才开始冲刷待发队列
			if (!synced) {
				if (frame.event.type === "session.snapshot") completeSync();
				else if (attachTargetSeq !== null && typeof frame.seq === "number" && frame.seq >= attachTargetSeq) completeSync();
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
			// W17-r1：服务端错误帧（如终止释放失败回执）= 本页终止请求已得到答复，清等待标记
			//（否则后续无关 4003 关闭会被旧标记误判为终止结果）
			endingSession = false;
			state = reduce(state, { type: "error", message: frame.message });
			render(state);
		}
	};
	ws.onclose = ({ code, reason }) => {
		connected = false;
		synced = false;
		attachTargetSeq = null;
		flusher.cancel();
		// W17-r1/r2：区分「已请求终止」与「终止完成」，类别取 server.ts 既有 4003 原因串：
		//「会话终止未完成…」= 意图写失败（PVC 保留，如实显示失败原因）；「会话已终止」=
		// 服务端确认完成的精确收尾原因（r2：精确匹配 —— 终止闸拒绝串以其开头但释放未确认，
		// 不得当完成，按既有「已断开」语义）；其余 4003（撤权/共享撤销）与其余关闭码保持
		// 既有「已断开」语义。等待标记随任何关闭一并清除 —— 只对紧随其后的终止结果关闭有效
		sessionEndedReason = "";
		sessionEndFailed = false;
		if (code === 4003 && endingSession) {
			const reasonText = String(reason ?? "");
			if (reasonText.startsWith(SESSION_END_FAILED_PREFIX)) {
				sessionEndedReason = reasonText;
				sessionEndFailed = true;
			} else if (reasonText === SESSION_END_OK_REASON) {
				sessionEndedReason = reasonText;
			}
		}
		endingSession = false;
		// W8：先推进重连计数再渲染，「重连中 第N次」才与计划中的下一次一致；
		// 4001/4003 不再重连，保持「已断开」（延迟基数同旧版 = 断开前已尝试次数）
		if (code !== 4001 && code !== 4003) reconnectAttempts++;
		render(state);
		if (code === 4001 || code === 4003) return;
		const delay = Math.min(30000, 1000 * Math.pow(1.5, reconnectAttempts - 1)) + Math.random() * 500;
		reconnectTimer = setTimeout(fireConnect, delay);
	};
	ws.onerror = () => ws.close();
}
// W9：断线时 prompt/steer 进内存待发队列（锁定创建时的原 requestId，UI 显示灰卡可单条取消）；
// approve 绝不走此路径 —— 托盘按钮断线即禁用，队列模块也拒收。
// r3 P1：仅 connected && synced && 队列为空才直发，否则一律追加队尾，经同一同步门
// （completeSync）与节流路径发送 —— 两批之间/onopen 后快照前的新提交都排在旧待发之后，
// 不再绕过同步门插队
function prompt(type) {
	const text = $("input").value.trim();
	if (!text) return;
	const command = { type, text, requestId: crypto.randomUUID() };
	if (!shouldQueue({ connected, synced, queueLength: pending.length })) send(command);
	else if (pending.length >= PENDING_MAX) return; // W9-r2：队列已满拒绝入队，输入保留可重试（提示行随满队列显示）
	else {
		pending = enqueue(pending, command);
		render(state);
	}
	$("input").value = "";
}
$("composer").onsubmit = (event) => { event.preventDefault(); prompt("prompt"); };
$("steer").onclick = () => prompt("steer");
$("abort").onclick = () => send({ type: "abort" });
// W9：桌面 Enter 发送 / Shift+Enter 换行；IME 组合中不发送；移动端（pointer: coarse）
// Enter 换行、按钮发送。Esc 刻意不做中止：streaming 时误触代价大，中止仍走按钮
$("input").addEventListener("keydown", (event) => {
	if (enterSends(event, matchMedia("(pointer: coarse)").matches)) {
		event.preventDefault();
		prompt("prompt");
	}
});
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
	// W17：session.end 入口（owner 专属，协议面 W16 已交付）。二次确认必须说明不可逆后果
//（停止执行并删除工作区 PVC）；发送后服务端以 4003 关闭该会话全部连接（onclose 里凭
// endingSession 与关闭原因串类别识别终止结果并展示横幅），释放失败走既有 error 帧渲染（重发可重试）
$("session-end").onclick = () => {
	if (!connected || !window.confirm(labels.sessionEndConfirm)) return;
	endingSession = true;
	send({ type: "session.end" });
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
// W9：滚动跟随与「↓ 新消息」
$("jump").textContent = labels.jumpNew;
// 选择写在网址里（web/ 不写浏览器存储）：刷新、收藏后还在，也不影响离线打开
$("lang").onclick = () => {
	lang = lang === "zh" ? "en" : "zh";
	setLang(lang);
	const url = new URL(location.href);
	url.searchParams.set("lang", lang);
	history.replaceState(null, "", url.pathname + url.search);
	applyLang();
	render(state);
};
$("jump").onclick = () => {
	stickToBottom = true;
	$("jump").hidden = true;
	$("stream").scrollTop = $("stream").scrollHeight;
};
$("stream").addEventListener("scroll", () => {
	stickToBottom = $("stream").scrollTop + $("stream").clientHeight >= $("stream").scrollHeight - 32;
	if (stickToBottom) $("jump").hidden = true;
});
// W8：软键盘遮挡的择简方案——visualViewport 高度同步进 body（CSS 基线 100dvh 在 iOS
// 上不随键盘收缩，靠这里收窄）；不支持的环境保持 dvh 基线
if (window.visualViewport) {
	const vv = window.visualViewport;
	const syncViewport = () => { document.body.style.height = `${Math.round(vv.height)}px`; };
	vv.addEventListener("resize", syncViewport);
	syncViewport();
}
// W10：Service Worker（可安装 + 离线外壳）。sw.js 是 ES module（import sw-policy 的
// 纯函数），注册必须带 type: "module"（Chrome 91+/Firefox 99+/Safari 15+，现代浏览器
// 均支持）。仅 https 或 localhost 属 secure context（浏览器行为，如实记录）；注册失败
// 静默 —— 无 SW 只影响离线与安装，不影响在线功能
navigator.serviceWorker?.register("/sw.js", { type: "module" }).catch(() => {});
// W10：断网/恢复。断网立即把状态栏置「离线」；恢复时取消计划中的退避重连、立即重连
addEventListener("offline", () => { online = false; render(state); });
addEventListener("online", () => {
	online = true;
	render(state);
	// 连接已建立或正在握手时无需动作；否则取消计划中的退避定时器立即重连
	if (connected || ws?.readyState === WebSocket.CONNECTING) return;
	if (reconnectTimer) { clearTimeout(reconnectTimer); reconnectTimer = null; }
	connect();
});
// W10：安装提示。beforeinstallprompt 到达且非 standalone 才显示；prompt() 必须由用户手势
// 触发（此 onclick 即是）；已安装（display-mode: standalone）永远不显示
let deferredInstall = null;
addEventListener("beforeinstallprompt", (event) => {
	event.preventDefault();
	if (matchMedia("(display-mode: standalone)").matches) return;
	deferredInstall = event;
	$("install").hidden = false;
});
$("install").onclick = () => {
	if (!deferredInstall) return;
	deferredInstall.prompt().catch(() => {});
	deferredInstall = null;
	$("install").hidden = true;
};
addEventListener("appinstalled", () => { deferredInstall = null; $("install").hidden = true; });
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
