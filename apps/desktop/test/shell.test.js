import assert from "node:assert/strict";
import { existsSync, mkdtempSync, readFileSync, rmSync, statSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { delimiter, join } from "node:path";
import { after, test } from "node:test";
import { installCli } from "../src/cli-shim.js";
import { keys, setLocale, t } from "../src/i18n.js";
import { decode, LocalServer, nativeRunner, wslRunner } from "../src/local.js";
import { openSettings, visibleBounds } from "../src/settings.js";
import { loginEnv, mergeEnv, parseEnv } from "../src/shell-env.js";
import { newer } from "../src/version.js";

const POSIX = process.platform !== "win32";
const dir = mkdtempSync(join(tmpdir(), "tna-desktop-test-"));
after(() => rmSync(dir, { recursive: true, force: true }));

test("设置：坏文件从头来，写了能读回", () => {
	const file = join(dir, "sub/settings.json");
	const first = openSettings(file);
	assert.deepEqual(first.get("servers"), []);
	first.set({ servers: [{ id: "a", url: "https://a.com", name: "A" }], last: "a" });
	assert.equal(openSettings(file).get("servers")[0].name, "A");
	writeFileSync(file, '{"servers":[{"id":"x","url":"not a url"},null,{"id":"b","url":"https://b.com"}]}');
	assert.deepEqual(openSettings(file).get("servers").map((s) => s.id), ["b"]);
	writeFileSync(file, "{");
	assert.deepEqual(openSettings(file).get("servers"), []);
});

test("窗口不落在拔掉的屏幕上", () => {
	const displays = [{ workArea: { x: 0, y: 0, width: 1440, height: 900 } }];
	assert.deepEqual(visibleBounds({ x: 100, y: 50, width: 1000, height: 700 }, displays), { x: 100, y: 50, width: 1000, height: 700 });
	assert.deepEqual(visibleBounds({ x: 3000, y: 50, width: 1000, height: 700 }, displays), { width: 1000, height: 700 });
	assert.equal(visibleBounds(undefined, displays), undefined);
	assert.equal(visibleBounds({ x: "a" }, displays), undefined);
});

test("登录 shell 的环境：补上缺的，不覆盖已有的，不带 shell 自己的状态", { skip: !POSIX }, async () => {
	assert.deepEqual(parseEnv('hi\n__TNA_ENV__{"A":"1","SHLVL":"2","ELECTRON_RUN_AS_NODE":"1"}__TNA_ENV__bye'), { A: "1" });
	assert.deepEqual(parseEnv("什么都没有"), {});
	assert.deepEqual(mergeEnv({ PATH: ["/usr/bin", "/x"].join(delimiter), A: "old" }, { PATH: ["/nvm", "/usr/bin"].join(delimiter), A: "new", B: "2" }), { PATH: ["/nvm", "/usr/bin", "/x"].join(delimiter), A: "old", B: "2" });
	writeFileSync(join(dir, ".bash_profile"), 'echo 欢迎; export PATH="/from/profile:$PATH" FROM_PROFILE="有 空格"\n');
	const env = await loginEnv({ execPath: process.execPath, base: { HOME: dir, SHELL: "/bin/bash", PATH: "/usr/bin:/bin" } });
	assert.equal(env.FROM_PROFILE, "有 空格");
	assert.equal(env.PATH.split(":")[0], "/from/profile");
	assert.ok(env.PATH.includes(`${dir}/.local/bin`));
	// shell 坏了也能启动
	assert.ok((await loginEnv({ execPath: process.execPath, base: { HOME: dir, SHELL: "/nonexistent", PATH: "/usr/bin" } })).PATH.startsWith("/usr/bin"));
});

test("装 tna 命令：能跑，路径里有引号也行，不覆盖别人装的", { skip: !POSIX }, async () => {
	const { execFileSync } = await import("node:child_process");
	const cli = join(dir, "it's.js");
	writeFileSync(cli, "console.log(process.env.ELECTRON_RUN_AS_NODE, ...process.argv.slice(2))");
	const { file, onPath } = installCli({ home: dir, execPath: process.execPath, cli, path: `/usr/bin:${dir}/.local/bin` });
	assert.equal(onPath, true);
	assert.ok(statSync(file).mode & 0o100);
	assert.equal(execFileSync(file, ["a b", "$c"], { encoding: "utf8" }).trim(), "1 a b $c");
	installCli({ home: dir, execPath: process.execPath, cli });
	writeFileSync(file, "#!/bin/sh\n# mine\n");
	assert.throws(() => installCli({ home: dir, execPath: process.execPath, cli }));
	assert.match(readFileSync(file, "utf8"), /mine/);
	assert.ok(existsSync(file));
});

test("存模型密钥：走标准输入，不进命令行；没存成把原因带回来", async () => {
	const cli = join(dir, "key.mjs");
	writeFileSync(cli, `import { text } from "node:stream/consumers";
const key = (await text(process.stdin)).trim();
if (process.argv.join(" ").includes(key) || process.argv.slice(2).join(" ") !== "key openrouter --token -") process.exit(3);
if (key !== "sk-good-key") { console.error("Not saved: 401"); process.exit(1); }`);
	const local = new LocalServer({ runner: nativeRunner(process.execPath, cli), env: process.env, version: "1.0.0" });
	await local.key("openrouter", "sk-good-key");
	await assert.rejects(local.key("openrouter", "sk-wrong-key"), (err) => /401/.test(err.detail));
});

test("WSL：说清缺什么；路径换成 Linux 的；参数不拼进脚本", async () => {
	setLocale("en");
	const calls = [];
	const fake = (version) => async (_command, args) => {
		calls.push(args);
		if (args.includes("wslpath")) return { code: 0, stdout: "/mnt/c/Program Files/TNA/cli.js\n", stderr: "" };
		return version === undefined ? { code: 1, stdout: "", stderr: "" } : { code: 0, stdout: `Welcome\n${version}\n`, stderr: "" };
	};
	await assert.rejects(wslRunner("C:\\cli.js", fake(undefined)).check(), /WSL is required/);
	await assert.rejects(wslRunner("C:\\cli.js", fake("v20.1.0")).check(), (err) => /22\.19/.test(err.message) && /v20\.1\.0/.test(err.detail));
	await assert.rejects(wslRunner("C:\\cli.js", fake("")).check(), (err) => /none/.test(err.detail));
	const runner = wslRunner("C:\\Program Files\\TNA\\cli.js", fake("v24.0.0"));
	await runner.check();
	assert.deepEqual(runner.args.slice(0, 3), ["--exec", "bash", "-lic"]);
	assert.equal(runner.args.at(-1), "/mnt/c/Program Files/TNA/cli.js");
	assert.ok(!runner.args[3].includes("Program Files"));
	assert.equal(await runner.path("\\\\wsl$\\Ubuntu\\home\\me\\shop"), "/home/me/shop");
	assert.equal(await runner.path("\\\\wsl.localhost\\Ubuntu"), "/");
	assert.equal(decode(Buffer.from("需要安装", "utf16le")), "需要安装");
	assert.equal(decode(Buffer.from("正常")), "正常");
});

test("版本比较：只认正式版", () => {
	assert.equal(newer("1.0.1", "1.0.0"), true);
	assert.equal(newer("1.10.0", "1.9.9"), true);
	assert.equal(newer("1.0.0", "1.0.0"), false);
	assert.equal(newer("1.0.0-beta.1", "0.9.0"), false);
	assert.equal(newer("1.0.0", "1.0.0-rc.1"), true);
	assert.equal(newer("0.9.0", "1.0.0-rc.1"), false);
	assert.equal(newer("1.0.0-rc.2", "1.0.0-rc.1"), false);
	assert.equal(newer("", "1.0.0"), false);
});

test("外壳的文案都有英文，代码里用到的都在表里", () => {
	const source = ["main.js", "local.js", "cli-shim.js", "ui/welcome.js"].map((f) => readFileSync(join(import.meta.dirname, "../src", f), "utf8")).join("\n");
	const used = [...source.matchAll(/\bt\("([^"]+)"/g), ...source.matchAll(/action\("\w+", "([^"]+)"/g)].map((m) => m[1]);
	assert.ok(used.length > 60);
	for (const key of used) assert.ok(keys.includes(key), key);
	for (const key of keys) assert.ok(source.includes(`"${key}"`), `没用到：${key}`);
	setLocale("en-US");
	assert.equal(t("{0} 件事等你", 3), "3 waiting for you");
	setLocale("zh-Hans-CN");
	assert.equal(t("{0} 件事等你", 3), "3 件事等你");
});
