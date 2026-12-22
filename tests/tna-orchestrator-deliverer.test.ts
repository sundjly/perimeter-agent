/** 真实交付器对远端分支的判断：同一棵树算已交付，不同内容算冲突，绝不强推。 */
import assert from "node:assert/strict";
import { execFileSync, spawn } from "node:child_process";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { test } from "node:test";
import { LocalBackend } from "../src/gateway/execution-backend.ts";
import { Gateway } from "../src/gateway/server.ts";
import { TnaError } from "../src/tna/db.ts";
import { GitBranchDeliverer } from "../src/tna/orchestrator/deliverer.ts";
import { GatewayExecutor } from "../src/tna/orchestrator/gateway-executor.ts";

const ROOT = resolve(import.meta.dirname, "..");
const env = { PATH: process.env.PATH!, HOME: tmpdir(), GIT_CONFIG_NOSYSTEM: "1", GIT_CONFIG_GLOBAL: "/dev/null" };
const git = (cwd: string, ...args: string[]): string =>
	execFileSync("git", ["-c", "user.name=t", "-c", "user.email=t@localhost", "-c", "commit.gpgsign=false", ...args], { cwd, env, encoding: "utf8", stdio: ["ignore", "pipe", "pipe"] }).trim();

test("远端分支：内容相同即视为已交付，内容不同报冲突且保持原样", async () => {
	const dir = mkdtempSync(join(tmpdir(), "tna-deliver-"));
	const source = join(dir, "source");
	mkdirSync(source);
	git(source, "init", "--quiet", "-b", "trunk");
	writeFileSync(join(source, "README.md"), "hello\n");
	git(source, "add", "-A");
	git(source, "commit", "--quiet", "-m", "init");
	writeFileSync(join(dir, "rules.json"), JSON.stringify({ rules: [{ match: ".", steps: [{ tool: "bash", args: { command: "printf alpha > a.txt" } }, { report: { summary: "好了" } }] }] }));
	const mock = spawn(process.execPath, [join(ROOT, "tests/fixtures/tna-mock-model.mjs"), "0", join(dir, "rules.json")], { stdio: ["ignore", "pipe", "inherit"] });
	const port = await new Promise<number>((done) => mock.stdout!.once("data", (d) => done(JSON.parse(String(d)).port)));
	const backend = new LocalBackend();
	const gateway = new Gateway({
		mode: "demo", port: 0, host: "127.0.0.1", token: "t", policyFile: join(ROOT, "config/policy.yaml"), auditFile: join(dir, "audit.jsonl"),
		workspaceRoot: join(dir, "ws"), stateRoot: join(dir, "state"), webRoot: join(ROOT, "web"),
		model: { baseUrl: `http://127.0.0.1:${port}/v1`, token: "x", model: "mock-model" }, backend, approvalTimeoutMs: 30_000,
	} as ConstructorParameters<typeof Gateway>[0]);
	const executor = new GatewayExecutor({
		url: `ws://127.0.0.1:${await gateway.listen()}`, serviceActor: "svc", backend, workspaceRoot: join(dir, "ws"),
		credentials: (actor) => ({ token: "t", actor: actor ?? "svc" }), repos: { app: { source } },
		connectTimeoutMs: 8000, stallTimeoutMs: 20_000, prices: { inputPerMTok: 1, outputPerMTok: 2, cacheReadPerMTok: 0.5 },
	});
	try {
		const hooks = { onUsage() {}, onCommand() {}, onToolDenied() {}, onApproval() {}, onProgress() {} };
		const outcome = await executor.start({ runId: "r1", tenantId: "t", taskId: "task-1", repo: "app", sessionRef: "s1", prompt: "做" }, hooks).result;
		assert.equal(outcome.kind, "completed");
		const deliverer = new GitBranchDeliverer(executor.git);
		const diff = await executor.diff("s1");
		const input = { tenantId: "t", taskId: "task-1", repo: "app", sessionRef: "s1", message: "交付", date: 1_700_000_000_000, expectedTree: diff.tree };
		const branch = "refs/heads/tna/task-1";
		const trunk = git(source, "rev-parse", "trunk");
		const point = (commit: string) => git(source, "update-ref", branch, commit);

		const foreign = git(source, "commit-tree", `${trunk}^{tree}`, "-p", trunk, "-m", "别人的提交");
		point(foreign);
		assert.deepEqual(await deliverer.reconcile(input), { happened: "unknown" });
		await assert.rejects(deliverer.deliver(input), (err) => err instanceof TnaError && err.code === "conflict");
		assert.equal(git(source, "rev-parse", branch), foreign);

		git(source, "update-ref", "-d", branch);
		const commit = await deliverer.deliver(input);
		// 人手工提交了一模一样的内容
		const manual = git(source, "commit-tree", `${commit}^{tree}`, "-p", trunk, "-m", "手工合并");
		point(manual);
		assert.deepEqual(await deliverer.reconcile(input), { happened: true, result: manual });
		assert.equal(await deliverer.deliver(input), manual);
		assert.equal(git(source, "rev-parse", branch), manual);
	} finally {
		await executor.close();
		await gateway.close();
		mock.kill("SIGKILL");
		rmSync(dir, { recursive: true, force: true });
	}
});
