/** 看一眼仓库，猜出项目名、检查命令与准备命令。只猜有把握的；猜错了改配置文件即可。 */
import { execFileSync } from "node:child_process";
import { existsSync, readFileSync } from "node:fs";
import { basename, join } from "node:path";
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

function nodeProject(dir: string): Pick<DetectedProject, "checks" | "setup"> {
	let pkg: { scripts?: Record<string, unknown>; dependencies?: object; devDependencies?: object };
	try {
		pkg = JSON.parse(readFileSync(join(dir, "package.json"), "utf8"));
	} catch {
		return { checks: [] };
	}
	const [, manager, install] = LOCKS.find(([file]) => existsSync(join(dir, file))) ?? [undefined, "npm", "npm install"];
	const script = (name: string): boolean => typeof pkg.scripts?.[name] === "string" && !PLACEHOLDER.test(pkg.scripts[name] as string);
	const checks: DetectedCheck[] = [];
	if (script("test")) checks.push({ id: "test", label: "测试", command: `${manager} test` });
	const types = ["typecheck", "type-check", "tsc"].find(script);
	if (types) checks.push({ id: "typecheck", label: "类型检查", command: `${manager} run ${types}` });
	if (script("lint")) checks.push({ id: "lint", label: "代码规范检查", command: `${manager} run lint` });
	const needsInstall = Object.keys({ ...pkg.dependencies, ...pkg.devDependencies }).length > 0;
	return { checks, ...(needsInstall ? { setup: install } : {}) };
}

export function detectProject(source: string, policy: PolicyEngine): DetectedProject {
	const has = (file: string) => existsSync(join(source, file));
	const found = nodeProject(source);
	const checks = [...found.checks];
	const add = (id: string, label: string, command: string) => { if (!checks.some((c) => c.id === id)) checks.push({ id, label, command }); };
	if (has("go.mod")) add("test", "测试", "go test ./...");
	if (has("Cargo.toml")) add("test", "测试", "cargo test");
	if (["pytest.ini", "conftest.py", "tests/conftest.py"].some(has) || (has("pyproject.toml") && /\[tool\.pytest/.test(readFileSync(join(source, "pyproject.toml"), "utf8")))) add("test", "测试", has("uv.lock") ? "uv run pytest" : "python3 -m pytest");
	if (has("Makefile") && /^test\s*:/m.test(readFileSync(join(source, "Makefile"), "utf8"))) add("test", "测试", "make test");
	const name = basename(source);
	return {
		source, name, ...(found.setup ? { setup: found.setup } : {}),
		// 策略不放行的命令运行时也不会执行，写进配置只会启动失败
		checks: checks.filter((c) => policy.evaluate({ tool: "bash", command: c.command }, { repo: name, team: "local" }).decision === "allow"),
	};
}
