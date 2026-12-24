import { h } from "../dom.js";
import { labels, tr, ts } from "../i18n.js";
import { formatTime, LAYER_LABELS, layerLabel, MEMORY_STATUS_LABELS, SOURCE_LABELS } from "../model.js";
import { button, checkbox, copyable, empty, field, input, lazyBlock, section, select, pickWas, tag, wasChoice, wasOf } from "../ui.js";
import { batchList } from "./batchlist.js";

const mem = (id) => encodeURIComponent(id);
let exported;

/** 与服务端门控认的标签一致 */
const SENSITIVE = "敏感";
/** 从任务里提炼的候选做法，要评测过才能发布 */
const SKILL = "技能";
const RUN_LAYERS = ["task", "working"];
const QUEUE = labels({ long_unused: "很久没用到", often_removed: "常被人剔除", no_sign_of_use: "装了很多次，没看到用过", source_changed: "来源文件改过，可能过时" });
const names = (text) => [...new Set(text.split(/[,，、\s]+/).map((s) => s.trim()).filter(Boolean))];
const two = (n) => String(n).padStart(2, "0");
const dayOf = (at) => {
	if (at === undefined) return "";
	const d = new Date(at);
	return `${d.getFullYear()}-${two(d.getMonth() + 1)}-${two(d.getDate())}`;
};
/** 选的那天整天都有效 */
const endOf = (day) => (/^\d{4}-\d{2}-\d{2}$/.test(day) ? new Date(`${day}T23:59:59`).getTime() : undefined);

/** 谁能看、是否敏感、到哪天为止。敏感的必须写明谁能看，由服务端把关 */
function scopeFields(ctx, key, m = {}) {
	return [
		field(tr`谁能看`, input(ctx, `${key}:visible`, { initial: (m.visibleTo ?? []).join(tr`、`), placeholder: tr`空着就是这个范围里的人都能看` }), tr`写名字，用逗号隔开。看不到的人，他的任务也不会装载这条。`),
		field(tr`有效期到`, input(ctx, `${key}:until`, { type: "date", initial: dayOf(m.expiresAt) }), tr`空着就一直有效；过了这天不再装载。`),
		checkbox(ctx, `${key}:sensitive`, tr`敏感内容（必须写明谁能看）`, (m.tags ?? []).includes(SENSITIVE)),
	];
}
function scopeValues(ctx, key, m = {}) {
	const sensitive = ctx.draft(`${key}:sensitive`, (m.tags ?? []).includes(SENSITIVE));
	return {
		visibleTo: names(ctx.draft(`${key}:visible`, (m.visibleTo ?? []).join(tr`、`))),
		tags: [...(m.tags ?? []).filter((t) => t !== SENSITIVE), ...(sensitive ? [SENSITIVE] : [])],
		expiresAt: endOf(ctx.draft(`${key}:until`, dayOf(m.expiresAt))),
	};
}
const scopeKeys = (key) => [`${key}:visible`, `${key}:until`, `${key}:sensitive`];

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
			m.supersededBy && tag(tr`已被取代`, "strong"),
			m.tags.includes(SENSITIVE) && tag(tr`敏感`, "strong"),
			m.visibleTo?.length > 0 && tag(tr`只给 ${m.visibleTo.join(tr`、`)} 看`),
			m.expiresAt !== undefined && tag(m.expiresAt <= Date.now() ? tr`已到有效期` : tr`有效期到 ${dayOf(m.expiresAt)}`, m.expiresAt <= Date.now() ? "strong" : "")),
		h("p", { className: "memory-content" }, m.content),
		h("p", { className: "hint" }, tr`${SOURCE_LABELS[m.source.kind] ?? m.source.kind} · ${m.source.ref} · 更新于 ${formatTime(m.updatedAt)} · 装全文 ${m.stats.loaded} 次，展开 ${m.stats.opened ?? 0} 次，agent 说用过 ${m.stats.cited} 次`),
		m.source.quote && h("blockquote", null, m.source.quote),
		h("div", { className: "row" },
			m.status === "proposed" && m.canDecide && m.tags.includes(SKILL) && button(ctx, tr`去技能页评测`, () => ctx.go({ view: "knowledge", id: "skills", task: m.namespace.slice("procedural:".length) }), { kind: "primary" }),
			m.status === "proposed" && m.canDecide && !m.tags.includes(SKILL) && [
				button(ctx, tr`确认`, () => run(() => ctx.api.write(`/memories/${mem(m.id)}/confirm`), tr`已确认，之后会生效。`), { kind: "primary", busyKey: key, key: `${key}:confirm` }),
				button(ctx, tr`否决`, () => run(() => ctx.api.write(`/memories/${mem(m.id)}/reject`), tr`已否决`), { busyKey: key, key: `${key}:reject` }),
			],
			button(ctx, tr`纠正`, () => toggle("correct"), { ariaExpanded: String(panel === "correct"), key: `${key}:correct` }),
			m.status === "active" && button(ctx, tr`标过期`, () => toggle("stale"), { ariaExpanded: String(panel === "stale"), key: `${key}:stale` }),
			m.canDecide && !RUN_LAYERS.includes(m.layer) && ["active", "proposed"].includes(m.status) && button(ctx, tr`范围与有效期`, () => toggle("scope"), { ariaExpanded: String(panel === "scope"), key: `${key}:scope` }),
			button(ctx, tr`历史`, () => toggle("history"), { ariaExpanded: String(panel === "history"), key: `${key}:history` }),
			button(ctx, tr`删除`, () => toggle("delete"), { kind: "quiet", ariaExpanded: String(panel === "delete"), key: `${key}:delete` })),
		panel === "stale" && h("div", { className: "panel" }, wasChoice(ctx, key),
			button(ctx, tr`确定标过期`, () => (wasOf(ctx, key) ? run(() => ctx.api.write(`/memories/${mem(m.id)}/stale`, { was: wasOf(ctx, key) }), tr`已标为过期`) : ctx.say(pickWas(), "bad")), { kind: "primary", busyKey: key, key: `${key}:stale:go` })),
		panel === "correct" && h("div", { className: "panel" },
			field(tr`正确的内容`, input(ctx, `${key}:content`, { tagName: "textarea", rows: 3, maxLength: 8192, initial: m.content })),
			m.status === "active" && wasChoice(ctx, key),
			button(ctx, tr`保存纠正`, () => {
				const content = ctx.draft(`${key}:content`, m.content).trim();
				if (!content || content === m.content) return ctx.say(tr`内容没有变化`, "bad");
				if (m.status === "active" && !wasOf(ctx, key)) return ctx.say(pickWas(), "bad");
				return run(async () => {
					const was = wasOf(ctx, key);
					const out = await ctx.api.write(`/memories/${mem(m.id)}/correct`, { content, ...(was ? { was } : {}) });
					ctx.clearDraft(`${key}:content`);
					return out;
				}, tr`已保存新版本`);
			}, { kind: "primary", busyKey: key })),
		panel === "scope" && h("div", { className: "panel" }, scopeFields(ctx, key, m),
			button(ctx, tr`保存`, () => run(async () => {
				const { expiresAt = null, ...rest } = scopeValues(ctx, key, m);
				const out = await ctx.api.write(`/memories/${mem(m.id)}/amend`, { ...rest, expiresAt });
				ctx.clearDraft(...scopeKeys(key));
				return out;
			}, tr`已保存`), { kind: "primary", busyKey: key, key: `${key}:scope:save` })),
		panel === "delete" && h("div", { className: "panel" },
			h("p", null, tr`删除后无法恢复，任何任务都不会再用到它。`),
			button(ctx, tr`确定删除`, () => run(() => ctx.api.write(`/memories/${mem(m.id)}`, undefined, "DELETE"), tr`已删除`), { kind: "danger", busyKey: key })),
		history && lazyBlock(history, (v) => h("ol", { className: "history" }, v.versions.map((x) => h("li", null,
			h("strong", null, tr`第 ${x.version} 版`), ` ${x.content}`, h("span", { className: "hint" }, ` ${formatTime(x.updatedAt)} · ${MEMORY_STATUS_LABELS[x.status] ?? x.status}`))))));
}

const ADD_LAYERS = labels([["user", "我的"], ["project", "项目"], ["procedural", "做法"], ["org", "组织"]]);

/** 手工记一条。能否直接生效由服务端按权限决定，结果如实告诉人 */
function addForm(ctx) {
	const projects = ctx.projects.map((p) => [p.id, p.name]);
	const layers = ADD_LAYERS.filter(([id]) => (id === "org" ? ctx.me.admin : id === "user" || projects.length > 0));
	const layer = ctx.draft("mem:add:layer", "user");
	const result = ctx.draft("mem:add:result", "");
	const save = () => {
		const content = ctx.draft("mem:add:content", "").trim();
		if (!content) return ctx.say(tr`先写要记的内容`, "bad");
		const namespace = layer === "user" ? `user:${ctx.me.actor}` : layer === "org" ? "org" : `${layer}:${ctx.draft("mem:add:project", projects[0][0])}`;
		return ctx.act("mem:add", async () => {
			const { visibleTo, tags, expiresAt } = layer === "user" ? { visibleTo: [], tags: [] } : scopeValues(ctx, "mem:add");
			const { memory, superseded } = await ctx.api.write("/memories", { layer, namespace, content, ...(visibleTo.length ? { visibleTo } : {}), ...(tags.length ? { tags } : {}), ...(expiresAt === undefined ? {} : { expiresAt }) });
			ctx.clearDraft("mem:add:content", ...scopeKeys("mem:add"));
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
				["project", "procedural"].includes(layer) && select(ctx, "mem:add:project", projects, { initial: projects[0][0], ariaLabel: tr`记到哪个项目` })),
			layer === "org" && h("p", { className: "hint" }, tr`组织记忆会进入所有项目的任务，写之前想清楚范围。`),
			layer !== "user" && h("details", { open: ctx.isOpen("mem:add:scope"), on: { toggle: (e) => e.target.open !== ctx.isOpen("mem:add:scope") && ctx.setOpen("mem:add:scope", e.target.open) } },
				h("summary", null, tr`谁能看、有效期`), scopeFields(ctx, "mem:add")),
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

/** 两条记忆说法相反：由人选一条，或者说明两条都对 */
function noticeRow(ctx, n, byId) {
	const key = `notice:${n.id}`;
	const resolve = (keep, message) => ctx.act(key, async () => {
		const scope = keep === "both" ? ctx.draft(`${key}:scope`, "").trim() : "";
		const out = await ctx.api.write(`/memories/notices/${encodeURIComponent(n.id)}/resolve`, keep ? { keep, ...(scope ? { scope } : {}) } : {});
		if (message) ctx.say(out.rerun ? tr`已处理，受影响的任务正在重跑。` : message);
		await ctx.reload();
	});
	const [fresh, old] = [byId.get(n.memoryId), byId.get(n.otherId)];
	if (n.kind !== "possible_conflict" || !fresh || !old) {
		return h("li", null, ts(n.message), h("span", { className: "hint" }, ` ${formatTime(n.at)} `), button(ctx, tr`知道了`, () => resolve(), { kind: "link", busyKey: key, key }));
	}
	const side = (title, m, keep) => h("div", { className: "conflict-side" }, h("p", { className: "hint" }, title), h("p", { className: "memory-content" }, m.content),
		m.canDecide && button(ctx, tr`留这条`, () => resolve(keep, tr`已留下这条，另一条标为过期。`), { busyKey: key, key: `${key}:${keep}`, ariaLabel: tr`留这条：${m.content.slice(0, 40)}` }));
	return h("li", { className: "kb-card", data: { notice: n.id } },
		h("p", null, h("strong", null, tr`这两条可能矛盾，请选一条`), h("span", { className: "hint" }, ` ${formatTime(n.at)}`)),
		h("div", { className: "conflict" }, side(tr`后写的`, fresh, "new"), side(tr`先有的`, old, "old")),
		(fresh.canDecide || old.canDecide) ? h("div", { className: "row" }, fresh.canDecide && field(tr`两条都对时，后写那条只适用于哪里（可不填）`, input(ctx, `${key}:scope`, { maxLength: 500 })), button(ctx, tr`两条都对`, () => resolve("both", tr`记下了，不再提醒。`), { kind: "quiet", busyKey: key, key: `${key}:both` }))
			: h("p", { className: "hint" }, tr`由能管理这类记忆的人来选。`));
}

export const memoryView = {
	async load(ctx) {
		const [list, notices, queue] = await Promise.all([ctx.api.get(`/memories${query(ctx)}`), ctx.api.get("/memories/notices"), ctx.api.get("/memories/review-queue")]);
		// 任务里自动记的条目很多，不点名就不混在一起；但数量要说出来
		const asked = ctx.draft("mem:layer", "") || ctx.draft("mem:q", "").trim();
		const memories = asked ? list.memories : list.memories.filter((m) => !RUN_LAYERS.includes(m.layer));
		const wanted = new Set(notices.notices.filter((n) => n.kind === "possible_conflict").flatMap((n) => [n.memoryId, n.otherId]));
		const known = new Map(list.memories.map((m) => [m.id, m]));
		// 筛选过的列表里不一定有矛盾的那两条
		if ([...wanted].some((id) => !known.has(id))) for (const m of (await ctx.api.get("/memories?status=active")).memories) known.set(m.id, m);
		return { memories, hidden: list.memories.length - memories.length, notices: notices.notices, sides: [...wanted].map((id) => known.get(id)).filter(Boolean), queue: queue.items };
	},
	render(ctx, { memories, hidden, notices, sides, queue }) {
		const byId = new Map(sides.map((m) => [m.id, m]));
		const refilter = () => void ctx.reload();
		const adding = ctx.isOpen("mem:add");
		return h("div", { className: "memory" },
			h("div", { className: "page-head" }, h("h1", null, tr`记忆库`), h("span", { className: "hint" }, tr`${memories.length} 条`),
				button(ctx, tr`记一条`, () => ctx.setOpen("mem:add", !adding), { ariaExpanded: String(adding), key: "mem:add:toggle" })),
			adding && addForm(ctx),
			notices.length > 0 && section(tr`通知`, h("ul", { className: "plain" }, notices.map((n) => noticeRow(ctx, n, byId)))),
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
			hidden > 0 && h("p", { className: "hint" }, tr`另有 ${hidden} 条是任务里自动记的，没有列出。 `, button(ctx, tr`看任务记忆`, () => {
				ctx.setDraft("mem:layer", "task");
				refilter();
			}, { kind: "link", key: "mem:task" })),
			memories.length === 0 ? empty(tr`没有符合条件的记忆。`) : h("ul", { className: "memory-list" }, memories.map((m) => row(ctx, m))),
			queue.length > 0 && section(tr`待清理（${queue.length}）`,
				h("p", { className: "hint" }, tr`太久没用到或常被剔除。标过期后不再装载；留着的三个月内不再问。`),
				batchList(ctx, { key: "mem:queue", entries: queue.map((i) => i.entry), actions: [["stale", tr`标过期`, "primary"], ["keep", tr`留着`, ""]], note: (e) => [" ", tag(QUEUE[queue.find((i) => i.entry.id === e.id)?.reason] ?? "")] })),
			section(tr`导出`,
				button(ctx, tr`导出我的记忆`, () => ctx.act("export", async () => {
					exported = JSON.stringify(await ctx.api.get("/memories/export"), null, 2);
				}), { busyKey: "export" }),
				exported && copyable(ctx, exported, "export:text")));
	},
};
