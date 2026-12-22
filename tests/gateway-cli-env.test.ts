/** 网关命令行入口的 PERIMETER_MAX_SESSIONS / PERIMETER_APPROVAL_TIMEOUT_MS：真起子进程验证生效与启动期拒绝。 */
import assert from "node:assert/strict";
import { type ChildProcess, spawn, spawnSync } from "node:child_process";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { after, test } from "node:test";
import WebSocket from "ws";

const ROOT = resolve(import.meta.dirname, "..");
const TOKEN = "cli-env-token";
const dir = mkdtempSync(join(tmpdir(), "gw-cli-env-"));
const cleanups: (() => void)[] = [];
after(() => {
	for (const fn of cleanups.reverse()) fn();
	rmSync(dir, { recursive: true, force: true });
});

const env = (name: string, extra: Record<string, string>) => ({
	PATH: process.env.PATH!, PERIMETER_MODE: "demo", PERIMETER_TOKEN: TOKEN, PORT: "0",
	PERIMETER_WORKSPACES: join(dir, name, "ws"), PERIMETER_AUDIT_FILE: join(dir, name, "audit.jsonl"), ...extra,
});

async function firstMatch(child: ChildProcess, pattern: RegExp): Promise<string> {
	let text = "";
	return new Promise((done, fail) => {
		const timer = setTimeout(() => fail(new Error(`启动超时：${text}`)), 15_000);
		child.stdout!.on("data", (d) => {
			text += d;
			const hit = pattern.exec(text);
			if (hit) { clearTimeout(timer); done(hit[1]!); }
		});
		child.once("exit", (code) => { clearTimeout(timer); fail(new Error(`提前退出 ${code}：${text}`)); });
	});
}

async function start(args: string[], childEnv: Record<string, string>, pattern: RegExp): Promise<string> {
	const child = spawn(process.execPath, args, { cwd: ROOT, env: childEnv, stdio: ["ignore", "pipe", "inherit"] });
	cleanups.push(() => void child.kill("SIGKILL"));
	return firstMatch(child, pattern);
}

function connect(url: string) {
	const ws = new WebSocket(`${url.replace("http", "ws")}/?token=${TOKEN}`);
	const frames: any[] = [];
	ws.on("message", (raw) => frames.push(JSON.parse(String(raw))));
	ws.on("error", () => {});
	cleanups.push(() => ws.terminate());
	const waitFor = async (pred: (f: any) => boolean): Promise<any> => {
		const deadline = Date.now() + 15_000;
		for (;;) {
			const hit = frames.find(pred);
			if (hit) return hit;
			if (Date.now() > deadline) throw new Error(`等待超时：${JSON.stringify(frames).slice(-500)}`);
			await new Promise((r) => setTimeout(r, 20));
		}
	};
	return { ws, waitFor };
}

test("会话上限与审批时限按环境变量生效", async () => {
	const script = JSON.stringify([{ tool: "write", args: { path: "package.json", content: "{}" } }, { text: "结束" }]);
	const modelPort = await start([join(ROOT, "tests/fixtures/mock-model.mjs"), "0", script], { PATH: process.env.PATH! }, /"port":(\d+)/);
	const url = await start(["src/gateway/server.ts"], env("effect", {
		PERIMETER_MAX_SESSIONS: "1", PERIMETER_APPROVAL_TIMEOUT_MS: "1500",
		PERIMETER_MODEL_GATEWAY_URL: `http://127.0.0.1:${modelPort}/v1`, PERIMETER_MODEL_PROXY_TOKEN: "dummy", PERIMETER_MODEL: "mock-model",
	}), /(http:\/\/127\.0\.0\.1:\d+)\//);

	const first = connect(url);
	await first.waitFor((f) => f.event?.type === "session.snapshot");
	const second = connect(url);
	await second.waitFor((f) => JSON.stringify(f).includes("会话数已达上限"));

	const asked = Date.now();
	first.ws.send(JSON.stringify({ type: "prompt", text: "改依赖清单", requestId: "req-1" }));
	const request = (await first.waitFor((f) => f.event?.type === "approval.request")).event;
	assert.ok(request.expiresAt - asked < 10_000, "时限不是默认的 120 秒");
	await first.waitFor((f) => f.event?.type === "approval.resolved");
});

test("非法值启动期拒绝", () => {
	const cases: [string, string][] = [
		["PERIMETER_MAX_SESSIONS", "0"], ["PERIMETER_MAX_SESSIONS", "many"], ["PERIMETER_MAX_SESSIONS", "1.5"],
		["PERIMETER_APPROVAL_TIMEOUT_MS", "-1"], ["PERIMETER_APPROVAL_TIMEOUT_MS", "24h"], ["PERIMETER_APPROVAL_TIMEOUT_MS", "2147483648"],
	];
	for (const [name, value] of cases) {
		const run = spawnSync(process.execPath, ["src/gateway/server.ts"], { cwd: ROOT, env: env("bad", { [name]: value }), encoding: "utf8", timeout: 15_000 });
		assert.notEqual(run.status, 0, `${name}=${value}`);
		assert.match(run.stderr, new RegExp(`${name} 必须为正整数`), `${name}=${value}`);
	}
});
