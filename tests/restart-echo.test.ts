import assert from "node:assert/strict";
import { spawn, type ChildProcess } from "node:child_process";
import { once } from "node:events";
import { existsSync, mkdtempSync, readFileSync, readdirSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import { fileURLToPath } from "node:url";
import { WebSocket } from "ws";
import { watchEvents } from "@earendil-works/pi-durable";
import { BACKGROUND_CONTEXT } from "@earendil-works/chord/context";
import { AuditLog } from "../src/audit/log.ts";
import { ModelGateway } from "../src/modelgw/server.ts";
import type { ClientEvent } from "../src/protocol/types.ts";
import { QUEUED_PREVIEW_BYTES, QUEUED_PREVIEW_ITEMS, HarnessHost } from "../src/runtime/harness-host.ts";
import { DEFAULT_LIMITS } from "../src/gateway/transport.ts";
import { initialState, reduce } from "../web/view-model.js";
import { fixture } from "./fixtures/durable.ts";

/**
 * S11（W11）：服务端重启恢复后新消息回显延迟（restart-echo）。
 *
 * 现象：会话忙（durable 恢复后继续跑的任务链，或不重启的普通运行中 run）时发新 prompt，
 * 用户消息的回显（message.start role=user）要等整条任务链跑完才出现。根因是 durable 的
 * followUp 通用语义：繁忙会话的输入先进 InboxDoc 排队、到 run 的 final 边界才 placed
 * （复现与对照证据见 docs/implementation/restart-echo.md），重启并非特有，只是链更长。
 *
 * 修法（不触碰 durable 放置时机/幂等/审批语义）：排队输入的 text/actor 由网关从
 * InboxDoc + AuthorsDoc 补进快照与 inbox_update 事件 —— 受理即可见。
 *
 * r1（codex round-1）：①出口预算——排队文本只作预览下发（前 QUEUED_PREVIEW_ITEMS=8 项、
 * 每项 QUEUED_PREVIEW_BYTES=2KiB 码点边界截断，其余只给 {id,mode}），inbox 序列化上界
 * ≈ 8×2KiB×6 ≈ 96KiB，快照/实时/overflow 快照共用同一出口，大队列不再撞 2MiB 帧上限
 * 断连；补齐只按 id 单键反查，不再全量扫描 submission 历史。②快照一致性——补齐以传入
 * 快照的 inbox 成员与顺序为准，绝不增删成员（placed/入队交错不改变快照内容）。
 *
 * 两组用例分别覆盖「重启恢复」与「不重启对照」，断言的核心是同一性质：
 * 带文本的 inbox.update 必须在**当前 run 仍在跑时**到达（受理即可见），
 * 且最终 placed 的回显仍然照常到达。
 */

const REPO = fileURLToPath(new URL("..", import.meta.url));

function webSources(): { file: string; text: string }[] {
	return readdirSync(join(REPO, "web"), { recursive: true, encoding: "utf8" })
		.filter((f) => f.endsWith(".js") || f.endsWith(".html"))
		.map((f) => ({ file: f, text: readFileSync(join(REPO, "web", f), "utf8") }));
}

/** 等待谓词成立；超时抛错（消息含场景说明，方便定位是哪段时序没到） */
async function wait(predicate: () => boolean | Promise<boolean>, what: string, ms = 30_000) {
	const deadline = Date.now() + ms;
	while (!(await predicate())) {
		if (Date.now() > deadline) throw new Error(`等待超时：${what}`);
		await new Promise((resolve) => setTimeout(resolve, 10));
	}
}

/** 带 text 的排队输入事件（受理即可见的回显本体） */
function queuedTextEvents(events: ClientEvent[], text: string): Extract<ClientEvent, { type: "inbox.update" }>[] {
	return events.flatMap((event) => event.type === "inbox.update" && event.items.some((item) => item.text === text)
		? [event as Extract<ClientEvent, { type: "inbox.update" }>] : []);
}

function alive(pid: number): boolean {
	try { process.kill(pid, 0); return true; } catch { return false; }
}

/** 用户回显：role=user 的 message.start 之后的 message.end（携带完整文本） */
async function waitForUserEcho(events: ClientEvent[], text: string, what: string) {
	await wait(() => events.some((event) => event.type === "message.end" && event.text === text
		&& events.some((start) => start.type === "message.start" && start.role === "user")), what);
}

interface Gateway {
	port: number; child: ChildProcess;
}
async function launchGateway(dir: string, modelPort: number): Promise<Gateway> {
	const child = spawn(process.execPath, [join(REPO, "tests/fixtures/gateway-process.ts")], {
		env: { PATH: process.env.PATH, PERIMETER_TEST_ROOT: dir, PERIMETER_TEST_MODEL_URL: `http://127.0.0.1:${modelPort}/v1` },
		stdio: ["ignore", "pipe", "inherit"],
	});
	// 端口行与「提前退出」竞速：网关启动即败（如 state-lock 对被杀网关的 pid 被快速复用
	// 误判为活实例的 S3c-4a 已知环境竞态）时立刻给出可辨认的错误，不等满测试超时
	const [chunk] = await Promise.race([
		once(child.stdout!, "data"),
		once(child, "exit").then(() => { throw new Error("网关进程未打印端口即退出（state-lock 拒绝启动；pid 复用误判属已知环境竞态 S3c-4a，重跑即可）"); }),
	]) as [Buffer];
	return { port: JSON.parse(String(chunk)).port as number, child };
}

async function connect(port: number, sessionId: string, actor: string) {
	const ws = new WebSocket(`ws://127.0.0.1:${port}/?token=test-gateway-token&session=${sessionId}&actor=${actor}`);
	const events: ClientEvent[] = [];
	ws.on("message", (raw) => {
		const frame = JSON.parse(String(raw));
		if (frame.event) events.push(frame.event as ClientEvent);
	});
	await once(ws, "open");
	await wait(() => events.some((event) => event.type === "session.ready"), "session.ready");
	return { ws, events };
}

/** attach 到已运行的会话（不发 session.ready，那是首次 start 才有的帧；等快照即可） */
async function attachRunning(port: number, sessionId: string, actor: string) {
	const ws = new WebSocket(`ws://127.0.0.1:${port}/?token=test-gateway-token&session=${sessionId}&actor=${actor}`);
	const events: ClientEvent[] = [];
	ws.on("message", (raw) => {
		const frame = JSON.parse(String(raw));
		if (frame.event) events.push(frame.event as ClientEvent);
	});
	await once(ws, "open");
	await wait(() => events.some((event) => event.type === "session.snapshot"), "session.snapshot");
	return { ws, events };
}

/** 共用起停：mock 模型（脚本按请求次数取条目，网关重启后续跑会消费下一条）+ 模型网关；
 * dir 同时作为网关的 workspaceRoot/stateRoot（重启用同一目录）。
 * injectStartupFault：r2 回归注入点——在等端口前注入启动窗口故障（如 mock 端口报告前退出） */
async function withModel(
	script: unknown[],
	run: (modelPort: number, dir: string) => Promise<void>,
	injectStartupFault?: (mock: ChildProcess, dir: string) => Promise<void>,
) {
	const dir = mkdtempSync(join(tmpdir(), "restart-echo-"));
	const mock = spawn(process.execPath, [join(REPO, "tests/fixtures/mock-model.mjs"), "0", JSON.stringify(script)]);
	if (injectStartupFault) await injectStartupFault(mock, dir);
	// 启动窗口（等端口/开审计/listen）任何失败都不得孤儿化 mock：mock 启动即败时
	// once("data") 永不 resolve 曾把测试挂到超时、把 mock 留给 PID 1（历史孤儿来源之一）
	let model: ModelGateway | undefined;
	let audit: AuditLog | undefined;
	try {
		const chunk = await new Promise<Buffer>((resolve, reject) => {
			if (mock.exitCode !== null || mock.signalCode !== null) {
				reject(new Error("mock 模型未报告端口即退出"));
				return;
			}
			const timer = setTimeout(() => reject(new Error("mock 模型启动超时")), 10_000);
			const onExit = (): void => { clearTimeout(timer); reject(new Error("mock 模型未报告端口即退出")); };
			mock.once("exit", onExit);
			mock.stdout!.once("data", (d: Buffer) => { clearTimeout(timer); mock.removeListener("exit", onExit); resolve(d); });
		});
		audit = AuditLog.open(join(dir, "model.jsonl"));
		// token 必须与 tests/fixtures/gateway-process.ts 的出站凭证一致（网关 → 模型网关 Bearer）
		model = new ModelGateway({ port: 0, host: "127.0.0.1", token: "test-model-token", egressAllowlist: ["127.0.0.1"], audit: audit!,
			upstreams: [{ id: "mock", baseUrl: `http://127.0.0.1:${JSON.parse(String(chunk)).port}/v1`, apiKey: "dummy" }] });
		const modelPort = await model.listen();
		await run(modelPort, dir);
	} finally {
		try { if (model) await model.close(); } finally {
			try { audit?.close(); } finally {
				mock.kill();
				rmSync(dir, { recursive: true, force: true });
			}
		}
	}
}

test("重启恢复：续跑任务链仍在跑时发 prompt，受理（带 text 的排队事件）立即可见，placed 回显照常到达", async () => {
	const RESUMED_TEXT = "r1-恢复续跑";
	const NEW_TEXT = "重启后新消息";
	await withModel([
		{ text: "r1-第一次", delayMs: 2000 },
		{ text: RESUMED_TEXT, delayMs: 6000 },
		{ text: "r2-run" },
	], async (modelPort, dir) => {
		const sockets: WebSocket[] = [];
		let gateway = await launchGateway(dir, modelPort);
		try {
			const first = await connect(gateway.port, "echo", "owner");
			sockets.push(first.ws);
			first.ws.send(JSON.stringify({ type: "prompt", text: "长任务一", requestId: "one" }));
			await wait(() => first.events.some((event) => event.type === "agent.start"), "r1 agent.start");
			// r1 回显（空闲会话）照常立即到达 —— 与繁忙场景形成对照
			assert.ok(first.events.some((event) => event.type === "message.start" && event.role === "user"), "空闲会话回显应立即到达");
			// 运行中 kill -9，同 stateRoot 重启恢复（mock 模型不动，续跑消费下一条脚本）。
			// r1 加固：等到首条文本已流式到达再撑 400ms（部分生成的持久化节流窗 100ms，见
			// vendor generation.js）才 kill —— 钉死恢复路径为「已提交部分生成 → 恢复时转为
			// aborted entry、续跑重新请求下一条脚本」，否则 kill 落在请求发出前/部分提交前，
			// 续跑会重新消费第 1 条脚本、断言的 RESUMED_TEXT 永不出现（三路竞态，曾以
			// 1/5～1/8 概率偶发红）
			await wait(() => first.events.some((event) => event.type === "message.text" && event.delta === "r1-第一次"), "r1 首条文本已流式到达");
			await new Promise((resolve) => setTimeout(resolve, 400));
			const exit = once(gateway.child, "exit");
			gateway.child.kill("SIGKILL");
			await exit;
			gateway = await launchGateway(dir, modelPort);
			const next = await connect(gateway.port, "echo", "owner");
			sockets.push(next.ws);

			// 恢复后立即发新消息（续跑被 mock 持住 6s，窗口充分宽）
			const tSend = Date.now();
			next.ws.send(JSON.stringify({ type: "prompt", text: NEW_TEXT, requestId: "two" }));
			await wait(() => queuedTextEvents(next.events, NEW_TEXT).length > 0, "带 text 的排队事件（受理即可见）", 15_000);
			const queuedLatency = Date.now() - tSend;

			// 受理即可见：排队事件带文本与归属，且此刻整条链仍在跑（placed 回显未到、续跑未结束）
			const queued = queuedTextEvents(next.events, NEW_TEXT)[0]!;
			assert.deepEqual(queued.items.filter((item) => item.text === NEW_TEXT),
				[{ id: queued.items.find((item) => item.text === NEW_TEXT)!.id, mode: "followUp", text: NEW_TEXT, actor: "owner" }],
				"排队事件必须带 text 与 actor（受理即可见的回显本体）");
			assert.ok(queuedLatency < 3000, `受理延迟应远小于任务链时长，实际 ${queuedLatency}ms`);
			assert.ok(!next.events.some((event) => event.type === "message.start" && event.role === "user"),
				"placed 回显此时不应到达（任务链仍在跑）——这是 durable followUp 的既有语义");
			const stateAtAccept = next.events.reduce(reduce, initialState());
			assert.equal(stateAtAccept.streaming, true, "受理时续跑任务链应仍在进行");
			assert.ok(!next.events.some((event) => event.type === "message.end" && event.text === RESUMED_TEXT),
				"续跑 run 此时不应已结束");

			// placed 回显照常到达（durable 放置时机未变），排队条目随放置清空
			await waitForUserEcho(next.events, NEW_TEXT, "placed 回显（等续跑链结束）");
			assert.ok(next.events.some((event) => event.type === "message.end" && event.text === RESUMED_TEXT), "续跑 run 应已结束");
			// 同一次提交里先发消息、再发队列更新，两者是两帧：回显到了，清空那一帧可能还在路上
			await wait(() => next.events.reduce(reduce, initialState()).inbox.length === 0, "placed 后排队条目应清空", 5_000);
			const finalState = next.events.reduce(reduce, initialState());
			assert.deepEqual(finalState.inbox, [], "placed 后排队条目应清空");
			assert.ok(finalState.messages.some((message) => message.role === "user" && message.text === NEW_TEXT && message.actor === "owner"),
				"用户消息应以 owner 归属进入 transcript");
		} finally {
			for (const socket of sockets) socket.terminate();
			const exit = once(gateway.child, "exit");
			gateway.child.kill("SIGTERM");
			await exit;
		}
	});
});

test("对照（不重启）：运行中发 prompt 同样受理即可见 —— 证明延迟是 followUp 通用语义而非重启特有", async () => {
	const RUNNING_TEXT = "r1-进行中";
	const NEW_TEXT = "对照新消息";
	await withModel([
		{ text: RUNNING_TEXT, delayMs: 4000 },
		{ text: "r2-run" },
	], async (modelPort, dir) => {
		const gateway = await launchGateway(dir, modelPort);
		const sockets: WebSocket[] = [];
		try {
			const conn = await connect(gateway.port, "echo", "owner");
			sockets.push(conn.ws);
			conn.ws.send(JSON.stringify({ type: "prompt", text: "对照长任务", requestId: "one" }));
			await wait(() => conn.events.some((event) => event.type === "agent.start"), "r1 agent.start");

			const tSend = Date.now();
			conn.ws.send(JSON.stringify({ type: "prompt", text: NEW_TEXT, requestId: "two" }));
			await wait(() => queuedTextEvents(conn.events, NEW_TEXT).length > 0, "带 text 的排队事件（受理即可见）", 15_000);
			const queuedLatency = Date.now() - tSend;

			const queued = queuedTextEvents(conn.events, NEW_TEXT)[0]!;
			assert.ok(queued.items.some((item) => item.text === NEW_TEXT && item.actor === "owner"), "排队事件必须带 text 与 actor");
			assert.ok(queuedLatency < 3000, `受理延迟应远小于 run 时长，实际 ${queuedLatency}ms`);
			assert.ok(!conn.events.some((event) => event.type === "message.end" && event.text === RUNNING_TEXT), "当前 run 此时不应已结束");
			assert.ok(!conn.events.some((event) => event.type === "message.end" && event.text === NEW_TEXT),
				"placed 回显此时不应到达");

			await waitForUserEcho(conn.events, NEW_TEXT, "placed 回显（等当前 run 结束）");
			assert.ok(conn.events.some((event) => event.type === "message.end" && event.text === RUNNING_TEXT), "当前 run 应已结束");
		} finally {
			for (const socket of sockets) socket.terminate();
			const exit = once(gateway.child, "exit");
			gateway.child.kill("SIGTERM");
			await exit;
		}
	});
});

test("HarnessHost 排队输入视图：受理后 view.inbox 带 text/actor，placed 后消失且归属进入 transcript", async () => {
	await fixture([{ text: "工作中", delayMs: 2000 }, { text: "完成" }], async (host) => {
		const first = await host.submit("第一件事", "r1");
		await wait(async () => (await host.view()).streaming, "r1 进入运行", 15_000);
		// 繁忙中排队第二条（followUp）——受理即进 InboxDoc
		await host.submit("第二件事", "r2", "followUp", "alice");
		const busy = await host.view();
		assert.deepEqual(busy.inbox, [{ id: busy.inbox[0]?.id, mode: "followUp", text: "第二件事", actor: "alice" }],
			"排队输入必须带 text 与 actor（受理即可见）");
		assert.ok(!busy.messages.some((message) => message.role === "user" && message.text === "第二件事"),
			"placed 回显此时不应存在（仍在排队）");
		await first.wait(BACKGROUND_CONTEXT);
		const done = await host.view();
		assert.deepEqual(done.inbox, [], "placed 后排队条目应清空");
		assert.ok(done.messages.some((message) => message.role === "user" && message.text === "第二件事" && message.actor === "alice"),
			"用户消息应以 alice 归属进入 transcript");
	});
});

test("预览预算（r1）：只随队列前 8 条下发 text/actor（其余仅 {id,mode}），单项 2KiB 码点边界截断", async () => {
	await fixture([{ text: "占位跑", delayMs: 8000 }], async (host) => {
		await host.submit("忙碌任务", "busy");
		await wait(async () => (await host.view()).streaming, "busy 进入运行", 15_000);
		const LONG = "长".repeat(900); // 2700 字节 > 2KiB；「长」3 字节，截到 682 个全字符（2046 字节）
		for (let i = 0; i < 8; i++) await host.submit(i === 5 ? LONG : `第${i}条`, `q${i}`);
		await host.submit("第九条", "q8");
		await host.submit("第十条", "q9");
		const view = await host.view();
		assert.equal(view.inbox.length, 10, "10 条 followUp 都应在队列（放置语义未变）");
		view.inbox.forEach((item, i) => {
			if (i < QUEUED_PREVIEW_ITEMS) {
				assert.equal(item.actor, "alice", `前 8 项必须带归属（第 ${i} 项）`);
				assert.notEqual(item.text, undefined, `前 8 项必须带文本预览（第 ${i} 项）`);
			} else {
				assert.deepEqual(item, { id: item.id, mode: "followUp" }, `第 9 条起只给 {id,mode}（实际第 ${i + 1} 项）`);
			}
		});
		const long = view.inbox[5]!;
		// 码点边界：2048 字节处落在「长」的续字节上，回退到 2046 字节（682 个全字符），不劈开字符
		assert.equal(long.text, "长".repeat(682), "预览必须按码点边界截断");
		assert.equal(long.truncated, true);
		assert.equal(long.originalBytes, 2700);
		assert.ok(Buffer.byteLength(long.text!, "utf8") <= QUEUED_PREVIEW_BYTES, "预览不得超过 2KiB");
	});
});

test("快照一致性（r1）：补齐以传入快照成员为准 —— placed 竞态不丢成员、快照后入队项不混入", async () => {
	const CAPTURED = "快照时排队甲";
	const LATE = "快照后入队乙";
	await fixture([{ text: "第一跑", delayMs: 3000 }, { text: "第二跑", delayMs: 8000 }], async (host) => {
		const first = await host.submit("忙碌任务", "busy");
		await wait(async () => (await host.view()).streaming, "busy 进入运行", 15_000);
		await host.submit(CAPTURED, "cap", "followUp", "alice");
		// 捕获快照（#view 收到的同一形态）：此刻队列只有甲
		const capture = await watchEvents(host.harness, host.root.id, BACKGROUND_CONTEXT);
		const members = capture.snapshot.inbox;
		await capture.stop();
		assert.equal(members.length, 1, "捕获时队列应只有甲");
		// 快照捕获之后：乙入队；随后甲被 placed（第一跑结束的 final 边界，one-at-a-time）
		await host.submit(LATE, "late", "followUp", "bob");
		await first.wait(BACKGROUND_CONTEXT);
		await wait(async () => (await host.view()).inbox.some((item) => item.text === LATE), "甲已 placed、乙在队列", 15_000);
		// 用捕获时的成员补齐（真实存储反查）：成员与顺序不变，不增不删 ——
		// 甲已 placed（InboxDoc 查不到 content）→ 回退 {id,mode}；乙不得混入快照
		const view = await host.queuedView(members);
		assert.deepEqual(view, [{ id: String(members[0]!.id), mode: "followUp" }],
			"快照成员甲必须保留（placed 后回退 {id,mode}），且不得混入快照后才入队的乙");
	});
});

test("出口预算（r1）：忙时排队 33 条 64KiB 控制字符 prompt —— 连接不断、帧在预算推导上界内", async () => {
	const BIG = "\u0001".repeat(64 * 1024); // 64KiB 字节；JSON 转义最坏（\u0001 每字节 6 字符）
	const COUNT = 33;
	await withModel([{ text: "慢任务", delayMs: 30_000 }], async (modelPort, dir) => {
		const gateway = await launchGateway(dir, modelPort);
		const sockets: WebSocket[] = [];
		try {
			const first = await connect(gateway.port, "budget", "owner");
			sockets.push(first.ws);
			let closed: string | undefined;
			let maxFrame = 0;
			first.ws.on("close", (code) => { closed = String(code); });
			first.ws.on("message", (raw) => { maxFrame = Math.max(maxFrame, Buffer.byteLength(String(raw))); });

			first.ws.send(JSON.stringify({ type: "prompt", text: "慢任务", requestId: "busy" }));
			await wait(() => first.events.some((event) => event.type === "agent.start"), "busy run start");
			const queued = () => first.events.findLast((event): event is Extract<ClientEvent, { type: "inbox.update" }> => event.type === "inbox.update")?.items.length ?? 0;
			// 服务端限速 20 条/秒，按收到的时刻计：60ms/条（16.7 条/秒），且上一条入队了才发下一条 ——
			// 否则服务端停顿 200ms 以上，积压的几条会挤进同一秒，触发限速断连
			for (let i = 0; i < COUNT; i++) {
				first.ws.send(JSON.stringify({ type: "prompt", text: BIG, requestId: `q${i}` }));
				await new Promise((resolve) => setTimeout(resolve, 60));
				await wait(() => closed !== undefined || queued() > i, `第 ${i + 1} 条进入服务端队列`, 15_000);
				assert.equal(closed, undefined, "排队期间连接不得被关闭");
			}
			assert.ok(queued() >= COUNT, "33 条全部进入服务端队列");
			assert.equal(closed, undefined, "现有连接不得被 1009/1013 关闭（r1 前全量文本会撞 2MiB 帧上限）");
			assert.ok(maxFrame < DEFAULT_LIMITS.maxFrameBytes, `帧字节必须 < maxFrameBytes(2MiB)，实际 ${maxFrame}`);
			// 预览预算推导上界：8 项×2KiB×6（JSON 最坏转义）≈ 96KiB + 快照固定面 96KiB 余量
			// （messages/tools/audit 本场景均小）。去掉任一上限本断言即红：去条目数上限 →
			// 33 项预览 ≈ 405KiB；去单项预览上限 → 8×64KiB 转义 ≈ 3.1MiB 直接 1009
			const bound = QUEUED_PREVIEW_ITEMS * QUEUED_PREVIEW_BYTES * 6 + 96 * 1024;
			assert.ok(maxFrame <= bound, `帧必须 ≤ 预览预算推导上界 ${bound} 字节，实际 ${maxFrame}`);

			// 新连接 attach 成功：快照可达、成员不丢、只有前 8 项带预览
			const second = await attachRunning(gateway.port, "budget", "owner");
			sockets.push(second.ws);
			const snap = second.events.find((event) => event.type === "session.snapshot") as Extract<ClientEvent, { type: "session.snapshot" }> | undefined;
			assert.ok(snap, "新连接必须收到完整快照");
			assert.equal(snap.view.inbox.length, COUNT, "快照 inbox 必须含全部排队项（不丢成员）");
			const previews = snap.view.inbox.filter((item) => item.text !== undefined);
			assert.equal(previews.length, QUEUED_PREVIEW_ITEMS, "只有前 8 项带文本预览");
			for (const item of previews) {
				assert.equal(item.text, "\u0001".repeat(QUEUED_PREVIEW_BYTES), "预览是 2KiB 码点边界截断");
				assert.equal(item.truncated, true);
				assert.equal(item.originalBytes, 64 * 1024);
				assert.equal(item.actor, "owner");
			}

			// resume 重连：带 lastSeq/epoch 回连只补缺失增量（断开期间的排队事件），不断连不回退快照
			let lastSeq = 0;
			let epoch = "";
			const probe = new WebSocket(`ws://127.0.0.1:${gateway.port}/?token=test-gateway-token&session=budget&actor=owner`);
			sockets.push(probe);
			probe.on("message", (raw) => {
				const frame = JSON.parse(String(raw)) as { type?: string; control?: string; lastSeq?: number; epoch?: string; seq?: number };
				if (frame.type === "control" && frame.control === "attached") { lastSeq = frame.lastSeq!; epoch = frame.epoch!; }
				else if (frame.seq !== undefined) lastSeq = Math.max(lastSeq, frame.seq);
			});
			await once(probe, "open");
			await wait(() => lastSeq > 0 && epoch !== "", "attached 控制帧（取 lastSeq/epoch）");
			probe.close();
			await once(probe, "close");
			first.ws.send(JSON.stringify({ type: "prompt", text: BIG, requestId: "after-close" }));
			await new Promise((resolve) => setTimeout(resolve, 300));
			const reentry = new WebSocket(`ws://127.0.0.1:${gateway.port}/?token=test-gateway-token&session=budget&actor=owner&lastSeq=${lastSeq}&epoch=${encodeURIComponent(epoch)}`);
			sockets.push(reentry);
			const missed: ClientEvent[] = [];
			let resumeClosed: string | undefined;
			reentry.on("close", (code) => { resumeClosed = String(code); });
			reentry.on("message", (raw) => {
				const frame = JSON.parse(String(raw)) as { seq?: number; event?: ClientEvent };
				if (frame.seq !== undefined && frame.event) missed.push(frame.event);
			});
			await once(reentry, "open");
			await wait(() => missed.some((event) => event.type === "inbox.update"
				&& (event as Extract<ClientEvent, { type: "inbox.update" }>).items.length >= COUNT + 1), "resume 补发断开期间的排队增量", 15_000);
			assert.equal(resumeClosed, undefined, "resume 重连不得被关闭");
			assert.ok(!missed.some((event) => event.type === "session.snapshot"), "resume 命中窗口时应只补增量，不回退全量快照");
		} finally {
			for (const socket of sockets) socket.terminate();
			const exit = once(gateway.child, "exit");
			gateway.child.kill("SIGTERM");
			await exit;
		}
	});
});

test("源码级守卫：排队输入卡片走 textContent 渲染且文案来自 labels", () => {
	const app = webSources().find((source) => source.file === "app.js");
	assert.ok(app, "web/app.js 缺失");
	// 渲染走 node()（textContent），不得为排队卡片引入 HTML 拼接
	assert.ok(app.text.includes('node("div", `${labels.queuedMessage}'), "排队输入卡片应经 node()（textContent）渲染");
	assert.ok(app.text.includes("item.truncated"), "排队输入超长截断标记应透出");
	// r1：出口预算后无文本排队项只带计数，前端必须有「另有 N 条排队」提示接线
	assert.ok(app.text.includes('labels.queuedMore.replace("{n}"'), "无文本排队项应有「另有 N 条排队」计数提示");
	const labels = webSources().find((source) => source.file === "labels.js");
	assert.ok(labels?.text.includes("queuedMessage"), "labels 应含 queuedMessage 文案");
	assert.ok(labels?.text.includes("queuedMore"), "labels 应含 queuedMore 文案");
});

/** 本进程直接拥有的 mock-model 子进程（孤儿回归用；按 ppid 过滤，不受其他测试文件并发影响） */
async function ownMockChildren(): Promise<string[]> {
	const { execFile } = await import("node:child_process");
	const { promisify } = await import("node:util");
	// r2：ps 不可用 → 直接抛错让测试失败；返回空集会让差集断言静默退化（评审 r2 第 4 条）
	const out = await promisify(execFile)("ps", ["-axo", "ppid=,command="]);
	return out.stdout.split("\n").filter((l) => l.trimStart().startsWith(String(process.pid)) && l.includes("mock-model.mjs"));
}

test("withModel 启动窗口故障（mock 端口报告前退出）不孤儿化：确切 PID 退出、专属目录删除（r2 回归）", async () => {
	const before = await ownMockChildren(); // ps 不可用 → 抛错让测试失败，不退化
	let killed: { pid: number; dir: string } | undefined;
	await assert.rejects(
		withModel([{ text: "x" }], async () => { throw new Error("负控：不应执行到 run"); }, async (mock, dir) => {
			killed = { pid: mock.pid!, dir };
			mock.kill("SIGKILL");
			await once(mock, "exit"); // 确保端口报告前已退出
		}),
		/mock 模型未报告端口即退出/,
	);
	assert.ok(killed, "注入点必须捕获确切 mock PID 与专属目录");
	// r1 的 exit 竞速守卫被撤回时本测试会挂起/超时变红：等待确切 mock PID 退出并断言专属目录删除
	assert.equal(alive(killed.pid), false, "确切 mock PID 必须已退出");
	assert.equal(existsSync(killed.dir), false, "专属临时目录必须已删");
	const after = await ownMockChildren();
	assert.deepEqual(after.filter((l) => !before.includes(l)), [], "不得遗留本进程直接拥有的 mock 子进程");
});
