/** 在本机跑配置里的发布命令。只留输出末尾，传入的密钥先抹掉再往外给。 */
import { spawn } from "node:child_process";

export interface CommandResult { code: number; timedOut: boolean; tail: string }

const TAIL = 4_000;

export function runCommand(command: string, opts: { cwd: string; env: Record<string, string>; secrets?: string[]; timeoutMs: number }): Promise<CommandResult> {
	return new Promise((resolve) => {
		const base = Object.fromEntries(["PATH", "HOME", "LANG", "TMPDIR"].flatMap((k) => (process.env[k] ? [[k, process.env[k]!]] : [])));
		// 独立进程组：超时要连它派生的子进程一起结束
		const child = spawn("/bin/sh", ["-c", command], { cwd: opts.cwd, env: { ...base, ...opts.env }, detached: true, stdio: ["ignore", "pipe", "pipe"] });
		const secrets = (opts.secrets ?? []).filter((s) => s.length >= 4).sort((a, b) => b.length - a.length);
		const longest = secrets[0]?.length ?? 0;
		let tail = "";
		let cut = false;
		let timedOut = false;
		const keep = (chunk: string) => {
			tail += chunk;
			// 多留一段最长密钥的长度：截断不能正好把密钥切成认不出的半截
			if (tail.length > TAIL * 4 + longest) {
				tail = tail.slice(-(TAIL * 2 + longest));
				cut = true;
			}
		};
		child.stdout.setEncoding("utf8").on("data", keep);
		child.stderr.setEncoding("utf8").on("data", keep);
		const timer = setTimeout(() => {
			timedOut = true;
			try {
				process.kill(-child.pid!, "SIGKILL");
			} catch {
				child.kill("SIGKILL");
			}
		}, opts.timeoutMs);
		const finish = (code: number) => {
			clearTimeout(timer);
			let out = tail;
			for (const s of secrets) out = out.replaceAll(s, "***");
			if (cut) out = out.slice(longest);
			resolve({ code, timedOut, tail: out.slice(-TAIL).trim() });
		};
		child.on("error", () => finish(127));
		child.on("close", (code) => finish(code ?? 1));
	});
}
