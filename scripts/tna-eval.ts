/**
 * 离线回放评测（`npm run tna:eval [-- <tna.sqlite>]`）：归属判断、风险引擎、记忆编译回放。
 * 前两项用合成标注样本，数字不代表真实流量；给了库文件时，把库里每份上下文清单重新编译并比对。
 * 任一项低于阈值以 1 退出。库文件只读：先复制一份再打开，运行中的服务的库也可以直接给。
 */
import { existsSync, mkdtempSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { DatabaseSync } from "node:sqlite";
import { TnaDb } from "../src/tna/db.ts";
import { MemoryService } from "../src/tna/memory/service.ts";
import { decide, scoreAttribution } from "../src/tna/orchestrator/attribution.ts";
import { EVAL_CASES } from "../src/tna/review/eval-cases.ts";
import { evaluateRisk } from "../src/tna/review/evaluate.ts";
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
	check("风险引擎 R3 召回", hit, r.r3Cases, THRESHOLDS.r3Recall, detail, `n=${r.r3Cases}（全部 ${EVAL_CASES.length}）`);
	check("风险引擎 R3 精度", hit, predicted, THRESHOLDS.r3Precision, [], `n=${predicted}`);
}

function replay(file: string): void {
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
			check("记忆编译回放一致（你给的库）", same, rows.length - erased, THRESHOLDS.replayIdentical, different, `n=${rows.length - erased}${erased ? `（另有 ${erased} 份含已删除记忆，跳过）` : ""}`);
		} finally {
			db.close();
		}
	} finally {
		rmSync(dir, { recursive: true, force: true });
	}
}

const file = process.argv[2] ? resolve(process.argv[2]) : undefined;
if (file && !existsSync(file)) {
	console.error(`库文件不存在：${file}`);
	process.exit(2);
}
attribution("调参样本", "tna-attribution-cases.json");
attribution("对照样本", "tna-attribution-holdout.json");
risk();
if (file) replay(file);

console.log("\nTNA 离线回放评测");
console.log("归属与风险两项是合成标注样本，只说明在这些样本上的表现，不代表真实流量。\n");
for (const r of results) {
	console.log(`${r.ok === undefined ? "无结论" : r.ok ? "通过  " : "失败  "}  ${r.name}：${r.value}  ${r.n}  阈值 ${r.threshold}`);
	for (const line of r.detail.slice(0, 20)) console.log(`          ${line}`);
}
if (!file) console.log("跳过    记忆编译回放：没有给库文件（npm run tna:eval -- <tna.sqlite>）");
process.exit(results.some((r) => r.ok === false) ? 1 : 0);
