import { initialState, reduce } from "./view-model.js";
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
function node(tag, text, className = "") {
	const element = document.createElement(tag);
	element.textContent = text;
	element.className = className;
	return element;
}
function send(command) { if (ws?.readyState === WebSocket.OPEN) ws.send(JSON.stringify(command)); }
function render(state) {
	$("conn-dot").className = `dot ${connected ? "on" : "off"}`;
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
	for (const approval of state.approvals) {
		const card = node("div", `${labels.pending} · ${approval.actor ?? "用户"}\n${approval.action.tool}: ${approval.action.command ?? approval.action.path ?? ""}\n${approval.reason}\n${Math.max(0, Math.ceil((approval.expiresAt - Date.now()) / 1000))} 秒 · 无人应答按拒绝处理`, "approval pending");
		if (state.role === "approver") for (const decision of ["allow", "deny"]) {
			const button = node("button", labels[decision]);
			button.disabled = !connected || Date.now() >= approval.expiresAt;
			button.onclick = () => send({ type: "approve", approvalId: approval.approvalId, decision });
			card.append(button);
		}
		children.push({ order: Number.MAX_SAFE_INTEGER, element: card });
	}
	for (const error of state.errors) children.push({ order: Number.MAX_SAFE_INTEGER, element: node("div", error, "deny") });
	stream.replaceChildren(...children.sort((a, b) => a.order - b.order).map((item) => item.element));
	$("audit").replaceChildren(...state.audit.map((entry) => node("div", `${entry.at} ${entry.kind} ${entry.actor ?? ""} ${entry.approver ? "审批人 " + entry.approver : ""} ${entry.summary}`, "audit-row")));
	$("audit-count").textContent = `${state.audit.length} 条`;
	$("send").textContent = state.streaming ? labels.queue : labels.send;
	const canExecute = state.role === "owner" || state.role === "editor";
	$("send").disabled = $("input").disabled = !canExecute || !connected;
	$("steer").hidden = !state.streaming || !canExecute;
	$("abort").hidden = !state.streaming || !canExecute;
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
		} else if (frame.control === "error") {
			state = reduce(state, { type: "error", message: frame.message });
			render(state);
		}
	};
	ws.onclose = ({ code }) => {
		connected = false;
		render(state);
		if (code === 4001 || code === 4003) return;
		const delay = Math.min(30000, 1000 * Math.pow(1.5, reconnectAttempts)) + Math.random() * 500;
		reconnectAttempts++;
		setTimeout(connect, delay);
	};
	ws.onerror = () => ws.close();
}
function prompt(type) { const text = $("input").value.trim(); if (!text) return; send({ type, text, requestId: crypto.randomUUID() }); $("input").value = ""; }
$("composer").onsubmit = (event) => { event.preventDefault(); prompt("prompt"); };
$("steer").onclick = () => prompt("steer");
$("abort").onclick = () => send({ type: "abort" });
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
