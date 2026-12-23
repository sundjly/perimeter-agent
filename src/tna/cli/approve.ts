/** 认可与规则：都是人的事。只在两头都是终端时做，做之前让人看清要认的是什么。没有任何旗标或环境变量能跳过 */
import { createInterface } from "node:readline/promises";
import { ts } from "../../../web/tna/i18n.js";
import { addRule, approve, removeRules, workPolicy } from "../evidence/approval.ts";
import { git } from "../evidence/local.ts";
import { approvable, CheckProblem, type CheckReport, everySpot, one } from "./check.ts";
import { bold, clean } from "./render.ts";

export function needTerminal(): void {
	if (!process.stdin.isTTY || !process.stdout.isTTY) throw new CheckProblem("认可和定规则要人在终端里做：这里的输入或输出不是终端（agent 运行命令时就是这样）");
}

async function ask(question: string): Promise<string> {
	const io = createInterface({ input: process.stdin, output: process.stdout });
	// 输入被关掉时 question 不会结束
	const closed = new Promise<string>((done) => io.once("close", () => done("")));
	try {
		return (await Promise.race([io.question(`  ${ts(question)} `), closed])).trim();
	} finally {
		io.close();
	}
}
const yes = async (question: string): Promise<boolean> => /^(?:y|yes)$/i.test(await ask(`${ts(question)} [y/N]`));

async function who(root: string): Promise<string> {
	const name = git(root, "config", "user.name") || await ask("记下是谁认的。你的名字：");
	if (!name) throw new CheckProblem("没有名字，没有记下任何东西");
	return clean(name);
}

/** 返回有没有记下东西 */
export async function approveShown(root: string, report: CheckReport, why: string): Promise<boolean> {
	const items = approvable(report);
	if (!items.length) return console.log(`\n  ${ts("没有要认的测试改动")}`), false;
	const by = await who(root);
	console.log(`\n  ${bold(ts(`要认下这 ${items.length} 处测试改动：`))}\n${everySpot(items).join("\n")}\n`);
	if (!await yes(`以 ${by} 的名义认下，理由是“${one(why)}”？`)) return console.log(`  ${ts("没有记下任何东西")}`), false;
	approve(root, report.commit!, items, by, why);
	return true;
}

const NEVER: Record<string, string> = {
	skipped: "跳过的测试不能定规则放行：它让一条检查整个不再发生", file: "删掉的测试文件不能定规则放行：里面的检查整个没了",
	removed: "删掉的断言不能定规则放行：少查一样东西，每一次都要有人看", fail: "通不过的测试不能定规则放行",
};

export async function trust(root: string, spec: string): Promise<void> {
	needTerminal();
	const [, glob, kind] = /^(.+):(\w+)$/.exec(spec) ?? [];
	if (!glob || !kind) throw new CheckProblem("写成 --trust '<路径模式>:value'");
	if (kind !== "value") throw new CheckProblem(NEVER[kind] ?? "只有换期望值（value）能定规则");
	const by = await who(root);
	console.log(`\n  ${ts(`以后 ${one(glob)} 里只换了期望值、别的没动也没放宽的改动不再问，但照样列出来。`)}`);
	const why = await ask("为什么可以：");
	if (!why || !await yes(`以 ${by} 的名义定下这条规则？`)) return console.log(`  ${ts("没有记下任何东西")}`);
	addRule(root, glob, by, why);
	console.log(`  ${ts("已写进 .tna/policy.json，提交它才对别人生效")}`);
}

export async function untrust(root: string, spec: string): Promise<void> {
	needTerminal();
	const glob = spec.replace(/:value$/, "");
	const rules = workPolicy(root).trust.filter((r) => r.glob === glob);
	if (!rules.length) throw new CheckProblem(`没有这条规则：${glob}`);
	for (const r of rules) console.log(`  ${one(r.glob)}  ${one(r.by)}  ${one(r.why)}`);
	if (!await yes("去掉它？")) return console.log(`  ${ts("规则原样没动")}`);
	removeRules(root, glob);
	console.log(`  ${ts("已去掉")}`);
}
