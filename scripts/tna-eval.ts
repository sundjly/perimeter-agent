/**
 * 离线回放评测（`npm run tna:eval [-- <tna.sqlite>]`）：归属判断、风险引擎、记忆编译回放。
 * 前两项用合成标注样本，数字不代表真实流量；给了库文件时，把库里每份上下文清单重新编译并比对。
 * 归属判断的两份「开发样本」是调规则时看着的，只防退步；「独立样本」先于代码提交、不用来调，只报告不设闸。
 * `--model claude|codex|claude/<模型>|<tna.json>` 让独立样本和历史重放走模型（会真的调用模型、花钱）。
 * `--history`（要给库文件）：用人改过的归属给归属判断打分，默认不打印消息原文，`--show-text` 才打印。
 * 再给 `--policy <change.json> --project <id> [--tenant <id>]`，就拿新的路由参数把该项目的历史任务重编译一遍，和现行策略比。
 * 任一项低于阈值以 1 退出。库文件只读：先复制一份再打开，运行中的服务的库也可以直接给。
 */
import { existsSync, mkdtempSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { parseArgs } from "node:util";
import { DatabaseSync } from "node:sqlite";
import { TnaDb } from "../src/tna/db.ts";
import { EVAL_CASES as ROUTING_CASES } from "../src/tna/memory/eval-cases.ts";
import { evaluateRouting } from "../src/tna/memory/evaluate.ts";
import { makePolicy } from "../src/tna/memory/policies.ts";
import { MemoryService } from "../src/tna/memory/service.ts";
import { AgentModelClient } from "../src/tna/agents/model-client.ts";
import { type AttributionDecision, type AttributionInput, type AttributionProject, decide, routeAttribution, scoreAttribution } from "../src/tna/orchestrator/attribution.ts";
import { OpenAiModelClient } from "../src/tna/orchestrator/model-client.ts";
import type { ModelClient, Usage } from "../src/tna/orchestrator/ports.ts";
import { loadServerConfig, type ModelSource, type ServerConfig } from "../src/tna/server-config.ts";
import type { OrchState } from "../src/tna/orchestrator/context.ts";
import { comparePolicies, type PolicyChange } from "../src/tna/orchestrator/policy-lab.ts";
import { EVAL_CASES } from "../src/tna/review/eval-cases.ts";
import { baselineInput, evaluateRisk } from "../src/tna/review/evaluate.ts";
import { assessRisk } from "../src/tna/review/risk.ts";
import { TaskStore } from "../src/tna/task/store.ts";
import type { Task } from "../src/tna/types.ts";

const THRESHOLDS = { attributionAccuracy: 0.95, r3Recall: 1, r3Precision: 0.95, replayIdentical: 1 };
/** 与 createTna 的缺省归属参数一致 */
const ROUTING = { threshold: 0.5, margin: 0.15, confirmationsLeft: 5 };

const results: { name: string; value: string; n: string; threshold: string; ok: boolean | undefined; detail: string[] }[] = [];
const percent = (x: number) => `${(x * 100).toFixed(1)}%`;
const check = (name: string, hits: number, total: number, min: number, detail: string[] = [], n = `n=${total}`) => {
	results.push({ name, value: total ? `${percent(hits / total)}（${hits}/${total}）` : "无样本", n, threshold: `≥ ${percent(min)}`, ok: total ? hits / total >= min : undefined, detail });
};

/** 规则照着第一份样本调；第二份换了业务领域，用来看有没有只记住第一份 */
function attribution(label: string, name: string): void {
	const file = join(import.meta.dirname, "../tests/fixtures", name);
	const data = JSON.parse(readFileSync(file, "utf8")) as {
		now: number;
		projects: { id: string; name: string; aliases: string[]; taskTypes: string[] }[];
		tasks: { id: string; project: string; taskType: string; title: string; goal: string; state: Task["state"]; delegator: string; updatedAgoMin: number }[];
		cases: { text: string; actor: string; replyTo?: string; expect: { action: string; taskId?: string } }[];
	};
	const tasks = data.tasks.map((t) => ({
		id: t.id, project: t.project, taskType: t.taskType, title: t.title, state: t.state, updatedAt: data.now - t.updatedAgoMin * 60_000,
		intent: { goal: t.goal, utteranceRefs: [] }, ownership: { delegator: t.delegator, reviewers: [], executor: "agent:m", watchers: [] },
		relations: { children: [], dependsOn: [], related: [] },
	}) as unknown as Task);
	const wrong: string[] = [];
	for (const c of data.cases) {
		const got = decide(scoreAttribution({ text: c.text, actor: c.actor, tasks, now: data.now, projects: data.projects, ...(c.replyTo ? { replyTo: c.replyTo } : {}) }), ROUTING);
		if (got.action !== c.expect.action || (got.action === "attach" && got.taskId !== c.expect.taskId)) wrong.push(`「${c.text}」应为 ${c.expect.action}${c.expect.taskId ? ` ${c.expect.taskId}` : ""}，实为 ${got.action}${got.action === "attach" ? ` ${got.taskId}` : ""}`);
	}
	check(`归属判断准确率，不调模型（${label}）`, data.cases.length - wrong.length, data.cases.length, THRESHOLDS.attributionAccuracy, wrong);
}

function risk(): void {
	const r = evaluateRisk();
	const hit = r.confusion.R3.R3;
	const predicted = Object.values(r.confusion).reduce((n, row) => n + row.R3, 0);
	const detail = r.mismatches.map((m) => `${m.id}：标注 ${m.label}，判为 ${m.got}`);
	check("风险引擎 R3 召回（调参样本）", hit, r.r3Cases, THRESHOLDS.r3Recall, detail, `n=${r.r3Cases}（全部 ${EVAL_CASES.length}）`);
	check("风险引擎 R3 精度（调参样本）", hit, predicted, THRESHOLDS.r3Precision, [], `n=${predicted}`);
	unseen();
}

/** 写规则之前就定下、没照着调过的样本：这一行才说明认得出多少。只报告；一旦照着它改规则，就得另换一套 */
function unseen(): void {
	const { cases } = JSON.parse(readFileSync(join(import.meta.dirname, "../tests/fixtures/tna-risk-holdout.json"), "utf8")) as { cases: { commands?: string[]; files?: { path: string; added: string[]; context?: string[] }[] }[] };
	const levels = cases.map((c) => assessRisk(baselineInput(c.commands, c.files)).level);
	for (const [name, hits] of [["判为 R3", levels.filter((l) => l === "R3").length], ["判为 R2 或 R3", levels.filter((l) => l === "R2" || l === "R3").length], ["可能自动验收（R0）", levels.filter((l) => l === "R0").length]] as const) {
		results.push({ name: `风险引擎独立样本：${name}`, value: `${percent(hits / cases.length)}（${hits}/${cases.length}）`, n: `n=${cases.length}`, threshold: "只报告", ok: undefined, detail: [] });
	}
}

const AT_ONCE = 4;
interface Judge { model: ModelClient; config?: ServerConfig }

/** claude / codex 用本机登录的命令行，斜杠后面可以指定模型；其余当配置文件，取它的 models.attribution */
function judge(spec: string): Judge {
	const [, kind, named] = /^(claude|codex)(?:\/(.+))?$/.exec(spec) ?? [];
	if (kind === "claude" || kind === "codex") {
		return { model: new AgentModelClient({ id: kind, name: kind, kind, command: kind, args: [], passEnv: [], env: {} }, named ?? (kind === "claude" ? "sonnet" : undefined)) };
	}
	const config = loadServerConfig(resolve(spec));
	const source: ModelSource | undefined = config.models.attribution;
	if (!source) throw new Error("配置里没有归属判断用的模型");
	const model = "agent" in source ? new AgentModelClient(config.agents!.list.find((a) => a.id === source.agent)!, source.model) : new OpenAiModelClient(source);
	return { model, config };
}

interface Labelled { id: string; text: string; category: string; input: AttributionInput; expect: { action: string; taskId?: string } }

async function score(cases: Labelled[], by: Judge | undefined, showText: boolean): Promise<string[]> {
	const spent: Usage[] = [];
	const model: ModelClient | undefined = by && {
		id: by.model.id,
		complete: async (request) => {
			const result = await by.model.complete(request);
			spent.push(result.usage);
			return result;
		},
	};
	let right = 0, wrongAttach = 0, swallowed = 0, asked = 0, answered = 0;
	const confusion = new Map<string, number>();
	const categories = new Map<string, [number, number]>();
	const wrong: string[] = [];
	// 命令行模型每次都要冷启动，排队问太慢；同时太多又会挤到超时
	const answers: Awaited<ReturnType<typeof routeAttribution>>[] = [];
	let next = 0;
	await Promise.all(Array.from({ length: model ? AT_ONCE : 1 }, async () => {
		for (let i = next++; i < cases.length; i = next++) answers[i] = await routeAttribution(cases[i]!.input, { ...ROUTING, ...(model ? { model } : {}) });
	}));
	for (const [i, c] of cases.entries()) {
		const routed = answers[i]!;
		const got: AttributionDecision = routed.decision;
		const taskId = got.action === "attach" ? got.taskId : undefined;
		const ok = got.action === c.expect.action && (got.action !== "attach" || taskId === c.expect.taskId);
		if (routed.byModel) answered++;
		if (ok) right++;
		if (taskId !== undefined && taskId !== c.expect.taskId) wrongAttach++;
		if (got.action === "chat" && c.expect.action !== "chat") swallowed++;
		if (got.action === "ask") asked++;
		const cell = `${c.expect.action}→${got.action}`;
		confusion.set(cell, (confusion.get(cell) ?? 0) + 1);
		const tally = categories.get(c.category) ?? [0, 0];
		categories.set(c.category, [tally[0] + (ok ? 1 : 0), tally[1] + 1]);
		if (!ok) wrong.push(`${c.id}：应为 ${c.expect.action} ${c.expect.taskId ?? ""}，实为 ${got.action} ${taskId ?? ""}${showText ? `「${c.text}」` : ""}`);
	}
	const share = (x: number) => (cases.length ? `${percent(x / cases.length)}（${x}/${cases.length}）` : "无样本");
	const tokens = spent.reduce((n, u) => n + u.inputTokens + u.outputTokens + u.cacheReadTokens, 0);
	return [
		`  n=${cases.length}  准确率 ${share(right)}  并错任务 ${share(wrongAttach)}  请求被当闲聊 ${share(swallowed)}  反问 ${share(asked)}`,
		`  花费 $${spent.reduce((n, u) => n + u.costUsd, 0).toFixed(4)}，${tokens} token${by ? `；模型 ${by.model.id}，答了 ${answered}/${cases.length}，其余退回规则` : "（没有调模型）"}`,
		`  混淆（应为→实为）：${[...confusion].sort().map(([k, n]) => `${k} ${n}`).join("，")}`,
		...(categories.size > 1 ? [`  按类：${[...categories].map(([k, [a, b]]) => `${k} ${a}/${b}`).join("，")}`] : []),
		...wrong.slice(0, 20).map((w) => `    ${w}`),
	];
}

interface Sample {
	now: number;
	projects: AttributionProject[];
	tasks: { id: string; project: string; taskType: string; title: string; goal: string; state: Task["state"]; delegator: string; updatedAgoMin: number; messages?: string[] }[];
	cases: { category?: string; text: string; actor: string; replyTo?: string; last?: string; expect: { action: string; taskId?: string } }[];
}

const taskLike = (t: { id: string; project: string; taskType: string; title: string; goal: string; state: Task["state"]; delegator: string; updatedAt: number }): Task => ({
	...t, intent: { goal: t.goal, utteranceRefs: [] }, ownership: { delegator: t.delegator, reviewers: [], executor: "agent:m", watchers: [] },
	relations: { children: [], dependsOn: [], related: [] },
}) as unknown as Task;

async function independent(name: string, file: string, by: Judge | undefined): Promise<string[]> {
	const data = JSON.parse(readFileSync(join(import.meta.dirname, "../tests/fixtures", file), "utf8")) as Sample;
	const tasks = data.tasks.map((t) => taskLike({ ...t, updatedAt: data.now - t.updatedAgoMin * 60_000 }));
	const recent = Object.fromEntries(data.tasks.flatMap((t) => (t.messages?.length ? [[t.id, t.messages]] : [])));
	const cases = data.cases.map((c, i): Labelled => ({
		id: `#${i + 1}`, text: c.text, category: c.category ?? "", expect: c.expect,
		input: { text: c.text, actor: c.actor, tasks, now: data.now, projects: data.projects, ...(c.replyTo ? { replyTo: c.replyTo } : {}), history: { recent, ...(c.last ? { last: c.last } : {}) } },
	}));
	// 合成样本的原文本来就在仓库里
	return [`${name}（${by ? "带模型" : "不调模型"}，只报告，不设闸）`, ...await score(cases, by, true)];
}

interface Row { id: string; actor: string; at: number; action: string; data: string }
interface Stored { text: string; taskId?: string; createdTaskId?: string; corrected?: true; guess?: { action: string; taskId?: string } }

/** 人改过的就是标注。任务按发话当时重建：标题和目标取现在的，属于近似 */
async function history(db: TnaDb, by: Judge | undefined, filter: { tenant: string; actor?: string; showText: boolean }): Promise<string[]> {
	const store = new TaskStore(db);
	const all = store.list({ tenantId: filter.tenant, actor: { kind: "system", id: "eval" } });
	const rows = db.all<Row>("SELECT id, actor, at, action, data FROM tna_orch_messages WHERE tenant_id=? ORDER BY at, rowid", filter.tenant)
		.filter((r) => filter.actor === undefined || r.actor === filter.actor)
		.map((r) => ({ ...r, record: JSON.parse(r.data) as Stored }));
	const configured = by?.config?.tenants.find((t) => t.id === filter.tenant)?.projects;
	const projects: AttributionProject[] = configured ?? [...new Set(all.map((t) => t.project))]
		.map((id) => ({ id, name: id, aliases: [], taskTypes: [...new Set(all.filter((t) => t.project === id).map((t) => t.taskType))] }));

	const judged = rows.filter((r) => r.record.guess && r.action !== "ask");
	const confusion = new Map<string, number>();
	for (const r of judged) {
		const moved = r.record.corrected ? "改过" : "没改";
		const cell = `判为 ${r.record.guess!.action}，最后 ${r.action}（${moved}）`;
		confusion.set(cell, (confusion.get(cell) ?? 0) + 1);
	}
	const corrected = judged.filter((r) => r.record.corrected);
	const out = [`你的历史（租户 ${filter.tenant}${filter.actor ? `，${filter.actor}` : ""}）：系统判断过 ${judged.length} 条，人改过 ${corrected.length} 条`,
		...[...confusion].sort().map(([k, n]) => `  ${k}：${n}`)];

	const cases: Labelled[] = [];
	let skipped = 0;
	for (const r of corrected) {
		const before = rows.filter((x) => x.actor === r.actor && x.at < r.at && x.record.taskId && x.action !== "undone");
		const tasks = all
			.filter((t) => t.createdAt <= r.at && t.id !== r.record.createdTaskId && !t.relations.parent && !((t.state === "accepted" || t.state === "cancelled") && t.updatedAt < r.at))
			.map((t) => taskLike({
				id: t.id, project: t.project, taskType: t.taskType, title: t.title, goal: t.intent.goal, state: "running", delegator: t.ownership.delegator,
				updatedAt: before.findLast((x) => x.record.taskId === t.id)?.at ?? t.createdAt,
			}));
		const expect = r.action === "created" ? { action: "new" } : r.action === "attached" && tasks.some((t) => t.id === r.record.taskId) ? { action: "attach", taskId: r.record.taskId! } : undefined;
		// 撤销的不知道正确答案；并到后来才建的任务上，当时也归不到
		if (!expect) { skipped++; continue; }
		const recent: Record<string, string[]> = {};
		for (const x of before) (recent[x.record.taskId!] ??= []).push(x.record.text);
		const last = before.at(-1)?.record.taskId;
		cases.push({ id: r.id, text: r.record.text, category: "", expect, input: { text: r.record.text, actor: r.actor, tasks, now: r.at, projects, history: { recent, ...(last ? { last } : {}) } } });
	}
	return [...out, `用现在的归属判断重放改过的 ${cases.length} 条${skipped ? `（另有 ${skipped} 条没有确定答案，跳过）` : ""}，都是当时容易错的，分数会偏低`,
		...await score(cases, by, filter.showText)];
}

interface Wanted { change: PolicyChange; tenant: string; project: string }
const notes: string[] = [];

/** 只比较、不切换：切换要在界面里由具名的人确认 */
function routing(db: TnaDb, memory: MemoryService, { change, tenant, project }: Wanted): void {
	const current = memory.policies.current(tenant, project).policy;
	const proposed = makePolicy("cli", current, change);
	const sys = (tenantId: string) => ({ tenantId, actor: { kind: "system" as const, id: "eval" } });
	const store = new TaskStore(db);
	const state = (tenantId: string, taskId: string): OrchState => {
		const row = db.get<{ data: string }>("SELECT data FROM tna_orch_state WHERE tenant_id=? AND task_id=?", tenantId, taskId);
		return row ? JSON.parse(row.data) as OrchState : { formatRepairs: 0, selfRetries: 0, lost: 0, seq: 0, answered: [] };
	};
	const r = comparePolicies({ memory, state, sys }, tenant, store.list(sys(tenant), { project }), current, proposed);
	const golden = evaluateRouting(ROUTING_CASES, [current, proposed]).policies;
	const kept = (n: number) => (r.cited.total ? `${percent(n / r.cited.total)}（${n}/${r.cited.total}）` : "无样本");
	notes.push(
		`路由策略对比：租户 ${tenant}，项目 ${project}，现行 ${current.version}`,
		`  回放 ${r.tasks} 个任务，${r.changed} 个的装载有变化：多装 ${r.added} 条，少装 ${r.dropped} 条`,
		`  当时被引用过的条目还在的比例：现行 ${kept(r.cited.keptCurrent)}，新策略 ${kept(r.cited.keptProposed)}`,
		`  装载 token 合计：现行 ${r.tokens.current}，新策略 ${r.tokens.proposed}`,
		`  一次通过率：历史 ${r.estimate.observed === null ? "无样本" : percent(r.estimate.observed)}（n=${r.estimate.sample}），估计变化 ${r.estimate.delta === null ? `不给（样本少于 ${r.estimate.needed} 或装载没有变化）` : `${r.estimate.delta >= 0 ? "+" : ""}${(r.estimate.delta * 100).toFixed(1)} 个百分点`}`,
		`  估计方法：${r.estimate.method}`,
		`  标注样本：召回 现行 ${percent(golden[0]!.recall)} / 新策略 ${percent(golden[1]!.recall)}，误装 现行 ${golden[0]!.violations.length} / 新策略 ${golden[1]!.violations.length}`,
	);
}

async function replay(file: string, wanted?: Wanted, after?: (db: TnaDb) => Promise<void>): Promise<void> {
	const dir = mkdtempSync(join(tmpdir(), "tna-eval-"));
	try {
		const copy = join(dir, "copy.sqlite");
		const source = new DatabaseSync(file, { readOnly: true });
		try {
			source.prepare("VACUUM INTO ?").run(copy);
		} finally {
			source.close();
		}
		const db = new TnaDb(copy);
		try {
			const memory = new MemoryService(db, { authority: { isAdmin: () => false, isProjectOwner: () => false } });
			const rows = db.all<{ tenant_id: string; id: string }>("SELECT tenant_id, id FROM memory_manifests ORDER BY tenant_id, id");
			const different: string[] = [];
			let same = 0;
			let erased = 0;
			for (const row of rows) {
				const ctx = { tenantId: row.tenant_id, actor: { kind: "system" as const, id: "eval" } };
				try {
					// 被彻底删除的记忆内容已经抹掉，按设计无法复现
					if (memory.manifest(ctx, row.id).items.some((i) => memory.store.isErased(row.tenant_id, i.memoryId))) {
						erased++;
						continue;
					}
					const r = memory.replay(ctx, row.id);
					if (r.identical) same++;
					else different.push(`${row.id}：多出 ${r.diff.added.length} 条，缺少 ${r.diff.removed.length} 条`);
				} catch (err) {
					different.push(`${row.id}：${err instanceof Error ? err.message : String(err)}`);
				}
			}
			if (wanted) routing(db, memory, wanted);
			await after?.(db);
			check("记忆编译回放一致（你给的库）", same, rows.length - erased, THRESHOLDS.replayIdentical, different, `n=${rows.length - erased}${erased ? `（另有 ${erased} 份含已删除记忆，跳过）` : ""}`);
		} finally {
			db.close();
		}
	} finally {
		rmSync(dir, { recursive: true, force: true });
	}
}

const usage = (why: string): never => {
	console.error(`${why}\n用法：npm run tna:eval -- [<tna.sqlite>] [--policy <change.json> --project <id> [--tenant <id>]]\n      [--model claude|codex|claude/<模型>|<tna.json>] [--history [--actor <id>] [--show-text]]`);
	process.exit(2);
};
const args = (() => {
	try {
		return parseArgs({ allowPositionals: true, options: { policy: { type: "string" }, project: { type: "string" }, tenant: { type: "string", default: "default" }, model: { type: "string" }, history: { type: "boolean" }, actor: { type: "string" }, "show-text": { type: "boolean" } } });
	} catch (err) {
		return usage(err instanceof Error ? err.message : String(err));
	}
})();
const file = args.positionals[0] ? resolve(args.positionals[0]) : undefined;
if (file && !existsSync(file)) {
	console.error(`库文件不存在：${file}`);
	process.exit(2);
}
let wanted: Wanted | undefined;
if (args.values.policy !== undefined) {
	if (!file || !args.values.project) usage("--policy 需要同时给库文件与 --project");
	try {
		wanted = { change: JSON.parse(readFileSync(args.values.policy, "utf8")) as PolicyChange, project: args.values.project!, tenant: args.values.tenant };
	} catch (err) {
		usage(`读不了策略文件：${err instanceof Error ? err.message : String(err)}`);
	}
}
attribution("开发样本一", "tna-attribution-cases.json");
attribution("开发样本二", "tna-attribution-holdout.json");
risk();
let by: Judge | undefined;
if (args.values.model !== undefined) {
	try {
		by = judge(args.values.model);
	} catch (err) {
		usage(`读不了模型配置：${err instanceof Error ? err.message : String(err)}`);
	}
}
if (args.values.history && !file) usage("--history 需要给库文件");
const routingReport: string[] = [];
for (const [name, set] of [["独立样本", "tna-attribution-independent.json"], ["盲测样本", "tna-attribution-blind.json"]] as const) {
	routingReport.push(...await independent(name, set, undefined), ...by ? await independent(name, set, by) : []);
}
if (file) {
	await replay(file, wanted, args.values.history ? async (db) => {
		notes.push(...await history(db, by, { tenant: args.values.tenant, showText: args.values["show-text"] ?? false, ...(args.values.actor ? { actor: args.values.actor } : {}) }));
	} : undefined);
}

console.log("\nTNA 离线回放评测");
console.log("归属与风险两项是合成标注样本，只说明在这些样本上的表现，不代表真实流量。\n");
for (const r of results) {
	console.log(`${r.threshold === "只报告" ? "报告  " : r.ok === undefined ? "无结论" : r.ok ? "通过  " : "失败  "}  ${r.name}：${r.value}  ${r.n}  ${r.threshold === "只报告" ? r.threshold : `阈值 ${r.threshold}`}`);
	for (const line of r.detail.slice(0, 20)) console.log(`          ${line}`);
}
if (!file) console.log("跳过    记忆编译回放：没有给库文件（npm run tna:eval -- <tna.sqlite>）");
console.log("");
for (const line of [...routingReport, ...notes]) console.log(line);
process.exit(results.some((r) => r.ok === false) ? 1 : 0);
