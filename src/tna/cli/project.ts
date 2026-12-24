/** 看一眼仓库，猜出项目名、检查命令与准备命令。只猜有把握的；猜错了改配置文件即可。 */
import { execFileSync } from "node:child_process";
import { existsSync, readdirSync, readFileSync } from "node:fs";
import { basename, dirname, join, relative, resolve } from "node:path";
import { ts } from "../../../web/tna/i18n.js";
import type { PolicyEngine } from "../../policy/engine.ts";

export interface DetectedCheck { id: string; label: string; command: string }
export interface DetectedProject { source: string; name: string; checks: DetectedCheck[]; setup?: string }

export function gitRoot(dir: string): string | undefined {
	try {
		return execFileSync("git", ["-C", dir, "rev-parse", "--show-toplevel"], { encoding: "utf8", stdio: ["ignore", "pipe", "ignore"] }).trim();
	} catch {
		return undefined;
	}
}

export function hasCommits(dir: string): boolean {
	try {
		execFileSync("git", ["-C", dir, "rev-parse", "--verify", "-q", "HEAD"], { stdio: "ignore" });
		return true;
	} catch {
		return false;
	}
}

const LOCKS = [["pnpm-lock.yaml", "pnpm", "pnpm install --frozen-lockfile"], ["yarn.lock", "yarn", "yarn install --immutable"], ["bun.lock", "bun", "bun install --frozen-lockfile"], ["bun.lockb", "bun", "bun install --frozen-lockfile"], ["package-lock.json", "npm", "npm ci"]] as const;
/** npm init 生成的占位脚本不是测试 */
const PLACEHOLDER = /no test specified/;
/** 盯着文件不退出的脚本跑不完；vitest 不带 run 没关系，CI=1 时它只跑一遍 */
const WATCH = /(?:^|\s)--watch(?:All)?(?:=true)?(?=\s|$)|\bvitest\s+(?:watch|dev)\b/;
const RUNNERS = { vitest: "vitest run", jest: "jest", mocha: "mocha", ava: "ava" } as const;
const EXEC = { npm: "npx --no-install", pnpm: "pnpm exec", yarn: "yarn", bun: "bun run" } as const;
const JS_TEST = /[._](?:test|spec)\.[cm]?[jt]sx?$/;
const PY_TEST = /^(?:test_.*|.*_test)\.py$/;

const read = (path: string): string => {
	try {
		return readFileSync(path, "utf8");
	} catch {
		return "";
	}
};
const list = (dir: string): { name: string; folder: boolean }[] => {
	try {
		return readdirSync(dir, { withFileTypes: true }).map((e) => ({ name: e.name, folder: e.isDirectory() }));
	} catch {
		return [];
	}
};
/** 根目录本身，以及几个放测试的目录往下两层 */
function testFiles(dir: string, name: RegExp, homes: string[]): string[] {
	const under = (sub: string, depth: number): string[] => list(join(dir, sub)).flatMap((e) => {
		const path = sub ? `${sub}/${e.name}` : e.name;
		if (!e.folder) return name.test(e.name) ? [path] : [];
		return depth > 0 && e.name !== "node_modules" ? under(path, depth - 1) : [];
	});
	return [...under("", 0), ...homes.flatMap((home) => under(home, 1))];
}
/** 从这个目录往上直到仓库根：锁文件和虚拟环境常放在根上。不在仓库里就只看自己 */
function upward(dir: string): string[] {
	const out: string[] = [];
	for (let at = resolve(dir); ; at = dirname(at)) {
		out.push(at);
		if (existsSync(join(at, ".git"))) return out;
		if (dirname(at) === at) return [out[0]!];
	}
}

interface Package { scripts?: Record<string, unknown>; dependencies?: Record<string, unknown>; devDependencies?: Record<string, unknown> }

function nodeProject(dir: string): Pick<DetectedProject, "checks" | "setup"> & { inferred?: string } {
	let pkg: Package;
	try {
		pkg = JSON.parse(readFileSync(join(dir, "package.json"), "utf8"));
	} catch {
		return { checks: [] };
	}
	const lockIn = (at: string) => LOCKS.find(([file]) => existsSync(join(at, file)));
	const [, manager, install] = upward(dir).map(lockIn).find(Boolean) ?? [undefined, "npm", "npm install"];
	const script = (name: string): boolean => typeof pkg.scripts?.[name] === "string" && !PLACEHOLDER.test(pkg.scripts[name] as string);
	const runs = (name: string): boolean => script(name) && !WATCH.test(pkg.scripts![name] as string);
	const checks: DetectedCheck[] = [];
	// `bun test` 是 bun 自带的测试器，不是 scripts.test
	if (runs("test")) checks.push({ id: "test", label: "测试", command: manager === "bun" ? "bun run test" : `${manager} test` });
	const types = ["typecheck", "type-check", "tsc"].find(script);
	if (types) checks.push({ id: "typecheck", label: "类型检查", command: `${manager} run ${types}` });
	if (script("lint")) checks.push({ id: "lint", label: "代码规范检查", command: `${manager} run lint` });
	const deps = { ...pkg.dependencies, ...pkg.devDependencies };
	const other = ["test:ci", "test:unit", "unit"].sort((a, b) => (script("test") ? 0 : Number(b === "test:unit") - Number(a === "test:unit"))).find(runs);
	const runner = (Object.keys(RUNNERS) as (keyof typeof RUNNERS)[]).find((name) => name in deps);
	const inferred = other ? `${manager} run ${other}`
		: runner ? `${EXEC[manager]} ${RUNNERS[runner]}`
		: manager === "bun" && !script("test") && testFiles(dir, JS_TEST, ["test", "tests", "src", "__tests__"]).length ? "bun test"
		: undefined;
	return { checks, ...(inferred ? { inferred } : {}), ...(Object.keys(deps).length > 0 ? { setup: install } : {}) };
}

const PY_MANIFESTS = /^(?:pyproject\.toml|setup\.py|setup\.cfg|tox\.ini|pytest\.ini|requirements.*\.txt)$/;

/** 只问本机的解释器装没装 pytest，在仓库之外问，仓库里的代码一行都不跑 */
function hasPytest(): boolean {
	try {
		execFileSync("python3", ["-c", "import importlib.util, sys; sys.exit(0 if importlib.util.find_spec('pytest') else 1)"], { cwd: "/", stdio: "ignore", timeout: 10_000 });
		return true;
	} catch {
		return false;
	}
}

/** declared：仓库自己写明了用 pytest；command：从测试文件推出来的也算 */
function pythonProject(dir: string): { declared: boolean; command?: string } {
	const names = list(dir).filter((e) => !e.folder).map((e) => e.name);
	const chain = upward(dir);
	// 子目录里只有几个测试文件不算一个项目：在那儿跑，导入多半是坏的
	if (chain.length > 1 && !names.some((n) => PY_MANIFESTS.test(n))) return { declared: false };
	const configured = ["pytest.ini", "conftest.py", "tests/conftest.py"].some((f) => existsSync(join(dir, f))) || /\[tool\.pytest/.test(read(join(dir, "pyproject.toml")));
	const mentioned = configured || names.some((n) => PY_MANIFESTS.test(n) && /\bpytest\b/.test(read(join(dir, n))));
	const files = testFiles(dir, PY_TEST, ["tests", "test"]);
	if (!mentioned && !files.length) return { declared: false };

	const locked = (file: string) => chain.some((at) => existsSync(join(at, file)));
	const tool = locked("uv.lock") ? "uv" : locked("poetry.lock") ? "poetry" : undefined;
	const venv = tool ? undefined : chain.flatMap((at) => [".venv", "venv"].map((v) => join(at, v))).find((v) => existsSync(join(v, "bin/python")));
	const found = venv && join(relative(resolve(dir), venv), "bin/python");
	const python = tool ? `${tool} run python` : found ? (/^[\w./-]+$/.test(found) ? found : `'${found}'`) : "python3";
	const pytest = tool ? `${tool} run pytest` : `${python} -m pytest`;

	const unittestOnly = !mentioned && files.every((f) => {
		const text = read(join(dir, f));
		return /\bunittest\b/.test(text) && !/^(?:async )?def test_/m.test(text);
	});
	const installed = () => (venv ? list(join(venv, "lib")).some((e) => existsSync(join(venv, "lib", e.name, "site-packages/pytest"))) : !tool && hasPytest());
	if (!unittestOnly || installed()) return { declared: configured, command: pytest };

	// discover 找不到测试时（3.12 以前）也算通过，只在确实找得到时才给出它
	const pattern = files.some((f) => /(?:^|\/)test[^/]*\.py$/.test(f)) ? "test" : "suffix";
	const wanted = files.filter((f) => (pattern === "test" ? /(?:^|\/)test[^/]*\.py$/ : /_test\.py$/).test(f));
	const packaged = (f: string) => f.split("/").slice(0, -1).every((_, i, parts) => existsSync(join(dir, ...parts.slice(0, i + 1), "__init__.py")));
	const start = wanted.some(packaged) ? "" : ["tests", "test"].find((home) => wanted.some((f) => f.startsWith(`${home}/`) && !f.slice(home.length + 1).includes("/")));
	if (start === undefined) return { declared: false };
	return { declared: false, command: `${python} -m unittest discover${start ? ` -s ${start}` : ""}${pattern === "suffix" ? " -p '*_test.py'" : ""}` };
}

/** 各语言约定俗成的命令；只在认得出确实有测试时给 */
function otherProjects(dir: string): string[] {
	const has = (file: string) => existsSync(join(dir, file));
	const out: string[] = [];
	const deno = ["deno.json", "deno.jsonc"].find(has);
	if (deno) out.push(/"tasks"\s*:\s*\{[^}]*"test"\s*:/.test(read(join(dir, deno))) ? "deno task test" : "deno test");
	if (has("spec") && /\brspec\b/.test(read(join(dir, "Gemfile")))) out.push("bundle exec rspec");
	if (has("vendor/bin/phpunit") || /"phpunit\/phpunit"/.test(read(join(dir, "composer.json")))) {
		// 没有配置文件又不给目录，phpunit 只打印帮助，看着像通过
		if (has("phpunit.xml") || has("phpunit.xml.dist")) out.push("vendor/bin/phpunit");
		else if (has("tests")) out.push("vendor/bin/phpunit tests");
	}
	const dotnet = list(dir).filter((e) => !e.folder && /\.(?:sln|slnx|csproj|fsproj)$/.test(e.name)).map((e) => e.name);
	// 不止一个时 dotnet test 不知道跑哪个；没有测试项目时它什么都不跑也算通过
	if (dotnet.length === 1) {
		const projects = /\.slnx?$/.test(dotnet[0]!) ? [...read(join(dir, dotnet[0]!)).matchAll(/"([^"\r\n]+\.(?:cs|fs)proj)"/g)].map((m) => m[1]!.replaceAll("\\", "/")) : dotnet;
		if ([...projects, "Directory.Build.props"].some((p) => /Microsoft\.NET\.Test\.Sdk|MSTest\.Sdk/.test(read(join(dir, p))))) out.push("dotnet test");
	}
	if (has("gradlew") && ["build.gradle", "build.gradle.kts", "settings.gradle", "settings.gradle.kts"].some(has)) out.push("./gradlew test");
	if (has("pom.xml")) out.push(has("mvnw") ? "./mvnw -q test" : "mvn -q test");
	if (has("mix.exs") && has("test")) out.push("mix test");
	return out;
}

export interface DetectedPreview { command: string; url: string; paths: string[] }

/** 端口与地址要能指给它，才能在任务的工作区里另起一份；认不出参数写法的开发服务器就不猜 */
const SERVERS: [RegExp, string][] = [[/^next\b/, "-p {port} -H {host}"], [/^(?:vite|astro dev|nuxt dev|nuxi dev)(?=\s|$)/, "--port {port} --host {host}"]];

/** 只给出建议；要不要写进配置由人决定，这里什么都不运行 */
export function detectPreview(source: string, allowed: (command: string) => boolean): DetectedPreview | undefined {
	const propose = (command: string): DetectedPreview | undefined => (allowed(command) ? { command, url: "http://127.0.0.1:{port}", paths: ["/"] } : undefined);
	let pkg: Package | undefined;
	try {
		pkg = JSON.parse(read(join(source, "package.json"))) as Package;
	} catch { /* 没有 package.json 就看静态页面 */ }
	if (!pkg) return existsSync(join(source, "index.html")) ? propose("python3 -m http.server {port} --bind {host}") : undefined;
	const [, manager] = upward(source).map((at) => LOCKS.find(([file]) => existsSync(join(at, file)))).find(Boolean) ?? [undefined, "npm"];
	for (const name of ["dev", "start"]) {
		const script = pkg.scripts?.[name];
		if (typeof script !== "string") continue;
		// create-react-app 认环境变量里的 PORT 和 HOST
		if (/^react-scripts start\b/.test(script)) return propose(`${manager} run ${name}`);
		const flags = SERVERS.find(([re]) => re.test(script))?.[1];
		// 只有 npm 需要 `--` 才把参数传给脚本
		if (flags) return propose(`${manager} run ${name} ${manager === "npm" ? "-- " : ""}${flags}`);
	}
	return undefined;
}

export function detectProject(source: string, policy: PolicyEngine): DetectedProject {
	const has = (file: string) => existsSync(join(source, file));
	const name = basename(source);
	// 策略不放行的命令运行时也不会执行，写进配置只会启动失败
	const allowed = (command: string) => policy.evaluate({ tool: "bash", command }, { repo: name, team: "local" }).decision === "allow";
	const node = nodeProject(source);
	const python = pythonProject(source);
	const checks = node.checks.filter((c) => allowed(c.command));
	// 按把握从大到小：仓库写明的在前，推出来的在后
	const tests = [
		has("go.mod") && "go test ./...",
		has("Cargo.toml") && "cargo test",
		python.declared && python.command,
		has("Makefile") && /^test\s*:/m.test(read(join(source, "Makefile"))) && "make test",
		["justfile", "Justfile", ".justfile"].some((f) => /^@?test(?:\s+(?:\*\w+|\w+=\S+))*\s*:(?!=)/m.test(read(join(source, f)))) && "just test",
		node.inferred,
		...otherProjects(source),
		python.command,
	];
	// 写明的那条被策略拦下时，不换一条猜的顶上
	const test = tests.find((c): c is string => typeof c === "string" && c !== "");
	if (test && !node.checks.some((c) => c.id === "test") && allowed(test)) checks.push({ id: "test", label: "测试", command: test });
	return { source, name, ...(node.setup ? { setup: node.setup } : {}), checks };
}

/**
 * 根上没有测试命令的单仓多项目：从每个改动的文件往上找最近的、认得出测试命令的目录。
 * changedFiles 是相对 root 的路径；返回的 dir 也是（根是 "."），命令要在那个目录里跑。最多 3 个。
 */
export function nearestProjects(root: string, changedFiles: readonly string[], policy: PolicyEngine): { dir: string; command: string }[] {
	const top = resolve(root);
	const seen = new Map<string, string | undefined>();
	const commandIn = (dir: string): string | undefined => {
		if (!seen.has(dir)) seen.set(dir, detectProject(dir, policy).checks.find((c) => c.id === "test")?.command);
		return seen.get(dir);
	};
	const whole = commandIn(top);
	if (whole) return [{ dir: ".", command: whole }];
	const out = new Map<string, string>();
	for (const file of changedFiles) {
		for (let dir = dirname(resolve(top, file)); dir.startsWith(`${top}/`); dir = dirname(dir)) {
			const command = commandIn(dir);
			if (!command) continue;
			out.set(relative(top, dir), command);
			break;
		}
		if (out.size === 3) break;
	}
	return [...out].map(([dir, command]) => ({ dir, command }));
}

/** 认不出测试命令时，告诉人看过哪些地方 */
export const lookedFor = (): string => ts("看过这些地方：package.json 里的 test、test:ci、test:unit、unit 脚本和 vitest、jest、mocha、ava 依赖；deno.json；go.mod；Cargo.toml；pytest 配置和 test_*.py；Makefile 和 justfile 里的 test；Gemfile 里的 rspec；phpunit；.NET 测试项目；gradlew；pom.xml；mix.exs");
