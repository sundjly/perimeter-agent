/**
 * 语音输入：识别结果先落进输入框，由人看过再发。
 * 用的是浏览器自带的识别，多数浏览器会把录音传到厂商的服务器（Chrome 传给 Google，Safari 传给 Apple），
 * 所以第一次用之前先说清楚。同意只记在内存里：web/ 不写浏览器存储。
 */
import { h, icon } from "./dom.js";
import { currentLang, tr } from "./i18n.js";
import { hostKind } from "./native.js";
import { button } from "./ui.js";

const state = { agreed: false, asking: false, session: undefined };
// 应用外壳里有这个对象却没有识别服务，点了只会失败；那里用系统自带的听写
const Api = () => (window.isSecureContext && !hostKind ? window.SpeechRecognition ?? window.webkitSpeechRecognition : undefined);

export function stopVoice() {
	const session = state.session;
	state.session = undefined;
	session?.abort();
}

function start(ctx, key) {
	const Recognition = Api();
	const session = new Recognition();
	// 已经写了的留着，说的接在后面
	const before = ctx.draft(key, "");
	const lead = before && !/\s$/.test(before) ? `${before} ` : before;
	session.lang = currentLang() === "zh" ? "zh-CN" : "en-US";
	session.continuous = true;
	session.interimResults = true;
	session.addEventListener("result", (e) => {
		// 这一条发出去以后又回来的迟到结果，不能冒出来塞进下一条
		if (state.session !== session) return;
		ctx.setDraft(key, (lead + [...e.results].map((r) => r[0].transcript).join("")).slice(0, 4000));
		ctx.render();
	});
	session.addEventListener("error", (e) => {
		const text = { "not-allowed": tr`浏览器没有允许使用麦克风。`, "service-not-allowed": tr`浏览器没有允许使用麦克风。`, network: tr`语音识别服务连不上。`, "audio-capture": tr`没有找到麦克风。` }[e.error];
		if (text) ctx.say(text, "bad");
	});
	session.addEventListener("end", () => {
		if (state.session === session) state.session = undefined;
		ctx.afterRender(() => document.querySelector(`[data-key="${CSS.escape(key)}"]`)?.focus());
		ctx.render();
	});
	state.session = session;
	state.asking = false;
	try {
		session.start();
	} catch {
		state.session = undefined;
		ctx.say(tr`语音识别没能开始。`, "bad");
	}
	ctx.render();
}

/** 不支持的浏览器什么都不显示 */
export function voiceButton(ctx, key) {
	if (!Api()) return null;
	const on = Boolean(state.session);
	const text = on ? tr`停止听写` : tr`说出来`;
	return h("button", {
		type: "button", className: on ? "icon-btn voice on" : "icon-btn voice", ariaLabel: text, title: text, ariaPressed: String(on), data: { key: `${key}:voice` },
		on: {
			// 窄屏上输入条得焦点会重排，按下和松开就不在同一处了；也免得手机键盘弹出来
			mousedown: (e) => e.preventDefault(),
			click: () => {
				if (on) return state.session.stop();
				if (state.agreed) return start(ctx, key);
				state.asking = !state.asking;
				ctx.render();
			},
		},
	}, icon("mic"));
}

export function voiceNotice(ctx, key) {
	if (state.session) return h("p", { className: "voice-notice", role: "status" }, h("span", { className: "voice-dot", ariaHidden: "true" }), tr`在听…说完点麦克风停下，看过再发送。`);
	if (!state.asking) return null;
	return h("div", { className: "voice-notice", role: "alert" },
		h("p", null, tr`语音由你的浏览器识别，录音可能会传给浏览器厂商的服务器（例如 Chrome 传给 Google）。涉密内容请打字。`),
		h("div", { className: "row" }, button(ctx, tr`知道了，开始说`, () => {
			state.agreed = true;
			start(ctx, key);
		}, { kind: "primary", key: `${key}:voice-ok` }), button(ctx, tr`不用了`, () => {
			state.asking = false;
			ctx.render();
		}, { kind: "quiet" })));
}
