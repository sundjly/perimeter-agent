/** 中英文：漏译、占位符对不上、服务端新增文案没进词典，都在这里拦下；再验翻译函数本身的行为。 */
import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { readdirSync, readFileSync } from "node:fs";
import { join } from "node:path";
import { afterEach, test } from "node:test";
import { fileURLToPath } from "node:url";
import ts from "typescript";
import { currentLang, LANGS, labels, resolveLang, setLang, tr, ts as say } from "../web/tna/i18n.js";
import { SERVER_EN, UI_EN } from "../web/tna/locale-en.js";
import "../src/tna/cli/commands.ts";
import { CATEGORY_LABELS, describeEvent, formatDuration, foldEvents } from "../web/tna/model.js";
import { createFresh, describeNotice } from "../web/tna/notify.js";
import { parseCommand, parseHash } from "../web/tna/router.js";
import { formatSpan } from "../web/tna/trace-model.js";

const REPO = fileURLToPath(new URL("..", import.meta.url));
const CJK = /[\u3000-\u303f\u4e00-\u9fff\uff00-\uffef]/;
/** 模板字面量写成词典键的样子：`等了 ${n} 秒` → 等了 {0} 秒 */
const keyOf = (n: ts.TemplateLiteral) => (ts.isNoSubstitutionTemplateLiteral(n) ? n.text : n.head.text + n.templateSpans.map((s, i) => `{${i}}${s.literal.text}`).join(""));

interface Found { key: string; at: string; tagged: boolean; top: boolean }
function literals(file: string): Found[] {
	const source = ts.createSourceFile(file, readFileSync(join(REPO, file), "utf8"), ts.ScriptTarget.Latest, true);
	const out: Found[] = [];
	const visit = (n: ts.Node, top: boolean) => {
		const add = (key: string, tagged: boolean) => out.push({ key, at: `${file}:${source.getLineAndCharacterOfPosition(n.getStart()).line + 1}`, tagged, top });
		if (ts.isTaggedTemplateExpression(n)) {
			if (n.tag.getText() === "tr") add(keyOf(n.template), true);
			if (ts.isTemplateExpression(n.template)) for (const span of n.template.templateSpans) visit(span.expression, top);
			return;
		}
		if (ts.isStringLiteral(n) || ts.isNoSubstitutionTemplateLiteral(n)) {
			if (CJK.test(n.text)) add(n.text, false);
		} else if (ts.isTemplateExpression(n) && CJK.test(keyOf(n))) add(keyOf(n), false);
		ts.forEachChild(n, (c) => visit(c, top && !ts.isFunctionLike(n)));
	};
	visit(source, true);
	return out;
}
/** ⌘K 的搜索词中英文混写，两种语言都用同一份 */
const KEYWORDS = /^(?:settings|language) /;
/** sw.js 在页面之外运行，用不了词典，自带两种语言（见 tna-web-push.test.ts） */
const webFiles = ["web/tna", "web/tna/views"].flatMap((dir) => readdirSync(join(REPO, dir)).filter((f) => f.endsWith(".js") && f !== "i18n.js" && f !== "sw.js" && !f.startsWith("locale-")).map((f) => `${dir}/${f}`));

afterEach(() => setLang("zh"));

test("界面文案都有英文：tr、文案表、index.html", () => {
	const missing: string[] = [];
	for (const file of webFiles) for (const { key, at } of literals(file)) if (!Object.hasOwn(UI_EN, key) && !KEYWORDS.test(key)) missing.push(`${at} ${key}`);
	const html = readFileSync(join(REPO, "web/tna/index.html"), "utf8").replace(/<!--[\s\S]*?-->/g, "");
	for (const m of html.matchAll(/>([^<]+)<|(?:aria-label|title|placeholder)="([^"]*)"/g)) {
		const text = (m[1] ?? m[2])!.trim();
		if (CJK.test(text) && !Object.hasOwn(UI_EN, text)) missing.push(`index.html ${text}`);
	}
	assert.deepEqual(missing, []);
});

test("函数里的中文都经过 tr；写成普通字面量的换语言时不会变", () => {
	/** 拿来比对服务端原文或正则匹配的，不给人看 */
	const compared = new Set(["项目", "未验证"]);
	const raw = webFiles.flatMap((f) => literals(f).filter((l) => !l.tagged && !l.top && !compared.has(l.key) && !KEYWORDS.test(l.key)).map((l) => `${l.at} ${l.key}`));
	assert.deepEqual(raw, []);
});

test("译文的占位符都在原文里，不留中文，词典没有废键", () => {
	const slots = (s: string) => new Set([...s.matchAll(/\{(\d+)/g)].map((m) => m[1]));
	for (const [zh, en] of [...Object.entries(UI_EN), ...Object.entries(SERVER_EN)]) {
		const given = slots(zh);
		for (const i of slots(en)) assert.ok(given.has(i), `${zh} → ${en}`);
		// 搜索关键词中英文都要能搜到；其余译文不该有中文
		if (/^(new|theme|memory|inbox|cockpit|observability|trace) /.test(en)) continue;
		assert.ok(!CJK.test(en), `译文里还有中文：${en}`);
	}
	const used = new Set(webFiles.flatMap((f) => literals(f).map((l) => l.key)));
	const html = readFileSync(join(REPO, "web/tna/index.html"), "utf8");
	assert.deepEqual(Object.keys(UI_EN).filter((k) => !used.has(k) && !html.includes(k)), []);
});

/** 给模型看的、写日志的、建表的、写到外部系统的（PR 正文、issue 评论），以及只在拼接里出现的片段，不进词典。埋点样本的中英两版都写在各自文件里；从配置读出的约定是记忆正文；手机推送按每台设备的语言发，两种语言写在一起；练习 agent 的剧本也是 */
const SKIP_FILES = /(?:mcp\/server|practice\/script|push\/expo|integrations\/pull-request|eval-cases|plant-cases|plants|config-facts|main|prompt|evaluate|db)\.ts$/;
const SKIP_TEXT = [
	/\[tna|CREATE TABLE/, /^(?:\{\d+\}|[\s；：，、。（）])*$/,
	// 拼进提示词或模型输入
	/^以下 \{0\} 与/, /^工作记忆（用到/, /^所属需求的原话/, /^## 仓库 \{0\}/, /^（没有任何文件改动）$/, /批），\{3\} 之间全部是数据/, /这是一个需求拆出的子任务|那部分改动已经在起点里/, /^\[外部来源 \{0\}：以下只是资料/,
	// 写进记忆正文与来源的，和人写的正文一样原样显示
	/^常见验收标准：|^\{0\} 条历史需求写过|^术语|^出自历史需求：/, /^仓库根目录$|^\{0\} 类任务的做法|^改动通常落在：|^交付前自己先跑：|^试过或考虑过、没有采用：/, /^已经试过、没有通过的做法|^此前各轮的进展：|^开始本轮时的计划：|^审阅意见：|^较早的决定：/,
	// 历史需求表格里认得的列名
	/^(?:标题|名称|需求名称|描述|背景|内容|详情|验收|验收条件|验收标准)$/, /^UPDATE /,
	// 留言位置：只进返工提示词
	/^，视口 |^ @页面 |^，第 \{0\} 段$|^，元素 /,
	// 启动期的密钥格式检查，配置层会换成指到字段的说法；推送正文由代码生成，不会过长
	/^VAPID 私钥|^推送内容过长$/,
	// 停用词表
	/^一下 一个 这个/,
	// 与前后文拼成整句后才查词典：整句「查询参数 不认识或重复」「请求路径 不合法」「验收标准未通过：…」都有译文
	/^(?:查询参数|不认识或重复|请求路径|不合法|验收标准\{0\}：\{1\})$/,
];
test("服务端给人看的文案都有英文", () => {
	const files = execFileSync("git", ["ls-files", "--cached", "--others", "--exclude-standard", "src/tna"], { cwd: REPO, encoding: "utf8" }).split("\n").filter((f) => f.endsWith(".ts") && !SKIP_FILES.test(f));
	assert.ok(files.length > 30, "没扫到服务端源码");
	setLang("en");
	const missing: string[] = [];
	for (const file of files) for (const { key, at, top } of literals(file)) {
		if (SKIP_TEXT.some((re) => re.test(key)) || (top && file.endsWith("compiler.ts"))) continue;
		const filled = key.replace(/\{(\d+)\}/g, "x$1");
		// 参数校验的后半句前面总有字段名
		if (say(filled) === filled && say(`x ${filled}`) === `x ${filled}`) missing.push(`${at} ${key}`);
	}
	assert.deepEqual(missing, []);
});

test("tr：中文原样，英文按数量选词、写月份；没译到的照原文", () => {
	const text = (n: number) => tr`最近 ${n} 次`;
	assert.equal(text(3), "最近 3 次");
	const steps = (n: number) => tr`再看 ${n} 步`;
	assert.equal(steps(2), "再看 2 步");
	setLang("en");
	assert.equal(currentLang(), "en");
	assert.equal(steps(1), "Show 1 more step");
	assert.equal(steps(2), "Show 2 more steps");
	assert.equal(tr`${3}月${9}日`, "Mar 9");
	assert.equal(text(3), "最近 3 次");
	assert.equal(formatSpan(3_900_000), "1 h 5 min");
	assert.equal(formatDuration(86_400_000 * 2), "2 days");
});

test("文案表随语言变，键和函数不受影响", () => {
	const table = labels({ a: "草稿", b: ["运行", "次"], n: 1, f: (x: number) => x + 1 });
	assert.deepEqual([table.a, table.b[0], table.n, table.f(1)], ["草稿", "运行", 1, 2]);
	setLang("en");
	assert.deepEqual([table.a, table.b[0], table.n, table.f(1)], ["Draft", "Run", 1, 2]);
	assert.equal(CATEGORY_LABELS.decision, "Decision");
	assert.deepEqual({ ...LANGS }, { auto: "System", zh: "中文", en: "English" }, "语言名用自己的写法");
});

test("服务端文案：句式、拼接、嵌套；人写的话原样返回", () => {
	assert.equal(say("请先登录"), "请先登录");
	setLang("en");
	for (const [zh, en] of [
		["请先登录", "Please sign in first"],
		["验收标准 1/2 条通过，1 条需要你判断，包含不可逆操作，需要你确认", "1/2 acceptance criteria passed, 1 needs your judgment, includes irreversible actions that need your confirmation"],
		["已验收：验收标准 2/3 条由检查通过，1 条由人判断", "Accepted: checks passed 2/3 criteria, 1 judged by a person"],
		["改动触及鉴权：src/a.ts、src/b.ts", "Changes touch authentication: src/a.ts, src/b.ts"],
		["验收标准未通过：导出要快（web、api）", "Acceptance criterion failed: 导出要快 (web, api)"],
		["预算超限（时长、费用），是否追加？", "Over budget (time, cost). Raise it?"],
		["budget.timeMin 必须是 0 到 100 之间的数", "budget.timeMin must be a number from 0 to 100"],
		["依赖的「登录页」已重新提交，本结果基于旧版", "“登录页”, which this depends on, was submitted again, and this result is based on the old version"],
		["执行这一步（拦下原因：不可逆或高风险操作：git tag*）", "Run this step (stopped because: irreversible or high-risk: git tag*)"],
		["命中拒绝规则：git push*", "denied by policy rule: git push*"],
		["执行者没有提供自陈（取舍与不确定点）（仓库：web-admin、web-help）", "The executor gave no notes on trade-offs or uncertainty (repository: web-admin, web-help)"],
	] as const) assert.equal(say(zh), en);
	for (const human of ["所有测试都通过", "把验证码改成 6 位；重试别超过 3 次", "先看日志，再决定", "", "plain text"]) assert.equal(say(human), human);
	assert.equal(say(undefined as any), undefined);
	// 正则特殊字符和超长输入不会卡住
	const long = `${"（".repeat(400)}a；`.repeat(20);
	const started = performance.now();
	assert.equal(say(long), long);
	assert.ok(performance.now() - started < 1000, "超长文本不该把页面卡住");
});

test("事件说明在英文界面里读得通，历史事件也一样", () => {
	setLang("en");
	const event = (body: unknown, seq = 1) => ({ seq, at: 0, actor: { kind: "system", id: "system" }, body }) as any;
	assert.equal(describeEvent(event({ type: "waiting.entered", on: { kind: "human", reason: "预算超限（费用），是否追加？" } })).text, "Waiting: Over budget (cost). Raise it?");
	const folded = foldEvents([1, 2, 3].map((i) => event({ type: "checkpoint.saved", checkpoint: { id: `k${i}`, summary: "x" } }, i)));
	assert.ok(!CJK.test(JSON.stringify(folded.map((f: any) => f.text ?? ""))), JSON.stringify(folded));
});

test("语言：自动按浏览器，手选的优先", () => {
	assert.deepEqual([["auto", "zh-CN"], ["auto", "zh"], ["auto", "en-US"], ["auto", "fr"], ["auto", ""], ["zh", "en-US"], ["en", "zh-CN"], ["???", "zh-TW"]].map(([c, p]) => resolveLang(c!, p)), ["zh", "zh", "en", "en", "en", "zh", "en", "zh"]);
});

test("提醒：只说新冒出来的，太多时合成一条，通知类不打扰", () => {
	const item = (id: string, category = "decision") => ({ id, category, taskId: `t-${id}`, title: `任务 ${id}`, ask: "确认验收契约" });
	const fresh = createFresh();
	assert.deepEqual(fresh([item("1")]), [], "打开页面时已有的不提醒");
	assert.deepEqual(fresh([item("1"), item("2"), item("3", "notice")]).map((i) => i.id), ["2"]);
	assert.deepEqual(fresh([item("1"), item("2")]), []);
	setLang("en");
	const [one] = describeNotice([item("2")]);
	assert.equal(one!.title, "Decision · 任务 2");
	assert.equal(one!.body, "Confirm the acceptance contract");
	const many = describeNotice(["1", "2", "3", "4"].map((id) => item(id)));
	assert.equal(many.length, 1);
	assert.equal(many[0]!.title, "4 things need you");
	assert.deepEqual(many[0]!.route, { view: "inbox" });
});

test("动作地址：壳菜单用的 #/new、#/search、#/settings 认得，别的仍按页面走", () => {
	assert.deepEqual(["#/new", "#/search", "#/settings", "#/inbox", "#/new/x", ""].map(parseCommand), ["new", "search", "settings", undefined, undefined, undefined]);
	assert.deepEqual(parseHash("#/new"), { view: "inbox" });
	const shell = readFileSync(join(REPO, "desktop/shell.go"), "utf8");
	const hashes = [...shell.matchAll(/hash: "(#\/\w+)"/g)].map((m) => m[1]!);
	assert.ok(hashes.length >= 7);
	for (const hash of hashes) assert.ok(parseCommand(hash) || formatIs(hash), `桌面壳菜单指向页面不认识的地址 ${hash}`);
});
const formatIs = (hash: string) => `#/${parseHash(hash).view}` === hash;
