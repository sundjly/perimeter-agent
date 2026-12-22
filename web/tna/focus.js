/** 设置里的「打断」一栏：每天最多几次、免打扰时段、摘要时间。存在服务端，收件箱和提醒都照它来。 */
import { h } from "./dom.js";
import { tr } from "./i18n.js";

const zoneOf = () => Intl.DateTimeFormat().resolvedOptions().timeZone || "UTC";

export function createFocus({ api, say }) {
	let saved;
	let adminLimit = 0;
	let error = "";
	let busy = false;
	/** 正在改、还没保存的内容；语言切换会重建设置面板，输入不能丢 */
	let form;

	const fromSaved = () => ({ limit: saved.dailyLimit === undefined ? "" : String(saved.dailyLimit), quiet: Boolean(saved.quiet), from: saved.quiet?.from ?? "22:00", to: saved.quiet?.to ?? "08:00", digest: saved.digestAt.join(" ") });

	async function save(redraw) {
		busy = true;
		redraw();
		try {
			const out = await api.write("/me/focus", {
				...(form.limit.trim() === "" ? {} : { dailyLimit: Number(form.limit) }),
				...(form.quiet ? { quiet: { from: form.from, to: form.to } } : {}),
				digestAt: form.digest.split(/[\s,，、]+/).filter(Boolean), timeZone: zoneOf(),
			});
			saved = out.focus;
			form = fromSaved();
			error = "";
			say(tr`打断设置已保存`);
		} catch (err) {
			error = err.message;
		}
		busy = false;
		redraw();
	}

	return {
		/** 每次打开设置都重读：管理员可能调过上限 */
		async load(redraw) {
			try {
				({ focus: saved, adminLimit } = await api.get("/me/focus"));
				form = fromSaved();
				error = "";
			} catch (err) {
				if (err.status !== 401) error = err.message;
			}
			redraw();
		},
		render(redraw) {
			if (!form) return error ? h("p", { className: "error-text" }, error) : null;
			const box = (name, type, props = {}) => h("input", { type, name, autocomplete: "off", ...props, value: form[name], on: { input: (e) => (form[name] = e.target.value) } });
			const field = (text, control, hint) => h("label", { className: "field" }, h("span", { className: "field-label" }, text), control, hint && h("span", { className: "hint" }, hint));
			return h("fieldset", { className: "focus" }, h("legend", null, tr`打断`),
				field(tr`每天最多打断几次`, box("limit", "number", { min: 0, max: adminLimit, placeholder: String(adminLimit), inputMode: "numeric" }), tr`最多 ${adminLimit} 次。超出后，可以等的事进摘要。`),
				h("label", { className: "check switch-row" }, h("span", null, tr`免打扰时段`, h("span", { className: "hint block-hint" }, tr`这段时间里只有不可逆的确认和挡着别人的事会来找你`)),
					h("input", { type: "checkbox", role: "switch", name: "quiet", className: "switch", checked: form.quiet, on: { change: (e) => { form.quiet = e.target.checked; redraw(); } } })),
				form.quiet && h("div", { className: "row" }, field(tr`从`, box("from", "time", { required: true })), field(tr`到`, box("to", "time", { required: true }))),
				field(tr`摘要时间`, box("digest", "text", { placeholder: "09:00 17:00" }), tr`填了以后，不急的事攒到这些时刻再一起出现。空着就随到随看。`),
				error && h("p", { className: "error-text", role: "alert" }, error),
				h("div", { className: "row" }, h("button", { type: "button", name: "focus-save", className: "btn", disabled: busy, on: { click: () => void save(redraw) } }, tr`保存打断设置`),
					h("span", { className: "hint" }, tr`时区 ${zoneOf()}`)));
		},
	};
}
