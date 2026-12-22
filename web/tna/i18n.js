/**
 * 中英文切换。代码里直接写中文原文：tr`已等 ${n} 分钟`，英文在词典里按原文查；
 * 没译到的照原文显示，不会变成空白或编号。漏译由 tests/tna-web-i18n.test.ts 拦下。
 */
import { SERVER_EN, UI_EN } from "./locale-en.js";

const CJK = /[\u3000-\u303f\u4e00-\u9fff\uff00-\uffef]/;
const MONTHS = ["Jan", "Feb", "Mar", "Apr", "May", "Jun", "Jul", "Aug", "Sep", "Oct", "Nov", "Dec"];
const own = (table, key) => (Object.hasOwn(table, key) ? table[key] : undefined);

let lang = "zh";
const listeners = [];

export const currentLang = () => lang;
export const onLang = (fn) => listeners.push(fn);
export const resolveLang = (choice, preferred = "") => (choice === "zh" || choice === "en" ? choice : /^zh\b/i.test(preferred) ? "zh" : "en");
export function setLang(next) {
	if (next === lang) return;
	lang = next;
	for (const fn of listeners) fn(lang);
}

/** {0} 是值；{0|task|tasks} 按数量选词；{0|month} 是月份缩写 */
function fill(pattern, args) {
	return pattern.replace(/\{(\d+)(?:\|([^}|]*)(?:\|([^}]*))?)?\}/g, (_, i, one, many) => {
		const value = args[Number(i)];
		if (one === undefined) return String(value);
		if (one === "month") return MONTHS[Number(value) - 1] ?? String(value);
		return Number(value) === 1 ? one : many;
	});
}

const keys = new WeakMap();
/** 界面文案的标签函数 */
export function tr(strings, ...args) {
	const plain = () => strings.reduce((out, s, i) => `${out}${args[i - 1]}${s}`);
	if (lang === "zh") return plain();
	let key = keys.get(strings);
	if (key === undefined) keys.set(strings, (key = strings.reduce((out, s, i) => `${out}{${i - 1}}${s}`)));
	const found = own(UI_EN, key);
	return found === undefined ? plain() : fill(found, args);
}

/** 模块顶层的文案表在选定语言之前就建好了，所以取用时才翻译。函数和不含中文的值原样保留 */
export function labels(source) {
	const out = Array.isArray(source) ? [] : {};
	for (const [key, value] of Object.entries(source)) {
		if (typeof value === "string" && CJK.test(value)) {
			Object.defineProperty(out, key, { enumerable: true, configurable: true, get: () => (lang === "zh" ? value : own(UI_EN, value) ?? value) });
		} else out[key] = value && typeof value === "object" ? labels(value) : value;
	}
	return out;
}

/** 语言名各用自己的写法，看不懂当前语言的人也找得到；所以「中文」不在词典里 */
export const LANGS = labels({ auto: "跟随系统", zh: "中文", en: "English" });

let patterns;
function compile() {
	return Object.entries(SERVER_EN).filter(([key]) => /\{\d+\}/.test(key)).map(([key, en]) => {
		const parts = key.split(/\{\d+\}/);
		const longest = [...parts].sort((a, b) => b.length - a.length)[0];
		const order = [...key.matchAll(/\{(\d+)\}/g)].map((m) => Number(m[1]));
		const body = parts.map((p) => p.replace(/[.*+?^${}()|[\]\\]/g, "\\$&")).join("([\\s\\S]*?)");
		return { re: new RegExp(`^${body}$`), longest, order, en, weight: parts.join("").replace(/\s/g, "").length };
	}).sort((a, b) => b.weight - a.weight);
}

const CACHE_MAX = 2000;
/** 固定部分太短的句式（如「{0}通过」）容易撞上人写的话：空里填的也得认得才算 */
const WEAK = 4;
const cache = new Map();

const exact = (text) => own(SERVER_EN, text) ?? own(UI_EN, text);

/** 套得进某个句式 */
function byPattern(text) {
	for (const { re, longest, order, en, weight } of (patterns ??= compile())) {
		const m = text.includes(longest) && re.exec(text);
		if (!m) continue;
		const found = m.slice(1).map(lookup);
		if (weight < WEAK && found.includes(undefined)) continue;
		const args = [];
		order.forEach((slot, i) => (args[slot] = found[i] ?? m[i + 1]));
		return fill(en, args);
	}
	return undefined;
}

/** 服务端把几句拼成一句时用的分隔符。每一段都认得才翻：半中半英比全中文更难读 */
function byParts(text) {
	for (const [mark, joiner] of [["；", "; "], ["，", ", "], ["、", ", "]]) {
		const parts = text.split(mark);
		if (parts.length < 2) continue;
		const out = [];
		for (let i = 0; i < parts.length;) {
			let end = i + 1;
			let found = lookup(parts[i]);
			// 有的句子自己就带这个标点：往后多接几段再认
			for (; found === undefined && end < Math.min(parts.length, i + 4);) found = exact(parts.slice(i, ++end).join(mark));
			if (found === undefined) break;
			out.push(found);
			i = end;
			if (i === parts.length) return out.join(joiner);
		}
	}
	return undefined;
}

/** 「标题：内容」和「正文（补充）」：前半句认得就行，后半句多半是名字、路径或人写的话 */
function byShape(text) {
	// 正文自己也可能带括号：先从第一个括号拆，认不出再从最后一个拆
	for (const re of [/^([^（]+)（([\s\S]+)）$/, /^([\s\S]+)（([^（]+)）$/]) {
		const noted = re.exec(text);
		const head = noted && lookup(noted[1]);
		if (head) return `${head} (${lookup(noted[2]) ?? noted[2]})`;
	}
	const at = text.indexOf("：");
	const title = at > 0 && own(SERVER_EN, text.slice(0, at));
	return title ? `${title}: ${lookup(text.slice(at + 1)) ?? text.slice(at + 1)}` : undefined;
}

function lookup(text) {
	return CJK.test(text) ? exact(text) ?? byParts(text) ?? byPattern(text) ?? byShape(text) : text;
}

/** 不看当前语言，译成英文；认不出的原样返回。给要发到外部系统的文字用 */
export const toEnglish = (text) => lookup(text) ?? text;

/**
 * 服务端生成的文案（错误、风险原因、收件箱标题、事件里的说明……）。
 * 事件日志只追加，存着的中文不能改写，所以在显示时翻译；人和 agent 写的内容认不出来，原样返回。
 */
export function ts(text) {
	if (lang === "zh" || typeof text !== "string" || !CJK.test(text)) return text;
	let out = cache.get(text);
	if (out === undefined) {
		if (cache.size >= CACHE_MAX) cache.clear();
		cache.set(text, (out = lookup(text) ?? text));
	}
	return out;
}

/** 页面里写死的文案：记住原文，换语言时整批改写 */
export function bindStatic(root) {
	const PROPS = ["ariaLabel", "title", "placeholder"];
	const slots = [];
	const walker = document.createTreeWalker(root, NodeFilter.SHOW_ELEMENT | NodeFilter.SHOW_TEXT);
	for (let node = walker.currentNode; node; node = walker.nextNode()) {
		if (node.nodeType === Node.TEXT_NODE) {
			if (CJK.test(node.data) && !node.parentElement?.closest("script, [lang]:not(html)")) slots.push([node, "data", node.data]);
		} else for (const prop of PROPS) if (typeof node[prop] === "string" && CJK.test(node[prop])) slots.push([node, prop, node[prop]]);
	}
	const apply = () => {
		for (const [node, prop, source] of slots) node[prop] = lang === "zh" ? source : own(UI_EN, source.trim()) ?? source;
	};
	onLang(apply);
	apply();
}
