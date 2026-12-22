import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { test } from "node:test";
import { join } from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";
import { labels } from "../web/labels.js";

/**
 * W17-r1：web session.end 终止结果判定的行为级测试（沿用仓库 SW 测试的方式 —— 全局模拟
 * DOM/WebSocket/fetch 等浏览器面后动态 import 真实 web/app.js；唯一查询串旁路 ESM 模块
 * 缓存，每例拿到全新页面状态。W17 首轮的源码正则断言全部删除：它们没有执行任何生产
 * 代码，反而锁定了「已请求终止即算终止完成」的错误实现）。
 *
 * 终止是不可逆破坏性操作（删工作区 PVC）。行为底线：
 * 1. 入口只对 owner 可见可用（显隐只是 UX，服务端仍唯一裁决）；
 * 2. 点击必须经二次确认；断连不发送、不入队；
 * 3. 只有服务端明确成功（4003 + 精确「会话已终止」，server.ts 成功收尾唯一原因；终止闸拒绝
 *    串以其开头但未确认释放，r2 起精确匹配、不算完成）才显示终止完成横幅；
 * 4. 终止失败关闭（4003 +「会话终止未完成…」，server.ts 意图写失败口径）原样显示失败原因，
 *    绝不冠成功语 —— 失败时 PVC 保留，重启后按未终止一致态恢复，不是完成态；
 * 5. 释放失败的 control:"error" 帧清等待标记（其后无关 4003 不误报），连接保持可重发；
 * 6. 撤权类 4003 保持既有「已断开」语义；
 * 7. 服务端原因串一律 textContent 渲染，恶意内容不得产生元素。
 */

const REPO = fileURLToPath(new URL("..", import.meta.url));
const APP_URL = pathToFileURL(join(REPO, "web/app.js")).href;
/** server.ts 意图写失败 4003 关闭原因串的稳定前缀（与 web/app.js 常量同口径） */
const SESSION_END_FAILED_PREFIX = "会话终止未完成";

/** 最小 DOM 元素模拟：只实现 app.js 实际用到的一面（textContent/append/replaceChildren/
 * classList.toggle/onclick 等）。textContent 是安全边界本体 —— 恶意串必须是文本。 */
type El = any;

function makeElement(tag: string): El {
	const el: El = {
		tagName: tag.toUpperCase(),
		children: [] as El[],
		textContent: "",
		className: "",
		hidden: false,
		disabled: false,
		type: "",
		open: false,
		value: "",
		scrollTop: 0,
		scrollHeight: 0,
		onclick: null,
		ontoggle: null,
		onsubmit: null,
		append(...kids: El[]) {
			el.children.push(...kids);
		},
		replaceChildren(...kids: El[]) {
			el.children = [...kids];
		},
		addEventListener(_type: string, _fn: unknown) {},
	};
	const classes = new Set<string>();
	el.classList = {
		toggle(name: string, force?: boolean) {
			const on = force ?? !classes.has(name);
			if (on) classes.add(name);
			else classes.delete(name);
		},
	};
	return el;
}

class FakeWs {
	static OPEN = 1;
	static CLOSED = 3;
	static instances: FakeWs[] = [];
	readyState = 0;
	readonly sent: string[] = [];
	onopen: (() => void) | null = null;
	onmessage: ((ev: { data: string }) => void) | null = null;
	onclose: ((ev: { code: number; reason: string }) => void) | null = null;
	onerror: (() => void) | null = null;
	constructor(_url: string, _protocols?: string[]) {
		FakeWs.instances.push(this);
	}
	send(data: string) {
		this.sent.push(data);
	}
	close(_code?: number, _reason?: string) {
		this.readyState = FakeWs.CLOSED;
	}
}

interface Env {
	elements: Map<string, El>;
	/** 页面生命周期内 createElement 的全集（注入面审计用：恶意串不得变成元素） */
	created: El[];
	stream: El;
	confirms: unknown[];
	confirmResult: boolean;
	timers: { fn: () => void; ms: number; cleared: boolean }[];
}

/** 启动一份全新 app.js 页面：装好全局模拟后按唯一查询串 import（旁路模块缓存），
 * 并等待异步 connect() 建立第一条 WebSocket。 */
async function bootPage(caseName: string): Promise<Env> {
	const env: Env = {
		elements: new Map(),
		created: [],
		stream: null as unknown as El,
		confirms: [],
		confirmResult: true,
		timers: [],
	};
	const elementFor = (id: string): El => {
		let el = env.elements.get(id);
		if (!el) {
			el = makeElement("div");
			env.elements.set(id, el);
		}
		return el;
	};
	env.stream = elementFor("stream");
	FakeWs.instances = [];
	// Node 24 的 navigator/crypto 等是只读 getter —— 统一用 defineProperty（configurable）覆盖
	const defGlobal = (name: string, value: unknown) => {
		Object.defineProperty(globalThis, name, { value, configurable: true, writable: true });
	};
	defGlobal("document", {
		createElement: (tag: string) => {
			const el = makeElement(tag);
			env.created.push(el);
			return el;
		},
		createTextNode: (text: string) => ({ textContent: text, children: [] }),
		title: "",
		documentElement: {},
		hidden: false,
		body: { style: {} as Record<string, string> },
		addEventListener: () => {},
		getElementById: elementFor,
	});
	defGlobal("location", { search: "", hash: "", protocol: "http:", host: "127.0.0.1:8787", origin: "http://127.0.0.1:8787", pathname: "/" });
	defGlobal("history", { replaceState: () => {} });
	defGlobal("navigator", { onLine: true });
	defGlobal("window", {
		confirm: (msg?: unknown) => {
			env.confirms.push(msg);
			return env.confirmResult;
		},
	});
	defGlobal("WebSocket", FakeWs);
	defGlobal("crypto", { randomUUID: () => "rid-fixed" });
	defGlobal("fetch", async () => ({ ok: false }));
	defGlobal("matchMedia", () => ({ matches: false }));
	defGlobal("addEventListener", () => {});
	defGlobal("setTimeout", (fn: () => void, ms?: number) => {
		env.timers.push({ fn, ms: ms ?? 0, cleared: false });
		return env.timers.length;
	});
	defGlobal("clearTimeout", (handle: number) => {
		const timer = env.timers[handle - 1];
		if (timer) timer.cleared = true;
	});
	defGlobal("setInterval", () => 0);
	defGlobal("clearInterval", () => {});
	await import(`${APP_URL}?case=${caseName}`);
	// connect() 异步：两次 fetch 后才 new WebSocket —— 让微任务跑完
	for (let i = 0; i < 50 && FakeWs.instances.length === 0; i++) await new Promise((r) => setImmediate(r));
	assert.ok(FakeWs.instances.length >= 1, "app.js 启动后必须建立 WebSocket 连接");
	return env;
}

/** 打开连接并同步到一份快照（attached + session.snapshot，走 app.js 真实 onmessage 路径） */
function openAndSync(env: Env, view: Record<string, unknown>): FakeWs {
	const ws = FakeWs.instances.at(-1)!;
	ws.readyState = FakeWs.OPEN;
	ws.onopen?.();
	ws.onmessage?.({ data: JSON.stringify({ control: "attached", epoch: "hub-1", lastSeq: 0 }) });
	ws.onmessage?.({ data: JSON.stringify({ event: { type: "session.snapshot", view }, seq: 1 }) });
	return ws;
}

const ownerView = {
	sessionId: "sess-w17end",
	model: "test-model",
	role: "owner",
	participants: [{ actor: "alice", role: "owner", clients: "web" }],
};

/** 终止结果横幅文本（若在）：横幅 order = -Infinity，非空消息流必为首个子节点。
 * 判定精确：成功 = labels.sessionEnded；失败 = 与服务端关闭原因串逐字符相等 ——
 * 既有 error 帧卡片文本（同样以「会话终止未完成」开头）不是横幅，不得误认。
 * failureReason 缺省传不可能值（仅成功横幅场景）。 */
function bannerText(env: Env, failureReason = "\u0000"): string {
	const first = env.stream.children[0];
	if (!first) return "";
	if (first.textContent === labels.sessionEnded || first.textContent === failureReason) return first.textContent;
	return "";
}

test("index.html：协作面板提供结束会话按钮（默认 hidden，显隐交给 app.js 按角色判定）", () => {
	const html = readFileSync(join(REPO, "web/index.html"), "utf8");
	assert.match(html, /<button type="button" id="session-end" class="ghost small" hidden>结束会话<\/button>/, "按钮必须默认隐藏");
});

test("labels：二次确认语必须点名工作区 PVC 删除与不可恢复；终止完成横幅文案在 labels", () => {
	const text = readFileSync(join(REPO, "web/labels.js"), "utf8");
	assert.match(text, /sessionEndConfirm: "[^"]*工作区 PVC[^"]*不可恢复[^"]*"/, "确认语必须说明会删除工作区 PVC 且不可恢复");
	assert.match(text, /sessionEnded: "会话已终止"/, "终止完成横幅文案必须在 labels");
});

test("入口显隐：owner 可见可用；editor/viewer 隐藏（显隐只是 UX，服务端仍唯一裁决）", async () => {
	const env = await bootPage("role-visibility");
	const ws = openAndSync(env, ownerView);
	const button = env.elements.get("session-end");
	assert.equal(button.hidden, false, "owner 必须看到结束会话入口");
	assert.equal(button.disabled, false, "连接正常时入口可用");
	ws.onmessage?.({ data: JSON.stringify({ event: { type: "session.presence", participants: [], role: "editor" } }) });
	assert.equal(button.hidden, true, "editor 不得显示结束会话入口");
	ws.onmessage?.({ data: JSON.stringify({ event: { type: "session.presence", participants: [], role: "viewer" } }) });
	assert.equal(button.hidden, true, "viewer 不得显示结束会话入口");
});

test("取消：confirm 拒绝 → 不发送任何命令", async () => {
	const env = await bootPage("cancel");
	const ws = openAndSync(env, ownerView);
	env.confirmResult = false;
	env.elements.get("session-end")!.onclick!();
	assert.equal(env.confirms.length, 1, "点击必须先经 window.confirm 二次确认");
	assert.equal(env.confirms[0], labels.sessionEndConfirm, "确认语必须用 labels.sessionEndConfirm");
	assert.equal(ws.sent.length, 0, "取消后不得发送 session.end");
	assert.equal(bannerText(env), "");
});

test("确认：恰好发送 {type:\"session.end\"}；发送 ≠ 终止完成，横幅不提前出现", async () => {
	const env = await bootPage("confirm-send");
	const ws = openAndSync(env, ownerView);
	const timersBefore = env.timers.length;
	env.elements.get("session-end")!.onclick!();
	assert.equal(ws.sent.length, 1, "确认后恰好发送一条命令");
	assert.deepEqual(JSON.parse(ws.sent[0]!), { type: "session.end" }, "必须发送协议面既有 session.end，不带额外字段");
	assert.equal(bannerText(env), "", "服务端答复前不得显示终止结果横幅（已请求 ≠ 已终止）");
	assert.ok(!env.stream.children.some((c: El) => c.className === "pending-hint"), "终止绝不进断线待发队列（不可逆操作不许离线重放）");
	assert.equal(env.timers.length, timersBefore, "发送路径不得安排定时器");
});

test("断连：入口禁用；直调 onclick 也不发送不入队（不可逆操作不许离线重放）", async () => {
	const env = await bootPage("disconnected");
	const ws = openAndSync(env, ownerView);
	ws.readyState = FakeWs.CLOSED;
	ws.onclose?.({ code: 1006, reason: "" });
	const button = env.elements.get("session-end");
	assert.equal(button.disabled, true, "断连必须禁用入口");
	assert.equal(env.confirms.length, 0);
	button.onclick!();
	assert.equal(env.confirms.length, 0, "断连先核对 connected，confirm 不应被调用");
	assert.equal(ws.sent.length, 0, "断连不得发送 session.end");
	assert.ok(!env.stream.children.some((c: El) => c.className === "pending-hint"), "终止绝不入断线待发队列");
});

test("成功关闭：4003 +「会话已终止」→ 恰好显示终止完成横幅；保持已断开且不再重连", async () => {
	const env = await bootPage("success-close");
	const ws = openAndSync(env, ownerView);
	env.elements.get("session-end")!.onclick!();
	assert.equal(ws.sent.length, 1);
	const timersBefore = env.timers.length;
	ws.readyState = FakeWs.CLOSED;
	ws.onclose?.({ code: 4003, reason: "会话已终止" });
	assert.equal(bannerText(env), labels.sessionEnded, "只有服务端明确成功才显示「会话已终止」");
	assert.equal(env.stream.children[0].textContent, labels.sessionEnded, "成功横幅不拼接服务端原因串（原因串与文案同文，避免重复）");
	assert.equal(env.elements.get("conn-label").textContent, labels.disconnected, "终止后保持「已断开」");
	assert.equal(env.timers.length, timersBefore, "4003 关闭不再重连");
});

test("已发 end + 终止闸拒绝关闭（4003 +「会话已终止（终止中/已终止），拒绝命令…」）→ 不出现完成横幅", async () => {
	// W17-r2：owner 发 end 后释放窗口内再发其他命令，服务端终止闸（server.ts attach 分派闸
	// 既有 4003 口径）以「会话已终止（终止中/已终止），拒绝命令（固定类别）」关闭旧连接。
	// 该串以成功收尾原因开头但不确认释放——精确匹配后不得当完成横幅，保持既有「已断开」语义
	const env = await bootPage("gate-reject-after-request");
	const ws = openAndSync(env, ownerView);
	env.elements.get("session-end")!.onclick!();
	assert.equal(ws.sent.length, 1);
	const timersBefore = env.timers.length;
	ws.readyState = FakeWs.CLOSED;
	ws.onclose?.({ code: 4003, reason: "会话已终止（终止中/已终止），拒绝命令（固定类别）" });
	assert.ok(!env.stream.children.some((c: El) => c.textContent === labels.sessionEnded), "拒绝串以成功原因开头但释放未确认，不得显示终止完成横幅");
	assert.ok(!env.stream.children.some((c: El) => c.textContent.startsWith(labels.sessionEnded)), "不得出现任何以「会话已终止」开头的横幅（含拼接形态）");
	assert.equal(bannerText(env), "", "无终止结果横幅（按既有「已断开」语义）");
	assert.equal(env.elements.get("conn-label").textContent, labels.disconnected, "保持「已断开」");
	assert.equal(env.timers.length, timersBefore, "4003 关闭不再重连");
});


test("意图写失败关闭：4003 +「会话终止未完成…」→ 原样显示失败原因，绝不冠成功语", async () => {
	const env = await bootPage("intent-write-failed");
	const ws = openAndSync(env, ownerView);
	env.elements.get("session-end")!.onclick!();
	const timersBefore = env.timers.length;
	const reason = "会话终止未完成：终止意图未落盘、工作区 PVC 未释放";
	ws.readyState = FakeWs.CLOSED;
	ws.onclose?.({ code: 4003, reason });
	assert.equal(bannerText(env, reason), reason, "失败关闭必须原样显示服务端原因串（PVC 保留，非完成态）");
	assert.ok(!env.stream.children.some((c: El) => c.textContent === labels.sessionEnded), "失败关闭不得显示「会话已终止」");
	assert.ok(!env.stream.children.some((c: El) => c.textContent.startsWith(`${labels.sessionEnded}：`)), "失败横幅不得拼接成功前缀（W17 首轮误报回归）");
	assert.equal(env.elements.get("conn-label").textContent, labels.disconnected);
	assert.equal(env.timers.length, timersBefore, "4003 关闭不再重连");
});

test("释放失败错误帧：服务端文案原样可见；错误帧清等待标记，其后无关 4003 不误报", async () => {
	const env = await bootPage("release-failed-frame");
	const ws = openAndSync(env, ownerView);
	env.elements.get("session-end")!.onclick!();
	const message = "会话终止未完成：释放未确认完成（Pod/PVC 可能已部分删除，终止意图已在案，attach 会续释放）；可重试或交运维处理";
	ws.onmessage?.({ data: JSON.stringify({ control: "error", message }) });
	assert.ok(env.stream.children.some((c: El) => c.textContent === message), "释放失败的服务端错误文案必须可见（既有 error 帧路径）");
	assert.equal(bannerText(env), "", "错误帧不是终止完成，不得显示终止横幅");
	// 等待标记已被错误帧清除：随后的撤权类 4003 不得被残留标记误判为终止结果
	ws.readyState = FakeWs.CLOSED;
	ws.onclose?.({ code: 4003, reason: "资源权限已撤销" });
	assert.equal(bannerText(env), "", "撤权关闭不得因残留等待标记误报终止横幅");
	assert.equal(env.elements.get("conn-label").textContent, labels.disconnected);
});

test("释放失败后可重发：错误帧清标记后再次请求；成功关闭仍显示终止完成", async () => {
	const env = await bootPage("release-failed-retry");
	const ws = openAndSync(env, ownerView);
	env.elements.get("session-end")!.onclick!();
	ws.onmessage?.({ data: JSON.stringify({ control: "error", message: "会话终止未完成：释放未确认完成（重试前导，连接保持）" }) });
	env.elements.get("session-end")!.onclick!();
	assert.equal(ws.sent.length, 2, "重发恰好再发一次 session.end");
	assert.deepEqual(JSON.parse(ws.sent[1]!), { type: "session.end" });
	ws.readyState = FakeWs.CLOSED;
	ws.onclose?.({ code: 4003, reason: "会话已终止" });
	assert.equal(bannerText(env), labels.sessionEnded, "重发的终止得到服务端成功关闭 → 显示终止完成");
});

test("撤权 4003（本页未请求终止）：保持既有「已断开」语义，不显示终止横幅，不再重连", async () => {
	const env = await bootPage("revoke");
	const ws = openAndSync(env, ownerView);
	const timersBefore = env.timers.length;
	ws.readyState = FakeWs.CLOSED;
	ws.onclose?.({ code: 4003, reason: "资源权限已撤销" });
	assert.equal(bannerText(env), "", "撤权不是终止结果，不得显示横幅");
	assert.ok(!env.stream.children.some((c: El) => c.textContent === labels.sessionEnded));
	assert.equal(env.elements.get("conn-label").textContent, labels.disconnected);
	assert.equal(env.timers.length, timersBefore, "4003 关闭不再重连");
});

test("曾请求终止但收到撤权 4003：不得误报终止完成（W17 首轮误报场景）", async () => {
	const env = await bootPage("revoke-after-request");
	const ws = openAndSync(env, ownerView);
	env.elements.get("session-end")!.onclick!();
	assert.equal(ws.sent.length, 1);
	ws.readyState = FakeWs.CLOSED;
	ws.onclose?.({ code: 4003, reason: "资源权限已撤销" });
	assert.ok(!env.stream.children.some((c: El) => c.textContent === labels.sessionEnded), "撤权关闭不得显示终止完成");
	assert.ok(!env.stream.children.some((c: El) => c.textContent.startsWith(`${labels.sessionEnded}：`)), "撤权关闭不得拼接成功前缀");
	assert.equal(bannerText(env), "");
});

test("恶意原因串按纯文本渲染：textContent 逐字符落盘，不产生任何元素", async () => {
	const env = await bootPage("malicious-reason");
	const ws = openAndSync(env, ownerView);
	env.elements.get("session-end")!.onclick!();
	const reason = `会话终止未完成：<img src=x onerror=alert(1)><script>alert(2)</script>`;
	ws.readyState = FakeWs.CLOSED;
	ws.onclose?.({ code: 4003, reason });
	assert.equal(bannerText(env, reason), reason, "失败原因串必须逐字符原样显示");
	const bannerCard = env.stream.children[0];
	assert.equal(bannerCard.children.length, 0, "横幅不得产生子元素");
	for (const el of env.created) {
		assert.ok(!["IMG", "SCRIPT", "IFRAME"].includes(el.tagName as string), `恶意原因串不得产生 ${el.tagName} 元素（textContent 纪律）`);
	}
});
