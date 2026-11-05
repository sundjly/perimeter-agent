/** W8：web 操作面的纯 UI 逻辑（无 DOM、无协议依赖），node --test 可直接单测。 */

/** 连接状态文案：connected 优先；断开且浏览器断网（navigator.onLine === false，W10）→「离线」；
 * 断开且已有重连计划 → 「重连中 第{n}次」（text.reconnecting 的 {n} 占位）；否则「已断开」。
 * 文案取自 labels，模块本身不含中文串 */
export function connectionStatus(connected, attempts, text, online = true) {
	if (connected) return text.connected;
	if (!online) return text.offline;
	if (attempts > 0) return text.reconnecting.replace("{n}", String(attempts));
	return text.disconnected;
}

/** 审批倒计时：剩余秒数向上取整且不为负；expired 与「到点即拒」的服务端语义一致（now >= expiresAt） */
export function approvalRemaining(approval, now) {
	const seconds = Math.max(0, Math.ceil((approval.expiresAt - now) / 1000));
	return { seconds, expired: now >= approval.expiresAt };
}

/** 页面不可见时的标题角标：无待审批不角标（可见性判断留在调用方） */
export function titleWithBadge(base, pendingCount) {
	return pendingCount > 0 ? `(${pendingCount}) ${base}` : base;
}

/** 系统通知正文摘要：工具名 + 命令/路径，超长确定性截断（通知是纯文本，textContent 语义） */
export function notifySummary(action, maxLen = 80) {
	const text = `${action.tool}: ${action.command ?? action.path ?? ""}`;
	return text.length > maxLen ? text.slice(0, maxLen - 1) + "…" : text;
}

/** share/unshare 操作面只对 owner 显示。显隐只是 UX，服务端仍是唯一裁决 */
export function canManage(role) {
	return role === "owner";
}

/** W8-r2：通知授权状态 → 提醒是否默认启用、「开启提醒」按钮是否显示（纯函数）。
 * granted：已授权 → 加载即启用（依据既有授权，本页面不再发起新请求，无需新手势），按钮不显示；
 * default：未询问 → 不启用，按钮显示（首次开启必须由用户手势触发 requestPermission）；
 * denied：被拒 → 不启用，按钮隐藏（浏览器不会再弹授权框，显示只会误导） */
export function notifyUi(permission) {
	return { enabled: permission === "granted", showButton: permission === "default" };
}

/** codex round-2 P2：thinking 展开键随消息 id 生命周期迁移（纯函数，返回原集合或
 * 新集合，不改传入）。translate.ts 给每条 assistant 发同一临时 id（"live"），直到
 * message.end 才携带 entryId（view-model 随即把 message.id 换成 entryId）：end 时把
 * 展开键从临时 id 迁到 entryId（生成中展开 → 结束后仍展开）；message.start 时删除
 * 该 id 残留键（下一条 assistant 复用 "live"，不得继承上一条的展开态，新消息默认
 * 折叠）。其余事件原集合返回（渲染热路径不重建集合） */
export function nextThinkingOpen(open, event) {
	if (event.type === "message.start" && open.has(event.messageId)) {
		const next = new Set(open);
		next.delete(event.messageId);
		return next;
	}
	if (event.type === "message.end" && event.entryId !== undefined && open.has(event.messageId)) {
		const next = new Set(open);
		next.delete(event.messageId);
		next.add(event.entryId);
		return next;
	}
	return open;
}

/** 会话链接：只含 ?session=，绝不含凭据（bearer/token 走 Cookie/WS 子协议，不进 URL） */
export function sessionHref(origin, pathname, sessionId) {
	return `${origin}${pathname}?session=${encodeURIComponent(sessionId)}`;
}

/** sessionId 截断显示（状态栏一行放不下完整 id） */
export function shortId(id, max = 12) {
	return id.length > max ? id.slice(0, max) + "…" : id;
}

/** W9：Enter 是否发送（纯函数）。IME 组合中（isComposing）不发送；Shift+Enter 换行；
 * 移动端（pointer: coarse）Enter 换行、按钮发送；非 Enter 一律 false。
 * Esc 中止刻意不做：streaming 时误触中止任务代价大，中止仍走按钮 */
export function enterSends(event, coarse) {
	return event.key === "Enter" && !event.shiftKey && !event.isComposing && !coarse;
}
