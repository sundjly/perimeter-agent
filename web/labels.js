export const labels = { send: "发送", queue: "排队", steer: "插话", abort: "中止", allow: "批准", deny: "拒绝", pending: "需要人工审批", viewer: "只读", connected: "已连接", disconnected: "连接断开", loadOlder: "加载更早", loadOlderTools: "加载更早工具",
	// W8：H5 适配新增文案（app.js 不硬编码中文）
	reconnecting: "重连中 第{n}次", streaming: "生成中", inboxPrefix: "队列", secondsSuffix: "秒", noResponseDeny: "无人应答按拒绝处理", expired: "已过期 · 按拒绝处理", appTitle: "Perimeter Agent", clientsSuffix: "端", unshare: "取消共享",
	// W9：富渲染 / 待发队列 / 滚动跟随
	thinking: "思考过程", copyCode: "复制", copyOutput: "复制输出", jumpNew: "↓ 新消息", pendingSend: "待发送", pendingPrompt: "消息", cancel: "取消", pendingHint: "未连接：消息已暂存在本页内存，刷新即丢失，重连后自动发送", pendingFull: "待发队列已满（32 条上限），请取消部分后再试",
	// S11：服务端已受理、排队等待运行的输入（受理即可见，不等当前任务链跑完）
	queuedMessage: "已受理 · 排队中", queuedMore: "另有 {n} 条排队",
	// W10：PWA 离线外壳（浏览器断网 navigator.onLine === false 且 WS 连不上时状态栏显示）
	offline: "离线",
	// W17：session.end 入口（owner 专属）——二次确认语必须点名不可逆后果（停止执行并删除
	// 工作区 PVC）；终止横幅带服务端关闭原因串（区分「已终止」与「意图未落盘」）
	sessionEndConfirm: "确定结束会话？将停止执行并删除该会话的工作区 PVC，未推送改动不可恢复。此操作不可撤销。",
	sessionEnded: "会话已终止",
	// 页面外壳：index.html 里是同样的中文原文，换语言时按 app.js 的 SHELL_TEXT 改写
	conversation: "对话", audit: "审计日志", auditTab: "审计", collab: "协作", notify: "开启提醒", install: "安装", login: "登录", share: "共享", sessionEnd: "结束会话",
	inputHint: "描述要做的事，例如：修复登录超时的 bug", shareActor: "对方 actor", copyLink: "点按复制会话链接（只含 session 参数，不含凭据）", otherLang: "English",
	user: "用户", assistant: "助手", approver: "审批人", entries: "{n} 条", usage: "token {total} · 缓存 {rate}", clipped: "（已截断）", clippedOf: "（已截断，原始 {n} 字节）", policyDenied: "策略拒绝（{rule}）：{reason}",
	retrying: "模型请求重试", compacting: "压缩上下文" };

const zh = { ...labels };
const en = { send: "Send", queue: "Queue", steer: "Steer", abort: "Stop", allow: "Approve", deny: "Deny", pending: "Needs approval", viewer: "Read-only", connected: "Connected", disconnected: "Disconnected", loadOlder: "Load earlier", loadOlderTools: "Load earlier tools",
	reconnecting: "Reconnecting ({n})", streaming: "Working", inboxPrefix: "Queue", secondsSuffix: "s", noResponseDeny: "denied if nobody answers", expired: "Expired · treated as denied", appTitle: "Perimeter Agent", clientsSuffix: "clients", unshare: "Stop sharing",
	thinking: "Thinking", copyCode: "Copy", copyOutput: "Copy output", jumpNew: "↓ New messages", pendingSend: "To send", pendingPrompt: "Message", cancel: "Cancel", pendingHint: "Not connected: messages are held in this page's memory, are lost on refresh, and send once reconnected", pendingFull: "The send queue is full (32 at most). Cancel some and try again",
	queuedMessage: "Accepted · queued", queuedMore: "{n} more queued", offline: "Offline",
	sessionEndConfirm: "End this session? The agent stops and the session's workspace PVC is deleted. Changes that weren't pushed can't be recovered. This can't be undone.", sessionEnded: "Session ended",
	conversation: "Chat", audit: "Audit log", auditTab: "Audit", collab: "People", notify: "Notify me", install: "Install", login: "Sign in", share: "Share", sessionEnd: "End session",
	inputHint: "Describe what to do, for example: fix the login timeout bug", shareActor: "Their actor", copyLink: "Click to copy the session link (only the session parameter, no credentials)", otherLang: "中文",
	user: "User", assistant: "Assistant", approver: "approved by", entries: "{n} entries", usage: "tokens {total} · cached {rate}", clipped: "(truncated)", clippedOf: "(truncated, {n} bytes in full)", policyDenied: "Blocked by policy ({rule}): {reason}",
	retrying: "Retrying the model request", compacting: "Compacting context" };

/** 网址里 ?lang= 指定的优先，否则跟随浏览器语言 */
export const pickLang = (chosen, preferred) => (chosen === "zh" || chosen === "en" ? chosen : !preferred || /^zh\b/i.test(preferred) ? "zh" : "en");
export function setLang(lang) { Object.assign(labels, lang === "en" ? en : zh); }
/** 把 {n} 这类空填上 */
export const fill = (text, values) => text.replace(/\{(\w+)\}/g, (all, key) => String(values[key] ?? all));
