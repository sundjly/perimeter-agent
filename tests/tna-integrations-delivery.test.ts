/** GitHub 交付、PR 状态与发布审批：真 git、真 HTTP，对面是本机假服务。 */
import assert from "node:assert/strict";
import { existsSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, describe, test } from "node:test";
import type { IntegrationsConfig, ReleaseConfig } from "../src/tna/integrations/config.ts";
import { explain } from "../src/tna/integrations/git.ts";
import { Integrations } from "../src/tna/integrations/service.ts";
import { startDeliveries } from "../src/tna/orchestrator/acceptance.ts";
import { FakeGitHub, git, SourceDeliverer, TOKEN } from "./fixtures/tna-fake-hosts.ts";
import { alice, as, harness, type Harness, type HarnessOptions } from "./fixtures/tna-fakes.ts";

const MIN = 60_000;
const release = (over: Partial<ReleaseConfig> = {}): ReleaseConfig => ({ label: "正式环境", command: "true", checks: [], env: {}, timeoutMs: 10_000, ...over });

test("推送失败的原因只看状态，不看地址：端口、仓库名里碰巧有 403 也不会说成令牌无效", () => {
	const at = "http://127.0.0.1:40321/acme/error-401.git";
	for (const [stderr, want] of [
		[`fatal: repository '${at}/' not found`, /找不到仓库/],
		[`fatal: unable to access '${at}/': Failed to connect to 127.0.0.1 port 40321 after 0 ms: Couldn't connect to server`, /网络不通/],
		[`fatal: unable to access '${at}/': The requested URL returned error: 403`, /令牌无效/],
		["error: RPC failed; HTTP 403 curl 22 The requested URL returned error: 403", /令牌无效/],
		[`fatal: Authentication failed for '${at}/'`, /令牌无效/],
		[`fatal: unable to access 'https://x/not-found.git/': The requested URL returned error: 500`, /网络不通/],
	] as const) assert.match(explain(stderr), want, stderr);
});

describe("GitHub 交付与发布", () => {
	let h: Harness;
	let gh: FakeGitHub;
	let source: SourceDeliverer;
	let integrations: Integrations;
	let config: IntegrationsConfig;
	let tmp: string;

	const attach = () => {
		integrations = new Integrations(h.app, { config, tickMs: 5 });
		return integrations;
	};
	const boot = async (over: { github?: boolean; release?: ReleaseConfig; app?: HarnessOptions } = {}) => {
		h = harness({ deliverer: source, ...over.app });
		config = {
			publicUrl: "https://tna.test",
			repos: ["site", "a", "b", "c"].map((repo) => ({
				tenantId: "t1", project: repo === "site" ? "web" : "multi", repo, source: source.dir,
				...(over.github === false ? {} : { github: { repo: "acme/web", token: TOKEN, apiUrl: gh.url } }), ...(over.release ? { release: over.release } : {}),
			})),
			requirements: [],
		};
		attach();
		await h.app.start();
		integrations.start();
	};
	const crash = async () => {
		h.db.close();
		const stopping = h.app.stop();
		integrations.stop();
		h.faults.kill();
		await stopping;
	};
	const restart = async () => {
		h.open();
		attach();
		await h.app.start();
		integrations.start();
	};
	const accepted = async (text?: string): Promise<string> => {
		const id = await h.run(text);
		h.accept(id);
		await h.idle();
		return id;
	};
	const pull = (id: string) => h.task(id).pullRequests?.[0];
	const rel = (id: string) => h.task(id).releases![0]!;
	const later = async (ms: number) => {
		h.clock.at += ms;
		startDeliveries(h.app.core);
		integrations.tick();
		await h.idle();
	};
	const confirm = (id: string, actor = "alice", over: Record<string, unknown> = {}) => {
		const r = rel(id);
		return integrations.confirmRelease(as(actor), id, { repo: r.repo, attempt: r.attempt, commit: r.commit!, confirmed: r.confirmations.length, ...over });
	};
	const approve = async (id: string) => {
		confirm(id);
		confirm(id);
		await h.idle();
	};

	beforeEach(async () => {
		tmp = mkdtempSync(join(tmpdir(), "tna-rel-"));
		source = new SourceDeliverer();
		gh = await new FakeGitHub().start();
		gh.seed(source.dir);
	});
	afterEach(async () => {
		integrations?.stop();
		await h?.close();
		await gh.stop();
		source.remove();
		rmSync(tmp, { recursive: true, force: true });
	});

	test("验收后推同一个提交并开 PR；正文带逐条结论；令牌不落库也不进日志", async () => {
		const argv = join(tmp, "argv");
		writeFileSync(join(tmp, "git"), `#!/bin/sh\necho "$@" >> ${argv}\nPATH=${process.env.PATH} exec git "$@"\n`, { mode: 0o755 });
		const path = process.env.PATH;
		process.env.PATH = `${tmp}:${path}`;
		await boot();
		const id = await accepted("修复 @octocat 报的登录超时").finally(() => { process.env.PATH = path; });
		const seen = readFileSync(argv, "utf8");
		assert.match(seen, /push/);
		assert.ok(!seen.includes(TOKEN) && !/basic|authorization/i.test(seen), "令牌不进命令行参数");
		const [delivery] = h.task(id).delivery;
		assert.equal(gh.head(`tna/${id}`), delivery!.commit, "GitHub 上与本机仓库是同一个提交");
		assert.equal(gh.pulls.length, 1);
		const p = gh.pulls[0];
		assert.equal(p.base.ref, "main");
		assert.match(p.body, /\| 通过 \| site 单测通过 \| 自动检查 \|/);
		assert.match(p.body, /### 风险：R\d[\s\S]*### 独立验证\n\n通过[\s\S]*### 未验证的部分/);
		assert.ok(p.body.includes(`https://tna.test/#/task/${id}`));
		assert.ok(!/@octocat/.test(p.body), "不会误提醒到人");
		assert.deepEqual([pull(id)!.number, pull(id)!.state, pull(id)!.head], [p.number, "open", delivery!.commit]);
		const everything = JSON.stringify(h.db.all("SELECT data FROM tna_tasks")) + JSON.stringify(h.events(id)) + JSON.stringify(h.db.all("SELECT * FROM tna_int_state"));
		assert.ok(!everything.includes(TOKEN) && !everything.includes(Buffer.from(`x-access-token:${TOKEN}`).toString("base64")));
		assert.ok(!existsSync(join(source.dir, ".git/config")) || !readFileSync(join(source.dir, ".git/config"), "utf8").includes("extraHeader"));
	});

	test("接力的子任务：PR 叠在前一个的分支上，前一个合并后改到目标分支；都合并了才算能发布", async () => {
		await boot({ release: release() });
		const sub = (key: string, dependsOn: string[]) => ({ key, goal: key, repo: "site", criteriaIds: [], dependsOn });
		const parent = await h.run("导出", { kind: "requirement" }, { subtasks: [sub("api", []), sub("ui", ["api"])] });
		h.accept(parent);
		await h.idle();
		const [api, ui] = h.task(parent).relations.children as [string, string];
		const of = (id: string) => gh.pulls.find((p) => p.head.ref === `tna/${id}`)!;
		assert.deepEqual([of(api).base.ref, of(ui).base.ref], ["main", `tna/${api}`]);
		assert.ok(of(ui).body.includes(of(api).html_url), "正文写明先合并哪个");
		assert.equal(pull(ui)!.stackedOn, `tna/${api}`);
		assert.equal(git(gh.bare, "rev-parse", `tna/${ui}^`), gh.head(`tna/${api}`));

		// 应答丢了也只改一次
		gh.merge(of(api).number);
		gh.intercept = (s) => {
			if (s.method !== "PATCH") return undefined;
			gh.intercept = undefined;
			gh.perform(s);
			return "drop";
		};
		for (let i = 0; i < 4; i++) await later(10 * MIN);
		assert.equal(of(ui).base.ref, "main");
		assert.equal(pull(ui)!.stackedOn, undefined);
		assert.equal(gh.count("PATCH", /\/pulls\//), 1);
		assert.equal(h.task(parent).releases?.length ?? 0, 0, "还差一个没合并");
		gh.merge(of(ui).number);
		for (let i = 0; i < 2; i++) await later(10 * MIN);
		assert.equal(h.task(parent).releases?.length, 1);
	});

	test("叠着的 PR 先被合并到前一个的分支里：前一个没合并就还不算上线", async () => {
		await boot({ release: release() });
		const sub = (key: string, dependsOn: string[]) => ({ key, goal: key, repo: "site", criteriaIds: [], dependsOn });
		const parent = await h.run("导出", { kind: "requirement" }, { subtasks: [sub("api", []), sub("ui", ["api"])] });
		h.accept(parent);
		await h.idle();
		const [api, ui] = h.task(parent).relations.children as [string, string];
		gh.merge(pull(ui)!.number);
		for (let i = 0; i < 2; i++) await later(10 * MIN);
		assert.equal(pull(ui)!.state, "merged");
		assert.equal(h.task(parent).releases?.length ?? 0, 0);
		gh.merge(pull(api)!.number);
		for (let i = 0; i < 2; i++) await later(10 * MIN);
		assert.equal(h.task(parent).releases?.length, 1);
	});

	test("开 PR 的应答丢了：重试认出已有的 PR，不再开一个", async () => {
		await boot();
		gh.intercept = (s) => {
			if (s.method !== "POST" || s.path !== "/repos/acme/web/pulls") return undefined;
			gh.intercept = (x) => (x.path.includes("/pulls") ? "drop" : undefined);
			gh.perform(s);
			return "drop";
		};
		const id = await accepted();
		assert.equal(gh.pulls.length, 1);
		assert.equal(pull(id), undefined);
		gh.intercept = undefined;
		await later(MIN);
		assert.equal(gh.pulls.length, 1);
		assert.equal(pull(id)!.number, gh.pulls[0].number);
		assert.equal(gh.count("POST", /\/pulls$/), 1);
	});

	test("推完就崩：重启后对账接上，不重复推也不重复开", async () => {
		await boot();
		const reached = new Promise<void>((resolve) => {
			gh.intercept = (s) => {
				if (!s.path.includes("/pulls?")) return undefined;
				resolve();
				return "drop";
			};
		});
		const id = await h.run();
		h.accept(id);
		await reached;
		await crash();
		gh.intercept = undefined;
		await restart();
		h.clock.at += MIN;
		await h.until(() => pull(id) !== undefined, "PR");
		assert.equal(gh.pulls.length, 1);
		assert.equal(gh.count("POST", /git-receive-pack$/), 1);
	});

	test("没权限、找不到、限流：任务仍是已验收，收件箱里能重试或放弃；限流听对方的时间", async () => {
		await boot();
		gh.intercept = (s) => (s.path.endsWith("/pulls") || s.path.includes("/pulls?") ? { status: 403, body: { message: "secret detail" } } : undefined);
		const id = await accepted();
		assert.equal(h.task(id).state, "accepted");
		await later(MIN);
		const item = h.app.inbox(alice).items.find((i) => i.delivery)!;
		assert.match(item.ask, /还没送到 GitHub.*令牌没有权限（403）/);
		assert.ok(!item.ask.includes("secret detail"));
		assert.equal(integrations.connections(alice).find((c) => c.id === "repo:site")!.status, "error");

		gh.intercept = (s) => (s.path.includes("/pulls") ? { status: 403, body: {}, headers: { "x-ratelimit-remaining": "0", "x-ratelimit-reset": String(Math.ceil((h.clock.at + 30 * MIN) / 1000)) } } : undefined);
		await h.app.retryDelivery(alice, id);
		gh.intercept = undefined;
		await later(10 * MIN);
		assert.equal(gh.pulls.length, 0, "限流期内不再请求");
		await later(25 * MIN);
		assert.equal(gh.pulls.length, 1);
		assert.equal(h.app.inbox(alice).items.length, 0);

		gh.intercept = (s) => (s.path.includes("git-receive-pack") || s.path.includes("info/refs") ? { status: 404 } : undefined);
		const other = await accepted("另一个");
		await later(MIN);
		assert.match(h.app.inbox(alice).items[0]!.ask, /找不到仓库/);
		h.app.abandonDelivery(alice, other, "site", "手动开了 PR");
		assert.equal(h.app.inbox(alice).items.length, 0);
	});

	test("远端同名分支有别的内容：按冲突停下，不覆盖", async () => {
		await boot();
		const id = await h.run();
		const other = git(source.dir, "rev-parse", "main");
		git(gh.bare, "update-ref", `refs/heads/tna/${id}`, other);
		h.accept(id);
		await h.idle();
		assert.equal(gh.head(`tna/${id}`), other);
		assert.equal(h.app.inbox(alice).items[0]!.delivery!.status, "conflict");
		assert.equal(gh.pulls.length, 0);
	});

	test("PR 状态带 ETag 轮询；检查没过进收件箱；合并后记上线，只记一次", async () => {
		await boot();
		const id = await accepted();
		gh.checks = { total_count: 2, check_runs: [{ name: "单测", status: "completed", conclusion: "failure" }, { name: "构建", status: "completed", conclusion: "success" }] };
		await later(5 * MIN);
		assert.deepEqual(pull(id)!.checks, { state: "failed", total: 2, passed: 1, failing: ["单测"] });
		assert.match(h.app.inbox(alice).items[0]!.ask, /检查没有通过：单测/);
		const events = h.events(id).length;
		await later(5 * MIN);
		assert.equal(h.events(id).length, events, "没有变化就不写事件");
		gh.checks = { total_count: 1, check_runs: [{ name: "单测", status: "completed", conclusion: "success" }] };
		const merged = gh.merge(pull(id)!.number);
		await later(30 * MIN);
		const t = h.task(id);
		assert.deepEqual([pull(id)!.state, pull(id)!.mergedBy, t.releasedAt], ["merged", "octocat", Date.parse(merged.merged_at)]);
		const [recorded] = h.events(id).filter((e) => e.body.type === "release.recorded").map((e) => e.body as any);
		assert.deepEqual([recorded.repo, recorded.ref, recorded.by], ["site", merged.merge_commit_sha, "github:octocat"]);
		const calls = gh.seen.length;
		await later(24 * 60 * MIN);
		assert.equal(gh.seen.length, calls, "合并后不再轮询");
		assert.equal(h.types(id).filter((x) => x === "release.recorded").length, 1);
		assert.deepEqual(h.app.store.rebuild("t1").mismatched, [], "投影能从事件重放出来");
	});

	test("发布：检查通过后要两次确认才执行，命令拿到提交与密钥，输出里的密钥被抹掉", async () => {
		const out = join(tmp, "deployed");
		await boot({ github: false, release: release({ checks: ["test -f README"], command: `echo "$TNA_COMMIT $(ls)" >> ${out}; echo token=$DEPLOY_KEY`, env: { DEPLOY_KEY: "deploy-key-123456" } }) });
		const id = await accepted();
		assert.deepEqual([rel(id).status, rel(id).checks], ["ready", [{ command: "test -f README", ok: true }]]);
		assert.match(h.app.inbox(alice).items[0]!.ask, /等你批准/);
		assert.throws(() => confirm(id, "wendy"), /只有委派人/);
		assert.throws(() => confirm(id, "alice", { attempt: 9 }), /已经变了/);
		const key = { ...alice, idempotencyKey: "k1" };
		const input = { repo: "site", attempt: 1, commit: rel(id).commit!, confirmed: 0 };
		assert.equal(integrations.confirmRelease(key, id, input).confirmed, 1);
		assert.equal(integrations.confirmRelease(key, id, input).confirmed, 1, "网络重发不算第二次");
		assert.throws(() => integrations.confirmRelease(alice, id, input), /确认情况已经变了/);
		await h.idle();
		assert.ok(!existsSync(out), "一次确认不执行");
		assert.match(h.app.inbox(alice).items[0]!.ask, /还差一次确认/);
		confirm(id);
		await h.idle();
		assert.equal(rel(id).status, "released");
		assert.ok(h.task(id).releasedAt);
		assert.equal(readFileSync(out, "utf8"), `${rel(id).commit} README\n${id}.txt\n`, "跑在已验收提交的干净检出里，只跑一次");
		assert.equal(rel(id).log, "token=***");
		assert.ok(!JSON.stringify(h.events(id)).includes("deploy-key-123456"));
		assert.equal(h.app.inbox(alice).items.length, 0);
	});

	test("requireTwoPeople：同一个人不能确认两次", async () => {
		await boot({ github: false, release: release(), app: { requireTwoPeople: true } });
		const id = await h.run();
		h.accept(id);
		if (h.task(id).state !== "accepted") h.accept(id, "olivia");
		await h.idle();
		confirm(id);
		assert.throws(() => confirm(id), /另一个人/);
		confirm(id, "olivia");
		await h.idle();
		assert.deepEqual([rel(id).status, rel(id).confirmations], ["released", ["alice", "olivia"]]);
	});

	test("检查没过不能确认；修好后重新检查，先前的确认作废", async () => {
		const flag = join(tmp, "ok");
		await boot({ github: false, release: release({ checks: [`test -f ${flag}`] }) });
		const id = await accepted();
		assert.equal(rel(id).status, "blocked");
		assert.throws(() => integrations.confirmRelease(alice, id, { repo: "site", attempt: 1, commit: "x", confirmed: 0 }), /没有通过/);
		writeFileSync(flag, "");
		integrations.recheckRelease(alice, id, "site");
		await h.idle();
		confirm(id);
		integrations.recheckRelease(alice, id, "site");
		assert.throws(() => confirm(id), /正在重新检查/);
		await h.idle();
		assert.deepEqual([rel(id).status, rel(id).attempt, rel(id).confirmations], ["ready", 3, []]);
	});

	test("命令失败可以重来，要重新检查并重新确认", async () => {
		const flag = join(tmp, "fixed");
		await boot({ github: false, release: release({ command: `test -f ${flag} || { echo 集群连不上; exit 3; }` }) });
		const id = await accepted();
		await approve(id);
		assert.deepEqual([rel(id).status, rel(id).detail, rel(id).log], ["failed", "发布命令以 3 退出", "集群连不上"]);
		assert.equal(h.task(id).releasedAt, undefined);
		writeFileSync(flag, "");
		integrations.recheckRelease(alice, id, "site");
		await h.idle();
		await approve(id);
		assert.equal(rel(id).status, "released");
	});

	test("执行到一半进程没了：重启后不重放，转人判断", async () => {
		const out = join(tmp, "runs");
		await boot({ github: false, release: release({ command: `echo x >> ${out}; sleep 0.3` }) });
		const id = await accepted();
		confirm(id);
		confirm(id);
		await h.until(() => existsSync(out), "命令开始");
		await crash();
		await restart();
		await h.idle();
		assert.equal(rel(id).status, "unknown");
		assert.match(h.app.inbox(alice).items[0]!.ask, /到生产环境核对/);
		assert.equal(readFileSync(out, "utf8"), "x\n");
		assert.throws(() => integrations.recheckRelease(alice, id, "site"), /不能重新检查/);
		integrations.resolveRelease(alice, id, { repo: "site", released: true, note: "看过了，新版本在线" });
		assert.equal(rel(id).status, "released");
		assert.ok(h.task(id).releasedAt);
		assert.equal(h.app.store.unsettledEffects("t1").length, 0);
	});

	test("确认之后发布配置被删掉又重启：不卡在发布中，转人判断", async () => {
		const out = join(tmp, "runs");
		await boot({ github: false, release: release({ command: `echo x >> ${out}; sleep 0.3` }) });
		const id = await accepted();
		confirm(id);
		confirm(id);
		await h.until(() => existsSync(out), "命令开始");
		await crash();
		for (const r of config.repos) delete r.release;
		await restart();
		await h.idle();
		assert.equal(rel(id).status, "unknown");
		integrations.resolveRelease(alice, id, { repo: "site", released: false, note: "线上还是旧的" });
		assert.equal(rel(id).status, "failed");
		assert.throws(() => integrations.recheckRelease(alice, id, "site"), /没有这个仓库的发布/);
		integrations.abandonRelease(alice, id, "site", "不发了");
		assert.equal(h.app.inbox(alice).items.length, 0);
	});

	test("确认之后改了配置里的命令：不执行，要求重新确认", async () => {
		const out = join(tmp, "x");
		await boot({ github: false, release: release({ command: `touch ${out}` }) });
		const id = await accepted();
		config.repos[0]!.release = release({ command: `touch ${out}; echo 新` });
		await approve(id);
		assert.equal(rel(id).status, "failed");
		assert.ok(!existsSync(out));
	});

	test("需求拆到几个仓库：子任务各开各的 PR，都合并了需求才算上线", async () => {
		await boot();
		const base = h.draft;
		h.draft = async (r) => {
			const d = await base(r);
			return { ...d, contract: { ...d.contract, criteria: d.contract.criteria.filter((c) => c.repo !== "c") }, subtasks: ["a", "b"].map((repo, i) => ({ key: repo, goal: `改 ${repo}`, repo, criteriaIds: [`c${i + 1}`], dependsOn: [] })) };
		};
		const root = await h.run("跨仓库需求", { project: "multi", kind: "requirement" });
		h.accept(root);
		await h.idle();
		const kids = h.task(root).relations.children;
		assert.equal(kids.length, 2);
		assert.equal(gh.pulls.length, 2);
		gh.merge(pull(kids[0]!)!.number);
		await later(MIN);
		assert.ok(h.task(kids[0]!).releasedAt);
		assert.equal(h.task(root).releasedAt, undefined);
		gh.merge(pull(kids[1]!)!.number);
		await later(MIN);
		assert.equal(h.task(root).releasedAt, h.task(kids[1]!).releasedAt);
	});

	test("配了 GitHub 又配了发布命令：等 PR 合并，发布的是合并后的提交", async () => {
		const out = join(tmp, "commit");
		await boot({ release: release({ command: `git rev-parse HEAD > ${out}` }) });
		const id = await accepted();
		assert.equal(h.task(id).releases, undefined);
		const merged = gh.merge(pull(id)!.number);
		await later(MIN);
		assert.equal(rel(id).commit, merged.merge_commit_sha);
		assert.equal(h.task(id).releasedAt, undefined, "有发布命令时，合并不算上线");
		await approve(id);
		assert.equal(readFileSync(out, "utf8").trim(), merged.merge_commit_sha);
		assert.ok(h.task(id).releasedAt);
	});
});
