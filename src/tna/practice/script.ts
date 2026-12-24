/**
 * 练习 agent 的剧本（纯函数）：看目标、看工作区里已经写到哪一步，决定这一轮说什么、做什么。
 * 不联网，不调用模型。策略、验收命令、diff 与审阅都是真的，只有「想」这一步是写好的。
 */
import { COUPONS_BROKEN, COUPONS_FIXED, COUPONS_NEGATIVE, EURO_FILE, EURO_FIXED, NOTES } from "./shop.ts";

export type Step = { say: string } | { read: string } | { write: string; content: string } | { bash: string };
export type Read = (path: string) => string | undefined;
export type Job = "coupons" | "euros" | "notes";
type Lang = "zh" | "en";

const zhText = (text: string): boolean => /[\u4e00-\u9fff]/.test(text);
export const langOf = (text: string): Lang => (zhText(text) ? "zh" : "en");

export const GOALS: Record<Job, Record<Lang, string>> = {
	coupons: { zh: "一个订单可以叠加多张优惠券", en: "Let shoppers combine several coupons in one order" },
	euros: { zh: "小票上的总价同时显示欧元", en: "Show the receipt total in euros as well" },
	notes: { zh: "写好 1.1 的更新日志并打上标签", en: "Write the 1.1 changelog and tag it" },
};

export const NAMES: Record<"builder" | "checker", Record<Lang, string>> = {
	builder: { zh: "练习 agent", en: "Practice agent" },
	checker: { zh: "练习验证者", en: "Practice verifier" },
};

export function jobOf(goal: string): Job | undefined {
	if (/优惠券|coupons?/i.test(goal)) return "coupons";
	if (/欧元|euros?/i.test(goal)) return "euros";
	if (/更新日志|changelog/i.test(goal)) return "notes";
	return undefined;
}

const UNKNOWN: Record<Lang, string> = {
	zh: "这是练习：里面的 agent 按写好的剧本走，只会做示例里的三件事。要它真的写代码，请在自己的仓库里运行 npx tna-cli",
	en: "This is a practice run: its agent follows a script and only knows the three sample tasks. For real work, run npx tna-cli in your own repository",
};

// ───────────────────────────── 起草与验证 ─────────────────────────────

const CRITERIA: Record<Job, Record<Lang, string[]>> = {
	coupons: { zh: ["按加入的先后，一张一张地减", "不管用了哪些券，总价都不会低于零"], en: ["Coupons are applied one after another, in the order they were added", "The total never goes below zero, whatever coupons are used"] },
	euros: { zh: ["美元总价照旧，欧元写在它后面"], en: ["The dollar total stays as it is, with euros after it"] },
	notes: { zh: ["更新日志写给顾客看，不写内部细节", "日志里的版本与标签一致"], en: ["The changelog is written for shoppers, without internal details", "The version in the changelog matches the tag"] },
};
const LIMITS: Record<Job, Record<Lang, string[]>> = {
	coupons: { zh: ["不改现有优惠券的算法"], en: ["Existing coupons keep working the way they do now"] },
	euros: { zh: ["不加新的依赖"], en: ["No new dependencies"] },
	notes: { zh: ["只改更新日志"], en: ["Only the changelog changes"] },
};

/** user 是起草器给的 JSON：目标、仓库与可用的检查 */
export function draft(user: string): object {
	const { goal, repos } = JSON.parse(user) as { goal: string; repos: { id: string; checks: { checkId: string }[] }[] };
	const lang = langOf(goal);
	const job = jobOf(goal);
	const repo = repos[0]!;
	const test = repo.checks[0];
	return {
		criteria: [
			...(test ? [{ id: "c1", text: lang === "zh" ? "原有的和新加的测试都通过" : "Existing and new tests pass", check: "machine", checkId: test.checkId, repo: repo.id }] : []),
			...(job ? CRITERIA[job][lang] : [goal]).map((text, i) => ({ id: `c${i + 2}`, text, check: "human", repo: repo.id })),
		],
		constraints: job ? LIMITS[job][lang] : [],
		budget: { timeMin: 20, costUsd: 1, interrupts: 3 }, autonomy: "L3", size: "S",
		openQuestions: job ? [] : [UNKNOWN[lang]],
		repos: [repo.id],
	};
}

const added = (text: string, needle: string): boolean => text.split("\n").some((l) => l.startsWith("+") && l.includes(needle));

/** 验证方只看得到契约与改动。这里也一样：只从改动里找那一处真的缺陷 */
export function verify(user: string): object {
	const lang = langOf(/"goal":"((?:[^"\\]|\\.)*)"/.exec(user)?.[1] ?? "");
	const say = (zh: string, en: string): string => (lang === "zh" ? zh : en);
	if (added(user, "function applyCoupons") && !added(user, "Math.max(0")) {
		return { conclusion: "fail", findings: [
			{ criterionId: "c3", severity: "blocker", text: say("总价会变成负数：10 美元的订单用 8 美元和 5 美元两张券，结果是 −3 美元。applyCoupons 没有下限，测试里也没有这种情况。", "The total can go negative: a $10.00 order with $8.00 and $5.00 coupons comes to −$3.00. applyCoupons has no lower limit, and no test covers this.") },
			{ criterionId: "c2", severity: "info", text: say("先后顺序正确，原有的 applyCoupon 没有变。", "The order is right, and the existing applyCoupon is unchanged.") },
		] };
	}
	return { conclusion: "pass", findings: [{ severity: "info", text: say("改动只涉及约定的范围，没有发现缺陷。", "The change stays within the agreed scope and no defects were found.") }] };
}

// ───────────────────────────── 执行 ─────────────────────────────

const report = (body: object): Step => ({ say: `\`\`\`tna-report\n${JSON.stringify(body)}\n\`\`\`` });
const files = (set: Record<string, string>): Step[] => Object.entries(set).map(([write, content]) => ({ write, content }));
const done = (summary: string, intent: string, set: Record<string, string>, more: object = {}): Step =>
	report({ status: "done", summary, changeGroups: [{ intent, summary, files: Object.keys(set) }], ...more });

export function perform(prompt: string, read: Read): Step[] {
	const goal = /^目标：(.*)$/m.exec(prompt)?.[1] ?? "";
	const lang = langOf(goal);
	const say = (zh: string, en: string): string => (lang === "zh" ? zh : en);
	const idle = (): Step[] => [report({ status: "done", summary: say("剧本到这里就演完了，没有再改动。可以接受，也可以试试别的任务", "The script ends here, so nothing else changed. Accept it, or try another task") })];
	switch (jobOf(goal)) {
		case "coupons": {
			const code = read("src/cart.js") ?? "";
			const intent = say("叠加优惠券", "Combine coupons");
			if (!code.includes("applyCoupons")) {
				return [
					{ say: say("先看看购物车现在怎么算。", "Let me see how the cart works now.") }, { read: "src/cart.js" }, { read: "test/cart.test.js" },
					{ say: say("把 applyCoupon 改成接受一组优惠券。", "I'll turn applyCoupon into a function that takes a list.") },
					...files(COUPONS_BROKEN),
					done(say("做完了：可以叠加任意多张优惠券，测试全部通过", "Done. Any number of coupons can be combined, and all tests pass"), intent, COUPONS_BROKEN),
				];
			}
			if (!code.includes("function applyCoupon(")) {
				return [
					{ say: say("测试没过：别处还在用 applyCoupon，我把它改名了。放回去，另加一个函数。", "The tests failed: applyCoupon is still used elsewhere and I had renamed it. I'll put it back and add a second function.") },
					...files(COUPONS_NEGATIVE), { bash: "npm test" },
					done(say("做完了：保留 applyCoupon，新增 applyCoupons，并补了测试", "Done. applyCoupon is back, applyCoupons is new, and it has tests"), intent, COUPONS_NEGATIVE, {
						tradeoffs: [say("按加入的先后计算，不去找最省钱的组合", "Coupons apply in the order added; it doesn't look for the cheapest combination")],
					}),
				];
			}
			if (code.includes("Math.max(0")) return idle();
			return [
				{ say: say("说得对，两张大额券会减过头。加上下限，再补一条测试。", "Right, two large coupons take off too much. I'll add a lower limit and a test for it.") },
				...files(COUPONS_FIXED), { bash: "npm test" },
				done(say("总价最低为零，并补了对应的测试", "The total now stops at zero, with a test for it"), intent, COUPONS_FIXED, {
					uncertainties: [say("券面没用完的部分直接作废，没有提示顾客", "The unused part of a coupon is lost, and shoppers aren't told")],
				}),
			];
		}
		case "euros": {
			const choice = /^选择：(.*)$/m.exec(prompt)?.[1];
			if (read("src/rates.js") !== undefined) return idle();
			if (choice === undefined) {
				return [{ read: "src/receipt.js" }, report({
					status: "decision", summary: say("汇率从哪来，要你来定", "Where the exchange rate comes from is your call"),
					decision: {
						question: say("欧元汇率从哪来？", "Where should the euro rate come from?"),
						options: [
							{ label: say("写死在代码里", "A fixed rate in the code"), consequence: say("最简单，今天就能用；汇率变了要记得手动改", "Simplest and ready today, but someone has to remember to update it") },
							{ label: say("读一个每晚更新的文件", "A file updated every night"), consequence: say("总是接近当天的汇率；要多维护一个定时任务", "Always close to the day's rate, but you have a nightly job to look after") },
						],
						recommended: 0,
					},
				})];
			}
			const set = /文件|file/i.test(choice) ? EURO_FILE : EURO_FIXED;
			return [
				{ say: say(`好，按你选的做：${choice}。`, `Going with your choice: ${choice}.`) }, ...files(set), { bash: "npm test" },
				done(say("小票总价后面加上了欧元", "The receipt total now shows euros as well"), say("欧元总价", "Euro total"), set, { uncertainties: [say("没有考虑四舍五入到 5 分的地区", "Regions that round cash to 5 cents aren't handled")] }),
			];
		}
		case "notes": {
			if (read("CHANGELOG.md")?.includes("1.1.0")) return idle();
			return [
				{ read: "CHANGELOG.md" }, ...files(NOTES),
				{ say: say("写好了。接着打标签，这一步要你批准。", "Written. Next is the tag, which needs your approval.") }, { bash: "git tag v1.1.0" },
				done(say("更新日志写好了；标签按你的答复处理", "The changelog is written; the tag followed your answer"), say("更新日志", "Changelog"), NOTES),
			];
		}
		default: return [report({ status: "blocked", summary: UNKNOWN[lang], practiceOnly: true })];
	}
}
