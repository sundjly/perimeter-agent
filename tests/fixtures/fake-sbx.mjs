#!/usr/bin/env node
/**
 * 假 sbx：按 docker/docs 里的命令行说明实现 TNA 用到的那几条，参数写错就报错退出。
 * 「沙箱」只是个目录：命令仍在本机执行，但环境只有 --env-file 给的那些，好检查有没有带漏带多。
 */
import { spawn } from "node:child_process";
import { appendFileSync, existsSync, mkdirSync, readdirSync, readFileSync, renameSync, rmSync, statSync, writeFileSync } from "node:fs";
import { basename, dirname, join } from "node:path";
import { parseArgs } from "node:util";

// 真的 sbx 也拿不到测试用的环境变量：状态目录从自己的位置推
const root = join(dirname(process.argv[1]), "sbx-state");
mkdirSync(root, { recursive: true });
const argv = process.argv.slice(2);
appendFileSync(join(root, "calls.log"), `${JSON.stringify({ argv, env: Object.keys(process.env) })}\n`);
const die = (message, code = 1) => { process.stderr.write(`ERROR: ${message}\n`); process.exit(code); };
if (argv.shift() !== "--no-input") die("tests expect --no-input first");
const file = (name) => join(root, `${name}.json`);
const load = (name) => (existsSync(file(name)) ? JSON.parse(readFileSync(file(name), "utf8")) : die(`sandbox "${name}" not found`, 125));
/** 别的进程随时在读：换名过去，不让它看到写了一半的 */
const store = (name, box) => {
	const half = `${file(name)}.${process.pid}`;
	writeFileSync(half, JSON.stringify(box));
	renameSync(half, file(name));
};
const [command, ...rest] = argv;
const flags = (args, options) => parseArgs({ args, options, allowPositionals: true, strict: true });

if (command === "version") console.log("sbx version v0.57.0 (fake)");
else if (command === "ls") {
	flags(rest, { quiet: { type: "boolean" } });
	for (const name of readdirSync(root).filter((f) => f.endsWith(".json"))) console.log(basename(name, ".json"));
} else if (command === "create") {
	const { values, positionals: [kit, ...mounts] } = flags(rest, { name: { type: "string" }, "no-progress": { type: "boolean" }, skills: { type: "string" }, "static-mcp": { type: "string" } });
	if (!/^[A-Za-z0-9](?:[A-Za-z0-9.-]{0,61}[A-Za-z0-9])$/.test(values.name ?? "")) die("invalid name");
	if (existsSync(file(values.name))) die("sandbox already exists");
	for (const m of mounts) if (!statSync(m.replace(/:ro$/, "")).isDirectory()) die(`no such workspace: ${m}`);
	store(values.name, { kit, mounts, allow: [], ports: [], running: [], execs: [] });
} else if (command === "exec") {
	// 选项到沙箱名为止，后面原样交给命令
	const options = { interactive: false };
	let i = 0;
	for (; rest[i]?.startsWith("-"); i++) {
		if (rest[i] === "--interactive") options.interactive = true;
		else if (rest[i] === "--workdir") options.cwd = rest[++i];
		else if (rest[i] === "--env-file") options.env = rest[++i];
		else die(`unknown flag: ${rest[i]}`);
	}
	const [name, program, ...args] = rest.slice(i);
	const box = load(name);
	const roots = box.mounts.map((m) => m.replace(/:ro$/, ""));
	if (!roots.some((r) => options.cwd === r || options.cwd.startsWith(`${r}/`))) die(`workdir not mounted: ${options.cwd}`);
	const given = Object.fromEntries(readFileSync(options.env, "utf8").split("\n").filter(Boolean).map((l) => [l.slice(0, l.indexOf("=")), l.slice(l.indexOf("=") + 1)]));
	// 独立进程组：宿主这头被杀时它还活着，只有 stop 才停得掉
	const child = spawn(program, args, { cwd: options.cwd, detached: true, stdio: [options.interactive ? "inherit" : "ignore", "inherit", "inherit"], env: { PATH: process.env.PATH, HOME: root, IS_SANDBOX: "1", SANDBOX_NAME: name, ...given, NODE_OPTIONS: `--require=${join(import.meta.dirname, "fake-sbx-network.cjs")}`, FAKE_SBX_ALLOW: box.allow.join(",") } });
	child.on("error", () => die(`executable not found: ${program}`, 127));
	store(name, { ...box, running: [...box.running, child.pid], execs: [...box.execs, { program, args, env: given }] });
	child.on("exit", (code) => process.exit(code ?? 137));
} else if (command === "policy" && rest[1] === "network" && (rest[0] === "allow" || rest[0] === "rm")) {
	const { values, positionals } = flags(rest.slice(2), { sandbox: { type: "string" }, resource: { type: "string" }, force: { type: "boolean" } });
	const box = load(values.sandbox);
	if (rest[0] === "allow") box.allow.push(...positionals[0].split(","));
	else if (!values.force) die("confirmation required");
	else box.allow = box.allow.filter((r) => r !== values.resource);
	store(values.sandbox, box);
} else if (command === "port" && rest[0] === "publish") {
	const box = load(rest[1]);
	store(rest[1], { ...box, ports: [...box.ports, ...rest.slice(2)] });
} else if (command === "stop" || command === "rm") {
	const { values, positionals } = flags(rest, { force: { type: "boolean" } });
	if (command === "rm" && !values.force) die("confirmation required");
	for (const name of positionals) {
		const box = load(name);
		for (const pid of box.running) try { process.kill(-pid, "SIGKILL"); } catch { /* 已经退了 */ }
		if (command === "rm") rmSync(file(name));
		else store(name, { ...box, running: [] });
	}
} else die(`unknown command: ${argv.join(" ")}`);
