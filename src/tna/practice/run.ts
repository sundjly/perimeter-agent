/**
 * `tna try`：在一次性的目录里起一台真的 TNA，仓库是示例，agent 照剧本走。
 * 不碰 ~/.tna，不联网，不需要装 agent；关掉就全部删除。
 */
import { execFileSync } from "node:child_process";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, extname, join } from "node:path";
import { stringify } from "yaml";
import { Client } from "../cli/client.ts";
import { type Home, localActor, localToken, openHome, TOKEN_ENV } from "../cli/home.ts";
import { startTna } from "../main.ts";
import { loadServerConfig } from "../server-config.ts";
import type { Task } from "../types.ts";
import { GOALS, type Job, NAMES } from "./script.ts";
import { SHOP } from "./shop.ts";

const AGENT = join(import.meta.dirname, `agent${extname(import.meta.filename)}`);

export interface Practice { url: string; token: string; dir: string; tasks: Record<Job, string>; close(): Promise<void> }

function seedRepo(dir: string): void {
	for (const [path, content] of Object.entries(SHOP)) {
		mkdirSync(dirname(join(dir, path)), { recursive: true });
		writeFileSync(join(dir, path), content);
	}
	// 不读人的 git 配置：有人开了提交签名，会弹出密码框
	const env = { ...process.env, GIT_CONFIG_GLOBAL: "/dev/null", GIT_CONFIG_NOSYSTEM: "1" };
	const git = (...args: string[]) => execFileSync("git", ["-c", "user.name=TNA practice", "-c", "user.email=practice@localhost", ...args], { cwd: dir, stdio: "ignore", env });
	git("init", "-q", "-b", "main");
	git("add", "-A");
	git("commit", "-q", "-m", "Corner shop 1.0.0");
}

function writeConfig(home: Home, repo: string, lang: "zh" | "en", pace: number): void {
	const me = localActor();
	const agent = (id: string, name: string) => ({ id, name, kind: "acp", command: process.execPath, args: [AGENT, String(pace)], model: `${id}-script` });
	writeFileSync(home.config, stringify({
		server: { host: "127.0.0.1", port: 0 }, db: "tna.sqlite",
		auth: { mode: "demo", tokenEnv: TOKEN_ENV, tenant: "local" },
		agents: { workspaceRoot: "workspaces", default: "builder", list: [agent("builder", NAMES.builder[lang]), agent("checker", NAMES.checker[lang])] },
		tenants: [{ id: "local", admins: [me], projects: [{
			id: "corner-shop", name: "corner-shop", owners: [me],
			repos: [{ id: "corner-shop", name: "corner-shop", source: repo, checks: [{ id: "test", label: "测试", command: "npm test" }] }],
			taskTypes: ["feature", "bug-fix", "docs"], defaults: { budget: { timeMin: 20, costUsd: 1, interrupts: 3 }, autonomy: "L3" }, maxAutonomy: "L4",
		}] }],
	}), { mode: 0o600 });
}

/** pace：每一步停多久（毫秒） */
export async function startPractice(options: { lang: "zh" | "en"; port?: number; pace?: number }): Promise<Practice> {
	const dir = mkdtempSync(join(tmpdir(), "tna-try-"));
	let stop: (() => Promise<void>) | undefined;
	const close = async (): Promise<void> => {
		await stop?.();
		rmSync(dir, { recursive: true, force: true, maxRetries: 5 });
	};
	try {
		const repo = join(dir, "corner-shop");
		seedRepo(repo);
		const home = openHome({ TNA_HOME: join(dir, "tna") });
		writeConfig(home, repo, options.lang, options.pace ?? 700);
		const token = localToken(home);
		const config = loadServerConfig(home.config, { [TOKEN_ENV]: token });
		config.listen.port = options.port ?? 0;
		config.practice = true;
		const runtime = await startTna(config, () => {});
		stop = () => runtime.close();
		const client = new Client({ url: runtime.url, where: "local" }, home);
		const show = async (id: string): Promise<Task & { draftHash?: string }> => (await client.json("GET", `/tasks/${id}`) as { task: Task }).task;
		const drafted = async (id: string): Promise<Task & { draftHash?: string }> => {
			for (let i = 0; i < 300; i++) {
				const task = await show(id);
				if (task.state === "clarifying" && task.draft) return task;
				await new Promise((r) => setTimeout(r, 100));
			}
			throw new Error("练习没有准备好，请再试一次");
		};
		const delegate = async (job: Job): Promise<string> => (await client.json("POST", "/messages", { body: { text: GOALS[job][options.lang], project: "corner-shop", kind: "task" } }) as { task: { id: string } }).task.id;
		const tasks = { coupons: await delegate("coupons"), euros: await delegate("euros"), notes: await delegate("notes") };
		// 两件替人确认好，直接开工；第三件的契约留给人自己看
		for (const id of [tasks.coupons, tasks.euros]) {
			const task = await drafted(id);
			await client.json("POST", `/tasks/${id}/confirm`, { body: { expectedVersion: task.version, tookMs: 0, ...(task.draftHash ? { draftHash: task.draftHash } : {}) } });
		}
		await drafted(tasks.notes);
		return { url: runtime.url, token, dir, tasks, close };
	} catch (err) {
		await close();
		throw err;
	}
}
