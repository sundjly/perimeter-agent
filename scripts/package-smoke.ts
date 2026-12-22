/**
 * 像用户那样验一遍要发布的包：打包、装进空目录、在一个新仓库里启动，用假 agent 走完
 * 「委派 → 确认 → 执行 → 独立验证 → 验收 → 分支」。用法：node scripts/package-smoke.ts <dist 目录>
 */
import assert from "node:assert/strict";
import { execFileSync, spawn } from "node:child_process";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { createInterface } from "node:readline";

const dist = resolve(process.argv[2] ?? "dist");
const fake = resolve(import.meta.dirname, "../tests/fixtures/fake-agent.mjs");
const dir = mkdtempSync(join(tmpdir(), "tna-smoke-"));
const run = (command: string, args: string[], cwd = dir) => execFileSync(command, args, { cwd, encoding: "utf8", stdio: ["ignore", "pipe", "inherit"] }).trim();
const git = (...args: string[]) => run("git", ["-c", "user.name=smoke", "-c", "user.email=smoke@example.invalid", ...args], join(dir, "shop"));

try {
	const [{ filename }] = JSON.parse(run("npm", ["pack", dist, "--json", "--pack-destination", dir])) as [{ filename: string }];
	writeFileSync(join(dir, "package.json"), "{}");
	run("npm", ["install", "--no-audit", "--no-fund", join(dir, filename)]);
	const tna = join(dir, "node_modules/.bin/tna");
	assert.match(run(tna, ["--version"]), /^\d+\.\d+\.\d+/);

	mkdirSync(join(dir, "shop"));
	git("init", "-q", "-b", "main");
	writeFileSync(join(dir, "shop/package.json"), JSON.stringify({ name: "shop", scripts: { test: "node --test" } }));
	git("add", "-A");
	git("commit", "-qm", "init");

	// PATH 里只有一个假的 Claude Code：每次都写同一个文件；当验证者时答复「通过」
	const bin = join(dir, "bin");
	mkdirSync(bin);
	const report = `\`\`\`tna-report\n${JSON.stringify({ status: "done", summary: "加了问候", changeGroups: [{ intent: "问候", summary: "新文件", files: ["hello.txt"] }] })}\n\`\`\``;
	writeFileSync(join(bin, "claude"), `#!/bin/sh
if [ "$1" = --version ]; then echo "9.9.9 (fake)"; exit; fi
case "$*" in *conclusion*) FAKE_STEPS='[{"say":"{\\"conclusion\\":\\"pass\\",\\"findings\\":[]}"}]';; *) FAKE_STEPS=${JSON.stringify(JSON.stringify([{ write: "hello.txt", content: "hi\n" }, { say: report }])).replaceAll("`", "\\`").replaceAll("$", "\\$")};; esac
export FAKE_STEPS
exec "${process.execPath}" "${fake}" claude "$@"
`, { mode: 0o755 });
	const child = spawn(tna, ["--no-open", "--port", "0"], {
		cwd: join(dir, "shop"), stdio: ["ignore", "pipe", "inherit"],
		env: { ...process.env, TNA_HOME: join(dir, "home"), PATH: `${bin}:${process.env.PATH}`, ANTHROPIC_API_KEY: "placeholder", TNA_LANG: "zh" },
	});
	const exited = new Promise((done) => child.on("exit", done));
	try {
		const link = await new Promise<string>((done, fail) => {
			const timer = setTimeout(() => fail(new Error("30 秒没有启动")), 30_000);
			child.on("exit", (code) => fail(new Error(`启动失败，退出码 ${code}`)));
			createInterface({ input: child.stdout }).on("line", (line) => {
				console.log(line);
				const url = /http:\/\/\S+#login=\S+/.exec(line.replace(/\x1b\[\d+m/g, ""))?.[0];
				if (url) { clearTimeout(timer); done(url); }
			});
		});
		const { origin, hash } = new URL(link);
		const login = new URLSearchParams(hash.slice(1));
		const api = async (method: string, path: string, body?: object): Promise<any> => {
			const res = await fetch(`${origin}/api/v1${path}`, {
				method, headers: { authorization: `Bearer ${login.get("login")}`, "x-actor": encodeURIComponent(login.get("actor")!), "content-type": "application/json" },
				...(body ? { body: JSON.stringify(body) } : {}),
			});
			const data = await res.json();
			assert.ok(res.ok, `${method} ${path} → ${res.status} ${JSON.stringify(data)}`);
			return data;
		};
		const inState = async (id: string, state: string): Promise<any> => {
			for (let i = 0; i < 300; i++) {
				const { task } = await api("GET", `/tasks/${id}`);
				if (task.state === state) return task;
				assert.notEqual(task.state, "failed", JSON.stringify(task));
				await new Promise((r) => setTimeout(r, 100));
			}
			throw new Error(`没有进入 ${state}`);
		};
		assert.equal((await fetch(`${origin}/`)).status, 200, "页面打得开");
		const { task } = await api("POST", "/messages", { text: "加一个问候文件 hello.txt", project: "shop", kind: "task" });
		await api("POST", `/tasks/${task.id}/confirm`, { expectedVersion: (await inState(task.id, "clarifying")).version });
		const ready = await inState(task.id, "in_review");
		assert.equal(ready.verifier.conclusion, "pass", JSON.stringify(ready.verifier));
		assert.equal(ready.verifier.independentModel, true);
		const { card, version } = await api("GET", `/tasks/${task.id}/card`);
		await api("POST", `/tasks/${task.id}/accept`, { expectedVersion: version, inspected: card.mustInspect, attentionMs: 1000 });
		for (let i = 0; (await inState(task.id, "accepted")).delivery.length === 0; i++) {
			assert.ok(i < 100, "没有交付");
			await new Promise((r) => setTimeout(r, 100));
		}
		assert.equal(git("show", `tna/${task.id}:hello.txt`), "hi");
		console.log("✓ 包可用：委派到交付走通");
	} finally {
		child.kill("SIGTERM");
		await exited;
	}
} finally {
	rmSync(dir, { recursive: true, force: true });
}
