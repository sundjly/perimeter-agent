/**
 * 像用户那样验一遍要发布的包：打包、装进空目录、在一个新仓库里启动，用假 agent 走完
 * 「委派 → 确认 → 执行 → 独立验证 → 验收 → 分支」。用法：node scripts/package-smoke.ts <dist 目录>
 */
import assert from "node:assert/strict";
import { execFile, execFileSync, spawn, spawnSync } from "node:child_process";
import { mkdirSync, mkdtempSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { type AddressInfo, createServer } from "node:net";
import { fakeOpenAi } from "../tests/fixtures/fake-openai.ts";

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

	// 什么都没有的目录里也能看演示；查得出演示里那条被改掉的断言
	{
		const demo = spawnSync(tna, ["check", "--demo"], { cwd: dir, encoding: "utf8", env: { ...process.env, TNA_LANG: "en" } });
		assert.equal(demo.status, 0, demo.stderr);
		assert.match(demo.stdout, /Your original tests fail on the new code/);
		console.log("✓ tna check --demo 查得出来");
	}

	// 刚装好、一个 agent 都没有的机器上，练习也要走得通
	{
		const child = spawn(tna, ["try", "--no-open"], { cwd: dir, env: { ...process.env, TNA_HOME: join(dir, "unused"), TNA_LANG: "en" } });
		let out = "";
		child.stdout.on("data", (d) => { out += d; });
		const seen = async <T>(look: () => Promise<T | undefined> | T | undefined): Promise<T> => {
			for (let i = 0; i < 300; i++) {
				const found = await look();
				if (found !== undefined) return found;
				await new Promise((r) => setTimeout(r, 200));
			}
			throw new Error(`练习没有走通：\n${out}`);
		};
		try {
			const [, url, token, actor] = await seen(() => /(http:\S+?)\/#login=([\w-]+)&actor=([\w%.-]+)/.exec(out) ?? undefined);
			await seen(async () => {
				const res = await fetch(`${url}/api/v1/inbox`, { headers: { authorization: `Bearer ${token}`, "x-actor": actor! } });
				return ((await res.json()) as { items: { category: string }[] }).items.find((i) => i.category === "review");
			});
			console.log("✓ tna try 走得通");
		} finally {
			child.kill("SIGINT");
			await new Promise((done) => child.once("exit", done));
		}
	}

	mkdirSync(join(dir, "shop"));
	git("init", "-q", "-b", "main");
	writeFileSync(join(dir, "shop/package.json"), JSON.stringify({ name: "shop", scripts: { test: "node --test" } }));
	git("add", "-A");
	git("commit", "-qm", "init");

	// PATH 里只有一个假的 Claude Code：每次都写同一个文件；当验证者时答复「通过」
	const bin = join(dir, "bin");
	mkdirSync(bin);
	// 一个编码 agent 都没装，只开着本机模型：自带的 pi 顶上，打进包里的那份引擎真的跑得起来
	{
		const model = await fakeOpenAi();
		const only = join(dir, "bin-none");
		mkdirSync(only);
		for (const name of ["git", "sh", "bash", "env", "ps"]) symlinkSync(run("which", [name]), join(only, name));
		const env = { PATH: only, HOME: join(dir, "nohome"), TNA_HOME: join(dir, "home-pi"), TNA_LANG: "zh", OLLAMA_HOST: new URL(model.baseUrl).host };
		// 假模型就在本进程里，不能用同步的 spawnSync 堵住它
		const cli = (...args: string[]) => new Promise<string>((done, fail) => execFile(process.execPath, ["--disable-warning=ExperimentalWarning", join(dir, "node_modules/tna-cli/src/tna/cli.js"), ...args], { cwd: join(dir, "shop"), env, timeout: 60_000 }, (err, stdout, stderr) => (err ? fail(new Error(`tna ${args.join(" ")}\n${stdout}${stderr}`)) : done(stdout))));
		try {
			assert.match(await cli("add"), /可用的 agent：pi/);
			assert.match(await cli("doctor", "--probe"), /pi 答复正常/);
			assert.equal(model.seen.at(-1)!.model, "fake-coder");
			console.log("✓ 没装任何 agent，只有本机模型也能用");
		} finally {
			model.close();
		}
	}

	const report = `\`\`\`tna-report\n${JSON.stringify({ status: "done", summary: "加了问候", changeGroups: [{ intent: "问候", summary: "新文件", files: ["hello.txt"] }] })}\n\`\`\``;
	writeFileSync(join(bin, "claude"), `#!/bin/sh
if [ "$1" = --version ]; then echo "9.9.9 (fake)"; exit; fi
case "$*" in *conclusion*) FAKE_STEPS='[{"say":"{\\"conclusion\\":\\"pass\\",\\"findings\\":[]}"}]';; *) FAKE_STEPS=${JSON.stringify(JSON.stringify([{ write: "hello.txt", content: "hi\n" }, { say: report }])).replaceAll("`", "\\`").replaceAll("$", "\\$")};; esac
export FAKE_STEPS
exec "${process.execPath}" "${fake}" claude "$@"
`, { mode: 0o755 });
	const port = await new Promise<number>((done) => {
		const probe = createServer().listen(0, "127.0.0.1", () => {
			const { port } = probe.address() as AddressInfo;
			probe.close(() => done(port));
		});
	});
	// 之后全用命令行走：交办到交付都不碰浏览器
	const env = { ...process.env, TNA_HOME: join(dir, "home"), PATH: `${bin}:${process.env.PATH}`, ANTHROPIC_API_KEY: "placeholder", TNA_LANG: "zh" };
	const cli = (...args: string[]) => {
		const done = spawnSync(tna, args, { cwd: join(dir, "shop"), encoding: "utf8", env, timeout: 60_000 });
		assert.equal(done.status, 0, `tna ${args.join(" ")} → ${done.status}\n${done.stdout}${done.stderr}`);
		return done.stdout.trim();
	};
	try {
		console.log(cli("up", "--port", String(port)));
		assert.equal((await fetch(`http://127.0.0.1:${port}/`)).status, 200, "页面打得开");
		const { task } = JSON.parse(cli("delegate", "加一个问候文件", "hello.txt", "--kind", "task", "--json"));
		const id = task.id.slice(5, 13);
		console.log(cli("wait", id, "--timeout", "30"));
		console.log(cli("confirm", id));
		const ready = JSON.parse(cli("wait", id, "--timeout", "30", "--json")).task;
		assert.equal(ready.state, "in_review");
		assert.equal(ready.verifier.conclusion, "pass", JSON.stringify(ready.verifier));
		assert.equal(ready.verifier.independentModel, true);
		console.log(cli("review", id));
		assert.match(cli("diff", id), /^\+hi$/m);
		const { card } = JSON.parse(cli("review", id, "--json"));
		console.log(cli("accept", id, ...(card.mustInspect.length ? ["--inspected", card.mustInspect.join(",")] : [])));
		for (let i = 0; JSON.parse(cli("show", id, "--json")).task.delivery.length === 0; i++) {
			assert.ok(i < 60, "没有交付");
			await new Promise((r) => setTimeout(r, 100));
		}
		assert.equal(git("show", `tna/${task.id}:hello.txt`), "hi");
		console.log(cli("tasks"));
		console.log("✓ 包可用：只用命令行，委派到交付走通");
	} finally {
		console.log(cli("stop"));
	}
} finally {
	rmSync(dir, { recursive: true, force: true });
}
