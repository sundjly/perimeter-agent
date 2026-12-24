/**
 * 手机应用的测试台：一台真的 TNA，里面有一件正等人批准的事和一份等人确认的契约；agent 是假的。
 * 浏览器预览与两种模拟器共用。用法：
 *   node scripts/stand.ts up <目录>            启动，打印两个任务的编号
 *   node scripts/stand.ts link <目录>          新的配对链接：直连和中转两条路都有（安卓模拟器先 adb reverse 两个端口）
 *   node scripts/stand.ts ports <目录>         两个端口
 *   node scripts/stand.ts away <目录>          关掉直连，只剩中转：等于手机离开了家
 *   node scripts/stand.ts check <目录> <状态>  批准过的那件任务到了这个状态才算过
 *   node scripts/stand.ts down <目录>
 */
import assert from "node:assert/strict";
import { execFileSync, spawn, spawnSync } from "node:child_process";
import { mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { join, resolve } from "node:path";
import { createServer, type AddressInfo } from "node:net";

const ROOT = resolve(import.meta.dirname, "../../..");
export interface Stand { dir: string; port: number; remotePort: number; relayPort: number; relayPid: number; asked: string; contract: string }

const environment = (dir: string): NodeJS.ProcessEnv => ({ ...process.env, TNA_HOME: join(dir, "tna"), TNA_LANG: "en", ANTHROPIC_API_KEY: "placeholder", PATH: `${join(dir, "bin")}:${process.env.PATH}` });
export function tna(dir: string, ...args: string[]): string {
	const done = spawnSync(process.execPath, ["--disable-warning=ExperimentalWarning", join(ROOT, "src/tna/cli.ts"), ...args], { cwd: join(dir, "shop"), encoding: "utf8", env: environment(dir), timeout: 90_000 });
	assert.equal(done.status, 0, `tna ${args.join(" ")} → ${done.status}\n${done.stdout}${done.stderr}`);
	return done.stdout.trim();
}
const freePort = (): Promise<number> => new Promise((done) => {
	const probe = createServer().listen(0, "127.0.0.1", () => {
		const { port } = probe.address() as AddressInfo;
		probe.close(() => done(port));
	});
});
export const read = (dir: string): Stand => JSON.parse(readFileSync(join(dir, "stand.json"), "utf8")) as Stand;

export async function up(dir: string): Promise<Stand> {
	mkdirSync(join(dir, "shop"), { recursive: true });
	mkdirSync(join(dir, "bin"));
	const git = (...a: string[]) => execFileSync("git", ["-c", "user.name=stand", "-c", "user.email=stand@example.invalid", ...a], { cwd: join(dir, "shop") });
	writeFileSync(join(dir, "shop/package.json"), JSON.stringify({ name: "shop", scripts: { test: "node --test" } }));
	git("init", "-q", "-b", "main");
	git("add", "-A");
	git("commit", "-qm", "init");
	const report = `\`\`\`tna-report\n${JSON.stringify({ status: "done", summary: "Added release notes", changeGroups: [{ intent: "Release notes", summary: "New file", files: ["NOTES.md"] }] })}\n\`\`\``;
	// 打标签要人批准：任务会停在那里等手机答复
	writeFileSync(join(dir, "bin/steps.json"), JSON.stringify([{ write: "NOTES.md", content: "# 1.1\n" }, { bash: "git tag v1.1" }, { say: report }]));
	writeFileSync(join(dir, "bin/claude"), `#!/bin/sh
if [ "$1" = --version ]; then echo "9.9.9 (fake)"; exit; fi
case "$*" in *conclusion*) FAKE_STEPS='[{"say":"{\\"conclusion\\":\\"pass\\",\\"findings\\":[]}"}]';; *) FAKE_STEPS=$(cat "${join(dir, "bin/steps.json")}");; esac
export FAKE_STEPS
exec "${process.execPath}" "${join(ROOT, "tests/fixtures/fake-agent.mjs")}" claude "$@"
`, { mode: 0o755 });
	const port = await freePort();
	tna(dir, "up", "--port", String(port));
	// 写明一个地址：没有内网网卡的机器上也发得出配对码
	const remote = JSON.parse(tna(dir, "remote", "set", "network", "--url", "https://tna.example.test", "--json")) as { port: number };
	const relayPort = await freePort();
	const relay = spawn(process.execPath, ["--disable-warning=ExperimentalWarning", join(ROOT, "src/tna/cli.ts"), "relay", "serve", "--port", String(relayPort)], { cwd: dir, env: environment(dir), detached: true, stdio: "ignore" });
	relay.unref();
	for (let i = 0; !(await fetch(`http://127.0.0.1:${relayPort}/healthz`).then((r) => r.ok, () => false)); i++) {
		assert.ok(i < 60, "中转没有起来");
		await new Promise((r) => setTimeout(r, 250));
	}
	tna(dir, "remote", "relay", `http://127.0.0.1:${relayPort}`);
	const delegate = (title: string): string => (JSON.parse(tna(dir, "delegate", title, "--kind", "task", "--json")) as { task: { id: string } }).task.id;
	const asked = delegate("Write the release notes NOTES.md");
	tna(dir, "wait", asked, "--timeout", "30");
	tna(dir, "confirm", asked);
	const contract = delegate("Fix the login page on Safari login.js");
	tna(dir, "wait", contract, "--timeout", "30");
	for (let i = 0; !(JSON.parse(tna(dir, "inbox", "--json")) as { items: { decision?: object }[] }).items.some((x) => x.decision); i++) {
		assert.ok(i < 40, "没有等到要批准的事");
		await new Promise((r) => setTimeout(r, 250));
	}
	const stand = { dir, port, remotePort: remote.port, relayPort, relayPid: relay.pid!, asked, contract };
	writeFileSync(join(dir, "stand.json"), JSON.stringify(stand));
	return stand;
}

export function link(dir: string): string {
	const { code } = JSON.parse(tna(dir, "device", "pair", "--json")) as { code: string };
	const { addresses } = JSON.parse(tna(dir, "remote", "--json")) as { addresses: string[] };
	const relay = addresses.find((a) => a.startsWith("relay:"))!;
	return `tna://pair?${new URLSearchParams([["url", `e2e:http://127.0.0.1:${read(dir).remotePort}#${relay.split("#")[1]}`], ["url", relay], ["code", code], ["name", "studio"]])}`;
}
export const away = (dir: string): string => tna(dir, "remote", "set", "relay");
export function down(dir: string): void {
	tna(dir, "stop");
	process.kill(read(dir).relayPid);
}
export const state = (dir: string): string => (JSON.parse(tna(dir, "show", read(dir).asked, "--json")) as { task: { state: string } }).task.state;

if (process.argv[1] === import.meta.filename) {
	const [command, where = "", extra] = process.argv.slice(2);
	const dir = resolve(where);
	if (command === "up") console.log(JSON.stringify(await up(dir)));
	else if (command === "link") console.log(link(dir));
	else if (command === "ports") console.log(`${read(dir).remotePort} ${read(dir).relayPort}`);
	else if (command === "away") console.log(away(dir));
	else if (command === "down") down(dir);
	else if (command === "check") {
		for (let i = 0; state(dir) !== extra; i++) {
			assert.ok(i < 40, `现在是 ${state(dir)}，不是 ${extra}`);
			await new Promise((r) => setTimeout(r, 500));
		}
		console.log(`✓ ${extra}`);
	} else throw new Error("up | link | ports | away | check | down");
}
