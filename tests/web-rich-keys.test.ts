import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { test } from "node:test";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { enterSends, nextThinkingOpen } from "../web/ui-model.js";
import { initialState, reduce } from "../web/view-model.js";

/**
 * W9：快捷键纯函数单测 + 源码级接线守卫（滚动跟随 / 待发卡 / 富渲染接线）。
 */

test("enterSends：桌面 Enter 发送，Shift+Enter/IME/移动端/非 Enter 都不发送", () => {
	const key = (overrides: object) => ({ key: "Enter", shiftKey: false, isComposing: false, ...overrides });
	assert.equal(enterSends(key({}), false), true, "桌面普通 Enter 发送");
	assert.equal(enterSends(key({ shiftKey: true }), false), false, "Shift+Enter 换行不发送");
	assert.equal(enterSends(key({ isComposing: true }), false), false, "IME 组合中不发送");
	assert.equal(enterSends(key({}), true), false, "移动端（pointer: coarse）Enter 换行，按钮发送");
	assert.equal(enterSends({ key: "Escape", shiftKey: false, isComposing: false }, false), false, "非 Enter 一律 false");
});

test("接线（源码级）：keydown 走 enterSends，带 IME 与 coarse 分支，且不含中止", () => {
	const REPO = fileURLToPath(new URL("..", import.meta.url));
	const js = readFileSync(join(REPO, "web/app.js"), "utf8");
	const handler = js.match(/addEventListener\("keydown"[\s\S]*?\n\}\);/);
	assert.ok(handler, "找不到输入框 keydown 处理器");
	assert.match(handler[0], /enterSends\(/, "必须经纯函数 enterSends 判定");
	assert.match(handler[0], /\(pointer: coarse\)/, "必须探测移动端指针类型");
	assert.ok(!/abort/.test(handler[0]), "keydown 刻意不做 Esc/任何键中止 —— streaming 误触代价大，中止仍走按钮");
});

test("接线（源码级）：断线待发与单条取消走纯队列函数", () => {
	const REPO = fileURLToPath(new URL("..", import.meta.url));
	const js = readFileSync(join(REPO, "web/app.js"), "utf8");
	const promptFn = js.match(/function prompt\(type\) \{[\s\S]*?\n\}/);
	assert.ok(promptFn, "找不到 prompt 提交函数");
	// r3 P1：仅 connected && synced && 队列为空才直发，否则追加队尾（经同一同步门与节流路径）
	assert.match(promptFn[0], /if \(!shouldQueue\(\{ connected, synced, queueLength: pending\.length \}\)\) send\(command\);/, "直发必须且只能经过 shouldQueue 同步门");
	assert.match(promptFn[0], /pending = enqueue\(pending, command\)/, "入队分支进待发队列（含在线未同步/队列非空场景）");
	assert.match(js, /pending = cancelPending\(pending, entry\.requestId\)/, "取消必须按条目自己的 requestId");
	// W9-r1：待发卡标题语义化（prompt=消息/steer=插话），文案进 labels；正文与「取消」分属 flex 子项
	assert.match(js, /entry\.type === "steer" \? labels\.steer : labels\.pendingPrompt/, "待发卡标题：prompt=消息、steer=插话");
	assert.match(readFileSync(join(REPO, "web/labels.js"), "utf8"), /pendingPrompt: "消息"/, "labels 必须提供 pendingPrompt 文案");
	assert.match(js, /card\.append\(text, cancel\)/, "取消按钮与正文分属 flex 子项（不内联拼接挤压正文）");
	// 断线不再禁用输入（否则待发队列无入口）；禁用只由角色决定
	assert.match(js, /\$\("send"\)\.disabled = \$\("input"\)\.disabled = !canExecute;/, "发送/输入只受角色限制");
});

test("接线（源码级）：消息富渲染与 thinking 折叠的 DOM 组装", () => {
	const REPO = fileURLToPath(new URL("..", import.meta.url));
	const js = readFileSync(join(REPO, "web/app.js"), "utf8");
	const html = readFileSync(join(REPO, "web/index.html"), "utf8");
	assert.match(js, /appendRich\(card, parseRich\(message\.text\)\)/, "消息文本必须经解析器 token 树组装");
	assert.match(js, /message\.thinking/, "thinking 非空必须渲染");
	assert.match(js, /node\("details", "", "thinking-box"\)/, "thinking 必须用 details 承载");
	// codex round-1 P2：手动展开态按消息 id 记住（同工具卡 expanded 集合做法），重渲染不清除；
	// 默认折叠只用于首次 —— open 初值来自集合而非恒 false，ontoggle 双向回写
	assert.match(js, /const thinkingOpen = new Set\(\);/, "必须有 thinking 展开状态集合");
	assert.match(js, /thinking\.open = thinkingOpen\.has\(message\.id\)/, "展开态初值必须来自按消息 id 的集合（非恒 false）");
	assert.match(js, /if \(thinking\.open\) thinkingOpen\.add\(message\.id\); else thinkingOpen\.delete\(message\.id\);/, "ontoggle 必须双向回写展开状态");
	// r3 P2：展开键随 id 生命周期迁移必须在 onmessage 里、reduce 之前做
	// （translate.ts 每条 assistant 临时 id 都是 "live"，reduce 的 message.end 把 id 换成 entryId）
	assert.match(js, /const migrated = nextThinkingOpen\(thinkingOpen, frame\.event\);/, "onmessage 必须迁移 thinking 展开键");
	assert.ok(js.indexOf("nextThinkingOpen(thinkingOpen, frame.event)") < js.indexOf("state = reduce(state, frame.event)"), "迁移必须先于 reduce（否则 entryId 已替换，找不到临时键）");
	assert.match(js, /card\.open = expanded\.has\(tool\.callId\)/, "工具卡 expanded 集合做法保持不变");
	assert.match(js, /navigator\.clipboard\?\.writeText\(tool\.output\)/, "工具卡必须有复制输出按钮");
	assert.match(js, /navigator\.clipboard\?\.writeText\(block\.text\)/, "代码块必须有复制按钮");
	assert.match(html, /id="jump"/, "必须有 ↓ 新消息 悬浮按钮");
	assert.match(js, /stickToBottom/, "必须有滚动跟随状态");
});

test("thinking 展开键随 id 生命周期：生成中展开 → end 固化仍展开 → 下一条 live 默认折叠", () => {
	// 生成中：assistant 临时 id（translate.ts 每条 assistant 都是 "live"），用户手动展开
	let open = new Set<string>(["live"]);
	const endEvent = { type: "message.end", messageId: "live", entryId: "42", text: "正文", thinking: "思考" } as const;
	let state = reduce(initialState(), { type: "message.start", messageId: "live", role: "assistant", order: 41 });
	state = reduce(state, endEvent);
	assert.equal(state.messages[0]?.id, "42", "view-model 在 message.end 用 entryId 替换临时 id（id 并不稳定）");
	// end 后仍展开：键从临时 id 迁到 entryId，不改传入集合
	open = nextThinkingOpen(open, endEvent);
	assert.deepEqual([...open], ["42"], "message.end 后展开状态跟随 entryId");
	// 下一条 assistant 复用临时 id "live"：message.start 清残留键，新消息默认折叠
	open = nextThinkingOpen(open, { type: "message.start", messageId: "live", role: "assistant", order: 43 });
	assert.deepEqual([...open], ["42"], "新的 live 消息默认折叠，不继承上一条展开态");
	// 兕底：end 未携带 entryId（异常路径）时 "live" 残留键由 message.start 清除
	const stale = nextThinkingOpen(new Set<string>(["live"]), { type: "message.start", messageId: "live", role: "assistant", order: 44 });
	assert.deepEqual([...stale], [], "复用临时 id 不继承前一消息展开态");
	// 无关事件返回同一集合（渲染热路径不重建）；纯函数不改传入
	assert.equal(nextThinkingOpen(open, { type: "message.text", messageId: "42", delta: "x" }), open);
	const before = new Set<string>(["live"]);
	nextThinkingOpen(before, { type: "message.end", messageId: "live", entryId: "42", text: "t" });
	assert.deepEqual([...before], ["live"]);
});
