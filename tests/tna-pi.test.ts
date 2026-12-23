/** 自带的 pi：真的宿主进程与 pi 运行时，模型换成照剧本回答的本机服务。 */
import assert from "node:assert/strict";
import { execFileSync, spawnSync } from "node:child_process";
import { existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { after, before, describe, it } from "node:test";
import { AuditLog } from "../src/audit/log.ts";
import { PolicyEngine } from "../src/policy/engine.ts";
import { AgentExecutor, type AgentExecutorConfig } from "../src/tna/agents/executor.ts";
import { AgentModelClient } from "../src/tna/agents/model-client.ts";
import { openModel } from "../src/tna/agents/pi-models.ts";
import { Boxes } from "../src/tna/agents/sandbox.ts";
import type { AgentConfig } from "../src/tna/agents/types.ts";
import type { ApprovalRequest, Executor, RunHooks, RunSpec, ToolDenial, Usage } from "../src/tna/orchestrator/ports.ts";
import { fakeOpenAi } from "./fixtures/fake-openai.ts";

const root = mkdtempSync(join(tmpdir(), "tna-pi-"));
const executors: AgentExecutor[] = [];
let model: Awaited<ReturnType<typeof fakeOpenAi>>;
before(async () => { model = await fakeOpenAi(); process.env.TNA_TEST_MODEL_KEY = "sk-model-key"; });
after(async () => {
	await Promise.all(executors.map((e) => e.close()));
	model.close();
	rmSync(root, { recursive: true, force: true });
});
const policy = PolicyEngine.fromYaml(readFileSync(join(import.meta.dirname, "../config/policy.yaml"), "utf8"));
const git = (cwd: string, ...args: string[]) => execFileSync("git", ["-C", cwd, "-c", "user.name=t", "-c", "user.email=t@t", ...args], { encoding: "utf8" }).trim();
const pi = (extra: Partial<AgentConfig> = {}): AgentConfig => ({ id: "pi", kind: "pi", command: "pi", args: [], passEnv: [], env: {}, model: "m1", baseUrl: model.baseUrl, keyEnv: "TNA_TEST_MODEL_KEY", prices: { inputPerMTok: 1000, outputPerMTok: 0, cacheReadPerMTok: 0 }, ...extra });

let n = 0;
function setup(config: Partial<AgentExecutorConfig> = {}, agent = pi()) {
	const dir = join(root, `case-${++n}`);
	const source = join(dir, "repo");
	mkdirSync(join(source, ".github/workflows"), { recursive: true });
	for (const [file, text] of [["a.txt", "one\n"], [".github/workflows/ci.yml", "original\n"], [".env", "SECRET=1\n"], ["AGENTS.md", "用制表符缩进\n"]]) writeFileSync(join(source, file!), text!);
	git(source, "init", "-q", "-b", "main");
	git(source, "add", "-Af");
	git(source, "commit", "-qm", "init");
	const make = () => {
		const executor = new AgentExecutor({ agents: [agent], defaultAgent: "pi", policy, workspaceRoot: join(dir, "ws"), repos: { app: { source } }, approvalTimeoutMs: 60_000, stallTimeoutMs: 60_000, ...config });
		executors.push(executor);
		return executor;
	};
	return { dir, make, executor: make(), workspace: join(dir, "ws", "s1") };
}
const spec = (runId: string, steps: object[], extra: Partial<RunSpec> = {}): RunSpec => ({ runId, tenantId: "acme", taskId: "t1", repo: "app", sessionRef: "s1", prompt: `做事 <script>${JSON.stringify(steps)}</script>`, approvers: ["ann"], ...extra });
function recorder() {
	const seen = { usage: [] as Usage[], commands: [] as string[], denials: [] as ToolDenial[], approvals: [] as ApprovalRequest[] };
	const hooks: RunHooks = { onUsage: (u) => void seen.usage.push(u), onCommand: (c) => void seen.commands.push(c), onToolDenied: (d) => void seen.denials.push(d), onApproval: (a) => void seen.approvals.push(a), onProgress: () => {} };
	return { ...seen, hooks, sum: (key: keyof Usage) => seen.usage.reduce((total, u) => total + u[key], 0) };
}
const until = async (ready: () => boolean) => {
	for (let i = 0; !ready(); i++) {
		if (i > 1500) throw new Error("等不到");
		await new Promise((r) => setTimeout(r, 10));
	}
};

describe("自带的 pi", () => {
	it("和别的 agent 同一套策略：放行的执行，被拒的没有执行；用量、费用、审计都在", async () => {
		const file = join(root, "audit.jsonl");
		const audit = AuditLog.open(file);
		const { executor, workspace } = setup({ audit });
		const r = recorder();
		const outcome = await executor.start(spec("r1", [
			{ bash: "echo two >> a.txt" }, { write: "src/new.txt", content: "hello\n" }, { edit: "a.txt", from: "one", to: "1" }, { write: ".github/workflows/ci.yml", content: "hacked\n" }, { bash: "cat .env" }, { read: "~/.tna/keys.json" }, { read: "a.txt" }, { say: "全部完成" },
		]), r.hooks).result;
		assert.deepEqual(outcome, { kind: "completed", finalText: "全部完成" });
		assert.equal(readFileSync(join(workspace, "a.txt"), "utf8"), "1\ntwo\n");
		assert.equal(readFileSync(join(workspace, "src/new.txt"), "utf8"), "hello\n");
		assert.equal(readFileSync(join(workspace, ".github/workflows/ci.yml"), "utf8"), "original\n");
		assert.deepEqual(r.denials.map((d) => d.rule), ["ci-iac-secrets-off-limits", "credential-files-read-denied", "logins-off-limits"]);
		assert.deepEqual([r.sum("inputTokens"), r.sum("cacheReadTokens"), r.sum("outputTokens")], [80, 800, 40]);
		assert.ok(Math.abs(r.sum("costUsd") - 0.08) < 1e-9);
		assert.equal((await AuditLog.verify(file)).ok, true);
		assert.match(readFileSync(file, "utf8"), /"tool\.result"/);
		const last = model.seen.at(-1)!;
		assert.equal(last.authorization, "Bearer sk-model-key");
		assert.match(JSON.stringify(last.messages), /用制表符缩进/, "仓库里的 AGENTS.md 要带上");
		assert.match(JSON.stringify(last.messages.at(-1)), /two/, "读到的是改过的内容");
	});

	it("需要审批的停下等人；拒绝则跳过；只出计划时什么都不改，也不给写文件的工具", async () => {
		const { executor, workspace } = setup();
		const r = recorder();
		const run = executor.start(spec("r1", [{ write: "package.json", content: "{}\n" }, { bash: "git tag v1" }, { say: "ok" }]), r.hooks);
		await until(() => r.approvals.length === 1);
		assert.equal(existsSync(join(workspace, "package.json")), false);
		await run.resolveApproval(r.approvals[0]!.approvalId, true, "ann");
		await until(() => r.approvals.length === 2);
		await run.resolveApproval(r.approvals[1]!.approvalId, false, "ann");
		assert.equal((await run.result).kind, "completed");
		assert.equal(readFileSync(join(workspace, "package.json"), "utf8"), "{}\n");
		assert.equal(git(workspace, "tag"), "");
		const plan = recorder();
		assert.equal((await executor.start(spec("r2", [{ bash: "touch x" }, { say: "计划" }], { readOnly: true }), plan.hooks).result).kind, "completed");
		assert.deepEqual(plan.denials.map((d) => d.rule), ["plan-read-only"]);
		assert.deepEqual(model.seen.at(-1)!.tools, ["read", "bash"]);
	});

	it("命令拿不到模型密钥：自己的环境里没有，父进程的环境里也没有", async () => {
		const { executor, workspace } = setup();
		await executor.start(spec("r1", [{ bash: "env > env.txt; cat /proc/$PPID/environ >> env.txt 2>/dev/null; true" }, { say: "ok" }]), recorder().hooks).result;
		const text = readFileSync(join(workspace, "env.txt"), "utf8");
		assert.match(text, /TNA_AGENT_RUN=1/);
		assert.doesNotMatch(text, /sk-model-key/);
	});

	it("下一次运行接着同一段对话；中途被杀后以新的提示为准；会话文件没了就从当前工作区接着做", async () => {
		const { dir, executor, make } = setup();
		await executor.start(spec("r1", [{ say: "记住暗号甲" }]), recorder().hooks).result;
		assert.equal((await executor.start(spec("r2", [{ say: "b" }]), recorder().hooks).result).kind, "completed");
		assert.match(JSON.stringify(model.seen.at(-1)!.messages), /记住暗号甲/);

		const before = model.seen.length;
		const hung = executor.start(spec("r3", [{ hang: true }]), recorder().hooks);
		await until(() => model.seen.length > before);
		await executor.close();
		assert.equal((await hung.result).kind, "lost");
		const next = make();
		assert.equal((await next.start(spec("r3", [{ say: "x" }]), recorder().hooks).result).kind, "lost", "同一次运行按中断处理");
		assert.deepEqual(await next.start(spec("r4", [{ say: "接上了" }]), recorder().hooks).result, { kind: "completed", finalText: "接上了" });

		rmSync(join(dir, "ws.tna-state/agent-conversations"), { recursive: true });
		assert.deepEqual(await next.start(spec("r5", [{ say: "新会话" }]), recorder().hooks).result, { kind: "completed", finalText: "新会话" });
		assert.doesNotMatch(JSON.stringify(model.seen.at(-1)!.messages), /记住暗号甲/);
		await next.release("s1");
		assert.equal(existsSync(join(dir, "ws.tna-state/agent-conversations/s1")), false, "任务收尾时对话一起删");
	});

	it("到费用上限就停；用户中止、模型报错都说得清；命令不留在后台", async () => {
		const { executor, workspace } = setup();
		const capped = await executor.start(spec("r1", [{ bash: "true" }, { bash: "true" }, { bash: "true" }, { bash: "touch late" }, { say: "x" }], { maxCostUsd: 0.02 }), recorder().hooks).result;
		assert.deepEqual(capped, { kind: "failed", reason: "pi 报错：达到本次运行的费用上限" });
		assert.equal(existsSync(join(workspace, "late")), false);
		assert.deepEqual(await executor.start(spec("r2", [{ fail: "模型不存在" }]), recorder().hooks).result, { kind: "failed", reason: "pi 报错：400: 模型不存在" });
		const r = recorder();
		const run = executor.start(spec("r3", [{ bash: "echo $$ > pid; exec sleep 300" }]), r.hooks);
		await until(() => existsSync(join(workspace, "pid")) && readFileSync(join(workspace, "pid"), "utf8").trim() !== "");
		await run.abort();
		assert.deepEqual(await run.result, { kind: "aborted" });
		const pid = readFileSync(join(workspace, "pid"), "utf8").trim();
		await until(() => /^(Z|$)/.test(spawnSync("ps", ["-o", "stat=", "-p", pid], { encoding: "utf8" }).stdout.trim()));
	});

	it("记忆工具直接可用；还能当模型客户端做起草与复核", async () => {
		const asked: unknown[] = [];
		const { executor } = setup({ tools: () => [{ name: "recall", description: "查记忆", inputSchema: { type: "object", properties: { q: { type: "string" } } }, call: async (args: unknown) => { asked.push(args); return "测试用 node --test"; } }] });
		await executor.start(spec("r1", [{ tool: "tna_recall", args: { q: "怎么测" } }, { say: "ok" }]), recorder().hooks).result;
		assert.deepEqual(asked, [{ q: "怎么测" }]);
		assert.match(JSON.stringify(model.seen.at(-1)!.messages.at(-1)), /node --test/);
		const client = new AgentModelClient(pi(), "m2");
		assert.equal(client.id, "pi/m2");
		const { text, usage } = await client.complete({ system: "复核", user: '<script>[{"say":"通过"}]</script>' });
		assert.deepEqual([text, usage.inputTokens, model.seen.at(-1)!.model, model.seen.at(-1)!.tools], ["通过", 10, "m2", []]);
	});

	it("开了沙箱：命令进沙箱执行，模型密钥留在外面", async () => {
		const dir = join(root, "sandboxed");
		mkdirSync(dir);
		symlinkSync(join(import.meta.dirname, "fixtures/fake-sbx.mjs"), join(dir, "sbx"));
		const { executor, workspace } = setup({ boxes: new Boxes(join(dir, "boxes"), join(dir, "sbx")) });
		assert.deepEqual(await executor.start(spec("r1", [{ bash: "echo 'it'\\''s two' >> a.txt" }, { write: "b.txt" }, { say: "ok" }]), recorder().hooks).result, { kind: "completed", finalText: "ok" });
		assert.equal(readFileSync(join(workspace, "a.txt"), "utf8"), "one\nit's two\n");
		const [box, ...others] = readdirSync(join(dir, "sbx-state")).filter((f) => f.endsWith(".json")).map((f) => JSON.parse(readFileSync(join(dir, "sbx-state", f), "utf8")) as { kit: string; running: number[]; execs: { program: string; env: Record<string, string> }[] });
		assert.equal(others.length, 0);
		assert.equal(box!.kit, "shell");
		assert.deepEqual(box!.execs.map((e) => e.program), ["bash"]);
		assert.deepEqual(box!.running, []);
		assert.doesNotMatch(JSON.stringify(box), /sk-model-key/);
	});

	it("选模型：缺密钥、写错服务商都说清怎么办；目录里没有的新型号照样能用", async () => {
		await assert.rejects(openModel({ model: "openrouter/x", secrets: {} }), /tna key openrouter/);
		await assert.rejects(openModel({ model: "nobody/x", secrets: {} }), /不认识的模型服务商/);
		await assert.rejects(openModel({ model: "sonnet", secrets: {} }), /服务商\/模型/);
		const { model: fresh } = await openModel({ model: "deepseek/deepseek-v99", secrets: { DEEPSEEK_API_KEY: "k" } });
		assert.deepEqual([fresh.id, fresh.provider], ["deepseek-v99", "deepseek"]);
		assert.ok(fresh.maxTokens <= 32_000);
		const { model: newer } = await openModel({ model: "openrouter/anthropic/claude-sonnet-5.99", secrets: { OPENROUTER_API_KEY: "k" } });
		assert.equal(newer.id, "anthropic/claude-sonnet-5.99");
		assert.ok(newer.cost.input > 0 && newer.cost.output > 0, "报价照同系列的，预算才拦得住");
	});
});

describe("网关作为列表里的一个 agent", () => {
	/** 只在共用的工作区里改文件：真的网关见 tna-adapters-gateway */
	function remote(workspaceRoot: () => string, act: (workspace: string, spec: RunSpec) => void) {
		const calls: string[] = [];
		const executor: Executor & { close(): Promise<void> } = {
			start: (s) => { calls.push(`start ${s.runId}`); return { result: Promise.resolve().then(() => { act(join(workspaceRoot(), s.sessionRef), s); return { kind: "completed" as const, finalText: "网关做完了" }; }), resolveApproval: async () => {}, abort: async () => {} }; },
			exec: () => Promise.reject(new Error("不该走到")), diff: () => Promise.reject(new Error("不该走到")),
			release: async (ref) => void calls.push(`release ${ref}`), close: async () => void calls.push("close"),
		};
		return { calls, executor };
	}

	it("与本机 agent 接力同一个工作区；越界的改动一样还原；用过才去终结", async () => {
		let ws = "";
		const { calls, executor: gateway } = remote(() => ws, (dir) => {
			writeFileSync(join(dir, "gateway.txt"), "g\n");
			writeFileSync(join(dir, ".github/workflows/ci.yml"), "hacked\n");
			writeFileSync(join(dir, ".git/config"), `${readFileSync(join(dir, ".git/config"), "utf8")}[alias]\n\tp = push\n`);
		});
		const { dir, executor, workspace } = setup({ remotes: { gateway } });
		ws = join(dir, "ws");
		const r = recorder();
		assert.deepEqual(await executor.start(spec("r1", [], { agent: "gateway" }), r.hooks).result, { kind: "completed", finalText: "网关做完了" });
		assert.equal(readFileSync(join(workspace, ".github/workflows/ci.yml"), "utf8"), "original\n");
		assert.doesNotMatch(readFileSync(join(workspace, ".git/config"), "utf8"), /alias/);
		assert.deepEqual(r.denials.map((d) => d.path), [".github/workflows/ci.yml"]);
		assert.deepEqual(await executor.start(spec("r2", [{ read: "gateway.txt" }, { write: "pi.txt" }, { say: "接着做完了" }]), recorder().hooks).result, { kind: "completed", finalText: "接着做完了" });
		assert.deepEqual((await executor.diff("s1")).files, ["gateway.txt", "pi.txt"]);
		await executor.start({ ...spec("r3", [{ say: "x" }]), sessionRef: "s2", taskId: "t2" }, recorder().hooks).result;
		await executor.release("s2");
		await executor.release("s1");
		assert.deepEqual(calls, ["start r1", "release s1"]);
	});

	it("TNA 重启后用同一次运行接回，不当作中断", async () => {
		let ws = "";
		const hanging = remote(() => ws, () => {});
		let finish = () => {};
		hanging.executor.start = () => ({ result: new Promise((done) => { finish = () => done({ kind: "lost", reason: "执行器已关闭" }); }), resolveApproval: async () => {}, abort: async () => {} });
		hanging.executor.close = async () => finish();
		const first = setup({ remotes: { gateway: hanging.executor } });
		ws = join(first.dir, "ws");
		const run = first.executor.start(spec("r1", [], { agent: "gateway" }), recorder().hooks);
		await until(() => existsSync(join(first.workspace, ".git")) && existsSync(join(first.dir, "ws.tna-state/agent-sessions/s1.json")) && /gateway/.test(readFileSync(join(first.dir, "ws.tna-state/agent-sessions/s1.json"), "utf8")));
		await first.executor.close();
		assert.equal((await run.result).kind, "lost");
		const back = remote(() => ws, () => {});
		const again = new AgentExecutor({ agents: [pi()], defaultAgent: "gateway", policy, workspaceRoot: ws, repos: { app: { source: join(first.dir, "repo") } }, approvalTimeoutMs: 60_000, stallTimeoutMs: 60_000, remotes: { gateway: back.executor } });
		executors.push(again);
		assert.equal((await again.start(spec("r1", [], { agent: "gateway" }), recorder().hooks).result).kind, "completed");
		assert.deepEqual(back.calls, ["start r1"]);
	});
});
