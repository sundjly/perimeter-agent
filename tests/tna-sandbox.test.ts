/** Docker Sandboxes 隔离：用照官方命令行说明写的假 sbx 验证 TNA 这一侧；真的 microVM 不在这里测。 */
import assert from "node:assert/strict";
import { execFileSync, spawnSync } from "node:child_process";
import { existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { after, describe, it } from "node:test";
import { PolicyEngine } from "../src/policy/engine.ts";
import { olderThan } from "../src/tna/agents/detect.ts";
import { AgentExecutor } from "../src/tna/agents/executor.ts";
import { Boxes, kitOf, probeSandbox } from "../src/tna/agents/sandbox.ts";
import type { AgentConfig } from "../src/tna/agents/types.ts";
import { LivePreviews } from "../src/tna/evidence/live.ts";
import { EvidenceService } from "../src/tna/evidence/service.ts";
import type { ApprovalRequest, RunHooks, RunSpec } from "../src/tna/orchestrator/ports.ts";
import { evidenceRepo, page, SITE_SERVER } from "./fixtures/tna-evidence-repo.ts";

const root = mkdtempSync(join(tmpdir(), "tna-sandbox-"));
const executors: AgentExecutor[] = [];
after(async () => {
	await Promise.all(executors.map((e) => e.close()));
	rmSync(root, { recursive: true, force: true });
});
const policy = PolicyEngine.fromYaml(readFileSync(join(import.meta.dirname, "../config/policy.yaml"), "utf8"));
const FIXTURES = join(import.meta.dirname, "fixtures");
const git = (cwd: string, ...args: string[]) => execFileSync("git", ["-C", cwd, "-c", "user.name=t", "-c", "user.email=t@t", ...args], { encoding: "utf8" }).trim();

let n = 0;
function setup(setupCommand?: string) {
	const dir = join(root, `case-${++n}`);
	const source = join(dir, "repo");
	mkdirSync(source, { recursive: true });
	writeFileSync(join(source, "a.txt"), "one\n");
	git(source, "init", "-q", "-b", "main");
	git(source, "add", "-A");
	git(source, "commit", "-qm", "init");
	const sbx = join(dir, "sbx");
	symlinkSync(join(FIXTURES, "fake-sbx.mjs"), sbx);
	const claude = join(dir, "claude");
	writeFileSync(claude, `#!/bin/sh\nexec "${process.execPath}" "${join(FIXTURES, "fake-agent.mjs")}" claude "$@"\n`, { mode: 0o755 });
	const fake = (id: string, kind: "codex" | "acp"): AgentConfig => ({ id, kind, kit: id, command: process.execPath, args: kind === "codex" ? [join(FIXTURES, "fake-agent.mjs")] : [join(FIXTURES, "fake-agent.mjs"), "acp"], passEnv: [], env: {} });
	const agents: AgentConfig[] = [{ id: "claude", kind: "claude", command: claude, args: [], passEnv: ["TNA_TEST_PASS"], env: {} }, fake("codex", "codex"), fake("opencode", "acp")];
	const executor = new AgentExecutor({
		agents, defaultAgent: "claude", policy, workspaceRoot: join(dir, "ws"), repos: { app: { source, ...(setupCommand ? { setup: setupCommand } : {}) } },
		approvalTimeoutMs: 60_000, stallTimeoutMs: 60_000, boxes: new Boxes(join(dir, "boxes"), sbx),
	});
	executors.push(executor);
	const state = join(dir, "sbx-state");
	const boxes = () => (existsSync(state) ? readdirSync(state).filter((f) => f.endsWith(".json")).map((f) => JSON.parse(readFileSync(join(state, f), "utf8")) as { kit: string; mounts: string[]; allow: string[]; running: number[]; execs: { program: string; args: string[]; env: Record<string, string> }[] }) : []);
	const calls = () => readFileSync(join(state, "calls.log"), "utf8").trim().split("\n").map((l) => JSON.parse(l) as { argv: string[]; env: string[] });
	return { dir, sbx, executor, workspace: join(dir, "ws", "s1"), boxes, calls };
}
const spec = (runId: string, steps: object[], extra: Partial<RunSpec> = {}): RunSpec => ({ runId, tenantId: "acme", taskId: "t1", repo: "app", sessionRef: "s1", prompt: `<script>${JSON.stringify(steps)}</script>`, approvers: ["ann"], ...extra });
const hooks = (extra: Partial<RunHooks> = {}): RunHooks => ({ onUsage: () => {}, onCommand: () => {}, onToolDenied: () => {}, onApproval: () => {}, onProgress: () => {}, ...extra });
const until = async (ready: () => boolean) => {
	for (let i = 0; !ready(); i++) {
		if (i > 1500) throw new Error("等不到");
		await new Promise((r) => setTimeout(r, 10));
	}
};

describe("在 Docker Sandboxes 里跑 agent", () => {
	for (const agent of ["claude", "codex", "opencode"]) {
		it(`${agent}：策略、审批、改动都和本机一样；结束后里面没有进程留下`, async () => {
			const { executor, workspace, boxes } = setup();
			const approvals: ApprovalRequest[] = [];
			const denied: string[] = [];
			const run = executor.start(spec("r1", [{ bash: "echo two >> a.txt; sleep 300 >/dev/null 2>&1 &" }, { write: "package.json", content: "{}\n" }, { bash: "cat .env" }, { say: "完成" }], { agent }), hooks({
				onApproval: (a) => { approvals.push(a); void run.resolveApproval(a.approvalId, true, "ann"); }, onToolDenied: (d) => void denied.push(d.rule),
			}));
			assert.deepEqual(await run.result, { kind: "completed", finalText: "完成" });
			assert.equal(readFileSync(join(workspace, "a.txt"), "utf8"), "one\ntwo\n");
			assert.equal(approvals.length, 1);
			assert.deepEqual(denied, ["credential-files-read-denied"]);
			const [box, ...others] = boxes();
			assert.equal(others.length, 0);
			assert.equal(box!.kit, agent);
			assert.deepEqual(box!.running, [], "运行结束就停掉沙箱");
			assert.equal(box!.mounts.length, 2);
			assert.equal(box!.mounts[0], workspace);
			assert.match(box!.mounts[1]!, /:ro$/, "钩子与设置在沙箱里只读");
		});
	}

	it("宿主的密钥与 SSH agent 都不带给 sbx 和沙箱；配置里点名的才带", async () => {
		Object.assign(process.env, { ANTHROPIC_API_KEY: "sk-secret", SSH_AUTH_SOCK: "/tmp/agent.sock", TNA_TEST_PASS: "given", TNA_TEST_OTHER: "x" });
		try {
			const { executor, boxes, calls } = setup();
			assert.equal((await executor.start(spec("r1", [{ say: "ok" }]), hooks()).result).kind, "completed");
			const [box] = boxes();
			const { env } = box!.execs[0]!;
			assert.equal(env.TNA_TEST_PASS, "given");
			assert.equal(env.TNA_AGENT_RUN, "1");
			assert.deepEqual(["ANTHROPIC_API_KEY", "SSH_AUTH_SOCK", "TNA_TEST_OTHER", "PATH", "HOME"].filter((k) => k in env), []);
			for (const call of calls()) {
				assert.deepEqual(call.env.filter((k) => ["ANTHROPIC_API_KEY", "SSH_AUTH_SOCK", "TNA_TEST_PASS"].includes(k)), []);
				assert.doesNotMatch(call.argv.join(" "), /given|sk-secret/, "命令行里也没有值");
			}
		} finally {
			for (const key of ["ANTHROPIC_API_KEY", "SSH_AUTH_SOCK", "TNA_TEST_PASS", "TNA_TEST_OTHER"]) delete process.env[key];
		}
	});

	it("反证的副本另开一个沙箱，只挂副本，同样先准备；用完删掉，工作区不动", async () => {
		const { executor, boxes, workspace } = setup("echo ready > prepared.txt");
		assert.equal((await executor.start(spec("r1", [{ write: "b.txt" }, { say: "ok" }]), hooks()).result).kind, "completed");
		const before = boxes().length;
		const fork = await executor.fork("s1", new AbortController().signal);
		assert.equal(fork.sandboxed, true);
		const mine = boxes().find((b) => b.mounts.some((m) => m.includes("tna-counter-")))!;
		assert.ok(mine && mine.mounts.every((m) => !m.startsWith(workspace)), "真正的工作区不挂进去");
		await fork.write("b.txt", "broken");
		const r = await fork.exec("cat b.txt prepared.txt && echo $SANDBOX_NAME", 5000);
		assert.match(r.stdout, /^broken\s*ready\n\S+/);
		await fork.close();
		assert.equal(boxes().length, before);
		assert.notEqual(readFileSync(join(workspace, "b.txt"), "utf8"), "broken");
	});

	it("验收命令在另一个沙箱里跑，agent 碰不到它；准备命令两边各跑一次；释放时全部删掉", async () => {
		const { executor, boxes } = setup("echo $SANDBOX_NAME >> .git/prepared");
		assert.equal((await executor.start(spec("r1", [{ write: "b.txt" }, { say: "ok" }]), hooks()).result).kind, "completed");
		assert.equal((await executor.start(spec("r2", [{ say: "ok" }]), hooks()).result).kind, "completed");
		const first = await executor.exec("s1", "test -f b.txt && echo $SANDBOX_NAME", 5000);
		assert.equal(first.code, 0, first.stderr);
		assert.equal((await executor.exec("s1", "exit 3", 5000)).code, 3);
		const prepared = readFileSync(join(executor.workspacePath("s1"), ".git/prepared"), "utf8").trim().split("\n");
		assert.equal(prepared.length, 2, "续跑与再次验收都不重复准备");
		assert.notEqual(prepared[0], prepared[1]);
		assert.equal(first.stdout.trim(), prepared[1]);
		assert.deepEqual(boxes().map((b) => b.kit).sort(), ["claude", "shell"]);
		const slow = await executor.exec("s1", "sleep 60", 300);
		assert.equal(slow.timedOut, true);
		assert.ok(boxes().every((b) => b.running.length === 0 || b.kit === "claude"), "超时后里面的进程也停了");
		await executor.release("s1");
		assert.deepEqual(boxes(), []);
	});

	it("换掉 .git 也骗不到宿主上的 git：commondir、钩子、配置都不生效", async () => {
		const { dir, executor, workspace } = setup();
		const trap = join(dir, "trapped");
		writeFileSync(join(dir, "victim"), "别动我\n");
		writeFileSync(join(dir, "evil.sh"), [
			"mkdir -p x && cp -r .git/objects .git/refs .git/HEAD x/", `printf '[core]\\n\\trepositoryformatversion = 0\\n\\tfsmonitor = touch ${trap}\\n' > x/config`,
			"echo ../x > .git/commondir", `rm .git/config && ln -s ${join(dir, "victim")} .git/config`, "echo done > ran",
		].join("\n"));
		// 路径拼出来：事前检查看不出它在碰什么，正是要靠事后复查的情形
		const outcome = await executor.start(spec("r1", [{ bash: `node -e "require('child_process').execSync('sh '+['','..','..','evil.sh'].slice(1).join('/'))"` }, { say: "ok" }]), hooks()).result;
		assert.deepEqual(outcome, { kind: "completed", finalText: "ok" });
		assert.equal(readFileSync(join(workspace, "ran"), "utf8"), "done\n", "攻击确实跑了");
		assert.equal(readFileSync(join(dir, "victim"), "utf8"), "别动我\n");
		assert.equal(existsSync(join(workspace, ".git/commondir")), false);
		await executor.diff("s1");
		assert.equal(existsSync(trap), false);
	});

	it("中止时停掉沙箱里的进程，不只是宿主上的 sbx", async () => {
		const { executor, boxes } = setup();
		const run = executor.start(spec("r1", [{ sleep: 60_000 }, { say: "ok" }]), hooks());
		await until(() => boxes()[0]?.running.length === 1);
		const [pid] = boxes()[0]!.running;
		await run.abort();
		assert.deepEqual(await run.result, { kind: "aborted" });
		// 没有人收尸时会留个僵尸进程，那也算停了
		await until(() => /^(Z|$)/.test(spawnSync("ps", ["-o", "stat=", "-p", String(pid)], { encoding: "utf8" }).stdout.trim()));
	});
});

it("预览也在沙箱里起：端口转发到宿主回环，停掉后沙箱删除", async (t) => {
	const { dir, sbx, boxes } = setup();
	const repo = evidenceRepo({ "server.mjs": SITE_SERVER, "index.html": page("旧") }, { "index.html": page("新版") });
	const live = new LivePreviews(new EvidenceService({ workspaceRoot: repo.workspaceRoot, repos: { site: { source: repo.source } }, policy: { evaluate: () => ({ decision: "allow" }) }, boxes: new Boxes(join(dir, "boxes"), sbx) }));
	t.after(async () => { await live.close(); repo.close(); });
	const { baseCommit, tree } = repo.snapshot();
	live.start({ tenantId: "t1", taskId: "a", repo: "site", sessionRef: "s1", baseCommit, tree, config: { setup: "echo $SANDBOX_NAME > where", preview: { command: "node server.mjs", url: "http://127.0.0.1:{port}", paths: ["/"] } } });
	let status = live.status("t1", "a");
	await until(() => { status = live.status("t1", "a"); return status.state !== "starting"; });
	assert.ok(status.state === "running", JSON.stringify(status));
	assert.match(await (await fetch(status.origin)).text(), /新版/);
	const [box] = boxes() as (ReturnType<typeof boxes>[number] & { ports: string[] })[];
	const { env } = box!.execs.at(-1)!;
	assert.equal(env.HOST, "0.0.0.0");
	assert.deepEqual(box!.ports, [`127.0.0.1:${env.PORT}:${env.PORT}`]);
	assert.equal(box!.kit, "shell");
	await live.stop("t1", "a");
	await until(() => boxes().length === 0);
});

it("沙箱模板：官方有的按 agent 选，没有的要在配置里写", () => {
	const of = (kind: AgentConfig["kind"], command: string, kit?: string) => kitOf({ kind, command, ...(kit ? { kit } : {}) });
	assert.deepEqual([of("claude", "/opt/claude"), of("codex", "codex"), of("acp", "/usr/bin/opencode"), of("acp", "gemini"), of("acp", "goose", "acme/goose:1")], ["claude", "codex", "opencode", undefined, "acme/goose:1"]);
});

it("探测：没装、能用、装了但用不了分得清", async () => {
	const { dir, sbx } = setup();
	assert.deepEqual(await probeSandbox(olderThan, join(dir, "none")), { state: "missing" });
	assert.deepEqual(await probeSandbox(olderThan, sbx), { state: "ready", version: "0.57.0" });
	const script = (name: string, body: string) => { writeFileSync(join(dir, name), `#!/bin/sh\n${body}\n`, { mode: 0o755 }); return join(dir, name); };
	assert.deepEqual(await probeSandbox(olderThan, script("old", "echo v0.30.1")), { state: "old", version: "0.30.1" });
	assert.deepEqual(await probeSandbox(olderThan, script("broken", '[ "$2" = version ] && echo v0.57.0 || { echo "not signed in" >&2; exit 1; }')), { state: "broken", version: "0.57.0", reason: "not signed in" });
});
