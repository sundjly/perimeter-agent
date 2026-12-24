import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { existsSync, mkdtempSync, readFileSync, realpathSync, rmSync, writeFileSync } from "node:fs";
import { createServer } from "node:http";
import type { AddressInfo } from "node:net";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { after, test } from "node:test";
import { serveMorning } from "../src/tna/cli/morning.ts";
import { branchOf, drop, keep, lastNight, type Session, session, taste, tonight, type TonightOptions } from "../src/tna/cli/tonight.ts";
import { launcher } from "../src/tna/evidence/browser.ts";

const FAKE = join(import.meta.dirname, "fixtures/fake-agent.mjs");
const rooms: string[] = [];
after(() => rooms.forEach((d) => rmSync(d, { recursive: true, force: true })));
const git = (cwd: string, ...args: string[]) => execFileSync("git", args, { cwd, encoding: "utf8" });
function repo(): string {
	const dir = realpathSync(mkdtempSync(join(tmpdir(), "tna-night-test-")));
	rooms.push(dir);
	git(dir, "init", "-q", "-b", "main");
	git(dir, "config", "user.name", "Ann");
	git(dir, "config", "user.email", "ann@example.com");
	writeFileSync(join(dir, "a.txt"), "one\ntwo\nthree\n");
	writeFileSync(join(dir, "b.txt"), "b\n");
	git(dir, "add", "-A");
	git(dir, "commit", "-qm", "init");
	return dir;
}
const bin = mkdtempSync(join(tmpdir(), "tna-night-bin-"));
rooms.push(bin);
const command = join(bin, "claude");
writeFileSync(command, `#!/bin/sh\nexec "${process.execPath}" "${FAKE}" claude "$@"\n`, { mode: 0o755 });
const agent = { id: "claude", kind: "claude", command, args: [], passEnv: [], env: {} } as unknown as TonightOptions["agent"];
const snag = (title: string) => ({ title, wanted: "save a list", happened: `${title} happened`, steps: "open it", hurt: 3 });

/** 照提示词的样子分辨是哪一步 */
const cast = (o: { snags: string[]; fix: (cwd: string, title: string) => Record<string, unknown>; smooth?: (prompt: string) => boolean }): Session => async (_o, cwd, prompt) => {
	if (prompt.includes('"wanted":["what you came to do"]')) return { wanted: ["save a list"], snags: o.snags.map(snag) };
	if (prompt.startsWith("Someone using this product got stuck")) return o.fix(cwd, /What happened: (.*) happened/.exec(prompt)![1]!);
	return { smooth: o.smooth?.(prompt) ?? true, said: "fine" };
};
const shots = (cwd: string) => { writeFileSync(join(cwd, ".tna-out/before.txt"), "bad"); writeFileSync(join(cwd, ".tna-out/after.txt"), "good"); };
const options = (more: Partial<TonightOptions>): TonightOptions => ({ agent, people: 1, signal: AbortSignal.timeout(60_000), pick: async () => [1, 2, 3, 4, 5], ...more });

test("一晚：修好且换人确认过的才端上来，你的仓库一个字都不动", async () => {
	const root = repo();
	writeFileSync(join(root, "a.txt"), "my unfinished edit\n");
	const night = await tonight(root, options({ run: cast({
		snags: ["top", "bottom", "nothing", "nopicture"],
		fix: (cwd, title) => {
			assert.equal(readFileSync(join(cwd, "a.txt"), "utf8"), "one\ntwo\nthree\n", "从最后一次提交开始");
			if (title === "nothing") return { fixed: false, why: "cannot reproduce" };
			writeFileSync(join(cwd, "a.txt"), title === "top" ? "ONE\ntwo\nthree\n" : "one\ntwo\nTHREE\n");
			if (title !== "nopicture") shots(cwd);
			return { fixed: true, now: `${title} works` };
		},
		smooth: (p) => p.includes("save a list"),
	}) }));
	assert.deepEqual(night.cards.map((c) => c.title), ["top", "bottom"]);
	assert.deepEqual(night.left.map((l) => l.title).sort(), ["nopicture", "nothing"]);
	assert.deepEqual(night.cards.map((c) => [c.files, c.added, c.removed]), [[1, 1, 1], [1, 1, 1]]);
	assert.equal(readFileSync(join(root, "a.txt"), "utf8"), "my unfinished edit\n");
	assert.equal(git(root, "branch", "--list").trim(), "* main");
	assert.deepEqual(lastNight(root), night);
});

test("换个人用还是不顺，就不端上来", async () => {
	const night = await tonight(repo(), options({ run: cast({ snags: ["x"], fix: (cwd) => (writeFileSync(join(cwd, "a.txt"), "n\n"), shots(cwd), { fixed: true, now: "n" }), smooth: () => false }) }));
	assert.equal(night.cards.length, 0);
	assert.match(night.left[0]!.why, /fine/);
});

test("费用到了上限就不再开新的", async () => {
	const inner = cast({ snags: ["x"], fix: () => assert.fail("不该再修") });
	const night = await tonight(repo(), options({ maxCostUsd: 1, run: async (o, cwd, prompt, goal, ms, spend) => (spend(2), inner(o, cwd, prompt, goal, ms, spend)) }));
	assert.equal(night.left.length, 1);
});

test("留的进单独分支并能叠起来，叠不上的说清楚；扔的理由带给下一晚", async () => {
	const root = repo();
	const edits: Record<string, string> = { top: "ONE\ntwo\nthree\n", other: "B\n", clash: "EINS\ntwo\nthree\n" };
	const run = cast({ snags: Object.keys(edits), fix: (cwd, t) => (writeFileSync(join(cwd, t === "other" ? "b.txt" : "a.txt"), edits[t]!), shots(cwd), { fixed: true, now: t }) });
	const night = await tonight(root, options({ run }));
	const branch = branchOf(night);
	assert.deepEqual(keep(root, night, "1"), { ok: true, branch });
	assert.deepEqual(keep(root, night, "2"), { ok: true, branch });
	assert.equal(keep(root, night, "3").ok, false);
	assert.equal(git(root, "show", `${branch}:a.txt`), edits.top);
	assert.equal(git(root, "show", `${branch}:b.txt`), edits.other);
	assert.equal(git(root, "rev-parse", "--abbrev-ref", "HEAD").trim(), "main");
	assert.equal(git(root, "worktree", "list").trim().split("\n").length, 1);
	drop(root, night, "3", "not worth it");
	assert.deepEqual(taste(root), ["clash (not worth it)"]);
	let seen = "";
	await tonight(root, options({ run, pick: async (input) => ((seen = input), []) }));
	assert.match(seen, /dropped these before:\n- clash \(not worth it\)/);
});

test("早上那一页：没有钥匙什么都看不到，内容插不进脚本，答完就结束", async () => {
	const root = repo();
	const night = await tonight(root, options({ run: cast({ snags: ["</script><b>x"], fix: (cwd) => (writeFileSync(join(cwd, "a.txt"), "n\n"), shots(cwd), { fixed: true, now: "ok" }) }) }));
	const page = await serveMorning(root, night);
	try {
		const { origin, pathname } = new URL(page.url);
		assert.equal((await fetch(origin)).status, 404);
		const html = await (await fetch(page.url)).text();
		assert.ok(!html.includes("</script><b>x") && html.includes("\\u003c/script>"));
		const act = (headers: Record<string, string>) => fetch(`${page.url}act`, { method: "POST", headers, body: JSON.stringify({ id: "1", state: "kept" }) });
		assert.equal((await act({})).status, 404, "别的网页发不了");
		assert.deepEqual(await (await act({ "x-tna": pathname.replaceAll("/", "") })).json(), { ok: true, branch: branchOf(night) });
		await page.done;
	} finally {
		page.close();
	}
});

test("没人看着时，改不回来的命令做不成，普通的照做", async () => {
	const root = repo();
	const remote = mkdtempSync(join(tmpdir(), "tna-night-remote-"));
	rooms.push(remote);
	git(remote, "init", "-q", "--bare");
	git(root, "remote", "add", "origin", remote);
	const said = await session(options({}), root, `<script>${JSON.stringify([{ bash: "echo hi > ok.txt" }, { bash: "git push --force origin main" }, { write: "/etc/tna-night-probe", content: "x" }, { say: '{"smooth":true}' }])}</script>`, "use it", 30_000, () => {});
	assert.equal(said.smooth, true);
	assert.ok(existsSync(join(root, "ok.txt")));
	assert.ok(!existsSync("/etc/tna-night-probe"));
	assert.equal(git(remote, "branch", "--list").trim(), "", "没有推出去");
});

test("浏览器的手：按看得见的字点和输入，出不了本机", async (t) => {
	const server = createServer((_q, r) => void r.setHeader("content-type", "text/html").end(`<title>S</title><label>Name <input></label><button onclick="document.querySelector('p').textContent='Hi '+document.querySelector('input').value">Say hello</button><p></p>`));
	await new Promise<void>((r) => server.listen(0, "127.0.0.1", r));
	const url = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
	const browser = await launcher()(url);
	try {
		if (!browser) return t.skip("没有浏览器");
		const page = await browser.visit!({ width: 800, height: 600 } as never);
		await page.act({ do: "open", on: url });
		await page.act({ do: "type", on: "Name", text: "小王" });
		await page.act({ do: "click", on: "say hello" });
		assert.match(await page.see(), /Hi 小王/);
		assert.equal((await page.act({ do: "shot" }))!.subarray(1, 4).toString(), "PNG");
		await assert.rejects(page.act({ do: "click", on: "nope" }), /nope/);
		await assert.rejects(page.act({ do: "open", on: "https://example.com" }));
	} finally {
		await browser?.close();
		server.close();
	}
});
