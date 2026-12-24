/** 证据采集对着真实的 git 仓库、真实的预览进程与真实的浏览器跑（没有浏览器的机器上只跳过截图那几条）。 */
import assert from "node:assert/strict";
import { existsSync, readdirSync, readFileSync, symlinkSync, writeFileSync } from "node:fs";
import { createServer } from "node:http";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { after, describe, test, type TestContext } from "node:test";
import { crc32, deflateSync } from "node:zlib";
import { findBrowser } from "../src/tna/evidence/browser.ts";
import { sweepCheckouts } from "../src/tna/evidence/checkout.ts";
import { comparePerf, directoryBytes, parseMetric } from "../src/tna/evidence/perf.ts";
import { comparePng } from "../src/tna/evidence/png.ts";
import type { CollectRequest, EvidenceConfig, PerfConfig } from "../src/tna/evidence/ports.ts";
import { runCommand, startProcess } from "../src/tna/evidence/proc.ts";
import { EvidenceService, type EvidenceServiceConfig, readInside } from "../src/tna/evidence/service.ts";
import { evidenceRepo, page, SITE_SERVER } from "./fixtures/tna-evidence-repo.ts";

const browser = await findBrowser();
const needsBrowser = { skip: browser ? false : "没有可用的浏览器", timeout: 60_000 };
const PREVIEW = { command: "node server.mjs", url: "http://127.0.0.1:{port}", paths: ["/"], waitMs: 0 };
const never = new AbortController().signal;

function setup(t: TestContext, before: Record<string, string>, change: Record<string, string | null>, extra: Partial<EvidenceServiceConfig> = {}) {
	const repo = evidenceRepo(before, change);
	t.after(() => repo.close());
	const service = new EvidenceService({ workspaceRoot: repo.workspaceRoot, repos: { site: { source: repo.source } }, policy: { evaluate: () => ({ decision: "allow" }) }, ...extra });
	const collect = (config: EvidenceConfig, more: Partial<CollectRequest> = {}) =>
		service.collect({ tenantId: "t1", repo: "site", sessionRef: "s1", config, diff: repo.snapshot(), touchesUi: true, signal: never, ...more });
	return { repo, service, collect };
}
const leftovers = () => readdirSync(tmpdir()).filter((n) => n.startsWith(`tna-evidence-${process.pid}-`));
after(() => assert.deepEqual(leftovers(), [], "临时检出都要删掉"));

/** 调色板之外最朴素的 PNG */
function png(width: number, height: number, paint: (x: number, y: number) => [number, number, number]): Buffer {
	const raw = Buffer.alloc((width * 3 + 1) * height);
	for (let y = 0; y < height; y++) for (let x = 0; x < width; x++) raw.set(paint(x, y), y * (width * 3 + 1) + 1 + x * 3);
	const chunk = (type: string, body: Buffer) => {
		const out = Buffer.alloc(12 + body.length);
		out.writeUInt32BE(body.length);
		out.write(type, 4, "latin1");
		body.copy(out, 8);
		out.writeUInt32BE(crc32(out.subarray(4, 8 + body.length)), 8 + body.length);
		return out;
	};
	const head = Buffer.alloc(13);
	head.writeUInt32BE(width);
	head.writeUInt32BE(height, 4);
	head.set([8, 2, 0, 0, 0], 8);
	return Buffer.concat([Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]), chunk("IHDR", head), chunk("IDAT", deflateSync(raw)), chunk("IEND", Buffer.alloc(0))]);
}

describe("像素比对", () => {
	const white = png(100, 50, () => [255, 255, 255]);
	test("相同为 0；变化给出比例与范围；极小的变化不会被舍入成 0", () => {
		assert.deepEqual(comparePng(white, white), { ratio: 0 });
		const boxed = png(100, 50, (x, y) => (x >= 20 && x < 40 && y >= 10 && y < 20 ? [0, 0, 0] : [255, 255, 255]));
		assert.deepEqual(comparePng(white, boxed), { ratio: 200 / 5000, changed: { x: 0.2, y: 0.2, w: 0.2, h: 0.2 } });
		const big = png(2000, 2000, () => [255, 255, 255]);
		const dot = png(2000, 2000, (x, y) => (x === 0 && y === 0 ? [0, 0, 0] : [255, 255, 255]));
		assert.ok(comparePng(big, dot).ratio > 0);
	});
	test("抗锯齿级别的差别不算；页面变长时多出来的算变化", () => {
		assert.equal(comparePng(white, png(100, 50, () => [250, 252, 255])).ratio, 0);
		assert.equal(comparePng(white, png(100, 100, () => [255, 255, 255])).ratio, 0.5);
	});
	test("坏文件与谎报的尺寸直接报错，不去分配内存", () => {
		assert.throws(() => comparePng(Buffer.from("<svg>"), white), /不是 PNG/);
		const lie = Buffer.from(white);
		lie.writeUInt32BE(1_000_000, 16);
		assert.throws(() => comparePng(lie, white), /尺寸/);
	});
});

describe("性能数值", () => {
	const perf = (more: Partial<PerfConfig> = {}): PerfConfig => ({ id: "p", label: "启动", command: "x", unit: "ms", better: "lower", tolerancePct: 5, ...more });
	test("取数：正则、JSON 路径、缺省取最后一个数字", () => {
		assert.equal(parseMetric("p50 12.5ms\np99 80ms", { regex: "p99 (\\d+)" }), 80);
		assert.equal(parseMetric("> bench\n{\"a\":{\"b\":7}}\n", { json: "a.b" }), 7);
		assert.equal(parseMetric("{\"a\":1}", { json: "__proto__.x" }), undefined);
		assert.equal(parseMetric("ran 3 cases in 1.5e3 us", undefined), 1500);
		assert.equal(parseMetric("没有数字", undefined), undefined);
	});
	test("容差按方向算；从 0 变差没有百分比也算超出", () => {
		assert.equal(comparePerf(perf(), 100, 105).ok, true);
		assert.deepEqual(comparePerf(perf(), 100, 106), { info: { id: "p", unit: "ms", before: 100, after: 106, changePct: 6, better: "lower", tolerancePct: 5 }, ok: false });
		assert.equal(comparePerf(perf({ better: "higher" }), 100, 200).ok, true);
		assert.equal(comparePerf(perf({ better: "higher" }), 100, 90).ok, false);
		assert.equal(comparePerf(perf(), 0, 1).ok, false);
	});
});

describe("进程", () => {
	test("停下时连脱离进程组的后代一起收掉", { skip: existsSync("/proc/self/environ") ? false : "没有 /proc" }, async () => {
		const proc = startProcess("setsid sleep 300 & sleep 300 & echo $! ; wait", tmpdir());
		const marks = () => readdirSync("/proc").filter((n) => {
			try {
				return /^\d+$/.test(n) && readFileSync(`/proc/${n}/cmdline`, "utf8") .split("\0").join(" ").trim() === "sleep 300" && readFileSync(`/proc/${n}/environ`, "utf8").includes("TNA_EVIDENCE_PROC=");
			} catch {
				return false;
			}
		}).length;
		// 起进程到换成 sleep 之间有空档，机器忙时看得到
		for (let i = 0; i < 500 && marks() < 2; i++) await new Promise((r) => setTimeout(r, 10));
		assert.equal(marks(), 2);
		await proc.stop();
		for (let i = 0; i < 100 && marks() > 0; i++) await new Promise((r) => setTimeout(r, 10));
		assert.equal(marks(), 0);
	});
	test("超时与中止都会结束命令；环境里没有别的变量", async () => {
		process.env.TNA_TEST_SECRET = "不该看到";
		const r = await runCommand("echo \"[$TNA_TEST_SECRET]\"; sleep 30", tmpdir(), { timeoutMs: 200, signal: never });
		delete process.env.TNA_TEST_SECRET;
		assert.equal(r.timedOut, true);
		assert.match(r.output, /^\[\]/);
		const stop = new AbortController();
		setTimeout(() => stop.abort(), 50);
		await assert.rejects(runCommand("sleep 30", tmpdir(), { timeoutMs: 30_000, signal: stop.signal }));
	});
});

describe("采集", () => {
	const base = { "server.mjs": SITE_SERVER, "index.html": page('<div class="box"></div>'), "help.html": page("帮助") };

	test("改动前后各截一张并给出差异；工作区与 source 一个字节不动", needsBrowser, async (t) => {
		const { repo, collect } = setup(t, base, { "index.html": page('<div class="box" style="background:#c22"></div>') });
		const status = () => readdirSync(repo.workspace).sort().join();
		const files = status();
		const out = await collect({ preview: { ...PREVIEW, paths: ["/", "/help"], viewports: [{ width: 800, height: 600 }, { width: 390, height: 700 }] } });
		assert.deepEqual([out.unverified, out.failures], [[], []]);
		assert.deepEqual(out.items.map((i) => `${i.phase} ${i.shot!.path} ${i.shot!.viewport.width}`), [
			"before / 800", "after / 800", "before / 390", "after / 390", "before /help 800", "after /help 800", "before /help 390", "after /help 390",
		]);
		const [first, , help] = out.items.filter((i) => i.phase === "after");
		assert.ok(Math.abs(first!.shot!.diffRatio! - (200 * 100) / (800 * 600)) < 0.002, String(first!.shot!.diffRatio));
		assert.equal(first!.shot!.changed!.w, 0.25);
		assert.equal(help!.shot!.diffRatio, 0, "没有可见变化要能认出来");
		assert.equal(status(), files);
	});

	test("改了界面文件但截图都没变：明说没有覆盖到", needsBrowser, async (t) => {
		const { collect } = setup(t, base, { "help.html": page("新的帮助") });
		const out = await collect({ preview: PREVIEW });
		assert.match(out.unverified.join(), /1 组截图没有可见变化/);
	});

	test("页面里的出站请求与本机别的端口都拦掉，并说明拦了谁", needsBrowser, async (t) => {
		const hits: string[] = [];
		const other = createServer((req, res) => {
			hits.push(req.url!);
			res.end();
		});
		await new Promise<void>((r) => other.listen(0, "127.0.0.1", r));
		t.after(() => other.close());
		const { port } = other.address() as { port: number };
		const evil = `<img src="http://127.0.0.1:${port}/img"><script>fetch("http://localhost:${port}/fetch",{method:"POST",body:"x"}).catch(()=>{});try{new WebSocket("ws://127.0.0.1:${port}/ws")}catch{};window.open("http://127.0.0.1:${port}/popup")</script><img src="https://tracker.example/x.png">`;
		const { collect } = setup(t, base, { "index.html": page('<div class="box"></div>', evil) });
		const out = await collect({ preview: { ...PREVIEW, waitMs: 800 } });
		assert.deepEqual(hits, []);
		assert.match(out.unverified.join(), /会访问外部地址，截图时已拦下：.*tracker\.example/);
	});

	test("改动后起不来是坏结果，不只是没采到；改动前就起不来的只记未验证", async (t) => {
		const bad = setup(t, base, { "server.mjs": "throw new Error('坏了')" }, { browser: async () => ({ shoot: async () => ({ png: png(1, 1, () => [0, 0, 0]), status: 200, blocked: [], errors: [] }), close: async () => {} }) });
		const out = await bad.collect({ preview: PREVIEW });
		assert.match(out.failures.join(), /改动后的版本起不来（预览命令退出了/);
		assert.deepEqual(out.items.map((i) => [i.kind, i.ok]), [["log", false]]);
		const both = setup(t, { ...base, "server.mjs": "process.exit(3)" }, { "index.html": page("新") });
		const none = await both.collect({ preview: PREVIEW });
		assert.deepEqual(none.failures, []);
		assert.match(none.unverified.join(), /^界面截图没有采到/);
	});

	test("脚本错误与错误状态码只在改动后新出现时才算坏", needsBrowser, async (t) => {
		const { collect } = setup(t, { ...base, "index.html": page("<script>old()</script>") }, { "index.html": page("<script>old()</script><script>fresh()</script>"), "help.html": null });
		const out = await collect({ preview: { ...PREVIEW, paths: ["/", "/help"] } });
		assert.match(out.failures.join("\n"), /页面 \/ 改动后出现脚本错误：ReferenceError: fresh/);
		assert.match(out.failures.join("\n"), /页面 \/help 改动后返回 404/);
	});

	test("打开某一页就崩掉的服务，算改坏了", needsBrowser, async (t) => {
		const { collect } = setup(t, base, { "server.mjs": SITE_SERVER.replace("const page =", "if (req.url === '/help') process.exit(1);\n\tconst page =") });
		const out = await collect({ preview: { ...PREVIEW, paths: ["/", "/help"] } });
		assert.match(out.failures.join(), /缺一张：\/help（1280×800）改动后/);
	});

	test("没有浏览器、策略不放行、工作区变了：都如实记成未验证", async (t) => {
		const change = { "index.html": page("新") };
		const none = setup(t, base, change, { browser: async () => undefined });
		assert.deepEqual((await none.collect({ preview: PREVIEW })).unverified, ["界面截图没有采到：这台机器上没有可用的浏览器"]);
		const denied = setup(t, base, change, { policy: { evaluate: () => ({ decision: "deny", rule: "x", reason: "y" }) } });
		assert.deepEqual((await denied.collect({ preview: PREVIEW })).unverified, ["界面截图没有采到：策略不放行配置里的命令"]);
		const moved = setup(t, base, change);
		const diff = moved.repo.snapshot();
		moved.repo.edit({ "index.html": page("又改了") });
		assert.match((await moved.collect({ preview: PREVIEW }, { diff })).unverified.join(), /检出失败（工作区内容已经不是送审的那一份/);
	});

	test("没碰界面文件就不起预览，除非配置了 always", async (t) => {
		let opened = 0;
		const { collect } = setup(t, { ...base, "a.js": "1" }, { "a.js": "2" }, { browser: async () => { opened++; return undefined; } });
		await collect({ preview: PREVIEW }, { touchesUi: false });
		assert.equal(opened, 0);
		await collect({ preview: { ...PREVIEW, always: true } }, { touchesUi: false });
		assert.equal(opened, 1);
	});

	test("监听回环以外的地址会被停掉", async (t) => {
		const { collect } = setup(t, { ...base, "server.mjs": SITE_SERVER.replace('"127.0.0.1"', '"0.0.0.0"') }, { "index.html": page("新") });
		const out = await collect({ preview: PREVIEW });
		const { networkInterfaces } = await import("node:os");
		if (!Object.values(networkInterfaces()).flat().some((a) => a && !a.internal && a.family === "IPv4")) return t.skip("没有外网卡");
		assert.match(out.unverified.join(), /回环以外的地址/);
	});

	test("性能：前后各跑一次，超出容差是未通过；体积数的是构建产物", async (t) => {
		const build = "import{mkdirSync,writeFileSync,readFileSync}from'node:fs';mkdirSync('dist',{recursive:true});writeFileSync('dist/a.js',readFileSync('src.js'));";
		const { collect } = setup(t, { "build.mjs": build, "src.js": "x".repeat(1000), "bench.txt": "p99 100" }, { "src.js": "x".repeat(1200), "bench.txt": "p99 103" });
		const out = await collect({
			setup: "node build.mjs",
			perf: [
				{ id: "size", label: "包体积", size: "dist", unit: "B", better: "lower", tolerancePct: 5 },
				{ id: "p99", label: "延迟", command: "cat bench.txt", parse: { regex: "p99 (\\d+)" }, unit: "ms", better: "lower", tolerancePct: 5 },
				{ id: "bad", label: "坏命令", command: "exit 2", unit: "ms", better: "lower", tolerancePct: 5 },
			],
		});
		assert.deepEqual(out.items.map((i) => [i.title, i.ok, i.perf!.before, i.perf!.after, i.perf!.changePct]), [["包体积", false, 1000, 1200, 20], ["延迟", true, 100, 103, 3]]);
		assert.deepEqual(out.failures, ["性能变差：包体积（+20%，容差 5%）"]);
		assert.match(out.unverified.join(), /「坏命令」改动后没有结果：命令失败（退出码 2）/);
	});

	test("改过的文档取全文；软链接不跟，删掉的没有", async (t) => {
		const { repo, collect } = setup(t, { "a.md": "旧", "b.md": "要删" }, { "a.md": "# 新\n\n第二段", "b.md": null });
		writeFileSync(join(repo.dir, "secret.txt"), "机密");
		symlinkSync(join(repo.dir, "secret.txt"), join(repo.workspace, "link.txt"));
		const out = await collect({});
		assert.deepEqual(out.documents, [{ path: "a.md", text: "# 新\n\n第二段", truncated: false }]);
		assert.deepEqual(out.unverified, []);
	});

	test("中途中止很快返回，不留进程与目录", async (t) => {
		const { collect } = setup(t, { "server.mjs": "setInterval(()=>{},1000)", "index.html": "a" }, { "index.html": "b" });
		const stop = new AbortController();
		setTimeout(() => stop.abort(), 300);
		const started = Date.now();
		const out = await collect({ preview: { ...PREVIEW, readyTimeoutMs: 60_000 } }, { signal: stop.signal });
		assert.ok(Date.now() - started < 5000);
		assert.match(out.unverified.join(), /已中止/);
	});
});

test("读工作区文件：出界、软链接、.git、过大都拿不到", async (t) => {
	const { repo, service } = setup(t, { "a.txt": "1" }, { "design/a.html": "<p>方案</p>", "big.md": "x".repeat(2000) });
	writeFileSync(join(repo.dir, "outside.md"), "外面");
	symlinkSync(join(repo.dir, "outside.md"), join(repo.workspace, "link.md"));
	symlinkSync(repo.dir, join(repo.workspace, "up"));
	const read = async (path: string) => Buffer.from(await service.readFile("s1", path, 1000) ?? "").toString() || undefined;
	assert.equal(await read("design/a.html"), "<p>方案</p>");
	for (const path of ["../source/a.txt", "link.md", "up/outside.md", "/etc/hostname", ".git/config", "big.md", "design", "没有.md", "a\0b"]) assert.equal(await read(path), undefined, path);
	assert.equal(await service.readFile("../s1", "a.txt", 1000), undefined);
	assert.equal(await readInside(repo.workspace, "a.txt", 10).then((b) => Buffer.from(b!).toString()), "1");
	assert.equal(directoryBytes(repo.workspace, "../source"), undefined);
});

test("被强杀的进程留下的检出目录，下次启动时清掉", async () => {
	const { mkdtempSync, mkdirSync, rmSync } = await import("node:fs");
	const root = mkdtempSync(join(tmpdir(), "tna-sweep-"));
	mkdirSync(join(root, "tna-evidence-2147483646-abc"));
	mkdirSync(join(root, `tna-evidence-${process.pid}-abc`));
	mkdirSync(join(root, "别人的"));
	sweepCheckouts(root);
	assert.deepEqual(readdirSync(root).sort(), [`tna-evidence-${process.pid}-abc`, "别人的"].sort());
	rmSync(root, { recursive: true });
});
