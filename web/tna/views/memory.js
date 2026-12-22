import { h } from "../dom.js";
import { labels, tr } from "../i18n.js";
import { formatTime, LAYER_LABELS, layerLabel, MEMORY_STATUS_LABELS, SOURCE_LABELS } from "../model.js";
import { button, copyable, empty, field, input, lazyBlock, section, select, tag } from "../ui.js";

const mem = (id) => encodeURIComponent(id);
let exported;

function row(ctx, m) {
	const key = `memory:${m.id}`;
	const panel = ctx.draft(`${key}:panel`, "");
	const toggle = (name) => {
		ctx.setDraft(`${key}:panel`, panel === name ? "" : name);
		ctx.render();
	};
	const run = (fn, message) => ctx.act(key, async () => {
		const out = await fn();
		ctx.setDraft(`${key}:panel`, "");
		ctx.say(out?.rerun ? tr`已处理，受影响的任务正在重跑。` : message);
		ctx.forget(`history:${m.id}`);
		await ctx.reload();
	});
	const history = panel === "history" && ctx.lazy(`history:${m.id}:${m.version}`, () => ctx.api.get(`/memories/${mem(m.id)}/history`));
	return h("li", { className: "memory-item", data: { id: m.id } },
		h("div", { className: "memory-head", tabIndex: 0, data: { row: "1", key: `${key}:row` } },
			tag(MEMORY_STATUS_LABELS[m.status] ?? m.status, m.status === "proposed" ? "accent" : ""),
			tag(layerLabel(m.layer)),
			h("span", { className: "hint" }, m.namespace),
			m.confidence === "low" && tag(tr`低置信`),
			m.trust === "data" && tag(tr`仅作资料`),
			m.supersededBy && tag(tr`已被取代`, "strong")),
		h("p", { className: "memory-content" }, m.content),
		h("p", { className: "hint" }, tr`${SOURCE_LABELS[m.source.kind] ?? m.source.kind} · ${m.source.ref} · 更新于 ${formatTime(m.updatedAt)} · 引用 ${m.stats.cited}/${m.stats.loaded}`),
		m.source.quote && h("blockquote", null, m.source.quote),
		h("div", { className: "row" },
			m.status === "proposed" && m.canDecide && [
				button(ctx, tr`确认`, () => run(() => ctx.api.write(`/memories/${mem(m.id)}/confirm`), tr`已确认，之后会生效。`), { kind: "primary", busyKey: key, key: `${key}:confirm` }),
				button(ctx, tr`否决`, () => run(() => ctx.api.write(`/memories/${mem(m.id)}/reject`), tr`已否决`), { busyKey: key, key: `${key}:reject` }),
			],
			button(ctx, tr`纠正`, () => toggle("correct"), { ariaExpanded: String(panel === "correct"), key: `${key}:correct` }),
			m.status === "active" && button(ctx, tr`标过期`, () => run(() => ctx.api.write(`/memories/${mem(m.id)}/stale`, {}), tr`已标为过期`), { busyKey: key }),
			button(ctx, tr`历史`, () => toggle("history"), { ariaExpanded: String(panel === "history"), key: `${key}:history` }),
			button(ctx, tr`删除`, () => toggle("delete"), { kind: "quiet", ariaExpanded: String(panel === "delete"), key: `${key}:delete` })),
		panel === "correct" && h("div", { className: "panel" },
			field(tr`正确的内容`, input(ctx, `${key}:content`, { tagName: "textarea", rows: 3, maxLength: 8192, initial: m.content })),
			button(ctx, tr`保存纠正`, () => {
				const content = ctx.draft(`${key}:content`, m.content).trim();
				if (!content || content === m.content) return ctx.say(tr`内容没有变化`, "bad");
				return run(async () => {
					const out = await ctx.api.write(`/memories/${mem(m.id)}/correct`, { content });
					ctx.clearDraft(`${key}:content`);
					return out;
				}, tr`已保存新版本`);
			}, { kind: "primary", busyKey: key })),
		panel === "delete" && h("div", { className: "panel" },
			h("p", null, tr`删除后无法恢复，任何任务都不会再用到它。`),
			button(ctx, tr`确定删除`, () => run(() => ctx.api.write(`/memories/${mem(m.id)}`, undefined, "DELETE"), tr`已删除`), { kind: "danger", busyKey: key })),
		history && lazyBlock(history, (v) => h("ol", { className: "history" }, v.versions.map((x) => h("li", null,
			h("strong", null, tr`第 ${x.version} 版`), ` ${x.content}`, h("span", { className: "hint" }, ` ${formatTime(x.updatedAt)} · ${MEMORY_STATUS_LABELS[x.status] ?? x.status}`))))));
}

const ADD_LAYERS = labels([["user", "我的"], ["project", "项目"], ["procedural", "做法"]]);

/** 手工记一条。能否直接生效由服务端按权限决定，结果如实告诉人 */
function addForm(ctx) {
	const projects = ctx.projects.map((p) => [p.id, p.name]);
	const layers = projects.length ? ADD_LAYERS : ADD_LAYERS.slice(0, 1);
	const layer = ctx.draft("mem:add:layer", "user");
	const result = ctx.draft("mem:add:result", "");
	const save = () => {
		const content = ctx.draft("mem:add:content", "").trim();
		if (!content) return ctx.say(tr`先写要记的内容`, "bad");
		const namespace = layer === "user" ? `user:${ctx.me.actor}` : `${layer}:${ctx.draft("mem:add:project", projects[0][0])}`;
		return ctx.act("mem:add", async () => {
			const { memory, superseded } = await ctx.api.write("/memories", { layer, namespace, content });
			ctx.clearDraft("mem:add:content");
			ctx.setDraft("mem:add:result", memory.status === "active"
				? tr`已记下，现在就生效。${superseded ? tr`原来的旧内容已被它取代。` : ""}`
				: tr`已记为提议，还没有生效，等负责人确认。`);
			await ctx.reload();
		});
	};
	return h("div", { className: "panel add-panel" },
		h("form", {
			className: "add-memory",
			on: {
				submit: (e) => {
					e.preventDefault();
					save();
				},
			},
		},
			h("div", { className: "filters" },
				select(ctx, "mem:add:layer", layers, { initial: "user", ariaLabel: tr`记到哪里` }),
				layer !== "user" && select(ctx, "mem:add:project", projects, { initial: projects[0][0], ariaLabel: tr`记到哪个项目` })),
			input(ctx, "mem:add:content", { tagName: "textarea", rows: 2, ariaLabel: tr`要记的内容`, placeholder: tr`要记的内容` }),
			h("button", { type: "submit", className: "btn", disabled: ctx.isBusy("mem:add") }, tr`记下`)),
		result && h("p", { className: "answer", role: "status" }, result));
}

function query(ctx) {
	const params = new URLSearchParams();
	for (const name of ["layer", "status", "q"]) {
		const value = ctx.draft(`mem:${name}`, "").trim();
		if (value) params.set(name, value);
	}
	return params.size ? `?${params}` : "";
}

export const memoryView = {
	async load(ctx) {
		const [list, notices, queue] = await Promise.all([ctx.api.get(`/memories${query(ctx)}`), ctx.api.get("/memories/notices"), ctx.api.get("/memories/review-queue")]);
		return { memories: list.memories, notices: notices.notices, queue: queue.items };
	},
	render(ctx, { memories, notices, queue }) {
		const refilter = () => void ctx.reload();
		const adding = ctx.isOpen("mem:add");
		return h("div", { className: "memory" },
			h("div", { className: "page-head" }, h("h1", null, tr`记忆库`), h("span", { className: "hint" }, tr`${memories.length} 条`),
				button(ctx, tr`记一条`, () => ctx.setOpen("mem:add", !adding), { ariaExpanded: String(adding), key: "mem:add:toggle" })),
			adding && addForm(ctx),
			h("form", {
				className: "filters", role: "search",
				on: {
					submit: (e) => {
						e.preventDefault();
						refilter();
					},
				},
			},
				input(ctx, "mem:q", { placeholder: tr`搜内容`, ariaLabel: tr`搜索记忆` }),
				select(ctx, "mem:layer", [["", tr`所有层级`], ...Object.entries(LAYER_LABELS)], { ariaLabel: tr`层级`, onChange: refilter }),
				select(ctx, "mem:status", [["", tr`所有状态`], ...Object.entries(MEMORY_STATUS_LABELS)], { ariaLabel: tr`状态`, onChange: refilter }),
				h("button", { type: "submit", className: "btn" }, tr`筛选`)),
			memories.length === 0 ? empty(tr`没有符合条件的记忆。`) : h("ul", { className: "memory-list" }, memories.map((m) => row(ctx, m))),
			notices.length > 0 && section(tr`通知`, h("ul", { className: "plain" }, notices.map((n) => h("li", null, n.message, h("span", { className: "hint" }, ` ${formatTime(n.at)}`))))),
			queue.length > 0 && section(tr`待清理（${queue.length}）`, h("ul", { className: "plain" }, queue.map((i) => h("li", null,
				tag(i.reason), " ", i.entry.content, " ",
				button(ctx, tr`在下面找到它`, () => {
					ctx.setDraft("mem:q", i.entry.content.slice(0, 30));
					ctx.setDraft("mem:layer", "");
					ctx.setDraft("mem:status", "");
					refilter();
				}, { kind: "link" }))))),
			section(tr`导出`,
				button(ctx, tr`导出我的记忆`, () => ctx.act("export", async () => {
					exported = JSON.stringify(await ctx.api.get("/memories/export"), null, 2);
				}), { busyKey: "export" }),
				exported && copyable(ctx, exported, "export:text")));
	},
};
