import { randomUUID } from "node:crypto";
import { spawn } from "node:child_process";
import assert from "node:assert/strict";
import { mkdirSync, mkdtempSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { after, test } from "node:test";
import { fileURLToPath } from "node:url";
import { WebSocket } from "ws";
import { Gateway } from "../src/gateway/server.ts";
import type { ClientEvent } from "../src/protocol/types.ts";
import { initialState, reduce, type ViewState } from "../web/view-model.js";

/**
 * S5e：游标化轻量重连（handoff §10.2.3）。
 *
 * 覆盖：attach 携带 lastSeq+epoch 且内存窗口仍覆盖、ACL 世代未变 → 只补缺失增量
 * （无快照帧），补发与实时增量衔接不重不漏（与快照栅栏一致，同一客户端状态跨重连
 * 续算后与全量快照逐字段相等）；窗口溢出回退快照；Hub 重建（会话回收重建，epoch
 * 变化）回退快照；补发区间跨 ACL 世代（share bump）回退快照而权限稳定后仍补发；
 * 旧客户端（不携带/形状非法/lastSeq 超前）行为不变（始终全量快照）。
 */

const REPO = fileURLToPath(new URL("..", import.meta.url));
const MOCK = join(REPO, "tests/fixtures/mock-model.mjs");
const TOKEN = "resume-test-token";

const cleanups: (() => Promise<void> | void)[] = [];
after(async () => {
	for (const c of cleanups) await c();
});

interface Env { url: string; gateway: Gateway }

async function startGateway(script: unknown[], extra: Partial<ConstructorParameters<typeof Gateway>[0]> = {}): Promise<Env> {
	const dir = mkdtempSync(join(tmpdir(), "resume-"));
	const scriptFile = join(dir, "mock-script.json");
	writeFileSync(scriptFile, JSON.stringify(script));
	const mock = spawn(process.execPath, [MOCK, "0", `@${scriptFile}`], { stdio: ["ignore", "pipe", "inherit"] });
	cleanups.push(() => void mock.kill());
	const port: number = await new Promise((r) => mock.stdout!.once("data", (d) => r(JSON.parse(String(d)).port)));

	const home = mkdtempSync(join(tmpdir(), "pihome-"));
	mkdirSync(join(home, ".pi", "agent"), { recursive: true });
	writeFileSync(
		join(home, ".pi", "agent", "models.json"),
		JSON.stringify({
			providers: {
				mock: {
					baseUrl: `http://127.0.0.1:${port}/v1`,
					api: "openai-completions",
					apiKey: "dummy",
					compat: { supportsDeveloperRole: false, supportsReasoningEffort: false } as never,
					models: [{ id: "mock-model" }],
				},
			},
		}),
	);

	const gateway = new Gateway({
		mode: "demo",
		port: 0,
		host: "127.0.0.1",
		token: TOKEN,
		policyFile: join(REPO, "config/policy.yaml"),
		auditFile: join(dir, "audit.jsonl"),
		workspaceRoot: join(dir, "workspaces"),
		stateRoot: join(dir, "state"),
		webRoot: join(REPO, "web"),
		model: { baseUrl: `http://127.0.0.1:${port}/v1`, token: "dummy", model: "mock-model" },
		approvalTimeoutMs: 30_000,
		...extra,
	});
	cleanups.push(() => gateway.close());
	const listening = await gateway.listen();
	return { url: `http://127.0.0.1:${listening}`, gateway };
}

interface Frame { seq?: number; event?: ClientEvent }

interface Client {
	ws: WebSocket;
	events: ClientEvent[];
	/** 本次连接收到的帧 seq（按序；无 seq 的帧不记） */
	seqs: number[];
	controls: { control?: string; epoch?: string; lastSeq?: number }[];
	/** 与服务端同一 reducer 维护的客户端状态（用于与全量快照比对不重不漏） */
	readonly state: ViewState;
	readonly closeCode?: number;
	waitFor(pred: () => boolean, ms?: number): Promise<void>;
	find<T extends ClientEvent["type"]>(type: T): Extract<ClientEvent, { type: T }> | undefined;
	send(cmd: unknown): void;
}

async function rawConnect(env: Env, query = "", onFrame?: (frame: Frame) => void): Promise<Client> {
	const ws = new WebSocket(`${env.url.replace("http", "ws")}/?token=${TOKEN}${query}`);
	const events: ClientEvent[] = [];
	const seqs: number[] = [];
	const controls: { control?: string; epoch?: string; lastSeq?: number }[] = [];
	let state = initialState();
	let closeCode: number | undefined;
	ws.on("message", (raw) => {
		const msg = JSON.parse(String(raw)) as { type?: string; control?: string; epoch?: string; lastSeq?: number; event?: ClientEvent; seq?: number };
		if (msg.type === "control") { controls.push(msg); return; }
		if (typeof msg.seq === "number") seqs.push(msg.seq);
		if (msg.event) { events.push(msg.event); state = reduce(state, msg.event); }
		onFrame?.(msg as Frame);
	});
	ws.on("close", (code) => { closeCode = code; });
	await new Promise((r, j) => { ws.once("open", r); ws.once("error", j); });
	cleanups.push(() => void ws.close());
	const waitFor = async (pred: () => boolean, ms = 30_000) => {
		const deadline = Date.now() + ms;
		while (!pred()) {
			if (Date.now() > deadline) throw new Error(`waitFor 超时；已收到 ${events.map((e) => e.type).join(",")}`);
			await new Promise((r) => setTimeout(r, 20));
		}
	};
	return {
		ws, events, seqs, controls, get state() { return state; },
		get closeCode() { return closeCode; },
		waitFor,
		find: (type) => events.find((e) => e.type === type) as never,
		send: (cmd) => ws.send(JSON.stringify(cmd)),
	};
}

/**
 * 模拟 web/app.js 的浏览器端：状态跨重连保持；快照帧重置补发基准（覆盖 ≤seq 全部事件），
 * 其余帧按序推进游标；attached 控制帧的 epoch 变化（Hub 重建）即作废旧游标。与 app.js
 * 同一套规则，重连时自动携带 lastSeq+epoch。
 */
function browserClient(env: Env) {
	const b = {
		state: initialState() as ViewState,
		lastSeq: null as number | null,
		hubEpoch: "",
		ws: undefined as WebSocket | undefined,
		events: [] as ClientEvent[],
		seqs: [] as number[],
		controls: [] as { control?: string; epoch?: string; lastSeq?: number }[],
		closeCode: undefined as number | undefined,
		// 收到匹配事件即立刻断开（模拟自愈快照送达前掉线；close 后同批未处理帧视作不可达）
		closeOn: undefined as ((event: ClientEvent) => boolean) | undefined,
		dead: false,
		async open(query: string) {
			const q = new URLSearchParams(query);
			if (b.lastSeq !== null && b.hubEpoch) { q.set("lastSeq", String(b.lastSeq)); q.set("epoch", b.hubEpoch); }
			b.events = [];
			b.seqs = [];
			b.controls = [];
			b.closeCode = undefined;
			b.dead = false;
			const ws = new WebSocket(`${env.url.replace("http", "ws")}/?token=${TOKEN}&${q}`);
			ws.on("message", (raw) => {
				if (b.dead) return; // 掉线（close → RST）后同批后续帧不可达
				const frame = JSON.parse(String(raw)) as { type?: string; control?: string; epoch?: string; lastSeq?: number; event?: ClientEvent; seq?: number };
				if (frame.type === "control") {
					b.controls.push(frame);
					// app.js 同规：Hub 标识变化 → 旧游标作废（本次连接由服务端回退全量快照）
					if (frame.control === "attached" && frame.epoch !== b.hubEpoch) { b.hubEpoch = frame.epoch ?? ""; b.lastSeq = null; }
					return;
				}
				if (typeof frame.seq === "number") b.seqs.push(frame.seq);
				if (frame.event) {
					const shouldClose = b.closeOn?.(frame.event) ?? false;
					b.events.push(frame.event);
					b.state = reduce(b.state, frame.event);
					if (frame.event.type === "session.snapshot") b.lastSeq = frame.seq!;
					else if (b.lastSeq !== null && frame.seq! > b.lastSeq) b.lastSeq = frame.seq!;
					if (shouldClose) { b.dead = true; b.ws!.close(); return; }
				}
			});
			ws.on("close", (code) => { b.closeCode = code; });
			b.ws = ws;
			await new Promise((r, j) => { ws.once("open", r); ws.once("error", j); });
			cleanups.push(() => void ws.close());
		},
		waitFor: async (pred: () => boolean, ms = 30_000) => {
			const deadline = Date.now() + ms;
			while (!pred()) {
				if (Date.now() > deadline) throw new Error(`waitFor 超时；已收到 ${b.events.map((e) => e.type).join(",")}`);
				await new Promise((r) => setTimeout(r, 20));
			}
		},
		find: <T extends ClientEvent["type"]>(type: T) => b.events.find((e) => e.type === type) as never as Extract<ClientEvent, { type: T }> | undefined,
		close: () => b.ws?.close(),
	};
	return b;
}

/** 驱动一轮 prompt 到 agent.settled，并等帧序列稳定（尾部事件全部落地） */
async function driveTurn(c: Client, text: string): Promise<void> {
	const before = c.events.filter((e) => e.type === "agent.settled").length;
	c.send({ type: "prompt", text, requestId: randomUUID() });
	await c.waitFor(() => c.events.filter((e) => e.type === "agent.settled").length > before);
	await settleFrames(c);
}

/** 等帧序列静止（100ms 无新帧）——排除 settled 之后的尾部事件竞态 */
async function settleFrames(c: { seqs: number[] }): Promise<void> {
	let count = -1;
	for (;;) {
		const current = c.seqs.length;
		if (current === count) return;
		count = current;
		await new Promise((r) => setTimeout(r, 100));
	}
}

/** 与重连正确性相关的视图字段（排除逐连接的 role/participants 与客户端本地 errors/phase） */
function syncView(state: ViewState): unknown {
	const { role: _role, participants: _participants, errors: _errors, phase: _phase, ...rest } = state;
	return rest;
}

async function freshSnapshot(env: Env, sessionId: string, actor = ""): Promise<Client> {
	const c = await rawConnect(env, `&session=${sessionId}${actor ? `&actor=${actor}` : ""}`);
	await c.waitFor(() => c.find("session.snapshot") !== undefined);
	return c;
}

test("attached 控制帧附带 epoch，窗口内重连只补增量、与全量快照不重不漏", async () => {
	const env = await startGateway([{ text: "回复-1" }, { text: "回复-2" }, { text: "回复-3" }, { text: "回复-4" }]);
	const driver = await rawConnect(env);
	await driver.waitFor(() => driver.find("session.ready") !== undefined);
	const sessionId = driver.find("session.ready")!.sessionId;
	await driveTurn(driver, "一");
	await driveTurn(driver, "二");

	// 浏览器端建立基线（全量快照 + 记录 epoch/lastSeq）
	const web = browserClient(env);
	await web.open(`session=${sessionId}`);
	await web.waitFor(() => web.find("session.snapshot") !== undefined);
	const attached = web.controls.find((c) => c.control === "attached");
	assert.ok(attached?.epoch && /^[A-Za-z0-9_-]{1,64}$/.test(attached.epoch), "attached 控制帧必须附带 epoch（Session 实例标识）");
	assert.ok(web.lastSeq !== null, "快照帧必须带 seq 作为补发基准");

	// 掉线期间会话继续产生事件
	web.close();
	const baseSeq = web.lastSeq!;
	const driverMaxBefore = driver.seqs.at(-1)!;
	await driveTurn(driver, "三");
	await driveTurn(driver, "四");
	const missingSeqs = driver.seqs.filter((s) => s > baseSeq);
	assert.ok(missingSeqs.length >= 5, "掉线期间必须有足量广播事件（实际补发对象）");

	// 携带游标重连：只补增量，不重不漏
	await web.open(`session=${sessionId}`);
	await web.waitFor(() => web.seqs.at(-1) === driver.seqs.at(-1), 10_000);
	assert.equal(
		web.events.filter((e) => e.type === "session.snapshot").length, 0,
		"窗口内重连必须只补增量，不得下发全量快照",
	);
	assert.ok(web.seqs.every((s) => s > baseSeq), "补发帧 seq 必须全部大于客户端基准");
	assert.ok(missingSeqs.every((s) => web.seqs.includes(s)), "补发不得缺漏（掉线期间的广播事件必须补齐）");
	assert.equal(new Set(web.seqs).size, web.seqs.length, "补发不得重复（每个 seq 至多一帧）");
	// 额外的帧只允许是本次 attach 自身发布的 presence（其余连接同样收得到），不得有别的私货
	assert.ok(
		web.seqs.filter((s) => !missingSeqs.includes(s)).every((s) => s > driverMaxBefore),
		"补发集合不得包含掉线期间以外的历史事件",
	);

	// 补发结果与全量快照逐字段一致（role/participants/errors 逐连接，除外）
	const fresh = await freshSnapshot(env, sessionId);
	assert.deepEqual(syncView(web.state), syncView(fresh.state), "补发后的状态必须与全量快照一致（不重不漏）");

	// 补发与实时增量衔接：恢复后再来一轮实时事件，状态仍与全量快照一致（快照栅栏同缝）
	await driveTurn(driver, "五");
	await web.waitFor(() => web.seqs.at(-1) === driver.seqs.at(-1), 10_000);
	const fresh2 = await freshSnapshot(env, sessionId);
	assert.deepEqual(syncView(web.state), syncView(fresh2.state as unknown as ViewState), "补发+实时增量后的状态必须与全量快照一致");

	// 定向应答（history.page 占用一个 seq）穿插后，客户端游标补发仍不受影响
	const pagesBefore = driver.events.filter((e) => e.type === "history.page").length;
	const cur = fresh2.find("session.snapshot")!.view.history?.cursor;
	if (cur) {
		driver.send({ type: "history.page", sessionId, cursor: cur });
		await driver.waitFor(() => driver.events.filter((e) => e.type === "history.page").length > pagesBefore);
	}
	web.close();
	await web.open(`session=${sessionId}`);
	await web.waitFor(() => web.seqs.at(-1) === driver.seqs.at(-1), 10_000);
	assert.equal(web.events.filter((e) => e.type === "session.snapshot").length, 0, "定向 seq 穿插后窗口内仍只补增量");
});

test("窗口溢出：缺失增量已被淘汰 → 回退全量快照", async () => {
	const env = await startGateway(Array.from({ length: 41 }, (_, i) => ({ text: `回复-${i}` })), { limits: { maxCommandsPerSecond: 100 } });
	const driver = await rawConnect(env);
	await driver.waitFor(() => driver.find("session.ready") !== undefined);
	const sessionId = driver.find("session.ready")!.sessionId;
	await driveTurn(driver, "基准轮");

	const web = browserClient(env);
	await web.open(`session=${sessionId}`);
	await web.waitFor(() => web.find("session.snapshot") !== undefined);
	assert.ok(web.lastSeq !== null);
	web.close();

	// 40 轮（每轮 ≥6 个广播事件）确保窗口（200 条）远早于基线的增量被淘汰
	for (let i = 0; i < 40; i++) await driveTurn(driver, `轮-${i}`);

	await web.open(`session=${sessionId}`);
	await web.waitFor(() => web.find("session.snapshot") !== undefined);
	assert.equal(
		web.events.filter((e) => e.type === "session.snapshot").length, 1,
		"窗口溢出必须回退全量快照（服务端决定，不提供无界回放）",
	);
	const fresh = await freshSnapshot(env, sessionId);
	assert.deepEqual(syncView(web.state), syncView(fresh.state), "回退快照后的状态必须与全量快照一致");
});

test("Hub 重建（空闲回收后重建实例）：epoch 变化 → 回退快照；伪造 epoch 同样回退", async () => {
	// tick = max(1s, idleTimeoutMs/2) = 1s：空闲 ~200ms 的会话在 1–2s 内被回收重建
	const env = await startGateway([{ text: "回复-1" }], { idleTimeoutMs: 200 });
	const web = browserClient(env);
	await web.open("");
	await web.waitFor(() => web.find("session.ready") !== undefined);
	const sessionId = web.find("session.ready")!.sessionId;
	await web.waitFor(() => web.find("session.snapshot") !== undefined);
	const lastSeq = web.lastSeq;
	const epoch = web.hubEpoch;
	assert.ok(lastSeq !== null && epoch, "基线连接必须拿到 epoch 与补发基准 seq");

	// 空闲回收：保持连接等待服务端关闭（1012），Session 实例销毁
	await web.waitFor(() => web.closeCode !== undefined, 20_000);
	assert.equal(web.closeCode, 1012, "空闲会话必须被回收（1012）");

	// 同 sessionId 重建出新实例（新 epoch）：旧游标不可比对新实例 seq，必须回退快照
	await web.open(`session=${sessionId}`);
	await web.waitFor(() => web.find("session.snapshot") !== undefined);
	const epoch2 = web.controls.find((c) => c.control === "attached")!.epoch!;
	assert.notEqual(epoch2, epoch, "重建的 Session 实例必须有新 epoch");
	assert.ok(web.events.some((e) => e.type === "session.snapshot"), "Hub 重建必须回退全量快照");

	// 形状合法但值伪造的 epoch 同样回退（不能凭编造的标识拿到增量补发）
	const c3 = await rawConnect(env, `&session=${sessionId}&lastSeq=${web.lastSeq}&epoch=${"0".repeat(16)}`);
	await c3.waitFor(() => c3.find("session.snapshot") !== undefined);
	assert.ok(c3.events.some((e) => e.type === "session.snapshot"), "伪造 epoch 必须回退全量快照");
});

test("补发区间跨 ACL 世代（share bump）→ 回退快照；权限稳定后恢复增量补发", async () => {
	const env = await startGateway([{ text: "回复-1" }, { text: "回复-2" }, { text: "回复-3" }], { historyTail: { maxItems: 8, maxBytes: 1024 * 1024 } });
	const owner = await rawConnect(env);
	await owner.waitFor(() => owner.find("session.ready") !== undefined);
	const sessionId = owner.find("session.ready")!.sessionId;
	await driveTurn(owner, "一");

	// bob 先入会（viewer；participants 只含已连接者，入会确认以命令审计为准）
	owner.send({ type: "share", actor: "bob", role: "viewer" });
	await new Promise((r) => setTimeout(r, 50));

	// 浏览器端（bob）建立补发基准
	const web = browserClient(env);
	await web.open(`session=${sessionId}&actor=bob`);
	await web.waitFor(() => web.find("session.snapshot") !== undefined);
	assert.equal(web.state.role, "viewer");
	assert.ok(web.lastSeq !== null);
	web.close();

	// 掉线期间：先产生旧 ACL 世代的增量，再 bump ACL（share 新成员）
	await driveTurn(owner, "二");
	owner.send({ type: "share", actor: "carol", role: "viewer" });
	await new Promise((r) => setTimeout(r, 50));

	// 补发区间含 share 前签发的事件（旧 ACL 世代）→ 不增量补发，回退快照
	await web.open(`session=${sessionId}&actor=bob`);
	await web.waitFor(() => web.find("session.snapshot") !== undefined);
	assert.equal(
		web.events.filter((e) => e.type === "session.snapshot").length, 1,
		"补发区间跨 ACL 世代必须回退全量快照（权限变化永不增量补发）",
	);

	// 权限稳定后（基线快照本身在新世代）：掉线期间的增量仍可正常补发
	assert.ok(web.lastSeq !== null);
	web.close();
	await driveTurn(owner, "三");
	await web.open(`session=${sessionId}&actor=bob`);
	await web.waitFor(() => web.seqs.at(-1) === owner.seqs.at(-1), 10_000);
	assert.equal(web.events.filter((e) => e.type === "session.snapshot").length, 0, "ACL 未变的增量必须正常补发");
	const fresh = await freshSnapshot(env, sessionId, "bob");
	assert.deepEqual(syncView(web.state), syncView(fresh.state), "ACL 稳定后的补发状态必须与全量快照一致");
});

test("旧客户端与非法游标：不携带/形状非法/seq 超前 → 行为不变（全量快照）", async () => {
	const env = await startGateway([{ text: "回复-1" }]);
	const owner = await rawConnect(env);
	await owner.waitFor(() => owner.find("session.ready") !== undefined);
	const sessionId = owner.find("session.ready")!.sessionId;
	await driveTurn(owner, "一");

	// 旧客户端：完全不携带游标参数
	const legacy = await freshSnapshot(env, sessionId);
	assert.ok(legacy.events.some((e) => e.type === "session.snapshot"), "旧客户端必须照常拿到全量快照");
	const epoch = legacy.controls.find((c) => c.control === "attached")!.epoch!;
	const lastSeq = legacy.seqs.at(-1)!;

	// 只带 lastSeq 不带 epoch / 形状非法（非数字、负数形、超长）/ epoch 字符集非法：一律视为未携带
	for (const query of [
		`&lastSeq=${lastSeq}`,
		`&lastSeq=abc&epoch=${epoch}`,
		`&lastSeq=${-1}&epoch=${epoch}`,
		`&lastSeq=${"9".repeat(16)}&epoch=${epoch}`,
		`&lastSeq=${lastSeq}&epoch=${encodeURIComponent("bad/epoch!")}`,
	]) {
		const c = await rawConnect(env, `&session=${sessionId}${query}`);
		await c.waitFor(() => c.find("session.snapshot") !== undefined);
		assert.ok(c.events.some((e) => e.type === "session.snapshot"), `非法游标必须回退全量快照：${query}`);
		c.ws.close();
	}

	// lastSeq 超前当前 seq（同 epoch）：服务端判定不可覆盖，回退快照而非补发
	const ahead = await rawConnect(env, `&session=${sessionId}&lastSeq=999999&epoch=${epoch}`);
	await ahead.waitFor(() => ahead.find("session.snapshot") !== undefined);
	assert.ok(ahead.events.some((e) => e.type === "session.snapshot"), "seq 超前必须回退全量快照");
});

test("修复轮 r1：overflow 丢帧不推进游标 —— 自愈快照前断开，带游标重连拿到完整状态", async () => {
	// 场景：flood（账本满 → 每个 prompt 抛错 → audit + error 广播）让会话在单个事件批次内
	// 持续繁忙，victim 连接 outbox 队列 ≥100 触发运行时 overflow：audit 帧被 skip（丢帧），
	// error 帧被转发。修复后转发帧不带 seq → 客户端游标不越过被丢帧；自愈快照送达前断开，
	// 重连后必须拿到完整状态（不缺被丢帧）。改回带 seq 转发则游标跳过丢帧，本测试变红。
	const env = await startGateway([{ text: "回复-1" }], {
		promptLedgerMaxEntries: 1,
		limits: { maxCommandsPerSecond: 10_000 },
	});
	const driver = await rawConnect(env);
	await driver.waitFor(() => driver.find("session.ready") !== undefined);
	const sessionId = driver.find("session.ready")!.sessionId;
	driver.send({ type: "share", actor: "bob", role: "editor" });
	await new Promise((r) => setTimeout(r, 80));
	// 占满幂等账本：之后每个新 requestId 的 prompt 都在 #command 抛错并广播 error
	await driveTurn(driver, "首轮占满账本");

	// victim：基线快照（补发基准 + epoch），模拟 web/app.js 的游标语义；
	// 收到首个 error 帧（overflow 中转发的广播 error）即立刻断开（自愈快照送达前）
	const victim = browserClient(env);
	victim.closeOn = (event) => event.type === "error";
	await victim.open(`session=${sessionId}`);
	await victim.waitFor(() => victim.find("session.snapshot") !== undefined);
	const baselineSnapshots = victim.events.filter((e) => e.type === "session.snapshot").length;
	assert.ok(victim.lastSeq !== null, "基线快照必须带 seq");

	// flood：120 个新 requestId 的 prompt（editor）→ 每条 audit.entry + error 广播。
	// audit 波同步级联把 victim 队列推过 100 → overflow：队列清空丢弃 + 后续广播 skip；
	// 异步 throw 波的 error 在 overflow 下转发（修复后不带 seq）
	const bob = await rawConnect(env, `&session=${sessionId}&actor=bob`);
	const N = 120;
	for (let i = 0; i < N; i++) bob.send({ type: "prompt", text: `flood-${i}`, requestId: `fr-${i}` });

	// 等 victim 收到首个转发 error 帧（closeOn 已触发断开）
	await victim.waitFor(() => victim.closeCode !== undefined, 20_000);

	// 前提断言：overflow 确实发生（audit 波几乎全被丢帧）且自愈快照未被应用 ——
	// 若环境差异导致场景未复现，在此处显式失败，而不是给出虚假的绿
	const victimSnapshots = victim.events.filter((e) => e.type === "session.snapshot").length;
	assert.equal(victimSnapshots, baselineSnapshots, "自愈快照不得在断开前被应用（否则场景未复现）");
	const victimAudits = victim.events.filter((e) => e.type === "audit.entry").length;
	assert.ok(victimAudits <= N - 30, `overflow 必须造成丢帧（victim 仅收到 ${victimAudits}/${N} 条 audit）`);
	await settleFrames(bob);

	// 带游标重连：完整状态（不缺被丢帧）；清除 closeOn，重放中的 error 帧不得再触发断开
	victim.closeOn = undefined;
	await victim.open(`session=${sessionId}`);
	await victim.waitFor(() => victim.seqs.at(-1) === driver.seqs.at(-1) || victim.find("session.snapshot") !== undefined, 20_000);
	await settleFrames(victim);
	const fresh = await freshSnapshot(env, sessionId);
	assert.deepEqual(syncView(victim.state), syncView(fresh.state),
		"重连后的状态必须与全量快照一致（overflow 丢帧不得造成持久缺口）");
});

test("修复轮 r1：补发总字节超过 maxQueuedBytes 安全比例 → 回退快照而非反复 1013 断连", async () => {
	// maxQueuedBytes 可配置（可小于 1MiB 补发窗口）：逐帧塞入超限会触发 Outbox 1013，
	// 客户端带同一游标重连 → 反复断连。补发前先算总字节，超过限额一半即回退全量快照。
	const env = await startGateway(
		Array.from({ length: 8 }, (_, i) => ({ text: `回复-${i}-` + "x".repeat(10 * 1024) })),
		{ limits: { maxQueuedBytes: 64 * 1024 }, historyTail: { maxItems: 2, maxBytes: 1024 * 1024 } },
	);
	const driver = await rawConnect(env);
	await driver.waitFor(() => driver.find("session.ready") !== undefined);
	const sessionId = driver.find("session.ready")!.sessionId;
	await driveTurn(driver, "基线轮");

	// web 端建立基线后断开
	const web = browserClient(env);
	await web.open(`session=${sessionId}`);
	await web.waitFor(() => web.find("session.snapshot") !== undefined);
	assert.ok(web.lastSeq !== null);
	const baseSeq = web.lastSeq!;
	web.close();
	await new Promise((r) => setTimeout(r, 100));

	// 掉线期间产生 ≈100KB 广播增量（5 轮 × 每轮 ~20KB 文本帧），超出 64KB 限额的一半
	for (let i = 0; i < 5; i++) await driveTurn(driver, `第${i}轮`);
	assert.ok(driver.seqs.at(-1)! - baseSeq >= 10, "掉线期间必须有足量补发对象");

	// 带同一游标重连：不得 1013 断连，必须以快照回退方式拿到完整状态
	await web.open(`session=${sessionId}`);
	await web.waitFor(() => web.find("session.snapshot") !== undefined || web.closeCode !== undefined, 20_000);
	await settleFrames(web);
	assert.ok(web.closeCode === undefined, `重连不得被 Outbox 超限断连（实际 closeCode=${web.closeCode}）`);
	assert.ok(
		web.events.some((e) => e.type === "session.snapshot"),
		"补发超字节必须回退全量快照",
	);
	const fresh = await freshSnapshot(env, sessionId);
	assert.deepEqual(syncView(web.state), syncView(fresh.state), "回退后的状态必须与全量快照一致");
});
