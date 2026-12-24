/** 没有主题键的两条记忆是否可能矛盾（M-8）。只看字面：说同一件事，却一正一反或数值不同。只提醒，不下结论 */
import { tokenize } from "./compiler.ts";

const NEGATION = /不得|不要|不能|不用|不必|不再|不允许|禁止|严禁|无需|切勿|勿|别|不|\b(?:never|no|not|don'?t|do not|must not|should not|cannot|can'?t|without|avoid|disable[ds]?|forbid(?:den)?)\b/giu;
const NUMBER = /\d+(?:\.\d+)?/g;
/** 正反各一半的说法，不带否定词也算相反 */
const OPPOSITES: readonly (readonly [RegExp, RegExp])[] = [
	[/开启|打开|启用|\benabled?\b/iu, /关闭|停用|\bdisabled?\b/iu],
	[/\btabs?\b|制表符/iu, /\bspaces?\b|空格/iu],
	[/之前|\bbefore\b/iu, /之后|\bafter\b/iu],
	[/同步(?!到|给)|\bsync(?:hronous)?\b/iu, /异步|\basync(?:hronous)?\b/iu],
];

export const MIN_SHARED = 3;
const SAME_TOPIC = 0.6;

export const topic = (text: string): Set<string> => tokenize(text.replace(NEGATION, " ").replace(NUMBER, " "));

/** 两段文字说的是不是同一件事：共有词占较短一方的比例 */
export function topicOverlap(a: string, b: string): number {
	const [x, y] = [topic(a), topic(b)];
	let shared = 0;
	for (const t of x) if (y.has(t)) shared++;
	return shared < MIN_SHARED ? 0 : shared / Math.min(x.size, y.size);
}

export type Contradiction = "negation" | "number" | "opposite";

export function contradiction(a: string, b: string): Contradiction | undefined {
	if (topicOverlap(a, b) < SAME_TOPIC) return undefined;
	const negations = (s: string): number => (s.match(NEGATION) ?? []).length;
	if (negations(a) % 2 !== negations(b) % 2) return "negation";
	const numbers = (s: string): string => [...new Set(s.match(NUMBER) ?? [])].sort().join(",");
	const [n, m] = [numbers(a), numbers(b)];
	if (n && m && n !== m) return "number";
	const flipped = OPPOSITES.some(([p, q]) => (p.test(a) && !q.test(a) && q.test(b) && !p.test(b)) || (q.test(a) && !p.test(a) && p.test(b) && !q.test(b)));
	return flipped ? "opposite" : undefined;
}

export const CONTRADICTION_TEXT: Record<Contradiction, string> = { negation: "一条肯定、一条否定", number: "数值不同", opposite: "说法相反" };
