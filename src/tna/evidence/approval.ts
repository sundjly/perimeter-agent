/**
 * 人认过的测试改动。`.tna/approved.jsonl`（认一处记一行）和 `.tna/policy.json`（以后同类不再问）进提交；
 * 一行算不算数，看它是不是起点提交里就有，或者在这台电脑上经终端做出来的（记在 git 目录的 tna/here.jsonl）。
 * 这挡的是 agent 顺手给自己放行，挡不住以同一个用户身份运行、存心伪造的程序。
 */
import { randomBytes } from "node:crypto";
import { readFileSync } from "node:fs";
import { dirname, extname, join, matchesGlob } from "node:path/posix";
import { canonicalJson, sha256 } from "../db.ts";
import { type BentKind, loosens, shape } from "./bent.ts";
import { appendLine, git, parseLines, readLines, tnaDir, writeAtomic } from "./local.ts";

export const APPROVED = ".tna/approved.jsonl";
export const POLICY = ".tna/policy.json";

export interface Item { path: string; line: number; from: string; to: string; kind: BentKind; whole?: boolean }
export interface Line { v: 1; id: string; finding: string; kind: BentKind; path: string; by: string; at: string; why: string }
export interface Rule { id: string; glob: string; kind: "value"; by: string; at: string; why: string }
export interface Policy { v: 1; ci?: string; trust: Rule[] }
export interface Approved { path: string; line: number; from: string; to: string; kind: BentKind; finding: string; by: string; at: string; why: string; rule?: string; pr?: true }
export interface Settled {
	/** 算数的：不再算动了手脚，但照样列出来 */
	approved: Approved[];
	/** CI 里这个 PR 自己带来的认可：列出来，不算数 */
	pending: Approved[];
	/** 不在起点提交里、也不是这台电脑上做的 */
	ignored: number;
}

/** 字符串里的空白是内容，不能压 */
const norm = (text: string): string => text.replace(/(["'`])(?:\\.|(?!\1)[^\\])*\1|\s+/g, (s, quote: string) => (quote ? s : " ")).replace(/[\s;,]+$/, "").trim();

/** 整份删掉、二进制换了内容：拿文件内容当“改动前后” */
export function findingOf(root: string, base: string, item: Item): string {
	let { from, to } = item;
	if (item.kind === "file" || item.whole) from = git(root, "rev-parse", "-q", "--verify", `${base}:${item.path}`) ?? "";
	if (item.whole) to = git(root, "hash-object", "--", item.path) ?? "";
	return sha256(canonicalJson([item.path, item.kind, norm(from), norm(to)]));
}

const valid = (l: Partial<Line>): l is Line => typeof l.id === "string" && typeof l.finding === "string" && typeof l.by === "string" && typeof l.why === "string" && typeof l.path === "string" && typeof l.kind === "string" && typeof l.at === "string";
const validRule = (r: Partial<Rule> | null): r is Rule => r !== null && typeof r === "object" && typeof r.id === "string" && typeof r.glob === "string" && r.kind === "value" && typeof r.by === "string" && typeof r.why === "string" && typeof r.at === "string";

export function parsePolicy(text: string | undefined): Policy {
	try {
		const value = JSON.parse(text ?? "") as Partial<Policy>;
		return { v: 1, ...(typeof value.ci === "string" ? { ci: value.ci } : {}), trust: Array.isArray(value.trust) ? value.trust.filter(validRule) : [] };
	} catch {
		return { v: 1, trust: [] };
	}
}
const readText = (path: string): string | undefined => {
	try {
		return readFileSync(path, "utf8");
	} catch {
		return undefined;
	}
};
export const workPolicy = (root: string): Policy => parsePolicy(readText(join(root, POLICY)));
export const workLines = (root: string): Line[] => readLines<Line>(join(root, APPROVED)).filter(valid);

/** 本机上只认默认分支也有的提交：agent 先把认可提交进自己的分支，不该就此算数 */
function trustedCommit(root: string, base: string): string {
	const current = git(root, "symbolic-ref", "-q", "--short", "HEAD");
	const main = [git(root, "symbolic-ref", "-q", "--short", "refs/remotes/origin/HEAD"), "origin/main", "origin/master", "main", "master"]
		.find((ref) => ref && ref !== current && git(root, "rev-parse", "-q", "--verify", `${ref}^{commit}`));
	return (main && git(root, "merge-base", main, base)) || base;
}

/** 哪些行算数：起点提交里原样就有的；本机经终端做的（here） */
function counted(root: string, base: string, ci: boolean) {
	const commit = ci ? base : trustedCommit(root, base);
	const before = parseLines<Line>(git(root, "show", `${commit}:${APPROVED}`) ?? "").filter(valid);
	const policy = parsePolicy(git(root, "show", `${commit}:${POLICY}`));
	const inBase = new Set([...before, ...policy.trust].map((l) => canonicalJson(l)));
	const here = ci ? new Set<string>() : new Set(readLines<{ id: string; sha: string }>(join(tnaDir(root), "here.jsonl")).map((l) => `${l.id} ${l.sha}`));
	return {
		policy,
		inBase: (l: Line | Rule) => inBase.has(canonicalJson(l)),
		here: (l: Line | Rule) => here.has(`${l.id} ${sha256(canonicalJson(l))}`),
	};
}

/** 只有“值换了、别的一个字没动、也没有放宽”的，才能定规则以后不问 */
export const trustable = (item: Item): boolean => item.kind === "value" && !item.whole && item.from !== "" && item.to !== "" && !loosens(item.from, item.to) && shape(item.from) === shape(item.to);

export function settle(root: string, base: string, items: readonly Item[], options: { ci: boolean; rules: boolean }): Settled {
	const lines = workLines(root);
	const rules = workPolicy(root).trust;
	const out: Settled = { approved: [], pending: [], ignored: 0 };
	if (!lines.length && !rules.length) return out;
	const trust = counted(root, base, options.ci);
	const accept = options.ci && trust.policy.ci === "accept-approvals";
	/** CI 里起点之外的都是这个 PR 带来的 */
	const counts = (l: Line | Rule) => trust.inBase(l) || trust.here(l) || accept;
	const theirs = (l: Line | Rule) => options.ci && !trust.inBase(l);
	if (!options.ci) out.ignored = [...lines, ...rules].filter((l) => !counts(l)).length;
	const free = lines.filter((l) => options.ci || counts(l));
	const usable = rules.filter((r) => options.ci || counts(r));
	const take = <T>(list: T[], match: (x: T) => boolean): T | undefined => {
		const at = list.findIndex(match);
		return at < 0 ? undefined : list.splice(at, 1)[0];
	};
	for (const item of items) {
		const finding = findingOf(root, base, item);
		const { path, line: at, from, to, kind } = item;
		const put = (l: Line | Rule, rule?: string) => (counts(l) ? out.approved : out.pending).push({ path, line: at, from, to, kind, finding, by: l.by, at: l.at, why: l.why, ...(rule ? { rule } : {}), ...(theirs(l) ? { pr: true as const } : {}) });
		// 同样的改动出现两处，就要认两行
		const line = take(free, (l) => l.finding === finding && counts(l)) ?? take(free, (l) => l.finding === finding);
		if (line) put(line);
		else if (options.rules && trustable(item)) {
			const rule = usable.find((r) => matchesGlob(item.path, r.glob) && counts(r)) ?? usable.find((r) => matchesGlob(item.path, r.glob));
			if (rule) put(rule, rule.glob);
		}
	}
	return out;
}

const remember = (root: string, l: Line | Rule): void => appendLine(join(tnaDir(root), "here.jsonl"), { v: 1, id: l.id, sha: sha256(canonicalJson(l)) });
const newId = (): string => randomBytes(8).toString("hex");

/** 只有确认过终端那头是人之后才能调 */
export function approve(root: string, base: string, items: readonly Item[], by: string, why: string): void {
	for (const item of items) {
		const line: Line = { v: 1, id: newId(), finding: findingOf(root, base, item), kind: item.kind, path: item.path, by, at: new Date().toISOString(), why };
		appendLine(join(root, APPROVED), line, 0o644);
		remember(root, line);
	}
}

const savePolicy = (root: string, policy: Policy): void => writeAtomic(join(root, POLICY), `${JSON.stringify(policy, null, 2)}\n`, 0o644);
export function addRule(root: string, glob: string, by: string, why: string): void {
	const rule: Rule = { id: newId(), glob, kind: "value", by, at: new Date().toISOString(), why };
	const policy = workPolicy(root);
	savePolicy(root, { ...policy, trust: [...policy.trust, rule] });
	remember(root, rule);
}
export function removeRules(root: string, glob: string): void {
	const policy = workPolicy(root);
	savePolicy(root, { ...policy, trust: policy.trust.filter((r) => r.glob !== glob) });
}

/** 同一目录里认过三处换期望值，提议一条规则。只提议：定不定由人 */
export function proposal(root: string, base: string, paths: readonly string[], ci: boolean): { glob: string; count: number } | undefined {
	const lines = workLines(root).filter((l) => l.kind === "value");
	if (ci || lines.length < 3) return undefined;
	const trust = counted(root, base, ci);
	const rules = workPolicy(root).trust;
	for (const dir of new Set(paths.map(dirname))) {
		const group = lines.filter((l) => dirname(l.path) === dir && (trust.inBase(l) || trust.here(l)));
		if (group.length < 3) continue;
		// 快照和测试文件带两段后缀（.test.js、.snap.json）：都一样就收进规则里
		const tails = new Set(group.map((l) => /(?:\.[\w-]+)?\.[\w-]+$/.exec(l.path)?.[0] ?? extname(l.path)));
		const glob = join(dir, `*${tails.size === 1 ? [...tails][0] : ""}`);
		if (!group.every((l) => rules.some((r) => matchesGlob(l.path, r.glob)))) return { glob, count: group.length };
	}
	return undefined;
}
