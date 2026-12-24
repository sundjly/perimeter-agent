import assert from "node:assert/strict";
import { test } from "node:test";
import { commentMarker, pullBody, statusComment } from "../src/tna/integrations/pull-request.ts";
import type { Task } from "../src/tna/types.ts";

const task = (title: string): Task => ({
	id: "t1", title, state: "in_review", ball: "human", intent: { goal: title },
	contract: { criteria: [{ text: "npm test passes", status: "pass", check: "machine" }] },
	risk: { level: "R2", reasons: ["独立验证不可用"], unverified: [] },
	verifier: { conclusion: "unavailable", independentModel: false, findings: [{ severity: "warn", text: "Looks risky to @ops" }] },
}) as unknown as Task;

test("PR 正文与 issue 评论跟着任务原话的语言走", () => {
	const en = pullBody(task("Fix the login form"), { publicUrl: "https://tna.test" });
	assert.match(en, /### Acceptance criteria[\s\S]*\| Passed \| npm test passes \| Automatic \|[\s\S]*### Risk: R2/);
	// 系统写进库里的中文原因也译了；模型写的原样，且不会误提醒人
	assert.doesNotMatch(en, /[\u4e00-\u9fff]/);
	assert.match(en, /Looks risky to @\u200bops/);
	assert.match(pullBody(task("修复登录表单"), {}), /### 验收标准[\s\S]*### 风险：R2[\s\S]*独立验证不可用/);

	const comment = statusComment(task("Fix the login form"), [], "https://tna.test");
	assert.match(comment, /^\*\*TNA: Waiting for review\*\*/);
	assert.doesNotMatch(comment, /[\u4e00-\u9fff]/);
	// 记号与语言无关：改了标题也找得回同一条评论
	for (const text of [comment, statusComment(task("修复登录表单"), [], undefined)]) assert.ok(text.includes(commentMarker("t1")));
});
