/** 比稿：同一份契约几个 agent 各做一份，按证据排好让人挑；接受一份，其余自动取消。 */
import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { after, before, describe, test } from "node:test";
import { apiClient } from "../scripts/tna-scenario.ts";
import { startTna, type TnaRuntime } from "../src/tna/main.ts";
import { parseServerConfig } from "../src/tna/server-config.ts";

const FAKE = join(import.meta.dirname, "fixtures/fake-agent.mjs");
const REPORT = `\`\`\`tna-report\n${JSON.stringify({ status: "done", summary: "加了问候", changeGroups: [{ intent: "问候", summary: "新文件", files: ["hello.txt"] }] })}\n\`\`\``;
const until = async <T>(what: string, look: () => Promise<T | undefined | false>): Promise<T> => {
	for (let i = 0; i < 300; i++) {
		const found = await look();
		if (found) return found;
		await new Promise((r) => setTimeout(r, 50));
	}
	throw new Error(`没有等到：${what}`);
};

describe("几个 agent 各做一份", () => {
	let dir: string;
	let runtime: TnaRuntime;
	let api: ReturnType<typeof apiClient>;
	const git = (...args: string[]) => execFileSync("git", ["-c", "user.name=t", "-c", "user.email=t@example.invalid", ...args], { cwd: join(dir, "repo"), encoding: "utf8" }).trim();

	before(async () => {
		dir = mkdtempSync(join(tmpdir(), "tna-rivals-"));
		mkdirSync(join(dir, "repo"));
		git("init", "-q", "-b", "main");
		writeFileSync(join(dir, "repo/a.txt"), "one\n");
		git("add", "-A");
		git("commit", "-qm", "init");
		const agent = (id: string, steps: object[]) => ({ id, name: id.toUpperCase(), kind: "codex", command: process.execPath, args: [FAKE], env: { FAKE_STEPS: JSON.stringify(steps) } });
		runtime = await startTna(parseServerConfig({
			server: { port: 0 }, db: "tna.sqlite", auth: { mode: "demo", tokenEnv: "T", tenant: "local" },
			agents: { workspaceRoot: "ws", list: [
				// 默认的那个每次都做错：自检会退回重做，次数用完带着没通过的结果送审
				agent("sloppy", [{ write: "hello.txt", content: "no\n" }, { say: REPORT }]),
				agent("careful", [{ write: "hello.txt", content: "hi\n" }, { say: REPORT }]),
				agent("checker", [{ say: '{"conclusion":"pass","findings":[]}' }]),
			] },
			models: { verifier: { different: [{ agent: "checker" }] } },
			tenants: [{ id: "local", projects: [{
				id: "app", owners: ["ann"], taskTypes: ["feature"], maxAutonomy: "L4",
				repos: [{ id: "app", source: "repo", checks: [{ id: "test", label: "测试通过", command: "grep -q hi hello.txt" }] }],
				defaults: { budget: { timeMin: 30, costUsd: 5, interrupts: 5 }, autonomy: "L3" },
			}] }],
		}, { T: "local-token" }, dir));
		api = apiClient(runtime.url, "local-token", "ann");
	});
	after(async () => {
		await runtime?.close();
		rmSync(dir, { recursive: true, force: true });
	});

	const task = async (id: string): Promise<any> => (await api("GET", `/tasks/${id}`)).task;
	const inState = (id: string, state: string) => until(`${id} ${state}`, async () => { const t = await task(id); return t.state === state && t; });
	const delegate = async (text: string): Promise<any> => {
		const { task: { id } } = await api("POST", "/messages", { text, project: "app", kind: "task" });
		return inState(id, "clarifying");
	};

	test("各自检查、各自验证；好的排前面；接受一份，另一份自动取消、只交付一份", async () => {
		const draft = await delegate("加一个问候文件 hello.txt");
		await api("POST", `/tasks/${draft.id}/confirm`, { expectedVersion: draft.version, rivals: [{ agent: "careful" }] });
		const first = await task(draft.id);
		assert.equal(first.relations.rivals.length, 1);
		const [twinId] = first.relations.rivals;
		const twin = await task(twinId);
		assert.deepEqual(twin.relations.rivals, [draft.id]);
		assert.equal(twin.title, `${first.title} · CAREFUL`);
		assert.deepEqual(twin.contract.criteria.map((c: any) => c.text), first.contract.criteria.map((c: any) => c.text));
		assert.equal(twin.ownership.executor, "agent:careful");

		await inState(twinId, "in_review");
		await inState(draft.id, "in_review");
		const { card } = await api("GET", `/tasks/${draft.id}/card`);
		assert.deepEqual(card.rivals.map((r: any) => [r.executor, r.failed]), [["careful", 0], ["sloppy", 1]], "没有硬伤的在前");
		assert.equal(card.rivals[0].files, 1);
		assert.equal(card.rivals[0].verifier, "pass");

		const { items } = await api("GET", "/inbox");
		const seats = items.filter((i: any) => i.category === "review");
		assert.equal(seats.length, 1, "两份只占一格");
		assert.match(seats[0].ask, /比一比/);

		const other = await api("GET", `/tasks/${twinId}/card`);
		await api("POST", `/tasks/${twinId}/accept`, { expectedVersion: other.version, inspected: other.card.mustInspect, attentionMs: 0 });
		const lost = await task(draft.id);
		assert.equal(lost.state, "cancelled");
		assert.equal(lost.cancelReason, "已接受另一个 agent 做的那份");
		await until("交付", async () => (await task(twinId)).delivery.length > 0);
		assert.equal(git("show", `tna/${twinId}:hello.txt`), "hi");
		assert.throws(() => git("rev-parse", "--verify", "-q", `tna/${draft.id}`));
		assert.deepEqual((await api("GET", "/inbox")).items, []);
	});

	test("没有可比的、拆开的、人自己做的都拦下，契约还在原处", async () => {
		const draft = await delegate("再写一份说明 notes.txt 放在根目录");
		const refuse = (body: object, why: RegExp) => assert.rejects(api("POST", `/tasks/${draft.id}/confirm`, { expectedVersion: draft.version, ...body }), why);
		await refuse({ rivals: [{ agent: "sloppy" }] }, /没有可比的/);
		await refuse({ rivals: [{ agent: "careful" }, { agent: "careful" }] }, /没有可比的/);
		await refuse({ rivals: [{ agent: "nobody" }] }, /没有配置这个 agent/);
		await refuse({ autonomy: "L0", rivals: [{ agent: "careful" }] }, /由人自己做/);
		assert.equal((await task(draft.id)).state, "clarifying");
	});
});
