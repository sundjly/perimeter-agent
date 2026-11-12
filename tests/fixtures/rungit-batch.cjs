// W20-r7 回归 fixture：spawn 内存包装记录 defaultRunGit 的常驻组长 PID（codex round-6 评审
// 探针同款手法）。必须是 CJS：对 require("node:child_process") 导出对象的补丁要先于
// push-gate.ts 模块图的 builtin ESM facade 创建才对 `import { spawn }` 生效（实测有效）。
// 不用 ps 轮询的原因：串行快速调用下组长寿命 ~10ms，macOS ps 快照系统性抓不到（实测
// 挂起形态可见、快速批量 0 命中），无法据此做确定性零残留断言。
// 用法：node tests/fixtures/rungit-batch.cjs <pushGate.ts 绝对路径> <调用次数> <cwd>
// stdout 末行 JSON：{"pids":[每次调用的组长 pid],"codes":[每次 git 退出码]}。
const cp = require("node:child_process");
const { pathToFileURL } = require("node:url");
const origSpawn = cp.spawn;
const pids = [];
cp.spawn = function (file, args) {
	const child = origSpawn.apply(this, arguments);
	// marker 用新旧组长脚本共有的片段 `wait "$p"`：负面验证把脚本改回旧形态（sleep 循环）时
	// 记录仍然完整，泄漏形态可复现
	if (file === "/bin/sh" && Array.isArray(args) && typeof args[1] === "string" && args[1].includes('wait "$p"')) {
		pids.push(child.pid);
	}
	return child;
};
const [, , pushGatePath, callsArg, cwd] = process.argv;
const calls = Number(callsArg);
if (!Number.isInteger(calls) || calls < 1 || !pushGatePath || !cwd) {
	console.error("usage: rungit-batch.cjs <pushGate.ts path> <calls> <cwd>");
	process.exit(2);
}
(async () => {
	const { defaultRunGit } = await import(pathToFileURL(pushGatePath).href);
	const codes = [];
	for (let i = 0; i < calls; i++) {
		const r = await defaultRunGit(["--version"], { cwd, timeoutMs: 2000 });
		codes.push(r.code);
	}
	console.log(JSON.stringify({ pids, codes }));
})().catch((err) => {
	console.error(String(err));
	process.exit(1);
});
