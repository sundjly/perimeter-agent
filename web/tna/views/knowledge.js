/** 项目知识：导入约定、契约模板、技能、装载策略、校准。都按项目看，地址里带着页签和项目。 */
import { h } from "../dom.js";
import { labels, tr } from "../i18n.js";
import { empty } from "../ui.js";
import { calibrationTab } from "./kb-calibration.js";
import { importTab } from "./kb-import.js";
import { policyTab } from "./kb-policy.js";
import { skillsTab } from "./kb-skills.js";
import { templatesTab } from "./kb-templates.js";

const TABS = { templates: templatesTab, import: importTab, skills: skillsTab, policy: policyTab, calibration: calibrationTab };
export const TAB_LABELS = labels({ templates: "契约模板", import: "导入约定", skills: "技能", policy: "装载策略", calibration: "校准" });
/** 全租户的策略只有管理员能动 */
const EVERYWHERE = "*";
const OWNER_ONLY = ["import", "policy"];

function place(ctx, route) {
	const tab = TABS[route.id] ? route.id : "templates";
	const wide = tab === "policy" && ctx.me.admin;
	const known = ctx.project(route.task) || (wide && route.task === EVERYWHERE);
	const project = known ? route.task : (ctx.projects.find((p) => p.isOwner) ?? ctx.projects[0])?.id ?? (wide ? EVERYWHERE : undefined);
	const owner = project === EVERYWHERE || Boolean(ctx.project(project)?.isOwner);
	return { tab, project, owner, allowed: project !== undefined && (owner || !OWNER_ONLY.includes(tab)), wide };
}

export const knowledgeView = {
	async load(ctx, route) {
		const at = place(ctx, route);
		return { ...at, ...(at.allowed ? { value: await TABS[at.tab].load(ctx, at) } : {}) };
	},
	render(ctx, data) {
		const { tab, project, owner, allowed, wide, value } = data;
		const go = (next) => ctx.go({ view: "knowledge", id: next.tab ?? tab, task: next.project ?? project });
		const options = [...(wide ? [[EVERYWHERE, tr`全部项目（租户）`]] : []), ...ctx.projects.map((p) => [p.id, p.name])];
		return h("div", { className: "knowledge" },
			h("div", { className: "page-head" }, h("h1", null, tr`项目知识`),
				options.length > 0 && h("select", { value: project, ariaLabel: tr`看哪个项目`, data: { key: "kb:project" }, on: { change: (e) => go({ project: e.target.value }) } }, options.map(([id, name]) => h("option", { value: id }, name)))),
			h("div", { className: "chips", role: "group", ariaLabel: tr`看哪一类` }, Object.keys(TABS).map((t) => h("button", {
				type: "button", className: "chip", ariaPressed: String(t === tab), data: { key: `kb:tab:${t}` },
				on: { click: () => t !== tab && go({ tab: t, ...(project === EVERYWHERE ? { project: "" } : {}) }) },
			}, TAB_LABELS[t]))),
			project === undefined ? empty(tr`你还不在任何项目里。`)
				: !allowed ? empty(tr`这一页只有项目负责人能看。`)
					: TABS[tab].render(ctx, value, { project, owner }));
	},
};
