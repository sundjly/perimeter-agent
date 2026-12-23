/** 向导页：第一次打开、连接别的服务器、连不上时都是它。状态全在主进程，这里只管画。 */
const shell = globalThis.tnaShell;
const main = document.getElementById("main");
let state;
let typed = "";

const t = (key) => state.strings[key] ?? key;
function h(tag, props, ...children) {
	const el = Object.assign(document.createElement(tag), props);
	el.append(...children.filter((c) => c !== undefined && c !== false));
	return el;
}
const action = (name, label, className = "") => h("button", { type: "button", className, onclick: () => shell.act(name) }, t(label));

function connectForm(focus) {
	const input = h("input", { type: "text", name: "target", placeholder: "https://…/pair#c=…", autofocus: focus, spellcheck: false, value: typed, required: true, oninput: (e) => (typed = e.target.value) });
	input.setAttribute("aria-label", t("配对链接或地址"));
	return h("form", { onsubmit: (e) => { e.preventDefault(); shell.act("connect", typed); } }, input, h("button", { type: "submit" }, t("连接")));
}

const PROVIDERS = [["openrouter", "OpenRouter"], ["anthropic", "Anthropic"], ["openai", "OpenAI"], ["google", "Google Gemini"], ["deepseek", "DeepSeek"], ["moonshotai", "Moonshot AI"], ["zai", "Z.ai"], ["xai", "xAI"]];
function keyForm() {
	const provider = h("select", { name: "provider" }, ...PROVIDERS.map(([value, name]) => h("option", { value }, name)));
	provider.setAttribute("aria-label", t("模型服务商"));
	const key = h("input", { type: "password", name: "key", required: true, minLength: 8, autocomplete: "off", spellcheck: false, placeholder: t("API 密钥") });
	key.setAttribute("aria-label", t("API 密钥"));
	return h("details", {}, h("summary", {}, t("没装 agent？用自带的 pi")),
		h("p", {}, t("填一把模型的 API 密钥就能开始，费用由那家服务商按量收。密钥只存在这台电脑上。开着 Ollama 或 LM Studio 就不用填。")),
		h("form", { onsubmit: (e) => { e.preventDefault(); shell.act("key", { provider: provider.value, key: key.value }); } }, provider, key, h("button", { type: "submit" }, t("存好"))));
}

function render() {
	const { screen, title, detail, error } = state;
	document.documentElement.lang = state.locale === "zh" ? "zh-CN" : "en";
	const problem = error && h("p", { className: "error", role: "alert" }, h("strong", {}, error.message), error.detail ?? "");
	const logo = h("img", { className: "logo", src: "icon.svg", alt: "" });
	const body = {
		busy: () => [h("div", { className: "busy", role: "status" }, title)],
		connect: () => [h("h1", {}, t("连接别处的 TNA")), h("p", {}, t("另一台电脑或团队服务器上的 TNA。把配对链接或地址粘进来。")), problem, connectForm(true)],
		welcome: () => [
			h("h1", {}, "TNA"), problem,
			h("section", {}, h("h2", {}, t("在这台电脑上用")), h("p", {}, t("选一个 git 仓库，用你已经登录的 Claude Code、Codex 等 agent 开始干活。")), action("pick", "选择仓库文件夹…", "primary"), h("p", { className: "hint" }, t("把仓库文件夹拖到这里也行。")), state.ready ? h("p", { className: "ready", role: "status" }, t("密钥可以用了。选一个仓库就能开始。")) : keyForm()),
			h("section", {}, h("h2", {}, t("连接别处的 TNA")), h("p", {}, t("另一台电脑或团队服务器上的 TNA。把配对链接或地址粘进来。")), connectForm(false)),
		],
		error: () => [h("h1", {}, title), detail && h("p", { className: "error", role: "alert" }, detail), h("div", { className: "row" }, action("retry", "再试一次", "primary"), state.log && action("log", "查看日志"))],
	}[screen]();
	const typing = document.activeElement?.name === "target";
	main.replaceChildren(logo, ...body.filter(Boolean));
	if (typing) main.querySelector("input")?.focus();
}

for (const [type, on] of [["dragenter", true], ["dragover", true], ["dragleave", false], ["drop", false]]) window.addEventListener(type, () => document.body.classList.toggle("over", on && state?.screen === "welcome"));
shell.onState((next) => { state = next; render(); });
state = await shell.state();
render();
