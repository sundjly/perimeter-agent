/** 冷启动导入（PRD §5.3、M2）：扫仓库、上传文档、历史需求，反复跑不重复 */
import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { mkdirSync, mkdtempSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { test } from "node:test";
import { TnaError } from "../src/tna/db.ts";
import { commonCriteria, definedTerms, parseCsv, parseRequirements } from "../src/tna/memory/requirements-import.ts";
import { type RepoSnapshot, scanRepo, wantedPath } from "../src/tna/orchestrator/repo-scan.ts";
import type { MemoryEntry } from "../src/tna/types.ts";
import { as, type Harness, harness } from "./fixtures/tna-fakes.ts";

const olivia = as("olivia");
const code = (c: string) => (err: unknown) => err instanceof TnaError && err.code === c;

async function withApp(run: (h: Harness, repo: { snapshot: RepoSnapshot }) => Promise<void>) {
	const repo = { snapshot: { rev: "a".repeat(40), files: [] as RepoSnapshot["files"], skipped: [] as RepoSnapshot["skipped"] } };
	const h = harness({ readRepo: async () => repo.snapshot });
	try {
		await h.app.start();
		await run(h, repo);
	} finally {
		await h.close();
	}
}
const active = (h: Harness): MemoryEntry[] => h.app.memory.list(olivia, { namespace: "project:web", status: "active" });
const doc = (...rules: string[]) => `# 约定\n\n${rules.map((r) => `- ${r}`).join("\n")}\n`;

test("从真实仓库的 HEAD 取材：只要约定文档与工具配置，不跟符号链接，不读未提交的内容", async () => {
	const dir = mkdtempSync(join(tmpdir(), "tna-scan-"));
	const write = (path: string, text: string) => {
		mkdirSync(dirname(join(dir, path)), { recursive: true });
		writeFileSync(join(dir, path), text);
	};
	const git = (...args: string[]) => execFileSync("git", ["-c", "user.name=t", "-c", "user.email=t@example.com", "-c", "commit.gpgsign=false", ...args], { cwd: dir });
	try {
		git("init", "-q");
		write("README.md", "# 项目\n\n用 pnpm 安装依赖。\n");
		write("AGENTS.md", "提交前先跑类型检查。\n");
		write("docs/adr/0001-db.md", "我们选择 SQLite。\n");
		write("tsconfig.json", "{\"compilerOptions\":{\"strict\":true}}");
		write("src/index.ts", "export {};");
		write("node_modules/x/README.md", "别读我");
		symlinkSync("/etc/passwd", join(dir, "CONTRIBUTING.md"));
		git("add", "-A", "-f");
		git("commit", "-qm", "init");
		write("README.md", "没提交的改动");
		const out = await scanRepo(dir);
		assert.deepEqual(out.files.map((f) => f.path).sort(), ["AGENTS.md", "README.md", "docs/adr/0001-db.md", "tsconfig.json"]);
		assert.match(out.files.find((f) => f.path === "README.md")!.text, /pnpm/);
		assert.match(out.rev, /^[0-9a-f]{40}$/);
	} finally {
		rmSync(dir, { recursive: true, force: true });
	}
	await assert.rejects(scanRepo(join(tmpdir(), "没有这个目录")), code("unavailable"));
	assert.equal(wantedPath("vendor/a/README.md"), false);
	assert.equal(wantedPath(".github/CONTRIBUTING.md"), true);
});

test("扫描生成待确认的初稿：来源是文档，确认前不进任何任务的上下文", async () => {
	await withApp(async (h, repo) => {
		repo.snapshot.files = [{ path: "AGENTS.md", text: doc("提交前必须先运行类型检查", "数据库迁移只追加不修改") }, { path: "package.json", text: JSON.stringify({ packageManager: "pnpm@9.0.0", scripts: { test: "vitest run" } }) }];
		const [out] = await h.app.learning.importRepos(olivia, "web");
		assert.ok(out!.created >= 3, JSON.stringify(out));
		const { pending } = h.app.learning.imports(olivia, "web");
		assert.equal(pending.length, out!.created);
		assert.ok(pending.every((e) => e.source.kind === "document" && e.status === "proposed" && e.source.ref.startsWith("doc:site/")));
		assert.ok(pending.some((e) => e.content.includes("pnpm")), "工具配置也成了事实");
		assert.equal(active(h).length, 0);

		await assert.rejects(h.app.learning.importRepos(as("alice"), "web"), code("forbidden"));
		await assert.rejects(h.app.learning.importRepos(as("mallory"), "web"), code("not_found"));
		await assert.rejects(h.app.learning.importRepos(olivia, "web", ["vault"]), code("not_found"));
	});
});

test("批量确认、改写、弃用逐条生效；一条不成不影响别的", async () => {
	await withApp(async (h, repo) => {
		repo.snapshot.files = [{ path: "AGENTS.md", text: doc("提交前必须先运行类型检查", "数据库迁移只追加不修改", "所有接口都要写英文注释") }];
		await h.app.learning.importRepos(olivia, "web");
		const { pending } = h.app.learning.imports(olivia, "web");
		const id = (s: string) => pending.find((e) => e.content.includes(s))!.id;
		const out = h.app.learning.batch(olivia, [
			{ id: id("类型检查"), action: "confirm" },
			{ id: id("迁移"), action: "confirm", content: "数据库迁移只能追加，已发布的迁移文件不许改" },
			{ id: id("英文注释"), action: "reject" },
			{ id: "mem_没有", action: "confirm" },
		]);
		assert.equal(out.done.length, 3);
		assert.deepEqual(out.failed.map((f) => f.code), ["not_found"]);
		assert.deepEqual(active(h).map((e) => e.content).sort(), ["数据库迁移只能追加，已发布的迁移文件不许改", "约定：提交前必须先运行类型检查"].sort());
		assert.equal(h.app.learning.imports(olivia, "web").pending.length, 0);
		// 普通成员批量确认：逐条报没权限
		await h.app.learning.importRepos(olivia, "web");
		assert.equal(h.app.learning.imports(olivia, "web").pending.length, 0, "弃用过的不会再冒出来");
	});
});

test("文档改了：没变的不重复，改过的取代旧条目，删掉的交给负责人决定", async () => {
	await withApp(async (h, repo) => {
		const text = (a: string) => doc(a, "数据库迁移只追加不修改", "所有接口都要写英文注释");
		repo.snapshot.files = [{ path: "AGENTS.md", text: text("提交前必须先运行 npm test 与类型检查") }];
		await h.app.learning.importRepos(olivia, "web");
		h.app.learning.batch(olivia, h.app.learning.imports(olivia, "web").pending.map((e) => ({ id: e.id, action: "confirm" as const })));
		assert.equal(active(h).length, 3);

		const [same] = await h.app.learning.importRepos(olivia, "web");
		assert.deepEqual([same!.created, same!.skipped, same!.replacing], [0, 3, 0]);

		repo.snapshot = { rev: "b".repeat(40), skipped: [], files: [{ path: "AGENTS.md", text: doc("提交前必须先运行 pnpm test 与类型检查", "数据库迁移只追加不修改") }] };
		const [next] = await h.app.learning.importRepos(olivia, "web");
		assert.deepEqual([next!.created, next!.replacing, next!.vanishedIds.length], [1, 1, 1]);
		assert.equal(active(h).length, 3, "确认前旧条目照用");
		const { pending, vanished } = h.app.learning.imports(olivia, "web");
		assert.match(vanished[0]!.content, /英文注释/);
		h.app.learning.batch(olivia, [{ id: pending[0]!.id, action: "confirm" }, { id: vanished[0]!.id, action: "stale" }]);
		const left = active(h).map((e) => e.content);
		assert.equal(left.length, 2);
		assert.ok(left.some((c) => c.includes("pnpm test")) && !left.some((c) => c.includes("npm test 与") && !c.includes("pnpm")));
		assert.equal(h.app.learning.imports(olivia, "web").vanished.length, 0);
	});
});

test("上传文档与历史需求；同一份再传一遍不重复", async () => {
	await withApp(async (h) => {
		const upload = () => h.app.learning.importDocuments(olivia, "web", [{ path: "团队约定.md", text: doc("发布前必须在预发环境走一遍回归") }]);
		assert.equal(upload().created, 1);
		assert.equal(upload().created, 0);

		const csv = "标题,描述,验收标准\n导出订单,\"「冷单」是指下单后 30 天没有复购的订单\",\"导出文件能用 Excel 打开\n操作写入审计日志\"\n导出客户,,\"操作写入审计日志\n手机号脱敏显示\"\n";
		const send = () => h.app.learning.importRequirements(olivia, "web", { file: "需求.csv", format: "csv", text: csv });
		const out = send();
		assert.equal(out.read, 2);
		assert.equal(out.created, 2);
		const pending = h.app.learning.imports(olivia, "web").pending.map((e) => e.content);
		assert.ok(pending.some((c) => /常见验收标准：操作写入审计日志/.test(c)));
		assert.ok(pending.some((c) => /术语：冷单/.test(c)));
		assert.ok(!pending.some((c) => /Excel/.test(c)), "只出现一次的不算常见");
		assert.deepEqual([send().created, send().skipped], [0, 2]);
		assert.throws(() => h.app.learning.importRequirements(olivia, "web", { file: "x.json", format: "json", text: "{" }), code("invalid_input"));
		assert.throws(() => h.app.learning.importDocuments(as("alice"), "web", []), code("forbidden"));
	});
});

test("解析：带引号换行的 CSV、JSON 的几种写法、数值不同的标准不合并", () => {
	assert.deepEqual(parseCsv("a,b\n\"x, \"\"y\"\"\",\"1\n2\"\n"), [["a", "b"], ["x, \"y\"", "1\n2"]]);
	const items = parseRequirements("json", JSON.stringify([{ title: "A", description: "d", criteria: ["首页 500 毫秒内打开完成"] }, { title: "B", description: "SLO means the agreed uptime target", criteria: ["首页 2 秒内打开完成"] }]));
	assert.equal(commonCriteria(items).length, 0);
	assert.deepEqual(definedTerms(items).map((t) => t.term), ["SLO"]);
});

test("没有接仓库来源时说清楚，不假装扫过", async () => {
	const h = harness();
	try {
		await assert.rejects(h.app.learning.importRepos(olivia, "web"), code("unavailable"));
		assert.deepEqual(h.app.learning.imports(olivia, "web").imports, []);
	} finally {
		await h.close();
	}
});
