/** 冷启动导入：读仓库里已有的约定，或上传文档与历史需求；读出来的都是初稿，在这里一次过完。 */
import { h } from "../dom.js";
import { tr, ts } from "../i18n.js";
import { formatTime } from "../model.js";
import { button, empty, section, tag } from "../ui.js";
import { batchList } from "./batchlist.js";

const MAX_BYTES = 1_000_000;
const path = (project, rest = "") => `/projects/${encodeURIComponent(project)}/import${rest}`;
const sourceName = (ctx, project, source) => (source === "@upload" ? tr`上传的文档` : source === "@history" ? tr`历史需求` : ctx.project(project)?.repos.find((r) => r.id === source)?.name ?? source);

/** 选好文件就上传；同一个文件改过再选也要能触发 */
function picker(ctx, text, { accept, multiple, onFiles, key }) {
	const box = h("input", {
		type: "file", accept, multiple, hidden: true,
		on: {
			change: (e) => {
				const files = [...e.target.files];
				e.target.value = "";
				if (files.length === 0) return;
				if (files.reduce((n, f) => n + f.size, 0) > MAX_BYTES) return ctx.say(tr`文件太大，一次最多 1 MB`, "bad");
				void onFiles(files);
			},
		},
	});
	return [button(ctx, text, () => box.click(), { busyKey: "kb:import", key }), box];
}

function summaryRow(ctx, project, s) {
	const parts = [
		s.source === "@history" ? tr`读了 ${s.read} 条需求` : tr`读了 ${s.read} 个文件`, tr`新初稿 ${s.created} 条`,
		s.replacing > 0 && tr`其中 ${s.replacing} 条会取代旧版本`, s.skipped > 0 && tr`${s.skipped} 条没有变化`, s.withdrawn > 0 && tr`撤下 ${s.withdrawn} 条过时的初稿`,
	].filter(Boolean);
	return h("li", null,
		h("strong", null, sourceName(ctx, project, s.source)), " ", parts.join(tr`，`),
		h("span", { className: "hint" }, tr` · ${s.by} 于 ${formatTime(s.at)}`),
		s.rejected.length > 0 && h("details", null, h("summary", null, tr`${s.rejected.length} 处没有读进来`), h("ul", null, s.rejected.map((r) => h("li", null, h("code", null, r.path), " ", ts(r.reason))))));
}

export const importTab = {
	load: (ctx, { project }) => ctx.api.get(path(project)),
	render(ctx, { imports, pending, vanished }, { project }) {
		const send = (rest, body) => ctx.act("kb:import", async () => {
			const out = await ctx.api.write(path(project, rest), body);
			const created = out.imports.reduce((n, i) => n + i.created, 0);
			await ctx.reload();
			ctx.say(created ? tr`读出 ${created} 条初稿，在下面确认后才会生效。` : tr`没有新内容。`);
		});
		const upload = async (files) => send("/documents", { files: await Promise.all(files.map(async (f) => ({ path: f.name, text: await f.text() }))) });
		const history = async ([f]) => send("/requirements", { file: f.name, format: /\.json$/i.test(f.name) ? "json" : "csv", text: await f.text() });
		return h("div", null,
			section(tr`从哪里读`,
				h("p", { className: "hint" }, tr`会读 README、CONTRIBUTING、AGENTS.md、CLAUDE.md、GEMINI.md、Cursor 与 Copilot 的规则文件、docs、决策记录，以及检查与测试的配置。可以反复运行：没变的跳过，改过的提议取代旧版本。`),
				h("div", { className: "row" },
					button(ctx, ctx.isBusy("kb:import") ? tr`读取中` : tr`扫描仓库`, () => send("/repos", {}), { kind: "primary", busyKey: "kb:import", key: "kb:scan" }),
					picker(ctx, tr`上传约定文档`, { accept: ".md,.mdx,.txt,.rst,.adoc,text/*", multiple: true, onFiles: upload, key: "kb:docs" }),
					picker(ctx, tr`上传历史需求`, { accept: ".csv,.json,text/csv,application/json", multiple: false, onFiles: history, key: "kb:history" })),
				h("p", { className: "hint" }, tr`历史需求用 CSV 或 JSON，带标题、描述、验收标准这几列；只提炼常见的验收标准和术语，需求正文不保存。`),
				imports.length > 0 && h("ul", { className: "plain" }, imports.map((s) => summaryRow(ctx, project, s)))),
			section(tr`等你确认的初稿（${pending.length}）`,
				pending.length === 0 ? empty(imports.length ? tr`初稿都处理完了。` : tr`还没有导入过。先扫描一次仓库。`)
					: batchList(ctx, {
						key: `kb:pending:${project}`, entries: pending, editable: true,
						actions: [["confirm", tr`确认`, "primary"], ["reject", tr`弃掉`, ""]],
						note: (e) => e.trust === "data" && [" ", tag(tr`仅作资料`)],
					})),
			vanished.length > 0 && section(tr`文档里已经没有了（${vanished.length}）`,
				h("p", { className: "hint" }, tr`这些约定还在用，但出处的文档里已经找不到。`),
				batchList(ctx, { key: `kb:vanished:${project}`, entries: vanished, actions: [["stale", tr`标过期`, "primary"], ["keep", tr`留着`, ""]] })));
	},
};
