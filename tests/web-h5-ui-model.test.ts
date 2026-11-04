import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { test } from "node:test";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { labels } from "../web/labels.js";
import { approvalRemaining, canManage, connectionStatus, notifySummary, notifyUi, sessionHref, shortId, titleWithBadge } from "../web/ui-model.js";

/**
 * W8：H5 操作面纯 UI 逻辑的单测。被测对象是 web/ui-model.js —— 无 DOM、无协议依赖，
 * 这些断言全部可以失败：改坏截断/角标/过期判定/模板替换都会在这里红。
 * W8-r2：另补一条源码级接线测试（unshare 按钮存在且取输入值发送）。
 */

test("连接状态文案：已连接 / 重连中 第N次 / 已断开", () => {
	assert.equal(connectionStatus(true, 0, labels), "已连接");
	assert.equal(connectionStatus(true, 5, labels), "已连接", "已连接时不应残留重连计数");
	assert.equal(connectionStatus(false, 0, labels), "连接断开");
	assert.equal(connectionStatus(false, 1, labels), "重连中 第1次");
	assert.equal(connectionStatus(false, 12, labels), "重连中 第12次");
	// 模板占位符缺失要原样暴露，而不是静默吞掉次数
	assert.equal(connectionStatus(false, 3, { connected: "c", disconnected: "d", reconnecting: "no-placeholder" }), "no-placeholder");
});

test("审批倒计时：剩余秒数向上取整、到点即过期", () => {
	const now = 1_000_000;
	assert.deepEqual(approvalRemaining({ expiresAt: now + 4500 }, now), { seconds: 5, expired: false });
	assert.deepEqual(approvalRemaining({ expiresAt: now + 60_000 }, now), { seconds: 60, expired: false });
	// 恰好到点：按拒绝语义即过期，秒数不为负
	assert.deepEqual(approvalRemaining({ expiresAt: now }, now), { seconds: 0, expired: true });
	assert.deepEqual(approvalRemaining({ expiresAt: now - 1 }, now), { seconds: 0, expired: true });
	assert.deepEqual(approvalRemaining({ expiresAt: now - 10_000 }, now), { seconds: 0, expired: true });
});

test("标题角标：有待审批才加前缀，清零还原", () => {
	assert.equal(titleWithBadge("Perimeter Agent", 0), "Perimeter Agent");
	assert.equal(titleWithBadge("Perimeter Agent", 1), "(1) Perimeter Agent");
	assert.equal(titleWithBadge("Perimeter Agent", 12), "(12) Perimeter Agent");
});

test("通知摘要：工具名 + 命令/路径，超长确定性截断", () => {
	assert.equal(notifySummary({ tool: "bash", command: "git push" }), "bash: git push");
	assert.equal(notifySummary({ tool: "write", path: "src/a.ts" }), "write: src/a.ts");
	assert.equal(notifySummary({ tool: "read" }), "read: ");
	const long = "x".repeat(200);
	const cut = notifySummary({ tool: "bash", command: long });
	assert.equal(cut.length, 80, "默认上限 80 字符");
	assert.ok(cut.endsWith("…"), "截断必须带省略号");
	assert.ok(cut.startsWith("bash: "), "截断后仍保留工具名前缀");
	// 上限可调且必须生效
	assert.equal(notifySummary({ tool: "bash", command: long }, 20).length, 20);
});

test("share 控件只对 owner 显示", () => {
	assert.equal(canManage("owner"), true);
	assert.equal(canManage("editor"), false);
	assert.equal(canManage("approver"), false);
	assert.equal(canManage("viewer"), false);
});

test("W8-r2 通知授权状态：granted 加载即启用，default 显示按钮，denied 双否", () => {
	assert.deepEqual(notifyUi("granted"), { enabled: true, showButton: false }, "已授权不显示按钮，否则刷新后无入口/重复入口混乱——启用直接来自既有授权");
	assert.deepEqual(notifyUi("default"), { enabled: false, showButton: true }, "未询问必须由手势触发授权，不能默认启用");
	assert.deepEqual(notifyUi("denied"), { enabled: false, showButton: false }, "被拒后再显示按钮只会误导（浏览器不会再弹）");
	// 缺 permission（环境探测失败兜底）：宁可不用也不误弹
	assert.deepEqual(notifyUi(undefined), { enabled: false, showButton: false });
});

test("W8-r2 owner 可按输入 actor 撤销未连接成员（源码级接线）", () => {
	const REPO = fileURLToPath(new URL("..", import.meta.url));
	const html = readFileSync(join(REPO, "web/index.html"), "utf8");
	assert.match(html, /id="share-unshare"/, "owner 的 actor 输入旁必须有「取消共享」按钮——离线成员不在 participants 里");
	assert.match(html, /<button type="button" id="share-unshare"/, "必须是 type=button，否则默认 submit 会误发 share");
	const js = readFileSync(join(REPO, "web/app.js"), "utf8");
	assert.match(js, /\$\("share-unshare"\)\.onclick/, "按钮必须绑定处理器");
	assert.match(js, /type: "unshare", actor/, "处理器必须发送既有 unshare 命令（协议零新增）");
	// actor 必须来自输入框实际值；handler 块内空输入必须直接 return
	const handler = js.match(/share-unshare"\)\.onclick = \(\) => \{[\s\S]{0,400}?\n\};/);
	assert.ok(handler, "找不到 unshare 处理器块");
	assert.match(handler[0], /\$\("share-actor"\)\.value/, "actor 必须取输入值，不能写死");
	assert.match(handler[0], /if \(!actor\) return/, "空输入不得发送");
	// 负面验证实证过：仅查读了输入值不够，写死 actor 也能蒙混——必须钉住发送用的是变量
	assert.match(handler[0], /send\(\{ type: "unshare", actor \}\)/, "发送必须用输入的 actor 变量");
});

test("会话链接只含 session 参数、无 hash、无凭据", () => {
	const href = sessionHref("https://gw.example.com", "/app/", "sess-abc-123");
	const url = new URL(href);
	assert.deepEqual([...url.searchParams.keys()], ["session"], "除 session 外不得携带任何参数");
	assert.equal(url.searchParams.get("session"), "sess-abc-123");
	assert.equal(url.hash, "", "链接不得夹带 hash（凭据曾从 hash 引导，绝不能抄回来）");
	assert.ok(!/bearer|token|csrf/i.test(href), "链接不得含凭据字样");
	assert.equal(sessionHref("http://127.0.0.1:8787", "/", "s"), "http://127.0.0.1:8787/?session=s");
});

test("sessionId 截断显示", () => {
	assert.equal(shortId("short-id"), "short-id");
	assert.equal(shortId("0123456789ab"), "0123456789ab", "恰好 12 位不截断");
	assert.equal(shortId("0123456789abcd"), "0123456789ab…");
	assert.equal(shortId("0123456789abcdef", 8), "01234567…");
});
