/** 假服务端的企业部分：令牌、基线、规模复核、审计、出站订阅直接跑产品里的存储（内存库），度量与账单用固定素材。 */
import { GOALS } from "../../src/tna/api/metrics/goals.ts";
import { TnaDb } from "../../src/tna/db.ts";
import { calibratePoints, parseBaseline } from "../../src/tna/enterprise/baseline.ts";
import { billCsv, computeBill } from "../../src/tna/enterprise/billing.ts";
import { Enterprise } from "../../src/tna/enterprise/index.ts";
import { OUTBOUND_EVENTS } from "../../src/tna/enterprise/outbound.ts";
import { monthOf } from "../../src/tna/enterprise/sizing.ts";
import { SCOPES } from "../../src/tna/enterprise/tokens.ts";
import { checkFocus } from "../../src/tna/review/focus.ts";

const DAY = 86_400_000;
const WEEK = 7 * DAY;
const TENANT = "demo";

const history = (count) => JSON.stringify(Array.from({ length: count }, (_, i) => {
	const size = "SML"[i % 3];
	const base = { S: 8, M: 26, L: 90 }[size] + (i % 7);
	const from = Date.UTC(2025, 0, 1) + i * DAY / 4;
	return { id: `H-${i}`, proposedAt: new Date(from).toISOString(), releasedAt: new Date(from + base * 9 * 3_600_000).toISOString(), size, hours: { pm: base * 0.2, dev: base * 0.6, qa: base * 0.2 }, escapedDefects: i % 9 === 0 ? 1 : 0 };
}));

const item = (id, label, value, unit, denominator, extra = {}) => ({ id, label, value, unit, numerator: unit === "ratio" && value !== null ? Math.round(value * denominator) : value ?? 0, denominator, ...(GOALS[id] ? { goal: GOALS[id] } : {}), ...extra });
const metricItems = () => [
	item("voah", "每注意力小时已验收需求点（VOAH）", 9.4, "points_per_hour", 5.2, { numerator: 49, target: "相对基线 100 倍", note: "只计上线满 14 天且期内无逃逸缺陷的需求。代理值：3 个需求没有上线记录，以验收时间代替；注意力只含本系统记录到的时间（含花在未验收任务上的，不含观察中需求的），不含会议等" }),
	item("observing_share", "仍在 14 天观察期的需求占比", 0.25, "ratio", 12, { note: "共 9 点，期满且无逃逸缺陷后计入 VOAH" }),
	item("first_pass_rate", "一次通过率", 0.72, "ratio", 25, { target: "90%" }),
	item("contract_confirm_ms", "契约确认时间", 41_000, "ms", 31, { target: "≤ 60 秒", note: "中位数；分母是样本数。从任务创建到人确认契约" }),
	item("review_ms_R1", "审阅时间（R1）", 24_000, "ms", 11, { target: "≤ 30 秒", note: "中位数；分母是样本数。按任务累计界面记录的审阅时长" }),
	item("review_ms_R3", "审阅时间（R3）", null, "ms", 0, { note: "中位数；分母是样本数。按任务累计界面记录的审阅时长" }),
	item("interrupts_per_day", "每人每天打断次数", 5 / 3, "count", 3, { numerator: 5, target: "不超过本人上限", note: "按产生的事项计，分母是有事项的人·天；其中 1 个人·天超过上限，超出的非紧急事项并入了摘要" }),
	item("auto_accept_share", "零注意力任务占比（策略自动验收）", 0.52, "ratio", 25, { target: "50%" }),
	item("r3_missed", "R3 漏判数", null, "count", 0, { note: "不可逆动作登记之前没有人验收或放行过；分母是登记过的不可逆动作数" }),
	item("escaped_defect_rate", "逃逸缺陷率", 0.04, "ratio", 25, { target: "不高于基线", note: "只含有人在系统里登记过的缺陷" }),
	item("human_detection_rate", "人埋点缺陷检出率", null, "ratio", 0, { target: "≥ 90%", note: "参与埋点的人不足 3 位，不给合计，以免推出个人" }),
	item("attribution_accuracy", "归属判断准确率", 0.96, "ratio", 50, { target: "≥ 95%", note: "线上口径：系统判断归属的消息里，事后没有被人改归属或撤销的占比；主动撤销也算判错，只会低估" }),
	item("repeated_explanations", "重复解释次数", null, "count", 0, { target: "趋近于 0", note: "记忆质量统计还没接上" }),
	item("cycle_ms", "需求交付周期", 30 * 3_600_000, "ms", 12, { target: "≤ 1 个工作日", note: "中位数；分母是样本数。从进入本系统到上线，日历时间；不含此前排队" }),
	item("cost_per_outcome_usd", "单位成果成本", 2.31, "usd", 12, { note: "只含记录到的模型费用，含子任务；占人工成本的比例另列" }),
	item("cost_vs_human", "单位成果成本占等价人工成本", null, "ratio", 0, { target: "≤ 10%", note: "没有配置人工时薪" }),
	item("first_week_usable", "首周可用率", 1, "ratio", 2, { target: "≥ 80%", note: "接入（项目里出现第一个任务）后 7 天内交付第一个已验收需求的团队占比；未满 7 天的不计入" }),
];
/** 走势固定：第二周没有数据，其余慢慢变好 */
const trendOf = (now, weeks) => ({
	from: now - weeks * WEEK, to: now,
	series: [["voah", 4, 9.4], ["cycle_ms", 90 * 3_600_000, 30 * 3_600_000], ["first_pass_rate", 0.5, 0.72], ["contract_confirm_ms", 95_000, 41_000], ["auto_accept_share", 0.2, 0.52], ["repeated_explanations", null, null]].map(([id, from, to]) => {
		const { note: _note, value: _value, ...head } = metricItems().find((m) => m.id === id);
		return { ...head, points: Array.from({ length: weeks }, (_, i) => ({ from: now - (weeks - i) * WEEK, to: now - (weeks - 1 - i) * WEEK, value: from === null || i === 1 ? null : from + (to - from) * (i / (weeks - 1)), numerator: i, denominator: from === null || i === 1 ? 0 : 4 })) };
	}),
});

export function enterpriseRoutes(route, { projects, summary, isGovernor, Fail, missing }) {
	const clock = { now: () => Date.now() };
	const db = new TnaDb(":memory:", clock);
	const ent = new Enterprise(db, { headSeq: () => 0 }, [], { outbound: { hosts: ["hooks.example.com"], signingKey: "k".repeat(32) }, billing: { seatPrice: 30, pointPrice: 12, monthlyBudget: 100 } });
	const as = (actor) => ({ tenantId: TENANT, actor: { kind: "human", id: actor } });
	const lin = as("lin");
	const seed = ent.baselines.import(lin, "account", parseBaseline("json", history(240)), "2025 Jira");
	ent.baselines.lock(lin, "account", seed.version);
	ent.baselines.import(lin, "pay", parseBaseline("json", history(30)), "");
	ent.tokens.create(lin, { kind: "personal", name: "claude-code", scopes: ["read", "delegate"], projects: ["account"], days: 90 });
	const { subscription } = ent.outbound.subscribe(lin, { url: "https://hooks.example.com/tna", events: ["task.accepted"], projects: [] });
	db.run("INSERT INTO tna_outbound_deliveries (tenant_id, id, subscription_id, event, task_id, payload, created_at, attempts, status, next_at, last_result, finished_at) VALUES (?,?,?,?,?,?,?,?,?,?,?,?)",
		TENANT, "dl_1", subscription.id, "task.accepted", "t-login", "{}", Date.now() - DAY, 7, "dead", null, "HTTP 500", Date.now() - DAY / 2);

	/** 产品里的错误原样变成假服务端的错误 */
	const real = (fn) => (args) => {
		try {
			return fn(args);
		} catch (err) {
			if (err?.name !== "TnaError") throw err;
			throw new Fail(err.code === "conflict" ? 409 : err.code === "not_found" ? 404 : 400, err.code, err.message);
		}
	};
	const admin = (fn) => real((args) => {
		if (!isGovernor()) throw new Fail(403, "forbidden", "只有管理员可以做这件事");
		return fn(args);
	});
	const reviews = new Map();

	route("GET", "/metrics", real(() => {
		const row = (project, size, value, denominator, base, multiple) => ({ project, size, value, numerator: 1, denominator, baseline: base === null ? null : { version: 1, value: base, samples: size === null ? 240 : 80, sufficient: true }, multiple });
		return {
			generatedAt: Date.now(), items: metricItems(),
			groups: {
				voah: [row("account", null, 9.4, 5.2, 0.07, 9.4 / 0.07), row("account", "M", 6.2, 3, 0.1, 62), row("pay", null, 3, 1, null, null)],
				cycle_ms: [row("account", null, 30 * 3_600_000, 9, 260 * 3_600_000, 260 / 30), row("account", "M", 26 * 3_600_000, 6, 250 * 3_600_000, 250 / 26), row("pay", null, 40 * 3_600_000, 3, null, null)],
				escaped_rate: [row("account", null, 0.04, 9, 0.11, null), row("account", "M", 0, 6, 0.1, null), row("pay", null, 0, 3, null, null)],
			},
		};
	}));
	route("GET", "/metrics/trend", real(({ query }) => trendOf(Date.now(), Number(query.get("weeks") ?? 12))));

	route("GET", "/admin/members", admin(() => ({
		admins: ["lin"], projects: projects.map((p) => ({ id: p.id, name: p.name, owners: [p.owner], members: ["wang", "zhao"], repos: p.repos.map((r) => r.id), maxAutonomy: "L4" })),
		outbound: { enabled: true, hosts: ["hooks.example.com"], events: OUTBOUND_EVENTS },
	})));
	const shown = (tokens) => tokens.map((t) => ({ ...t, active: t.revokedAt === undefined }));
	route("GET", "/tokens", real(({ actor, query }) => ({ tokens: shown(ent.tokens.list(TENANT, query.get("all") ? undefined : actor)), scopes: SCOPES })));
	route("POST", "/tokens", real(({ body, actor }) => ent.tokens.create(as(actor), { projects: [], ...body })));
	route("POST", "/tokens/:id/revoke", real(({ params: [id], actor }) => ({ token: ent.tokens.revoke(as(actor), id) })));
	route("GET", "/baselines", admin(() => ({
		projects: projects.map(({ id }) => {
			const versions = ent.baselines.list(TENANT, id);
			const current = ent.baselines.current(TENANT, id);
			const from = current ?? versions[0];
			return { project: id, versions, current: current?.version ?? null, calibration: from ? { version: from.version, sizes: calibratePoints(ent.baselines.records(TENANT, id, from.version)) } : null };
		}),
	})));
	route("POST", "/baselines", admin(({ body, actor }) => ({ baseline: ent.baselines.import(as(actor), body.project, parseBaseline(body.format, body.content), body.note) })));
	route("POST", "/baselines/:project/:version/lock", admin(({ params: [project, version], actor }) => ({ baseline: ent.baselines.lock(as(actor), project, Number(version)) })));
	route("GET", "/size-reviews", admin(() => ({ items: [{ task: { ...summary("t-login"), size: "M" }, month: monthOf(Date.now()), ...(reviews.has("t-login") ? { review: reviews.get("t-login") } : {}) }] })));
	route("POST", "/size-reviews/:taskId", admin(({ params: [id], body, actor }) => {
		if (id !== "t-login") throw missing();
		const review = { taskId: id, month: monthOf(Date.now()), chosen: "M", reviewed: body.size, by: actor, at: Date.now(), note: "" };
		reviews.set(id, review);
		return { review };
	}));

	const billOf = (month) => {
		const at = Date.parse(`${month}-01T00:00:00Z`) + 3_600_000;
		const task = (id, title, size, over = {}) => ({ id, title, size, project: "account", kind: "requirement", state: "accepted", enteredAt: { accepted: at }, relations: { children: [] }, usage: { costUsd: 0.42 }, escapedDefects: 0, submissions: 1, ...over });
		return computeBill({ month, tasks: [task("t-login", "登录页改造", "M"), task("t-auth", "验证码组件", "S")], eventsOf: () => [], paces: [{ actor: "lin", at }, { actor: "wang", at }], config: { ...ent.billing }, now: Date.now() });
	};
	route("GET", "/billing", admin(({ query }) => {
		const bill = billOf(query.get("month"));
		if (query.get("format") === "csv") return { raw: { type: "text/csv", body: billCsv(bill) } };
		if (query.get("format") === "json") return { raw: { type: "application/json", body: JSON.stringify(bill) } };
		return { bill, alerts: [{ ratio: 0.8, total: bill.total, at: Date.now() - DAY }], payment: "none" };
	}));
	route("GET", "/admin/audit", admin(({ query }) => ({ entries: ent.audit.list(TENANT, { limit: 50, ...(query.get("before") ? { before: Number(query.get("before")) } : {}) }), more: false })));
	route("GET", "/admin/audit/verify", admin(() => ent.audit.verify(TENANT)));
	route("POST", "/admin/export", admin(({ actor, body }) => {
		ent.audit.record(as(actor), "tenant.exported", TENANT, { blobs: body.blobs });
		return { raw: { type: "application/x-ndjson", body: "{}\n" } };
	}));
	route("GET", "/admin/webhooks", admin(() => ({ enabled: true, hosts: ent.outbound.hosts, events: OUTBOUND_EVENTS, subscriptions: ent.outbound.list(TENANT) })));
	route("POST", "/admin/webhooks", admin(({ body, actor }) => ent.outbound.subscribe(as(actor), { projects: [], ...body })));
	route("POST", "/admin/webhooks/:id/disable", admin(({ params: [id], actor }) => ({ subscription: ent.outbound.disable(as(actor), id) })));
	route("GET", "/admin/deliveries", admin(() => ({ deliveries: ent.outbound.deliveries(TENANT) })));
	route("POST", "/admin/deliveries/:id/redeliver", admin(({ params: [id], actor }) => ({ delivery: ent.outbound.redeliver(as(actor), id) })));

	let focus = { digestAt: [], timeZone: "UTC" };
	route("GET", "/me/focus", real(() => ({ focus, adminLimit: 8 })));
	route("POST", "/me/focus", real(({ body }) => ({ focus: (focus = checkFocus(body, 8)), adminLimit: 8 })));
	return { ent, close: () => db.close?.() };
}
