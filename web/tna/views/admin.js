/** 管理：成员与项目、访问令牌、基线与规模、账单、出站 webhook、审计与导出。普通成员只看得到自己的令牌。 */
import { h, icon } from "../dom.js";
import { labels, tr, ts } from "../i18n.js";
import { AUTONOMY_LABELS, formatDuration, formatMetric, formatTime, formatUsd } from "../model.js";
import { button, checkbox, copyable, empty, field, input, section, select, tag } from "../ui.js";

const TABS = labels({ members: "成员与项目", tokens: "令牌", baselines: "基线与规模", billing: "账单", webhooks: "出站通知", audit: "审计与导出" });
/** 项目负责人管得着的；其余只给管理员 */
const OWNER_TABS = ["members", "tokens", "baselines"];
const SCOPES = labels({ read: "查看", delegate: "委派与评论", review: "回答选择题、要求修改" });
const EVENTS = labels({
	"task.created": "新任务", "contract.confirmed": "契约确认", "decision.requested": "等人决定", "review.requested": "等人审阅", "changes.requested": "要求修改",
	"task.accepted": "已验收", "task.failed": "失败", "task.cancelled": "已取消", "defect.escaped": "逃逸缺陷", "release.recorded": "已上线",
});
const DELIVERY = labels({ pending: "待投递", delivered: "已送达", dead: "死信" });
const ACTIONS = labels({
	"baseline.imported": "导入基线", "baseline.locked": "锁定基线", "size.reviewed": "复核规模", "tenant.exported": "导出整租户", "token.created": "新建令牌", "token.revoked": "撤销令牌",
	"webhook.created": "新建出站订阅", "webhook.disabled": "停用出站订阅", "webhook.redelivered": "重投死信", "grant.set": "授权", "grant.rolled_back": "回滚授权", "policy.confirmed": "确认策略提议", "policy.dismissed": "忽略策略提议",
});
const SIZES = ["S", "M", "L"];
const DAY = 86_400_000;

const table = (head, rows) => h("div", { className: "table-wrap" }, h("table", null,
	h("thead", null, h("tr", null, head.map((t) => h("th", { scope: "col" }, t)))),
	h("tbody", null, rows.map(([first, ...rest]) => h("tr", null, h("th", { scope: "row" }, first), rest.map((v) => h("td", null, v)))))));
const nameOf = (ctx, id) => ctx.project(id)?.name ?? id;
const stat = (name, value, extra) => h("div", { className: "stat" }, h("span", { className: "stat-name" }, name), h("strong", null, value), extra);

/** 不能撤回的动作先展开一句说明，再点一次才做 */
function confirmed(ctx, key, title, explain, run, kind = "danger") {
	const open = ctx.isOpen(key);
	return h("span", { className: "rollback" }, button(ctx, title, () => ctx.setOpen(key, !open), { ariaExpanded: String(open), key }),
		open && h("span", { className: "panel inline" }, h("span", null, explain), button(ctx, tr`确定`, () => ctx.act(key, async () => {
			await run();
			ctx.setOpen(key, false);
			await ctx.reload();
		}), { kind, busyKey: key, key: `${key}:yes` })));
}

function save(blob, name) {
	const url = URL.createObjectURL(blob);
	h("a", { href: url, download: name }).click();
	setTimeout(() => URL.revokeObjectURL(url), 60_000);
}

/** 只显示这一次的明文：收好之前一直在，收好就从内存里抹掉 */
function secretBox(ctx, key, title, hint) {
	const secret = ctx.draft(key, undefined);
	if (!secret) return null;
	return h("div", { className: "notice warn secret", role: "status" }, h("strong", null, title), h("span", null, hint), copyable(ctx, secret, `${key}:text`),
		button(ctx, tr`我已收好`, () => {
			ctx.clearDraft(key);
			ctx.render();
		}, { kind: "primary", key: `${key}:done` }));
}
const showSecret = (ctx, key, out) => {
	// 重放的响应里没有明文
	if (out.secret) ctx.setDraft(key, out.secret);
	else ctx.setNotice({ tone: "warn", title: tr`已经建好了，但明文只在第一次返回，这次拿不到。`, foot: tr`撤销它，再建一个新的。` });
};

/** 勾选一组值；草稿里存成数组 */
function picks(ctx, key, title, options, initial = []) {
	const chosen = ctx.draft(key, initial);
	return h("fieldset", null, h("legend", null, title), h("div", { className: "sizes" }, options.map(([value, text]) => h("label", { className: "check" },
		h("input", {
			type: "checkbox", checked: chosen.includes(value), data: { key: `${key}:${value}` },
			on: {
				change: (e) => {
					ctx.setDraft(key, e.target.checked ? [...chosen, value] : chosen.filter((v) => v !== value));
					ctx.render();
				},
			},
		}), h("span", null, text)))));
}

// ── 成员与项目 ────────────────────────────────────────

const members = {
	load: async () => ({}),
	render: (ctx, { members: { admins, projects } }) => [
		h("p", { className: "hint" }, tr`成员、负责人和自主等级上限写在服务端配置文件里，改完重启生效；这里只读。`),
		section(tr`管理员`, admins.length ? h("p", null, admins.map((a) => tag(a))) : empty(tr`没有配置管理员。`)),
		section(tr`项目（${projects.length}）`, table([tr`项目`, tr`负责人`, tr`成员`, tr`仓库`, tr`自主等级上限`],
			projects.map((p) => [p.name, p.owners.map((o) => tag(o, "accent")), p.members.length ? p.members.map((m) => tag(m)) : "—", p.repos.join(" · "), AUTONOMY_LABELS[p.maxAutonomy] ?? p.maxAutonomy]))),
	],
};

// ── 访问令牌 ──────────────────────────────────────────

const tokens = {
	load: async (ctx) => {
		const all = ctx.me.admin && ctx.draft("token:all", false);
		return ctx.api.get(`/tokens${all ? "?all=1" : ""}`);
	},
	render(ctx, { tokens: list, scopes }) {
		const kind = ctx.draft("token:kind", "personal");
		const create = () => ctx.act("token:create", async () => {
			const projects = ctx.draft("token:projects", []);
			const out = await ctx.api.write("/tokens", {
				kind, name: ctx.draft("token:name", "").trim(), scopes: ctx.draft("token:scopes", ["read"]), days: Number(ctx.draft("token:days", "90")), ...(projects.length ? { projects } : {}),
			});
			showSecret(ctx, "token:secret", out);
			ctx.clearDraft("token:name", "token:projects");
			await ctx.reload();
		});
		return [
			h("p", { className: "hint" }, tr`让 Claude Code、Codex、Cursor 或脚本以你的名义委派和跟进任务。令牌不能验收、确认契约、授权或导出，这些必须你本人在界面上做。`),
			secretBox(ctx, "token:secret", tr`令牌只显示这一次`, tr`现在就存进密码管理器或对应工具的环境变量 TNA_ACCESS_TOKEN。离开后再也看不到。`),
			section(tr`新建令牌`, h("div", { className: "panel form" },
				ctx.me.admin && field(tr`类型`, select(ctx, "token:kind", [["personal", tr`个人：只给自己用`], ["service", tr`服务：给一套系统用，必须限定项目`]], { initial: "personal" })),
				field(tr`名称`, input(ctx, "token:name", { maxLength: 60, placeholder: "claude-code" }), tr`会显示在它做的每件事旁边`),
				picks(ctx, "token:scopes", tr`能做什么`, scopes.map((s) => [s, SCOPES[s] ?? s]), ["read"]),
				picks(ctx, "token:projects", kind === "service" ? tr`限定项目（必选）` : tr`限定项目（不选就是你能看到的全部）`, ctx.projects.map((p) => [p.id, p.name])),
				field(tr`有效期`, select(ctx, "token:days", [["7", tr`7 天`], ["30", tr`30 天`], ["90", tr`90 天`], ["365", tr`365 天`]], { initial: "90" })),
				h("div", { className: "row" }, button(ctx, tr`新建令牌`, create, { kind: "primary", busyKey: "token:create", key: "token:create" })))),
			section(tr`已有的令牌（${list.length}）`,
				ctx.me.admin && h("label", { className: "check" }, h("input", { type: "checkbox", checked: ctx.draft("token:all", false), data: { key: "token:all" }, on: { change: (e) => {
					ctx.setDraft("token:all", e.target.checked);
					void ctx.reload();
				} } }), h("span", null, tr`显示所有人的`)),
				list.length === 0 ? empty(tr`还没有令牌。`) : h("ul", { className: "plain rows" }, list.map((t) => h("li", { data: { id: t.id } },
					h("span", { className: "grow" }, h("strong", null, t.name), " ", tag(t.active ? tr`有效` : t.revokedAt ? tr`已撤销` : tr`已过期`, t.active ? "accent" : ""), t.kind === "service" && tag(tr`服务`), t.owner !== ctx.me.actor && tag(t.owner),
						h("span", { className: "hint block-hint" }, t.scopes.map((s) => SCOPES[s] ?? s).join(tr`、`), " · ", t.projects.length ? t.projects.map((p) => nameOf(ctx, p)).join(tr`、`) : tr`全部项目`, " · ",
							t.revokedAt ? tr`${t.revokedBy} 于 ${formatTime(t.revokedAt)} 撤销` : tr`${formatTime(t.expiresAt)} 到期`, " · ", t.lastUsedAt ? tr`最近用于 ${formatTime(t.lastUsedAt)}` : tr`没用过`)),
					t.active && confirmed(ctx, `revoke:${t.id}`, tr`撤销`, tr`撤销后立刻失效，用它的工具会断开。`, async () => {
						await ctx.api.write(`/tokens/${encodeURIComponent(t.id)}/revoke`);
						ctx.say(tr`令牌已撤销`);
					}))))),
		];
	},
};

// ── 基线与规模 ────────────────────────────────────────

const COLUMNS = "id,proposed_at,released_at,size,hours_pm,hours_dev,hours_qa,escaped_defects";
const hours = (n) => (n === null ? "—" : tr`${Math.round(n * 10) / 10} 小时`);

const baselines = {
	async load(ctx) {
		const [base, sizes] = await Promise.all([ctx.api.get("/baselines"), ctx.api.get("/size-reviews")]);
		return { base: base.projects, sizes: sizes.items };
	},
	render(ctx, { base, sizes }) {
		const project = ctx.draft("base:project", base[0]?.project ?? "");
		const file = ctx.draft("base:file", undefined);
		const submit = () => ctx.act("base:import", async () => {
			const { baseline } = await ctx.api.write("/baselines", { project, format: /\.json$/i.test(file.name) ? "json" : "csv", content: file.text, note: ctx.draft("base:note", "") });
			ctx.clearDraft("base:file", "base:note");
			ctx.say(tr`已导入第 ${baseline.version} 版，共 ${baseline.samples} 条。核对后再锁定。`);
			await ctx.reload();
		});
		return [
			h("p", { className: "hint" }, tr`基线是接入前的历史数据。锁定后，度量页的倍数才有依据；没有锁定的基线时显示「未校准」。`),
			section(tr`导入历史需求`, h("div", { className: "panel form" },
				field(tr`项目`, select(ctx, "base:project", base.map((b) => [b.project, nameOf(ctx, b.project)]), { initial: base[0]?.project ?? "" })),
				field(tr`CSV 或 JSON 文件`, h("input", {
					type: "file", accept: ".csv,.json,text/csv,application/json", data: { key: "base:file" },
					on: {
						change: async (e) => {
							const picked = e.target.files[0];
							if (!picked) return;
							ctx.setDraft("base:file", { name: picked.name, text: await picked.text() });
							ctx.render();
						},
					},
				}), file ? tr`已选 ${file.name}` : tr`有一条不合格就整份不导入，并告诉你是哪条`),
				h("p", { className: "hint" }, tr`列名：`, h("code", null, COLUMNS), tr`。角色列可以有多个，以 hours_ 开头。JSON 是同样内容的对象数组，字段用 proposedAt、releasedAt、hours、escapedDefects。`),
				field(tr`来源说明`, input(ctx, "base:note", { maxLength: 1000, placeholder: tr`例如：2025 下半年 Jira 导出` })),
				h("div", { className: "row" }, button(ctx, tr`导入`, submit, { kind: "primary", busyKey: "base:import", disabled: !file || !project, key: "base:import" })))),
			base.map((b) => section(nameOf(ctx, b.project),
				b.versions.length === 0 ? empty(tr`还没有基线，度量显示「未校准」。`) : b.versions.map((v) => h("div", { className: "baseline", data: { id: `${b.project}:${v.version}` } },
					h("div", { className: "row" }, h("strong", null, tr`第 ${v.version} 版`), b.current === v.version ? tag(tr`现行`, "accent") : v.lockedAt ? tag(tr`已锁定`) : tag(tr`未锁定`),
						tag(v.sufficient ? tr`${v.samples} 条样本` : tr`${v.samples} 条样本，不足 200，未达标`),
						h("span", { className: "hint" }, v.lockedAt ? tr`${v.lockedBy} 于 ${formatTime(v.lockedAt)} 锁定` : tr`${v.importedBy} 于 ${formatTime(v.importedAt)} 导入`, v.note && ` · ${v.note}`),
						!v.lockedAt && confirmed(ctx, `lock:${b.project}:${v.version}`, tr`锁定`, tr`锁定后不能改也不能删，并成为现行基线。`, async () => {
							await ctx.api.write(`/baselines/${encodeURIComponent(b.project)}/${v.version}/lock`);
							ctx.say(tr`已锁定`);
						}, "primary")),
					table([tr`规模`, tr`样本`, tr`每点工时`, tr`周期中位数`, tr`逃逸缺陷率`], v.rows.filter((r) => r.samples > 0).map((r) => [
						r.size ?? tr`全部`, r.samples, hours(r.hoursPerPoint), r.cycleMs === null ? "—" : formatDuration(r.cycleMs), r.escapedRate === null ? "—" : formatMetric({ unit: "ratio", value: r.escapedRate }),
					])))),
				b.calibration && h("div", null, h("h3", null, tr`点数校准（按第 ${b.calibration.version} 版实际工时）`),
					table([tr`规模`, tr`现用点数`, tr`工时中位数`, tr`按工时折算的点数`], b.calibration.sizes.map((s) => [s.size, s.points, hours(s.medianHours), s.suggested ?? "—"])),
					h("p", { className: "hint" }, tr`只作参考。点数全局统一，不会自动改。`)))),
			section(tr`规模复核（${sizes.filter((s) => !s.review).length} 个待办）`,
				h("p", { className: "hint" }, tr`每月从已验收的需求里抽 5%，由项目负责人看规模选得对不对。`),
				sizes.length === 0 ? empty(tr`目前没有抽中的需求。`) : h("ul", { className: "plain rows" }, sizes.map(({ task, month, review }) => h("li", { data: { id: task.id } },
					h("span", { className: "grow" }, button(ctx, task.title, () => ctx.go({ view: "task", id: task.id }), { kind: "link" }), h("span", { className: "hint block-hint" }, tr`${month} · ${nameOf(ctx, task.project)} · 当时选的 ${task.size}`)),
					review ? tag(review.chosen === review.reviewed ? tr`${review.by}：合适` : tr`${review.by}：应该是 ${review.reviewed}`)
						: h("span", { className: "row", role: "group", ariaLabel: tr`应该是哪一档` }, SIZES.map((size) => button(ctx, size, () => ctx.act(`size:${task.id}`, async () => {
							await ctx.api.write(`/size-reviews/${encodeURIComponent(task.id)}`, { size });
							await ctx.reload();
						}), { busyKey: `size:${task.id}`, key: `size:${task.id}:${size}` }))))))),
		];
	},
};

// ── 账单 ──────────────────────────────────────────────

/** 月份按 UTC 切，与服务端一致 */
const months = (now) => Array.from({ length: 12 }, (_, i) => new Date(Date.UTC(new Date(now).getUTCFullYear(), new Date(now).getUTCMonth() - i, 1)).toISOString().slice(0, 7));

const billing = {
	load: (ctx) => ctx.api.get(`/billing?month=${encodeURIComponent(ctx.draft("bill:month", months(Date.now())[0]))}`),
	render(ctx, { bill, alerts }) {
		const money = (n) => (bill.currency === "USD" ? `${n < 0 ? "-" : ""}$${Math.abs(n).toFixed(2)}` : `${n.toFixed(2)} ${bill.currency}`);
		const get = (format) => ctx.act(`bill:${format}`, async () => save(await ctx.api.blob(`/billing?month=${encodeURIComponent(bill.month)}&format=${format}`), `tna-bill-${bill.month}.${format}`));
		const line = (l) => [ctx.projects.some((p) => p.id === l.project) ? button(ctx, l.title, () => ctx.go({ view: "task", id: l.taskId }), { kind: "link" }) : l.title, nameOf(ctx, l.project), l.size, l.points, formatTime(l.at)];
		return [
			h("div", { className: "row filters" },
				select(ctx, "bill:month", months(Date.now()).map((m) => [m, m]), { initial: bill.month, ariaLabel: tr`月份`, onChange: () => void ctx.reload() }),
				h("span", { className: "row" }, button(ctx, tr`下载 CSV`, () => get("csv"), { busyKey: "bill:csv", key: "bill:csv" }), button(ctx, tr`下载 JSON`, () => get("json"), { busyKey: "bill:json", key: "bill:json" }))),
			h("p", { className: "hint" }, tr`只出账单，不接支付渠道，也不会扣款。`, bill.open && tr`这个月还没过完，数字还会变。`),
			h("div", { className: "stats" },
				stat(tr`应付`, money(bill.total), bill.seats.price === 0 && bill.points.price === 0 && h("span", { className: "hint" }, tr`还没有配置价格`)),
				stat(tr`审阅席位`, bill.seats.count, h("span", { className: "hint" }, tr`${money(bill.seats.price)} × ${bill.seats.count} = ${money(bill.seats.amount)}`)),
				stat(tr`已验收需求点`, bill.points.count, h("span", { className: "hint" }, tr`${money(bill.points.price)} × ${bill.points.count} = ${money(bill.points.amount)}`)),
				stat(tr`观察期冲减`, bill.credits.count, h("span", { className: "hint" }, money(-Math.abs(bill.credits.amount))))),
			bill.budget && section(tr`预算`, h("progress", { max: 1, value: Math.min(1, bill.budget.used), ariaLabel: tr`预算用量` }),
				h("p", null, tr`已用 ${Math.round(bill.budget.used * 100)}%，预算 ${money(bill.budget.limit)}`),
				alerts.length > 0 && h("ul", { className: "plain" }, alerts.map((a) => h("li", { className: "hint" }, tr`${formatTime(a.at)} 到达 ${Math.round(a.ratio * 100)}%`)))),
			section(tr`席位`, bill.seats.people.length === 0 ? empty(tr`这个月没有人审阅。`) : table([tr`人`, tr`审阅动作`, tr`最近一次`], bill.seats.people.map((s) => [s.actor, s.actions, formatTime(s.lastAt)]))),
			section(tr`需求点`, bill.points.lines.length === 0 ? empty(tr`这个月没有验收需求。`) : table([tr`需求`, tr`项目`, tr`规模`, tr`点数`, tr`验收于`], bill.points.lines.map(line))),
			bill.credits.lines.length > 0 && section(tr`冲减`, h("p", { className: "hint" }, tr`上线后 14 天内出了缺陷，点数退回。`), table([tr`需求`, tr`项目`, tr`规模`, tr`点数`, tr`发现于`], bill.credits.lines.map(line))),
			section(tr`由产品承担`, h("p", null, tr`${bill.rework.tasks} 个任务的返工和失败花了 ${formatUsd(bill.rework.modelCostUsd)} 模型费用，不计入应付。`)),
		];
	},
};

// ── 出站通知 ──────────────────────────────────────────

const webhooks = {
	async load(ctx) {
		const [hooks, log] = await Promise.all([ctx.api.get("/admin/webhooks"), ctx.api.get("/admin/deliveries")]);
		return { hooks, deliveries: log.deliveries };
	},
	render(ctx, { hooks, deliveries }) {
		const create = () => ctx.act("hook:create", async () => {
			const projects = ctx.draft("hook:projects", []);
			const out = await ctx.api.write("/admin/webhooks", { url: ctx.draft("hook:url", "").trim(), events: ctx.draft("hook:events", []), ...(projects.length ? { projects } : {}) });
			showSecret(ctx, "hook:secret", out);
			ctx.clearDraft("hook:url", "hook:events", "hook:projects");
			await ctx.reload();
		});
		return [
			h("p", { className: "hint" }, tr`任务有进展时，把事件名、任务编号和状态发给别的系统。不含标题和正文。`),
			secretBox(ctx, "hook:secret", tr`签名密钥只显示这一次`, tr`收方用它核对请求头 x-tna-signature。`),
			!hooks.enabled ? empty(tr`还没有启用：需要在服务端配置里写明允许的主机和签名密钥（outbound）。`) : section(tr`新建订阅`, h("div", { className: "panel form" },
				field(tr`地址`, input(ctx, "hook:url", { type: "url", maxLength: 2000, placeholder: `https://${hooks.hosts[0] ?? ""}/` }), tr`只能发到：${hooks.hosts.join(tr`、`)}`),
				picks(ctx, "hook:events", tr`哪些事件`, hooks.events.map((e) => [e, EVENTS[e] ?? e])),
				picks(ctx, "hook:projects", tr`限定项目（不选就是全部）`, ctx.projects.map((p) => [p.id, p.name])),
				h("div", { className: "row" }, button(ctx, tr`新建订阅`, create, { kind: "primary", busyKey: "hook:create", key: "hook:create" })))),
			section(tr`订阅（${hooks.subscriptions.length}）`, hooks.subscriptions.length === 0 ? empty(tr`还没有订阅。`) : h("ul", { className: "plain rows" }, hooks.subscriptions.map((s) => h("li", { data: { id: s.id } },
				h("span", { className: "grow" }, h("code", null, s.url), " ", tag(s.disabledAt ? tr`已停用` : tr`生效`, s.disabledAt ? "" : "accent"),
					h("span", { className: "hint block-hint" }, s.events.map((e) => EVENTS[e] ?? e).join(tr`、`), " · ", s.projects.length ? s.projects.map((p) => nameOf(ctx, p)).join(tr`、`) : tr`全部项目`)),
				!s.disabledAt && confirmed(ctx, `hook:off:${s.id}`, tr`停用`, tr`停用后不能再打开；还没送到的会进死信。`, () => ctx.api.write(`/admin/webhooks/${encodeURIComponent(s.id)}/disable`)))))),
			section(tr`最近的投递`, deliveries.length === 0 ? empty(tr`还没有投递。`) : h("ul", { className: "plain rows" }, deliveries.map((d) => h("li", { data: { id: d.id } },
				h("span", { className: "grow" }, d.status === "dead" ? h("span", { className: "goal-state missed" }, icon("risk"), DELIVERY.dead) : tag(DELIVERY[d.status] ?? d.status), ` ${EVENTS[d.event] ?? d.event} · `, button(ctx, d.taskId, () => ctx.go({ view: "task", id: d.taskId }), { kind: "link" }),
					h("span", { className: "hint block-hint" }, tr`${formatTime(d.createdAt)} · 试了 ${d.attempts} 次`, d.lastResult && ` · ${ts(d.lastResult)}`, d.status === "pending" && d.nextAt && tr` · 下次 ${formatTime(d.nextAt)}`)),
				d.status === "dead" && button(ctx, tr`重投`, () => ctx.act(`redeliver:${d.id}`, async () => {
					await ctx.api.write(`/admin/deliveries/${encodeURIComponent(d.id)}/redeliver`);
					await ctx.reload();
				}), { busyKey: `redeliver:${d.id}`, key: `redeliver:${d.id}` }))))),
		];
	},
};

// ── 审计与导出 ────────────────────────────────────────

const audit = {
	async load(ctx) {
		const before = ctx.draft("audit:before", undefined);
		return ctx.api.get(`/admin/audit?limit=50${before ? `&before=${before}` : ""}`);
	},
	render(ctx, { entries, more }) {
		const checked = ctx.draft("audit:chain", undefined);
		const page = (before) => {
			ctx.setDraft("audit:before", before);
			void ctx.reload();
		};
		const run = () => ctx.act("export", async () => {
			save(await ctx.api.download("/admin/export", { blobs: ctx.draft("export:blobs", false) }), `tna-export-${new Date().toISOString().slice(0, 10)}.ndjson`);
			ctx.say(tr`已下载。用 scripts/tna-verify-export.ts 可以离线校验。`);
			await ctx.reload();
		});
		return [
			section(tr`导出整个租户`, h("p", { className: "hint" }, tr`任务、带哈希链的事件日志、记忆、策略、授权、上下文清单、基线和审计，一个 NDJSON 文件。个人记忆只报数量，由本人在记忆库里自己导出；令牌只有元数据。`),
				checkbox(ctx, "export:blobs", tr`连同证据附件（文件会大很多）`),
				h("div", { className: "row" }, button(ctx, tr`导出`, run, { kind: "primary", busyKey: "export", key: "export" }), h("span", { className: "hint" }, tr`这次导出会记进下面的审计`))),
			section(tr`管理审计`, h("p", { className: "hint" }, tr`授权、策略、令牌、基线、导出和出站订阅的每次改动。只追加，每条带着前一条的哈希。`),
				h("div", { className: "row" }, button(ctx, tr`校验一遍`, () => ctx.act("audit:verify", async () => {
					ctx.setDraft("audit:chain", await ctx.api.get("/admin/audit/verify"));
				}), { busyKey: "audit:verify", key: "audit:verify" }),
				checked && h("p", { className: checked.brokenAt ? "chain broken" : "chain ok" }, icon(checked.brokenAt ? "risk" : "review"), checked.brokenAt ? tr`从第 ${checked.brokenAt} 条起对不上` : tr`${checked.checked} 条都对得上`)),
				entries.length === 0 ? empty(tr`还没有记录。`) : table([tr`时间`, tr`谁`, tr`动作`, tr`对象`, tr`细节`], entries.map((e) => [formatTime(e.at), e.actor.id, ACTIONS[e.action] ?? e.action, h("code", null, e.target),
					Object.keys(e.detail).length ? h("code", { className: "detail" }, JSON.stringify(e.detail)) : "—"])),
				h("div", { className: "row" }, ctx.draft("audit:before", undefined) && button(ctx, tr`回到最新`, () => page(undefined)), more && button(ctx, tr`看更早的`, () => page(entries.at(-1).seq)))),
		];
	},
};

const PANES = { members, tokens, baselines, billing, webhooks, audit };

export const adminView = {
	async load(ctx, route) {
		// 403 表示不是负责人也不是管理员：只剩自己的令牌可看
		const info = await ctx.api.get("/admin/members").catch((err) => {
			if (err.status !== 403) throw err;
		});
		const tabs = ctx.me.admin ? Object.keys(TABS) : info ? OWNER_TABS : ["tokens"];
		const tab = tabs.includes(route.id) ? route.id : tabs[0];
		return { tabs, tab, members: info, ...(await PANES[tab].load(ctx)) };
	},
	render(ctx, data) {
		const tabs = h("nav", { className: "chips tabs", ariaLabel: tr`管理的各部分` }, data.tabs.map((id) => h("button", { type: "button", className: "chip", ariaCurrent: id === data.tab ? "page" : "false", data: { key: `admin:${id}` }, on: { click: () => ctx.go({ view: "admin", id }) } }, TABS[id])));
		// 手机上一行放不下：把当前这一块滑到看得见的地方。只动横向，不带着整页走
		ctx.afterRender(() => {
			const on = tabs.querySelector('[aria-current="page"]');
			tabs.scrollLeft = on.offsetLeft - (tabs.clientWidth - on.offsetWidth) / 2;
		});
		return h("div", { className: "admin" },
			h("div", { className: "page-head" }, h("h1", null, tr`管理`)),
			data.tabs.length > 1 && tabs,
			PANES[data.tab].render(ctx, data));
	},
};
