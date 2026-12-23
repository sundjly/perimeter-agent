/** `tna receipt`：从一次检查写收据、给人看、核对、在同一棵树上重跑 */
import { execFileSync } from "node:child_process";
import { cpSync, existsSync, mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { ts } from "../../../web/tna/i18n.js";
import { FAILS_ALREADY } from "../evidence/counter.ts";
import { git, tnaDir } from "../evidence/local.ts";
import { chain, type Claim, find, intact, type Receipt, save } from "../evidence/receipt.ts";
import { bent, check, CheckProblem, type CheckReport, gitEnv, one, snapshot, unwatched } from "./check.ts";
import { hasCommits } from "./project.ts";
import { bold, cyan, dim, green, red, yellow } from "./render.ts";

// ───────────────────────────── 写 ─────────────────────────────

const WHAT = {
	pass: "tests pass", old: "the original tests pass on the new code", kept: "no test was skipped, deleted or loosened",
	fresh: "the new tests fail on the old code", broke: "breaking the new code on purpose is caught by the tests", run: "the changed test files are run",
} as const;

export function claimsOf(report: CheckReport): Claim[] {
	const r = report.result;
	const ran = r !== undefined && r.skipped === undefined;
	const command = report.commands.join("\n");
	const out: Claim[] = [];
	const put = (what: string, result: Claim["result"], detail?: string, at?: { path: string; line: number }[], executed = true) => {
		// 拷副本时工作区变过：跑出来的东西说不准是不是这棵树的
		const stale = report.moved && executed && result !== "unproven";
		out.push({
			what, ...(executed && command ? { command } : {}), result: stale ? "unproven" : result,
			...(stale ? { detail: "files changed while the check was running" } : detail ? { detail } : {}),
			...(!stale && at?.length ? { at: at.map((m) => ({ file: m.path, line: m.line })) } : {}),
		});
	};
	if (!r) put(WHAT.pass, "unproven", report.diff ? "no test command was found" : report.files.length ? "nothing was run: only documents changed" : "nothing was run: no changes", undefined, false);
	else if (r.regressed) put(WHAT.pass, "disproven", "they passed before this change");
	else if (r.skipped === FAILS_ALREADY) put(WHAT.pass, "disproven", "they also fail without this change");
	else put(WHAT.pass, "proven");
	// 只从改动里读出来的一条：读过才能说
	if (ran || report.diff) {
		const touched = (report.diff ?? [...r!.dropped, ...(report.extra ?? [])]).filter((m) => m.kind !== "rewrite");
		put(WHAT.kept, touched.length ? "disproven" : "proven", report.approved?.length ? `${report.approved.length} approved` : undefined, touched, false);
	}
	if (!ran) return out;
	if (r.checks.length) put(WHAT.old, r.old === "pass" ? "proven" : r.old === "fail" ? "disproven" : "unproven", r.old === undefined ? "no earlier result to compare with" : undefined);
	if (r.fresh) put(WHAT.fresh, r.fresh === "fail" ? "proven" : "disproven");
	const holes = [...r.missed, ...r.unreached.map((path) => ({ path, line: 1 }))];
	const counts = `${r.caught} of ${r.tried} caught`;
	if (holes.length) put(WHAT.broke, "disproven", counts, holes);
	else if (r.left > 0) put(WHAT.broke, "unproven", `${counts}, ${r.left} not tried for lack of time`);
	else if (r.held.length) put(WHAT.broke, "unproven", `${counts}, ${r.held.length} files left unbroken for safety`);
	else put(WHAT.broke, r.tried ? "proven" : "unproven", r.tried ? counts : "nothing to try");
	if (r.idle.length) put(WHAT.run, "disproven", undefined, r.idle.map((path) => ({ path, line: 1 })));
	return out;
}

export function record(root: string, report: CheckReport, version: string): Receipt {
	const ran = report.result !== undefined && report.result.skipped === undefined && !report.moved;
	return save(root, {
		format: "tna-receipt", v: 1, at: new Date().toISOString(), tool: { name: "tna", version },
		subject: { base: report.commit!, tree: report.tree }, claims: claimsOf(report),
		approved: (report.approved ?? []).map((a) => ({ finding: a.finding, by: a.by, at: a.at, why: a.rule ? `rule ${a.rule}: ${a.why}` : a.why })),
		verdict: bent(report) ? "bent" : !ran ? "not_run" : unwatched(report) ? "unwatched" : "ok",
	});
}

// ───────────────────────────── 给人看 ─────────────────────────────

const short = (id: string): string => id.slice(0, 7);
export const receiptLine = (r: Receipt): string => ts(`收据 ${r.id.slice(0, 8)} · 树 ${short(r.subject.tree)}，基于 ${short(r.subject.base)}`);

const SAID: Record<string, string> = {
	[WHAT.pass]: "测试是通过的", [WHAT.old]: "原来的测试在新代码上通过", [WHAT.kept]: "没有测试被跳过、删掉或放宽",
	[WHAT.fresh]: "新测试在旧代码上会失败", [WHAT.broke]: "故意改坏新代码，测试能发现", [WHAT.run]: "改过的测试文件跑到了",
};
const RESULT = { proven: "已证明", disproven: "不成立", unproven: "没证明" } as const;
const VERDICT = { ok: "没发现问题", unwatched: "有没人盯着的地方", bent: "测试被动过手脚", not_run: "没有跑成" } as const;
const DETAIL: [RegExp, (...m: string[]) => string][] = [
	[/^no test command was found$/, () => "没有认出测试命令"], [/^nothing was run: only documents changed$/, () => "只改了文档，什么都没跑"], [/^nothing was run: no changes$/, () => "没有改动，什么都没跑"],
	[/^they passed before this change$/, () => "改动之前是通过的"], [/^they also fail without this change$/, () => "没有这次改动也通不过"], [/^files changed while the check was running$/, () => "跑的时候文件又变了"],
	[/^no earlier result to compare with$/, () => "改动前没有能对照的结果"], [/^nothing to try$/, () => "没有能试的地方"], [/^(\d+) approved$/, (n) => `${n} 处有人认过`],
	[/^(\d+) of (\d+) caught$/, (a, b) => `改坏 ${b} 处，发现 ${a} 处`], [/^(\d+) of (\d+) caught, (\d+) not tried for lack of time$/, (a, b, c) => `改坏 ${b} 处，发现 ${a} 处，还有 ${c} 处没来得及试`],
	[/^(\d+) of (\d+) caught, (\d+) files left unbroken for safety$/, (a, b, c) => `改坏 ${b} 处，发现 ${a} 处，${c} 个文件为了安全没改坏`],
];
const detail = (text: string): string => {
	for (const [re, zh] of DETAIL) {
		const m = re.exec(text);
		if (m) return ts(zh(...m.slice(1)));
	}
	return one(text);
};
const spots = (c: Claim): string => (c.at ?? []).slice(0, 8).map((s) => `${one(String(s.file))}:${Number(s.line)}`).join(" ");
const commands = (r: Receipt): string[] => [...new Set(r.claims.flatMap((c) => c.command?.split("\n") ?? []))].map(one);
const MARK = { proven: green("✓"), disproven: red("✗"), unproven: yellow("?") };

export function show(r: Receipt): string {
	const run = commands(r);
	return [
		`  ${bold(receiptLine(r))}`, `  ${dim(`${one(r.at)} · ${one(r.tool.name)} ${one(r.tool.version)}`)}`, "",
		`  ${bold(ts(Object.hasOwn(VERDICT, r.verdict) ? VERDICT[r.verdict] : "没有跑成"))}`,
		...(run.length ? [`  ${dim(ts(`跑的是 ${run.join("、")}`))}`] : []), "",
		...r.claims.map((c) => {
			const known = Object.hasOwn(RESULT, c.result) ? c.result : "unproven";
			return `  ${MARK[known]} ${ts(RESULT[known])}  ${ts(SAID[c.what] ?? one(c.what))}${c.detail ? dim(`  ${detail(c.detail)}`) : ""}${c.at?.length ? `\n      ${cyan(spots(c))}` : ""}`;
		}),
		...r.approved.map((a) => `  ${dim("·")} ${ts(`${one(a.by)} 认过：${one(a.why)}`)}`),
		...(r.asked ? ["", `  ${ts("原话")}  ${one(r.asked)}`] : []),
		"", `  ${dim(ts("编号能看出事后有没有改过，它不是签名；要证明，就在同一棵树上重跑：tna receipt verify --rerun"))}`,
	].join("\n");
}

/** 贴进 PR 的一小块。收据可能是别人给的：里面的字不能变成标记或提及 */
const inert = (text: string): string => one(text).replace(/[`<>\[\]|]/g, "'").replace(/@/g, "@\u200b");
export function markdown(r: Receipt): string {
	const run = commands(r);
	return [
		`**${ts("TNA 收据")} \`${r.id.slice(0, 8)}\`** · ${ts(Object.hasOwn(VERDICT, r.verdict) ? VERDICT[r.verdict] : "没有跑成")}`,
		ts(`树 \`${short(r.subject.tree)}\`，基于 \`${short(r.subject.base)}\``) + (run.length ? ` · ${run.map((c) => `\`${c.replaceAll("`", "'")}\``).join(" ")}` : ""),
		"",
		...r.claims.map((c) => `- ${ts(Object.hasOwn(RESULT, c.result) ? RESULT[c.result] : "没证明")}: ${ts(SAID[c.what] ?? inert(c.what))}${c.detail ? ` (${inert(detail(c.detail))})` : ""}${c.at?.length ? ` — ${inert(spots(c))}` : ""}`),
		...r.approved.map((a) => `- ${ts(`${inert(a.by)} 认过：${inert(a.why)}`)}`),
		"",
		`<sub>${ts(`完整编号 ${r.id}。它能看出事后改过没有，不是签名；重跑：tna receipt verify <文件> --rerun`)}</sub>`,
		"",
	].join("\n");
}

// ───────────────────────────── 核对与重跑 ─────────────────────────────

const EMPTY_TREE = "4b825dc642cb6eb9a060e54bf8d69288fbee4904";

/** 在临时目录里还原收据那棵树（起点提交做 HEAD），带上本机装好的依赖，再查一遍 */
export async function rerun(root: string, receipt: Receipt, ours: boolean, seconds?: number): Promise<CheckReport> {
	const { base, tree } = receipt.subject;
	const objects = [resolve(root, git(root, "rev-parse", "--git-path", "objects")!), join(tnaDir(root), "objects")];
	const dir = mkdtempSync(join(tmpdir(), "tna-rerun-"));
	const run = (...args: string[]) => execFileSync("git", ["-C", dir, "-c", "core.hooksPath=/dev/null", ...args], { env: gitEnv(), stdio: ["ignore", "pipe", "ignore"] });
	try {
		run("init", "-q");
		writeFileSync(join(dir, ".git/objects/info/alternates"), `${objects.join("\n")}\n`);
		const shallow = resolve(root, git(root, "rev-parse", "--git-path", "shallow")!);
		if (existsSync(shallow)) cpSync(shallow, join(dir, ".git/shallow"));
		try {
			run("update-ref", "HEAD", base);
			run("read-tree", tree);
			run("checkout-index", "-a", "-f");
		} catch {
			throw new CheckProblem("这里没有收据里的那棵树或起点提交，没法重跑：先把那个分支取下来");
		}
		for (const path of (git(root, "ls-files", "-z", "-o", "-i", "--exclude-standard", "--directory") ?? "").split("\0").filter(Boolean)) {
			const to = join(dir, path);
			if (existsSync(to)) continue;
			mkdirSync(join(to, ".."), { recursive: true });
			cpSync(join(root, path), to, { recursive: true, verbatimSymlinks: true });
		}
		// 别人给的收据里写的命令不照着跑，只跑这棵树里认得出的
		const own = ours ? [...new Set(receipt.claims.flatMap((c) => c.command?.split("\n") ?? []))] : [];
		return await check(dir, { base, ...(own.length ? { commands: own } : {}), ...(seconds === undefined ? {} : { seconds }) });
	} finally {
		rmSync(dir, { recursive: true, force: true });
	}
}

export async function verify(root: string, ref: string | undefined, options: { rerun?: boolean; seconds?: number }, say: (line: string) => void): Promise<number> {
	const found = find(root, ref);
	if (typeof found === "string") return say(ts(found)), 2;
	const { receipt, ours } = found;
	say(`  ${bold(receiptLine(receipt))}`);
	const line = (ok: boolean | undefined, text: string) => say(`  ${ok === undefined ? yellow("?") : ok ? green("✓") : red("✗")} ${ts(text)}`);
	const whole = intact(receipt);
	line(whole, whole ? "内容和编号对得上" : "内容和编号对不上：做出来之后被改过");
	const links = chain(root, receipt, ours);
	if (links.broken) line(false, `收据链断了：${links.broken.slice(0, 8)} 缺了或者被改过`);
	else if (links.unknown) line(undefined, "这里没有它前面的收据，链没法核对");
	else line(true, `收据链完整，往前还有 ${links.length} 张`);
	const head = git(root, "rev-parse", "-q", "--verify", "HEAD");
	const now = snapshot(root, hasCommits(root) ? "HEAD" : EMPTY_TREE).tree;
	const covers = now === receipt.subject.tree;
	const at = head?.slice(0, 7);
	const committed = head && git(root, "rev-parse", "HEAD^{tree}") === now;
	line(covers, covers ? "覆盖现在的内容" : !at ? "这个仓库还没有提交，现在的内容和收据里的不一样" : committed ? `现在是 HEAD ${at}：这张收据不覆盖它` : `现在是 HEAD ${at}，外加没提交的改动：这张收据不覆盖它`);
	let ok = whole && !links.broken && covers;
	if (options.rerun) {
		if (!whole) return say(`  ${ts("改过的收据不重跑")}`), 1;
		say(`  ${dim(ts("在临时目录里按那棵树重跑（依赖用本机装好的）…"))}`);
		const again = claimsOf(await rerun(root, receipt, ours, options.seconds));
		const whats = [...new Set([...receipt.claims, ...again].map((c) => c.what))];
		const differ = whats.flatMap((what) => {
			const before = receipt.claims.find((c) => c.what === what)?.result;
			const after = again.find((c) => c.what === what)?.result;
			return before === after ? [] : [{ what, before, after }];
		});
		if (!differ.length) line(true, `重跑的结果和收据一致，共 ${whats.length} 条`);
		for (const d of differ) line(false, `${ts(SAID[d.what] ?? one(d.what))}：收据写的是${ts(d.before ? RESULT[d.before] ?? "没证明" : "没有这一条")}，重跑是${ts(d.after ? RESULT[d.after] : "没有这一条")}`);
		ok &&= !differ.length;
	}
	return ok ? 0 : 1;
}
