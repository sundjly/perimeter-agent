/**
 * 中转目录要能单独拿去部署（Cloudflare 的一键部署只复制这个子目录），所以里面带着网页那边几个文件的副本。
 * 改了原件之后跑一次：`node scripts/sync-relay.ts`；漏了测试会失败。
 */
import { copyFileSync, mkdirSync, readFileSync } from "node:fs";
import { join, resolve } from "node:path";

const root = resolve(import.meta.dirname, "..");
export const SHARED = ["tunnel.js", "shell.js", "sw.js", "icon.svg", "icon-192.png", "icon-512.png", "manifest.webmanifest"];
export const pairs = SHARED.map((name) => ({ from: join(root, "web/tna", name), to: join(root, "relay/public/tna", name) }));
export const stale = (): string[] => pairs.filter(({ from, to }) => {
	try {
		return !readFileSync(from).equals(readFileSync(to));
	} catch {
		return true;
	}
}).map(({ to }) => to);

if (process.argv[1] === import.meta.filename) {
	mkdirSync(join(root, "relay/public/tna"), { recursive: true });
	for (const { from, to } of pairs) copyFileSync(from, to);
}
