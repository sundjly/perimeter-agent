import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { join } from "node:path";
import { test } from "node:test";
import { fileURLToPath } from "node:url";
import { sessionHref } from "../web/ui-model.js";

/**
 * W8：H5 新增面的源码级守卫（风格同 web-injection.test.ts）。
 *
 * 后台提醒、标题角标、复制会话链接都是新增的「对外」出口。Phase 1 的教训：
 * 凭据一旦出现在这些路径附近（bearer/token/csrf 变量被拼进通知正文、标题或
 * 复制串），就是又一次把审批门的钥匙递出去。它们现在都干净，这组测试锁住：
 * 将来有人顺手把 location.hash 里的引导 token 拼进 sessionHref，这里会红。
 */

const REPO = fileURLToPath(new URL("..", import.meta.url));
const appJs = readFileSync(join(REPO, "web/app.js"), "utf8");
const lines = appJs.split("\n");

test("通知/标题/复制链接路径不得引用凭据变量", () => {
	// 这三类 API 是守卫对象；凭据标识符出现在同一行即红（凭据只允许在
	// connect() 的鉴权分支里流动，那里没有任何对外出口）
	const sink = /new Notification|document\.title|writeText|sessionHref/;
	// 子串匹配不设词边界：csrfToken 这种驼峰变量不能漏（负面验证实证过）
	const credential = /(bearer|token|csrf)/i;
	let sinks = 0;
	for (const [index, line] of lines.entries()) {
		if (!sink.test(line)) continue;
		sinks++;
		assert.ok(!credential.test(line), `web/app.js:${index + 1} 在凭据可达处使用了通知/标题/复制出口：${line.trim()}`);
	}
	// 解析假设成立——否则下面的逐行扫描是空转
	assert.ok(sinks >= 4, `只扫到 ${sinks} 处出口，app.js 结构变了要重看这组断言`);
});

test("复制链接只含 session 参数且无 hash/凭据（行为级）", () => {
	const href = sessionHref("https://gw.example.com/", "/app/", "sess-abc");
	const url = new URL(href);
	assert.deepEqual([...url.searchParams.keys()], ["session"]);
	assert.equal(url.hash, "", "链接不得夹带 hash");
	assert.ok(!/bearer|token|csrf/i.test(href));
});
