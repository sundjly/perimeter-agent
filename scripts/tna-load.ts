/**
 * 规模检查（`npm run tna:load`）：N 个任务同时委派并确认，执行槽 8。
 * 网关与 TNA 各是一个子进程（走各自的命令行入口），本进程只当客户端和 mock 模型的宿主，量到的接口时延不含自己的负载。
 * 可调：TNA_LOAD_TASKS（默认 100，上限 100）、TNA_LOAD_SLOTS（默认 8）。任何一项不达标以 1 退出。
 */
import type { ChildProcess } from "node:child_process";
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { apiClient, launch, launchGateway, SITES, startStack, tnaConfig } from "./tna-scenario.ts";

// 任务列表接口一页最多 100 条，本脚本不翻页
const TASKS = Math.min(100, Number(process.env.TNA_LOAD_TASKS ?? 100));
const SLOTS = Number(process.env.TNA_LOAD_SLOTS ?? 8);
/** PRD §10.2 */
const LIMITS = { inbox: 1000, manifest: 2000 };
const DEADLINE_MS = 15 * 60_000;

const dir = mkdtempSync(join(tmpdir(), "tna-load-"));
const children = new Set<ChildProcess>();
const track = (child: ChildProcess) => void children.add(child);
let stack: Awaited<ReturnType<typeof startStack>> | undefined;
let cleaned = false;
async function cleanup() {
	if (cleaned) return;
	cleaned = true;
	for (const child of children) child.kill("SIGKILL");
	await stack?.close();
	rmSync(dir, { recursive: true, force: true });
}
for (const signal of ["SIGINT", "SIGTERM"] as const) process.once(signal, () => void cleanup().then(() => process.exit(130)));

const rssMb = (child: ChildProcess) => {
	try {
		return Number(/VmRSS:\s+(\d+)/.exec(readFileSync(`/proc/${child.pid}/status`, "utf8"))?.[1] ?? 0) / 1024;
	} catch {
		return 0;
	}
};
const percentile = (sorted: number[], p: number) => sorted[Math.min(sorted.length - 1, Math.floor(sorted.length * p))] ?? NaN;

let failed = true;
try {
	stack = await startStack(dir, { noGateway: true });
	const gateway = await launchGateway(stack, 0, track, { PERIMETER_MAX_SESSIONS: String(TASKS + 20), PERIMETER_APPROVAL_TIMEOUT_MS: "86400000" });
	const { config, env } = tnaConfig({ ...stack, gatewayUrl: gateway.url }, { token: "load-token" });
	(config.scheduler as { slots: number }).slots = SLOTS;
	writeFileSync(join(dir, "tna.json"), JSON.stringify(config));
	const tna = await launch(["src/tna/main.ts", join(dir, "tna.json")], env, /TNA 已启动：(\S+)/, track);
	const api = apiClient(tna.url, "load-token");

	const latency: Record<keyof typeof LIMITS, number[]> = { inbox: [], manifest: [] };
	const errors: string[] = [];
	const peak = { gateway: 0, tna: 0 };
	let manifests: string[] = [];
	let running = true;
	const timed = async (name: keyof typeof LIMITS, path: string) => {
		const from = performance.now();
		try {
			await api("GET", path);
		} catch (err) {
			errors.push(String(err));
		}
		latency[name].push(performance.now() - from);
	};
	const probe = (async () => {
		while (running) {
			await timed("inbox", "/inbox");
			const ref = manifests[Math.floor(Math.random() * manifests.length)];
			if (ref) await timed("manifest", `/manifests/${ref}`);
			peak.gateway = Math.max(peak.gateway, rssMb(gateway.child));
			peak.tna = Math.max(peak.tna, rssMb(tna.child));
			await new Promise((r) => setTimeout(r, 200));
		}
	})();

	const from = Date.now();
	const ids = await Promise.all(Array.from({ length: TASKS }, async (_, i) => {
		const site = SITES[i % SITES.length]!;
		// 「另开任务」让相近的措辞不被归到别的任务上
		const out = await api("POST", "/messages", { text: `另开任务：${site.name}登录页按钮文案改成「安全登录 ${i}」`, project: "account", kind: "task" });
		if (out.action !== "created") throw new Error(`第 ${i} 条没有建任务：${out.action}`);
		const { task } = await api("GET", `/tasks/${out.task.id}`);
		await api("POST", `/tasks/${task.id}/confirm`, { expectedVersion: task.version });
		return task.id as string;
	}));
	const confirmedMs = Date.now() - from;

	let states: Record<string, number> = {};
	while (Date.now() - from < DEADLINE_MS) {
		const { tasks } = await api("GET", "/tasks?limit=100&state=ready,running,waiting,verifying,in_review,failed,changes_requested");
		states = {};
		for (const t of tasks) states[t.state] = (states[t.state] ?? 0) + 1;
		if (manifests.length < 20) {
			for (const t of tasks.filter((t: any) => t.state !== "ready").slice(0, 20)) {
				const ref = (await api("GET", `/tasks/${t.id}`)).task.manifests.at(-1);
				if (ref && !manifests.includes(ref)) manifests = [...manifests, ref];
			}
		}
		const settled = (states.in_review ?? 0) + (states.failed ?? 0);
		if (settled >= TASKS) break;
		await new Promise((r) => setTimeout(r, 1000));
	}
	const totalMs = Date.now() - from;
	running = false;
	await probe;

	// 逐个任务核对：到达待审阅、恰好一次运行、事件无缺号
	let inReview = 0;
	let runs = 0;
	let gaps = 0;
	const reasons = new Map<string, number>();
	for (const id of ids) {
		const { task } = await api("GET", `/tasks/${id}`);
		if (task.state === "in_review") inReview++;
		const { events } = await api("GET", `/tasks/${id}/events`);
		runs += events.filter((e: any) => e.body.type === "run.started").length;
		if (events.some((e: any, i: number) => e.seq !== i + 1)) gaps++;
		for (const e of events.filter((e: any) => e.body.type === "task.failed")) reasons.set(e.body.reason, (reasons.get(e.body.reason) ?? 0) + 1);
	}
	const generations = stack.requests().filter((r) => r.kind === "agent").length;

	const rows: [string, string, boolean | undefined][] = [
		["任务数 / 执行槽", `${TASKS} / ${SLOTS}`, undefined],
		["全部确认耗时", `${(confirmedMs / 1000).toFixed(1)} s`, undefined],
		["全部到待审阅耗时", `${(totalMs / 1000).toFixed(1)} s`, undefined],
		["到达待审阅", `${inReview}/${TASKS}`, inReview === TASKS],
		["运行次数（应等于任务数）", String(runs), runs === TASKS],
		["执行模型请求（应为任务数的 2 倍）", String(generations), generations === TASKS * 2],
		["事件缺号的任务", String(gaps), gaps === 0],
		["查询接口报错", String(errors.length), errors.length === 0],
		...(Object.keys(LIMITS) as (keyof typeof LIMITS)[]).map((name): [string, string, boolean] => {
			const sorted = [...latency[name]].sort((a, b) => a - b);
			return [`${name} 时延 p50 / p95 / 最大（限 ${LIMITS[name]} ms）`, `${percentile(sorted, 0.5).toFixed(0)} / ${percentile(sorted, 0.95).toFixed(0)} / ${(sorted.at(-1) ?? NaN).toFixed(0)} ms，样本 ${sorted.length}`, sorted.length > 0 && sorted.at(-1)! < LIMITS[name]];
		}),
		["峰值内存 网关 / TNA", `${peak.gateway.toFixed(0)} / ${peak.tna.toFixed(0)} MB`, undefined],
	];
	console.log("\nTNA 规模检查（mock 模型零延迟，单机）\n");
	for (const [name, value, ok] of rows) console.log(`${ok === undefined ? "    " : ok ? "通过" : "失败"}  ${name}：${value}`);
	for (const [reason, n] of reasons) console.log(`失败原因 ×${n}：${reason}`);
	if (errors.length) console.log(errors.slice(0, 3).join("\n"));
	failed = rows.some(([, , ok]) => ok === false);
} finally {
	await cleanup();
}
process.exit(failed ? 1 : 0);
