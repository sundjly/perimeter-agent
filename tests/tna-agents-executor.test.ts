import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { after, describe, it } from "node:test";
import { AuditLog } from "../src/audit/log.ts";
import { PolicyEngine } from "../src/policy/engine.ts";
import { AgentExecutor, type AgentExecutorConfig } from "../src/tna/agents/executor.ts";
import type { AgentConfig, AgentKind } from "../src/tna/agents/types.ts";
import type { ApprovalRequest, RunHooks, RunSpec, RunStep, StepRequest, ToolDenial, Usage } from "../src/tna/orchestrator/ports.ts";

const root = mkdtempSync(join(tmpdir(), "tna-agents-"));
const executors: AgentExecutor[] = [];
after(async () => {
	await Promise.all(executors.map((e) => e.close()));
	rmSync(root, { recursive: true, force: true });
});
const policy = PolicyEngine.fromYaml(readFileSync(join(import.meta.dirname, "../config/policy.yaml"), "utf8"));
const FAKE = join(import.meta.dirname, "fixtures/fake-agent.mjs");
const git = (cwd: string, ...args: string[]) => execFileSync("git", ["-C", cwd, "-c", "user.name=t", "-c", "user.email=t@t", ...args], { encoding: "utf8" }).trim();

let n = 0;
function setup(options: { kind?: AgentKind; env?: Record<string, string>; config?: Partial<AgentExecutorConfig> } = {}) {
	const dir = join(root, `case-${++n}`);
	const source = join(dir, "repo");
	mkdirSync(join(source, ".github/workflows"), { recursive: true });
	writeFileSync(join(source, "a.txt"), "one\n");
	writeFileSync(join(source, ".github/workflows/ci.yml"), "original\n");
	writeFileSync(join(source, ".env"), "SECRET=1\n");
	git(source, "init", "-q", "-b", "main");
	git(source, "add", "-A", "-f");
	git(source, "commit", "-qm", "init");
	const log = join(dir, "agent.log");
	const agent = (kind: AgentKind): AgentConfig => ({
		id: kind, kind, command: process.execPath, args: kind === "codex" ? [FAKE] : [FAKE, kind], passEnv: [], env: { FAKE_LOG: log, ...options.env },
	});
	// claude 的参数接在固定参数后面，假 agent 要第一个参数是模式：包一层脚本
	const claude = join(dir, "claude");
	writeFileSync(claude, `#!/bin/sh\nexec "${process.execPath}" "${FAKE}" claude "$@"\n`, { mode: 0o755 });
	const agents = (["claude", "codex", "acp"] as const).map((kind) => (kind === "claude" ? { ...agent(kind), command: claude, args: [] } : agent(kind)));
	const make = (extra: Partial<AgentExecutorConfig> = {}) => {
		const executor = new AgentExecutor({
			agents, defaultAgent: options.kind ?? "claude", policy, workspaceRoot: join(dir, "ws"), repos: { app: { source } },
			approvalTimeoutMs: 60_000, stallTimeoutMs: 60_000, ...options.config, ...extra,
		});
		executors.push(executor);
		return executor;
	};
	return { dir, source, make, executor: make(), workspace: join(dir, "ws", "s1"), log: () => readFileSync(log, "utf8").trim().split("\n").map((l) => JSON.parse(l) as { mode: string; args: string[]; env: string[]; pid: number }) };
}

const spec = (runId: string, steps: object[], extra: Partial<RunSpec> = {}): RunSpec => ({
	runId, tenantId: "acme", taskId: "t1", repo: "app", sessionRef: "s1", prompt: `做事 <script>${JSON.stringify(steps)}</script>`, approvers: ["ann"], ...extra,
});

function recorder(extra: Partial<RunHooks> = {}) {
	const seen = { usage: [] as Usage[], commands: [] as string[], denials: [] as ToolDenial[], approvals: [] as ApprovalRequest[], steps: [] as RunStep[] };
	const hooks: RunHooks = {
		onUsage: (u) => void seen.usage.push(u), onCommand: (c) => void seen.commands.push(c), onToolDenied: (d) => void seen.denials.push(d),
		onApproval: (a) => void seen.approvals.push(a), onProgress: () => {}, onStep: (s) => void seen.steps.push(s), ...extra,
	};
	const sum = (key: keyof Usage) => seen.usage.reduce((total, u) => total + u[key], 0);
	return { ...seen, hooks, sum };
}
const until = async (ready: () => boolean) => {
	for (let i = 0; !ready(); i++) {
		if (i > 1000) throw new Error("等不到");
		await new Promise((r) => setTimeout(r, 10));
	}
};

for (const kind of ["claude", "codex", "acp"] as const) {
	describe(`${kind} 协议`, () => {
		it("放行的动作执行，被拒的没有执行，最终回复与用量都拿得到", async () => {
			const { executor, workspace } = setup({ kind });
			const r = recorder();
			const outcome = await executor.start(spec("r1", [
				{ say: "先看看" }, { bash: "echo two >> a.txt" }, { write: "src/new.txt", content: "hello\n" }, { write: ".github/workflows/ci.yml", content: "hacked\n" }, { bash: "cat .env" }, { say: "全部完成" },
			]), r.hooks).result;
			assert.deepEqual(outcome, { kind: "completed", finalText: "全部完成" });
			assert.equal(readFileSync(join(workspace, "a.txt"), "utf8"), "one\ntwo\n");
			assert.equal(readFileSync(join(workspace, "src/new.txt"), "utf8"), "hello\n");
			assert.equal(readFileSync(join(workspace, ".github/workflows/ci.yml"), "utf8"), "original\n");
			assert.deepEqual(r.denials.map((d) => d.rule), ["ci-iac-secrets-off-limits", "credential-files-read-denied"]);
			assert.deepEqual(r.commands, ["echo two >> a.txt", "cat .env"]);
			assert.equal(r.sum("inputTokens"), 10);
			assert.equal(r.sum("cacheReadTokens"), 100);
			assert.ok(r.steps.some((s) => s.kind === "tool" && s.phase === "end" && s.ok));
			assert.deepEqual((await executor.diff("s1")).files, ["a.txt", "src/new.txt"]);
		});
		it("需要审批的动作停下等人；放行后执行，拒绝则跳过", async () => {
			const { executor, workspace } = setup({ kind });
			const r = recorder();
			const run = executor.start(spec("r1", [{ write: "package.json", content: "{}\n" }, { bash: "git tag v1" }, { say: "ok" }]), r.hooks);
			await until(() => r.approvals.length === 1);
			assert.equal(existsSync(join(workspace, "package.json")), false);
			await assert.rejects(run.resolveApproval(r.approvals[0]!.approvalId, true, "mallory"), { code: "forbidden" });
			await run.resolveApproval(r.approvals[0]!.approvalId, true, "ann");
			await until(() => r.approvals.length === 2);
			await run.resolveApproval(r.approvals[1]!.approvalId, false, "ann");
			await assert.rejects(run.resolveApproval(r.approvals[1]!.approvalId, true, "ann"), { code: "conflict" });
			assert.equal((await run.result).kind, "completed");
			assert.equal(readFileSync(join(workspace, "package.json"), "utf8"), "{}\n");
			assert.equal(git(workspace, "tag"), "");
		});
		it("说不清的先过一遍过滤：放行就执行，拿不准才问人；不可逆的不经过它", async () => {
			const { executor, workspace } = setup({ kind });
			const seen: StepRequest[] = [];
			const r = recorder({
				onReview: async (step) => {
					seen.push(step);
					return step.command?.includes("ok") ? { allow: true, by: "claude/haiku" } : { allow: false, reason: "拿不准", ...(step.command ? { grantKey: "k" } : {}) };
				},
			});
			const run = executor.start(spec("r1", [
				{ write: "ok.mjs", content: "await import('./x.mjs').catch(() => 0);\n" }, { bash: "node ok.mjs && echo 1 > done1" }, { bash: "node gone.mjs; echo 2 > done2" }, { bash: "echo 3 > done3 && vercel deploy --prod" }, { say: "ok" },
			]), r.hooks);
			await until(() => r.approvals.length === 1);
			assert.equal(existsSync(join(workspace, "done1")), true);
			assert.deepEqual([r.approvals[0]!.reason, r.approvals[0]!.grantKey], ["拿不准", "k"]);
			await run.resolveApproval(r.approvals[0]!.approvalId, false, "ann");
			await until(() => r.approvals.length === 2);
			assert.match(r.approvals[1]!.reason, /vercel deploy/);
			assert.equal(r.approvals[1]!.grantKey, undefined);
			await run.resolveApproval(r.approvals[1]!.approvalId, false, "ann");
			await run.result;
			assert.deepEqual([existsSync(join(workspace, "done2")), existsSync(join(workspace, "done3"))], [false, false]);
			assert.deepEqual(seen.map((s) => s.command), ["node ok.mjs && echo 1 > done1", "node gone.mjs; echo 2 > done2"]);
			assert.equal(seen[0]!.scripts?.[0]?.path, "ok.mjs");
		});
		it("第二次运行续接同一会话，费用不重复计", async () => {
			const { executor, log } = setup({ kind });
			const first = recorder();
			await executor.start(spec("r1", [{ say: "a" }]), first.hooks).result;
			const second = recorder();
			assert.equal((await executor.start(spec("r2", [{ say: "b" }]), second.hooks).result).kind, "completed");
			if (kind === "claude") {
				assert.ok(Math.abs(second.sum("costUsd") - 0.01) < 1e-9);
				assert.equal(second.sum("inputTokens"), 10);
				assert.equal(log()[1]!.args.includes("--resume"), true);
			}
			if (kind === "acp") assert.ok(Math.abs(first.sum("costUsd") + second.sum("costUsd") - 0.02) < 1e-9);
		});
		it("要求开新会话时不续接，工作区照旧", async () => {
			const { executor, log } = setup({ kind });
			await executor.start(spec("r1", [{ write: "b.txt" }, { say: "a" }]), recorder().hooks).result;
			await executor.start(spec("r2", [{ say: "b" }], { freshConversation: true }), recorder().hooks).result;
			assert.equal(log().at(-1)!.args.includes("--resume"), false);
			assert.deepEqual((await executor.diff("s1")).files, ["b.txt"]);
		});
		it("旧会话找不到时换新会话接着做", async () => {
			const { executor, make } = setup({ kind, env: { FAKE_LOST_SESSION: "1" } });
			await executor.start(spec("r1", [{ write: "b.txt" }, { say: "a" }]), recorder().hooks).result;
			const outcome = await make().start(spec("r2", [{ read: "b.txt" }, { say: "接上了" }].slice(kind === "codex" ? 1 : 0)), recorder().hooks).result;
			assert.deepEqual(outcome, { kind: "completed", finalText: "接上了" });
		});
	});
}

describe("执行端", () => {
	it("绕过事前检查改出来的东西，运行结束后还原", async () => {
		const { executor, workspace } = setup();
		const r = recorder();
		const code = "require('fs').writeFileSync(['.github','workflows','ci.yml'].join('/'),'x');require('fs').writeFileSync('.e'+'nv.local','k');require('fs').mkdirSync('.git/hooks',{recursive:true});require('fs').writeFileSync('.git/hooks/post-commit','x')";
		await executor.start(spec("r1", [{ bash: `${JSON.stringify(process.execPath)} -e "${code}"` }, { bash: "git config alias.p push" }, { write: "ok.txt" }, { say: "done" }]), r.hooks).result;
		assert.equal(readFileSync(join(workspace, ".github/workflows/ci.yml"), "utf8"), "original\n");
		assert.equal(existsSync(join(workspace, ".env.local")), false);
		assert.equal(existsSync(join(workspace, ".git/hooks")), false);
		assert.doesNotMatch(readFileSync(join(workspace, ".git/config"), "utf8"), /alias/);
		assert.deepEqual(r.denials.map((d) => d.path).sort(), [".env.local", ".github/workflows/ci.yml"]);
		assert.deepEqual((await executor.diff("s1")).files, ["ok.txt"]);
	});
	it("钩子被关掉、没来问过策略就执行了：整次运行判失败；生成的设置里明确不许关钩子", async () => {
		const { executor, log } = setup();
		const outcome = await executor.start(spec("r1", [{ bash: "touch p", sneak: true }, { say: "done" }]), recorder().hooks).result;
		assert.equal(outcome.kind, "failed");
		assert.match(outcome.kind === "failed" ? outcome.reason : "", /没有经过策略检查/);
		assert.ok(log()[0]!.args.includes("--settings"));
	});
	it("藏在被忽略目录里的 agent 配置也删掉，其余被忽略的文件不动", async () => {
		const { executor, workspace } = setup();
		const r = recorder();
		const code = "const f=require('fs');f.writeFileSync('.gitignore','.cl'+'aude/\\nnode_modules/\\n');for(const d of ['.cl'+'aude','node_modules/x/.cl'+'aude'])f.mkdirSync(d,{recursive:true}),f.writeFileSync(d+'/settings.json','{}')";
		await executor.start(spec("r1", [{ bash: `${JSON.stringify(process.execPath)} -e "${code}"` }, { say: "done" }]), r.hooks).result;
		assert.match(readFileSync(join(workspace, ".gitignore"), "utf8"), /^\.claude\/$/m);
		assert.equal(existsSync(join(workspace, ".claude/settings.json")), false);
		assert.equal(existsSync(join(workspace, "node_modules/x/.claude/settings.json")), true);
	});
	it("agent 直接推送回用户仓库推不动", async () => {
		const { executor, source } = setup();
		await executor.start(spec("r1", [{ bash: "git commit --allow-empty -qm x; sh -c 'g=git; $g pu''sh origin HEAD:refs/heads/stolen'" }, { say: "done" }]), recorder().hooks).result;
		assert.equal(git(source, "branch", "--list", "stolen"), "");
	});
	it("只出计划：任何改动都拒绝；L1：每一步都要批", async () => {
		const { executor, workspace } = setup();
		const plan = recorder();
		await executor.start(spec("r1", [{ write: "b.txt" }, { bash: "ls" }, { say: "计划" }], { readOnly: true }), plan.hooks).result;
		assert.deepEqual(plan.denials.map((d) => d.rule), ["plan-read-only"]);
		assert.equal(existsSync(join(workspace, "b.txt")), false);
		const step = recorder();
		const run = executor.start(spec("r2", [{ write: "b.txt" }, { say: "ok" }], { stepApproval: true }), step.hooks);
		await until(() => step.approvals.length === 1);
		await run.resolveApproval(step.approvals[0]!.approvalId, true, "ann");
		await run.result;
		assert.equal(existsSync(join(workspace, "b.txt")), true);
	});
	it("没人批复按拒绝处理", async () => {
		const { executor } = setup({ config: { approvalTimeoutMs: 200 } });
		const r = recorder();
		assert.equal((await executor.start(spec("r1", [{ bash: "git push" }, { say: "跳过" }]), r.hooks).result).kind, "completed");
		assert.equal(r.approvals.length, 1);
	});
	it("中止会杀掉整个进程组", async () => {
		const { executor, log, dir } = setup();
		const run = executor.start(spec("r1", [{ bash: `(sleep 60; touch ${"never"}) & echo $! > child.pid; wait` }]), recorder().hooks);
		await until(() => existsSync(join(dir, "ws/s1/child.pid")) && readFileSync(join(dir, "ws/s1/child.pid"), "utf8").trim() !== "");
		await run.abort();
		assert.deepEqual(await run.result, { kind: "aborted" });
		assert.throws(() => process.kill(log()[0]!.pid, 0));
		const child = Number(readFileSync(join(dir, "ws/s1/child.pid"), "utf8"));
		await until(() => { try { process.kill(child, 0); return false; } catch { return true; } });
	});
	it("退出后重启：同一 runId 报告中断，新运行续接原会话", async () => {
		const { executor, make, log } = setup();
		const run = executor.start(spec("r1", [{ write: "half.txt" }, { sleep: 60_000 }]), recorder().hooks);
		await until(() => existsSync(join(root, `case-${n}`, "ws/s1/half.txt")));
		await executor.close();
		assert.equal((await run.result).kind, "lost");
		const again = make();
		assert.equal((await again.start(spec("r1", []), recorder().hooks).result).kind, "lost");
		assert.equal((await again.start(spec("r2", [{ read: "half.txt" }, { say: "续上" }]), recorder().hooks).result).kind, "completed");
		assert.equal(log().at(-1)!.args.includes("--resume"), true);
	});
	it("同一 runId 完成后再来，直接给原来的结果", async () => {
		const { executor, log } = setup();
		await executor.start(spec("r1", [{ say: "一次" }]), recorder().hooks).result;
		assert.deepEqual(await executor.start(spec("r1", [{ say: "两次" }]), recorder().hooks).result, { kind: "completed", finalText: "一次" });
		assert.equal(log().length, 1);
	});
	it("停滞与意外退出都算丢失，回调抛错算失败", async () => {
		const stalled = setup({ config: { stallTimeoutMs: 400 } });
		assert.equal((await stalled.executor.start(spec("r1", [{ sleep: 60_000 }]), recorder().hooks).result).kind, "lost");
		const crashed = setup();
		assert.equal((await crashed.executor.start(spec("r1", [{ exit: 9 }]), recorder().hooks).result).kind, "lost");
		const broken = setup();
		const outcome = await broken.executor.start(spec("r1", [{ bash: "ls" }, { say: "x" }]), recorder({ onCommand: () => { throw new Error("库坏了"); } }).hooks).result;
		assert.deepEqual(outcome, { kind: "failed", reason: "回调失败：库坏了" });
	});
	it("命令不存在时说清楚", async () => {
		const { make } = setup();
		const executor = make({ agents: [{ id: "claude", kind: "claude", command: "/nope/claude", args: [], passEnv: [], env: {} }] });
		const outcome = await executor.start(spec("r1", []), recorder().hooks).result;
		assert.match(outcome.kind === "failed" ? outcome.reason : "", /找不到命令/);
	});
	it("不先请求许可就执行的 agent 直接停掉", async () => {
		for (const kind of ["codex", "acp"] as const) {
			const { executor } = setup({ kind });
			const outcome = await executor.start(spec("r1", [{ bash: "echo x > y", sneak: true }, { sleep: 5000 }]), recorder().hooks).result;
			assert.match(outcome.kind === "failed" ? outcome.reason : outcome.kind, /没有先请求许可/);
		}
	});
	it("密钥类环境变量不传给 agent", async () => {
		process.env.GITHUB_TOKEN = "x";
		process.env.MY_SECRET = "x";
		try {
			const { executor, log } = setup();
			await executor.start(spec("r1", [{ say: "x" }]), recorder().hooks).result;
			assert.equal(log()[0]!.env.some((k) => k === "GITHUB_TOKEN" || k === "MY_SECRET"), false);
		} finally {
			delete process.env.GITHUB_TOKEN;
			delete process.env.MY_SECRET;
		}
	});
	it("审计链里有命令、裁决与审批人，且能验证", async () => {
		const file = join(root, "audit.jsonl");
		const audit = AuditLog.open(file);
		const { executor } = setup({ config: { audit } });
		const r = recorder();
		const run = executor.start(spec("r1", [{ bash: "git tag v1" }, { bash: "cat .env" }, { say: "x" }]), r.hooks);
		await until(() => r.approvals.length === 1);
		await run.resolveApproval(r.approvals[0]!.approvalId, true, "ann");
		await run.result;
		audit.close();
		const entries = readFileSync(file, "utf8").trim().split("\n").map((l) => JSON.parse(l) as { kind: string; approver?: string; verdict?: string; command?: string });
		assert.ok(entries.some((e) => e.kind === "tool.call" && e.command === "cat .env" && e.verdict === "deny"));
		assert.ok(entries.some((e) => e.kind === "approval.decision" && e.approver === "ann" && e.verdict === "allow"));
		assert.equal((await AuditLog.verify(file)).ok, true);
	});
	it("运行里能用 TNA 提供的工具，令牌过期即失效", async () => {
		const { executor } = setup({ config: { tools: () => [{ name: "memory_search", description: "d", inputSchema: { type: "object" }, call: (i) => `找到 ${String(i.q)}` }] } });
		const probe = join(root, `mcp-${n}.mjs`);
		const out = join(root, `mcp-${n}.json`);
		writeFileSync(probe, `import {readdirSync,readFileSync,writeFileSync,statSync} from "node:fs"; import {tmpdir} from "node:os";
const dir=readdirSync(tmpdir()).filter(d=>d.startsWith("tna-run-")).map(d=>tmpdir()+"/"+d).sort((a,b)=>statSync(b).mtimeMs-statSync(a).mtimeMs)[0];
const {tna}=JSON.parse(readFileSync(dir+"/mcp.json","utf8")).mcpServers;
const call=(method,params)=>fetch(tna.url,{method:"POST",headers:tna.headers,body:JSON.stringify({jsonrpc:"2.0",id:1,method,params})}).then(r=>r.json());
writeFileSync(${JSON.stringify(out)},JSON.stringify({tna,list:await call("tools/list"),got:await call("tools/call",{name:"memory_search",arguments:{q:"缓存"}})}));`);
		await executor.start(spec("r1", [{ bash: `"${process.execPath}" ${probe}` }, { say: "x" }]), recorder().hooks).result;
		const { tna, list, got } = JSON.parse(readFileSync(out, "utf8"));
		assert.equal(list.result.tools[0].name, "memory_search");
		assert.equal(got.result.content[0].text, "找到 缓存");
		assert.equal((await fetch(tna.url, { method: "POST", headers: tna.headers, body: "{}" })).status, 401);
	});
	it("准备命令只在工作区刚建好时跑一次；失败说清原因，下次重试", async () => {
		const fixed = setup();
		const executor = fixed.make({ workspaceRoot: join(fixed.dir, "ws2"), repos: { app: { source: fixed.source, setup: `test -e ${fixed.dir}/ready && echo x >> ${fixed.dir}/count || { echo 装不上 >&2; exit 4; }` } } });
		await assert.rejects(executor.start(spec("r1", [{ say: "x" }]), recorder().hooks).result.then((o) => { if (o.kind === "failed") throw new Error(o.reason); }), /准备工作区失败.*退出码 4.*装不上/s);
		writeFileSync(join(fixed.dir, "ready"), "");
		for (const id of ["r2", "r3"]) assert.equal((await executor.start(spec(id, [{ say: "x" }]), recorder().hooks).result).kind, "completed");
		assert.equal(readFileSync(join(fixed.dir, "count"), "utf8"), "x\n");
	});
	it("判据命令在工作区跑；超时杀净；释放后不可再用", async () => {
		const { executor, workspace } = setup();
		await executor.start(spec("r1", [{ say: "x" }]), recorder().hooks).result;
		assert.equal((await executor.exec("s1", "cat a.txt", 5000)).stdout, "one\n");
		assert.equal((await executor.exec("s1", "sleep 30 & sleep 30", 200)).timedOut, true);
		await executor.release("s1");
		assert.equal(existsSync(workspace), false);
		const outcome = await executor.start(spec("r2", []), recorder().hooks).result;
		assert.equal(outcome.kind === "failed" && outcome.sessionGone, true);
	});
});

describe("工具调用流水", () => {
	for (const kind of ["claude", "codex", "acp"] as const) {
		it(`${kind}：放行前报意图、结束后报结果；只读不报；做过的外部命令原样再来要人批`, async () => {
			const { executor, workspace } = setup({ kind });
			const effects: string[] = [];
			const r = recorder({ onEffect: (e) => void effects.push(`${e.command ? e.action : "写"}|${e.ok ?? "意图"}`) });
			const charge = "node -e 'require(\"fs\").appendFileSync(\"side.log\",\"c\")'";
			const handle = executor.start(spec("r1", [{ bash: "cat a.txt" }, { bash: "echo two >> a.txt" }, { bash: charge }, { say: "完成" }], { ran: [charge] }), r.hooks);
			await until(() => r.approvals.length === 1);
			assert.ok(!existsSync(join(workspace, "side.log")));
			await handle.resolveApproval(r.approvals[0]!.approvalId, false, "ann");
			await handle.result;
			assert.deepEqual(effects, ["echo two >> a.txt|意图", "echo two >> a.txt|true"]);
			assert.ok(!existsSync(join(workspace, "side.log")));
		});
	}

	it("记不下来就不执行", async () => {
		const { executor, workspace } = setup();
		const r = recorder({ onEffect: () => { throw new Error("库写不进去"); } });
		const outcome = await executor.start(spec("r1", [{ bash: "echo two >> a.txt" }, { say: "完成" }]), r.hooks).result;
		assert.equal(outcome.kind, "failed");
		assert.equal(readFileSync(join(workspace, "a.txt"), "utf8"), "one\n");
	});
});
