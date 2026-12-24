/** 按配置起一份预览服务：随机端口、只许绑回环、起不来说得清原因。 */
import { createConnection, createServer } from "node:net";
import { networkInterfaces } from "node:os";
import type { Box } from "../agents/sandbox.ts";
import type { PreviewConfig } from "./ports.ts";
import { type Proc, startProcess } from "./proc.ts";

export interface Preview {
	/** 如 http://127.0.0.1:41873 */
	origin: string;
	urlOf(path: string): string;
	proc: Proc;
	stop(): Promise<void>;
}

export function freePort(): Promise<number> {
	return new Promise((resolve, reject) => {
		const server = createServer();
		server.once("error", reject);
		server.listen(0, "127.0.0.1", () => {
			const { port } = server.address() as { port: number };
			server.close(() => resolve(port));
		});
	});
}

function reachable(host: string, port: number, timeoutMs = 300): Promise<boolean> {
	return new Promise((resolve) => {
		const socket = createConnection({ host, port });
		const end = (ok: boolean) => {
			socket.destroy();
			resolve(ok);
		};
		socket.setTimeout(timeoutMs, () => end(false));
		socket.once("connect", () => end(true));
		socket.once("error", () => end(false));
	});
}

const outward = (): string[] => Object.values(networkInterfaces()).flatMap((list) => list ?? []).filter((a) => !a.internal && a.family === "IPv4").map((a) => a.address);

const last = (text: string) => text.trim().split("\n").slice(-3).join("\n").slice(-400);

export async function startPreview(dir: string, config: PreviewConfig, signal: AbortSignal, box?: Box): Promise<Preview> {
	signal.throwIfAborted();
	const templated = config.url.includes("{port}");
	const url = new URL(config.url.replaceAll("{port}", String(await freePort())));
	const port = Number(url.port || 80);
	const host = url.hostname.replace(/^\[|\]$/g, "");
	// 端口上已经有人时，截到的会是别人的页面
	if (!templated && await reachable(host, port)) throw new Error(`端口 ${port} 已被占用`);
	// 沙箱里只绑回环就转发不出来；转发到宿主的那一头仍然只在回环上
	const bind = box ? "0.0.0.0" : "127.0.0.1";
	await box?.publish(port);
	const proc = startProcess(config.command.replaceAll("{port}", String(port)).replaceAll("{host}", bind), dir, { PORT: String(port), HOST: bind, BROWSER: "none", CI: "1" }, box);
	const urlOf = (path: string) => new URL(url.origin + (path.startsWith("/") ? path : `/${path}`)).href;
	const ready = urlOf(config.readyPath ?? config.paths[0] ?? "/");
	const deadline = Date.now() + (config.readyTimeoutMs ?? 60_000);
	try {
		for (;;) {
			signal.throwIfAborted();
			// 必须在前台跑：退到后台的服务没法确认它是不是还活着
			if (!proc.running()) throw new Error(`预览命令退出了：${last(proc.tail()) || "没有输出"}`);
			try {
				const res = await fetch(ready, { redirect: "manual", signal: AbortSignal.any([signal, AbortSignal.timeout(5000)]) });
				await res.body?.cancel();
				// 页面本身可能就是 404、500：能应答就算起来了，好坏由截图说话
				break;
			} catch {
				signal.throwIfAborted();
			}
			if (Date.now() > deadline) throw new Error(`等了 ${Math.round((config.readyTimeoutMs ?? 60_000) / 1000)} 秒还没有应答：${last(proc.tail()) || "没有输出"}`);
			await new Promise((r) => setTimeout(r, 150));
		}
		for (const address of box ? [] : outward()) {
			if (await reachable(address, port)) throw new Error("预览监听了回环以外的地址，已停掉；请让命令只绑定 127.0.0.1");
		}
	} catch (err) {
		await proc.stop();
		throw err;
	}
	return { origin: url.origin, urlOf, proc, stop: () => proc.stop() };
}
