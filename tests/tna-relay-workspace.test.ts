/** 同仓库接力在真 git 上的样子：起点带着前一个子任务的改动，diff 只有自己的；它返工之后改动原地搬过去。 */
import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, renameSync, rmSync, statSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import { LocalBackend } from "../src/gateway/execution-backend.ts";
import { TnaError } from "../src/tna/db.ts";
import { checkout } from "../src/tna/evidence/checkout.ts";
import { GitBranchDeliverer } from "../src/tna/orchestrator/deliverer.ts";
import type { WorkBase } from "../src/tna/orchestrator/ports.ts";
import { WorkspaceGit } from "../src/tna/orchestrator/workspace-git.ts";

const env = { PATH: process.env.PATH!, HOME: tmpdir(), GIT_CONFIG_NOSYSTEM: "1", GIT_CONFIG_GLOBAL: "/dev/null" };
const git = (cwd: string, ...args: string[]): string =>
	execFileSync("git", ["-c", "user.name=t", "-c", "user.email=t@localhost", "-c", "commit.gpgsign=false", ...args], { cwd, env, encoding: "utf8", stdio: ["ignore", "pipe", "pipe"] }).trim();

interface Kit { dir: string; source: string; state: string; work: WorkspaceGit; ws(ref: string): string; open(ref: string, base?: WorkBase | null): Promise<void>; baseOf(ref: string): Promise<WorkBase> }
const it = (name: string, body: (k: Kit) => Promise<void>) => test(name, async () => {
	const dir = mkdtempSync(join(tmpdir(), "tna-relay-"));
	const source = join(dir, "source");
	const state = join(dir, "state");
	mkdirSync(source);
	git(source, "init", "--quiet", "-b", "trunk");
	writeFileSync(join(source, "app.txt"), "one\ntwo\nthree\nfour\nfive\n");
	writeFileSync(join(source, ".gitignore"), "node_modules\n");
	git(source, "add", "-A");
	git(source, "commit", "--quiet", "-m", "init");
	mkdirSync(join(dir, "ws"));
	const work = new WorkspaceGit({ workspaceRoot: join(dir, "ws"), repos: { app: { source }, remote: {} }, backend: new LocalBackend() } as ConstructorParameters<typeof WorkspaceGit>[0], state);
	const ws = (ref: string) => join(dir, "ws", ref);
	try {
		await body({
			dir, source, state, work, ws,
			open: async (ref, base) => void await work.prepare({ runId: "r", tenantId: "t", taskId: ref, repo: "app", sessionRef: ref, prompt: "", ...(base === undefined ? {} : { base }) }),
			baseOf: async (ref) => ({ sessionRef: ref, tree: (await diffOf(work, ref)).tree, message: `tna: ${ref}`, date: 1_700_000_000_000 }),
		});
	} finally {
		rmSync(dir, { recursive: true, force: true });
	}
});
const diffOf = (work: WorkspaceGit, ref: string) => work.withSnapshot(ref, async (s) => s.diff);
const write = (path: string, text: string) => writeFileSync(path, text);
const branches = (source: string) => git(source, "for-each-ref", "--format=%(refname)");

it("起点带着上一步的改动，diff 只有自己的；没交付之前用户的仓库里什么都没多", async (k) => {
	await k.open("one");
	write(join(k.ws("one"), "api.txt"), "api v1\n");
	const objects = git(k.source, "count-objects", "-v");
	await k.open("two", await k.baseOf("one"));
	assert.equal(readFileSync(join(k.ws("two"), "api.txt"), "utf8"), "api v1\n");
	assert.equal(git(k.ws("two"), "status", "--porcelain"), "");
	assert.match(git(k.ws("two"), "show", "--stat", "HEAD"), /tna: one[\s\S]*api\.txt/);
	write(join(k.ws("two"), "ui.txt"), "ui\n");
	const diff = await diffOf(k.work, "two");
	assert.deepEqual(diff.files, ["ui.txt"]);
	assert.doesNotMatch(diff.text, /api v1/);
	assert.equal(branches(k.source), "refs/heads/trunk");
	assert.equal(git(k.source, "count-objects", "-v"), objects);
	// 第三个接着第二个：前两步的都在
	await k.open("three", await k.baseOf("two"));
	assert.ok(existsSync(join(k.ws("three"), "api.txt")) && existsSync(join(k.ws("three"), "ui.txt")));
	assert.deepEqual((await diffOf(k.work, "three")).files, []);
	k.work.forget("two");
	assert.ok(!existsSync(join(k.state, "relay/two")));
});

it("上一步返工：没冲突的改动原地搬过去，装好的依赖和目录都还在", async (k) => {
	await k.open("one");
	write(join(k.ws("one"), "app.txt"), "ONE\ntwo\nthree\nfour\nfive\n");
	await k.open("two", await k.baseOf("one"));
	const ws = k.ws("two");
	write(join(ws, "app.txt"), "ONE\ntwo\nthree\nfour\nFIVE\n");
	write(join(ws, "ui.txt"), "ui\n");
	mkdirSync(join(ws, "node_modules"));
	write(join(ws, "node_modules/x"), "dep");
	// agent 自己提交过的也算数
	git(ws, "add", "-A");
	git(ws, "commit", "--quiet", "-m", "wip");
	const inode = statSync(ws).ino;

	write(join(k.ws("one"), "app.txt"), "uno\ntwo\nthree\nfour\nfive\n");
	write(join(k.ws("one"), "api.txt"), "api v2\n");
	const base = await k.baseOf("one");
	assert.deepEqual(await k.work.rebase("two", base), []);
	assert.equal(readFileSync(join(ws, "app.txt"), "utf8"), "uno\ntwo\nthree\nfour\nFIVE\n");
	assert.equal(readFileSync(join(ws, "api.txt"), "utf8"), "api v2\n");
	assert.equal(readFileSync(join(ws, "node_modules/x"), "utf8"), "dep");
	assert.equal(statSync(ws).ino, inode);
	assert.deepEqual((await diffOf(k.work, "two")).files, ["app.txt", "ui.txt"]);
	assert.match(git(ws, "show", "refs/tna/before"), /FIVE/);
	// 同一个起点再来一次什么都不做
	assert.deepEqual(await k.work.rebase("two", base), []);
	// 前面那步整个不要了：回到仓库原样，自己的改动还在
	assert.deepEqual(await k.work.rebase("two", null), []);
	assert.equal(readFileSync(join(ws, "app.txt"), "utf8"), "one\ntwo\nthree\nfour\nFIVE\n");
	assert.ok(!existsSync(join(ws, "api.txt")));
	assert.equal(k.work.relayObjects("two"), undefined);
});

it("改到同一处：列出冲突的文件并留下标记，别的文件照常搬", async (k) => {
	await k.open("one");
	write(join(k.ws("one"), "app.txt"), "a\ntwo\nthree\nfour\nfive\n");
	await k.open("two", await k.baseOf("one"));
	write(join(k.ws("two"), "app.txt"), "mine\ntwo\nthree\nfour\nfive\n");
	write(join(k.ws("two"), "名 字.txt"), "ui\n");
	write(join(k.ws("one"), "app.txt"), "b\ntwo\nthree\nfour\nfive\n");
	assert.deepEqual(await k.work.rebase("two", await k.baseOf("one")), ["app.txt"]);
	assert.match(readFileSync(join(k.ws("two"), "app.txt"), "utf8"), /<<<<<<<[\s\S]*b\n[\s\S]*mine\n[\s\S]*>>>>>>>/);
	assert.equal(readFileSync(join(k.ws("two"), "名 字.txt"), "utf8"), "ui\n");
	assert.equal(git(k.ws("two"), "ls-files", "--unmerged"), "", "索引是干净的，agent 照常改文件就行");
});

it("换到一半进程没了：下次接着换完", async (k) => {
	await k.open("one");
	await k.open("two", await k.baseOf("one"));
	write(join(k.ws("two"), "ui.txt"), "ui\n");
	write(join(k.ws("one"), "api.txt"), "api\n");
	const base = await k.baseOf("one");
	// 停在「新内容备好、.git 已经删掉、还没换进来」
	const record = join(k.state, "sessions/two.json");
	const before = readFileSync(record, "utf8");
	await k.work.rebase("two", base);
	const next = JSON.parse(readFileSync(record, "utf8"));
	const dir = ".tna-move-two.x";
	mkdirSync(join(k.dir, "ws", dir));
	git(k.ws("two"), "add", "-A");
	const tree = git(k.ws("two"), "write-tree");
	git(k.ws("two"), "reset", "--quiet");
	renameSync(join(k.ws("two"), ".git"), join(k.dir, "ws", dir, ".git"));
	rmSync(join(k.ws("two"), "api.txt"));
	write(record, JSON.stringify({ ...JSON.parse(before), moving: { dir, tree, base: next.base, stack: next.stack } }));
	await k.open("two", base);
	assert.equal(readFileSync(join(k.ws("two"), "api.txt"), "utf8"), "api\n");
	assert.deepEqual((await diffOf(k.work, "two")).files, ["ui.txt"]);
	assert.ok(!existsSync(join(k.dir, "ws", dir)));
	assert.equal(JSON.parse(readFileSync(record, "utf8")).moving, undefined);
});

it("送审之后内容又变了的不能拿来当起点；没有本地路径的仓库不能接力", async (k) => {
	await k.open("one");
	write(join(k.ws("one"), "api.txt"), "v1\n");
	const base = await k.baseOf("one");
	write(join(k.ws("one"), "api.txt"), "v2\n");
	await assert.rejects(k.open("two", base), (err) => err instanceof TnaError && err.code === "conflict");
	assert.equal(k.work.relays("app"), true);
	assert.equal(k.work.relays("remote"), false);
});

it("交付：上一步没交付就不推；交付之后提交接在它后面，内容对不上就拒绝", async (k) => {
	await k.open("one");
	write(join(k.ws("one"), "api.txt"), "api\n");
	await k.open("two", await k.baseOf("one"));
	write(join(k.ws("two"), "ui.txt"), "ui\n");
	const deliverer = new GitBranchDeliverer(k.work);
	const input = async (ref: string) => ({ tenantId: "t", taskId: ref, repo: "app", sessionRef: ref, message: ref, date: 1_700_000_000_000, expectedTree: (await diffOf(k.work, ref)).tree });
	await assert.rejects(deliverer.deliver(await input("two")), (err) => err instanceof TnaError && err.code === "conflict");
	assert.equal(branches(k.source), "refs/heads/trunk");
	const first = await deliverer.deliver(await input("one"));
	await assert.rejects(deliverer.deliver({ ...await input("two"), onto: git(k.source, "rev-parse", "trunk") }), (err) => err instanceof TnaError && err.code === "conflict");
	const second = await deliverer.deliver({ ...await input("two"), onto: first });
	assert.equal(git(k.source, "rev-parse", `${second}^`), first);
	assert.equal(git(k.source, "diff", "--name-only", first, second), "ui.txt");
	assert.deepEqual(await deliverer.reconcile({ ...await input("two"), onto: first }), { happened: true, result: second });
});

it("证据：没交付的起点也检得出来，前后各是一份", async (k) => {
	await k.open("one");
	write(join(k.ws("one"), "api.txt"), "api\n");
	await k.open("two", await k.baseOf("one"));
	write(join(k.ws("two"), "ui.txt"), "ui\n");
	const diff = await diffOf(k.work, "two");
	const trees = await checkout({ source: k.source, workspace: k.ws("two"), relay: k.work.relayObjects("two")!, base: diff.baseCommit, tree: diff.tree, signal: new AbortController().signal });
	try {
		const before = await trees.before();
		assert.ok(existsSync(join(before, "api.txt")) && !existsSync(join(before, "ui.txt")));
		assert.ok(existsSync(join(trees.after, "api.txt")) && existsSync(join(trees.after, "ui.txt")));
	} finally {
		trees.dispose();
	}
});
