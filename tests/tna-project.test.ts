/** 认测试命令：每一行是一个真实目录该得到什么。 */
import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { mkdirSync, mkdtempSync, readFileSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { after, describe, test } from "node:test";
import { fileURLToPath } from "node:url";
import { PolicyEngine } from "../src/policy/engine.ts";
import { detectProject, lookedFor, nearestProjects } from "../src/tna/cli/project.ts";

const ROOT = fileURLToPath(new URL("..", import.meta.url));
const policy = PolicyEngine.fromYaml(readFileSync(join(ROOT, "config/policy.yaml"), "utf8"));
const base = mkdtempSync(join(tmpdir(), "tna-project-"));
after(() => rmSync(base, { recursive: true, force: true }));

let n = 0;
function repo(files: Record<string, string>): string {
	const dir = join(base, `r${++n}`);
	mkdirSync(dir);
	for (const [path, text] of Object.entries(files)) {
		mkdirSync(dirname(join(dir, path)), { recursive: true });
		writeFileSync(join(dir, path), text);
	}
	execFileSync("git", ["init", "-q", dir]);
	return dir;
}
const pkg = (scripts: object, devDependencies: object = {}) => JSON.stringify({ scripts, devDependencies });
const bare = "def test_a():\n\tassert True\n";
const unit = "import unittest\n\nclass T(unittest.TestCase):\n\tdef test_a(self):\n\t\tpass\n";
const pytestHere = (() => { try { execFileSync("python3", ["-c", "import pytest"], { cwd: "/", stdio: "ignore" }); return true; } catch { return false; } })();
const plainUnit = (command: string) => (pytestHere ? "python3 -m pytest" : command);

const CASES: [string, Record<string, string>, string | undefined][] = [
	["只有 tests/ 下的测试文件", { "tests/test_a.py": bare }, "python3 -m pytest"],
	["根上的 *_test.py", { "a_test.py": bare }, "python3 -m pytest"],
	["往下两层", { "tests/unit/test_a.py": bare }, "python3 -m pytest"],
	["只在依赖清单里提到", { "requirements-dev.txt": "pytest>=8\n" }, "python3 -m pytest"],
	["tox.ini 里提到", { "tox.ini": "[testenv]\ncommands = pytest\n" }, "python3 -m pytest"],
	["uv", { "uv.lock": "", "tests/test_a.py": bare }, "uv run pytest"],
	["poetry", { "poetry.lock": "", "tests/test_a.py": bare }, "poetry run pytest"],
	[".venv 里的解释器", { ".venv/bin/python": "", "tests/test_a.py": bare }, ".venv/bin/python -m pytest"],
	["venv 里的解释器", { "venv/bin/python": "", "tests/test_a.py": bare }, "venv/bin/python -m pytest"],
	["unittest 写法，pytest 装在虚拟环境里", { ".venv/bin/python": "", ".venv/lib/python3.12/site-packages/pytest/__init__.py": "", "test_a.py": unit }, ".venv/bin/python -m pytest"],
	["unittest 写法，虚拟环境里没有 pytest", { ".venv/bin/python": "", "test_a.py": unit }, ".venv/bin/python -m unittest discover"],
	["tests/ 不是包", { ".venv/bin/python": "", "tests/test_a.py": unit }, ".venv/bin/python -m unittest discover -s tests"],
	["uv 项目没提 pytest", { "uv.lock": "", "tests/__init__.py": "", "tests/test_a.py": unit }, "uv run python -m unittest discover"],
	["只有 _test.py 后缀", { "poetry.lock": "", "a_test.py": unit }, "poetry run python -m unittest discover -p '*_test.py'"],
	["unittest 写法，按本机有没有 pytest", { "test_a.py": unit }, plainUnit("python3 -m unittest discover")],
	["没有测试的 Python 项目", { "pyproject.toml": "[project]\nname = 'x'\n", "a.py": "x = 1\n" }, undefined],
	["test:unit 胜过依赖", { "package.json": pkg({ "test:unit": "vitest run" }, { vitest: "1" }) }, "npm run test:unit"],
	["test:ci", { "package.json": pkg({ "test:ci": "jest" }) }, "npm run test:ci"],
	["unit", { "package.json": pkg({ unit: "mocha" }) }, "npm run unit"],
	["vitest 依赖", { "package.json": pkg({}, { vitest: "1" }) }, "npx --no-install vitest run"],
	["pnpm 的 jest", { "package.json": pkg({}, { jest: "1" }), "pnpm-lock.yaml": "" }, "pnpm exec jest"],
	["yarn 的 mocha", { "package.json": pkg({}, { mocha: "1" }), "yarn.lock": "" }, "yarn mocha"],
	["ava", { "package.json": pkg({}, { ava: "1" }) }, "npx --no-install ava"],
	["盯文件的 test 让位给 test:ci", { "package.json": pkg({ test: "jest --watch", "test:ci": "jest --ci" }) }, "npm run test:ci"],
	["盯文件且没有别的脚本，直接用运行器", { "package.json": pkg({ test: "jest --watchAll" }, { jest: "1" }) }, "npx --no-install jest"],
	["盯文件又认不出运行器", { "package.json": pkg({ test: "tsc --watch" }) }, undefined],
	["关掉盯文件不算盯", { "package.json": pkg({ test: "jest --watchAll=false" }) }, "npm test"],
	["vitest 不带 run 照用", { "package.json": pkg({ test: "vitest" }) }, "npm test"],
	["bun 的脚本不能写成 bun test", { "package.json": pkg({ test: "vitest" }), "bun.lock": "" }, "bun run test"],
	["bun 自带测试器", { "package.json": pkg({}), "bun.lockb": "", "src/a.test.ts": "" }, "bun test"],
	["bun 但没有测试文件", { "package.json": pkg({}), "bun.lockb": "" }, undefined],
	["占位脚本", { "package.json": pkg({ test: 'echo "Error: no test specified" && exit 1' }) }, undefined],
	["deno", { "deno.json": "{}" }, "deno test"],
	["deno 的 task", { "deno.jsonc": '{ "tasks": { "test": "deno test -A" } }' }, "deno task test"],
	["rspec", { "spec/a_spec.rb": "", Gemfile: "gem 'rspec'\n" }, "bundle exec rspec"],
	["有 spec/ 但不是 rspec", { "spec/a.rb": "", Gemfile: "gem 'rake'\n" }, undefined],
	["phpunit 带配置", { "composer.json": '{"require-dev":{"phpunit/phpunit":"^11"}}', "phpunit.xml.dist": "<phpunit/>" }, "vendor/bin/phpunit"],
	["phpunit 没配置给目录", { "vendor/bin/phpunit": "", "tests/ATest.php": "" }, "vendor/bin/phpunit tests"],
	["dotnet sln", { "a.sln": 'Project("{x}") = "T", "T\\T.csproj", "{y}"\n', "T/T.csproj": '<PackageReference Include="Microsoft.NET.Test.Sdk" />' }, "dotnet test"],
	["dotnet 没有测试项目", { "a.csproj": "<Project/>" }, undefined],
	["gradle", { gradlew: "", "build.gradle.kts": "" }, "./gradlew test"],
	["maven", { "pom.xml": "<project/>" }, "mvn -q test"],
	["maven wrapper", { "pom.xml": "<project/>", mvnw: "" }, "./mvnw -q test"],
	["elixir", { "mix.exs": "", "test/a_test.exs": "" }, "mix test"],
	["just", { justfile: "build:\n\techo\n\ntest *args:\n\techo {{args}}\n" }, "just test"],
	["just 的 test 要参数就不用", { justfile: "test name:\n\techo {{name}}\n" }, undefined],
	["写明的 Makefile 胜过从文件推的", { Makefile: "test:\n\tpytest\n", "tests/test_a.py": bare }, "make test"],
	["go 胜过依赖里的 jest", { "go.mod": "module x", "package.json": pkg({}, { jest: "1" }) }, "go test ./..."],
	["什么都没有", { "README.md": "x" }, undefined],
];

const command = (dir: string, rules = policy) => detectProject(dir, rules).checks.find((c) => c.id === "test")?.command;

describe("认测试命令", () => {
	for (const [name, files, want] of CASES) test(name, () => assert.equal(command(repo(files)), want));

	test("子目录里散落的测试文件不当成一个项目", () => {
		const dir = repo({ "tests/test_a.py": bare, "tests/conftest.py": "" });
		assert.equal(command(join(dir, "tests")), undefined);
	});

	test("子项目认根上的锁文件和虚拟环境", () => {
		const dir = repo({ "pnpm-lock.yaml": "", ".venv/bin/python": "", "packages/a/package.json": pkg({ test: "node --test" }), "svc/pyproject.toml": "", "svc/tests/test_a.py": bare });
		assert.equal(command(join(dir, "packages/a")), "pnpm test");
		assert.equal(command(join(dir, "svc")), "../.venv/bin/python -m pytest");
	});

	test("系统里的解释器软链进虚拟环境也一样认", () => {
		const dir = repo({ "tests/test_a.py": bare });
		mkdirSync(join(dir, ".venv/bin"), { recursive: true });
		symlinkSync("/usr/bin/env", join(dir, ".venv/bin/python"));
		assert.equal(command(dir), ".venv/bin/python -m pytest");
	});

	test("策略拦下写明的命令时，不换一条猜的", () => {
		const strict = PolicyEngine.fromYaml('version: 1\nrules:\n  - name: no-make\n    tool: bash\n    deny_patterns: ["make *"]\n');
		assert.equal(command(repo({ Makefile: "test:\n\ttrue\n", "tests/test_a.py": bare }), strict), undefined);
	});

	test("仓库自带的策略放行所有认得出的命令", () => {
		for (const [name, , want] of CASES) if (want) assert.equal(policy.evaluate({ tool: "bash", command: want }, { repo: "x", team: "local" }).decision, "allow", name);
	});
});

describe("单仓多项目", () => {
	const mono = () => repo({
		"package.json": '{"private":true,"workspaces":["packages/*"]}',
		"packages/a/package.json": pkg({ test: "node --test" }), "packages/a/src/x.js": "",
		"packages/b/package.json": pkg({}, { vitest: "1" }),
		"packages/c/package.json": pkg({ test: "node --test" }), "packages/d/package.json": pkg({ test: "node --test" }),
		"docs/readme.md": "",
	});

	test("根上没有测试：改了 packages/a 就跑它的", () => {
		assert.deepEqual(nearestProjects(mono(), ["packages/a/src/x.js", "packages/a/package.json"], policy), [{ dir: "packages/a", command: "npm test" }]);
	});
	test("删掉的文件、认不出的目录、最多三个", () => {
		const dir = mono();
		assert.deepEqual(nearestProjects(dir, ["docs/readme.md", "README.md", "packages/b/gone/y.js"], policy), [{ dir: "packages/b", command: "npx --no-install vitest run" }]);
		assert.equal(nearestProjects(dir, ["a", "b", "c", "d"].map((p) => `packages/${p}/x.js`), policy).length, 3);
		assert.deepEqual(nearestProjects(dir, ["docs/readme.md", "../outside.js"], policy), []);
	});
	test("根上有测试命令时用根上的", () => {
		const dir = repo({ "package.json": pkg({ test: "node --test" }), "packages/a/package.json": pkg({ test: "jest" }) });
		assert.deepEqual(nearestProjects(dir, ["packages/a/x.js"], policy), [{ dir: ".", command: "npm test" }]);
	});
});

test("认不出时能说清看过哪些地方", () => {
	assert.match(lookedFor(), /package\.json.*mix\.exs/);
});

test("默认帮助一屏放得下，--all 给全部", () => {
	const help = (...args: string[]) => execFileSync(process.execPath, ["--disable-warning=ExperimentalWarning", join(ROOT, "src/tna/cli.ts"), ...args], { encoding: "utf8", env: { PATH: process.env.PATH, HOME: base, TNA_HOME: join(base, "home"), TNA_LANG: "en" } });
	for (const args of [["help"], ["--help"]]) {
		const short = help(...args);
		assert.ok(short.trim().split("\n").length <= 24 && short.split("\n").every((l) => l.length <= 80), short);
		assert.match(short, /tna check --history[\s\S]*tna guard[\s\S]*tna try[\s\S]*tna accept[\s\S]*tna help --all/);
		assert.doesNotMatch(short, /[\u4e00-\u9fff]/);
	}
	for (const args of [["help", "--all"], ["--help", "--all"]]) assert.match(help(...args), /tna verify-export/);
});
