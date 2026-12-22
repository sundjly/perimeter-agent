/** 侧栏：需要你 / 进行中 / 已结束。独立于主视图取数和重绘，谁也不拖累谁。 */
import { h, icon } from "./dom.js";
import { labels, tr } from "./i18n.js";
import { createLatest, formatWhen, sidebarGroups } from "./model.js";

const ACTIVE = "draft,clarifying,ready,running,waiting,verifying,in_review,changes_requested";
/** 事件密集时最多每秒取一次 */
const MIN_GAP = 1000;
const SETTLED_LIMIT = 30;
const SETTLED_SHOWN = 8;
/** 200 × 5：足够覆盖单人上百个并发任务连同它们的子任务 */
const MAX_PAGES = 5;
const GROUPS = labels([["needs", "需要你"], ["working", "进行中"], ["settled", "已结束"]]);

export function createSide(ctx, { box, count, onCount, onItems = () => {} }) {
	const latest = createLatest();
	const folded = new Set();
	let tasks = [];
	let items = [];
	let digest = [];
	let loaded = false;
	let error = "";
	let project = "";
	let showAll = false;
	let timer;
	let last = 0;

	async function active() {
		const out = [];
		let before = "";
		for (let page = 0; page < MAX_PAGES; page++) {
			const res = await ctx.api.get(`/tasks?state=${ACTIVE}&limit=200${before && `&before=${encodeURIComponent(before)}`}`);
			out.push(...res.tasks);
			if (!res.next) break;
			before = res.next;
		}
		return out;
	}

	async function load() {
		const current = latest("side");
		try {
			// 收件箱页自己会读 /inbox 并把结果交过来，不重复取
			const own = ctx.route.view === "inbox";
			const [open, settled, inbox] = await Promise.all([
				active(),
				ctx.api.get(`/tasks?state=accepted,cancelled,failed&limit=${SETTLED_LIMIT}`),
				own ? undefined : ctx.api.get("/inbox"),
			]);
			if (!current()) return;
			// 两次请求之间状态可能变了，同一任务以更新的一份为准
			const byId = new Map();
			for (const t of [...open, ...settled.tasks]) if (!(byId.get(t.id)?.version > t.version)) byId.set(t.id, t);
			tasks = [...byId.values()];
			if (inbox) {
				items = inbox.items;
				digest = inbox.digest ?? [];
				onItems(items);
			}
			loaded = true;
			error = "";
		} catch (err) {
			if (!current() || err.status === 401) return;
			// 已经有内容时留着旧的，下一次事件会再取
			if (!loaded) error = err.message;
		}
		render();
	}

	function refresh() {
		if (timer) return;
		timer = setTimeout(() => {
			timer = undefined;
			last = Date.now();
			void load();
		}, Math.max(0, last + MIN_GAP - Date.now()));
	}

	function row(group, t) {
		const here = [ctx.route.id, ctx.route.task].includes(t.id);
		const status = group === "needs" ? h("span", { className: "side-status needs" }, t.status)
			: t.moving ? h("span", { className: "spinner", role: "img", ariaLabel: t.status, title: t.status })
				: h("span", { className: "side-status" }, group === "settled" && t.status === tr`已验收` ? formatWhen(t.at, Date.now()) : t.status);
		return h("li", null, h("button", {
			type: "button", role: "link", className: `side-row ${group}`, ariaCurrent: here ? "page" : undefined, title: t.title,
			data: { key: `side:${group}:${t.id}` }, on: { click: () => ctx.go(t.route) },
		}, h("span", { className: "side-title" }, t.title), status));
	}

	function groupView(name, title, rows) {
		if (rows.length === 0) return null;
		const closed = folded.has(name);
		const shown = name === "settled" && !showAll ? rows.slice(0, SETTLED_SHOWN) : rows;
		return h("section", { className: "side-group" },
			h("button", {
				type: "button", className: "side-group-head", ariaExpanded: String(!closed), data: { key: `side:${name}` },
				on: {
					click: () => {
						if (closed) folded.delete(name);
						else folded.add(name);
						render();
					},
				},
			}, title, name !== "needs" && h("span", { className: "side-count" }, rows.length), icon("down")),
			!closed && h("ul", null, shown.map((t) => row(name, t))),
			!closed && shown.length < rows.length && h("button", {
				type: "button", className: "side-more",
				on: {
					click: () => {
						showAll = true;
						render();
					},
				},
			}, tr`再看 ${rows.length - shown.length} 个`));
	}

	function chips(waiting) {
		if (ctx.projects.length < 2) return null;
		const chip = (id, name) => h("button", {
			type: "button", className: "chip", ariaPressed: String(project === id), data: { key: `side:project:${id}` },
			on: {
				click: () => {
					project = id;
					render();
				},
			},
		}, waiting.has(id) && h("span", { className: "needs-dot", role: "img", ariaLabel: tr`有事等你` }), name);
		return h("div", { className: "chips", role: "group", ariaLabel: tr`按项目看` }, chip("", tr`全部`), ctx.projects.map((p) => chip(p.id, p.name)));
	}

	function render() {
		const active = box.contains(document.activeElement) ? document.activeElement.dataset.key : undefined;
		const groups = sidebarGroups(tasks, items, project);
		const waitingCount = items.length;
		count.textContent = waitingCount ? String(waitingCount) : "";
		onCount(waitingCount);
		const empty = GROUPS.every(([name]) => groups[name].length === 0);
		box.replaceChildren(...[
			chips(groups.waiting),
			...GROUPS.map(([name, title]) => groupView(name, title, groups[name])),
			error && h("p", { className: "side-empty" }, tr`任务列表没读到：${error} `, h("button", { type: "button", className: "link", on: { click: refresh } }, tr`重试`)),
			loaded && empty && h("p", { className: "side-empty" }, tr`还没有任务。`),
		].filter(Boolean));
		if (active) box.querySelector(`[data-key="${CSS.escape(active)}"]`)?.focus({ preventScroll: true });
	}

	return {
		refresh,
		render,
		/** 收件箱页读到的结果直接用 */
		setInbox(next, later) {
			items = next;
			digest = later;
			onItems(items);
			render();
		},
		rows: () => sidebarGroups(tasks, items),
		/** 连同摘要里的：接着审下一件时低风险的也算 */
		items: () => [...items, ...digest],
		titleOf: (id) => tasks.find((t) => t.id === id)?.title,
	};
}
