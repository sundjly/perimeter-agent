/** `tna relay serve` 与 `tna relay deploy`：把中转跑在自己的服务器上，或者放进自己的 Cloudflare 账号。 */
import { spawn } from "node:child_process";
import { randomBytes } from "node:crypto";
import { chmodSync, cpSync, existsSync, mkdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import type { AddressInfo } from "node:net";
import { join } from "node:path";
import { createRelay } from "./server.ts";

export const RELAY_DIR = join(import.meta.dirname, "../../../relay");

export async function serveRelay(options: { host: string; port: number; key?: string }): Promise<{ port: number; close(): Promise<void> }> {
	const server = createRelay({ webRoot: join(RELAY_DIR, "public"), ...(options.key ? { key: options.key } : {}), log: (line) => console.log(line) });
	await new Promise<void>((resolve, reject) => {
		server.once("error", reject);
		server.listen(options.port, options.host, () => resolve());
	});
	return { port: (server.address() as AddressInfo).port, close: () => new Promise((resolve) => { server.close(() => resolve()); server.closeAllConnections(); }) };
}

/**
 * 在 dir 里摆好要部署的东西。口令留在这个目录里：再部署一次还是同一个，已经连着的电脑不受影响。
 * 登记口令只挡着别人拿这个中转去用；内容的加密与它无关。
 */
export function prepareRelay(dir: string, options: { domain?: string } = {}): { key: string } {
	const saved = join(dir, "key");
	mkdirSync(dir, { recursive: true, mode: 0o700 });
	if (!existsSync(saved)) writeFileSync(saved, randomBytes(24).toString("base64url"), { mode: 0o600 });
	const key = readFileSync(saved, "utf8").trim();
	rmSync(join(dir, "public"), { recursive: true, force: true });
	for (const name of ["worker.js", "public"]) cpSync(join(RELAY_DIR, name), join(dir, name), { recursive: true });
	const config = JSON.parse(readFileSync(join(RELAY_DIR, "wrangler.jsonc"), "utf8").replace(/^\s*\/\/.*$/gm, "")) as Record<string, unknown>;
	delete config.$schema;
	const file = join(dir, "wrangler.json");
	writeFileSync(file, JSON.stringify({ ...config, vars: { RELAY_KEY: key }, ...(options.domain ? { routes: [{ pattern: options.domain, custom_domain: true }] } : {}) }, null, 2), { mode: 0o600 });
	chmodSync(file, 0o600);
	return { key };
}

/** wrangler 把结果逐行写进这个文件；targets 里有域名，也可能有自定义域名后面的说明 */
export function deployedUrl(output: string, domain?: string): string | undefined {
	if (domain) return `https://${domain}`;
	const targets = output.split("\n").filter(Boolean).flatMap((line) => {
		try {
			return (JSON.parse(line) as { type?: string; targets?: string[] }).targets ?? [];
		} catch {
			return [];
		}
	});
	const found = targets.map((t) => /https:\/\/[a-z0-9.-]+/.exec(t)?.[0]).filter((t) => t !== undefined);
	return found.find((t) => t.endsWith(".workers.dev")) ?? found[0];
}

/** 登录和第一次用时选子域名都由 wrangler 直接和人对话 */
export async function deployRelay(dir: string, options: { domain?: string } = {}): Promise<{ url: string; key: string }> {
	const { key } = prepareRelay(dir, options);
	const output = join(dir, "deploy.ndjson");
	rmSync(output, { force: true });
	const code = await new Promise<number | null>((resolve, reject) => {
		const windows = process.platform === "win32";
		const child = spawn(windows ? "npx.cmd" : "npx", ["--yes", "wrangler@4", "deploy", "--config", "wrangler.json"], { cwd: dir, stdio: "inherit", shell: windows, env: { ...process.env, WRANGLER_OUTPUT_FILE_PATH: output, WRANGLER_SEND_METRICS: "false" } });
		child.on("error", reject).on("exit", resolve);
	});
	if (code !== 0) throw new Error("没有部署成功，原因见上面 wrangler 的输出");
	const url = deployedUrl(existsSync(output) ? readFileSync(output, "utf8") : "", options.domain);
	if (!url) throw new Error("部署好了，但没认出地址：把上面输出里的 https 地址用 tna remote relay <地址> 填进来");
	return { url, key };
}
