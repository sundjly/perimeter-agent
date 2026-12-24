import { draftContract } from "../src/tna/orchestrator/drafter.ts";
import assert from "node:assert/strict";
import { mock, test } from "node:test";
import { TnaError, type TnaErrorCode } from "../src/tna/db.ts";
import { createTna } from "../src/tna/orchestrator/wiring.ts";
import { renderBrief } from "../src/tna/task/service.ts";
import { alice, as, hang, harness, latch, type HarnessOptions, type Harness } from "./fixtures/tna-fakes.ts";

const code = (expected: TnaErrorCode) => (err: unknown) => err instanceof TnaError && err.code === expected;

async function withApp(options: HarnessOptions, body: (h: Harness) => Promise<void>): Promise<void> {
	const h = harness(options);
	await h.app.start();
	try {
		await body(h);
	} finally {
		await h.close();
	}
}
const it = (name: string, body: (h: Harness) => Promise<void>, options: HarnessOptions = {}) => test(name, () => withApp(options, body));

it("闭环：委派、确认、运行、自检、验证、审阅、验收、交付一次", async (h) => {
	const id = await h.run();
	const task = h.task(id);
	assert.equal(task.state, "in_review", task.failure?.reason);
	assert.equal(task.contract!.criteria[0]!.status, "pass");
	assert.equal(task.artifacts[0]!.kind, "diff");
	assert.equal(task.changeGroups[0]!.artifactRefs[0], task.artifacts[0]!.id);
	assert.equal(task.usage.costUsd, 0.1);
	assert.deepEqual(h.executor.specs[0]!.approvers, ["alice"]);
	assert.equal(h.deliverer.pushes.length, 0, "验收前不交付");
	assert.ok(!("agentNotes" in h.verifications[0]!) && !JSON.stringify(h.verifications[0]).includes("\"tradeoffs\""));

	h.accept(id);
	await h.idle();
	assert.equal(h.task(id).state, "accepted");
	assert.equal(h.deliverer.pushes.length, 1);
	assert.equal(h.deliverer.pushes[0]!.expectedTree, task.artifacts[0]!.meta!.tree);
	assert.equal(h.deliverer.pushes[0]!.date, h.task(id).enteredAt.accepted);
	assert.equal(h.task(id).delivery[0]!.branch, `tna/${id}`);
	assert.deepEqual(h.executor.released, [h.executor.specs[0]!.sessionRef]);
	// 重启不重复释放
	await h.app.stop();
	h.db.close();
	await h.restart();
	await h.idle();
	assert.equal(h.executor.released.length, 1);
});

it("没有改动的任务不交付，工作区释放", async (h) => {
	h.executor.script = async (run) => {
		run.write("x", "");
		h.executor.workspaces.get(run.spec.sessionRef)!.clear();
		return run.complete({});
	};
	const id = await h.run();
	h.accept(id);
	await h.idle();
	assert.equal(h.task(id).state, "accepted");
	assert.equal(h.deliverer.pushes.length, 0);
	assert.equal(h.executor.released.length, 1);
});

it("格式错误重写两次后按缺失处理；错误的决策永远到不了人", async (h) => {
	const bad = `\`\`\`tna-report\n{"status":"decision","summary":"问","decision":{"question":"?","options":[{"label":"只有一个","consequence":"x"}],"recommended":0}}\n\`\`\``;
	h.executor.script = async (run) => {
		run.write("src/a.ts", "a");
		return { kind: "completed", finalText: bad };
	};
	const id = await h.run();
	const task = h.task(id);
	assert.equal(task.state, "in_review", task.failure?.reason);
	assert.equal(task.runs, 3);
	assert.equal(task.decisionRequests.length, 0);
	assert.ok(task.risk!.unverified.some((u) => u.includes("报告缺失")));
	assert.notEqual(task.risk!.level, "R0");
	assert.match(h.executor.specs[1]!.prompt, /报告块无法解析/);
	assert.equal(new Set(h.executor.specs.map((s) => s.sessionRef)).size, 1);
});

it("决策：出现在收件箱，回答后在同一会话续跑并带上答案", async (h) => {
	let turn = 0;
	h.executor.script = async (run) => {
		run.write("src/a.ts", "a");
		return ++turn === 1
			? run.complete({ status: "decision", decision: { question: "升级依赖还是加兼容层？", options: [{ label: "升级", consequence: "大" }, { label: "兼容层", consequence: "小" }], recommended: 1 } })
			: run.complete({});
	};
	const id = await h.run();
	assert.equal(h.task(id).state, "waiting");
	assert.equal(h.app.slots().used, 0);
	const request = h.openRequest(id);
	assert.ok(h.app.inbox(alice).items.some((i) => i.id === `decision:${id}:${request.id}`));
	h.app.resolveDecision(alice, id, request.id, 0, "升吧");
	await h.idle();
	assert.equal(h.task(id).state, "in_review");
	const [first, second] = h.executor.specs;
	assert.equal(second!.sessionRef, first!.sessionRef);
	assert.notEqual(second!.runId, first!.runId);
	assert.match(second!.prompt, /选择：升级\n备注：升吧/);
});

it("决策超时按推荐项续跑", async (h) => {
	let turn = 0;
	h.executor.script = async (run) => (++turn === 1
		? run.complete({ status: "decision", decision: { question: "哪个？", options: [{ label: "甲", consequence: "1" }, { label: "乙", consequence: "2" }], recommended: 1 } })
		: run.complete({}));
	const id = await h.run();
	h.clock.at += 31 * 60_000;
	await h.until(() => h.task(id).state === "in_review", "超时续跑");
	assert.match(h.executor.specs[1]!.prompt, /选择：乙/);
});

// 带着练习剧本的标记也一样：只有练习里才认
it("blocked：带原因进入收件箱，人可以让它继续或停止", async (h) => {
	let turn = 0;
	h.executor.script = async (run) => (++turn === 1 ? run.complete({ status: "blocked", summary: "缺少测试账号", practiceOnly: true }) : run.complete({}));
	const id = await h.run();
	assert.equal(h.task(id).state, "waiting");
	assert.ok(h.app.inbox(alice).items.some((i) => i.ask.includes("缺少测试账号")));
	h.app.resolveDecision(alice, id, h.openRequest(id).id, 0, "账号已放进环境");
	await h.idle();
	assert.equal(h.task(id).state, "in_review");

	turn = 0;
	const other = await h.run("修复另一个");
	h.app.resolveDecision(alice, other, h.openRequest(other).id, 1);
	await h.idle();
	assert.equal(h.task(other).state, "cancelled");
	assert.equal(h.executor.released.length, 1);
});

it("L2：先出计划等批准，退回带备注重做，批准后执行", async (h) => {
	h.executor.script = async (run) => {
		if (run.spec.prompt.includes("本轮只做计划")) return run.complete({ plan: ["看代码", "改代码"] });
		run.write("src/a.ts", "a");
		return run.complete({});
	};
	const id = await h.run();
	let request = h.openRequest(id);
	assert.equal(request.kind, "plan_approval");
	assert.equal(h.task(id).plan.length, 2);
	h.app.resolveDecision(alice, id, request.id, 1, "先补测试");
	await h.idle();
	assert.match(h.executor.specs[1]!.prompt, /本轮只做计划/);
	assert.match(h.executor.specs[1]!.prompt, /计划被退回：先补测试/);
	request = h.openRequest(id);
	h.app.resolveDecision(alice, id, request.id, 0);
	await h.idle();
	assert.equal(h.task(id).state, "in_review");
	assert.doesNotMatch(h.executor.specs[2]!.prompt, /本轮只做计划/);
	assert.match(h.executor.specs[2]!.prompt, /已批准的计划/);
}, { autonomy: "L2" });

it("网关审批变成 step_approval 决策，人的答复带身份回到执行端；等待不占槽", async (h) => {
	h.executor.script = async (run) => {
		const allowed = await run.waitApproval("apr1");
		run.write("src/a.ts", String(allowed));
		return run.complete({});
	};
	const id = await h.run();
	const request = h.openRequest(id);
	assert.equal(request.kind, "step_approval");
	assert.equal(request.timeout.defaultOption, 1);
	assert.equal(h.app.slots().used, 0);
	// 负责人能操作任务，但不是本次运行指定的审批人
	assert.throws(() => h.app.resolveDecision(as("olivia"), id, request.id, 0), code("forbidden"));
	h.app.resolveDecision(alice, id, request.id, 0);
	await h.idle();
	assert.deepEqual(h.executor.runs.get(h.task(id).currentRunId!)!.run.approvals, [{ id: "apr1", allow: true, actor: "alice" }]);
	assert.equal(h.task(id).state, "in_review");
});

it("答复时审批已经不在：如实记下没有生效", async (h) => {
	h.executor.approvalsGone = true;
	h.executor.script = async (run) => {
		await run.waitApproval("apr1");
		await new Promise((r) => setTimeout(r, 20));
		run.write("src/a.ts", "a");
		return run.complete({});
	};
	const id = await h.run();
	h.app.resolveDecision(alice, id, h.openRequest(id).id, 0);
	await h.idle();
	assert.ok(h.task(id).comments.some((c) => c.text.includes("审批答复没有送达")));
});

it("审批超时默认拒绝", async (h) => {
	let answer: boolean | undefined;
	h.executor.script = async (run) => {
		answer = await run.waitApproval("apr1");
		return run.complete({});
	};
	const id = await h.delegate();
	h.clock.at = 10 ** 13 - 90_000;
	h.confirm(id);
	await h.until(() => h.task(id).state === "waiting", "等审批");
	h.clock.at = 10 ** 13 + 60_000;
	await h.until(() => h.task(id).decisionRequests.some((r) => r.status === "open" && r.kind === "choice"), "拒绝后问人");
	assert.equal(answer, false);
});

it("预算超限：中止运行，转入等待；追加后续跑，停止则取消", async (h) => {
	let turn = 0;
	h.executor.script = async (run) => {
		run.write("src/a.ts", "a");
		if (++turn !== 2) {
			run.hooks.onUsage({ inputTokens: 1, outputTokens: 1, cacheReadTokens: 0, costUsd: 6, activeMs: 1 });
			await run.onAbort;
		}
		return run.complete({});
	};
	const id = await h.run();
	assert.equal(h.task(id).state, "waiting");
	assert.equal(h.task(id).waitingOn!.kind, "budget");
	assert.equal([...h.executor.runs.values()][0]!.run.aborted, true);
	h.app.resolveDecision(alice, id, h.openRequest(id).id, 0);
	await h.idle();
	assert.equal(h.task(id).state, "in_review", h.task(id).failure?.reason);
	assert.equal(h.task(id).runs, 2);

	const other = await h.run("第二个");
	h.app.resolveDecision(alice, other, h.openRequest(other).id, 1);
	await h.idle();
	assert.equal(h.task(other).state, "cancelled");
});

it("开跑前预算已超：不启动执行端", async (h) => {
	const id = await h.delegate();
	h.confirm(id, { budget: { timeMin: 60, costUsd: 0, interrupts: 5 } });
	await h.idle();
	assert.equal(h.task(id).state, "waiting");
	assert.equal(h.executor.starts.length, 0);
});

it("打断额度用完后 agent 的问题不再送到人面前", async (h) => {
	h.executor.script = async (run) => run.complete({ status: "decision", decision: { question: "问", options: [{ label: "甲", consequence: "1" }, { label: "乙", consequence: "2" }], recommended: 0 } });
	const id = await h.delegate();
	h.confirm(id, { budget: { timeMin: 60, costUsd: 5, interrupts: 0 } });
	await h.idle();
	assert.deepEqual(h.task(id).decisionRequests.map((r) => r.kind), ["budget"]);
});

it("机器判据失败回炉，超过次数如实以 fail 进入审阅", async (h) => {
	h.executor.execResult = () => ({ code: 1, stdout: "", stderr: "2 tests failed", timedOut: false });
	const id = await h.run();
	const task = h.task(id);
	assert.equal(task.state, "in_review", task.failure?.reason);
	assert.equal(task.runs, 3);
	assert.equal(task.contract!.criteria[0]!.status, "fail");
	assert.equal(task.risk!.level, "R2");
	assert.match(h.executor.specs[1]!.prompt, /2 tests failed/);
});

it("策略不放行的判据命令不执行，记为需人判断并留证据", async (h) => {
	const inner = h.draft;
	h.draft = async (r) => {
		const d = await inner(r);
		d.contract.criteria[0]!.command = "forbidden-cmd";
		return d;
	};
	const id = await h.run();
	const task = h.task(id);
	assert.equal(h.executor.execs.length, 0);
	assert.equal(task.contract!.criteria[0]!.status, "needs_judgment");
	assert.match(task.evidence[0]!.title, /单测/);
	assert.equal(task.evidence[0]!.ok, false);
});

it("变更分组与真实 diff 对账；改动测试文件与子模块指针会标出来", async (h) => {
	h.executor.script = async (run) => {
		run.write("src/a.ts", "a");
		run.write("tests/a.test.ts", "t");
		run.write("vendor/lib", "Subproject commit 0123456789012345678901234567890123456789");
		return run.complete({ changeGroups: [{ intent: "改实现", summary: "s", files: ["src/a.ts", "src/ghost.ts"] }] });
	};
	const id = await h.run();
	const task = h.task(id);
	assert.deepEqual(task.changeGroups.map((g) => [g.intent, g.files]), [["改实现", ["src/a.ts"]], ["未说明的改动", ["tests/a.test.ts", "vendor/lib"]]]);
	assert.ok(task.risk!.unverified.some((u) => u.includes("src/ghost.ts")));
	assert.ok(task.risk!.unverified.some((u) => u.includes("gitlink")));
	assert.ok(task.risk!.reasons.some((r) => r.includes("改动了判据涉及的文件")), task.risk!.reasons.join(";"));
});

it("diff 被截断按分析失败处理；验证器抛错记 unavailable", async (h) => {
	h.executor.truncated = true;
	h.verifyResult = () => { throw new Error("模型挂了"); };
	const id = await h.run();
	const task = h.task(id);
	assert.equal(task.risk!.level, "R3");
	assert.equal(task.verifier!.conclusion, "unavailable");
});

it("5MB 的 diff 分析不长时间阻塞事件循环", async (h) => {
	const big = Array.from({ length: 65_000 }, (_, i) => `export const value_${i} = { id: ${i}, name: "item ${i}", tags: ["a"] };`).join("\n");
	assert.ok(big.length > 4_500_000);
	h.executor.script = async (run) => {
		run.write("src/big.ts", big);
		return run.complete({});
	};
	let last = performance.now();
	let worst = 0;
	const timer = setInterval(() => {
		const now = performance.now();
		worst = Math.max(worst, now - last);
		last = now;
	}, 10);
	const id = await h.run();
	clearInterval(timer);
	assert.equal(h.task(id).state, "in_review", h.task(id).failure?.reason);
	assert.ok(worst < 1500, `事件循环被阻塞 ${Math.round(worst)}ms`);
});

it("执行端失败、抛错、反复丢失都落成事件，可重试", async (h) => {
	h.executor.script = async () => ({ kind: "failed", reason: "网关炸了" });
	const id = await h.run();
	assert.equal(h.task(id).state, "failed");
	assert.match(h.task(id).failure!.reason, /网关炸了/);

	h.executor.script = async () => ({ kind: "lost", reason: "没了" });
	h.app.retry(alice, id, "再试");
	await h.idle();
	assert.equal(h.task(id).state, "failed");
	assert.match(h.task(id).failure!.reason, /连续接不回/);

	h.executor.start = () => { throw new Error("起不来"); };
	h.app.retry(alice, id, "再试");
	await h.idle();
	assert.match(h.task(id).failure!.reason, /起不来/);
});

it("取消与接管会中止运行；接管人提交走同一套验证，失败也不再回炉", async (h) => {
	h.executor.script = async (run) => {
		run.write("src/a.ts", "a");
		await run.onAbort;
		return run.complete({});
	};
	const cancelled = await h.delegate();
	h.confirm(cancelled);
	await h.until(() => h.executor.starts.length === 1, "开跑");
	h.app.cancel(alice, cancelled, "不做了");
	await h.idle();
	assert.equal(h.task(cancelled).state, "cancelled");
	assert.equal([...h.executor.runs.values()][0]!.run.aborted, true);
	assert.equal(h.executor.released.length, 1);

	const id = await h.delegate("修复二");
	h.confirm(id);
	await h.until(() => h.executor.starts.length === 2, "开跑");
	h.app.takeOver(alice, id);
	await h.idle();
	assert.equal([...h.executor.runs.values()][1]!.run.aborted, true);
	assert.equal(h.task(id).state, "running");
	assert.throws(() => h.app.submitManual(as("olivia"), id, "代交"), code("forbidden"));
	h.executor.execResult = () => ({ code: 1, stdout: "", stderr: "x", timedOut: false });
	h.app.submitManual(alice, id, "手工改好了");
	await h.idle();
	assert.equal(h.task(id).state, "in_review", h.task(id).failure?.reason);
	assert.equal(h.task(id).contract!.criteria[0]!.status, "fail");
	// 返工仍在人手里，可以再次提交
	const { version } = h.app.card(alice, id);
	h.app.requestChanges(alice, id, { expectedVersion: version, summary: "修一下" });
	await h.idle();
	h.executor.execResult = () => ({ code: 0, stdout: "", stderr: "", timedOut: false });
	h.app.submitManual(alice, id, "又改了");
	await h.idle();
	assert.equal(h.task(id).state, "in_review");
	assert.equal(h.executor.starts.length, 2, "接管后 agent 不再运行");
});

it("权限：成员只读，外人看不见，跨租户 not_found", async (h) => {
	const id = await h.run();
	const version = h.task(id).version;
	assert.equal(h.app.readableTask(as("wendy"), id).id, id);
	h.app.comment(as("wendy"), id, { text: "看看" });
	assert.throws(() => h.app.cancel(as("wendy"), id, "x"), code("forbidden"));
	assert.throws(() => h.app.accept(as("bob"), id, { expectedVersion: version, inspected: [] }), code("forbidden"));
	assert.throws(() => h.app.readableTask(as("mallory"), id), code("not_found"));
	assert.throws(() => h.app.readableTask(as("alice", "t2"), id), code("not_found"));
	assert.throws(() => h.app.readableTask(as("alice", "nope"), id), code("not_found"));
	assert.deepEqual(h.app.projects(as("mallory")).map((p) => p.id), ["secret"]);
	assert.equal(h.app.inbox(as("mallory")).items.length, 0);
	await assert.rejects(h.app.postMessage(as("mallory"), { text: "插一句", taskId: id }), code("not_found"));
	await assert.rejects(h.app.postMessage(as("wendy"), { text: "插一句", taskId: id }), code("forbidden"));
});

it("接受需要版本与必看区块；R3 两步且幂等重试不会算作第二步", async (h) => {
	h.executor.truncated = true;
	const id = await h.run();
	const { card, version } = h.app.card(alice, id);
	assert.equal(card.confirmations.required, 2);
	assert.throws(() => h.app.accept(alice, id, { expectedVersion: version - 1, inspected: card.mustInspect }), code("conflict"));
	assert.throws(() => h.app.accept(alice, id, { expectedVersion: version, inspected: [] }), code("forbidden"));
	h.clock.at += 1000;
	const input = { expectedVersion: version, inspected: card.mustInspect, attentionMs: 1000 };
	const first = h.app.accept(as("alice", "t1", "k1"), id, input);
	const again = h.app.accept(as("alice", "t1", "k1"), id, input);
	assert.equal(first.confirmed, 1);
	assert.equal(again.confirmed, 1);
	assert.equal(h.task(id).state, "in_review");
	const second = h.accept(id);
	assert.equal(second.task.state, "accepted");
	assert.equal(h.task(id).attentionMs, 61_000);
});

it("requireTwoPeople：同一人确认两次不算", async (h) => {
	h.executor.truncated = true;
	const id = await h.run();
	h.accept(id);
	assert.throws(() => h.accept(id), code("forbidden"));
	assert.equal(h.accept(id, "olivia").task.state, "accepted");
}, { requireTwoPeople: true });

it("要求修改带意见返工，三次同类意见形成提议进收件箱", async (h) => {
	for (let i = 0; i < 3; i++) {
		const id = await h.run(`修复问题 ${i}`);
		const { version } = h.app.card(alice, id);
		h.app.requestChanges(alice, id, { expectedVersion: version, summary: "请加灰度开关" });
		await h.idle();
		assert.equal(h.task(id).state, "in_review");
		assert.match(h.executor.specs.at(-1)!.prompt, /请加灰度开关/);
	}
	const item = h.app.inbox(as("olivia")).items.find((i) => i.id.startsWith("proposal:"))!;
	assert.ok(item);
	const proposalId = item.id.slice("proposal:".length);
	assert.throws(() => h.app.resolveProposal(as("wendy"), proposalId, true), code("forbidden"));
	assert.equal(h.app.resolveProposal(as("olivia"), proposalId, true).status, "confirmed");
});

/** 造出足以让单元得到 R0 的历史与授权 */
function trusted(h: Harness, sampleRate: number): void {
	h.executor.proven();
	for (let i = 0; i < 20; i++) h.db.run("INSERT INTO tna_orch_outcomes (tenant_id,task_type,repo,task_id,outcome) VALUES ('t1','bug-fix','site',?,'accepted_as_is')", `old${i}`);
	h.db.run("INSERT INTO tna_orch_extensions (tenant_id,repo,ext) VALUES ('t1','site','ts')");
	h.app.autonomy.grant(as("olivia"), { taskType: "bug-fix", repo: "site", level: "L4", sampleRate });
}

it("R0 且授权 L4：策略验收并交付；交付后抽检失败即降级", async (h) => {
	trusted(h, 0);
	const id = await h.run("修复登录", {}, { autonomy: "L4" });
	assert.equal(h.task(id).state, "accepted", JSON.stringify(h.task(id).risk));
	assert.equal(h.task(id).acceptedBy!.actor.kind, "policy");
	assert.equal(h.deliverer.pushes.length, 1);
	h.app.spotCheck(alice, id, false, "漏了边界");
	assert.equal(h.app.autonomy.listGrants(alice)[0]!.status, "downgraded");
});

it("没有测试的新定时任务：攒够记录、授权 L4 也不自动验收", async (h) => {
	trusted(h, 0);
	// 检查照样通过，但改坏新代码没有任何检查发现
	h.executor.script = async (run) => {
		run.write("src/cron/nightly.ts", "cron.schedule(\"0 3 * * *\", () => db.orders.purge(30));");
		return run.complete({});
	};
	h.executor.forkWith(() => true);
	const id = await h.run("清理订单", {}, { autonomy: "L4" });
	const risk = h.task(id).risk!;
	assert.equal(h.task(id).state, "in_review");
	assert.ok(risk.level === "R2" || risk.level === "R3", risk.level);
	assert.match(risk.unverified.join("\n"), /src\/cron\/nightly\.ts/);
});

it("抽中的留给人审，人接受记为抽检通过；没有授权时 L4 请求被压到 L3", async (h) => {
	const plain = await h.run("修复 a", {}, { autonomy: "L4" });
	assert.equal(h.task(plain).contract!.autonomy, "L3");
	trusted(h, 1);
	const id = await h.run("修复 b", {}, { autonomy: "L4" });
	assert.equal(h.task(id).state, "in_review");
	assert.ok(h.app.inbox(alice).items.some((i) => i.id === `notice:spot:${id}`));
	h.accept(id);
	assert.ok(h.db.get("SELECT 1 AS ok FROM tna_orch_outcomes WHERE task_id=? AND outcome='spot_check_pass'", id));
});

it("决策与打断计数按人按天持久化，超限的进摘要", async (h) => {
	for (let i = 0; i < 3; i++) await h.run(`修复 ${i}`);
	const inbox = h.app.inbox(alice);
	assert.equal(inbox.interruptsToday, 6);
	assert.equal(inbox.interruptLimit, 2);
	assert.equal(inbox.items.length + inbox.digest.length, 3);
	assert.ok(inbox.digest.length >= 1);
	h.clock.at += 86_400_000;
	assert.equal(h.app.inbox(alice).interruptsToday, 0);
}, { interruptLimit: 2 });

it("120 个活跃任务在 8 个槽里跑完，不超并发，每个任务同时只有一个运行", async (h) => {
	const running = new Set<string>();
	h.executor.script = async (run) => {
		assert.ok(!running.has(run.spec.taskId), "同一任务并发运行");
		running.add(run.spec.taskId);
		await new Promise((r) => setTimeout(r, 1));
		assert.ok(h.app.slots().used <= 8);
		run.write(`src/${run.spec.taskId}.ts`, "x");
		running.delete(run.spec.taskId);
		return run.complete({});
	};
	const ids: string[] = [];
	for (let i = 0; i < 120; i++) ids.push(await h.delegate(`修复 ${i}`));
	for (const id of ids) h.confirm(id);
	await h.app.idle(40_000);
	assert.equal(ids.filter((id) => h.task(id).state === "in_review").length, 120);
	assert.equal(h.executor.maxActive, 8);
	assert.equal(h.executor.starts.length, 120);
});

it("槽不够时阻塞别人多的先跑", async (h) => {
	const gate: (() => void)[] = [];
	h.executor.script = (run) => new Promise((resolve) => gate.push(() => resolve(run.complete({}))));
	const first = await h.delegate("占槽");
	const low = await h.delegate("普通");
	const high = await h.delegate("被人依赖");
	const dependent = await h.delegate("依赖方");
	h.app.store.append(alice, dependent, [{ type: "relation.added", relation: "dependsOn", taskId: high }]);
	h.confirm(first);
	await h.until(() => gate.length === 1, "占槽");
	h.confirm(low);
	h.confirm(high);
	h.confirm(dependent);
	gate.shift()!();
	await h.until(() => gate.length === 1, "下一个");
	assert.equal(h.executor.specs[1]!.taskId, high);
	h.app.cancel(alice, high, "不要了");
	await h.until(() => h.task(dependent).state === "failed", "依赖取消后依赖方停下");
}, { slots: 1 });

test("createTna：不给模型也能走完闭环，验证记为不可用", async () => {
	const h = harness();
	h.db.close();
	const { draft: _d, route: _r, verify: _v, ...rest } = h.options();
	h.app = createTna(rest);
	await h.app.start();
	try {
		const first = await h.app.postMessage(alice, { text: "修复结算页报错", project: "web" });
		assert.equal(first.action, "created");
		h.confirm(first.taskId!, { autonomy: "L3" });
		await h.idle();
		assert.equal(h.task(first.taskId!).state, "in_review", h.task(first.taskId!).failure?.reason);
		assert.equal(h.task(first.taskId!).verifier!.conclusion, "unavailable");
		const chat = await h.app.postMessage(alice, { text: "早上好", project: "web" });
		assert.equal(chat.action, "chat");
		const more = await h.app.postMessage(alice, { text: `${first.taskId} 再补一个日志` });
		assert.equal(more.action, "attached");
		assert.equal(more.taskId, first.taskId);
	} finally {
		await h.close();
	}
});

for (const level of ["L1", "L2"] as const) {
	it(`${level}：先批计划再执行`, async (h) => {
		const purposes: string[] = [];
		h.executor.script = async (run) => {
			purposes.push(run.spec.prompt.includes("本轮只做计划") ? "plan" : "work");
			return run.complete({ plan: ["第一步"] });
		};
		const id = await h.run();
		assert.equal(h.openRequest(id).kind, "plan_approval");
		h.app.resolveDecision(alice, id, h.openRequest(id).id, 0);
		await h.idle();
		assert.deepEqual(purposes, ["plan", "work"]);
		assert.equal(h.task(id).state, "in_review");
	}, { autonomy: level });

	it(`运行中降到 ${level}：停下执行，先出计划`, async (h) => {
		const purposes: string[] = [];
		h.executor.script = async (run) => {
			purposes.push(run.spec.prompt.includes("本轮只做计划") ? "plan" : "work");
			return purposes.length === 1 ? hang<never>() : run.complete({ plan: ["第一步"] });
		};
		const id = await h.delegate();
		h.confirm(id);
		await h.until(() => purposes.length === 1);
		h.app.setAutonomy(alice, id, level, "先看计划");
		await h.idle();
		assert.deepEqual(purposes, ["work", "plan"]);
		assert.equal(h.openRequest(id).kind, "plan_approval");
	});
}

it("计划阶段的提问：人的选择与备注写进下一轮计划提示词", async (h) => {
	const prompts: string[] = [];
	h.executor.script = async (run) => {
		prompts.push(run.spec.prompt);
		return prompts.length === 1
			? run.complete({ status: "decision", decision: { question: "用哪个库", options: [{ label: "MYSQL-Y", consequence: "后果" }, { label: "PG", consequence: "后果" }], recommended: 1 } })
			: run.complete({ plan: ["第一步"] });
	};
	const id = await h.run();
	h.app.resolveDecision(alice, id, h.openRequest(id).id, 0, "备注-只用现有实例");
	await h.idle();
	assert.match(prompts[1]!, /本轮只做计划/);
	assert.match(prompts[1]!, /MYSQL-Y[\s\S]*备注-只用现有实例/);
}, { autonomy: "L2" });

it("打断额度用完时扣住原问题，追加预算后再问人", async (h) => {
	const prompts: string[] = [];
	const decision = (q: string) => ({ status: "decision", decision: { question: q, options: [{ label: "要", consequence: "后果" }, { label: "不要", consequence: "后果" }], recommended: 1 } });
	h.executor.script = async (run) => {
		prompts.push(run.spec.prompt);
		return run.complete(prompts.length === 1 ? decision("第一个问题") : prompts.length === 2 ? decision("要删旧表吗") : {});
	};
	const id = await h.run(undefined, {}, { budget: { timeMin: 60, costUsd: 5, interrupts: 1 } });
	h.app.resolveDecision(alice, id, h.openRequest(id).id, 0);
	await h.idle();
	assert.equal(h.openRequest(id).kind, "budget");
	h.app.resolveDecision(alice, id, h.openRequest(id).id, 0);
	await h.idle();
	assert.equal(h.openRequest(id).question, "要删旧表吗");
	assert.equal(prompts.length, 2, "没有答案之前不让 agent 继续");
	h.app.resolveDecision(alice, id, h.openRequest(id).id, 1);
	await h.idle();
	assert.match(prompts[2]!, /要删旧表吗\n选择：不要/);
});

it("审批答复暂时送不到：退避重送", async (h) => {
	h.executor.script = async (run) => {
		await run.waitApproval("x");
		run.write("src/a.ts", "x");
		return run.complete({});
	};
	const start = h.executor.start.bind(h.executor);
	let calls = 0;
	h.executor.start = (spec, hooks) => {
		const handle = start(spec, hooks);
		return { ...handle, resolveApproval: async (...args) => {
			if (++calls === 1) throw new TnaError("unavailable", "连接网关超时");
			return handle.resolveApproval(...args);
		} };
	};
	const id = await h.run();
	h.app.resolveDecision(alice, id, h.openRequest(id).id, 0);
	await h.until(() => h.task(id).state === "in_review", "进入审阅");
	assert.equal(calls, 2);
	assert.equal(h.executor.pending.size, 0);
});

it("格式修复轮里纠正记忆：重跑的提示词带新记忆", async (h) => {
	const memory = h.app.memory.write(as("olivia"), { namespace: "project:web", layer: "project", content: "修复登录超时要改网关配置", source: { kind: "human_stated", ref: "doc:x@1" } }).entry.id;
	const prompts: string[] = [];
	const gate = latch();
	h.executor.script = async (run) => {
		prompts.push(run.spec.prompt);
		if (prompts.length === 1) return { kind: "completed", finalText: "没有报告块" };
		if (prompts.length === 2) await gate.opened;
		return run.complete({});
	};
	const id = await h.delegate("修复登录超时");
	h.confirm(id);
	await h.until(() => prompts.length === 2);
	assert.equal(h.app.correctMemory(as("olivia"), memory, "修复登录超时要改客户端重试").rerun, true);
	await h.idle();
	assert.match(prompts[2]!, /客户端重试/);
	gate.open();
});

it("判据命令还在工作区里跑时纠正记忆：等它结束才开新一轮", async (h) => {
	const memory = h.app.memory.write(as("olivia"), { namespace: "project:web", layer: "project", content: "修复登录超时要改网关配置", source: { kind: "human_stated", ref: "doc:x@1" } }).entry.id;
	h.executor.script = async (run) => {
		run.write("src/a.ts", run.spec.runId);
		return run.complete({ cited: [{ cite: "M1" }] });
	};
	const gate = latch();
	const exec = h.executor.exec.bind(h.executor);
	let running = false;
	h.executor.exec = async (session, command) => {
		if (!running) {
			running = true;
			await gate.opened;
		}
		return exec(session, command);
	};
	const id = await h.delegate("修复登录超时");
	h.confirm(id);
	await h.until(() => running);
	mock.timers.enable({ apis: ["setTimeout"] });
	try {
		assert.equal(h.app.correctMemory(as("olivia"), memory, "修复登录超时要改客户端重试").rerun, true);
		mock.timers.tick(31_000);
		for (let i = 0; i < 20; i++) await new Promise((r) => setImmediate(r));
		assert.equal(h.executor.starts.length, 1);
	} finally {
		mock.timers.reset();
	}
	gate.open();
	await h.idle();
	assert.equal(h.executor.starts.length, 2);
});

it("要求修改时只带勾选的评论；旁观者的评论不交给 agent", async (h) => {
	const id = await h.run();
	const picked = h.app.comment(alice, id, { text: "勾选的意见" }).commentId;
	h.app.comment(alice, id, { text: "没勾选的意见" });
	h.app.comment(as("wendy"), id, { text: "旁观者顺手一提" });
	h.app.requestChanges(alice, id, { expectedVersion: h.task(id).version, summary: "改", commentIds: [picked] });
	await h.idle();
	const prompt = h.executor.specs.at(-1)!.prompt;
	assert.match(prompt, /勾选的意见/);
	assert.doesNotMatch(prompt, /没勾选的意见|旁观者顺手一提/);
});

it("判据与意见放不下时明确失败，不静默截断", async (h) => {
	const id = await h.run();
	h.app.requestChanges(alice, id, { expectedVersion: h.task(id).version, summary: "改" });
	await h.idle();
	for (let i = 0; i < 8; i++) h.app.comment(alice, id, { text: "长".repeat(3900) });
	const before = h.executor.starts.length;
	h.app.requestChanges(alice, id, { expectedVersion: h.task(id).version, summary: "再改" });
	await h.idle();
	assert.equal(h.executor.starts.length, before);
	assert.equal(h.task(id).state, "failed");
	assert.match(h.task(id).failure!.reason, /提示词放不下/);
});

it("diff 正文与改动文件清单不一致：按分析失败处理", async (h) => {
	const diff = h.executor.diff.bind(h.executor);
	h.executor.diff = async (session) => {
		const real = await diff(session);
		return { ...real, files: [...real.files, "auth.js"] };
	};
	const id = await h.run();
	const task = h.task(id);
	assert.equal(task.risk!.level, "R3");
	assert.match(task.risk!.reasons.join(), /清单不一致/);
});

it("记忆命令的幂等记录不留正文，重放时按 id 重新取", async (h) => {
	const memory = h.app.memory.write(as("olivia"), { namespace: "project:web", layer: "project", content: "旧说法", source: { kind: "human_stated", ref: "doc:x@1" } }).entry.id;
	const ctx = as("olivia", "t1", "k1");
	const first = h.app.correctMemory(ctx, memory, "机密的新说法");
	const stored = h.db.get<{ result: string }>("SELECT result FROM tna_orch_idem WHERE key='k1'")!.result;
	assert.ok(!stored.includes("机密的新说法"), stored);
	assert.deepEqual(h.app.correctMemory(ctx, memory, "机密的新说法"), first);
});

it("大 diff 分批验证不会被单次时限掐断；超时后中止，不再发请求", async (h) => {
	h.db.close();
	await h.app.stop();
	const { draft, route, verify, ...options } = h.options();
	let calls = 0;
	let aborted = 0;
	let slow = 120;
	const usage = { inputTokens: 1, outputTokens: 1, cacheReadTokens: 0, costUsd: 0.01, activeMs: 1 };
	const client = { id: "v", complete: async (request: { signal?: AbortSignal }) => {
		calls++;
		await new Promise<void>((resolve) => {
			const timer = setTimeout(resolve, slow);
			request.signal?.addEventListener("abort", () => { aborted++; clearTimeout(timer); resolve(); });
		});
		return { text: '{"conclusion":"pass","findings":[]}', usage };
	} };
	const app = h.app = createTna({ ...options, modelTimeoutMs: 400, models: { verifier: { different: client } } });
	await app.start();
	h.executor.script = async (run) => {
		for (let i = 0; i < 5; i++) run.write(`src/f${i}.ts`, "const a = 1;\n".repeat(2800));
		return run.complete({});
	};
	const id = await h.run();
	assert.equal(h.task(id).verifier!.conclusion, "pass", JSON.stringify(h.task(id).verifier!.findings));
	assert.equal(calls, 5);

	slow = 60_000;
	calls = aborted = 0;
	const stuck = await h.run("另一个任务");
	assert.equal(h.task(stuck).verifier!.conclusion, "unavailable");
	await new Promise((r) => setTimeout(r, 50));
	assert.deepEqual([calls, aborted], [1, 1]);
});

it("授权收紧立即作用到已开工与排队的任务；调高不抬已有任务", async (h) => {
	h.executor.script = async (run) => {
		await run.onAbort;
		return { kind: "aborted" };
	};
	const running = await h.delegate("甲");
	h.confirm(running);
	const queued = await h.delegate("乙");
	h.confirm(queued);
	await h.until(() => h.executor.starts.length === 1);
	h.app.autonomy.grant(as("olivia"), { taskType: "bug-fix", repo: "site", level: "L0", sampleRate: 1 });
	await h.idle();
	for (const id of [running, queued]) assert.equal(h.task(id).contract!.autonomy, "L0");
	assert.equal([...h.executor.runs.values()][0]!.run.aborted, true);
	assert.equal(h.task(running).state, "waiting");
	assert.equal(h.task(queued).state, "ready");
	assert.equal(h.executor.starts.length, 1);
	const changed = h.events(queued).find((e) => e.body.type === "autonomy.changed")!.body as { reason: string };
	assert.match(changed.reason, /授权收紧.*bug-fix.*site/);
	h.app.autonomy.grant(as("olivia"), { taskType: "bug-fix", repo: "site", level: "L3", sampleRate: 0 });
	await h.idle();
	for (const id of [running, queued]) assert.equal(h.task(id).contract!.autonomy, "L0");
}, { slots: 1 });

it("问的时候能超时自动选，之后授权降了就一直等人", async (h) => {
	h.executor.script = async (run) => run.complete({ status: "decision", decision: { question: "用哪个库", options: [{ label: "A", consequence: "小" }, { label: "B", consequence: "大" }], recommended: 0 } });
	const id = await h.delegate();
	h.confirm(id, { autonomy: "L3" });
	await h.until(() => h.task(id).state === "waiting");
	assert.equal(h.openRequest(id).timeout.defaultOption, 0);
	h.app.autonomy.grant(as("olivia"), { taskType: "bug-fix", repo: "site", level: "L2", sampleRate: 1 });
	h.clock.at += 7 * 24 * 3_600_000;
	assert.deepEqual(h.app.tasks.sweepDecisions(h.clock.at), []);
	assert.equal(h.openRequest(id).status, "open");
});

it("回滚授权把进行中任务压回默认上限；降到 L1 重开成逐步审批；失败的任务重试时也是新等级", async (h) => {
	h.app.autonomy.grant(as("olivia"), { taskType: "bug-fix", repo: "site", level: "L4", sampleRate: 0 });
	h.executor.script = async (run) => {
		await run.onAbort;
		return { kind: "aborted" };
	};
	const id = await h.delegate("甲");
	h.confirm(id, { autonomy: "L4" });
	await h.until(() => h.executor.starts.length === 1);
	h.app.autonomy.rollback(as("olivia"), { by: "unit", taskType: "bug-fix", repo: "site", reason: "出过事" });
	assert.equal(h.task(id).contract!.autonomy, "L3");
	assert.equal(h.executor.starts.length, 1);
	h.app.autonomy.grant(as("olivia"), { taskType: "bug-fix", repo: "site", level: "L1", sampleRate: 1 });
	await h.until(() => h.executor.starts.length === 2);
	assert.equal(h.executor.specs[1]!.stepApproval, true);
	assert.equal([...h.executor.runs.values()][0]!.run.aborted, true);
	h.executor.script = async () => ({ kind: "failed", reason: "崩了" });
	const failed = await h.delegate("乙");
	h.confirm(failed);
	await h.until(() => h.task(failed).state === "failed");
	h.app.autonomy.grant(as("olivia"), { taskType: "bug-fix", repo: "site", level: "L0", sampleRate: 1 });
	assert.equal(h.task(failed).contract!.autonomy, "L0");
});

it("agent 一声不吭也按时长预算停下；等人批复的时间不算", async (h) => {
	let report = () => {};
	h.executor.script = async (run) => {
		report = () => run.hooks.onUsage({ inputTokens: 0, outputTokens: 0, cacheReadTokens: 0, costUsd: 0, activeMs: 3_600_000 });
		await run.onAbort;
		// 被中止时执行端补报整段时长：同一段不能记两次
		report();
		return { kind: "aborted" };
	};
	const id = await h.delegate();
	h.confirm(id, { budget: { timeMin: 30, costUsd: 5, interrupts: 5 } });
	await h.until(() => h.executor.starts.length === 1);
	const tick = () => new Promise((r) => setTimeout(r, 30));
	h.clock.at += 60_000;
	await tick();
	assert.equal(h.task(id).state, "running");
	h.clock.at += 3_540_000;
	await h.until(() => h.task(id).state === "waiting", "超时停下");
	await h.idle();
	assert.equal(h.openRequest(id).kind, "budget");
	assert.equal(h.task(id).usage.activeMs, 3_600_000);
	assert.equal([...h.executor.runs.values()][0]!.run.aborted, true);
});

it("停在步骤审批上的时间不计入时长预算", async (h) => {
	h.executor.script = async (run) => {
		await run.waitApproval("a1");
		return run.complete();
	};
	const id = await h.delegate();
	h.confirm(id, { budget: { timeMin: 1, costUsd: 5, interrupts: 5 } });
	await h.until(() => h.task(id).state === "waiting");
	h.clock.at += 3_600_000;
	await new Promise((r) => setTimeout(r, 30));
	assert.equal(h.openRequest(id).kind, "step_approval");
	assert.equal(h.task(id).usage.activeMs, 0);
});

it("简报让人不读记录就能接手：下一步是谁做什么，自述、改动、验证、返工与位置都在一页里", async (h) => {
	h.executor.script = async (run) => {
		run.write("src/a.ts", "a");
		return run.complete({
			changeGroups: [{ intent: "修超时", summary: "放宽到三秒", files: ["src/a.ts"] }],
			tradeoffs: ["用固定超时换简单"], rejectedOptions: ["自适应超时"], uncertainties: ["高峰期没测过"],
		});
	};
	h.verifyResult = () => ({ conclusion: "mixed", findings: [{ severity: "warn", text: "没有覆盖重试路径" }] });
	const id = await h.run();
	h.app.requestChanges(alice, id, { expectedVersion: h.task(id).version, summary: "超时要可配置" });
	await h.idle();
	const brief = h.app.tasks.brief(alice, id);
	assert.equal(brief.nextStep, `alice：审阅，接受或要求修改（tna review ${id}）`);
	const page = renderBrief(brief);
	for (const part of ["高峰期没测过", "用固定超时换简单", "自适应超时", "修超时：放宽到三秒（1 个文件）", "独立验证：有疑点", "没有覆盖重试路径", "风险 R", "超时要可配置", "仓库 site：改动在任务工作区"]) assert.ok(page.includes(part), part);
	h.accept(id);
	await h.idle();
	assert.match(renderBrief(h.app.tasks.brief(alice, id)), new RegExp(`已推到分支 tna/${id}`));
});

it("需求的简报并进子任务的内容，超出一页时报出略去多少；看不见的子任务不并进来", async (h) => {
	h.executor.script = async (run) => {
		run.write(`src/${run.spec.repo}.ts`, "x");
		return run.complete({ uncertainties: Array.from({ length: 15 }, (_, i) => `${run.spec.repo} 不确定 ${i} ${"长".repeat(200)}`) });
	};
	const id = await h.run("跨仓库改动", { project: "multi" });
	const brief = h.app.tasks.brief(alice, id);
	const page = renderBrief(brief);
	assert.equal(brief.uncertainties.length, 45);
	assert.match(page, /另有 4\d 项/);
	assert.ok(page.length < 6000, String(page.length));
	assert.equal(h.app.tasks.brief(alice, id, () => false).uncertainties.length, 0);
});

it("确认过的授权让起草的契约直接要 L4，写明凭哪个授权、谁确认；项目上限仍压得住", async (h) => {
	h.draft = (r) => draftContract(r);
	const before = await h.delegate("修复 a");
	assert.notEqual(h.task(before).draft!.contract.autonomy, "L4");
	trusted(h, 0);
	const id = await h.delegate("修复 b");
	const { autonomy, grants } = h.task(id).draft!.contract;
	assert.equal(autonomy, "L4");
	assert.deepEqual(grants!.map((g) => [g.repo, g.confirmedBy]), [["site", "olivia"]]);
	// 没有模型时起草会带一条人判据，留着它风险到不了 R0
	h.confirm(id, { criteria: h.task(id).draft!.contract.criteria.filter((c) => c.check === "machine").map(({ id: cid, text, check }) => ({ id: cid, text, check })) });
	await h.idle();
	assert.deepEqual([h.task(id).state, h.task(id).contract!.grants?.[0]?.confirmedBy], ["accepted", "olivia"]);
	h.app.autonomy.rollback(as("olivia"), { by: "all", reason: "收回" });
	const after = await h.delegate("修复 c");
	assert.notEqual(h.task(after).draft!.contract.autonomy, "L4");
});
