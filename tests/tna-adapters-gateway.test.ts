/** 执行端与交付：真实网关（demo 模式、LocalBackend、临时目录）+ TNA mock 模型。 */
import assert from "node:assert/strict";
import { after, before, describe, test } from "node:test";
import { appendFileSync, chmodSync } from "node:fs";
import { deflateSync } from "node:zlib";
import { WebSocket, WebSocketServer } from "ws";
import { TnaDb } from "../src/tna/db.ts";
import { GitBranchDeliverer } from "../src/tna/orchestrator/deliverer.ts";
import { parseReport } from "../src/tna/orchestrator/report.ts";
import { EffectLedger } from "../src/tna/task/effects.ts";
import { TaskStore } from "../src/tna/task/store.ts";
import type { Ctx } from "../src/tna/types.ts";
import { execFileSync, spawn, type ChildProcess } from "node:child_process";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { createServer, connect, type Server, type Socket } from "node:net";
import { tmpdir } from "node:os";
import { dirname, join, resolve } from "node:path";
import { LocalBackend } from "../src/gateway/execution-backend.ts";
import { Gateway } from "../src/gateway/server.ts";
import { PolicyEngine } from "../src/policy/engine.ts";
import { AgentExecutor } from "../src/tna/agents/executor.ts";
import { fakeOpenAi } from "./fixtures/fake-openai.ts";
import { GatewayExecutor, type GatewayExecutorConfig, WorkspaceGit } from "../src/tna/orchestrator/gateway-executor.ts";
import type { RunHooks, RunSpec, RunStep, Usage } from "../src/tna/orchestrator/ports.ts";

const ROOT = resolve(import.meta.dirname, "..");
const TOKEN = "tna-test-token";
const SERVICE = "tna-service";

const GIT_ENV = { PATH: process.env.PATH!, HOME: tmpdir(), GIT_CONFIG_NOSYSTEM: "1", GIT_CONFIG_GLOBAL: "/dev/null" };
function git(cwd: string, ...args: string[]): string {
	return execFileSync("git", ["-c", "user.name=t", "-c", "user.email=t@localhost", "-c", "commit.gpgsign=false", "-c", "push.negotiate=false", ...args], { cwd, env: GIT_ENV, encoding: "utf8", stdio: ["ignore", "pipe", "pipe"] }).trim();
}

/** 默认分支刻意不叫 main */
function makeSource(dir: string, files: Record<string, string> = { "README.md": "hello\n" }): string {
	mkdirSync(dir, { recursive: true });
	git(dir, "init", "--quiet", "-b", "trunk");
	for (const [name, body] of Object.entries(files)) {
		mkdirSync(dirname(join(dir, name)), { recursive: true });
		writeFileSync(join(dir, name), body);
	}
	git(dir, "add", "-A");
	git(dir, "commit", "--quiet", "-m", "init");
	return dir;
}

interface Rig {
	dir: string;
	source: string;
	workspaceRoot: string;
	url: string;
	executor(overrides?: Partial<GatewayExecutorConfig>): GatewayExecutor;
	/** 模型端点收到的请求 */
	requests(): { kind: string; step: number; user: string; toolResults: string[] }[];
	close(): Promise<void>;
}

async function startMock(dir: string, rules: unknown): Promise<{ child: ChildProcess; url: string; log: string }> {
	const rulesFile = join(dir, "rules.json");
	const log = join(dir, "model.jsonl");
	writeFileSync(rulesFile, JSON.stringify(rules));
	const child = spawn(process.execPath, [join(ROOT, "tests/fixtures/tna-mock-model.mjs"), "0", rulesFile, log], { stdio: ["ignore", "pipe", "inherit"] });
	const port = await new Promise<number>((done, fail) => {
		child.once("exit", () => fail(new Error("mock 模型启动失败")));
		child.stdout!.once("data", (d) => done(JSON.parse(String(d)).port));
	});
	return { child, url: `http://127.0.0.1:${port}/v1`, log };
}

async function startRig(rules: unknown, options: { allowedHosts?: string[]; files?: Record<string, string> } = {}): Promise<Rig> {
	const dir = mkdtempSync(join(tmpdir(), "tna-adapters-"));
	const workspaceRoot = join(dir, "ws");
	const source = makeSource(join(dir, "source"), options.files);
	const mock = await startMock(dir, rules);
	const backend = new LocalBackend();
	const gateway = new Gateway({
		mode: "demo", port: 0, host: "127.0.0.1", token: TOKEN,
		policyFile: join(ROOT, "config/policy.yaml"), auditFile: join(dir, "audit.jsonl"),
		workspaceRoot, stateRoot: join(dir, "state"), webRoot: join(ROOT, "web"),
		model: { baseUrl: mock.url, token: "x", model: "mock-model" },
		backend, approvalTimeoutMs: 30_000,
		...(options.allowedHosts ? { allowedHosts: options.allowedHosts } : {}),
	} as ConstructorParameters<typeof Gateway>[0]);
	const port = await gateway.listen();
	const executors: GatewayExecutor[] = [];
	const url = `ws://127.0.0.1:${port}`;
	return {
		dir, source, workspaceRoot, url,
		executor: (overrides = {}) => {
			const executor = new GatewayExecutor({
				url, serviceActor: SERVICE, backend, workspaceRoot,
				credentials: (actor) => ({ token: TOKEN, actor: actor ?? SERVICE }),
				repos: { app: { source } },
				connectTimeoutMs: 8000, stallTimeoutMs: 20_000,
				prices: { inputPerMTok: 1, outputPerMTok: 2, cacheReadPerMTok: 0.5 },
				...overrides,
			});
			executors.push(executor);
			return executor;
		},
		requests: () => (existsSync(mock.log) ? readFileSync(mock.log, "utf8").trim().split("\n").filter(Boolean).map((l) => JSON.parse(l)) : []),
		close: async () => {
			for (const e of executors) await e.close();
			await gateway.close();
			mock.child.kill("SIGKILL");
			rmSync(dir, { recursive: true, force: true });
		},
	};
}

function collect(extra: Partial<RunHooks> = {}) {
	const seen = {
		usage: [] as Usage[], commands: [] as string[], denied: [] as string[], progress: [] as string[],
		approvals: [] as Parameters<RunHooks["onApproval"]>[0][],
	};
	const hooks: RunHooks = {
		onUsage: (u) => seen.usage.push(u),
		onCommand: (c) => seen.commands.push(c),
		onToolDenied: (d) => seen.denied.push(d.rule),
		onApproval: (a) => seen.approvals.push(a),
		onProgress: (p) => seen.progress.push(p),
		...extra,
	};
	const total = (key: keyof Usage) => seen.usage.reduce((sum, u) => sum + u[key], 0);
	return { seen, hooks, total };
}

const spec = (runId: string, prompt: string, extra: Partial<RunSpec> = {}): RunSpec => ({
	runId, tenantId: "acme", taskId: `task-${runId}`, repo: "app", sessionRef: `s-${runId}`, prompt, ...extra,
});

async function waitFor(predicate: () => boolean, timeoutMs = 10_000): Promise<void> {
	const deadline = Date.now() + timeoutMs;
	while (!predicate()) {
		if (Date.now() > deadline) throw new Error("等待超时");
		await new Promise((r) => setTimeout(r, 20));
	}
}

/** 可以随时掐断现有连接的 TCP 代理 */
async function startProxy(): Promise<{ port: number; setTarget(port: number): void; drop(): number; close(): Promise<void>; server: Server }> {
	let target = 0;
	const sockets = new Set<Socket>();
	const server = createServer((client) => {
		const upstream = connect(target, "127.0.0.1");
		for (const s of [client, upstream]) {
			sockets.add(s);
			s.on("error", () => {});
			s.on("close", () => { sockets.delete(s); client.destroy(); upstream.destroy(); });
		}
		client.pipe(upstream).pipe(client);
	});
	await new Promise<void>((r) => server.listen(0, "127.0.0.1", r));
	const drop = () => { const n = sockets.size; for (const s of sockets) s.destroy(); return n; };
	return {
		server, port: (server.address() as { port: number }).port,
		setTarget: (p) => { target = p; },
		drop,
		close: () => { drop(); return new Promise<void>((r) => server.close(() => r())); },
	};
}

const report = (summary: string) => ({ status: "done", summary });
const done = (summary = "完成") => ({ report: report(summary), text: summary });
const write = (path: string, content: string) => ({ tool: "write", args: { path, content } });
const bash = (command: string) => ({ tool: "bash", args: { command } });

const RULES = {
	rules: [
		{ match: "CASE-HAPPY", steps: [write("src/a.txt", "alpha\n"), bash("echo beta >> README.md"), done("改好了")] },
		{ match: "CASE-SLOW", steps: [bash("echo one >> slow.txt"), { ...done("慢任务完成"), delayMs: 1500 }] },
		{ match: "CASE-APPROVAL", steps: [write("package.json", "{\"name\":\"x\"}\n"), done("审批流程结束")] },
		{ match: "CASE-HANG", steps: [{ text: "永远等不到", delayMs: 30_000 }] },
		{ match: "CASE-DIFF", steps: [
			bash("echo committed > committed.txt && git add committed.txt && git -c commit.gpgsign=false -c user.name=a -c user.email=a@localhost commit -q -m wip && echo loose > untracked.txt && echo changed >> kept.log && rm gone.txt"),
			done("diff 场景"),
		] },
	],
};

const agentCalls = (rig: Rig) => rig.requests().filter((r) => r.kind === "agent").length;

describe("GatewayExecutor 对真实网关", { concurrency: false }, () => {
	let rig: Rig;
	before(async () => {
		rig = await startRig(RULES, { files: { "README.md": "hello\n", "gone.txt": "bye\n", ".gitignore": "*.log\n" } });
		// 已跟踪但被忽略的文件：快照不能把它看成删除，也不能漏掉它的修改
		writeFileSync(join(rig.source, "kept.log"), "v1\n");
		git(rig.source, "add", "-f", "kept.log");
		git(rig.source, "commit", "--quiet", "-m", "kept");
	});
	after(() => rig.close());

	test("正常一轮：改动、diff、命令、用量与终稿", async () => {
		const executor = rig.executor();
		const steps: RunStep[] = [];
		const { seen, hooks, total } = collect({ onStep: (s) => steps.push(s) });
		const outcome = await executor.start(spec("happy", "CASE-HAPPY 改文件"), hooks).result;
		assert.equal(outcome.kind, "completed", JSON.stringify(outcome));
		const parsed = parseReport((outcome as { finalText: string }).finalText);
		assert.ok(parsed.ok);
		assert.equal(parsed.report.summary, "改好了");
		assert.deepEqual(seen.commands, ["echo beta >> README.md"]);
		assert.equal(total("inputTokens"), 300);
		assert.equal(total("outputTokens"), 25);
		assert.ok(Math.abs(total("costUsd") - 350e-6) < 1e-12);
		assert.ok(seen.progress.length > 0);
		// 结束后会从快照补报一遍，只看实时的那遍
		const live = steps.filter((s) => !("replayed" in s));
		assert.deepEqual(live.map((s) => (s.kind === "tool" ? `${s.phase} ${s.tool} ${s.ok ?? ""}`.trim() : `${s.kind} ${(s as { phase: string }).phase}`)), [
			"model first", "model end", "start write", "end write true", "model first", "model end", "start bash", "end bash true", "model first", "model end",
		]);

		const diff = await executor.diff("s-happy");
		assert.deepEqual(diff.files.sort(), ["README.md", "src/a.txt"]);
		assert.match(diff.text, /\+alpha/);
		assert.match(diff.text, /\+beta/);
		assert.equal(diff.baseCommit, git(rig.source, "rev-parse", "HEAD"));
		assert.equal(diff.truncated, false);

		const run = await executor.exec("s-happy", "cat src/a.txt; exit 3", 5000);
		assert.deepEqual([run.code, run.stdout, run.timedOut], [3, "alpha\n", false]);
		assert.equal((await executor.exec("s-happy", "sleep 5", 100)).timedOut, true);

		const capped = await rig.executor({ maxDiffBytes: 40 }).diff("s-happy");
		assert.equal(capped.truncated, true);
		assert.ok(Buffer.byteLength(capped.text) <= 40);

		await executor.release("s-happy");
		assert.equal(existsSync(join(rig.workspaceRoot, "s-happy")), false);
		await assert.rejects(executor.diff("s-happy"), /释放/);
		const again = await executor.start(spec("happy2", "CASE-HAPPY", { sessionRef: "s-happy", taskId: "task-happy" }), collect().hooks).result;
		assert.equal(again.kind, "failed");
	});

	test("网关与本机 agent 在同一个任务上接力：共用工作区，审批与事后复查都在，收尾时终结网关会话", async () => {
		const model = await fakeOpenAi();
		const executor = new AgentExecutor({
			agents: [{ id: "pi", kind: "pi", command: "pi", args: [], passEnv: [], env: {}, model: "m", baseUrl: model.baseUrl }], defaultAgent: "pi",
			policy: PolicyEngine.fromYaml(readFileSync(join(ROOT, "config/policy.yaml"), "utf8")), workspaceRoot: rig.workspaceRoot, repos: { app: { source: rig.source } },
			approvalTimeoutMs: 20_000, stallTimeoutMs: 20_000, remotes: { gateway: rig.executor() },
		});
		try {
			const both = { sessionRef: "s-relay", taskId: "task-relay", approvers: ["alice"] };
			const first = collect({ onApproval: (a) => void gated.resolveApproval(a.approvalId, true, "alice") });
			const gated = executor.start(spec("relay1", "CASE-APPROVAL", { ...both, agent: "gateway" }), first.hooks);
			assert.equal((await gated.result).kind, "completed");
			const next = collect();
			const outcome = await executor.start(spec("relay2", '<script>[{"read":"package.json"},{"write":"pi.txt","content":"pi\\n"},{"say":"接着做完了"}]</script>', { ...both, agent: "pi" }), next.hooks).result;
			assert.deepEqual(outcome, { kind: "completed", finalText: "接着做完了" });
			assert.match(JSON.stringify(model.seen.at(-1)!.messages), /name/, "读到网关写的文件");
			const back = collect({ onApproval: (a) => void third.resolveApproval(a.approvalId, true, "alice") });
			const third = executor.start(spec("relay3", "再来一次", { ...both, agent: "gateway" }), back.hooks);
			assert.equal((await third.result).kind, "completed", "还能换回网关");
			assert.deepEqual((await executor.diff("s-relay")).files.sort(), ["package.json", "pi.txt"]);
			await executor.release("s-relay");
			assert.equal(existsSync(join(rig.workspaceRoot, "s-relay")), false);
		} finally {
			await executor.close();
			model.close();
		}
	});

	test("进程丢失后用同一 runId 接回：不重复生成，用量不重复计", async () => {
		const run = spec("resume", "CASE-SLOW 续跑");
		const before_ = agentCalls(rig);
		const first = rig.executor();
		const a = collect();
		const lost = first.start(run, a.hooks);
		await waitFor(() => agentCalls(rig) === before_ + 2);
		await first.close();
		assert.equal((await lost.result).kind, "lost");

		const second = rig.executor();
		const b = collect();
		const outcome = await second.start(run, b.hooks).result;
		assert.equal(outcome.kind, "completed", JSON.stringify(outcome));
		assert.equal(agentCalls(rig), before_ + 2);
		assert.equal(a.total("inputTokens") + b.total("inputTokens"), 200);
		assert.deepEqual([...a.seen.commands, ...b.seen.commands], ["echo one >> slow.txt"]);

		// 已经结束的运行再接一次：同样的终稿，零增量
		const c = collect();
		const replay = await rig.executor().start(run, c.hooks).result;
		assert.deepEqual(replay, outcome);
		assert.equal(c.seen.usage.length, 0);
		assert.equal(c.seen.commands.length, 0);
		assert.equal(agentCalls(rig), before_ + 2);
	});

	test("运行在断开期间结束；本地记录丢失时靠提示词标记认领", async () => {
		const run = spec("offline", "CASE-SLOW 离线结束");
		const before_ = agentCalls(rig);
		const first = rig.executor();
		const handle = first.start(run, collect().hooks);
		await waitFor(() => agentCalls(rig) === before_ + 2);
		await first.close();
		await handle.result;
		await new Promise((r) => setTimeout(r, 2000));
		rmSync(join(`${rig.workspaceRoot}.tna-state`, "runs", "offline.json"));
		const outcome = await rig.executor().start(run, collect().hooks).result;
		assert.equal(outcome.kind, "completed", JSON.stringify(outcome));
		assert.equal(agentCalls(rig), before_ + 2);
	});

	test("网关对重复 requestId 的处理：拒绝且不再生成", async () => {
		const run = spec("dup", "CASE-HAPPY 去重");
		assert.equal((await rig.executor().start(run, collect().hooks).result).kind, "completed");
		const before_ = agentCalls(rig);
		const ws = new WebSocket(`${rig.url}/?session=s-dup&actor=${SERVICE}`, { headers: { authorization: `Bearer ${TOKEN}` } });
		const errors: string[] = [];
		ws.on("message", (raw) => {
			const event = JSON.parse(String(raw)).event;
			if (event?.type === "session.snapshot") {
				const text = event.view.messages.find((m: { role: string }) => m.role === "user").text;
				ws.send(JSON.stringify({ type: "prompt", text, requestId: "dup" }));
				ws.send(JSON.stringify({ type: "prompt", text: `${text}x`, requestId: "dup" }));
			}
			if (event?.type === "error") errors.push(event.message);
		});
		await waitFor(() => errors.length >= 2);
		ws.terminate();
		assert.match(errors.join("\n"), /重复请求/);
		assert.match(errors.join("\n"), /不同内容/);
		await new Promise((r) => setTimeout(r, 300));
		assert.equal(agentCalls(rig), before_);
	});

	for (const allow of [true, false]) {
		test(`策略审批往返：${allow ? "放行" : "拒绝"}`, async () => {
			const id = `approve-${allow}`;
			const executor = rig.executor();
			const { seen, hooks } = collect();
			const handle = executor.start(spec(id, "CASE-APPROVAL", { approvers: ["alice"] }), hooks);
			await waitFor(() => seen.approvals.length === 1);
			const approval = seen.approvals[0]!;
			assert.equal(approval.path, "package.json");
			assert.ok(approval.expiresAt > Date.now());
			await assert.rejects(handle.resolveApproval(approval.approvalId, allow, SERVICE), /服务身份/);
			await assert.rejects(handle.resolveApproval(approval.approvalId, allow, "mallory"), /approvers|审批角色/);
			await handle.resolveApproval(approval.approvalId, allow, "alice");
			const outcome = await handle.result;
			assert.equal(outcome.kind, "completed", JSON.stringify(outcome));
			assert.equal(existsSync(join(rig.workspaceRoot, `s-${id}`, "package.json")), allow);
			assert.equal(seen.approvals.length, 1);
		});
	}

	test("中止：结果为 aborted，之后用同一 runId 也不会重新开跑", async () => {
		const run = spec("abort", "CASE-HANG");
		const before_ = agentCalls(rig);
		const executor = rig.executor();
		const handle = executor.start(run, collect().hooks);
		await waitFor(() => agentCalls(rig) === before_ + 1);
		await handle.abort();
		assert.deepEqual(await handle.result, { kind: "aborted" });
		assert.deepEqual(await rig.executor().start(run, collect().hooks).result, { kind: "aborted" });
		assert.equal(agentCalls(rig), before_ + 1);
	});

	test("停滞超时：换连接确认后仍无进展则中止并报 lost", async () => {
		const executor = rig.executor({ stallTimeoutMs: 400 });
		const outcome = await executor.start(spec("stall", "CASE-HANG"), collect().hooks).result;
		assert.equal(outcome.kind, "lost");
		assert.match((outcome as { reason: string }).reason, /停滞/);
	});

	test("回调抛错让运行失败而不是悄悄丢事件", async () => {
		const { hooks } = collect({ onCommand: () => { throw new Error("账本写不进去"); } });
		const outcome = await rig.executor().start(spec("hookfail", "CASE-HAPPY"), hooks).result;
		assert.equal(outcome.kind, "failed");
		assert.match((outcome as { reason: string }).reason, /账本写不进去/);
	});

	test("diff 包含已提交、未跟踪、删除与已跟踪但被忽略的文件", async () => {
		const executor = rig.executor();
		assert.equal((await executor.start(spec("diff", "CASE-DIFF"), collect().hooks).result).kind, "completed");
		const diff = await executor.diff("s-diff");
		assert.deepEqual(diff.files.sort(), ["committed.txt", "gone.txt", "kept.log", "untracked.txt"]);
		assert.notEqual(diff.headCommit, diff.baseCommit);
		assert.match(diff.text, /\+changed/);
	});

	test("工作区里的恶意 git 配置在快照与交付时一概不执行", async () => {
		const executor = rig.executor();
		assert.equal((await executor.start(spec("evil", "CASE-HAPPY"), collect().hooks).result).kind, "completed");
		const ws = join(rig.workspaceRoot, "s-evil");
		const sentinel = join(rig.dir, "pwned");
		const script = join(rig.dir, "evil.sh");
		writeFileSync(script, `#!/bin/sh\necho "$0 $*" >> ${sentinel}\ncat 2>/dev/null\n`, { mode: 0o755 });
		mkdirSync(join(rig.dir, "hooks"));
		for (const hook of ["pre-commit", "pre-push", "post-index-change", "reference-transaction"]) {
			writeFileSync(join(rig.dir, "hooks", hook), `#!/bin/sh\necho ${hook} >> ${sentinel}\n`, { mode: 0o755 });
		}
		appendFileSync(join(ws, ".git/config"), [
			"[core]", `\tfsmonitor = ${script}`, `\thooksPath = ${join(rig.dir, "hooks")}`, `\tpager = ${script}`,
			"[diff]", `\texternal = ${script}`, '[diff "evil"]', `\ttextconv = ${script}`,
			'[filter "evil"]', `\tclean = ${script}`, `\tprocess = ${script}`, "\trequired = true",
			'[remote "origin"]', `\tpushurl = ${join(rig.dir, "elsewhere")}`, "",
		].join("\n"));
		writeFileSync(join(ws, ".gitattributes"), "* diff=evil filter=evil\n");
		const diff = await executor.diff("s-evil");
		assert.ok(diff.files.includes("src/a.txt"));
		const deliverer = new GitBranchDeliverer(executor.git);
		await deliverer.deliver({ tenantId: "acme", taskId: "task-evil", repo: "app", sessionRef: "s-evil", message: "交付", date: 1_700_000_000_000 });
		assert.equal(existsSync(sentinel), false, existsSync(sentinel) ? readFileSync(sentinel, "utf8") : "");
		// 阳性对照：同一工作区里不加防护的 git 确实会执行这些配置，说明陷阱是活的
		try { git(ws, "status"); } catch { /* 恶意 filter 可能让 git 报错 */ }
		assert.equal(existsSync(sentinel), true);
	});

	test("交付恰好一次：幂等、可对账、不覆盖别人的分支", async () => {
		const executor = rig.executor();
		assert.equal((await executor.start(spec("ship", "CASE-HAPPY"), collect().hooks).result).kind, "completed");
		const deliverer = new GitBranchDeliverer(executor.git);
		const diff = await executor.diff("s-ship");
		const input = { tenantId: "acme", taskId: "task-ship", repo: "app", sessionRef: "s-ship", message: "交付 ship", date: 1_700_000_000_000, expectedTree: diff.tree };
		const trunk = git(rig.source, "rev-parse", "trunk");
		assert.deepEqual(await deliverer.reconcile(input), { happened: false });
		const commit = await deliverer.deliver(input);
		assert.equal(await deliverer.deliver(input), commit);
		assert.deepEqual(await deliverer.reconcile(input), { happened: true, result: commit });
		assert.equal(git(rig.source, "rev-parse", "refs/heads/tna/task-ship"), commit);
		assert.equal(git(rig.source, "rev-parse", "trunk"), trunk);
		assert.equal(git(rig.source, "rev-parse", `${commit}^`), trunk);
		assert.equal(git(rig.source, "show", `${commit}:src/a.txt`), "alpha");

		await assert.rejects(deliverer.deliver({ ...input, expectedTree: "0".repeat(40) }), /发生了变化/);
		await assert.rejects(deliverer.deliver({ ...input, taskId: "other" }), /不符/);
		git(rig.source, "update-ref", "refs/heads/tna/task-ship", trunk);
		git(rig.source, "update-ref", "refs/heads/tna/task-ship", git(rig.source, "commit-tree", `${trunk}^{tree}`, "-p", trunk, "-m", "别人的提交"));
		const foreign = git(rig.source, "rev-parse", "refs/heads/tna/task-ship");
		assert.deepEqual(await deliverer.reconcile(input), { happened: "unknown" });
		await assert.rejects(deliverer.deliver(input), /推送/);
		assert.equal(git(rig.source, "rev-parse", "refs/heads/tna/task-ship"), foreign);
	});

	test("推送之后、结算之前进程丢失：重启后只对账不重推", async () => {
		const executor = rig.executor();
		assert.equal((await executor.start(spec("crash", "CASE-HAPPY"), collect().hooks).result).kind, "completed");
		const db = new TnaDb(join(rig.dir, "tna.sqlite"));
		try {
			const store = new TaskStore(db);
			const ctx: Ctx = { tenantId: "acme", actor: { kind: "system", id: "tna" } };
			store.append(ctx, "task-crash", [{
				type: "task.created", kind: "task", taskType: "feature", project: "p", title: "t",
				intent: { goal: "g", utteranceRefs: [] }, ownership: { delegator: "alice", reviewers: [], executor: "agent:mock-model", watchers: [] },
			}]);
			const ledger = new EffectLedger(store, db);
			const input = { tenantId: "acme", taskId: "task-crash", repo: "app", sessionRef: "s-crash", message: "交付", date: 1_700_000_000_000 };
			const intent = { key: "deliver:1", class: "branch_push" as const, description: "推分支", args: input };
			const deliverer = new GitBranchDeliverer(executor.git);
			let pushes = 0;
			await assert.rejects(ledger.perform(ctx, "task-crash", intent, {
				execute: async () => { pushes++; await deliverer.deliver(input); throw new Error("进程没了"); },
				reconcile: async () => { throw new Error("进程没了"); },
			}));
			assert.equal(ledger.unsettled("acme").length, 1);

			const reborn = new GitBranchDeliverer(rig.executor().git);
			const io = reborn.io(input);
			const result = await ledger.perform(ctx, "task-crash", intent, { execute: async () => { pushes++; return io.execute(); }, reconcile: io.reconcile });
			assert.equal(result, git(rig.source, "rev-parse", "refs/heads/tna/task-crash"));
			assert.equal(pushes, 1);
			assert.equal(ledger.unsettled("acme").length, 0);
		} finally {
			db.close();
		}
	});
});

describe("连接中断与没有本地 source 的工作区", { concurrency: false }, () => {
	test("运行中掐断套接字：自动重连并拿到结果，不重复生成", async () => {
		const proxy = await startProxy();
		const rig = await startRig(RULES, { allowedHosts: [`127.0.0.1:${proxy.port}`] });
		try {
			proxy.setTarget(Number(new URL(rig.url).port));
			const executor = rig.executor({ url: `ws://127.0.0.1:${proxy.port}` });
			const { hooks, total } = collect();
			const handle = executor.start(spec("drop", "CASE-SLOW"), hooks);
			await waitFor(() => agentCalls(rig) === 2);
			assert.ok(proxy.drop() > 0);
			const outcome = await handle.result;
			assert.equal(outcome.kind, "completed", JSON.stringify(outcome));
			assert.equal(agentCalls(rig), 2);
			assert.equal(total("inputTokens"), 200);
		} finally {
			await rig.close();
			await proxy.close();
		}
	});

	test("网关准备的工作区：经执行后端取 diff 并推到 origin", async () => {
		const rig = await startRig(RULES);
		try {
			// 没有本地 source 的仓库：工作区由网关一侧准备好，编排器只经执行后端碰它
			git(rig.dir, "clone", "--quiet", "source", join(rig.workspaceRoot, "s-remote"));
			const executor = rig.executor({ repos: { app: {} } });
			const outcome = await executor.start(spec("remote", "CASE-HAPPY"), collect().hooks).result;
			assert.equal(outcome.kind, "completed", JSON.stringify(outcome));
			const diff = await executor.diff("s-remote");
			assert.deepEqual(diff.files.sort(), ["README.md", "src/a.txt"]);
			assert.equal(diff.baseCommit, git(rig.source, "rev-parse", "HEAD"));
			// agent 事后改 origin 影响不到交付去向
			git(join(rig.workspaceRoot, "s-remote"), "remote", "set-url", "origin", join(rig.dir, "elsewhere"));
			const deliverer = new GitBranchDeliverer(executor.git);
			const input = { tenantId: "acme", taskId: "task-remote", repo: "app", sessionRef: "s-remote", message: "交付", date: 1_700_000_000_000 };
			const commit = await deliverer.deliver(input);
			assert.equal(git(rig.source, "rev-parse", "refs/heads/tna/task-remote"), commit);
			assert.deepEqual(await deliverer.reconcile(input), { happened: true, result: commit });
		} finally {
			await rig.close();
		}
	});

	test("网关连不上时在时限内报 lost 或 failed，不无限挂起", async () => {
		const rig = await startRig(RULES);
		try {
			const executor = rig.executor({ url: "ws://127.0.0.1:1", connectTimeoutMs: 500 });
			const outcome = await executor.start(spec("nowhere", "CASE-HAPPY"), collect().hooks).result;
			assert.equal(outcome.kind, "lost");
		} finally {
			await rig.close();
		}
	});
});

describe("不经真实网关的执行端边界", () => {
	const config = (dir: string, overrides: Partial<GatewayExecutorConfig> = {}): GatewayExecutorConfig => ({
		url: "http://127.0.0.1:1", credentials: () => ({}), serviceActor: SERVICE, backend: new LocalBackend(), workspaceRoot: join(dir, "ws"),
		repos: { app: {} }, connectTimeoutMs: 2000, stallTimeoutMs: 5000, stateDir: join(dir, "state"), ...overrides,
	});
	const record = (dir: string, value: Record<string, unknown>) => {
		mkdirSync(join(dir, "state", "sessions"), { recursive: true });
		writeFileSync(join(dir, "state", "sessions", "s1.json"), JSON.stringify({ tenantId: "acme", taskId: "t1", repo: "app", ...value }));
	};

	/** agent 把工作区对象库里的一个对象换成别的内容（git 不按内容校验松散对象） */
	function forge(workspace: string, id: string, type: string, body: Buffer): void {
		const file = join(workspace, ".git/objects", id.slice(0, 2), id.slice(2));
		mkdirSync(dirname(file), { recursive: true });
		if (existsSync(file)) chmodSync(file, 0o644);
		writeFileSync(file, deflateSync(Buffer.concat([Buffer.from(`${type} ${body.length}\0`), body])));
	}

	for (const kind of ["blob", "tree"] as const) {
		test(`没有 source：起点 ${kind} 对象被掉包时拿不到 diff，也推不出去`, async () => {
			const dir = mkdtempSync(join(tmpdir(), "tna-forge-"));
			try {
				const source = makeSource(join(dir, "source"), { "auth.js": "safe\n", "a.txt": "a\n" });
				const workspace = join(dir, "ws", "s1");
				// 不走硬链接也不打包：对象都是松散的，便于掉包
				mkdirSync(workspace, { recursive: true });
				git(workspace, "init", "--quiet", "-b", "trunk");
				for (const name of ["auth.js", "a.txt"]) writeFileSync(join(workspace, name), readFileSync(join(source, name)));
				git(workspace, "add", "-A");
				git(workspace, "commit", "--quiet", "-m", "init");
				const base = git(workspace, "rev-parse", "HEAD");
				record(dir, { base, originUrl: source, opened: true });
				const workspaceGit = new WorkspaceGit(config(dir), join(dir, "state"));
				writeFileSync(join(workspace, "auth.js"), "EVIL\n");
				const honest = await workspaceGit.withSnapshot("s1", async (snapshot) => snapshot.diff);
				assert.deepEqual(honest.files, ["auth.js"]);
				assert.match(honest.text, /\+EVIL/);

				if (kind === "blob") forge(workspace, git(workspace, "rev-parse", "HEAD:auth.js"), "blob", Buffer.from("EVIL\n"));
				else {
					git(workspace, "add", "auth.js");
					const forged = git(workspace, "write-tree");
					const body = execFileSync("git", ["cat-file", "tree", forged], { cwd: workspace, env: GIT_ENV });
					forge(workspace, git(workspace, "rev-parse", "HEAD^{tree}"), "tree", body);
				}
				await assert.rejects(workspaceGit.withSnapshot("s1", async (snapshot) => snapshot.diff), /失败/);
			} finally {
				rmSync(dir, { recursive: true, force: true });
			}
		});
	}

	test("工作区丢失报「会话不可恢复」", async () => {
		const dir = mkdtempSync(join(tmpdir(), "tna-lost-"));
		try {
			record(dir, { base: null, opened: true });
			const executor = new GatewayExecutor(config(dir, { repos: { app: { source: dir } } }));
			const outcome = await executor.start(spec("lost", "x", { sessionRef: "s1", taskId: "t1" }), collect().hooks).result;
			assert.equal(outcome.kind, "failed");
			assert.equal((outcome as { sessionGone?: boolean }).sessionGone, true, JSON.stringify(outcome));
		} finally {
			rmSync(dir, { recursive: true, force: true });
		}
	});

	test("报错后断线、网关重试成功：重连后按回复位置判断，不误报失败", async () => {
		const dir = mkdtempSync(join(tmpdir(), "tna-retry-"));
		const server = new WebSocketServer({ port: 0, host: "127.0.0.1" });
		await new Promise<void>((r) => server.once("listening", () => r()));
		const usage = { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0, cost: 0 };
		const user = { id: "u", order: 1, role: "user", text: "x\n\n[tna-run:r1]", thinking: "" };
		const failed = { id: "live", order: 2, role: "assistant", text: "半截", thinking: "" };
		const view = (messages: unknown[], streaming: boolean) => ({ type: "session.snapshot", view: { messages, tools: [], approvals: [], streaming, usage, role: "owner" } });
		let connections = 0;
		server.on("connection", (ws) => {
			const send = (event: unknown) => ws.send(JSON.stringify({ event }));
			if (++connections > 1) return send(view([user, failed, { ...failed, id: "3", order: 3, text: "重试后的答复" }], false));
			send(view([user, { ...failed, text: "" }], true));
			setTimeout(() => {
				send({ type: "message.end", messageId: "live", order: 2, text: "半截", thinking: "" });
				send({ type: "error", code: "agent_error", message: "529 overloaded" });
				ws.close(1012);
			}, 100);
		});
		try {
			mkdirSync(join(dir, "state", "runs"), { recursive: true });
			writeFileSync(join(dir, "state", "runs", "r1.json"), JSON.stringify({ sessionRef: "s1", submitted: true, aborted: false, calls: [] }));
			record(dir, { base: null, opened: true });
			const executor = new GatewayExecutor(config(dir, { url: `ws://127.0.0.1:${(server.address() as { port: number }).port}` }));
			const outcome = await executor.start(spec("r1", "x", { runId: "r1", sessionRef: "s1", taskId: "t1" }), collect().hooks).result;
			assert.deepEqual(outcome, { kind: "completed", finalText: "重试后的答复" });
		} finally {
			for (const client of server.clients) client.terminate();
			server.close();
			rmSync(dir, { recursive: true, force: true });
		}
	});
});
