/** 纠正一定作数，错过的结论追得回来（PRD S-5、M-3） */
import assert from "node:assert/strict";
import { describe, it } from "node:test";
import { alice, as, type FakeRun, type Harness, harness } from "./fixtures/tna-fakes.ts";

const owner = as("olivia");
const test = (name: string, fn: (h: Harness) => Promise<void>, options: Parameters<typeof harness>[0] = {}): void => {
	it(name, async () => {
		const h = harness(options);
		await h.app.start();
		try {
			await fn(h);
		} finally {
			await h.close();
		}
	});
};
const rule = (h: Harness, content: string): string => h.app.writeMemory(owner, {
	namespace: "project:web", layer: "project", content, source: { kind: "human_stated", ref: "doc:x@1", author: "olivia" },
}).memory.id;
/** 照着做但从不自述引用 */
const silent = async (run: FakeRun) => {
	run.write("src/a.ts", run.spec.runId);
	return run.complete({});
};
const latest = (h: Harness, id: string): string => h.task(id).manifests.at(-1)!;
const prompt = (h: Harness, n: number): string => h.executor.specs[n]!.prompt;

describe("从任务的清单里纠正：没自述引用也重跑", () => {
	const OLD = "修复登录超时要用旧版埋点规范 v1";
	for (const [how, act] of [
		["剔除", (h: Harness, id: string, m: string) => h.app.removeFromManifest(alice, latest(h, id), m)],
		["纠正", (h: Harness, id: string, m: string) => h.app.correctMemory(owner, m, "修复登录超时要用埋点规范 v2", { manifestId: latest(h, id) })],
		["标过期", (h: Harness, id: string, m: string) => h.app.staleMemory(owner, m, undefined, { manifestId: latest(h, id) })],
	] as const) {
		test(`${how}：接着现有工作改，提示词说清哪条错了`, async (h) => {
			h.executor.script = silent;
			const memory = rule(h, OLD);
			const id = await h.run("修复登录超时");
			assert.equal(act(h, id, memory).rerun, true);
			await h.idle();
			assert.equal(h.task(id).runs, 2);
			assert.equal(h.executor.specs[1]!.sessionRef, h.executor.specs[0]!.sessionRef);
			assert.match(prompt(h, 1), /上下文更正[^\n]*旧版埋点规范 v1/);
			assert.match(prompt(h, 1), /不要从头重做/);
			if (how === "纠正") assert.match(prompt(h, 1), /上下文更正[^\n]*埋点规范 v2/);
		});
	}

	test("需求的清单里剔除：装过它的子任务重跑，之后也不再带", async (h) => {
		h.executor.script = silent;
		const memory = h.app.writeMemory(owner, { namespace: "project:multi", layer: "project", content: "暗色模式用变量 v1", source: { kind: "human_stated", ref: "t", author: "olivia" } }).memory.id;
		const parent = await h.run("暗色模式", { project: "multi", kind: "requirement" });
		const children = h.task(parent).relations.children;
		assert.equal(h.app.removeFromManifest(alice, latest(h, parent), memory).rerun, true);
		await h.idle();
		for (const c of children) {
			assert.equal(h.task(c).runs, 2);
			assert.ok(!h.app.memory.manifest(alice, latest(h, c)).items.some((i) => i.memoryId === memory));
		}
	});

	test("更正写进的提示词随旧条目一起彻底删除", async (h) => {
		h.executor.script = silent;
		const memory = rule(h, OLD);
		const id = await h.run("修复登录超时");
		h.app.correctMemory(owner, memory, "修复登录超时要用埋点规范 v2", { manifestId: latest(h, id) });
		await h.idle();
		h.app.memory.erase(owner, memory);
		const blobs = h.db.all<{ bytes: Uint8Array }>("SELECT bytes FROM tna_blobs");
		assert.ok(!blobs.some((b) => Buffer.from(b.bytes).toString("utf8").includes("旧版埋点规范")));
	});
});

describe("正在跑的任务：和它无关的条目改了不打断", () => {
	const OTHER = "移动端发版要提前两天通知客服";
	/** 跑到一半时改掉那条，再按 rest 收尾；返回跑了几次 */
	const during = async (h: Harness, content: string, rest: (run: FakeRun, cite: string) => ReturnType<typeof silent>): Promise<{ rerun: boolean; id: string; recall?: string }> => {
		const memory = rule(h, content);
		let out: { rerun: boolean; recall?: string } | undefined;
		h.executor.script = async (run) => {
			run.write("src/a.ts", run.spec.runId);
			const cite = new RegExp(`\\[(M\\d+)\\] \\([^\\n]*${content}`).exec(run.spec.prompt)?.[1] ?? "";
			if (out) return run.complete({});
			out = h.app.correctMemory(owner, memory, `${content}（作废）`, { was: "wrong" });
			return rest(run, cite);
		};
		const id = await h.run("修复登录超时");
		return { ...out!, id };
	};

	test("没用过：接着跑完，不重跑也不惊动人", async (h) => {
		const { rerun, id, recall } = await during(h, OTHER, async (run) => run.complete({}));
		assert.equal(rerun, false);
		assert.equal(h.task(id).state, "in_review");
		assert.equal(h.task(id).runs, 1);
		assert.equal(recall, undefined);
	});

	test("结束时说用过它：带着更正再跑一轮才交", async (h) => {
		const { id } = await during(h, OTHER, async (run, cite) => run.complete({ cited: [{ cite }] }));
		assert.equal(h.task(id).runs, 2);
		assert.match(prompt(h, 1), /上下文更正[^\n]*作废/);
		assert.equal(h.task(id).submissions, 1);
	});

	test("和手上的事有关的：当场重开", async (h) => {
		const { rerun, id } = await during(h, "修复登录超时要用旧版埋点规范 v1", async (run) => run.complete({}));
		assert.equal(rerun, true);
		assert.equal(h.task(id).runs, 2);
	});
});

/** 只有点到了那条规矩才自述引用 */
const citing = async (run: FakeRun) => {
	run.write("src/a.ts", run.spec.runId);
	const cite = /\[(M\d+)\] \(/.exec(run.spec.prompt)?.[1];
	return run.complete(cite ? { cited: [{ cite }] } : {});
};
const accepted = async (h: Harness, text: string, script: typeof citing, extra: { project?: string; actor?: string } = {}): Promise<string> => {
	h.executor.script = script;
	const id = await h.run(text, extra);
	h.accept(id, extra.actor ?? "alice");
	await h.idle();
	return id;
};
const recalls = (h: Harness, who = "olivia") => h.app.inbox(as(who)).items.filter((i) => i.recall);
const BAD = "修复登录超时要用旧版埋点规范 v1";

describe("追回错过的结论", () => {
	test("原来就是错的：自述用过与只装过分开列，学到的记忆退回待确认，只出一条收件箱项", async (h) => {
		const memory = rule(h, BAD);
		const used = await accepted(h, "修复登录超时", async (run) => {
			const out = await citing(run);
			return { ...out, finalText: out.kind === "completed" ? out.finalText.replace('"status"', '"learned":[{"content":"埋点一律走 v1 的 track()","subject":"埋点"}],"status"') : "" };
		});
		const learned = h.app.memory.list(owner).find((m) => m.content.includes("track()"))!;
		h.app.confirmMemory(owner, learned.id);
		const loaded = await accepted(h, "修复登录超时的提示文案", silent);
		const later = await accepted(h, "按埋点 track() 补登录页统计", citing);

		const out = h.app.staleMemory(owner, memory, undefined, { was: "wrong" });
		assert.ok(out.recall);
		assert.equal(recalls(h).length, 1);
		assert.match(recalls(h)[0]!.ask, /读过或说用过/);
		const view = h.app.recall(owner, out.recall);
		assert.deepEqual(view.tasks.map((t) => [t.taskId, t.strength]).sort(), [[used, "cited"], [later, "cited"], [loaded, "loaded"]].sort());
		assert.ok(view.tasks.find((t) => t.taskId === later)!.via.includes(learned.id), "经由学到的记忆传过来");
		assert.equal(view.tasks[0]!.strength, "cited");
		assert.deepEqual(view.learned.map((l) => [l.memoryId, l.demoted, l.status]), [[learned.id, true, "proposed"]]);
		assert.equal(view.truncated, false);
		assert.equal(h.task(used).state, "accepted");
		// 同一起因再来一次仍是那一条
		assert.equal(h.app.recallMemory(owner, memory).recall, out.recall);
		assert.equal(recalls(h).length, 1);
	});

	test("仍然没问题要记名；开修复任务不动已验收的记录；处理完收件箱项消失", async (h) => {
		const memory = rule(h, BAD);
		const used = await accepted(h, "修复登录超时", citing);
		const loaded = await accepted(h, "修复登录超时的提示文案", silent);
		const recall = h.app.correctMemory(owner, memory, "修复登录超时要用埋点规范 v2", { was: "wrong" }).recall!;
		const before = h.task(used);
		const fine = h.app.actRecall(alice, recall, { taskId: loaded, action: "fine" });
		assert.equal(fine.tasks.find((t) => t.taskId === loaded)!.resolved!.by, "alice");
		assert.equal(h.task(loaded).decisions.at(-1)!.by.id, "alice");
		assert.throws(() => h.app.actRecall(alice, recall, { taskId: loaded, action: "fine" }), /已经处理过/);
		h.executor.script = silent;
		const fixed = h.app.actRecall(alice, recall, { taskId: used, action: "fix" });
		const fixId = fixed.tasks.find((t) => t.taskId === used)!.resolved!.fixTaskId!;
		await h.idle();
		assert.equal(h.task(used).state, "accepted");
		assert.equal(h.task(used).submissions, before.submissions);
		assert.ok(h.task(fixId).intent.background!.includes(used));
		assert.ok(!h.task(fixId).intent.background!.includes("v1"), "原文不进事件");
		h.confirm(fixId);
		await h.idle();
		assert.match(h.executor.specs.at(-1)!.prompt, /上下文更正[^\n]*v1[^\n]*v2/);
		assert.deepEqual(recalls(h), []);
	});

	test("从今以后不适用：不追已验收的；没验收、只装过的列出来，不偷偷重跑", async (h) => {
		const memory = rule(h, BAD);
		await accepted(h, "修复登录超时", citing);
		h.executor.script = silent;
		const pending = await h.run("修复登录超时的提示文案");
		const out = h.app.staleMemory(owner, memory);
		assert.equal(out.rerun, false);
		const view = h.app.recall(owner, out.recall!);
		assert.deepEqual(view.tasks.map((t) => [t.taskId, t.strength]), [[pending, "loaded"]]);
		assert.equal(h.task(pending).runs, 1);
		h.app.actRecall(alice, out.recall!, { taskId: pending, action: "fix" });
		await h.idle();
		assert.equal(h.task(pending).runs, 2);
		assert.match(h.executor.specs.at(-1)!.prompt, /上下文更正/);
	});

	test("逃逸缺陷：沿学到的记忆往下找，一条收件箱项", async (h) => {
		const first = await accepted(h, "修复登录超时", async (run) => {
			run.write("src/a.ts", "x");
			return run.complete({ learned: [{ content: "登录超时的重试次数固定为 9", subject: "重试" }] });
		});
		h.app.confirmMemory(owner, h.app.memory.list(owner).find((m) => m.content.includes("固定为 9"))!.id);
		const second = await accepted(h, "调整登录超时的重试次数", citing);
		h.app.reportDefect(alice, first, "线上重试风暴");
		assert.equal(recalls(h, "alice").length, 1);
		const view = h.app.recall(alice, recalls(h, "alice")[0]!.recall!);
		assert.deepEqual(view.tasks.map((t) => t.taskId), [second]);
		assert.equal(view.learned[0]!.status, "proposed");
	});

	test("一层层传下去，到头了要说没走完", async (h) => {
		const memory = rule(h, "链条第0环：修复登录超时");
		for (let i = 1; i <= 6; i++) {
			await accepted(h, `修复登录超时的链条 ${i}`, async (run) => {
				run.write("src/a.ts", String(i));
				const cite = new RegExp(`\\[(M\\d+)\\] \\([^\\n]*链条第${i - 1}环`).exec(run.spec.prompt)![1]!;
				return run.complete({ cited: [{ cite }], learned: [{ content: `链条第${i}环：修复登录超时`, subject: `链${i}` }] });
			});
			h.app.confirmMemory(owner, h.app.memory.list(owner).find((m) => m.content.startsWith(`链条第${i}环`))!.id);
		}
		const view = h.app.recall(owner, h.app.recallMemory(owner, memory).recall!);
		assert.equal(view.truncated, true);
		assert.equal(view.depthCap, 4);
		assert.equal(view.learned.length, 4);
	});

	test("看不见的任务和记忆只报个数；旁人没有权限动手", async (h) => {
		const memory = h.app.writeMemory(as("root"), { namespace: "org", layer: "org", content: BAD, source: { kind: "human_stated", ref: "t", author: "root" } }).memory.id;
		await accepted(h, "修复登录超时", citing);
		const hidden = await accepted(h, "修复登录超时", citing, { project: "secret", actor: "mallory" });
		const recall = h.app.staleMemory(as("root"), memory, undefined, { was: "wrong" }).recall!;
		const view = h.app.recall(alice, recall);
		assert.equal(view.hiddenTasks, 1);
		assert.ok(!JSON.stringify(view).includes(hidden));
		assert.throws(() => h.app.actRecall(alice, recall, { taskId: hidden, action: "fine" }), /没有这个任务/);
		assert.throws(() => h.app.actRecall(as("wendy"), recall, { taskId: view.tasks[0]!.taskId, action: "fine" }), /只有委派人/);
		assert.throws(() => h.app.recall(as("olivia", "t2"), recall), /不存在/);
		assert.throws(() => h.app.recallMemory(as("wendy"), memory), /无权/);
	});
});

describe("长任务与超长对话", () => {
	test("八十轮意见，每一条都还在下一次运行的提示词里", async (h) => {
		h.executor.script = async (run) => {
			run.write("src/a.ts", run.spec.runId);
			return run.complete({ summary: "本轮做了很多改动。".repeat(100) });
		};
		const id = await h.run("修复登录超时");
		for (let i = 0; i < 80; i++) {
			const { version } = h.app.card(alice, id);
			h.app.requestChanges(alice, id, { expectedVersion: version, summary: `第${i}轮意见：边界情况${i}要处理，${"细节说明".repeat(30)}`, commentIds: [], cause: "execution" });
			await h.idle();
		}
		const last = h.executor.specs.at(-1)!.prompt;
		assert.deepEqual(Array.from({ length: 80 }, (_, i) => i).filter((i) => !last.includes(`边界情况${i}要`)), []);
		assert.equal(h.task(id).comments.filter((c) => c.text.includes("放不下")).length, 0);
	});

	test("意见多到实在放不下：任务上说一次少带了多少，不悄悄丢", async (h) => {
		h.executor.script = async (run) => {
			run.write("src/a.ts", run.spec.runId);
			return run.complete({});
		};
		const id = await h.run("修复登录超时");
		for (let i = 0; i < 170; i++) {
			const { version } = h.app.card(alice, id);
			h.app.requestChanges(alice, id, { expectedVersion: version, summary: `第${i}轮意见：边界情况${i}要处理，${"细节说明".repeat(30)}`, commentIds: [], cause: "execution" });
			await h.idle();
		}
		assert.equal(h.task(id).state, "in_review");
		assert.ok(h.executor.specs.at(-1)!.prompt.includes("边界情况169要"));
		assert.equal(h.task(id).comments.filter((c) => c.text.includes("放不下")).length, 1);
	});

	test("第一次报对话超长：同一工作区换新会话再试，再超长才算失败", async (h) => {
		let n = 0;
		h.executor.script = async (run) => {
			run.write("src/a.ts", "做到一半");
			return ++n === 1 ? { kind: "failed", reason: "API Error: prompt is too long" } : run.complete({});
		};
		const id = await h.run("修复登录超时");
		assert.equal(h.task(id).state, "in_review", JSON.stringify(h.task(id).failure));
		const [first, second] = h.executor.specs;
		assert.equal(first!.freshConversation, undefined);
		assert.equal(second!.freshConversation, true);
		assert.equal(second!.sessionRef, first!.sessionRef, "工作区不换");
		assert.match(second!.prompt, /新会话/);
		assert.match(second!.prompt, /修复登录超时/);

		h.executor.script = async () => ({ kind: "failed", reason: "prompt is too long" });
		const again = await h.run("修复登录超时的提示文案");
		assert.equal(h.task(again).state, "failed");
		assert.equal(h.task(again).runs, 2);
	}, { agentTools: true });

	test("执行端开不了新会话的（网关），超长照旧算失败", async (h) => {
		h.executor.script = async () => ({ kind: "failed", reason: "prompt is too long" });
		const id = await h.run("修复登录超时");
		assert.equal(h.task(id).state, "failed");
		assert.equal(h.task(id).runs, 1);
	});
});

/** 只认下面这对说法矛盾的假模型 */
const judge = (seen: { content: string; others: { id: string; content: string }[] }[], answer?: unknown) => async (request: { content: string; others: { id: string; content: string }[] }): Promise<string[]> => {
	seen.push(request);
	return (answer as string[] | undefined) ?? request.others.filter((o) => /pnpm|yarn/.test(o.content) && /pnpm|yarn/.test(request.content)).map((o) => o.id);
};
const asked: Parameters<ReturnType<typeof judge>>[0][] = [];
const write = (h: Harness, content: string) => h.app.writeMemory(owner, { namespace: "project:web", layer: "project", content, source: { kind: "human_stated", ref: "doc:x@1", author: "olivia" } });

describe("字面看不出的矛盾交给模型看一眼", () => {
	test("一个词都不重样的也送得到；范围很大时只给一批", async (h) => {
		asked.length = 0;
		const a = write(h, "包管理器统一用 pnpm").memory.id;
		for (let i = 0; i < 80; i++) write(h, `第 ${i} 号模块由 ${i} 组负责`);
		await h.app.idle();
		asked.length = 0;
		write(h, "装依赖走 yarn");
		await h.app.idle();
		assert.equal(asked[0]!.others.length, 60);
		h.app.staleMemory(owner, a);
		const b = write(h, "包管理器统一用 npm").memory.id;
		await h.app.idle();
		asked.length = 0;
		write(h, "依赖安装走 yarn 命令");
		await h.app.idle();
		assert.ok(asked[0]!.others.some((o) => o.id === b));
	}, { judge: judge(asked) });

	test("只提醒不取代；负责人选一条；清单里看得到", async (h) => {
		asked.length = 0;
		const a = write(h, "包管理器用 pnpm").memory.id;
		const b = write(h, "包管理器用 yarn").memory.id;
		await h.app.idle();
		assert.equal(asked.length, 1);
		assert.deepEqual(asked[0]!.others.map((o) => o.id), [a]);
		const notices = h.app.memory.notices(owner);
		assert.deepEqual(notices.map((n) => [n.kind, n.memoryId, n.otherId]), [["possible_conflict", b, a]]);
		assert.deepEqual(h.app.memory.list(owner).map((m) => m.status), ["active", "active"]);
		h.executor.script = silent;
		const id = await h.run("配置包管理器 pnpm yarn");
		assert.deepEqual(h.app.memory.manifest(alice, latest(h, id)).conflicts, [[b, a]]);
		h.app.learning.resolveConflict(owner, notices[0]!.id, "both", "前端仓库");
		const current = h.app.memory.list(owner).filter((m) => m.status === "active").map((m) => m.content).sort();
		assert.deepEqual(current, ["包管理器用 pnpm", "包管理器用 yarn（只适用于：前端仓库）"]);
	}, { judge: judge(asked) });

	test("模型答得不成样子就当没说", async (h) => {
		write(h, "包管理器用 pnpm");
		write(h, "包管理器用 yarn");
		await h.app.idle();
		assert.deepEqual(h.app.memory.notices(owner), []);
	}, { judge: judge([], ["mem_不存在", 3] as unknown) });

	test("每次写入不扫整个范围", async (h) => {
		const save = (i: number) => h.app.memory.write(owner, { namespace: "project:web", layer: "project", content: `模块${i} 的接口超时时间按网关配置读取，不在代码里写死 ${i}`, source: { kind: "human_stated", ref: "doc:x@1", author: "olivia" } });
		const batch = (from: number): number => {
			const start = performance.now();
			h.db.tx(() => {
				for (let i = from; i < from + 200; i++) save(i);
			});
			return performance.now() - start;
		};
		const took = Array.from({ length: 8 }, (_, i) => batch(i * 200));
		// 范围里已有一千多条时，一批的耗时不该跟着条数翻几倍
		assert.ok(took[7]! < took[1]! * 2.5, took.map((t) => Math.round(t)).join(","));
		assert.equal(save(7).entry.content.startsWith("模块7 "), true);
		assert.equal(h.app.memory.list(owner).length, 1600);
	});
});

describe("自己说过的话，导得出也删得掉", () => {
	const said = (h: Harness) => h.app.writeMemory(owner, {
		namespace: "project:web", layer: "project", content: "发布前要找我过一眼 SECRETWORD",
		source: { kind: "human_stated", ref: "review:task_x#cmt_1", author: "alice", quote: "发布前要找我过一眼 SECRETWORD" },
	}).memory.id;

	test("记进项目记忆的原话：作者能导出、能删；墓碑不含内容，负责人知道少了一条", async (h) => {
		const id = said(h);
		assert.deepEqual(h.app.memory.exportAll(alice, { owner: "alice" }).entries.map((e) => e.id), [id]);
		assert.throws(() => h.app.memory.erase(as("wendy"), id), /无权/);
		h.app.memory.erase(alice, id);
		assert.deepEqual(h.app.memory.list(owner), []);
		const notice = h.app.memory.notices(owner).find((n) => n.memoryId === id)!;
		assert.equal(notice.kind, "erased");
		assert.match(notice.message, /alice/);
		assert.ok(!notice.message.includes("SECRETWORD"));
		assert.ok(!JSON.stringify(h.db.all("SELECT * FROM memory_notices")).includes("SECRETWORD"));
		h.app.memory.closeNotice(owner, notice.id);
		assert.deepEqual(h.app.memory.notices(owner), []);
	});

	test("负责人自己删的不用通知自己；别项目、别租户的人删不了", async (h) => {
		const id = said(h);
		assert.throws(() => h.app.memory.erase(as("mallory", "t2"), id), /不存在/);
		h.app.memory.erase(owner, id);
		assert.deepEqual(h.app.memory.notices(owner), []);
	});
});
