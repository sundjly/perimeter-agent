/**
 * 真的把应用打开走一遍：向导 → 选仓库 → 自动登录 → 交办到验收 → 关窗后服务还在 → 配对连上第二台 → 退出时收干净。
 * 用法：node scripts/smoke.js [打包好的可执行文件] [--shots 目录]。缺省跑源码。Windows 上没有 WSL，只走连接别处那一半。
 */
import assert from "node:assert/strict";
import { execFileSync, spawn, spawnSync } from "node:child_process";
import { chmodSync, existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { createServer } from "node:net";
import { tmpdir } from "node:os";
import { delimiter, join, resolve } from "node:path";
import { _electron } from "playwright-core";

const args = process.argv.slice(2);
const at = args.indexOf("--shots");
const shots = at < 0 ? undefined : resolve(args.splice(at, 2)[1]);
const packaged = args[0] && resolve(args[0]);
const here = resolve(import.meta.dirname, "..");
const root = resolve(here, "../..");
const cli = join(here, "build/server/src/tna/cli.js");
const POSIX = process.platform !== "win32";
const PLATFORM_FLAGS = { linux: process.getuid?.() === 0 ? ["--no-sandbox"] : [], darwin: ["--use-mock-keychain"] }[process.platform] ?? [];
const dir = mkdtempSync(join(tmpdir(), "tna-desktop-"));
const step = (text) => console.log(`· ${text}`);
if (shots) mkdirSync(shots, { recursive: true });

const freePort = () => new Promise((done) => {
	const probe = createServer().listen(0, "127.0.0.1", () => {
		const { port } = probe.address();
		probe.close(() => done(port));
	});
});
const until = async (what, check, ms = 45_000) => {
	const end = Date.now() + ms;
	for (;;) {
		const value = await check();
		if (value) return value;
		if (Date.now() > end) throw new Error(`等不到：${what}`);
		await new Promise((r) => setTimeout(r, 200));
	}
};

const repo = join(dir, "shop");
mkdirSync(repo);
const git = (...a) => execFileSync("git", ["-c", "user.name=smoke", "-c", "user.email=smoke@example.invalid", ...a], { cwd: repo });
writeFileSync(join(repo, "package.json"), JSON.stringify({ name: "shop", scripts: { test: "node --test" } }));
git("init", "-q", "-b", "main");
git("add", "-A");
git("commit", "-qm", "init");

// 只有一个假的 Claude Code：每次写同一个文件；当验证者时答复「通过」
const bin = join(dir, "bin");
mkdirSync(bin);
if (POSIX) {
	const report = `\`\`\`tna-report\n${JSON.stringify({ status: "done", summary: "加了问候", changeGroups: [{ intent: "问候", summary: "新文件", files: ["hello.txt"] }] })}\n\`\`\``;
	const steps = JSON.stringify([{ write: "hello.txt", content: "hi\n" }, { say: report }]);
	writeFileSync(join(bin, "steps.json"), steps);
	writeFileSync(join(bin, "claude"), `#!/bin/sh
if [ "$1" = --version ]; then echo "9.9.9 (fake)"; exit; fi
if [ -n "$ELECTRON_RUN_AS_NODE" ]; then echo "ELECTRON_RUN_AS_NODE leaked" >&2; exit 9; fi
case "$*" in *conclusion*) FAKE_STEPS='[{"say":"{\\"conclusion\\":\\"pass\\",\\"findings\\":[]}"}]';; *) FAKE_STEPS=$(cat "${join(bin, "steps.json")}");; esac
export FAKE_STEPS
exec "${process.execPath}" "${join(root, "tests/fixtures/fake-agent.mjs")}" claude "$@"
`);
	chmodSync(join(bin, "claude"), 0o755);
}
// 应用拿到的 PATH 里没有 agent，要靠登录 shell 才找得到：和从程序坞里启动一样
const homeDir = join(dir, "home");
mkdirSync(homeDir);
writeFileSync(join(homeDir, ".bash_profile"), `export PATH="${bin}:$PATH"\n`);
const environment = (home) => ({ ...process.env, TNA_HOME: home, TNA_LANG: "en", ANTHROPIC_API_KEY: "placeholder", ...(POSIX ? { HOME: homeDir, SHELL: "/bin/bash" } : {}) });
const tna = (home, ...a) => {
	const done = spawnSync(process.execPath, [cli, ...a], { cwd: repo, encoding: "utf8", env: { ...environment(home), PATH: `${bin}${delimiter}${process.env.PATH}` }, timeout: 60_000 });
	assert.equal(done.status, 0, `tna ${a.join(" ")} → ${done.status}\n${done.stdout}${done.stderr}`);
	return done.stdout.trim();
};

const mine = join(dir, "mine");
let app;
/** 卡住了就早点说 */
const STEP_MS = 20_000;
const open = async (...extra) => {
	const flags = [`--user-data-dir=${join(dir, "profile")}`, ...PLATFORM_FLAGS, ...extra];
	app = await _electron.launch({ ...(packaged ? { executablePath: packaged, args: flags } : { args: [here, ...flags] }), env: environment(mine), timeout: 60_000 });
	app.process().stderr.on("data", (d) => process.env.DEBUG_SMOKE && process.stderr.write(d));
	app.context().setDefaultTimeout(STEP_MS);
	return app.firstWindow({ timeout: 60_000 });
};
const shot = async (page, name) => shots && page.screenshot({ path: join(shots, `${name}.png`) });
const windowsNow = () => app.evaluate(({ BrowserWindow }) => BrowserWindow.getAllWindows().map((w) => ({ title: w.getTitle(), visible: w.isVisible(), url: w.webContents.getURL() })));

let remote;
let relay;
let secondOrigin;
try {
	step("打开应用");
	const first = await open();
	await first.getByText("Choose a repository…").waitFor();
	await shot(first, "1-welcome");

	if (POSIX) {
		step("选一个不是 git 仓库的文件夹：说清楚，不卡住");
		const plain = join(dir, "plain");
		mkdirSync(plain);
		const choose = (path) => app.evaluate(({ dialog }, path) => { dialog.showOpenDialog = async () => ({ canceled: false, filePaths: [path] }); }, path);
		await choose(plain);
		await first.getByText("Choose a repository…").click();
		await first.getByText("Not a git repository", { exact: false }).waitFor();

		step("选仓库，自动启动并登录");
		await choose(repo);
		await first.getByText("Choose a repository…").click();
		await first.locator("#view").waitFor({ timeout: 60_000 });
		await first.locator("#side").waitFor();
		const base = new URL(first.url()).origin;
		assert.match(base, /^http:\/\/127\.0\.0\.1:/);
		assert.equal(await first.evaluate(() => document.documentElement.dataset.host), "desktop");
		assert.equal(await first.evaluate(() => globalThis.require === undefined && globalThis.process === undefined && globalThis.tnaShell === undefined), true, "网页拿不到 Node 与外壳接口");

		step("交办 → 确认 → 独立验证 → 验收，托盘跟着变");
		await app.evaluate(({ Tray }) => {
			const set = Tray.prototype.setToolTip;
			Tray.prototype.setToolTip = function (text) { globalThis.tooltip = text; return set.call(this, text); };
		});
		const { task } = JSON.parse(tna(mine, "delegate", "加一个问候文件", "hello.txt", "--kind", "task", "--json"));
		const id = task.id.slice(5, 13);
		tna(mine, "wait", id, "--timeout", "30");
		await until("托盘显示待办", async () => /1 waiting for you/.test(await app.evaluate(() => globalThis.tooltip ?? "")));
		tna(mine, "confirm", id);
		tna(mine, "wait", id, "--timeout", "60");
		await shot(first, "2-inbox");
		const { card } = JSON.parse(tna(mine, "review", id, "--json"));
		tna(mine, "accept", id, ...(card.mustInspect.length ? ["--inspected", card.mustInspect.join(",")] : []));

		step("关掉窗口：应用与服务都还在，再打开一次就回来");
		await app.evaluate(({ BrowserWindow }) => BrowserWindow.getAllWindows()[0].close());
		assert.deepEqual((await windowsNow()).map((w) => w.visible), [false]);
		assert.equal((await fetch(`${base}/auth/config`)).status, 200);
		spawnSync(packaged ?? join(here, "node_modules/.bin/electron"), [...(packaged ? [] : [here]), `--user-data-dir=${join(dir, "profile")}`, ...PLATFORM_FLAGS, "tna://open?to=%23%2Fpolicy"], { env: environment(mine), timeout: 30_000, shell: false });
		await until("深链把窗口带回来", async () => (await windowsNow())[0].visible && first.url().endsWith("#/policy"));
	}

	step("用配对链接连上第二台");
	const other = join(dir, "other");
	const port = await freePort();
	if (POSIX) {
		tna(other, "add", repo, "--port", String(port));
		remote = spawn(process.execPath, [cli, "start", "--no-open"], { cwd: repo, env: { ...environment(other), PATH: `${bin}${delimiter}${process.env.PATH}` }, stdio: "ignore" });
		await until("第二台启动", () => fetch(`http://127.0.0.1:${port}/auth/config`).then((r) => r.ok, () => false));
	} else {
		// Windows 上 agent 跑不了，服务端本身可以：直接起生产入口给应用连
		remote = spawn(process.execPath, [join(here, "scripts/smoke-server.js"), String(port), dir], { stdio: "inherit" });
		// 端口先通，配对码后写：等文件，不等端口
		await until("第二台启动", () => existsSync(join(dir, "pairing.json")));
	}
	// 不在一个网络里的样子：第二台只连着中转，不开放端口
	if (POSIX) {
		const at = await freePort();
		relay = spawn(process.execPath, [cli, "relay", "serve", "--port", String(at)], { cwd: dir, env: environment(other), stdio: "ignore" });
		await until("中转启动", () => fetch(`http://127.0.0.1:${at}/healthz`).then((r) => r.ok, () => false));
		tna(other, "remote", "relay", `http://127.0.0.1:${at}`);
		tna(other, "remote", "set", "relay");
	}
	const { link: issued } = POSIX ? JSON.parse(tna(other, "device", "pair", "--yes", "--json")) : JSON.parse(readFileSync(join(dir, "pairing.json"), "utf8"));
	const link = issued.replace(/&n=[^&]*/, "&n=studio");
	const opened = app.waitForEvent("window", { predicate: async (p) => { await p.waitForURL(/\/pair/, { timeout: 30_000 }).catch(() => {}); return p.url().includes("/pair"); }, timeout: 40_000 });
	if (POSIX) {
		const [small] = await Promise.all([app.waitForEvent("window"), app.evaluate(({ Menu }) => {
			const find = (items) => items.flatMap((i) => [i, ...(i.submenu ? find(i.submenu.items) : [])]);
			find(Menu.getApplicationMenu().items).find((i) => i.label === "Connect to another TNA…").click();
		})]);
		await small.locator("input[name=target]").fill("http://example.com");
		await small.getByRole("button", { name: "Connect" }).click();
		await small.getByText("Addresses on the public internet must use https").waitFor();
		await shot(small, "3-connect");
		await small.locator("input[name=target]").fill(link);
		await small.getByRole("button", { name: "Connect" }).click();
	} else {
		await first.locator("input[name=target]").fill(link);
		await first.getByRole("button", { name: "Connect" }).click();
	}
	const second = await opened;
	await second.getByText("Connect to studio").waitFor();
	await shot(second, "4-pair");
	await second.getByRole("button", { name: "Connect" }).click();
	await second.locator("#side").waitFor();
	const me = await second.evaluate(() => fetch("/api/v1/me").then((r) => r.json()));
	assert.ok(me.device, "以设备身份登录");
	secondOrigin = new URL(second.url()).origin;
	assert.notEqual(secondOrigin, `http://127.0.0.1:${port}`, "走的是本机转发，不是直接连");
	assert.ok((await windowsNow()).some((w) => w.title === "studio — TNA"));
	await shot(second, "5-second");

	step("第二台断了：说清楚，恢复后自己连回去");
	if (POSIX) {
		remote.kill();
		await new Promise((r) => remote.once("exit", r));
		await second.reload().catch(() => {});
		await second.getByText("Can't reach studio").waitFor();
		await shot(second, "6-offline");
		remote = spawn(process.execPath, [cli, "start", "--no-open"], { cwd: repo, env: { ...environment(other), PATH: `${bin}${delimiter}${process.env.PATH}` }, stdio: "ignore" });
		await second.locator("#side").waitFor({ timeout: 45_000 });
	}

	step("退出：自己启动的服务一起停，别人的不碰");
	const closed = new Promise((done) => app.process().once("exit", done));
	await app.evaluate(({ app }) => { setTimeout(() => app.quit(), 0); });
	await Promise.race([closed, new Promise((_, no) => setTimeout(() => no(new Error("30 秒内没有退出")), 30_000))]);
	if (POSIX) assert.equal(existsSync(join(mine, "run.json")), false, "本机服务已停");
	assert.equal((await fetch(`http://127.0.0.1:${port}/auth/config`)).status, 200);

	step("再打开：记得连过哪里，不用重新配对");
	await open();
	const again = await until("第二台的窗口", async () => (await Promise.all(app.windows().map(async (w) => (w.url().startsWith(secondOrigin) && await w.locator("#side").count() ? w : undefined)))).find(Boolean));
	assert.ok((await again.evaluate(() => fetch("/api/v1/me").then((r) => r.json()))).device);
	if (POSIX) {
		await until("本机也自己启动了", () => existsSync(join(mine, "run.json")));
	}
	const gone = new Promise((done) => app.process().once("exit", done));
	await app.evaluate(({ app }) => { setTimeout(() => app.quit(), 0); });
	await gone;
	app = undefined;
	console.log("桌面应用走通了");
} catch (err) {
	// 先说原因：后面取现场、清理都可能再出错
	console.error(err);
	const log = join(dir, "profile/tna.log");
	if (existsSync(log)) console.error(readFileSync(log, "utf8").split("\n").slice(-30).join("\n"));
	for (const [i, page] of (app?.windows() ?? []).entries()) {
		console.error(page.url(), (await page.locator("body").innerText().catch(() => "")).slice(0, 500));
		await shot(page, `failed-${i}`).catch(() => {});
	}
	throw err;
} finally {
	app?.process().kill();
	remote?.kill();
	relay?.kill();
	await new Promise((r) => setTimeout(r, 1000));
	try {
		rmSync(dir, { recursive: true, force: true, maxRetries: 5, retryDelay: 500 });
	} catch (err) {
		// Windows 上浏览器的后台进程放手慢：临时目录没删掉不算应用的错，也不能盖住真正的错误
		console.error(`临时目录没删掉：${err.message}`);
	}
}
